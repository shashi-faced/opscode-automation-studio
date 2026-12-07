// 0.11.0 tools: two users in one test (automation_flow_join), checking downloaded files
// (automation_file_check), and how strong each test is (automation_test_strength).
// runTool in tools.mjs hands these names here.
import fs from 'node:fs';
import path from 'node:path';
import { ensureFlowGraph, makeEdge, outgoing, getNode } from './flow/graph.mjs';
import { editFlow } from './flow/edit.mjs';
import { saveRecordedFlow } from './recorder/recorder.mjs';
import { compileFlowFile } from './runner/compiler.mjs';
import { readEnvConfig } from './env/environments.mjs';
import { loadProject } from './graph/project.mjs';
import { runContext, cleanOpts } from './env/runContext.mjs';
import { runFlow } from './runner/executor.mjs';
import { flowCalls } from './faults/faults.mjs';
import { readFileContent, checkFile, contentPreview, notableLines } from './files/read.mjs';
import { flowActors } from './runner/actors.mjs';
import { staticFindings, deepFindings, scoreOf, probeCalls, readStrength, saveStrength, strengthText } from './quality/strength.mjs';

export const QUALITY_TOOL_DEFS = [
  {
    name: 'automation_flow_join',
    description: 'Two (or more) users in one test: join saved flows into one flow where each part runs as its user, e.g. [{ flow: "Request a quote", actor: "buyer" }, { flow: "Approve the quote", actor: "admin" }, { flow: "See the quote approved", actor: "buyer" }]. On replay each user has a browser of their own, signed in at the same time (roles: automation_roles), and each user\'s page stays where it was between their parts. Values carry over: a value typed in one part (new test data each run) is put into the later parts\' texts and checks, and variables (exportAs, extract) work across parts. The first part\'s user is the flow\'s own user. To record such a flow in one go, use automation_step { action: "switch_user", actor } while recording instead.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Name of the new flow' },
        parts: { type: 'array', items: { type: 'object' }, description: '[{ flow, actor? }] in order; actor: the role doing that part (default: the part flow\'s own role)' },
        featureName: { type: 'string', description: 'Feature to put it in (default: the first part\'s feature)' },
        description: { type: 'string' },
      },
      required: ['name', 'parts'],
    },
  },
  {
    name: 'automation_file_check',
    description: 'Read a file (a downloaded invoice, report or export: PDF, CSV, Excel, Word, JSON, text) and show what it says, or check it: { contains: [texts], notContains, rows: { min, max }, columns: [names], name: "invoice-*.pdf", type, sheet }. Downloads of flow runs are in automation/runs/<run>/downloads/; those of recording steps in automation/downloads/.',
    parameters: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'Path of the file (in the project, or absolute)' },
        checks: { type: 'object', description: 'Optional checks, as on a download step' },
        lines: { type: 'number', description: 'How many lines to show (default 30)' },
      },
      required: ['file'],
    },
  },
  {
    name: 'automation_test_strength',
    description: 'How strong are the tests? Finds flows that would pass even when the app is broken: no checks at all, a Save / Pay / Delete nothing looks at afterwards, an ending nobody checks, checks only on the address or on texts every page has, downloads whose content is not checked. Each flow gets a score out of 100 (strong, fair, weak) and fixes. deep: true also runs the flow: checks that were already true before the action, the texts that appear after each unchecked action (suggested checks), and two sabotage runs (the server\'s saves fail; its lists come back empty: a flow that still passes would not notice). action "fix" adds suggested checks: { flow, apply: ["s1", "s2"] | "all" }. Without flow: every flow (from the flow alone; deep for all runs each flow three times).',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['check', 'fix'], description: 'Default check' },
        flow: { type: 'string', description: 'One flow (default: all flows)' },
        deep: { type: 'boolean', description: 'Also run the flow: always-true checks, suggested checks, sabotage runs' },
        apply: { description: 'fix: suggestion ids ["s1"] or "all"' },
        env: { type: 'string' }, role: { type: 'string' }, baseUrl: { type: 'string' },
      },
      required: [],
    },
  },
];

export const QUALITY_TOOL_NAMES = new Set(QUALITY_TOOL_DEFS.map((t) => t.name));

export async function runQualityTool(name, params, cwd, ctx) {
  try {
    switch (name) {
      case 'automation_flow_join': return flowJoin(params, cwd, ctx);
      case 'automation_file_check': return fileCheck(params, cwd);
      case 'automation_test_strength': return params.action === 'fix' ? strengthFix(params, cwd, ctx) : strengthCheck(params, cwd, ctx);
      default: return { ok: false, text: `Unknown tool "${name}".` };
    }
  } catch (e) {
    return { ok: false, text: `${name} failed: ${e.message}` };
  }
}

const readFlow = (fp) => ensureFlowGraph(JSON.parse(fs.readFileSync(fp, 'utf8')));

/** Join flows into one flow with a user per part. */
async function flowJoin(params, cwd, ctx) {
  const parts = Array.isArray(params.parts) ? params.parts : [];
  if (parts.length < 2) return { ok: false, text: 'Give at least two parts: [{ flow, actor }, ...].' };
  const name = String(params.name || '').trim();
  if (!name) return { ok: false, text: 'Give the new flow a name.' };
  const loaded = parts.map((p, i) => {
    const ref = typeof p === 'string' ? p : p.flow;
    const fp = ctx.resolveFlowPath(cwd, ref);
    if (!fp) throw new Error(`Part ${i + 1}: flow not found: ${ref}`);
    const flow = readFlow(fp);
    const actor = (typeof p === 'object' && p.actor !== undefined ? p.actor : flow.role) || null;
    return { fp, flow, actor: actor ? String(actor).trim() : null };
  });
  const main = loaded[0].actor;
  const cfg = readEnvConfig(cwd);
  const unknown = [...new Set(loaded.map((p) => p.actor).filter((a) => a && a !== main && !cfg.roles[a] && !/^(guest|anonymous)$/i.test(a)))];
  if (unknown.length) return { ok: false, text: `No role ${unknown.map((u) => `"${u}"`).join(', ')}. Each user of the flow is a role with a sign-in flow (automation_roles { action: "set", role, signIn }). Known roles: ${Object.keys(cfg.roles).join(', ') || 'none'}.` };
  if (!main && loaded.some((p) => p.actor)) {
    // the first user has no role: fine (the browser's own sign-in); the others need roles
  }
  const steps = [];
  const edges = [];
  let counter = 0;
  let entry = null;
  let prevEnds = null;
  for (const part of loaded) {
    const map = new Map(part.flow.steps.map((n) => [n.id, `n${++counter}`]));
    const who = part.actor && part.actor !== main ? part.actor : null;
    for (const n of part.flow.steps) {
      const copy = JSON.parse(JSON.stringify(n));
      copy.id = map.get(n.id);
      const own = n.actor && n.actor !== main ? n.actor : null;
      if (own || who) copy.actor = own || who; else delete copy.actor;
      copy.joinedFrom = { flow: part.flow.name, node: n.id };
      steps.push(copy);
    }
    for (const e of part.flow.edges) edges.push(makeEdge(map.get(e.source), map.get(e.target), e.kind));
    const partEntry = map.get(part.flow.entry);
    if (!entry) entry = partEntry;
    if (prevEnds) for (const end of prevEnds) for (const kind of end.kinds) edges.push(makeEdge(end.id, partEntry, kind));
    prevEnds = part.flow.steps.map((n) => {
      const outs = outgoing(part.flow, n.id);
      const kinds = n.action === 'decision' ? ['yes', 'no'].filter((k) => !outs.some((e) => e.kind === k)) : outs.length ? [] : ['next'];
      return { id: map.get(n.id), kinds };
    }).filter((x) => x.kinds.length);
  }
  let featureName = params.featureName || null;
  if (!featureName) {
    try {
      const rel = path.relative(cwd, loaded[0].fp);
      featureName = loadProject(cwd).features.find((f) => (f.flows || []).some((fl) => fl.flowPath === rel))?.name || null;
    } catch {}
  }
  const res = saveRecordedFlow({ cwd, flowName: name, startUrl: loaded[0].flow.startUrl, featureName }, { steps, edges, entry }, { cwd, flowName: name, featureName, description: params.description || `${loaded.map((p) => `${p.actor || 'first user'}: ${p.flow.name}`).join(' → ')}` });
  const saved = JSON.parse(fs.readFileSync(res.flowFile, 'utf8'));
  if (main) saved.role = main; else delete saved.role;
  saved.parts = loaded.map((p) => ({ flow: p.flow.name, actor: p.actor || undefined }));
  fs.writeFileSync(res.flowFile, JSON.stringify(saved, null, 2), 'utf8');
  try { compileFlowFile(res.flowFile, undefined, { withFallbacks: true }); } catch {}
  const users = flowActors(saved);
  return {
    ok: true,
    text: `Joined ${loaded.length} flows into "${name}" (${steps.length} steps): ${loaded.map((p) => `${p.actor || 'first user'} does "${p.flow.name}"`).join(', then ')}.\nUsers: ${[users.main || 'the browser\'s own sign-in', ...users.others].join(', ')}. On replay each user has a browser of their own, signed in at the same time.\nFlow: ${path.relative(cwd, res.flowFile)}. Run it with automation_flow_run.`,
    data: { flowId: res.flowId, flowName: name, flowFile: path.relative(cwd, res.flowFile), steps: steps.length, main, others: users.others },
  };
}

async function fileCheck(params, cwd) {
  const file = path.resolve(cwd, String(params.file || '').replace(/^~(?=\/|$)/, process.env.HOME || '~'));
  if (!params.file || !fs.existsSync(file) || !fs.statSync(file).isFile()) return { ok: false, text: `No file ${params.file}.` };
  const name = path.basename(file).replace(/^\d{10,}-|^\d+-/, '');
  const content = readFileContent(file, { name });
  const parts = [contentPreview(content, { lines: Number(params.lines) || 30 })];
  let checks = [];
  if (params.checks && typeof params.checks === 'object') {
    checks = checkFile(content, params.checks);
    parts.push(`Checks: ${checks.map((c) => `${c.ok ? '✓' : '✗'} ${c.detail}`).join('; ') || 'none'}`);
  } else {
    const lines = notableLines(content, 3);
    if (lines.length) parts.push(`Texts worth checking: ${lines.map((l) => JSON.stringify(l)).join(', ')}`);
  }
  return { ok: checks.every((c) => c.ok), text: parts.join('\n'), data: { name: content.name, type: content.type, size: content.size, pages: content.pages, rows: content.rows ? content.rows.slice(0, 50) : undefined, sheets: content.sheets?.map((s) => s.name), text: String(content.text || '').slice(0, 20000), checks, suggested: notableLines(content, 5), error: content.error, note: content.note } };
}

function allFlowPaths(cwd) {
  try {
    return loadProject(cwd).features.flatMap((f) => (f.flows || []).map((fl) => path.resolve(cwd, fl.flowPath))).filter((p) => fs.existsSync(p));
  } catch {
    return [];
  }
}

/** Run the flow: a probe run, then sabotage runs (saves fail; lists empty). */
async function deepCheck(cwd, fp, flow, staticList, params, ctx) {
  const rc = runContext(cwd, params, flow, { resolveFlowPath: ctx.resolveFlowPath });
  const session = await rc.open(undefined, { headless: params.headless ?? false });
  const start = rc.startUrl(flow);
  const base = { ...cleanOpts(rc.runOpts), cwd, trackIssues: false, report: false, stepShots: false, record: 'off', trace: 'off', dataMode: 'fresh' };
  const go = async () => { if (start && session.page) await session.page.goto(start, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {}); };
  const caught = [];
  try {
    if (rc.role) {
      const s = await rc.prepare(session);
      if (!s.ok) return { error: `Could not sign in as ${rc.role}: ${s.error}` };
    }
    await go();
    ctx.onProgress?.({ step: 1, total: 3, description: `${flow.name}: a run that looks at every page` });
    const probe = await runFlow(session, fp, { ...base, probe: true });
    if (!probe.ok) {
      const f = probe.results.find((r) => r.status === 'failed') || {};
      return { error: `The flow fails now at "${f.label || f.nodeId}" (${String(f.error || '').split('\n')[0]}): fix it first, then check it with a run.`, runId: probe.runId };
    }
    const seen = probeCalls(probe);
    const recorded = flowCalls(flow);
    const writes = [...new Map([...recorded.filter((c) => c.write), ...seen.writes].map((c) => [`${c.method} ${c.pattern}`, c])).values()];
    const reads = [...new Map([...recorded.filter((c) => !c.write && c.method === 'GET'), ...seen.reads].map((c) => [`${c.method} ${c.pattern}`, c])).values()];
    const short = (c) => `${c.method} ${c.pattern.replace(/^[^/]+/, '')}`;
    const sabotage = {};
    const failedAt = (r) => { const f = r.results.find((x) => x.status === 'failed') || {}; return `"${f.label || f.nodeId}" (${String(f.error || '').split('\n')[0].slice(0, 120)})`; };
    if (writes.length) {
      ctx.onProgress?.({ step: 2, total: 3, description: `${flow.name}: saves fail on the server` });
      await go();
      const r = await runFlow(session, fp, { ...base, faults: writes.map((c) => ({ method: c.method, pattern: c.pattern, kind: 'error' })), faultsMode: 'sabotage' });
      sabotage.writes = { ran: true, passed: r.ok, calls: writes.map(short), nodeId: writes[0].nodeId };
      if (!r.ok) caught.push(`Notices when saving fails on the server: stops at ${failedAt(r)}.`);
    }
    if (reads.length) {
      ctx.onProgress?.({ step: 3, total: 3, description: `${flow.name}: the server sends no data` });
      await go();
      const r = await runFlow(session, fp, { ...base, faults: reads.map((c) => ({ method: c.method, pattern: c.pattern, kind: 'empty', emptyBody: c.array === false ? '{}' : '[]' })), faultsMode: 'sabotage' });
      sabotage.reads = { ran: true, passed: r.ok, calls: reads.map(short) };
      if (!r.ok) caught.push(`Notices when the server sends no data: stops at ${failedAt(r)}.`);
    }
    const d = deepFindings(flow, probe, { staticList, sabotage });
    return { ...d, caught, runId: probe.runId, sabotage };
  } finally {
    await session.close?.().catch?.(() => {});
  }
}

async function strengthCheck(params, cwd, ctx) {
  const paths = params.flow ? [ctx.resolveFlowPath(cwd, params.flow)] : allFlowPaths(cwd);
  if (params.flow && !paths[0]) return { ok: false, text: `Flow not found: ${params.flow}` };
  if (!paths.length) return { ok: true, text: 'No flows yet.', data: { flows: [] } };
  const out = [];
  for (const fp of paths) {
    const raw = JSON.parse(fs.readFileSync(fp, 'utf8'));
    const { flow, findings, covers } = staticFindings(raw);
    const flowId = flow.id || flow.name;
    let deep = null;
    if (params.deep) deep = await deepCheck(cwd, fp, flow, findings, params, ctx);
    else {
      // a check with a run of the same flow (not changed since) still holds
      const prev = readStrength(cwd, flowId);
      if (prev?.deep && !prev.runError && Date.parse(prev.at) >= fs.statSync(fp).mtimeMs) {
        const keep = prev.findings.filter((f) => ['always-true', 'misses-server-error', 'misses-empty-data'].includes(f.kind));
        deep = { findings: keep, suggestions: prev.suggestions || [], caught: prev.caught || [], earlier: true };
      }
    }
    const all = [...findings, ...(deep?.findings || [])];
    const { score, grade } = scoreOf(all);
    const r = { flowId, flowName: flow.name, flowPath: path.relative(cwd, fp), at: new Date().toISOString(), deep: !!(deep && !deep.error), score, grade, covers, findings: all, suggestions: deep?.suggestions || [], caught: deep?.caught || [], runError: deep?.error || undefined, runId: deep?.runId };
    saveStrength(cwd, flowId, r);
    out.push(r);
  }
  out.sort((a, b) => a.score - b.score);
  const weak = out.filter((r) => r.grade === 'weak').length;
  const head = out.length > 1 ? `${out.length} flows: ${out.filter((r) => r.grade === 'strong').length} strong, ${out.filter((r) => r.grade === 'fair').length} fair, ${weak} weak.\n\n` : '';
  const text = head + out.map((r) => `${strengthText(r)}${r.runError ? `\n  (No run check: ${r.runError})` : ''}`).join('\n\n') + (out.some((r) => r.suggestions.length) ? '\n\nAdd suggested checks with automation_test_strength { action: "fix", flow, apply: ["s1"] | "all" }.' : out.some((r) => r.findings.length) && !params.deep ? '\n\nCheck a flow with deep: true to get suggested checks (it runs the flow).' : '');
  return { ok: true, text, data: { flows: out } };
}

async function strengthFix(params, cwd, ctx) {
  const fp = ctx.resolveFlowPath(cwd, params.flow);
  if (!fp) return { ok: false, text: `Flow not found: ${params.flow}` };
  let flow = readFlow(fp);
  const flowId = flow.id || flow.name;
  const saved = readStrength(cwd, flowId);
  const list = saved?.suggestions || [];
  if (!list.length) return { ok: false, text: `No suggested checks for "${flow.name}". Check it with automation_test_strength { flow, deep: true } first.` };
  const want = params.apply === 'all' || params.apply == null ? list : list.filter((s) => [].concat(params.apply).includes(s.id));
  if (!want.length) return { ok: false, text: `No suggestion ${[].concat(params.apply).join(', ')}. Suggestions: ${list.map((s) => s.id).join(', ')}.` };
  const done = [];
  for (const s of want) {
    try {
      if (s.kind === 'insert') {
        if (!getNode(flow, s.after)) throw new Error(`node ${s.after} is gone`);
        flow = editFlow(flow, { op: 'insert', after: s.after, step: s.step }).flow;
      } else if (s.kind === 'update') {
        flow = editFlow(flow, { op: 'update', node: s.node, changes: s.changes }).flow;
      }
      done.push(s);
    } catch (e) {
      done.push({ ...s, error: e.message });
    }
  }
  const original = JSON.parse(fs.readFileSync(fp, 'utf8'));
  fs.writeFileSync(fp, JSON.stringify({ ...original, ...flow, updatedAt: new Date().toISOString() }, null, 2), 'utf8');
  try { compileFlowFile(fp, undefined, { withFallbacks: true }); } catch {}
  const { findings, covers } = staticFindings(flow);
  const left = list.filter((s) => !done.some((d) => d.id === s.id && !d.error));
  const { score, grade } = scoreOf(findings);
  saveStrength(cwd, flowId, { ...(saved || {}), flowId, flowName: flow.name, at: new Date().toISOString(), deep: false, score, grade, covers, findings, suggestions: left, caught: [] });
  const ok = done.filter((d) => !d.error);
  return {
    ok: ok.length > 0,
    text: `Added ${ok.length} check${ok.length === 1 ? '' : 's'} to "${flow.name}":\n${done.map((d) => `${d.error ? '✗' : '✓'} ${d.text}${d.error ? ` (${d.error})` : ''}`).join('\n')}\nNow ${grade} ${score}/100 from the flow alone. Run it once to see the new checks pass (automation_flow_run).`,
    data: { applied: ok.map((d) => d.id), score, grade },
  };
}
