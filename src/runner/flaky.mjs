// Flaky steps (0.8.0): a step that fails in some runs and passes in others. From the run history,
// say why it is flaky and what fixes it (wait longer for the element, wait for the page first,
// retry when the action did not happen), write that fix into the flow and undo it later.
import fs from 'node:fs';
import path from 'node:path';
import { ensureFlowGraph } from '../flow/graph.mjs';

const readJson = (p, d = null) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return d; } };

/** The keys a flaky fix may set on a node (undo puts back what was there). */
export const FIX_KEYS = ['timeoutMs', 'waitBefore', 'retry', 'resultTimeoutMs'];

/** Run summaries, newest first. */
export function readRunSummaries(cwd, { limit = 400 } = {}) {
  const dir = path.join(cwd, 'automation', 'runs');
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.startsWith('run-')); } catch {}
  names.sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]));
  const out = [];
  for (const n of names.slice(0, limit)) {
    const s = readJson(path.join(dir, n, 'run-summary.json'));
    if (s) out.push(s);
  }
  return out;
}

const KINDS = [
  { kind: 'data', re: /already (exists|registered|taken|in use)|duplicate|must be unique|not unique/i },
  { kind: 'server', re: /Server call failed|Expected the app to send|net::ERR|ECONNRESET|socket hang up|\b50[0-4]\b/i },
  { kind: 'not-ready', re: /intercepts pointer events|not stable|detached|not attached to the DOM|outside of the viewport|element is (disabled|not enabled|not editable)|is not enabled|is not editable/i },
  { kind: 'slow-page', re: /Expected this step to lead to/i },
  { kind: 'slow-element', re: /Could not find the element|Element not found|waiting for|Timeout \d+ms exceeded|not visible|did not appear|not found on the page|was not found/i },
];

/** What kind of failure an error is. */
export function failureKind(error) {
  const e = String(error || '');
  return KINDS.find((k) => k.re.test(e))?.kind || 'other';
}

/** The fix for a flaky node, from the kinds of its failures. null change = not a test problem. */
export function fixFor(node, kinds) {
  const count = (k) => kinds.filter((x) => x === k).length;
  const top = ['data', 'server', 'not-ready', 'slow-page', 'slow-element', 'other'].sort((a, b) => count(b) - count(a))[0];
  const cur = Number(node.timeoutMs) || 5000;
  const longer = Math.min(60000, Math.max(15000, cur * 2));
  const act = String(node.action || '');
  const canWait = !['goto', 'navigate', 'wait', 'dialog', 'decision', 'email', 'scrape'].includes(act);
  switch (top) {
    case 'data':
      return { kind: 'data', change: null, reason: 'The app rejected the test data in some runs (a value already used). Change this field\'s data rule to "generate" (automation_flow_data) instead of waiting or retrying.' };
    case 'server':
      return { kind: 'server', change: null, reason: 'The server call behind this step failed in some runs. That is an app problem, not a test problem: it stays a failure and an issue, so it is not hidden by a retry.' };
    case 'not-ready':
      return { kind: 'not-ready', change: { retry: { times: 2, delayMs: 700 }, ...(canWait ? { waitBefore: 'load' } : {}) }, reason: 'The element was there but not ready (covered, moving, disabled or replaced). Wait for the page to load, and try the step again (up to 2 times) when it did not happen.' };
    case 'slow-page':
      return { kind: 'slow-page', change: { resultTimeoutMs: 25000, retry: { times: 1, delayMs: 1000 } }, reason: 'The step sometimes did not reach its next page in time (a slow page, or a click before the page was ready). Wait up to 25 s for the page, and click again once if the page did not change and nothing was sent.' };
    case 'slow-element':
      return { kind: 'slow-element', change: { timeoutMs: longer, ...(canWait ? { waitBefore: 'networkidle' } : {}) }, reason: `The element sometimes appeared late. Wait for the page's requests to finish first, and wait up to ${Math.round(longer / 1000)} s for the element (was ${Math.round(cur / 1000)} s).` };
    default:
      return { kind: 'other', change: { retry: { times: 1, delayMs: 1000 }, timeoutMs: Math.max(cur, 15000) }, reason: 'The step failed now and then for different reasons. Wait longer and try again once when the action did not happen.' };
  }
}

/**
 * Flaky steps of every flow (or one), from the last `runs` runs of each flow: a node that failed in
 * some runs and passed in others, or passed only after a retry. Each has the fix that fits.
 */
export function findFlakySteps(cwd, { flowId = null, runs = 30, minRuns = 3, resolveFlowPath } = {}) {
  const byFlow = new Map();
  for (const s of readRunSummaries(cwd)) {
    if (flowId && s.flowId !== flowId) continue;
    if (s.replayRun || s.dataMode === 'recorded') continue; // replays of one data set say little
    const list = byFlow.get(s.flowId) || [];
    if (list.length < runs) list.push(s);
    byFlow.set(s.flowId, list);
  }
  const out = [];
  for (const [fid, list] of byFlow) {
    if (list.length < minRuns) continue;
    const fp = resolveFlowPath ? resolveFlowPath(cwd, fid) : null;
    const flow = fp && fs.existsSync(fp) ? ensureFlowGraph(readJson(fp, {})) : null;
    const nodes = new Map();
    for (const s of list) {
      for (const r of s.results || []) {
        if (!r.nodeId) continue;
        const n = nodes.get(r.nodeId) || { passed: 0, failed: 0, retried: 0, errors: [], runs: [] };
        if (r.status === 'failed') { n.failed++; n.errors.push(String(r.error || '').split('\n')[0].slice(0, 240)); n.runs.push(s.runId); }
        else { n.passed++; if (r.retries) { n.retried++; n.errors.push(...(r.retryErrors || [])); } }
        nodes.set(r.nodeId, n);
      }
    }
    for (const [nodeId, n] of nodes) {
      const flaky = (n.failed && n.passed) || n.retried;
      if (!flaky) continue;
      const node = flow?.steps?.find((x) => x.id === nodeId) || { id: nodeId };
      const kinds = n.errors.map(failureKind);
      const fix = fixFor(node, kinds.length ? kinds : ['other']);
      const current = Object.fromEntries(FIX_KEYS.filter((k) => node[k] !== undefined).map((k) => [k, node[k]]));
      const applied = !!node.flakyFix;
      out.push({
        id: `${fid}:${nodeId}`,
        flowId: fid,
        flowName: list[0].flowName,
        nodeId,
        label: node.label || node.description || nodeId,
        action: node.action || null,
        passed: n.passed,
        failed: n.failed,
        retried: n.retried,
        rate: Math.round((n.failed / (n.failed + n.passed)) * 100),
        errors: [...new Set(n.errors)].slice(0, 3),
        failedRuns: n.runs.slice(0, 5),
        ...fix,
        current,
        applied,
        appliedFix: node.flakyFix || null,
      });
    }
  }
  return out.sort((a, b) => Number(a.applied) - Number(b.applied) || b.failed - a.failed);
}

/** Write fixes into their flows (fix = an entry from findFlakySteps, or { flowId, nodeId, change }). */
export function applyFlakyFixes(cwd, fixes, { resolveFlowPath, by = 'user' } = {}) {
  const done = [];
  const errors = [];
  const byFile = new Map();
  for (const f of fixes) {
    if (!f.change) { errors.push(`${f.label || f.nodeId}: ${f.reason || 'no fix to write'}`); continue; }
    const fp = resolveFlowPath(cwd, f.flowId);
    if (!fp) { errors.push(`Flow not found: ${f.flowId}`); continue; }
    if (!byFile.has(fp)) byFile.set(fp, []);
    byFile.get(fp).push(f);
  }
  for (const [fp, list] of byFile) {
    const flow = ensureFlowGraph(readJson(fp, {}));
    for (const f of list) {
      const node = flow.steps.find((s) => s.id === f.nodeId);
      if (!node) { errors.push(`${f.nodeId}: no such step in ${path.basename(fp)}`); continue; }
      const prev = node.flakyFix?.prev || Object.fromEntries(FIX_KEYS.map((k) => [k, node[k] ?? null]));
      for (const k of FIX_KEYS) {
        if (f.change[k] !== undefined) node[k] = f.change[k];
      }
      node.flakyFix = { kind: f.kind || 'manual', reason: f.reason || '', at: new Date().toISOString(), by, prev };
      done.push({ flowId: f.flowId, nodeId: f.nodeId, label: node.label || f.nodeId, change: f.change });
    }
    fs.writeFileSync(fp, JSON.stringify(flow, null, 2), 'utf8');
  }
  return { done, errors };
}

/** Take fixes out again (the node's earlier values come back). */
export function undoFlakyFixes(cwd, ids, { resolveFlowPath } = {}) {
  const done = [];
  const errors = [];
  for (const id of ids) {
    const [flowId, nodeId] = String(id).split(':');
    const fp = resolveFlowPath(cwd, flowId);
    if (!fp) { errors.push(`Flow not found: ${flowId}`); continue; }
    const flow = ensureFlowGraph(readJson(fp, {}));
    const node = flow.steps.find((s) => s.id === nodeId);
    if (!node?.flakyFix) { errors.push(`${id}: no fix on this step`); continue; }
    for (const k of FIX_KEYS) {
      const v = node.flakyFix.prev?.[k];
      if (v === null || v === undefined) delete node[k]; else node[k] = v;
    }
    delete node.flakyFix;
    fs.writeFileSync(fp, JSON.stringify(flow, null, 2), 'utf8');
    done.push(id);
  }
  return { done, errors };
}

/** One line for a fix. */
export function changeText(change) {
  if (!change) return 'no change (not a test problem)';
  const parts = [];
  if (change.waitBefore) parts.push(change.waitBefore === 'networkidle' ? 'wait for the page\'s requests first' : Number(change.waitBefore) > 0 ? `wait ${change.waitBefore} ms first` : 'wait for the page to load first');
  if (change.timeoutMs) parts.push(`wait up to ${Math.round(change.timeoutMs / 1000)} s for the element`);
  if (change.resultTimeoutMs) parts.push(`wait up to ${Math.round(change.resultTimeoutMs / 1000)} s for the next page`);
  if (change.retry) parts.push(`retry ${change.retry.times}× when the action did not happen`);
  return parts.join(', ');
}
