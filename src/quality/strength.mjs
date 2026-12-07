// How strong is a test? (0.11.0) A flow that clicks through and never looks at the result passes
// even when the app is broken. This finds such flows and suggests the checks they miss:
//  - from the flow alone: no checks at all, a Save / Pay / Delete nothing looks at afterwards, an
//    ending nobody checks, checks only on the address or on texts every page has, downloads whose
//    content is not checked;
//  - with a run (deep): checks that were already true before the action ("always true"), what
//    appeared on the page after each unchecked action (the suggested checks), and two sabotage
//    runs: the server's saves fail, and its lists come back empty. A flow that still passes would
//    not notice those bugs.
import fs from 'node:fs';
import path from 'node:path';
import { ensureFlowGraph, getNode, outgoing, samePage } from '../flow/graph.mjs';
import { requestPattern } from '../recorder/recorder.mjs';

export const CHECK_ACTIONS = new Set(['assert_text', 'assert_url', 'assert_visible', 'assert', 'assert_users']);
const ACTIONS = new Set(['click', 'press', 'select', 'check', 'uncheck', 'fill', 'goto', 'navigate', 'upload', 'drag', 'dialog', 'hover']);
const SAVEISH = /\b(save|submit|create|add|pay|place|send|delete|remove|update|confirm|book|register|sign ?up|approve|reject|apply|check ?out|publish|post|invite|import|upload|transfer|order|request|cancel order)\b/i;
const GENERIC_TEXT = /^(home|dashboard|menu|search|log ?out|sign ?out|sign ?in|log ?in|cart|settings|profile|help|back|next|ok|close|cancel|welcome|loading|account|orders|products)$/i;
const GENERIC_SEL = /^(html|body|main|header|footer|nav|#root|#app|#__next|\.app|\.container)$/i;
const SUCCESS = /\b(saved|created|added|thank|success|successful|updated|placed|confirmed|sent|deleted|removed|approved|rejected|welcome|done|complete|completed|submitted|paid|booked|registered|uploaded|published|invited|requested)\b/i;
const WRITE = (m) => !['GET', 'HEAD', 'OPTIONS'].includes(String(m || 'GET').toUpperCase());

export const FINDINGS = {
  'no-checks': { severity: 'high', points: 35, title: 'Nothing checks what the page shows' },
  'unchecked-action': { severity: 'medium', points: 15, max: 30, title: 'An action nobody checks' },
  'unchecked-end': { severity: 'medium', points: 15, title: 'The end is not checked' },
  'server-only': { severity: 'low', points: 5, max: 10, title: 'Only the server answer is checked' },
  'url-only': { severity: 'medium', points: 15, title: 'Only the address is checked' },
  'generic-check': { severity: 'low', points: 5, max: 10, title: 'A check on something every page has' },
  'download-unchecked': { severity: 'medium', points: 15, max: 30, title: 'A download whose content is not checked' },
  'always-true': { severity: 'medium', points: 10, max: 20, title: 'A check that was true before the action' },
  'misses-server-error': { severity: 'high', points: 30, title: 'Passes when saving fails on the server' },
  'misses-empty-data': { severity: 'medium', points: 15, title: 'Passes when the server sends no data' },
};

const label = (n) => n?.label || n?.description || n?.id;
const q = (s) => `"${String(s).slice(0, 60)}"`;

/** Node ids reachable after `id` (not counting it). */
function after(flow, id) {
  const seen = new Set();
  const todo = outgoing(flow, id).map((e) => e.target);
  while (todo.length) {
    const x = todo.shift();
    if (seen.has(x)) continue;
    seen.add(x);
    for (const e of outgoing(flow, x)) todo.push(e.target);
  }
  return seen;
}

/** Up to the next action that saves something: is any of these nodes a check? */
function checkedAfter(flow, node) {
  const out = { explicit: null, page: false };
  const todo = outgoing(flow, node.id).map((e) => e.target);
  const seen = new Set();
  while (todo.length) {
    const id = todo.shift();
    if (seen.has(id)) continue;
    seen.add(id);
    const n = getNode(flow, id);
    if (!n) continue;
    if (CHECK_ACTIONS.has(n.action) || n.action === 'email' || n.action === 'decision' || (n.download && hasContentChecks(n.download)) || (n.action === 'scrape' && n.minItems != null)) { out.explicit = n; break; }
    if (n.action === 'dialog') { for (const e of outgoing(flow, id)) todo.push(e.target); continue; }
    if (isSave(n)) continue; // the next save starts its own story
    if (n.action === 'goto' || n.action === 'navigate') continue; // a new page: what the action did is no longer in view
    for (const e of outgoing(flow, id)) todo.push(e.target);
  }
  return out;
}

const hasContentChecks = (d) => !!(d && ([].concat(d.contains || []).length || d.rows != null || [].concat(d.columns || []).length || d.extract));
const writes = (n) => (n.requests || []).filter((r) => WRITE(r.method));
const nodeWords = (n) => { const ss = n.selectorSet || {}; return [n.label, n.description, ss.textContent, ss.ariaLabel, ss.textSelector, ss.ariaSelector?.name, ss.domContext?.text, ss.domContext?.label, typeof ss.target === 'string' ? ss.target : ss.target?.name].filter(Boolean).join(' '); };
export const isSave = (n) => ['click', 'press'].includes(n.action) && (writes(n).length > 0 || SAVEISH.test(nodeWords(n)));
const leadsElsewhere = (n) => !!(n.result?.url && n.result.observed !== false && (n.page?.url ? !samePage(n.page.url, n.result.url) : false));

/** Findings from the flow alone: [{ kind, nodeId?, text, fix? }] and what it does check. */
export function staticFindings(input) {
  const flow = ensureFlowGraph(JSON.parse(JSON.stringify(input)));
  const steps = flow.steps || [];
  const findings = [];
  const add = (kind, nodeId, text, fix) => findings.push({ kind, severity: FINDINGS[kind].severity, nodeId: nodeId || undefined, text, ...(fix ? { fix } : {}) });
  const checks = steps.filter((n) => CHECK_ACTIONS.has(n.action));
  const downloadsChecked = steps.filter((n) => n.download && hasContentChecks(n.download));
  const emails = steps.filter((n) => n.action === 'email');
  const serverChecked = steps.filter((n) => writes(n).length);
  const pageChecked = steps.filter((n) => ACTIONS.has(n.action) && n.action !== 'goto' && leadsElsewhere(n));
  const covers = { checks: checks.length, downloads: downloadsChecked.length, emails: emails.length, serverCalls: serverChecked.length, pageChanges: pageChecked.length };

  if (!checks.length && !downloadsChecked.length && !emails.length) {
    add('no-checks', null, `Nothing in "${flow.name || 'this flow'}" looks at what the page shows: it passes as long as the clicks work${serverChecked.length ? ' (only the server answers of its saves are checked)' : ''}.`, 'Add a check of the text the app shows after the main action (Check deeply suggests one).');
  } else if (checks.length && checks.every((n) => n.action === 'assert_url') && !downloadsChecked.length && !emails.length) {
    add('url-only', checks[0].id, 'It only checks the page address, not what the page says: a page with an error message at the right address passes.', 'Check a text the page shows (Check deeply suggests one).');
  }
  for (const n of checks) {
    const v = String(n.value || '').trim();
    if (n.action === 'assert_text' && (v.length < 3 || GENERIC_TEXT.test(v))) add('generic-check', n.id, `${label(n)} checks ${q(v)}, which is on the page whatever happened.`, 'Check a text only the result shows (a message, the new record\'s name).');
    const sel = n.selectorSet?.cssSelector || n.selectorSet?.primarySelector || '';
    if ((n.action === 'assert_visible' || n.action === 'assert') && GENERIC_SEL.test(String(sel).trim())) add('generic-check', n.id, `${label(n)} checks that ${sel} is there, which every page has.`, 'Check an element only the result shows.');
  }
  const flagged = new Set();
  for (const n of steps.filter(isSave)) {
    const c = checkedAfter(flow, n);
    if (c.explicit) continue;
    flagged.add(n.id);
    if (writes(n).length) add('server-only', n.id, `"${label(n)}": the server answer is checked (${writes(n).map((r) => `${r.method} ${r.pattern.replace(/^[^/]+/, '')}`).slice(0, 2).join(', ')}), but nothing checks what the user sees after it.`, 'Add a check of the message or record shown after it.');
    else add('unchecked-action', n.id, `"${label(n)}" is not checked: nothing after it looks at what happened${leadsElsewhere(n) ? ' (only that a page opens)' : ''}. If it stopped working, the flow would still pass.`, 'Add a check of what the app shows after it.');
  }
  const leaves = steps.filter((n) => !outgoing(flow, n.id).length);
  for (const n of leaves) {
    if (flagged.has(n.id) || !ACTIONS.has(n.action) || n.action === 'goto' || n.download) continue;
    if (!checks.length && !downloadsChecked.length && !emails.length) continue; // "no-checks" says it
    add('unchecked-end', n.id, `The flow ends with "${label(n)}" and never checks its result.`, 'Add a check after it.');
  }
  for (const n of steps.filter((x) => x.download && !hasContentChecks(x.download))) {
    add('download-unchecked', n.id, `"${label(n)}" downloads ${n.download.recordedName || n.download.name || 'a file'}, but only that a file comes is checked, not what it says.`, 'Add texts the file must contain, or the rows / columns of a table (Check deeply suggests some).');
  }
  return { flow, findings, covers };
}

/** A score out of 100 from the findings, and a grade. */
export function scoreOf(findings) {
  let score = 100;
  const used = {};
  for (const f of findings) {
    const def = FINDINGS[f.kind];
    if (!def) continue;
    const before = used[f.kind] || 0;
    const take = Math.min(def.points, (def.max ?? def.points) - before);
    if (take <= 0) continue;
    used[f.kind] = before + take;
    score -= take;
  }
  score = Math.max(0, Math.min(100, score));
  return { score, grade: score >= 80 ? 'strong' : score >= 50 ? 'fair' : 'weak' };
}

/** Texts that appeared after a step (not before), best first: success messages, then short lines. */
export function newTexts(before = [], afterLines = []) {
  const had = new Set(before.map((l) => l.toLowerCase()));
  const lines = [...new Set(afterLines)].filter((l) => !had.has(l.toLowerCase()) && l.length >= 4 && l.length <= 90 && /[A-Za-z]{3}/.test(l) && !/\b\d{1,2}:\d{2}(:\d{2})?\b/.test(l));
  const score = (l) => (SUCCESS.test(l) ? 10 : 0) + (l.length <= 60 ? 2 : 0) + (l.split(/\s+/).length >= 3 ? 2 : 0) - (/[{}<>]/.test(l) ? 5 : 0);
  return lines.map((l, i) => ({ l, s: score(l), i })).sort((a, b) => b.s - a.s || a.i - b.i).map((x) => x.l);
}

/**
 * Values that change every run (new test data) written as the recorded value, so the data plan
 * puts each run's value in. Returns null when a changing value cannot be written that way.
 */
export function stableText(line, flow, dataUsed = []) {
  let out = line;
  for (const d of dataUsed) {
    if (!d || d.source === 'recorded' || d.source === 'secret' || d.value == null) continue;
    const v = String(d.value);
    if (v.length < 3 || !out.includes(v)) continue;
    const recorded = getNode(flow, d.nodeId)?.value;
    if (recorded == null || String(recorded).length < 4) return null;
    out = out.split(v).join(String(recorded));
  }
  return out;
}

/**
 * Deep findings from a probe run ({ results, probe, dataUsed, downloads }) and the sabotage runs.
 * Returns { findings, suggestions }.
 */
export function deepFindings(flow, probeRun, { staticList = [], sabotage = {} } = {}) {
  const findings = [];
  const suggestions = [];
  const probe = probeRun?.probe || [];
  const dataUsed = probeRun?.dataUsed || [];
  const at = (id) => probe.findIndex((p) => p.nodeId === id);
  // checks already true before the action they follow
  for (let k = 0; k < probe.length; k++) {
    const p = probe[k];
    const node = getNode(flow, p.nodeId);
    if (node?.action !== 'assert_text') continue;
    let j = k - 1;
    while (j >= 0 && !ACTIONS.has(probe[j].action)) j--;
    if (j < 0) continue;
    const prev = getNode(flow, probe[j].nodeId);
    const want = String(node.value || '').toLowerCase();
    if (want && probe[j].before.some((l) => l.toLowerCase().includes(want))) {
      findings.push({ kind: 'always-true', severity: FINDINGS['always-true'].severity, nodeId: node.id, actionId: prev.id, text: `${label(node)} checks ${q(node.value)}, which was on the page before "${label(prev)}": it passes even if that did nothing.`, fix: 'Check a text that only appears after it.' });
    }
  }
  // suggested checks after the actions nobody checks
  const want = staticList.filter((f) => ['unchecked-action', 'unchecked-end', 'server-only', 'no-checks', 'url-only'].includes(f.kind));
  const targets = new Set([...want.map((f) => f.nodeId), ...findings.filter((f) => f.kind === 'always-true').map((f) => f.actionId)].filter(Boolean));
  if (want.some((f) => f.kind === 'no-checks' || f.kind === 'url-only')) {
    // the last action that leads to a result
    const acts = probe.filter((p) => ACTIONS.has(p.action) && p.action !== 'goto');
    const last = [...acts].reverse().find((p) => isSave(getNode(flow, p.nodeId) || {})) || acts[acts.length - 1];
    if (last) targets.add(last.nodeId);
  }
  let n = 0;
  for (const id of targets) {
    const k = at(id);
    if (k < 0) continue;
    // the action and a dialog it opened: the page after both
    let end = k;
    while (end + 1 < probe.length && probe[end + 1].action === 'dialog') end++;
    const texts = newTexts(probe[k].before, probe[end].after).map((l) => stableText(l, flow, dataUsed)).filter(Boolean).slice(0, 4);
    if (!texts.length) continue;
    suggestions.push({ id: `s${++n}`, kind: 'insert', after: probe[end].nodeId, step: { action: 'assert_text', value: texts[0], label: `Check "${texts[0].slice(0, 40)}"` }, other: texts.slice(1), text: `After "${label(getNode(flow, id))}", check that the page says ${q(texts[0])}` });
  }
  // what the downloaded files say
  for (const d of probeRun?.downloads || []) {
    const node = getNode(flow, d.nodeId);
    if (!node?.download || hasContentChecks(node.download)) continue;
    const lines = (d.lines || []).map((l) => stableText(l, flow, dataUsed)).filter(Boolean).slice(0, 2);
    if (!lines.length && d.rows == null) continue;
    const changes = { download: { ...node.download, ...(lines.length ? { contains: lines } : {}), ...(d.rows != null ? { rows: { min: Math.min(1, d.rows) } } : {}) } };
    suggestions.push({ id: `s${++n}`, kind: 'update', node: node.id, changes, text: `Check that ${d.name} says ${lines.map(q).join(' and ') || 'something'}${d.rows != null ? ` and has rows` : ''}` });
  }
  if (sabotage.writes?.ran && sabotage.writes.passed) findings.push({ kind: 'misses-server-error', severity: 'high', nodeId: sabotage.writes.nodeId, text: `The flow still passes when the server fails to save (${sabotage.writes.calls.slice(0, 3).join(', ')} answered 500): it would not notice that saving is broken.`, fix: 'Check what the app shows after saving (a message, the new record); the suggested checks do that.' });
  if (sabotage.reads?.ran && sabotage.reads.passed) findings.push({ kind: 'misses-empty-data', severity: 'medium', text: `The flow still passes when the server sends no data (${sabotage.reads.calls.slice(0, 3).join(', ')} came back empty): nothing checks what the page lists.`, fix: 'Check a row or a value the page shows from the server.' });
  return { findings, suggestions };
}

/** Server calls a probe run made: writes (to break) and JSON reads (to empty). */
export function probeCalls(run) {
  const writesSeen = new Map();
  const reads = new Map();
  for (const r of run?.results || []) {
    for (const c of r.networkCalls || []) {
      const type = c.resourceType || c.type || '';
      if (!['fetch', 'xhr'].includes(type)) continue;
      const method = String(c.method || 'GET').toUpperCase();
      let pattern;
      try { pattern = requestPattern(c.url); } catch { continue; }
      const key = `${method} ${pattern}`;
      if (WRITE(method)) { if (!writesSeen.has(key)) writesSeen.set(key, { method, pattern, nodeId: r.nodeId }); } else if (method === 'GET' && c.status < 400 && !reads.has(key)) reads.set(key, { method, pattern, nodeId: r.nodeId });
    }
  }
  return { writes: [...writesSeen.values()], reads: [...reads.values()] };
}

export const strengthDir = (cwd) => path.join(cwd, 'automation', 'quality');
export function strengthFile(cwd, flowId) {
  return path.join(strengthDir(cwd), `${String(flowId).replace(/[^\w.-]+/g, '-')}.json`);
}
export function readStrength(cwd, flowId) {
  try { return JSON.parse(fs.readFileSync(strengthFile(cwd, flowId), 'utf8')); } catch { return null; }
}
export function saveStrength(cwd, flowId, data) {
  fs.mkdirSync(strengthDir(cwd), { recursive: true });
  fs.writeFileSync(strengthFile(cwd, flowId), JSON.stringify(data, null, 2), 'utf8');
}

/** One line for a flow, and its findings and suggestions. */
export function strengthText(r) {
  const head = `${r.grade === 'strong' ? 'Strong' : r.grade === 'fair' ? 'Fair' : 'Weak'} ${r.score}/100: ${r.flowName}${r.deep ? ' (checked with a run)' : ''}`;
  const c = r.covers || {};
  const has = [c.checks && `${c.checks} check${c.checks === 1 ? '' : 's'}`, c.serverCalls && `${c.serverCalls} save${c.serverCalls === 1 ? '' : 's'} checked on the server`, c.pageChanges && `${c.pageChanges} page change${c.pageChanges === 1 ? '' : 's'}`, c.downloads && `${c.downloads} file${c.downloads === 1 ? '' : 's'} checked`, c.emails && `${c.emails} email${c.emails === 1 ? '' : 's'}`].filter(Boolean);
  const lines = [head, `  Checks: ${has.join(', ') || 'none'}`];
  for (const f of r.findings) lines.push(`  ${f.severity === 'high' ? '✗✗' : f.severity === 'medium' ? '✗' : '·'} ${f.text}`);
  if (r.caught?.length) for (const c2 of r.caught) lines.push(`  ✓ ${c2}`);
  for (const s of r.suggestions || []) lines.push(`  + ${s.id}: ${s.text}`);
  return lines.join('\n');
}
