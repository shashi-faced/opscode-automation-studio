// 0.10.0 tools: security checks, load tests, test data hooks, Jira / Linear setup, page map.
// runTool in tools.mjs hands these names here.
import fs from 'node:fs';
import { getBrowserSession, closeSession } from './cdp/session.mjs';
import { headerFindings, cookieFindings, pageFindings, inPageFacts, SECURITY_RULES, isLocal } from './security/security.mjs';
import { recordFinding } from './issues/tracker.mjs';
import { runLoad } from './load/load.mjs';
import { readHooks, saveHooks, checkHook, runHooks, hooksText, STAGES } from './data/hooks.mjs';
import { readTrackers, setTracker } from './issues/trackers.mjs';
import { readSecrets } from './flow/secrets.mjs';
import { pageMapInPage, pageMapText } from './story/pageMap.mjs';
import { getRecordingStatus } from './recorder/recorder.mjs';

export const EXTRA_TOOL_DEFS = [
  {
    name: 'automation_security',
    description: 'Security checks (passive, nothing is attacked): security headers (CSP, clickjacking protection, nosniff, HSTS, Referrer-Policy), versions the server gives away, cookie flags (Secure, HttpOnly, SameSite), HTTPS pages that load http files, forms and passwords over http, passwords or tokens in URLs, and CORS that lets any site read answers with the user\'s cookies. flow: replays the flow with the checks on every page it opens; url / urls: opens those pages. Problems are security issues (once per site or page).',
    parameters: {
      type: 'object',
      properties: {
        flow: { type: 'string', description: 'A flow to replay with the checks' },
        url: { type: 'string', description: 'Or a page to check' },
        urls: { type: 'array', items: { type: 'string' }, description: 'Or several pages' },
        env: { type: 'string' }, role: { type: 'string' },
      },
      required: [],
    },
  },
  {
    name: 'automation_load',
    description: 'Load test: many users at once send a flow\'s API calls (its API test, with new data each round and the role\'s saved sign-in) for a while, without a browser. Reports response times (median, 95%, slowest), errors and requests per second for each call and over time; a call over the limits becomes a performance issue. A server that is not on this computer needs the user\'s yes (confirm: true): never load test production without its owners\' agreement. readsOnly: true leaves out calls that create or change data.',
    parameters: {
      type: 'object',
      properties: {
        flow: { type: 'string', description: 'The flow whose calls to send' },
        users: { type: 'number', description: 'Users at once (default 10, at most 200)' },
        durationSec: { type: 'number', description: 'How long (default 30 s, at most 600)' },
        rampUpSec: { type: 'number', description: 'Time to bring all users in (default a third of the time, at most 10 s)' },
        thinkMs: { type: 'number', description: 'Pause of each user between rounds (default 300 ms)' },
        readsOnly: { type: 'boolean', description: 'Only the GET calls' },
        p95Ms: { type: 'number', description: 'Limit: 95% of answers within this (default 2000 ms)' },
        maxErrorRate: { type: 'number', description: 'Limit: % of errors (default 1)' },
        env: { type: 'string' }, baseUrl: { type: 'string' }, role: { type: 'string' },
        confirm: { type: 'boolean', description: 'The user agreed to load this server (needed when it is not on this computer)' },
      },
      required: ['flow'],
    },
  },
  {
    name: 'automation_hooks',
    description: 'Test data setup and reset: commands (the project\'s seed / reset scripts, e.g. "npm run db:reset") or HTTP requests (a test-only endpoint, e.g. POST /test/reset) that run beforeAll / afterAll (once around a batch or a flow run) and beforeEach / afterEach (around every flow run), for the project or one flow. A failed before hook stops the run. list; set { stage, hooks, flow? } replaces a stage\'s hooks; add { stage, hook, flow? }; remove { stage, name | index, flow? }; run { stage, flow? } runs them now. Commands run on this computer: show the user the command and get a yes before saving it.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'set', 'add', 'remove', 'run'], description: 'Default list' },
        stage: { type: 'string', enum: ['beforeAll', 'beforeEach', 'afterEach', 'afterAll'] },
        hooks: { type: 'array', items: { type: 'object' }, description: 'set: [{ name, command, timeoutMs } | { name, request: { method, url (may start with / for the app), headers, body }, expectStatus }] ({{secret:x}}, {{var:x}}, {{baseUrl}} are filled)' },
        hook: { type: 'object', description: 'add: one hook' },
        flow: { type: 'string', description: 'Only for this flow (beforeEach / afterEach)' },
        name: { type: 'string', description: 'remove: the hook name' },
        index: { type: 'number', description: 'remove: its position (0 = first)' },
        env: { type: 'string', description: 'run: environment for relative request URLs' },
      },
      required: [],
    },
  },
  {
    name: 'automation_trackers',
    description: 'Jira and Linear for issues (besides GitHub). list shows what is set up; set { system: "jira", baseUrl, email, project, issueType?, labels?, token? } or { system: "linear", teamId, labels?, apiKey? }. Tokens go to automation/.secrets.json (jira.token, linear.apiKey): better, the user pastes them in the Issues panel, not in the chat. Then automation_issue_export { id, to: "jira" | "linear" } and automation_issue_sync.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'set'], description: 'Default list' },
        system: { type: 'string', enum: ['jira', 'linear'] },
        baseUrl: { type: 'string' }, email: { type: 'string' }, project: { type: 'string' }, issueType: { type: 'string' },
        labels: { type: 'array', items: { type: 'string' } },
        teamId: { type: 'string' }, apiUrl: { type: 'string' },
        token: { type: 'string', description: 'Jira API token (kept as a secret)' },
        apiKey: { type: 'string', description: 'Linear API key (kept as a secret)' },
      },
      required: [],
    },
  },
  {
    name: 'automation_page_map',
    description: 'What a page offers, with a ready target for each thing: headings, forms with their fields (label, type, required, options) and submit button, buttons, links, tables, messages. Use it to plan the steps of a test from a description (a user story or ticket) before recording them with automation_step. Without url: the page open in the browser now.',
    parameters: {
      type: 'object',
      properties: { url: { type: 'string', description: 'Open this page first' } },
      required: [],
    },
  },
];

export const EXTRA_TOOL_NAMES = new Set(EXTRA_TOOL_DEFS.map((t) => t.name));

export async function runExtraTool(name, params, cwd, ctx) {
  try {
    switch (name) {
      case 'automation_security': return security(params, cwd, ctx);
      case 'automation_load': return load(params, cwd, ctx);
      case 'automation_hooks': return hooks(params, cwd, ctx);
      case 'automation_trackers': return trackers(params, cwd);
      case 'automation_page_map': return pageMap(params);
      default: return { ok: false, text: `Unknown tool "${name}".` };
    }
  } catch (e) {
    return { ok: false, text: e.message };
  }
}

async function security(params, cwd, ctx) {
  if (params.flow) {
    const r = await ctx.runTool('automation_flow_run', { flow: params.flow, security: true, env: params.env, role: params.role });
    const s = r.data?.security;
    if (!s) return { ok: false, text: r.text };
    const lines = s.findings.map((f) => `✗ ${f.severity.toUpperCase()} ${SECURITY_RULES[f.rule].title} (${f.scope}): ${f.detail}`);
    return { ok: !s.findings.length, text: `Security checks of ${params.flow}: ${s.pages} page(s) on ${s.sites.join(', ') || '(none)'}.${lines.length ? `\n${lines.join('\n')}` : ' No problems found.'}${r.data?.issues?.opened?.length ? `\nNew issues: ${r.data.issues.opened.join(', ')}` : ''}${r.ok ? '' : `\n(The flow itself failed: ${r.text.split('\n')[0]})`}`, data: { security: s, issues: r.data?.issues, runId: r.data?.runId } };
  }
  const urls = [...(params.urls || []), ...(params.url ? [params.url] : [])].map((u) => (/^https?:/i.test(u) ? u : `https://${u}`));
  if (!urls.length) return { ok: false, text: 'Give "flow", "url" or "urls".' };
  const rec = await getRecordingStatus();
  if (rec.isRecording && rec.alive) return { ok: false, text: 'A recording is running; stop it first.' };
  const session = await getBrowserSession({ headless: false });
  const page = session.context?.newPage ? await session.context.newPage() : session.page;
  const findings = [];
  const opened = [];
  try {
    const seenSites = new Set();
    for (const url of urls.slice(0, 30)) {
      let resp;
      try { resp = await page.goto(url, { waitUntil: 'load', timeout: 30000 }); } catch (e) { findings.push({ url, error: e.message.split('\n')[0] }); continue; }
      const facts = await inPageFacts(page);
      const origin = new URL(page.url()).origin;
      const found = [];
      if (!seenSites.has(origin) && resp) {
        seenSites.add(origin);
        found.push(...headerFindings(page.url(), await resp.allHeaders(), { metaCsp: facts.metaCsp }).map((f) => ({ ...f, scope: origin })));
        found.push(...cookieFindings(page.url(), await page.context().cookies(page.url())).map((f) => ({ ...f, scope: origin })));
      }
      found.push(...pageFindings(page.url(), facts).map((f) => ({ ...f, scope: new URL(page.url()).pathname })));
      for (const f of found) {
        const rule = SECURITY_RULES[f.rule];
        findings.push({ ...f, url: page.url(), severity: rule.severity });
        const r = recordFinding(cwd, { id: `security:${origin}`, name: `Security ${new URL(origin).host}`, feature: 'Security' }, {
          nodeId: rule.scope === 'site' ? 'site' : f.scope, label: f.scope, action: 'security', category: 'security', key: `${f.rule}:${f.scope}`, severity: rule.severity,
          title: `${rule.title} (${f.scope})`, hint: rule.hint, error: f.detail, pageUrl: page.url(), runId: `security-${Date.now()}`,
          reproduce: `automation_security { url: "${url}" }`,
        });
        if (r.opened || r.reopened) opened.push(r.id);
      }
    }
  } finally {
    if (page !== session.page) await page.close().catch(() => {});
    if (!session.isCdp) await closeSession(session);
  }
  const bad = findings.filter((f) => f.rule);
  return {
    ok: bad.length === 0,
    text: `Security checks of ${urls.length} page(s): ${bad.length ? `${bad.length} problem(s)` : 'no problems found'}.\n${bad.map((f) => `✗ ${f.severity.toUpperCase()} ${SECURITY_RULES[f.rule].title} (${f.scope}): ${f.detail}`).join('\n')}${findings.filter((f) => f.error).map((f) => `\n· ${f.url}: ${f.error}`).join('')}${opened.length ? `\nIssues: ${opened.join(', ')}` : ''}${urls.some((u) => isLocal(u)) ? '\n(On this computer HTTPS-only checks are skipped.)' : ''}`,
    data: { findings, issues: opened },
  };
}

async function load(params, cwd, ctx) {
  const fp = ctx.resolveFlowPath(cwd, params.flow);
  if (!fp) return { ok: false, text: `Flow not found: ${params.flow}` };
  const flow = JSON.parse(fs.readFileSync(fp, 'utf8'));
  let r;
  try {
    r = await runLoad(cwd, flow, params, { onProgress: ctx.onProgress });
  } catch (e) {
    return { ok: false, text: e.message, data: { needsConfirm: !!e.needsConfirm } };
  }
  const t = r.total;
  const lines = r.calls.map((c) => `${c.problems.length ? '✗' : '✓'} ${c.name}: ${c.count} calls, median ${c.p50 ?? '-'} ms, 95% ${c.p95 ?? '-'} ms, slowest ${c.max ?? '-'} ms, ${c.errorRate}% errors${c.problems.length ? ` → ${c.problems.join('; ')}${c.issue ? ` (${c.issue})` : ''}` : ''}`);
  return {
    ok: r.ok,
    text: `Load test of ${flow.name} on ${r.target}: ${r.users} users for ${(r.durationMs / 1000).toFixed(0)} s, ${r.rounds} rounds, ${t.count} calls (${t.rps}/s), median ${t.p50 ?? '-'} ms, 95% ${t.p95 ?? '-'} ms, ${t.errorRate}% errors.${r.readsOnly ? ' Reads only.' : ''}\n${lines.join('\n')}\nResults: automation/load/.`,
    data: r,
  };
}

async function hooks(params, cwd, ctx) {
  const action = params.action || 'list';
  const cfg = readHooks(cwd);
  const stage = params.stage;
  if (['set', 'add', 'remove', 'run'].includes(action) && !STAGES.includes(stage)) return { ok: false, text: `Give stage: ${STAGES.join(', ')}.` };
  let flowKey = null;
  if (params.flow) {
    const fp = ctx.resolveFlowPath(cwd, params.flow);
    if (!fp) return { ok: false, text: `Flow not found: ${params.flow}` };
    const f = JSON.parse(fs.readFileSync(fp, 'utf8'));
    flowKey = f.id || f.name;
    if (['set', 'add', 'remove'].includes(action) && !stage.endsWith('Each')) return { ok: false, text: 'A flow has its own beforeEach / afterEach hooks only (beforeAll / afterAll are the project\'s).' };
  }
  const holder = () => {
    if (!flowKey) return cfg;
    cfg.flows[flowKey] = cfg.flows[flowKey] || {};
    return cfg.flows[flowKey];
  };
  if (action === 'set') {
    const list = (params.hooks || []).map(checkHook);
    holder()[stage] = list;
    saveHooks(cwd, cfg);
    return { ok: true, text: `${stage}${flowKey ? ` of ${params.flow}` : ''}: ${list.length ? list.map((h) => h.name).join(', ') : 'none'}.`, data: readHooks(cwd) };
  }
  if (action === 'add') {
    const h = checkHook(params.hook);
    const hld = holder();
    hld[stage] = [...(hld[stage] || []), h];
    saveHooks(cwd, cfg);
    return { ok: true, text: `Added "${h.name}" to ${stage}${flowKey ? ` of ${params.flow}` : ''}. Try it: automation_hooks { action: "run", stage: "${stage}" }.`, data: readHooks(cwd) };
  }
  if (action === 'remove') {
    const hld = holder();
    const list = hld[stage] || [];
    const i = params.index != null ? Number(params.index) : list.findIndex((h) => h.name === params.name);
    if (i < 0 || i >= list.length) return { ok: false, text: `No such hook in ${stage}.` };
    const [gone] = list.splice(i, 1);
    hld[stage] = list;
    saveHooks(cwd, cfg);
    return { ok: true, text: `Removed "${gone.name}" from ${stage}.`, data: readHooks(cwd) };
  }
  if (action === 'run') {
    let flow = null;
    if (params.flow) flow = JSON.parse(fs.readFileSync(ctx.resolveFlowPath(cwd, params.flow), 'utf8'));
    let envName = null, baseUrl = null;
    if (params.env) {
      const { resolveEnv } = await import('./env/environments.mjs');
      const e = resolveEnv(cwd, params.env);
      envName = e?.name; baseUrl = e?.baseUrl;
    }
    const r = await runHooks(cwd, stage, { flow, envName, baseUrl, runId: `manual-${Date.now()}` });
    if (!r.results.length) return { ok: true, text: `No ${stage} hooks.`, data: r };
    return { ok: r.ok, text: `${hooksText(stage, r)}${r.results.filter((x) => x.output).map((x) => `\n${x.name}: ${x.output}`).join('')}`, data: r };
  }
  const describe = (h) => (h.command ? `$ ${h.command}` : `${h.request.method || 'POST'} ${h.request.url}`);
  const lines = [];
  for (const s of STAGES) if (cfg[s].length) lines.push(`${s}: ${cfg[s].map((h) => `${h.name} (${describe(h)})`).join('; ')}`);
  for (const [k, v] of Object.entries(cfg.flows)) for (const s of ['beforeEach', 'afterEach']) if (v[s]?.length) lines.push(`${k} ${s}: ${v[s].map((h) => `${h.name} (${describe(h)})`).join('; ')}`);
  return { ok: true, text: lines.length ? lines.join('\n') : 'No test data hooks yet. Add one: automation_hooks { action: "add", stage: "beforeAll", hook: { name: "Reset the database", command: "npm run db:reset" } }.', data: cfg };
}

function trackers(params, cwd) {
  if ((params.action || 'list') === 'set') {
    const c = setTracker(cwd, params.system, params);
    return { ok: true, text: `${params.system === 'jira' ? `Jira: ${c.baseUrl}, project ${c.project}, type ${c.issueType}` : `Linear: team ${c.teamId}`}.${readSecrets(cwd)[params.system === 'jira' ? 'jira.token' : 'linear.apiKey'] ? '' : ` Add the secret ${params.system === 'jira' ? 'jira.token' : 'linear.apiKey'} to automation/.secrets.json.`} Send an issue: automation_issue_export { id, to: "${params.system}" }.`, data: c };
  }
  const t = readTrackers(cwd);
  const s = readSecrets(cwd);
  return {
    ok: true,
    text: `${t.jira ? `Jira: ${t.jira.baseUrl} project ${t.jira.project}${s['jira.token'] ? '' : ' (token missing)'}` : 'Jira: not set up'}\n${t.linear ? `Linear: team ${t.linear.teamId}${s['linear.apiKey'] ? '' : ' (API key missing)'}` : 'Linear: not set up'}`,
    data: { jira: t.jira ? { ...t.jira, hasToken: !!s['jira.token'] } : null, linear: t.linear ? { ...t.linear, hasKey: !!s['linear.apiKey'] } : null },
  };
}

async function pageMap(params) {
  const session = await getBrowserSession({ headless: false, url: params.url ? (/^https?:/i.test(params.url) ? params.url : `https://${params.url}`) : undefined });
  try {
    await session.page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
    const m = await session.page.evaluate(pageMapInPage);
    return { ok: true, text: pageMapText(m), data: m };
  } finally {
    if (!session.isCdp) await closeSession(session);
  }
}
