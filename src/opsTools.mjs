// 0.8.0 tools: fix flaky steps, run only what a change affects, run reports, alerts.
// runTool in tools.mjs hands these names here.
import fs from 'node:fs';
import path from 'node:path';
import { findFlakySteps, applyFlakyFixes, undoFlakyFixes, changeText } from './runner/flaky.mjs';
import { readChange, affectedFlows } from './impact/affected.mjs';
import { writeRunReport, writeBatchReport, readRun } from './report/report.mjs';
import { readBatch } from './graph/project.mjs';
import { readAlerts, saveAlerts, setChannel, removeChannel, channelLine, sendAlert, sentText, DEFAULT_ON, runAlert } from './alerts/alerts.mjs';
import { execFileSync } from 'node:child_process';
import { runFaultTests, flowCalls, kindsFor, faultLine, readFaultResults, FAULT_KINDS } from './faults/faults.mjs';
import { buildCoverage, coverageFile } from './coverage/coverage.mjs';
import { readCiConfig, saveCiConfig, workflowYaml, workflowFile, runCi, CI_DEFAULTS } from './ci/ci.mjs';
import { readSecrets } from './flow/secrets.mjs';
import { getRecordingStatus } from './recorder/recorder.mjs';

export const OPS_TOOL_DEFS = [
  {
    name: 'automation_flaky',
    description: 'Flaky steps: steps that fail in some runs and pass in others (from the run history), why (the element appears late, is not ready yet, the next page is slow, the server failed, the test data was rejected) and the fix that fits (wait for the page first, wait longer for the element, retry when the action did not happen). list shows them; apply writes the fixes into the flows; undo takes a fix out again. Server failures and rejected data are not hidden by a fix: they are app or data problems.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'apply', 'undo'], description: 'Default list' },
        flow: { type: 'string', description: 'Only this flow (id or name)' },
        ids: { type: 'array', items: { type: 'string' }, description: 'apply / undo: fix ids ("<flowId>:<nodeId>") from list; apply without ids applies every fix of the list (of the flow)' },
        runs: { type: 'number', description: 'Look at the last N runs of each flow (default 30)' },
        minRuns: { type: 'number', description: 'Flows with fewer runs are left out (default 3)' },
      },
      required: [],
    },
  },
  {
    name: 'automation_affected',
    description: 'Which flows a code change affects: from a GitHub PR (pr, with the gh CLI), a git range of the app\'s repository (base...head, or working: true for uncommitted changes), or a list of files / a diff. A flow is picked when the changed lines name its pages or API paths or its elements (labels, button texts, test ids), when automation/affects.json maps the file to it, or (weaker) when the file\'s path looks like its pages. Shared files (package.json, lock files, global styles, the app shell, routes, auth) affect every flow; docs and tests none. The flows they depend on are added. run: true runs them (automation_batch_run options apply).',
    parameters: {
      type: 'object',
      properties: {
        pr: { type: 'number', description: 'A pull request number (gh pr diff)' },
        ghRepo: { type: 'string', description: 'owner/name of the GitHub repository (default: the repository in repo)' },
        repo: { type: 'string', description: 'The app\'s source folder (a git repository); default the workspace' },
        base: { type: 'string', description: 'git: the base (default origin/main, main, ...)' },
        head: { type: 'string', description: 'git: the head (default HEAD)' },
        working: { type: 'boolean', description: 'git: uncommitted changes against base (default HEAD)' },
        files: { type: 'array', items: { type: 'string' }, description: 'Or: changed files' },
        diff: { type: 'string', description: 'Or: a unified diff' },
        includeWeak: { type: 'boolean', description: 'Also run flows matched only by file path (default true)' },
        run: { type: 'boolean', description: 'Run the affected flows (default false: only list them)' },
        parallel: { type: 'number' }, env: { type: 'string' }, role: { type: 'string' }, healing: { type: 'string' }, continueOnError: { type: 'boolean' }, headless: { type: 'boolean' },
      },
      required: [],
    },
  },
  {
    name: 'automation_report',
    description: 'A run report as one HTML file: every step with its picture, the data typed, healed and retried steps, the failure (error, what the page said, failed calls, screenshot), screenshot differences, accessibility and speed, and the issues. For a run (default the latest, or the latest of a flow) or a batch run (batch: id or "latest"). share: true makes one self-contained file (pictures inside) in automation/reports/ to attach or send.',
    parameters: {
      type: 'object',
      properties: {
        run: { type: 'string', description: 'A run id (default latest)' },
        flow: { type: 'string', description: 'The latest run of this flow' },
        batch: { type: 'string', description: 'A batch run id, or "latest"' },
        share: { type: 'boolean', description: 'Pictures inside the file (default true for batches, false for runs)' },
      },
      required: [],
    },
  },
  {
    name: 'automation_alerts',
    description: 'Alerts: send run failures, regressions, new issues and scraper changes to Slack, Microsoft Teams, Discord, any webhook, or email. list shows the channels and triggers; set adds or changes a channel (webhook url or email to + smtp; the url and the SMTP password are kept in automation/.secrets.json, not in the config); remove; on sets the triggers (failure, regression, newIssue, fixed, pass, scrape); test sends a test message (it is a real message: ask the user first). Batch runs send alerts by themselves when channels are set up; flow runs with alert: true.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'set', 'remove', 'on', 'test'], description: 'Default list' },
        channel: { type: 'object', description: 'set: { id, type: slack | teams | discord | webhook | email, url (webhook), to: [emails], smtp: { host, port, secure, user, pass, from }, on: { per-channel triggers } }' },
        id: { type: 'string', description: 'remove / test: the channel id (test: default every channel)' },
        on: { type: 'object', description: 'on: { failure, regression, newIssue, fixed, pass, scrape } true/false' },
        attachReport: { type: 'boolean', description: 'on: attach the HTML report to emails (default true)' },
      },
      required: [],
    },
  },
  {
    name: 'automation_faults',
    description: 'Broken-server tests: replay a flow while one of its API calls fails (server error 500, no connection, signed out 401), is slow, or comes back empty, and check what the user sees. Good: a clear message (or a loading sign while slow, an empty state). Bad: the page goes on as if it worked, a blank or crashed page, an endless spinner, or nothing at all; those become error-handling issues. Without calls, every recorded call of the flow is tried (writes: error, offline, slow; reads: error, empty). One replay per call and kind.',
    parameters: {
      type: 'object',
      properties: {
        flow: { type: 'string', description: 'The flow (id or name)' },
        calls: { type: 'array', items: { type: 'string' }, description: 'Only these calls, e.g. ["POST /api/orders"] (automation_faults with list: true shows them)' },
        kinds: { type: 'array', items: { type: 'string', enum: ['error', 'offline', 'unauthorized', 'slow', 'empty'] }, description: 'What goes wrong (default per call: writes error, offline, slow; reads error, empty)' },
        delayMs: { type: 'number', description: 'slow: how long the answer takes (default 4000)' },
        list: { type: 'boolean', description: 'Only list the calls and the last results, run nothing' },
        env: { type: 'string' }, role: { type: 'string' }, healing: { type: 'string' }, headless: { type: 'boolean' },
      },
      required: ['flow'],
    },
  },
  {
    name: 'automation_coverage',
    description: 'Coverage map: every page and API call of the app and which flows test them. The app\'s pages and calls come from its code (repo: routes of React Router, Vue, Angular, Next.js, Express, Fastify, Flask, FastAPI, Django, Spring, Rails), from exploring it (explore: a URL, or the last automation_explore), from the flows, the runs and API tests. Pages are checked (a flow checks something there), visited, or not tested; calls are checked (verified on replay or by an API test), called, or not tested. Saved in automation/coverage.json.',
    parameters: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'The app\'s code folder to read routes from (default: the workspace, if it has code)' },
        explore: { type: 'string', description: 'Explore the app from this URL first (pages linked from it)' },
        maxPages: { type: 'number', description: 'explore: at most this many pages (default 30)' },
        area: { type: 'string', description: 'Only routes of this area (first part of the path, e.g. orders)' },
      },
      required: [],
    },
  },
  {
    name: 'automation_ci',
    description: 'Checks on every pull request (GitHub Actions). setup writes .github/workflows/automation-studio.yml in the app\'s repository (and automation/ci.json): on each pull request it runs only the flows the change affects (every flow at night), headless in Chrome, posts the result as a comment and a pass/fail check, and keeps the report as a download. show: the settings and the workflow file. preview: run here what the job would run for the current branch (against base) and show the comment it would post. The user commits and pushes the files; secrets go into the repository secret AUTOMATION_SECRETS (the JSON of automation/.secrets.json).',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['setup', 'show', 'preview'], description: 'Default show' },
        repo: { type: 'string', description: 'setup: the app\'s repository folder (default: the git repository of the workspace)' },
        parallel: { type: 'number', description: 'Flows at once in CI (default 3)' },
        env: { type: 'string', description: 'Environment to test in CI (e.g. a staging server)' },
        baseUrl: { type: 'string', description: 'Or the address of the app in the job (e.g. http://localhost:3000 with start)' },
        start: { type: 'string', description: 'Command that starts the app in the job, e.g. "npm ci && npm run build && npm start"' },
        waitFor: { type: 'string', description: 'URL that answers once the app is up, e.g. http://localhost:3000' },
        nightly: { type: 'string', description: 'Cron of the nightly run of every flow (default "0 2 * * *"; "" for none)' },
        failOn: { type: 'string', enum: ['fail', 'never'], description: 'Fail the check when a flow fails (default) or never' },
        agentRef: { type: 'string', description: 'Branch or tag of Automation Studio the job installs (default main)' },
        base: { type: 'string', description: 'preview: compare with this branch (default origin/main, main)' },
      },
      required: [],
    },
  },
];

export const OPS_TOOL_NAMES = new Set(OPS_TOOL_DEFS.map((t) => t.name));

export async function runOpsTool(name, params, cwd, ctx) {
  try {
    switch (name) {
      case 'automation_flaky': return flaky(params, cwd, ctx);
      case 'automation_affected': return affected(params, cwd, ctx);
      case 'automation_report': return report(params, cwd, ctx);
      case 'automation_alerts': return alerts(params, cwd);
      case 'automation_faults': return faults(params, cwd, ctx);
      case 'automation_coverage': return coverage(params, cwd, ctx);
      case 'automation_ci': return ci(params, cwd, ctx);
      default: return { ok: false, text: `Unknown tool "${name}".` };
    }
  } catch (e) {
    return { ok: false, text: e.message };
  }
}

function flaky(params, cwd, ctx) {
  const action = params.action || 'list';
  let flowId = null;
  if (params.flow) {
    const fp = ctx.resolveFlowPath(cwd, params.flow);
    if (!fp) return { ok: false, text: `Flow not found: ${params.flow}` };
    flowId = readFlowId(fp);
  }
  const opts = { flowId, runs: params.runs ?? 30, minRuns: params.minRuns ?? 3, resolveFlowPath: ctx.resolveFlowPath };
  if (action === 'undo') {
    const ids = params.ids || [];
    if (!ids.length) return { ok: false, text: 'Give "ids" of the fixes to take out (automation_flaky list shows them).' };
    const r = undoFlakyFixes(cwd, ids, { resolveFlowPath: ctx.resolveFlowPath });
    return { ok: !r.errors.length, text: `${r.done.length ? `Took out ${r.done.length} fix(es): ${r.done.join(', ')}.` : 'Nothing taken out.'}${r.errors.length ? `\n${r.errors.join('\n')}` : ''}`, data: r };
  }
  const list = findFlakySteps(cwd, opts);
  if (action === 'apply') {
    const want = params.ids?.length ? list.filter((f) => params.ids.includes(f.id)) : list.filter((f) => !f.applied && f.change);
    if (!want.length) return { ok: false, text: params.ids?.length ? `No flaky step with id ${params.ids.join(', ')}.` : 'No fixes to apply.' };
    const r = applyFlakyFixes(cwd, want, { resolveFlowPath: ctx.resolveFlowPath });
    return {
      ok: r.done.length > 0,
      text: `${r.done.length ? `Fixed ${r.done.length} flaky step(s):\n${r.done.map((d) => `• ${d.label}: ${changeText(d.change)}`).join('\n')}` : 'No fix written.'}${r.errors.length ? `\nNot fixed:\n${r.errors.map((e) => `• ${e}`).join('\n')}` : ''}\nRun the flows a few times to check (automation_batch_run).`,
      data: r,
    };
  }
  if (!list.length) return { ok: true, text: `No flaky steps${params.flow ? ` in ${params.flow}` : ''} (a step that failed in some runs and passed in others, in flows with at least ${opts.minRuns} runs).`, data: { flaky: [] } };
  return {
    ok: true,
    text: `${list.length} flaky step(s):\n${list.map((f) => `• ${f.id} ${f.flowName} › ${f.label}: failed ${f.failed} of ${f.failed + f.passed} runs${f.retried ? `, passed after a retry ${f.retried}×` : ''}${f.applied ? ' [fixed]' : ''}\n  ${f.reason}\n  Fix: ${changeText(f.change)}${f.errors[0] ? `\n  Error: ${f.errors[0]}` : ''}`).join('\n')}\n\nApply with automation_flaky { action: "apply", ids }.`,
    data: { flaky: list },
  };
}

function readFlowId(fp) {
  try { return JSON.parse(fs.readFileSync(fp, 'utf8')).id || null; } catch { return null; }
}

async function affected(params, cwd, ctx) {
  const change = readChange(cwd, params);
  const res = affectedFlows(cwd, change, { resolveFlowPath: ctx.resolveFlowPath });
  const pick = res.flows.filter((f) => f.strength !== 'weak' || params.includeWeak !== false);
  const lines = res.flows.map((f) => `• ${f.flowName}${f.feature ? ` (${f.feature})` : ''} [${f.strength}]: ${f.reasons.join('; ')}`);
  const head = `${change.source}: ${res.changedFiles} changed file(s) → ${pick.length} of ${res.total} flow(s) to run.`;
  const notes = [
    res.shared.length ? `Shared files changed (every flow): ${res.shared.join(', ')}` : '',
    res.unmatched.length ? `No flow uses: ${res.unmatched.slice(0, 10).join(', ')}${res.unmatched.length > 10 ? ` +${res.unmatched.length - 10}` : ''} (map them in automation/affects.json if a flow does)` : '',
    res.ignored.length ? `Ignored (docs, tests, images): ${res.ignored.length}` : '',
  ].filter(Boolean);
  if (!params.run || !pick.length) {
    return { ok: true, text: `${head}\n${lines.join('\n') || 'No flow is affected.'}${notes.length ? `\n${notes.join('\n')}` : ''}${pick.length ? '\n\nRun them: automation_affected { ...same, run: true }.' : ''}`, data: { ...res, source: change.source, flowIds: pick.map((f) => f.flowId) } };
  }
  const run = await ctx.runTool('automation_batch_run', {
    flowIds: pick.map((f) => f.flowId),
    continueOnError: params.continueOnError ?? true,
    parallel: params.parallel, env: params.env, role: params.role, healing: params.healing, headless: params.headless,
    title: `Change check (${change.source})`,
  });
  return { ok: run.ok, text: `${head}\n${lines.join('\n')}\n\n${run.text}`, data: { ...res, source: change.source, flowIds: pick.map((f) => f.flowId), run: run.data } };
}

function report(params, cwd, ctx) {
  if (params.batch) {
    const b = readBatch(cwd, params.batch);
    if (!b) return { ok: false, text: 'No batch run yet (automation_batch_run).' };
    const r = writeBatchReport(cwd, b, { share: params.share !== false, title: b.title });
    return { ok: true, text: `Report of ${b.batchId} (${b.passedFlows}/${b.totalFlows} passed): ${r.file} (${Math.round(r.bytes / 1024)} KB${params.share !== false ? ', pictures inside: one file to attach or send' : ''}).`, data: { ...r, batchId: b.batchId } };
  }
  const run = readRun(cwd, params.run || 'latest', params.flow ? (() => { const fp = ctx.resolveFlowPath(cwd, params.flow); return fp ? readFlowId(fp) || params.flow : params.flow; })() : null);
  if (!run) return { ok: false, text: params.run ? `No run ${params.run}.` : 'No runs yet.' };
  const r = writeRunReport(cwd, run, { share: !!params.share });
  return { ok: true, text: `Report of ${run.flowName} (${run.runId}, ${run.ok ? 'passed' : 'failed'}): ${r.file} (${Math.round(r.bytes / 1024)} KB${params.share ? ', pictures inside' : ''}).`, data: { ...r, runId: run.runId } };
}

async function alerts(params, cwd) {
  const action = params.action || 'list';
  if (action === 'set') {
    if (!params.channel) return { ok: false, text: 'Give "channel": { id, type, url | to + smtp }.' };
    const c = setChannel(cwd, params.channel);
    return { ok: true, text: `Saved alert channel ${channelLine(c)}.${c.url?.startsWith('{{secret:') || c.smtp?.pass ? ' The secret part is in automation/.secrets.json.' : ''} Send a test with automation_alerts { action: "test", id: "${c.id}" } (ask the user first).`, data: c };
  }
  if (action === 'remove') {
    if (!params.id) return { ok: false, text: 'Give the channel "id".' };
    return removeChannel(cwd, params.id) ? { ok: true, text: `Removed alert channel ${params.id}.` } : { ok: false, text: `No channel ${params.id}.` };
  }
  if (action === 'on') {
    const cfg = readAlerts(cwd);
    for (const [k, v] of Object.entries(params.on || {})) if (k in DEFAULT_ON) cfg.on[k] = !!v;
    if (params.attachReport !== undefined) cfg.attachReport = !!params.attachReport;
    saveAlerts(cwd, cfg);
    return { ok: true, text: `Alerts on: ${Object.entries(cfg.on).filter(([, v]) => v).map(([k]) => k).join(', ') || 'nothing'}.`, data: cfg };
  }
  if (action === 'test') {
    const cfg = readAlerts(cwd);
    if (!cfg.channels.length) return { ok: false, text: 'No alert channels yet (automation_alerts { action: "set", channel }).' };
    const sent = await sendAlert(cwd, { level: 'info', title: 'Automation Studio: test alert', lines: ['Alerts from this project reach this channel.'], sections: [], kinds: ['test'] }, { only: params.id ? [params.id] : null, test: true });
    return { ok: sent.every((s) => s.ok) && sent.length > 0, text: sentText(sent) || `No channel ${params.id}.`, data: { sent } };
  }
  const cfg = readAlerts(cwd);
  let log = [];
  try { log = JSON.parse(fs.readFileSync(path.join(cwd, 'automation', 'alerts-log.json'), 'utf8')); } catch {}
  return {
    ok: true,
    text: cfg.channels.length ? `Channels:\n${cfg.channels.map((c) => `• ${channelLine(c)}`).join('\n')}\nOn: ${Object.entries(cfg.on).filter(([, v]) => v).map(([k]) => k).join(', ')}${log.length ? `\nLast: ${log[log.length - 1].at} ${log[log.length - 1].title}` : ''}` : 'No alert channels yet. Add one: automation_alerts { action: "set", channel: { id: "team", type: "slack", url } } (the user can paste the webhook in the Alerts panel instead of the chat).',
    data: { ...cfg, log: log.slice(-20).reverse() },
  };
}

// ---- 0.9.0 ----------------------------------------------------------------------------------------

async function faults(params, cwd, ctx) {
  const fp = ctx.resolveFlowPath(cwd, params.flow);
  if (!fp) return { ok: false, text: `Flow not found: ${params.flow}` };
  const flow = JSON.parse(fs.readFileSync(fp, 'utf8'));
  const calls = flowCalls(flow);
  if (!calls.length) return { ok: false, text: `${flow.name} has no recorded API calls (flows recorded before 0.6.0 need recording again, or the pages make no calls).`, data: { calls } };
  if (params.list) {
    const last = readFaultResults(cwd, flow.id || flow.name);
    return { ok: true, text: `${flow.name} makes ${calls.length} call(s):\n${calls.map((c) => `• ${c.method} ${c.pattern} (step ${c.nodeId}: ${c.label}) → tries ${kindsFor(c, params.kinds).join(', ')}`).join('\n')}${last ? `\n\nLast test (${last.at}):\n${last.results.map(faultLine).join('\n')}` : ''}`, data: { calls, last } };
  }
  const rec = await getRecordingStatus();
  if (rec.isRecording && rec.alive) return { ok: false, text: `A recording ("${rec.flowName}") is running; stop it first (automation_record_stop).` };
  const bad = (params.kinds || []).filter((k) => !FAULT_KINDS.includes(k));
  if (bad.length) return { ok: false, text: `Unknown kind(s): ${bad.join(', ')}. Use ${FAULT_KINDS.join(', ')}.` };
  const r = await runFaultTests(cwd, fp, params, { resolveFlowPath: ctx.resolveFlowPath, onProgress: ctx.onProgress });
  if (!r.results.length) return { ok: false, text: params.calls?.length ? `None of ${params.calls.join(', ')} is a call of ${flow.name}. Its calls: ${calls.map((c) => `${c.method} ${c.pattern}`).join(', ')}.` : 'Nothing was tested.' };
  const tested = r.results.filter((x) => x.verdict !== 'not-called');
  const problems = tested.filter((x) => !x.ok);
  const iss = r.issues;
  return {
    ok: problems.length === 0,
    text: `Broken-server tests of ${flow.name}: ${tested.length} tried, ${problems.length ? `${problems.length} problem(s)` : 'all handled'}.\n${r.results.map(faultLine).join('\n')}${iss.opened.length || iss.reopened.length ? `\nIssues: ${[...iss.opened, ...iss.reopened].join(', ')}.` : ''}${iss.closed.length ? ` Closed: ${iss.closed.join(', ')}.` : ''}\nPictures of what the page showed: automation/runs/<run>/faults/.`,
    data: { flowId: r.flowId, results: r.results, issues: iss, calls: r.calls },
  };
}

async function coverage(params, cwd, ctx) {
  let explored = null;
  if (params.explore) {
    const ex = await ctx.runTool('automation_explore', { url: params.explore, maxPages: params.maxPages || 30 });
    if (!ex.ok) return ex;
    explored = ex.data?.pages?.length || 0;
  }
  const repo = params.repo ? path.resolve(cwd, String(params.repo).replace(/^~(?=\/|$)/, process.env.HOME || '~')) : hasCode(cwd) ? cwd : null;
  if (params.repo && !fs.existsSync(repo)) return { ok: false, text: `No folder ${params.repo}.` };
  const map = buildCoverage(cwd, { repo, resolveFlowPath: ctx.resolveFlowPath });
  try { fs.writeFileSync(coverageFile(cwd), JSON.stringify(map, null, 2), 'utf8'); } catch {}
  const area = params.area ? String(params.area).toLowerCase() : null;
  const inArea = (x) => !area || x.route.split('/').filter((s) => s && s !== 'api')[0] === area;
  const s = map.summary;
  const untested = [...map.pages.filter((p) => p.level === 'none' && inArea(p)).map((p) => `page ${p.route}${p.title ? ` "${p.title}"` : ''}${p.file ? ` (${p.file})` : ''}`), ...map.apis.filter((a) => a.level === 'none' && inArea(a)).map((a) => `call ${a.method || 'ANY'} ${a.route}${a.file ? ` (${a.file})` : ''}`)];
  const thin = map.apis.filter((a) => a.level === 'called' && inArea(a)).map((a) => `${a.method || 'ANY'} ${a.route}`);
  const noInventory = !map.sources.code && !map.sources.explored;
  return {
    ok: true,
    text: `Coverage: pages ${s.pages.checked + s.pages.visited}/${s.pages.total} tested (${s.pages.percent}%: ${s.pages.checked} checked, ${s.pages.visited} only visited); API calls ${s.apis.checked + s.apis.called}/${s.apis.total} (${s.apis.percent}%: ${s.apis.checked} checked, ${s.apis.called} only called).${repo ? ` Read ${map.codeFiles} code file(s): ${map.sources.code} route(s).` : ''}${explored != null ? ` Explored ${explored} page(s).` : ''}${noInventory ? '\nOnly what the flows and runs know is listed: give repo (the app\'s code) or explore (its URL) to find the pages and calls no flow tests.' : ''}\n${map.areas.slice(0, 8).map((a) => `• ${a.area}: pages ${a.pages.covered}/${a.pages.total}, calls ${a.apis.covered}/${a.apis.total}`).join('\n')}${untested.length ? `\n\nNot tested (${untested.length}):\n${untested.slice(0, 25).map((x) => `• ${x}`).join('\n')}${untested.length > 25 ? `\n… and ${untested.length - 25} more (automation/coverage.json)` : ''}` : ''}${thin.length ? `\n\nCalled but not checked (no server check or API test): ${thin.slice(0, 10).join(', ')}` : ''}`,
    data: map,
  };
}

function hasCode(dir) {
  return ['package.json', 'src', 'app', 'pages', 'requirements.txt', 'pyproject.toml', 'manage.py', 'pom.xml', 'build.gradle', 'Gemfile', 'go.mod', 'composer.json'].some((f) => fs.existsSync(path.join(dir, f)));
}

function gitRoot(dir) {
  try { return execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; }
}

async function ci(params, cwd, ctx) {
  const action = params.action || 'show';
  const pick = Object.fromEntries(Object.keys(CI_DEFAULTS).filter((k) => params[k] !== undefined).map((k) => [k, params[k]]));
  if (action === 'setup') {
    const repoDir = params.repo ? path.resolve(cwd, String(params.repo).replace(/^~(?=\/|$)/, process.env.HOME || '~')) : cwd;
    const root = gitRoot(repoDir);
    if (!root) return { ok: false, text: `${repoDir} is not a git repository. Give repo: the folder of the app's repository (where .github/ goes).` };
    const rel = path.relative(root, cwd);
    if (rel.startsWith('..')) return { ok: false, text: `The automation workspace (${cwd}) is not inside that repository (${root}); the job could not find the flows. Keep automation/ in the app's repository.` };
    const cfg = saveCiConfig(cwd, { ...readCiConfig(cwd), ...pick, workspace: rel || '.' });
    if (cfg.start && !cfg.baseUrl && !cfg.env) return { ok: false, text: 'With "start", give baseUrl too (the address the started app answers on, e.g. http://localhost:3000).' };
    const yml = workflowYaml(cfg);
    const file = workflowFile(root);
    const existed = fs.existsSync(file);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, yml, 'utf8');
    const keys = Object.keys(readSecrets(cwd));
    const where = cfg.baseUrl ? `on ${cfg.baseUrl}${cfg.start ? ' (started in the job)' : ''}` : cfg.env ? `on the "${cfg.env}" environment` : 'on the addresses the flows were recorded on (they must be reachable from GitHub)';
    return {
      ok: true,
      text: `${existed ? 'Updated' : 'Wrote'} ${path.relative(cwd, file) || file} and automation/ci.json. On every pull request the job runs the flows the change affects ${where}, ${cfg.parallel} at a time${cfg.nightly ? `, and every flow on the schedule "${cfg.nightly}"` : ''}; it comments the result and ${cfg.failOn === 'never' ? 'never fails the check' : 'fails the check when a flow fails'}.\nNext (the user does these):\n1. Commit and push .github/workflows/automation-studio.yml, automation/ci.json and automation/ (flows).\n2. ${keys.length ? `In GitHub: Settings → Secrets and variables → Actions → New repository secret AUTOMATION_SECRETS = the JSON of automation/.secrets.json (keys: ${keys.join(', ')}).` : 'No secrets are needed now (automation/.secrets.json is empty).'}\n3. If the Automation Studio repository is private, add a secret AUTOMATION_STUDIO_TOKEN (a token that can read it).\nautomation_ci { action: "preview" } shows here what a pull request from this branch would get.`,
      data: { file: path.relative(cwd, file), root, config: cfg, yaml: yml, secrets: keys },
    };
  }
  if (action === 'preview') {
    const r = await runCi(cwd, { base: params.base, out: path.join('automation', 'ci-preview'), headless: params.headless ?? true }, { runTool: ctx.runTool, resolveFlowPath: ctx.resolveFlowPath });
    return { ok: r.ok, text: `What a pull request from this branch would get (files in automation/ci-preview/):\n\n${r.summary}`, data: { ...r, result: undefined, batch: r.result.batch ? { ok: r.result.batch.ok, passedFlows: r.result.batch.passedFlows, totalFlows: r.result.batch.totalFlows, report: r.result.batch.report } : null, affected: r.result.affected } };
  }
  const cfg = readCiConfig(cwd);
  const root = gitRoot(cwd);
  const file = root ? workflowFile(root) : null;
  const has = file && fs.existsSync(file);
  return { ok: true, text: `${has ? `Pull-request checks are set up: ${path.relative(cwd, file)}.` : 'No pull-request checks yet (automation_ci { action: "setup" }).'}\nSettings: ${JSON.stringify(cfg)}`, data: { config: cfg, file: has ? path.relative(cwd, file) : null, root } };
}

export { runAlert };
