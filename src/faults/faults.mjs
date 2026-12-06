// Broken-server tests (0.9.0): replay a flow while one of the API calls it makes fails (a server
// error, no connection, signed out), is slow, or comes back empty, and judge what the user sees:
// a clear message (good), a page that goes on as if it worked, a blank or crashed page, an endless
// spinner, or nothing at all. Problems become error-handling issues.
import fs from 'node:fs';
import path from 'node:path';
import { runFlow } from '../runner/executor.mjs';
import { ensureFlowGraph } from '../flow/graph.mjs';
import { recordFinding, closeFixedFinding, resolveFinding } from '../issues/tracker.mjs';
import { runContext, cleanOpts } from '../env/runContext.mjs';

export const FAULT_KINDS = ['error', 'offline', 'unauthorized', 'slow', 'empty'];
const KIND_TEXT = {
  error: 'fails with a server error (500)',
  offline: 'cannot reach the server (no connection)',
  unauthorized: 'answers "signed out" (401)',
  slow: 'answers slowly',
  empty: 'comes back empty',
};
export const VERDICTS = {
  handled: { ok: true, text: 'handled: the page tells the user' },
  'false-success': { ok: false, severity: 'high', text: 'the page went on as if it worked' },
  broken: { ok: false, severity: 'high', text: 'the page broke (blank or a script error) and says nothing' },
  stuck: { ok: false, severity: 'medium', text: 'it keeps loading and never says what happened' },
  silent: { ok: false, severity: 'medium', text: 'nothing tells the user something went wrong' },
  'no-feedback': { ok: false, severity: 'low', text: 'no loading sign while waiting' },
  'not-called': { ok: true, text: 'the call did not happen in this run' },
};

/** The API calls a flow makes (recorded since 0.6.0): writes (POST/PUT/PATCH/DELETE) and JSON reads. */
export function flowCalls(flow) {
  const f = ensureFlowGraph(flow);
  const out = [];
  for (const n of f.steps || []) {
    for (const [list, write] of [[n.requests || [], true], [n.apiCalls || [], false]]) {
      for (const r of list) {
        const method = String(r.method || 'GET').toUpperCase();
        if (!r.pattern || out.some((c) => c.method === method && c.pattern === r.pattern)) continue;
        out.push({ method, pattern: r.pattern, nodeId: n.id, label: n.label || n.description || n.id, write: write && method !== 'GET', array: r.response?.schema ? r.response.schema.type === 'array' : null });
      }
    }
  }
  return out;
}

/** The kinds to try for a call: writes fail, lose the connection and are slow; reads fail and come back empty. */
export function kindsFor(call, kinds) {
  const want = Array.isArray(kinds) && kinds.length ? kinds.filter((k) => FAULT_KINDS.includes(k)) : call.write ? ['error', 'offline', 'slow'] : ['error', 'empty'];
  return want.filter((k) => k !== 'empty' || !call.write);
}

/** What the page did, from the run's reaction to the broken call. */
export function judge(call, kind, reaction, runOk) {
  if (!reaction) return 'not-called';
  if (kind === 'slow') return reaction.busy ? 'handled' : 'no-feedback';
  if (reaction.blank) return 'broken';
  if (kind === 'empty') return reaction.pageErrors?.length ? 'broken' : 'handled';
  if (reaction.messages?.length) return 'handled';
  if (call.write && (runOk || reaction.wentOn)) return 'false-success';
  if (reaction.busy) return 'stuck';
  if (reaction.pageErrors?.length) return 'broken';
  return 'silent';
}

export function faultsFile(cwd, flowId) {
  return path.join(cwd, 'automation', 'faults', `${String(flowId).replace(/[^a-z0-9_-]+/gi, '-')}.json`);
}

export function readFaultResults(cwd, flowId) {
  try { return JSON.parse(fs.readFileSync(faultsFile(cwd, flowId), 'utf8')); } catch { return null; }
}

/**
 * Run a flow once per call × kind with that call broken. params: { calls: ["POST /api/pay", ...],
 * kinds, delayMs, env, role, healing, headless }. Returns { flow, results, issues }.
 */
export async function runFaultTests(cwd, flowPath, params = {}, { resolveFlowPath, onProgress } = {}) {
  const flow = ensureFlowGraph(JSON.parse(fs.readFileSync(flowPath, 'utf8')));
  const flowId = flow.id || flow.name;
  let calls = flowCalls(flow);
  if (Array.isArray(params.calls) && params.calls.length) {
    const want = params.calls.map((c) => String(c).trim());
    calls = calls.filter((c) => want.some((w) => w === `${c.method} ${c.pattern}` || w === c.pattern));
  }
  calls = calls.slice(0, Math.max(1, Math.min(12, Number(params.maxCalls) || 8)));
  const delayMs = Math.max(500, Math.min(30000, Number(params.delayMs) || 4000));
  const results = [];
  const issues = { opened: [], reopened: [], updated: [], closed: [] };
  if (!calls.length) return { flow, calls, results, issues };
  const rc = runContext(cwd, params, flow, { resolveFlowPath });
  const start = rc.startUrl(flow);
  const session = await rc.open(undefined, { headless: params.headless ?? false });
  try {
    if (rc.role) {
      const s = await rc.prepare(session);
      if (!s.ok) throw new Error(`Could not sign in as ${rc.role}: ${s.error}`);
    }
    const plan = calls.flatMap((c) => kindsFor(c, params.kinds).map((k) => ({ call: c, kind: k })));
    let i = 0;
    for (const { call, kind } of plan) {
      i++;
      onProgress?.({ step: i, total: plan.length, description: `${call.method} ${call.pattern}: ${kind}` });
      if (start && session.page) await session.page.goto(start, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      const fault = { method: call.method, pattern: call.pattern, kind, delayMs, emptyBody: call.array === false ? '{}' : '[]' };
      let run;
      try {
        run = await runFlow(session, flowPath, {
          ...cleanOpts(rc.runOpts),
          cwd,
          faults: [fault],
          faultSlackMs: kind === 'slow' ? delayMs : 0,
          trackIssues: false,
          report: false,
          stepShots: false,
          record: 'off',
          trace: 'off',
          dataMode: 'fresh',
        });
      } catch (e) {
        results.push({ call: `${call.method} ${call.pattern}`, method: call.method, pattern: call.pattern, nodeId: call.nodeId, label: call.label, kind, verdict: 'not-called', ok: true, error: e.message });
        continue;
      }
      const reaction = (run.faultReactions || [])[0] || null;
      const verdict = judge(call, kind, reaction, run.ok);
      const v = VERDICTS[verdict];
      const r = {
        call: `${call.method} ${call.pattern}`, method: call.method, pattern: call.pattern, nodeId: reaction?.nodeId || call.nodeId, label: reaction?.label || call.label, kind, verdict, ok: v.ok,
        severity: v.severity || null, text: v.text, messages: reaction?.messages || [], pageErrors: reaction?.pageErrors || [], busy: !!reaction?.busy,
        runId: run.runId, shot: reaction?.shot ? path.relative(cwd, path.join(run.runDir, reaction.shot)) : null, flowPassed: run.ok,
      };
      results.push(r);
      if (verdict === 'not-called') continue;
      const key = `${kind}:${call.method} ${call.pattern}`;
      if (!v.ok) {
        const f = recordFinding(cwd, { ...flow, id: flowId }, {
          nodeId: r.nodeId, label: r.label, action: 'fault', category: 'error-handling', key, severity: v.severity,
          title: `${flow.name}: when ${call.method} ${call.pattern} ${KIND_TEXT[kind]}, ${v.text}`.slice(0, 180),
          hint: verdict === 'false-success'
            ? 'The app does not check the answer of this call: show an error and stay on the page when the server says no.'
            : verdict === 'stuck' ? 'Stop the loading state when the call fails (catch the error) and show a message with a way to try again.'
              : verdict === 'no-feedback' ? 'Show that something is happening (a spinner, "Saving…", a disabled button) while the call runs.'
                : 'Catch the failed call and show a message that says what happened and what to do.',
          error: `${call.method} ${call.pattern} ${KIND_TEXT[kind]} → ${v.text}${r.pageErrors.length ? `. Script error: ${r.pageErrors[0]}` : ''}`,
          runId: run.runId, runDir: run.runDir, flowPath,
          reproduce: `automation_faults { flow: "${flow.name}", calls: ["${call.method} ${call.pattern}"], kinds: ["${kind}"] }`,
        });
        (f.opened ? issues.opened : f.reopened ? issues.reopened : issues.updated).push(f.id);
        r.issue = f.id;
      } else {
        const closed = closeFixedFinding(cwd, flowId, r.nodeId, 'error-handling', key, run.runId);
        if (closed) issues.closed.push(closed);
        else resolveFinding(cwd, flowId, r.nodeId, 'error-handling', key, run.runId);
      }
    }
  } finally {
    if (start && session.page) await session.page.goto(start, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    await session.close();
  }
  const out = { flowId, flowName: flow.name, at: new Date().toISOString(), calls, results, issues };
  try {
    fs.mkdirSync(path.dirname(faultsFile(cwd, flowId)), { recursive: true });
    fs.writeFileSync(faultsFile(cwd, flowId), JSON.stringify(out, null, 2), 'utf8');
  } catch {}
  return { flow, ...out };
}

export function faultLine(r) {
  const what = `${r.call} ${KIND_TEXT[r.kind] || r.kind}`;
  const mark = r.verdict === 'not-called' ? '·' : r.ok ? '✓' : '✗';
  return `${mark} ${what} → ${r.text}${r.messages?.length ? `: “${r.messages[0]}”` : ''}${r.issue ? ` (${r.issue})` : ''}`;
}
