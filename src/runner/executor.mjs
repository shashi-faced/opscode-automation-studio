import fs from 'node:fs';
import path from 'node:path';
import { SelectorResolver } from './resolver.mjs';
import { FlightRecorder } from '../telemetry/flightRecorder.mjs';
import { reasonAboutStepFailure, captureViewportInteractiveElements } from '../ai/reasoningEngine.mjs';
import { recordHeal, rejectedTargets, decideHeals } from './heal.mjs';
import { rebaseFlow, readEnvSecrets, roleSecrets, readEnvConfig } from '../env/environments.mjs';
import { createChecker, changedPage } from './checks.mjs';
import { inboxConfig, runEmailStep, lastTypedEmail } from '../inbox/inbox.mjs';
import { loadScraper } from '../scrape/store.mjs';
import { runScraper } from '../scrape/run.mjs';
import { ensureFlowGraph, getNode, nextNodeId, resolveValue, samePage, pagePattern } from '../flow/graph.mjs';
import { evaluateCondition } from '../flow/targets.mjs';
import { readSecrets } from '../flow/secrets.mjs';
import { robustClick, robustFill, robustPress } from '../flow/input.mjs';
import { planRunData, stepForRun, readHistory, readRunValues, rememberValues } from '../data/runData.mjs';
import { recordRunIssues } from '../issues/tracker.mjs';
import { scopeFor, resolveUploadFiles } from '../flow/frames.mjs';
import { readVars, saveVars, extractFrom } from '../data/vars.mjs';
import { requestPattern } from '../recorder/recorder.mjs';
import { writeRunReport } from '../report/report.mjs';
import { createSecurityChecker } from '../security/security.mjs';
import { startRecording } from './recording.mjs';
import { createActorPool, actorOf, flowActors } from './actors.mjs';
import { fillTotp, totpNames } from '../data/totp.mjs';
import { togetherGroup, TOGETHER_ACTIONS, usersExpectText, usersCountOk } from './together.mjs';
import { readFileContent, checkFile, contentPreview, notableLines } from '../files/read.mjs';

/**
 * Requests saved on a node while recording (POST/PUT/PATCH/DELETE after the action) must happen
 * again and succeed. `logs` are the flight recorder's network logs.
 */
export async function checkStepRequests(step, logs, since, { timeoutMs = 6000 } = {}) {
  const wanted = (step.requests || []).filter((r) => !r.status || r.status < 400);
  if (!wanted.length || !Array.isArray(logs)) return [];
  const end = Date.now() + timeoutMs;
  const seen = [];
  for (const w of wanted) {
    let hit = null;
    const same = (l) => l.timestamp >= since && String(l.method).toUpperCase() === w.method && requestPattern(l.url) === w.pattern;
    // a page that goes on to another page right after the answer cancels reading its body: that
    // shows as an "aborted" entry next to the answer, so an answered entry counts first
    const answered = (l) => !l.failed && l.status > 0 && l.status < 400;
    let abortedSince = 0;
    while (true) {
      const all = logs.filter(same);
      hit = all.find(answered) || null;
      if (all.length && !abortedSince) abortedSince = Date.now();
      // only "aborted" for 1.5 s: it was cancelled before it got an answer
      if (hit || Date.now() > end || (abortedSince && Date.now() - abortedSince > 1500)) { hit = hit || all[0] || null; break; }
      // an entry that is not an "aborted" one is final
      if (all.some((l) => !/ERR_ABORTED/.test(String(l.errorText || '')))) { hit = all.find((l) => !/ERR_ABORTED/.test(String(l.errorText || ''))); break; }
      await new Promise((r) => setTimeout(r, 150));
    }
    if (!hit) throw new Error(`Expected the app to send ${w.method} ${w.pattern} (it did when recorded), but no such request was made`);
    if (hit.failed || hit.status >= 400) throw new Error(`Server call failed: ${w.method} ${w.pattern} -> ${hit.status || hit.errorText || 'no response'}`);
    seen.push({ method: w.method, pattern: w.pattern, status: hit.status });
  }
  return seen;
}

/** Texts the page shows about a problem: alerts, error boxes, field validation messages. */
async function capturePageMessages(page) {
  if (!page || typeof page.evaluate !== 'function') return [];
  return page.evaluate(() => {
    const out = [];
    const add = (t) => {
      const s = String(t || '').replace(/\s+/g, ' ').trim();
      if (s && s.length <= 300 && !out.includes(s)) out.push(s);
    };
    const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const sel = '[role=alert], [aria-live=assertive], .error, .errors, .alert-danger, .alert-error, .invalid-feedback, .field-error, .form-error, .text-danger, .toast-error, [id*=error i], [class*=error-message i]';
    document.querySelectorAll(sel).forEach((el) => { if (visible(el)) add(el.innerText); });
    document.querySelectorAll('input, select, textarea').forEach((el) => {
      if (el.validationMessage && el.willValidate && !el.checkValidity()) add(`${el.labels?.[0]?.innerText || el.name || el.id}: ${el.validationMessage}`);
    });
    return out.slice(0, 5);
  }).catch(() => []);
}

const ACTION_SETTLE = new Set(['click', 'press', 'select', 'check', 'uncheck', 'dialog', 'goto', 'navigate']);
const RESULT_CHECK_ACTIONS = new Set(['goto', 'navigate', 'click', 'press', 'select', 'check', 'uncheck', 'drag', 'dialog']);

/** After an action that changed the page while recording, wait until replay reaches the same page. */
async function checkStepResult(page, step, timeoutMs = 10000) {
  const res = step.result;
  if (!page || !res || !res.url || !res.observed) return;
  const before = step.page?.url || (step.action === 'goto' || step.action === 'navigate' ? null : null);
  if (before && samePage(before, res.url)) return; // the action did not change the page
  const end = Date.now() + timeoutMs;
  while (!samePage(page.url(), res.url)) {
    if (Date.now() > end) {
      throw new Error(`Expected this step to lead to ${pagePattern(res.url)}, but the page is ${page.url()}`);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
}

/**
 * A step with a retry fix runs again only when its action did not happen: the page is the same
 * and the step sent nothing that changes data (so a Save is never sent twice).
 */
export function mayRetry(rawStep, act, err, beforeUrl, page, telemetry) {
  const msg = String(err?.message || err || '');
  if (/Expected the app to send|Server call failed|Missing value|Unsupported automation step/i.test(msg)) return false;
  if (['email', 'scrape', 'extract', 'goto', 'navigate', 'dialog', 'decision'].includes(act)) return false;
  const now = typeof page?.url === 'function' ? page.url() : null;
  if (beforeUrl && now && !samePage(beforeUrl, now)) return false;
  const sent = (telemetry?.networkCalls || []).some((c) => !['GET', 'HEAD', 'OPTIONS'].includes(String(c.method || 'GET').toUpperCase()));
  return !sent;
}

/**
 * Executes an action on a Playwright locator
 */
/**
 * Runs one action on an element. Clicks, typing and keys go through robust* helpers: real input
 * first, then in-page events if the page never got it (see src/flow/input.mjs).
 */
async function executeLocatorAction(locator, act, step) {
  const real = typeof locator?.page === 'function' && typeof locator?.boundingBox === 'function';
  switch (act) {
    case 'hover':
      await locator.hover({ timeout: Number(step.timeoutMs) || 5000 });
      break;
    case 'upload':
      await locator.setInputFiles(step.uploadPaths || [], { timeout: Number(step.timeoutMs) || 5000 });
      break;
    case 'click':
      if (real) await robustClick(locator.page(), locator);
      else await locator.click({ timeout: Number(step.timeoutMs) || 5000 });
      break;
    case 'fill':
      if (real) await robustFill(locator, step.value);
      else await locator.fill(String(step.value ?? ''), { timeout: Number(step.timeoutMs) || 5000 });
      break;
    case 'select':
      if (step.pickAnyOption && real) {
        const options = await locator.evaluate((el) => [...el.options].filter((o) => !o.disabled && o.value !== '' && !/^(select|choose|--)/i.test(o.text.trim())).map((o) => o.value));
        if (!options.length) throw new Error('The list has no options to choose from');
        step.value = options[Math.floor((step.random ? step.random() : Math.random()) * options.length)];
      }
      await locator.selectOption(String(step.value ?? ''), { timeout: Number(step.timeoutMs) || 5000 });
      break;
    case 'check':
    case 'uncheck': {
      const want = act === 'check';
      if (!real) {
        await (want ? locator.check({ timeout: Number(step.timeoutMs) || 5000 }) : locator.uncheck({ timeout: Number(step.timeoutMs) || 5000 }));
        break;
      }
      if ((await locator.isChecked()) !== want) await robustClick(locator.page(), locator);
      if ((await locator.isChecked()) !== want) throw new Error(`Box did not become ${want ? 'checked' : 'unchecked'}`);
      break;
    }
    case 'press':
      if (real) await robustPress(locator.page(), locator, step.key || 'Enter');
      else await locator.press(step.key || 'Enter', { timeout: Number(step.timeoutMs) || 5000 });
      break;
    case 'assert':
    case 'assert_visible': {
      const isVisible = await locator.isVisible({ timeout: Number(step.timeoutMs) || 5000 });
      if (!isVisible) {
        throw new Error(`Assertion failed: element "${step.description}" is not visible`);
      }
      break;
    }
    default:
      break;
  }
}

/**
 * Executes an automation test flow against a Playwright page session with full telemetry,
 * real-time AI healing, and diagnostic run persistence.
 */
export async function runFlow(session, flowInput, options = {}) {
  let flow;
  let flowFilePath = null;

  if (typeof flowInput === 'string') {
    let resolved = flowInput;
    if (fs.existsSync(resolved)) {
      if (fs.statSync(resolved).isDirectory()) {
        resolved = path.join(resolved, 'flow.json');
      }
      flowFilePath = resolved;
      flow = JSON.parse(fs.readFileSync(resolved, 'utf8'));
    } else {
      try {
        flow = JSON.parse(flowInput);
      } catch {
        throw new Error(`Flow file not found: ${flowInput}`);
      }
    }
  } else {
    flow = flowInput;
  }
  flow = ensureFlowGraph(JSON.parse(JSON.stringify(flow)));
  // Another environment: the recorded site's URLs move to its base URL (see src/env/environments.mjs)
  if (options.baseUrl) flow = rebaseFlow(flow, options.baseUrl);
  // Self-healing: 'auto' (default) heals lost elements and writes the new target into the flow;
  // 'suggest' heals for this run and keeps the new target as a suggestion; 'off' fails the step.
  const healingMode = ['suggest', 'off'].includes(options.healing) ? options.healing : 'auto';
  const heals = [];
  const scrapes = [];

  // the flow's own user's page; a step of another user (step.actor) runs on that user's page
  const mainPage = session?.page || null;
  let page = mainPage;
  if (typeof page?.bringToFront === 'function') {
    await page.bringToFront().catch(() => {});
  }

  const steps = Array.isArray(flow.steps) ? flow.steps : [];
  const baseTimeout = options.timeout || 5000;
  const resolver = new SelectorResolver({ defaultTimeout: baseTimeout });
  // a flaky-step fix may retry a step whose action did not happen (see src/runner/flaky.mjs)
  let retryState = { at: -1, n: 0, errors: [] };

  // Initialize CDP Flight Recorder Telemetry
  const mainRecorder = new FlightRecorder(page, {
    maskCredentials: options.maskCredentials !== false,
  });
  mainRecorder.start();
  let recorder = mainRecorder;
  const recorders = [mainRecorder];
  // other users of the flow (0.11.0, src/runner/actors.mjs): their own signed-in browser contexts
  const mainRole = options.role || flow.role || null;
  const actorPool = steps.some((s) => actorOf(s, mainRole)) ? createActorPool({ session, cwd: options.cwd || process.cwd(), flow, options }) : null;
  const actorState = new Map();
  // files the flow downloads (0.11.0, src/files/read.mjs), kept in the run folder and checked
  const downloads = [];
  // probe: what each page shows before and after each step (test strength, src/quality/strength.mjs)
  const probe = [];
  // sabotage: server calls are broken to see whether the flow notices (the checks stay on)
  const sabotage = options.faultsMode === 'sabotage';

  // Setup Run Persistence Directories
  const cwd = options.cwd || process.cwd();
  const flowSlug = (flow.id || flow.name || 'unnamed-flow')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-');
  const runTimestamp = Date.now();
  const runId = `run-${runTimestamp}-${flowSlug}`;
  const runDir = path.join(cwd, 'automation', 'runs', runId);
  const stepsDir = path.join(runDir, 'steps');
  const failuresDir = path.join(runDir, 'failures');

  try {
    fs.mkdirSync(stepsDir, { recursive: true });
    fs.mkdirSync(failuresDir, { recursive: true });
  } catch {}

  const results = [];
  let passedCount = 0;
  let failedCount = 0;
  let healedCount = 0;
  const flowStartTime = Date.now();

  // Walk the flow graph from its entry (or options.fromNode), following decisions.
  const allSecrets = { ...readSecrets(cwd), ...readEnvSecrets(cwd, options.envName), ...(options.secrets || {}) };
  const secrets = roleSecrets(allSecrets, options.role);
  // another user's steps: role.x is that user's own secret (<role>.x)
  const secretsOf = (who) => (who ? roleSecrets(allSecrets, who) : secrets);
  const inputs = options.inputs || {};
  // Form data for this run: new values from each field's data rule ("fresh", the default), the
  // recorded values ("recorded"), or the values of an earlier run (replayRun).
  const dataMode = options.dataMode === 'recorded' ? 'recorded' : 'fresh';
  const replayValues = options.replayRun ? readRunValues(cwd, options.replayRun) : null;
  const plan = planRunData(flow, { mode: dataMode, seed: options.seed, history: readHistory(cwd), replayValues, overrides: options.overrides || null, overrideSource: options.overrideSource || 'given' });
  const dataUsed = [];
  const typedValues = [];
  // screenshots, accessibility and speed (src/runner/checks.mjs)
  const checker = createChecker({
    cwd, flow, flowPath: flowFilePath, runId, runDir, options,
    generatedValues: () => [...dataUsed.filter((d) => d.source !== 'recorded' && d.source !== 'secret').map((d) => d.value), ...Object.values(varsSet)],
  });
  // security checks of every page the run opens (src/security/security.mjs)
  const security = createSecurityChecker({ cwd, flow, runId, runDir, options });
  security.attach(page);
  // a recording (screencast) and a Playwright trace, kept when the run fails (src/runner/recording.mjs)
  const recording = await startRecording(session, { runDir, mode: options.record || 'failures', trace: options.trace || 'failures' }).catch(() => null);
  let lastStepStart = 0;
  let prevStepStart = 0;
  // Variables: saved ones (from earlier flows), plus any given for this run; values set during the
  // run (exportAs, extract) are saved at the end.
  const vars = { ...readVars(cwd, options.varsEnv), ...(options.vars || {}) };
  const resolveOpts = (nodeId) => ({ healing: healingMode === 'off' ? 'off' : 'on', rejected: rejectedTargets(cwd, flow.id || flowSlug, nodeId) });
  const varsSet = {};
  // Browser dialogs: answered as the flow's next "dialog" node says (armed before the action).
  let dialogPolicy = null;
  let dialogSeen = null;
  const onDialog = async (dialog) => {
    dialogSeen = { type: dialog.type(), message: dialog.message(), at: Date.now() };
    try {
      if (dialogPolicy && dialogPolicy.accept === false) await dialog.dismiss();
      else if (dialogPolicy) await dialog.accept(dialogPolicy.text != null ? String(dialogPolicy.text) : undefined);
      else await dialog.dismiss();
    } catch {}
    if (!dialogPolicy) unexpectedDialogs.push({ type: dialogSeen.type, message: String(dialogSeen.message).slice(0, 200), nodeId: currentId });
  };
  const unexpectedDialogs = [];
  if (page && typeof page.on === 'function') page.on('dialog', onDialog);
  // Broken-server tests (0.9.0, src/faults/faults.mjs): chosen API calls fail, are slow or come
  // back empty, and what the page shows right after is kept (faultReactions).
  const faults = Array.isArray(options.faults) ? options.faults : [];
  const faultHits = [];
  const faultReactions = [];
  const pageErrors = [];
  const faultOf = (method, url) => faults.find((f) => f.method === String(method).toUpperCase() && f.pattern === requestPattern(url));
  const onPageError = (e) => pageErrors.push(String(e?.message || e).split('\n')[0].slice(0, 300));
  const faultUrl = (u) => faults.some((f) => f.pattern === requestPattern(u.href || String(u)));
  const faultRoute = async (route) => {
    const req = route.request();
    const f = faultOf(req.method(), req.url());
    if (!f) return route.fallback();
    faultHits.push({ at: Date.now(), method: f.method, pattern: f.pattern, kind: f.kind, url: req.url(), errorsAt: pageErrors.length });
    if (f.kind === 'offline') return route.abort('internetdisconnected');
    if (f.kind === 'slow') { await new Promise((r) => setTimeout(r, Number(f.delayMs) || 4000)); return route.continue().catch(() => {}); }
    if (f.kind === 'empty') return route.fulfill({ status: 200, contentType: 'application/json', body: f.emptyBody || '[]' });
    if (f.kind === 'unauthorized') return route.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"Unauthorized (made by Automation Studio to test error handling)"}' });
    return route.fulfill({ status: Number(f.status) || 500, contentType: 'application/json', body: '{"error":"Internal server error (made by Automation Studio to test error handling)"}' });
  };
  if (faults.length && page && typeof page.route === 'function') {
    await page.route(faultUrl, faultRoute);
    page.on('pageerror', onPageError);
  }
  // the value a node typed in this run (for {{node:id}} in emails and download checks)
  const nodeValueOf = (id) => {
    const used = [...dataUsed].reverse().find((d) => d.nodeId === id);
    return used ? used.value : plan.values[id]?.value ?? getNode(flow, id)?.value;
  };
  /** What the page shows: its text lines, a loading sign, a blank page. */
  const pageState = async () => pageStateOf(page);
  const pageStateOf = async (pg) => {
    try {
      return await pg.evaluate(() => {
        const vis = (el) => { const r = el.getBoundingClientRect(); const st = getComputedStyle(el); return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none'; };
        const text = document.body ? document.body.innerText || '' : '';
        const busyEl = [...document.querySelectorAll('[aria-busy="true"], [role=progressbar], .spinner, .loading, .loader, [class*="spinner" i], [class*="skeleton" i]')].some(vis);
        const disabled = [...document.querySelectorAll('button[disabled], [role=button][aria-disabled="true"]')].filter(vis).length;
        const alerts = [...document.querySelectorAll('[role=alert], [role=status], [aria-live], .error, .alert, .toast, .notification, .invalid-feedback, [class*="error" i], [class*="toast" i]')].filter(vis).map((e) => (e.innerText || '').replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 10);
        return { lines: text.split('\n').map((x) => x.replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 500), busyEl, disabled, alerts, textLen: text.trim().length };
      });
    } catch {
      return { lines: [], busyEl: false, disabled: 0, alerts: [], textLen: 0 };
    }
  };
  const ERRORISH = /error|fail|wrong|try again|unable|could ?n[o']t|can ?n[o']t|problem|unavailable|offline|no (internet|connection)|network|timed? ?out|went wrong|not (saved|available)|sign in again|session (has )?expired|denied/i;
  const BUSYISH = /\b(loading|saving|paying|processing|please wait|submitting|sending|updating)\b|…\s*$/im;
  /** After the step that made a broken call: what the user is shown (or not). */
  const observeFault = async (rawStep, stepIndex, hitsBefore, before, beforeUrl) => {
    if (!faults.length || !page || faultReactions.some((r) => r.stepIndex === stepIndex)) return;
    const until = Date.now() + 1200;
    while (faultHits.length === hitsBefore && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
    if (faultHits.length === hitsBefore) return;
    const hit = faultHits[hitsBefore];
    let st;
    let messages = [];
    const newLines = (x) => x.lines.filter((l) => !before.lines.includes(l));
    if (hit.kind === 'slow') {
      await new Promise((r) => setTimeout(r, Math.min(1200, (Number(faults.find((f) => f.pattern === hit.pattern)?.delayMs) || 4000) / 3)));
      st = await pageState();
    } else {
      const end = Date.now() + (Number(options.faultObserveMs) || 4000);
      do {
        await new Promise((r) => setTimeout(r, 300));
        st = await pageState();
        messages = [...new Set([...st.alerts.filter((a) => ERRORISH.test(a)), ...newLines(st).filter((l) => ERRORISH.test(l) && l.length < 300)])].slice(0, 5);
      } while (!messages.length && Date.now() < end);
    }
    const busy = st.busyEl || st.disabled > before.disabled || newLines(st).some((l) => BUSYISH.test(l)) || st.alerts.some((a) => BUSYISH.test(a));
    const now = page.url();
    const res = rawStep.result;
    const wentOn = !!(res?.url && res.observed && beforeUrl && !samePage(beforeUrl, res.url) && samePage(now, res.url));
    let shot;
    try {
      const f = path.join(runDir, 'faults', `step-${stepIndex}.jpg`);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      await page.screenshot({ path: f, type: 'jpeg', quality: 60, timeout: 5000 });
      shot = path.relative(runDir, f);
    } catch {}
    faultReactions.push({ stepIndex, nodeId: rawStep.id, label: rawStep.label || rawStep.description || rawStep.id, kind: hit.kind, method: hit.method, pattern: hit.pattern, messages, busy, blank: st.textLen < 5, pageErrors: pageErrors.slice(hit.errorsAt), url: now, wentOn, shot });
  };
  /** The page and recorder of a user of the flow (null: the flow's own); others are opened once. */
  const openUser = async (who) => {
    if (!who) return { page: mainPage, recorder: mainRecorder, first: false, error: null };
    let a = actorState.get(who);
    let first = false;
    if (!a) {
      try {
        const s = await actorPool.get(who);
        const rec = new FlightRecorder(s.page, { maskCredentials: options.maskCredentials !== false });
        rec.start();
        recorders.push(rec);
        s.page.on('dialog', onDialog);
        security.attach(s.page);
        a = { session: s, recorder: rec };
        actorState.set(who, a);
        first = true;
      } catch (e) {
        return { page: mainPage, recorder: mainRecorder, first: false, error: e };
      }
    }
    return { page: a.session.page, recorder: a.recorder, first, error: null };
  };
  const userName = (who) => who || mainRole || 'first user';
  // steps done at the same moment by several users (0.12.0, src/runner/together.mjs)
  const togetherRuns = [];
  /**
   * Run a group of steps at the same moment: each user's steps in their own browser, all users
   * at once. The first action of every user waits until all of them are ready (element found),
   * then they all go: their clicks reach the server within a few milliseconds of each other.
   */
  const runTogether = async (group) => {
    const entries = group.map((node, i) => {
      const who = actorPool ? actorOf(node, mainRole) : null;
      const planned = stepForRun(node, plan);
      const st = { ...planned, value: resolveValue(planned.value, { inputs, secrets: secretsOf(who), vars }), random: plan.rng.next };
      if (st.url) st.url = resolveValue(st.url, { inputs, secrets: secretsOf(who), vars });
      return { node, step: st, who, stepIndex: idx + 1 + i, act: String(node.action || '').toLowerCase(), status: 'skipped' };
    });
    idx += group.length - 1;
    for (const e of entries) pathTaken.push(e.node.id);
    const lanes = [];
    for (const who of [...new Set(entries.map((e) => e.who))]) {
      const u = await openUser(who);
      lanes.push({ who, ...u, entries: entries.filter((e) => e.who === who) });
    }
    const timeout = baseTimeout;
    const locate = async (page, e) => {
      const scope = e.step.frame ? await scopeFor(page, e.step.frame) : page;
      const res = await resolver.resolve(scope, e.step.selectorSet, e.step.description || e.node.label || '', e.step, resolveOpts(e.node.id));
      if (e.act !== 'upload') await res.locator.waitFor({ state: 'visible', timeout });
      return res;
    };
    const doStep = async (lane, e, prepared) => {
      const page = lane.page;
      if (totpNames(e.step.value).length) e.step.value = await fillTotp(e.step.value, secretsOf(e.who));
      switch (e.act) {
        case 'goto':
        case 'navigate': {
          let url = e.step.url || e.step.value;
          if (!/^https?:\/\//i.test(url) && !String(url).startsWith('file://')) url = `https://${url}`;
          await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
          return;
        }
        case 'wait': await page.waitForTimeout(Math.min(60000, Number(e.step.ms || e.step.value) || 1000)); return;
        case 'assert_text':
          await page.getByText(String(e.step.value || '')).first().waitFor({ state: 'visible', timeout }).catch(() => { throw new Error(`Assertion failed: text "${e.step.value}" is not visible`); });
          return;
        default: {
          const res = prepared || (await locate(page, e));
          e.layerUsed = res.layerUsed;
          await executeLocatorAction(res.locator, e.act, e.step);
        }
      }
    };
    // ready: every user on their page, the first element of each found
    const t0 = Date.now();
    for (const lane of lanes) {
      const first = lane.entries[0];
      try {
        if (lane.error) throw lane.error;
        const bad = lane.entries.find((e) => !TOGETHER_ACTIONS.has(e.act) || e.node.download);
        if (bad) throw new Error(`"${bad.node.label || bad.act}" cannot be done at the same time as other steps (${bad.node.download ? 'a download' : bad.act}): only page visits, clicks, typing, choosing, keys, waits and text checks can`);
        if (lane.first && !['goto', 'navigate'].includes(first.act) && first.node.page?.url) {
          await lane.page.goto(resolveValue(first.node.page.url, { inputs, secrets: secretsOf(lane.who), vars }), { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
        }
        if (!['goto', 'navigate', 'wait', 'assert_text'].includes(first.act)) lane.prepared = await locate(lane.page, first);
        if (options.probe) lane.before = (await pageStateOf(lane.page)).lines;
      } catch (err) {
        lane.failed = err;
      }
    }
    // go: all users at once
    const go = Date.now();
    await Promise.all(lanes.map(async (lane) => {
      if (lane.failed) {
        const e = lane.entries[0];
        e.status = 'failed';
        e.error = String(lane.failed.message || lane.failed);
        return;
      }
      for (let k = 0; k < lane.entries.length; k++) {
        const e = lane.entries[k];
        lane.recorder.setStep(e.stepIndex, { action: e.act, description: e.step.description });
        e.startedAt = Date.now();
        try {
          await doStep(lane, e, k === 0 ? lane.prepared : null);
          e.status = 'passed';
        } catch (err) {
          e.status = 'failed';
          e.error = String(err.message || err).split('\n')[0];
        }
        e.durationMs = Date.now() - e.startedAt;
        if (e.status === 'failed') break;
      }
    }));
    // let every user's page show what the server answered
    await Promise.all(lanes.map(async (lane) => {
      if (lane.failed) return;
      await lane.page.waitForTimeout(400).catch(() => {});
      await lane.page.waitForLoadState('networkidle', { timeout: 4000 }).catch(() => {});
    }));
    const starts = lanes.map((l) => l.entries[0].startedAt).filter(Boolean);
    const spreadMs = starts.length > 1 ? Math.max(...starts) - Math.min(...starts) : 0;
    const record = { group: togetherRuns.length + 1, nodes: entries.map((e) => e.node.id), users: lanes.map((l) => userName(l.who)), spreadMs, serverErrors: [] };
    for (const lane of lanes) {
      let shot;
      if (options.stepShots !== false) {
        try {
          const last = lane.entries[lane.entries.length - 1];
          const f = path.join(stepsDir, `step-${last.stepIndex}.jpg`);
          await lane.page.screenshot({ path: f, type: 'jpeg', quality: 55, timeout: 5000 });
          shot = path.relative(runDir, f);
        } catch {}
      }
      const after = options.probe && !lane.failed ? (await pageStateOf(lane.page)).lines : null;
      for (const e of lane.entries) {
        const tel = lane.recorder.getStepTelemetry(e.stepIndex);
        const errs = (tel.networkCalls || []).filter((c) => c.status >= 500).map((c) => ({ user: userName(lane.who), method: c.method, url: c.url, status: c.status }));
        record.serverErrors.push(...errs);
        if (e.status === 'passed') passedCount++;
        else if (e.status === 'failed') failedCount++;
        const out = {
          stepIndex: e.stepIndex,
          nodeId: e.node.id,
          label: e.node.label,
          action: e.act,
          description: e.step.description,
          status: e.status,
          durationMs: e.durationMs || 0,
          layerUsed: e.layerUsed || '',
          actor: e.who || undefined,
          together: { group: record.group, startMs: e.startedAt ? e.startedAt - go : undefined, spreadMs },
          error: e.status === 'failed' ? e.error : e.status === 'skipped' ? 'Not done: an earlier step of this user failed' : undefined,
          pageUrl: e.status !== 'passed' ? lane.page.url() : undefined,
          shot: e === lane.entries[lane.entries.length - 1] ? shot : undefined,
          networkCalls: tel.networkCalls,
          consoleErrors: tel.consoleErrors,
        };
        results.push(out);
        try { fs.writeFileSync(path.join(stepsDir, `step-${e.stepIndex}-${e.act}.json`), JSON.stringify(out, null, 2), 'utf8'); } catch {}
        if (after && e.status === 'passed') probe.push({ nodeId: e.node.id, stepIndex: e.stepIndex, action: e.act, actor: e.who || undefined, user: userName(e.who), together: record.group, before: lane.before || [], after });
        if ((e.act === 'fill' || e.act === 'select') && e.status !== 'skipped') {
          const own = plan.values[e.node.id];
          const isSecret = e.node.sensitive || /\{\{(secret|totp):/.test(String(e.node.value || ''));
          dataUsed.push({ nodeId: e.node.id, field: e.node.fieldName || e.node.label || e.node.id, value: isSecret ? '••••' : e.step.value, source: isSecret ? 'secret' : own ? own.source : 'recorded', at: e.stepIndex - 1 });
        }
        options.onProgress?.({ step: e.stepIndex, total: steps.length, status: e.status === 'passed' ? 'passed' : 'failed', description: e.step.description, error: e.error });
      }
    }
    record.ok = entries.every((e) => e.status === 'passed');
    record.ms = Date.now() - t0;
    togetherRuns.push(record);
    return record;
  };
  const pathTaken = [];
  let currentId = options.fromNode || flow.entry;
  let idx = -1;
  while (currentId) {
    idx++;
    if (idx >= (options.maxSteps || 500)) {
      results.push({ stepIndex: idx + 1, nodeId: currentId, action: 'loop', status: 'failed', error: 'Stopped: more than 500 steps (a loop in the flow?)', durationMs: 0 });
      failedCount++;
      break;
    }
    const rawStep = getNode(flow, currentId);
    if (!rawStep) break;
    // this step and the ones after it marked "together": all at the same moment
    const group = togetherGroup(flow, rawStep);
    if (group.length > 1) {
      const g = await runTogether(group);
      if (!g.ok && !options.continueOnError) break;
      const last = group[group.length - 1];
      if (options.untilNode && group.some((n) => n.id === options.untilNode)) break;
      currentId = nextNodeId(flow, last.id, undefined);
      continue;
    }
    pathTaken.push(rawStep.id);
    const planned = stepForRun(rawStep, plan);
    const step = { ...planned, value: resolveValue(planned.value, { inputs, secrets, vars }), random: plan.rng.next };
    if (step.url) step.url = resolveValue(step.url, { inputs, secrets, vars });
    const missingSecret = typeof step.value === 'string' && /\{\{(secret|input|var):[^}]+\}\}/.test(step.value);
    const act = (step.action || '').toLowerCase();
    const noteData = () => {
      if (act !== 'fill' && act !== 'select') return;
      if (dataUsed.some((d) => d.nodeId === rawStep.id && d.at === idx)) return;
      const own = plan.values[rawStep.id];
      const isSecret = rawStep.sensitive || /\{\{(secret|totp):/.test(String(rawStep.value || ''));
      const fromInput = /\{\{input:/.test(String(rawStep.value || ''));
      dataUsed.push({
        nodeId: rawStep.id,
        field: rawStep.fieldName || rawStep.label || rawStep.id,
        value: isSecret ? '••••' : step.value,
        source: isSecret ? 'secret' : fromInput ? 'input' : own ? (own.source === 'any' ? 'any option' : own.source) : 'recorded',
        at: idx,
      });
    };

    const stepIndex = idx + 1;
    let outcome;
    prevStepStart = lastStepStart;
    const stepStartTime = Date.now();
    lastStepStart = stepStartTime;

    // the user this step runs as: the flow's own (main page) or another one (their own context)
    const who = actorPool ? actorOf(rawStep, mainRole) : null;
    const u = await openUser(who);
    const actorFail = u.error;
    const actorFirst = u.first;
    page = u.page;
    recorder = u.recorder;
    const useFaults = faults.length > 0 && page === mainPage && !sabotage;
    recorder.setStep(stepIndex, { action: act, description: step.description });
    // per-step fixes for flaky steps: a longer wait for the element, waiting for the page first
    const stepTimeout = Number(rawStep.timeoutMs) > 0 ? Number(rawStep.timeoutMs) : baseTimeout;
    resolver.defaultTimeout = stepTimeout;
    if (retryState.at !== idx) retryState = { at: idx, n: 0, errors: [] };
    if (rawStep.waitBefore && page && typeof page.waitForLoadState === 'function') {
      if (Number(rawStep.waitBefore) > 0) await page.waitForTimeout(Math.min(30000, Number(rawStep.waitBefore))).catch(() => {});
      else await page.waitForLoadState(rawStep.waitBefore === 'networkidle' ? 'networkidle' : 'load', { timeout: Math.max(stepTimeout, 10000) }).catch(() => {});
    }

    const beforeUrl = typeof page?.url === 'function' ? page.url() : null;
    const hitsBefore = faultHits.length;
    const faultBefore = useFaults ? await pageState() : null;
    const probeBefore = options.probe ? (await pageState()).lines : null;
    let dlWait = null;
    let stepError = null;
    let layerUsed = '';
    let healed = false;
    let healedStrategy = '';
    let healingDetails = null;
    let failureScreenshot = null;
    let aiDiagnosis = null;

    try {
      if (actorFail) throw actorFail;
      // {{totp:name}}: the authenticator code of this moment (a fresh one when it is about to run out)
      if (totpNames(step.value).length) step.value = await fillTotp(step.value, secretsOf(who));
      // another user's first step that is not a page visit: open the page it was recorded on
      if (actorFirst && act !== 'goto' && act !== 'navigate' && rawStep.page?.url && page) {
        await page.goto(resolveValue(rawStep.page.url, { inputs, secrets, vars }), { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      }
      if (missingSecret) {
        const v = /\{\{var:([^}]+)\}\}/.exec(step.value);
        if (v) throw new Error(`Missing value: variable "${v[1]}" is not set. Run the flow that sets it first (a fill with exportAs "${v[1]}" or an extract step), or pass it in inputs.`);
        throw new Error(`Missing value ${step.value} for "${rawStep.label || rawStep.description}": add it to automation/.secrets.json or pass it in inputs.`);
      }
      // the next node is a dialog: answer it the way it says when this action opens it
      {
        const nextId = nextNodeId(flow, rawStep.id, undefined);
        const nextNode = nextId ? getNode(flow, nextId) : null;
        dialogPolicy = nextNode && nextNode.action === 'dialog' ? { accept: nextNode.accept !== false, text: nextNode.text } : null;
        if (dialogPolicy) dialogSeen = null;
      }
      // this action downloads a file: listen for it before acting
      if (rawStep.download && page && typeof page.waitForEvent === 'function') {
        dlWait = page.waitForEvent('download', { timeout: (Number(rawStep.download.timeoutSec) || 30) * 1000 }).then((d) => d, (e) => e);
      }
      switch (act) {
        case 'goto':
        case 'navigate': {
          let targetUrl = step.url || step.value;
          if (targetUrl) {
            if (!/^https?:\/\//i.test(targetUrl) && !targetUrl.startsWith('file://')) {
              targetUrl = 'https://' + targetUrl;
            }
            if (page) {
              try {
                await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
                await checkStepResult(page, step, Number(rawStep.resultTimeoutMs) || 10000);
              } catch (e) {
                // a link to a file: the browser downloads it instead of opening a page
                if (!dlWait || !/Download is starting|ERR_ABORTED/i.test(String(e.message))) throw e;
              }
            }
          }
          break;
        }

        case 'decision': {
          if (page) outcome = await evaluateCondition(page, step.condition, options.decisionTimeoutMs || 3000);
          layerUsed = `DECISION:${outcome ? 'yes' : 'no'}`;
          break;
        }

        case 'assert_text': {
          if (page) {
            await page.getByText(String(step.value || '')).first().waitFor({ state: 'visible', timeout: stepTimeout })
              .catch(() => { throw new Error(`Assertion failed: text "${step.value}" is not visible`); });
          }
          break;
        }

        case 'assert_users': {
          // how many users of the flow see a text (after steps done at the same moment)
          const names = Array.isArray(step.users) && step.users.length ? step.users.map(String) : ['main', ...flowActors(flow).others];
          const text = String(step.value || '');
          const pageOfUser = (n) => (n === 'main' || n === mainRole ? mainPage : actorState.get(n)?.session.page || null);
          const seeing = async () => {
            const out = [];
            for (const n of names) {
              const p = pageOfUser(n);
              if (p && (await p.getByText(text).first().isVisible().catch(() => false))) out.push(n === 'main' ? userName(null) : n);
            }
            return out;
          };
          // the same answer twice in a row (pages may still be changing)
          const end = Date.now() + stepTimeout;
          let saw = await seeing();
          let streak = usersCountOk(step, saw.length) ? 1 : 0;
          while (streak < 2 && Date.now() < end) {
            await new Promise((r) => setTimeout(r, 400));
            saw = await seeing();
            streak = usersCountOk(step, saw.length) ? streak + 1 : 0;
          }
          if (!streak) throw new Error(`${saw.length} of ${names.length} users see "${text}"${saw.length ? ` (${saw.join(', ')})` : ''}; expected ${usersExpectText(step)}`);
          layerUsed = `USERS:${saw.length}/${names.length}`;
          step.value = saw.length ? saw.join(', ') : 'nobody';
          break;
        }

        case 'assert_url': {
          if (page) {
            const end = Date.now() + (stepTimeout);
            while (!page.url().includes(String(step.value || ''))) {
              if (Date.now() > end) throw new Error(`Assertion failed: URL ${page.url()} does not contain "${step.value}"`);
              await page.waitForTimeout(150);
            }
          }
          break;
        }

        case 'dialog': {
          // the previous action opened a dialog (answered by the handler above)
          const end = Date.now() + (stepTimeout);
          while (!dialogSeen && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
          if (!dialogSeen) throw new Error(`Expected a browser dialog${rawStep.message ? ` ("${String(rawStep.message).slice(0, 60)}")` : ''}, but none appeared`);
          layerUsed = `DIALOG:${step.accept === false ? 'dismissed' : 'accepted'}`;
          dialogSeen = null;
          break;
        }

        case 'extract': {
          if (!page) break;
          const scope = step.frame ? await scopeFor(page, step.frame) : page;
          let text;
          if (step.selectorSet && Object.values(step.selectorSet).some((v) => typeof v === 'string' && v)) {
            const res = await resolver.resolve(scope, step.selectorSet, step.description || rawStep.label || '', step, resolveOpts(rawStep.id));
            text = await res.locator.innerText({ timeout: 5000 });
          } else {
            text = await scope.locator('body').innerText({ timeout: 5000 });
          }
          const val = extractFrom(text, step.pattern);
          if (step.name) { vars[step.name] = val; varsSet[step.name] = val; }
          step.value = val;
          layerUsed = `EXTRACT:${step.name || ''}`;
          break;
        }

        case 'drag': {
          if (!page) break;
          const scope = step.frame ? await scopeFor(page, step.frame) : page;
          const from = await resolver.resolve(scope, step.selectorSet, step.description || rawStep.label || '', step, resolveOpts(rawStep.id));
          const to = await resolver.resolve(scope, step.to, `drop target of ${step.description}`, {});
          await from.locator.dragTo(to.locator, { timeout: 5000 });
          layerUsed = from.layerUsed;
          break;
        }

        case 'click':
        case 'fill':
        case 'select':
        case 'check':
        case 'uncheck':
        case 'press':
        case 'hover':
        case 'upload':
        case 'assert':
        case 'assert_visible': {
          if (!page) break;
          const scope = step.frame ? await scopeFor(page, step.frame) : page;
          if (act === 'upload') {
            const up = resolveUploadFiles(cwd, step.files);
            step.uploadPaths = up.paths;
            if (up.created.length) layerUsed = `placeholder files: ${up.created.join(', ')}`;
          }
          try {
            const res = await resolver.resolve(scope, step.selectorSet, step.description || rawStep.label || '', step, resolveOpts(rawStep.id));
            layerUsed = res.layerUsed;
            healed = res.healed;
            healedStrategy = res.strategy || '';
            if (healed) {
              healingDetails = {
                strategy: healedStrategy,
                healedSelector: res.healedSelector,
                selectorSet: res.selectorSet,
                described: res.described,
                matchedOn: res.matchedOn,
                confidence: res.confidence || 0.85,
                explanation: res.strategy === 'FINGERPRINT'
                  ? `Found ${res.described} by ${(res.matchedOn || []).join(', ')} (its saved selectors no longer match)`
                  : 'Found by the step description (its saved selectors no longer match)',
              };
            }
            await executeLocatorAction(res.locator, act, step);
          } catch (firstErr) {
            if (healingMode === 'off') throw firstErr;
            // First attempt failed — invoke AI Real-Time Reasoning Engine
            const preTelemetry = recorder.getStepTelemetry(stepIndex);
            aiDiagnosis = await reasonAboutStepFailure({
              page,
              step,
              stepIndex,
              networkCalls: preTelemetry.networkCalls,
              pendingRequests: preTelemetry.pendingRequests,
              consoleErrors: preTelemetry.consoleErrors,
              attemptedStrategies: [layerUsed].filter(Boolean),
              lastError: firstErr.message,
            });

            // Action: Backoff retry for slow API
            if (aiDiagnosis.recommendedAction === 'BACKOFF_RETRY') {
              const waitMs = aiDiagnosis.backoffMs || 2000;
              if (page) {
                await page.waitForTimeout(waitMs);
                if (typeof page.waitForLoadState === 'function') {
                  await page.waitForLoadState('networkidle', { timeout: 4000 }).catch(() => {});
                }
              }

              try {
                const retryRes = await resolver.resolve(scope, step.selectorSet, step.description || rawStep.label || '', step, resolveOpts(rawStep.id));
                await executeLocatorAction(retryRes.locator, act, step);
                healed = true;
                healedStrategy = 'BACKOFF_RETRY';
                healingDetails = {
                  strategy: 'BACKOFF_RETRY',
                  confidence: aiDiagnosis.confidence,
                  explanation: aiDiagnosis.explanation,
                  slowApi: aiDiagnosis.slowApi,
                };
              } catch (retryErr) {
                // If retry after backoff still fails, try nearby candidate healing before giving up
                const postTelemetry = recorder.getStepTelemetry(stepIndex);
                const retryAi = await reasonAboutStepFailure({
                  page,
                  step,
                  stepIndex,
                  networkCalls: postTelemetry.networkCalls,
                  pendingRequests: postTelemetry.pendingRequests,
                  consoleErrors: postTelemetry.consoleErrors,
                  attemptedStrategies: [layerUsed, 'BACKOFF_RETRY'].filter(Boolean),
                  lastError: retryErr.message,
                });

                if (retryAi.recommendedAction === 'HEAL_AND_CONTINUE' && retryAi.selectedCandidate?.selector) {
                  const candSelector = retryAi.selectedCandidate.selector;
                  const healedLoc = scope.locator(candSelector).first();
                  await healedLoc.waitFor({ state: 'attached', timeout: 4000 });
                  await executeLocatorAction(healedLoc, act, step);

                  healed = true;
                  healedStrategy = 'AI_REASONING';
                  healingDetails = {
                    strategy: 'AI_REASONING',
                    originalSelector: step.selector || step.selectorSet?.primarySelector || step.selectorSet?.cssSelector,
                    healedSelector: candSelector,
                    confidence: retryAi.selectedCandidate.confidence,
                    explanation: retryAi.explanation,
                  };

                } else {
                  throw new Error(`Step failed after API backoff retry: ${retryErr.message}`);
                }
              }
            } else if (aiDiagnosis.recommendedAction === 'DISMISS_OVERLAY' && aiDiagnosis.dismissSelector) {
              // Action: Dismiss blocking overlay and retry original step
              try {
                const dismissLoc = page.locator(aiDiagnosis.dismissSelector).first();
                await dismissLoc.click({ timeout: 3000 });
                await page.waitForTimeout(500);

                // Retry original locator resolution
                const retryRes = await resolver.resolve(scope, step.selectorSet, step.description || rawStep.label || '', step, resolveOpts(rawStep.id));
                await executeLocatorAction(retryRes.locator, act, step);
                healed = true;
                healedStrategy = 'DISMISS_OVERLAY';
                healingDetails = {
                  strategy: 'DISMISS_OVERLAY',
                  dismissSelector: aiDiagnosis.dismissSelector,
                  confidence: aiDiagnosis.confidence,
                  explanation: aiDiagnosis.explanation,
                };
              } catch (retryErr) {
                throw new Error(`Step failed after modal dismissal: ${retryErr.message}`);
              }
            } else if (
              aiDiagnosis.recommendedAction === 'HEAL_AND_CONTINUE' &&
              aiDiagnosis.selectedCandidate?.selector
            ) {
              // Action: Heal with nearby candidate element discovered by AI
              const candSelector = aiDiagnosis.selectedCandidate.selector;
              const healedLoc = scope.locator(candSelector).first();
              await healedLoc.waitFor({ state: 'attached', timeout: 4000 });
              await executeLocatorAction(healedLoc, act, step);

              healed = true;
              healedStrategy = 'AI_REASONING';
              healingDetails = {
                strategy: 'AI_REASONING',
                originalSelector: step.selector || step.selectorSet?.primarySelector || step.selectorSet?.cssSelector,
                healedSelector: candSelector,
                confidence: aiDiagnosis.selectedCandidate.confidence,
                explanation: aiDiagnosis.explanation,
              };

            } else {
              // Cannot be healed automatically; throw original or diagnostic error
              throw firstErr;
            }
          }
          break;
        }

        case 'email': {
          // wait for the email this step expects, read a link or a code into a variable
          const nodeValue = (id) => {
            const used = [...dataUsed].reverse().find((d) => d.nodeId === id);
            return used ? used.value : plan.values[id]?.value ?? getNode(flow, id)?.value;
          };
          let to = rawStep.to ? String(rawStep.to).replace(/\{\{node:([^}]+)\}\}/g, (m, id) => nodeValue(id) ?? m) : null;
          if (to) to = resolveValue(to, { inputs, secrets, vars });
          if (to && /\{\{/.test(to)) throw new Error(`Email step: cannot work out the address ${rawStep.to}`);
          const cfg = inboxConfig(readEnvConfig(cwd), options.envName);
          const got = await runEmailStep(cfg, { ...rawStep, subject: rawStep.subject ? resolveValue(rawStep.subject, { inputs, secrets, vars }) : undefined }, { to: to || lastTypedEmail(dataUsed, typedValues), since: flowStartTime });
          if (rawStep.name) { vars[rawStep.name] = got.value; varsSet[rawStep.name] = got.value; }
          step.value = got.value;
          layerUsed = `EMAIL:${got.message.subject}`.slice(0, 80);
          if (rawStep.extract === 'link' && rawStep.open !== false && page) {
            await page.goto(got.value, { waitUntil: 'domcontentloaded', timeout: 30000 });
          }
          break;
        }

        case 'scrape': {
          // read data with a saved scraper on the page the flow reached; the run keeps it with its history
          if (!page) break;
          const spec = loadScraper(cwd, rawStep.scraper);
          if (!spec) throw new Error(`No scraper "${rawStep.scraper}" (automation_scraper_save)`);
          const got = await runScraper({ page }, cwd, { ...spec, url: undefined, urls: undefined, flow: undefined }, { here: true, source: { flowId: flow.id || flowSlug, runId, nodeId: rawStep.id } });
          step.value = String(got.rows.length);
          layerUsed = `SCRAPE:${got.rows.length} items (+${got.diff.added} −${got.diff.removed} ~${got.diff.changed})`;
          scrapes.push({ nodeId: rawStep.id, scraper: spec.name, runId: got.runId, count: got.rows.length, added: got.diff.added, removed: got.diff.removed, changed: got.diff.changed, failedChecks: got.checks.filter((c) => !c.ok).map((c) => c.detail) });
          if (rawStep.minItems != null && got.rows.length < rawStep.minItems) throw new Error(`Scraped ${got.rows.length} item(s), at least ${rawStep.minItems} expected`);
          break;
        }

        case 'wait': {
          const ms = step.timeout || step.ms || 1000;
          if (page) await page.waitForTimeout(ms);
          break;
        }

        case 'screenshot': {
          const shotPath =
            step.path || path.join(runDir, 'failures', `step-${stepIndex}.png`);
          fs.mkdirSync(path.dirname(shotPath), { recursive: true });
          if (page) await page.screenshot({ path: shotPath });
          break;
        }

        case 'scroll': {
          if (page) await page.evaluate(() => window.scrollBy(0, 500));
          break;
        }

        default: {
          throw new Error(`Unsupported automation step action: "${act}"`);
        }
      }

      if (dlWait) {
        const got = await dlWait;
        dlWait = null;
        if (!got || got instanceof Error) throw new Error(`Expected a file to download, but none came within ${Number(rawStep.download.timeoutSec) || 30} s`);
        const failure = await got.failure().catch(() => null);
        if (failure) throw new Error(`The download of ${got.suggestedFilename()} failed: ${failure}`);
        const name = got.suggestedFilename() || 'download';
        const file = path.join(runDir, 'downloads', `${stepIndex}-${name.replace(/[^\w.\- ]+/g, '_')}`);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        await got.saveAs(file);
        const content = readFileContent(file, { name });
        const fill = (t) => resolveValue(String(t).replace(/\{\{node:([^}]+)\}\}/g, (m, id) => nodeValueOf(id) ?? m), { inputs, secrets, vars });
        const want = step.download || {};
        const expect = { ...want, contains: [].concat(want.contains || []).map(fill), notContains: [].concat(want.notContains || []).map(fill) };
        const checks = checkFile(content, expect);
        let extracted;
        if (want.extract?.name) {
          try {
            extracted = extractFrom(content.text || '', want.extract.pattern);
            vars[want.extract.name] = extracted;
            varsSet[want.extract.name] = extracted;
          } catch (e) {
            checks.push({ what: 'extract', ok: false, detail: `Could not read ${want.extract.name} from the file: ${e.message}` });
          }
        }
        downloads.push({ nodeId: rawStep.id, label: rawStep.label, actor: who || undefined, name, file: path.relative(cwd, file), size: content.size, type: content.type, pages: content.pages, rows: content.rows ? Math.max(0, content.rows.length - 1) : undefined, preview: contentPreview(content, { lines: 6 }), lines: notableLines(content, 3), checks, extracted });
        layerUsed = `DOWNLOAD:${name}`.slice(0, 80);
        step.value = name;
        const bad = checks.filter((c) => !c.ok);
        if (bad.length) throw new Error(`The downloaded file ${name}: ${bad.map((c) => c.detail).join('; ')}`);
      }
      if (useFaults) {
        await observeFault(rawStep, stepIndex, hitsBefore, faultBefore, beforeUrl);
        // the call failed and the page did not go on: no need to wait for the recorded next page
        const r = faultReactions.find((x) => x.stepIndex === stepIndex);
        if (r && ['error', 'offline', 'unauthorized'].includes(r.kind) && !r.wentOn) throw new Error(`Stopped here: ${r.method} ${r.pattern} was made to fail (${r.kind}) to see what the page shows`);
      }
      if (RESULT_CHECK_ACTIONS.has(act) && act !== 'goto' && act !== 'navigate') {
        await page?.waitForLoadState?.('domcontentloaded', { timeout: 10000 }).catch(() => {});
        await checkStepResult(page, step, (Number(rawStep.resultTimeoutMs) || 10000) + (Number(options.faultSlackMs) || 0));
      }
      // the server calls this action made when recorded must happen again and succeed (not the
      // ones a broken-server test breaks on purpose)
      const wantRequests = faults.length && !sabotage ? (rawStep.requests || []).filter((r) => !faults.some((f) => f.method === r.method && f.pattern === r.pattern)) : rawStep.requests;
      if (page && options.checkRequests !== false && Array.isArray(wantRequests) && wantRequests.length) {
        const all = recorder.getAllTelemetry?.().networkLogs || recorder.networkLogs || [];
        // a dialog's requests are sent while the action before it (that opened it) runs
        await checkStepRequests({ ...rawStep, requests: wantRequests }, all, act === 'dialog' && prevStepStart ? prevStepStart : stepStartTime, { timeoutMs: 6000 + (Number(options.faultSlackMs) || 0) });
      }
      // publish the value this fill used (for later steps and other flows)
      if (rawStep.exportAs && (act === 'fill' || act === 'select') && step.value != null) {
        vars[rawStep.exportAs] = String(step.value);
        varsSet[rawStep.exportAs] = String(step.value);
      }

      const durationMs = Date.now() - stepStartTime;
      const stepTelemetry = recorder.getStepTelemetry(stepIndex);

      if (healed) healedCount++;
      passedCount++;
      if ((act === 'fill') && step.value != null) typedValues.push(String(step.value));
      let checkInfo = {};
      try {
        checkInfo = await checker.afterStep(page, rawStep, { changedPage: changedPage(rawStep, act, beforeUrl, typeof page?.url === 'function' ? page.url() : null), durationMs });
      } catch {}
      try { await security.afterStep(page, rawStep, { changedPage: changedPage(rawStep, act, beforeUrl, typeof page?.url === 'function' ? page.url() : null) }); } catch {}
      // a small picture of every step, for the run report (src/report/report.mjs)
      let shot;
      if (page && options.stepShots !== false && typeof page.screenshot === 'function') {
        try {
          const f = path.join(stepsDir, `step-${stepIndex}.jpg`);
          await page.screenshot({ path: f, type: 'jpeg', quality: 55, timeout: 5000 });
          shot = path.relative(runDir, f);
        } catch {}
      }
      // a healed step with a new target: keep it as a suggestion (or write it, healing "auto")
      if (healed && healingDetails && (healingDetails.selectorSet || healingDetails.healedSelector)) {
        try {
          const h = recordHeal(cwd, { flow, flowPath: flowFilePath, step: rawStep, healing: healingDetails, runId });
          if (h) {
            if (healingMode === 'auto' && flowFilePath && h.status === 'pending') decideHeals(cwd, [h.id], 'accept', { by: 'auto' });
            heals.push({ id: h.id, nodeId: rawStep.id, label: rawStep.label, from: h.from, to: h.toText, confidence: h.confidence, strategy: h.strategy, applied: healingMode === 'auto' && !!flowFilePath });
            healingDetails.suggestion = h.id;
          }
        } catch (e) {
          healingDetails.suggestionError = e.message;
        }
      }

      const stepRecord = {
        stepIndex,
        nodeId: rawStep.id,
        label: rawStep.label,
        outcome,
        action: act,
        description: step.description,
        status: healed ? 'healed' : 'passed',
        durationMs,
        layerUsed,
        healed,
        healedStrategy,
        healingDetails: healingDetails || undefined,
        visual: checkInfo.visual,
        slow: checkInfo.slow,
        value: act === 'extract' || act === 'email' || act === 'assert_users' || rawStep.download ? step.value : undefined,
        actor: who || undefined,
        shot,
        retries: retryState.n || undefined,
        retryErrors: retryState.n ? retryState.errors : undefined,
        networkCalls: stepTelemetry.networkCalls,
        consoleErrors: stepTelemetry.consoleErrors,
      };

      results.push(stepRecord);
      if (probeBefore) {
        // what the action led to: let a save and the page it opens finish first
        if (ACTION_SETTLE.has(act) && page) {
          await page.waitForTimeout(500).catch(() => {});
          await page.waitForLoadState('networkidle', { timeout: 3000 }).catch(() => {});
        }
        probe.push({ nodeId: rawStep.id, stepIndex, action: act, actor: who || undefined, before: probeBefore, after: (await pageState()).lines });
      }

      // Persist step telemetry
      try {
        fs.writeFileSync(
          path.join(stepsDir, `step-${stepIndex}-${act}.json`),
          JSON.stringify(stepRecord, null, 2),
          'utf8'
        );
      } catch {}

      if (options.onProgress) {
        options.onProgress({
          step: stepIndex,
          total: steps.length,
          status: healed ? 'healed' : 'passed',
          description: step.description,
          healed,
          healedStrategy,
        });
      }
    } catch (err) {
      if (useFaults) await observeFault(rawStep, stepIndex, hitsBefore, faultBefore, beforeUrl);
      // a flaky-step fix: try again when the action did not happen (same page, nothing sent)
      if (rawStep.retry && retryState.n < Math.min(5, Number(rawStep.retry.times) || 0) && mayRetry(rawStep, act, err, beforeUrl, page, recorder.getStepTelemetry(stepIndex))) {
        retryState.n++;
        retryState.errors.push(String(err.message || err).split('\n')[0].slice(0, 200));
        await new Promise((r) => setTimeout(r, Math.min(10000, Number(rawStep.retry.delayMs) || 700)));
        idx--;
        pathTaken.pop();
        continue;
      }
      failedCount++;
      stepError = err.message;
      const durationMs = Date.now() - stepStartTime;

      // Capture failure artifacts
      const stepTelemetry = recorder.getStepTelemetry(stepIndex);

      if (page) {
        try {
          failureScreenshot = path.join(failuresDir, `step-${stepIndex}-failure.png`);
          await page.screenshot({ path: failureScreenshot });
        } catch {}

        try {
          const domSnapshot = await captureViewportInteractiveElements(page);
          fs.writeFileSync(
            path.join(failuresDir, `step-${stepIndex}-dom-snapshot.json`),
            JSON.stringify(domSnapshot, null, 2),
            'utf8'
          );
        } catch {}
      }

      // If AI reasoning wasn't generated yet, generate now for the diagnostic report
      if (!aiDiagnosis) {
        try {
          aiDiagnosis = await reasonAboutStepFailure({
            page,
            step,
            stepIndex,
            networkCalls: stepTelemetry.networkCalls,
            pendingRequests: stepTelemetry.pendingRequests,
            consoleErrors: stepTelemetry.consoleErrors,
            attemptedStrategies: [layerUsed].filter(Boolean),
            lastError: stepError,
          });
        } catch {}
      }

      if (aiDiagnosis) {
        try {
          fs.writeFileSync(
            path.join(failuresDir, `step-${stepIndex}-ai-reasoning.json`),
            JSON.stringify(aiDiagnosis, null, 2),
            'utf8'
          );
        } catch {}
      }

      const pageMessages = await capturePageMessages(page);
      const failedRequests = (stepTelemetry.networkCalls || [])
        .filter((c) => c.failed || c.status >= 400)
        .map((c) => ({ method: c.method, url: c.url, status: c.status, errorText: c.errorText }));
      const stepRecord = {
        stepIndex,
        nodeId: rawStep.id,
        label: rawStep.label,
        outcome,
        action: act,
        description: step.description,
        status: 'failed',
        actor: who || undefined,
        pageUrl: typeof page?.url === 'function' ? page.url() : null,
        pageMessages,
        failedRequests,
        consoleErrorTexts: (stepTelemetry.consoleErrors || []).map((c) => String(c.text || c.message || c).slice(0, 200)),
        error: stepError,
        durationMs,
        layerUsed,
        failureScreenshot,
        retries: retryState.n || undefined,
        aiDiagnosis: aiDiagnosis || undefined,
        networkCalls: stepTelemetry.networkCalls,
        consoleErrors: stepTelemetry.consoleErrors,
      };

      results.push(stepRecord);

      try {
        fs.writeFileSync(
          path.join(stepsDir, `step-${stepIndex}-${act}.json`),
          JSON.stringify(stepRecord, null, 2),
          'utf8'
        );
      } catch {}

      if (options.onProgress) {
        options.onProgress({
          step: stepIndex,
          total: steps.length,
          status: 'failed',
          error: stepError,
          description: step.description,
        });
      }

      if (!options.continueOnError) {
        noteData();
        break;
      }
    }

    noteData();

    if (options.untilNode && rawStep.id === options.untilNode) break;
    currentId = nextNodeId(flow, rawStep.id, outcome);
  }

  // A flow that ends with a click (e.g. a form submit): let the page change it starts finish, so
  // the next run or step does not cancel it.
  const lastAct = String(getNode(flow, pathTaken[pathTaken.length - 1])?.action || '');
  if (page && ['click', 'press', 'dialog'].includes(lastAct) && typeof page.waitForEvent === 'function') {
    await page.waitForEvent('framenavigated', { timeout: 1500 }).catch(() => {});
    await page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
  }
  if (failedCount === 0 && !options.untilNode) {
    try { await checker.finish(page, getNode(flow, pathTaken[pathTaken.length - 1])); } catch {}
  }
  if (!options.untilNode) {
    try { await security.finish(page, getNode(flow, pathTaken[pathTaken.length - 1])); } catch {}
  }
  security.detach();
  const kept = recording ? await recording.stop({ keep: failedCount > 0 }).catch(() => null) : null;
  for (const r of recorders) r.stop();
  if (mainPage && typeof mainPage.off === 'function') mainPage.off('dialog', onDialog);
  if (faults.length && mainPage && typeof mainPage.unroute === 'function') {
    await mainPage.unroute(faultUrl, faultRoute).catch(() => {});
    mainPage.off('pageerror', onPageError);
  }
  if (actorPool) await actorPool.close();
  try { saveVars(cwd, varsSet, { flowId: flow.id || flowSlug, runId, env: options.varsEnv }); } catch {}

  const durationMs = Date.now() - flowStartTime;
  const ok = failedCount === 0;
  const allTelemetry = recorders.map((r) => r.getAllTelemetry()).reduce((a, t) => ({ totalNetworkCalls: a.totalNetworkCalls + t.totalNetworkCalls, failedNetworkCalls: a.failedNetworkCalls + t.failedNetworkCalls, totalConsoleErrors: a.totalConsoleErrors + t.totalConsoleErrors }), { totalNetworkCalls: 0, failedNetworkCalls: 0, totalConsoleErrors: 0 });

  const runSummary = {
    runId,
    flowId: flow.id || flowSlug,
    flowName: flow.name || 'unnamed-flow',
    flowPath: flowFilePath,
    timestamp: new Date(runTimestamp).toISOString(),
    ok,
    status: ok ? 'pass' : 'fail',
    totalSteps: steps.length,
    path: pathTaken,
    executedSteps: results.length,
    passedSteps: passedCount,
    failedSteps: failedCount,
    healedSteps: healedCount,
    durationMs,
    runDir,
    results,
    telemetry: {
      totalNetworkCalls: allTelemetry.totalNetworkCalls,
      failedNetworkCalls: allTelemetry.failedNetworkCalls,
      totalConsoleErrors: allTelemetry.totalConsoleErrors,
    },
    dataMode,
    replayRun: options.replayRun || undefined,
    dataSeed: plan.seed,
    dataUsed: dataUsed.map(({ at, ...d }) => d),
    varsSet: Object.keys(varsSet).length ? varsSet : undefined,
    heals: heals.length ? heals : undefined,
    scrapes: scrapes.length ? scrapes : undefined,
    healing: healingMode,
    env: options.envName || undefined,
    device: options.device || undefined,
    browser: options.browser || undefined,
    ...checker.summary(),
    ...security.summary(),
    recording: kept?.frames ? kept : undefined,
    trace: kept?.trace || undefined,
    baseUrl: options.baseUrl || undefined,
    role: options.role || undefined,
    actors: actorState.size ? [...actorState.keys()] : undefined,
    downloads: downloads.length ? downloads : undefined,
    together: togetherRuns.length ? togetherRuns : undefined,
    probe: options.probe ? probe : undefined,
    unexpectedDialogs: unexpectedDialogs.length ? unexpectedDialogs : undefined,
    faults: faults.length ? faults : undefined,
    faultHits: faults.length ? faultHits.length : undefined,
    faultReactions: faults.length ? faultReactions : undefined,
    summary: `${ok ? 'SUCCESS' : 'FAILED'}: ${passedCount}/${pathTaken.length} steps passed${pathTaken.length !== steps.length ? ` (path of ${pathTaken.length} of ${steps.length} nodes)` : ''} (${healedCount} healed) in ${(durationMs / 1000).toFixed(2)}s`,
  };

  // Remember generated values (later runs avoid them) and turn failures into tracked issues.
  try { rememberValues(cwd, flow.id || flowSlug, runSummary.dataUsed, { created: ok && !faults.length && !options.untilNode && !options.fromNode && options.overrideSource !== 'negative' }); } catch {}
  if (options.trackIssues !== false) {
    try { runSummary.issues = recordRunIssues(cwd, flow, runSummary); } catch (e) { runSummary.issues = { error: e.message }; }
    // what the checks found (screenshots, accessibility, speed) counts as the run's issues too
    const ci = runSummary.checkIssues || {};
    const si = runSummary.securityIssues || {};
    if (runSummary.issues && !runSummary.issues.error) for (const k of ['opened', 'reopened', 'updated', 'closed']) runSummary.issues[k] = [...new Set([...(runSummary.issues[k] || []), ...(ci[k] || []), ...(si[k] || [])])];
  }

  // the run's report (report.html in the run folder; src/report/report.mjs)
  if (options.report !== false) {
    try { runSummary.report = writeRunReport(cwd, runSummary).file; } catch {}
  }

  // Persist run-summary.json and latest-run.json
  try {
    fs.writeFileSync(path.join(runDir, 'run-summary.json'), JSON.stringify(runSummary, null, 2), 'utf8');
    fs.writeFileSync(
      path.join(cwd, 'automation', 'runs', 'latest-run.json'),
      JSON.stringify(runSummary, null, 2),
      'utf8'
    );
  } catch {}

  return runSummary;
}
