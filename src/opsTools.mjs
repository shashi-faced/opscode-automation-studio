// 0.8.0 tools: fix flaky steps, run only what a change affects, run reports, alerts.
// runTool in tools.mjs hands these names here.
import fs from 'node:fs';
import path from 'node:path';
import { findFlakySteps, applyFlakyFixes, undoFlakyFixes, changeText } from './runner/flaky.mjs';
import { readChange, affectedFlows } from './impact/affected.mjs';
import { writeRunReport, writeBatchReport, readRun } from './report/report.mjs';
import { readBatch } from './graph/project.mjs';
import { readAlerts, saveAlerts, setChannel, removeChannel, channelLine, sendAlert, sentText, DEFAULT_ON, runAlert } from './alerts/alerts.mjs';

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
];

export const OPS_TOOL_NAMES = new Set(OPS_TOOL_DEFS.map((t) => t.name));

export async function runOpsTool(name, params, cwd, ctx) {
  try {
    switch (name) {
      case 'automation_flaky': return flaky(params, cwd, ctx);
      case 'automation_affected': return affected(params, cwd, ctx);
      case 'automation_report': return report(params, cwd, ctx);
      case 'automation_alerts': return alerts(params, cwd);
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

export { runAlert };
