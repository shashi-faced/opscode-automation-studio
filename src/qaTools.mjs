// 0.6.0 tools: screenshot baselines, speed limits, the test inbox, API tests, devices and browsers.
// runTool in tools.mjs hands these names here.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ensureFlowGraph } from './flow/graph.mjs';
import { approveVisual, readBudgets, saveBudgets } from './runner/checks.mjs';
import { loadIssues, updateIssue, recordFinding, closeFixedFinding } from './issues/tracker.mjs';
import { readEnvConfig, saveEnvConfig, readEnvSecrets, roleSecrets } from './env/environments.mjs';
import { readSecrets } from './flow/secrets.mjs';
import { readVars } from './data/vars.mjs';
import { daemonStatus, daemonFile, listMessages, clearBuiltin, inboxConfig } from './inbox/inbox.mjs';
import { buildSuite, runSuite, freshSubs, readSuite, writeSuite } from './api/apiTests.mjs';
import { availableTargets } from './env/devices.mjs';
import { runContext } from './env/runContext.mjs';

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'opscode-automation.mjs');

export const QA_TOOL_DEFS = [
  {
    name: 'automation_visual_approve',
    description: 'Make a run\'s screenshots the new baselines (the change was intended): all of them, or only some steps. The visual-change issues of those steps are closed. Default: the flow\'s latest run.',
    parameters: {
      type: 'object',
      properties: {
        flow: { type: 'string', description: 'Flow ID, name or path' },
        nodes: { type: 'array', items: { type: 'string' }, description: 'Only these steps (node ids, or "end")' },
        runId: { type: 'string', description: 'The run whose screenshots to take (default the latest run of the flow with screenshots)' },
      },
      required: ['flow'],
    },
  },
  {
    name: 'automation_budgets',
    description: 'Speed limits. Runs measure each page\'s load (server response, DOM ready, load, largest paint) and each step\'s time; over a limit, or much slower than the flow\'s usual (2x the median of its last passing runs and 1 s more), is a performance issue. Without changes it lists the limits and the last run\'s times. Limits in ms: loadMs, lcpMs, ttfbMs, dclMs, stepMs; for the project (default), a flow, a page path, or a flow\'s step.',
    parameters: {
      type: 'object',
      properties: {
        set: { type: 'object', description: 'Limits to set, e.g. { "loadMs": 3000, "lcpMs": 2500 } (null removes one)' },
        flow: { type: 'string', description: 'For this flow (default: the project default)' },
        page: { type: 'string', description: 'For this page path, e.g. "/customers"' },
        node: { type: 'string', description: 'With flow: for this step (stepMs)' },
      },
      required: [],
    },
  },
  {
    name: 'automation_inbox',
    description: 'The test inbox for email steps (sign-up links, one-time codes). "start" runs a small SMTP server on localhost (default port 1025): point the app\'s test mail settings at it. "use" switches to Mailpit or MailHog ({ type, url }), "list" shows the newest messages, "clear" empties the built-in inbox, "stop" stops it.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'start', 'stop', 'list', 'clear', 'use'], description: 'Default status' },
        port: { type: 'number', description: 'start: SMTP port (default 1025)' },
        type: { type: 'string', enum: ['builtin', 'mailpit', 'mailhog'], description: 'use: the inbox kind' },
        url: { type: 'string', description: 'use: Mailpit / MailHog web address, e.g. http://localhost:8025' },
        env: { type: 'string', description: 'use: only for this environment' },
        to: { type: 'string', description: 'list: only messages to this address' },
      },
      required: [],
    },
  },
  {
    name: 'automation_api_tests',
    description: 'API tests from a recorded flow: the requests its pages sent (data-changing calls with their bodies, and JSON reads), each with the expected status and answer shape. "create" writes automation/api/<flow>.api.json; "run" (default; creates the suite first if needed) sends them with the browser\'s sign-in (role), new test data and ids from earlier answers, and reports a changed status or a missing/renamed field as an api-contract issue. Record the flow again (0.6.0+) if it has no request bodies.',
    parameters: {
      type: 'object',
      properties: {
        flow: { type: 'string', description: 'Flow ID, name or path' },
        action: { type: 'string', enum: ['run', 'create', 'show'], description: 'Default run' },
        env: { type: 'string', description: 'Environment to run on' },
        role: { type: 'string', description: 'Role whose sign-in to send' },
      },
      required: ['flow'],
    },
  },
  {
    name: 'automation_targets',
    description: 'Devices and browsers flows can run on (device / browser parameters of automation_flow_run and automation_batch_run), and which browser engines are installed.',
    parameters: { type: 'object', properties: {}, required: [] },
  },
];

export const QA_TOOL_NAMES = new Set(QA_TOOL_DEFS.map((t) => t.name));

export async function runQaTool(name, params, cwd, ctx) {
  try {
    switch (name) {
      case 'automation_visual_approve': return visualApprove(params, cwd, ctx);
      case 'automation_budgets': return budgets(params, cwd, ctx);
      case 'automation_inbox': return inbox(params, cwd);
      case 'automation_api_tests': return apiTests(params, cwd, ctx);
      case 'automation_targets': {
        const t = availableTargets();
        return { ok: true, text: `Browsers: ${t.browsers.map((b) => `${b.name}${b.installed ? '' : ' (not installed: npx playwright install ' + b.name + ')'}`).join(', ')}\nDevices: ${t.devices.map((d) => d.label).join(', ')} (or any Playwright device name)`, data: t };
      }
      default: return { ok: false, text: `Unknown tool "${name}".` };
    }
  } catch (e) {
    return { ok: false, text: e.message };
  }
}

function loadFlow(cwd, ctx, name) {
  const fp = ctx.resolveFlowPath(cwd, name);
  if (!fp) throw new Error(`Flow not found: ${name}`);
  return { fp, flow: ensureFlowGraph(JSON.parse(fs.readFileSync(fp, 'utf8'))) };
}

/** Run summaries of a flow, newest first. */
function runsOf(cwd, flowId) {
  const dir = path.join(cwd, 'automation', 'runs');
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.startsWith('run-')).sort().reverse(); } catch {}
  const out = [];
  for (const n of names) {
    try {
      const s = JSON.parse(fs.readFileSync(path.join(dir, n, 'run-summary.json'), 'utf8'));
      if (s.flowId === flowId) out.push(s);
    } catch {}
  }
  return out;
}

// ---- Screenshots ---------------------------------------------------------------------------------

function visualApprove(params, cwd, ctx) {
  const { flow } = loadFlow(cwd, ctx, params.flow);
  const runs = runsOf(cwd, flow.id || flow.name);
  const run = params.runId ? runs.find((r) => r.runId === params.runId) : runs.find((r) => (r.visual || []).length);
  if (!run) return { ok: false, text: `No run of "${flow.name}" with screenshots. Run it with visual: "check" first.` };
  const done = approveVisual(cwd, flow, run, { nodes: params.nodes });
  if (!done.length) return { ok: false, text: `Nothing to approve in ${run.runId}${params.nodes ? ` for ${params.nodes.join(', ')}` : ''}.` };
  const closed = [];
  const store = loadIssues(cwd);
  for (const d of done) {
    for (const i of store.issues) {
      if (i.category === 'visual-change' && i.flow?.id === (flow.id || flow.name) && i.node?.id === d.nodeId && i.status !== 'closed') {
        updateIssue(cwd, i.id, { status: 'closed', note: `New look approved (${run.runId}).` });
        closed.push(i.id);
      }
    }
  }
  return { ok: true, text: `New baselines from ${run.runId}: ${done.map((d) => `${d.nodeId}${d.was === 'changed' ? ' (was different)' : ''}`).join(', ')}.${closed.length ? ` Closed ${closed.join(', ')}.` : ''}`, data: { runId: run.runId, approved: done, closed } };
}

// ---- Speed limits --------------------------------------------------------------------------------

function budgets(params, cwd, ctx) {
  const b = readBudgets(cwd);
  const fmt = (o) => Object.entries(o || {}).filter(([k, v]) => k !== 'nodes' && v != null).map(([k, v]) => `${k} ${v}`).join(', ') || '(none)';
  if (params.set) {
    let target;
    let where;
    if (params.flow) {
      const { flow } = loadFlow(cwd, ctx, params.flow);
      const id = flow.id || flow.name;
      b.flows[id] ||= {};
      if (params.node) { b.flows[id].nodes ||= {}; target = (b.flows[id].nodes[params.node] ||= {}); where = `${flow.name} › ${params.node}`; }
      else { target = b.flows[id]; where = flow.name; }
    } else if (params.page) {
      const p = String(params.page).startsWith('/') ? params.page : `/${params.page}`;
      target = (b.pages[p] ||= {});
      where = `page ${p}`;
    } else {
      target = b.default;
      where = 'every flow';
    }
    for (const [k, v] of Object.entries(params.set)) {
      if (!['loadMs', 'lcpMs', 'ttfbMs', 'dclMs', 'stepMs'].includes(k)) throw new Error(`Unknown limit "${k}". Use loadMs, lcpMs, ttfbMs, dclMs or stepMs.`);
      if (v == null) delete target[k]; else target[k] = Number(v);
    }
    saveBudgets(cwd, b);
    return { ok: true, text: `Speed limits for ${where}: ${fmt(target)}.`, data: b };
  }
  const lines = [`Project default: ${fmt(b.default)}`];
  for (const [p, v] of Object.entries(b.pages)) lines.push(`Page ${p}: ${fmt(v)}`);
  for (const [f, v] of Object.entries(b.flows)) {
    lines.push(`Flow ${f}: ${fmt(v)}`);
    for (const [n, x] of Object.entries(v.nodes || {})) lines.push(`  ${n}: ${fmt(x)}`);
  }
  let last = null;
  if (params.flow) {
    const { flow } = loadFlow(cwd, ctx, params.flow);
    last = runsOf(cwd, flow.id || flow.name).find((r) => (r.pages || []).length);
    if (last) lines.push(`Last run ${last.runId}: ${last.pages.map((p) => `${new URL(p.url).pathname} load ${p.loadMs ?? '?'} ms, paint ${p.lcpMs ?? '?'} ms`).join('; ')}`);
  }
  return { ok: true, text: lines.join('\n'), data: { budgets: b, lastPages: last?.pages || null } };
}

// ---- Test inbox -----------------------------------------------------------------------------------

async function inbox(params, cwd) {
  const action = params.action || 'status';
  const st = daemonStatus();
  const cfg = readEnvConfig(cwd);
  if (action === 'status') {
    const using = inboxConfig(cfg, params.env || null);
    return { ok: true, text: `${using.type === 'builtin' ? `Built-in inbox: ${st.running ? `running on smtp://127.0.0.1:${st.port}` : 'not running (action "start")'}` : `Using ${using.type} at ${using.url}`}.`, data: { daemon: st, using } };
  }
  if (action === 'start') {
    if (st.running) return { ok: true, text: `The test inbox is already running on port ${st.port}.`, data: st };
    const port = Number(params.port) || 1025;
    fs.mkdirSync(path.dirname(daemonFile()), { recursive: true });
    try { fs.unlinkSync(daemonFile()); } catch {}
    const child = spawn(process.execPath, [BIN, 'inbox-daemon', '--port', String(port)], { detached: true, stdio: 'ignore', env: process.env });
    child.unref();
    const end = Date.now() + 5000;
    while (Date.now() < end) {
      const s = daemonStatus();
      if (s.running && s.pid === child.pid) return { ok: true, text: `Test inbox running: SMTP on 127.0.0.1:${s.port} (no login, no TLS). Set the app's test mail server to it; email steps then read from it.`, data: s };
      await new Promise((r) => setTimeout(r, 100));
    }
    return { ok: false, text: `The test inbox did not start (is port ${port} in use?).` };
  }
  if (action === 'stop') {
    if (!st.running) return { ok: true, text: 'The test inbox is not running.' };
    try { process.kill(st.pid, 'SIGTERM'); } catch {}
    return { ok: true, text: 'Stopped the test inbox.' };
  }
  if (action === 'clear') return { ok: true, text: `Removed ${clearBuiltin()} message(s) from the built-in inbox.` };
  if (action === 'use') {
    const type = params.type || 'builtin';
    if (type !== 'builtin' && !params.url) return { ok: false, text: `${type} needs "url", e.g. http://localhost:8025.` };
    const v = type === 'builtin' ? { type } : { type, url: String(params.url).replace(/\/+$/, '') };
    if (params.env) {
      if (!cfg.environments[params.env]) return { ok: false, text: `No environment "${params.env}".` };
      cfg.environments[params.env].inbox = v;
    } else cfg.inbox = v;
    saveEnvConfig(cwd, cfg);
    return { ok: true, text: `Email steps${params.env ? ` on ${params.env}` : ''} read from ${type}${v.url ? ` at ${v.url}` : ''}.` };
  }
  if (action === 'list') {
    let msgs = await listMessages(inboxConfig(cfg, params.env || null));
    if (params.to) msgs = msgs.filter((m) => (m.to || []).includes(String(params.to).toLowerCase()));
    const top = msgs.slice(0, 15);
    return { ok: true, text: top.length ? top.map((m) => `${m.at} to ${(m.to || []).join(', ')}: ${m.subject}`).join('\n') : 'No messages.', data: { messages: top.map(({ html, ...m }) => ({ ...m, text: String(m.text || '').slice(0, 500) })) } };
  }
  return { ok: false, text: `Unknown action "${action}".` };
}

// ---- API tests ------------------------------------------------------------------------------------

async function apiTests(params, cwd, ctx) {
  const { fp, flow } = loadFlow(cwd, ctx, params.flow);
  const flowId = flow.id || flow.name;
  const action = params.action || 'run';
  let suite = readSuite(cwd, flowId);
  if (action === 'create' || !suite) {
    suite = buildSuite(flow);
    if (!suite.requests.length) return { ok: false, text: `"${flow.name}" has no recorded API calls. Record it again (the recorder keeps the requests its pages send) or check that its pages call an API.` };
    if (!suite.requests.some((r) => r.body != null || r.expect.schema)) return { ok: false, text: `"${flow.name}" was recorded before request bodies were kept (0.6.0). Record it again to make API tests.` };
    const file = writeSuite(cwd, flowId, suite);
    if (action === 'create') return { ok: true, text: `API suite of "${flow.name}": ${suite.requests.length} request(s) in ${path.relative(cwd, file)}:\n${suite.requests.map((r) => `${r.id} ${r.name} → ${r.expect.status}${r.expect.schema ? ' + answer shape' : ''} (from ${r.fromNode})`).join('\n')}`, data: suite };
  }
  if (action === 'show') return { ok: true, text: suite.requests.map((r) => `${r.id} ${r.method} ${r.url} → ${r.expect.status}`).join('\n'), data: suite };

  const rc = runContext(cwd, params, flow, ctx);
  const session = await rc.open(rc.startUrl(flow));
  let results;
  try {
    const signIn = await rc.prepare(session);
    if (!signIn.ok) return { ok: false, text: `Could not run as ${rc.role}: ${signIn.error}` };
    const secrets = roleSecrets({ ...readSecrets(cwd), ...readEnvSecrets(cwd, rc.env?.name) }, rc.role);
    results = await runSuite(session.page.context().request, suite, { baseUrl: rc.env?.baseUrl, subs: freshSubs(cwd, flow), secrets, vars: { ...readVars(cwd, rc.env?.varsEnv), ...(rc.runOpts.vars || {}) } });
  } finally {
    await session.close();
  }
  const runId = `api-${Date.now()}`;
  const issues = [];
  for (const r of results) {
    const key = `api:${r.name}`;
    if (!r.ok && !r.skipped) {
      const f = recordFinding(cwd, flow, {
        nodeId: r.fromNode || r.id, label: r.name, action: 'api', category: 'api-contract', key, severity: (r.status || 0) >= 500 || !r.status ? 'high' : 'medium',
        title: `${r.name}: ${r.error || r.problems.join('; ')}`.slice(0, 160),
        hint: 'The API answers differently from when the flow was recorded: a changed status, or fields missing or of another type. If the change is intended, create the suite again (automation_api_tests { action: "create" }).',
        error: r.error || r.problems.join('\n'), pageUrl: r.url, runId, flowPath: fp,
        reproduce: `automation_api_tests { flow: "${flow.name}" }`,
      });
      issues.push(f.id);
      r.issue = f.id;
    } else if (r.ok) {
      const c = closeFixedFinding(cwd, flowId, r.fromNode || r.id, 'api-contract', key, runId);
      if (c) issues.push(`${c} closed`);
    }
  }
  const passed = results.filter((r) => r.ok).length;
  return {
    ok: passed === results.length,
    text: `API tests of "${flow.name}"${rc.label ? ` (${rc.label})` : ''}: ${passed}/${results.length} passed.\n${results.map((r) => `${r.ok ? 'PASS' : r.skipped ? 'SKIP' : 'FAIL'} ${r.name}${r.status ? ` → ${r.status}` : ''}${r.ms != null ? ` (${r.ms} ms)` : ''}${r.ok ? '' : `: ${r.error || r.problems.join('; ')}`}${r.issue ? ` [${r.issue}]` : ''}`).join('\n')}`,
    data: { results, issues },
  };
}
