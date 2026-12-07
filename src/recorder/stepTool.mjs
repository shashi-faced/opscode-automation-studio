// automation_step: the agent acts in the browser. While a recording is running, each step is
// recorded as a flow node (with the agent's description) by the recorder daemon.
import { getBrowserSession, closeSession } from '../cdp/session.mjs';
import { readRecordingSession } from './recorder.mjs';
import { locatorFromTarget, evaluateCondition } from '../flow/targets.mjs';
import { defaultLabel } from '../flow/graph.mjs';
import { robustClick, robustFill, robustPress } from '../flow/input.mjs';
import { normalizeRule } from '../data/generate.mjs';
import { scopeFor, resolveUploadFiles } from '../flow/frames.mjs';
import { readVars, saveVars, extractFrom } from '../data/vars.mjs';
import { resolveValue } from '../flow/graph.mjs';
import { inboxConfig, runEmailStep } from '../inbox/inbox.mjs';
import { readEnvConfig } from '../env/environments.mjs';
import { loadScraper } from '../scrape/store.mjs';
import { runScraper } from '../scrape/run.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { runDir as recorderDir } from './recorder.mjs';
import { readFileContent, checkFile, contentPreview, namePattern, notableLines } from '../files/read.mjs';
import { fillTotp, totpNames } from '../data/totp.mjs';
import { readSecrets } from '../flow/secrets.mjs';
import { roleSecrets } from '../env/environments.mjs';

export const STEP_ACTIONS = ['goto', 'click', 'fill', 'select', 'check', 'uncheck', 'press', 'hover', 'upload', 'drag', 'extract', 'email', 'scrape', 'assert_visible', 'assert_text', 'assert_url', 'wait', 'decision', 'switch_user', 'assert_users'];

/** count / min / max / users of an assert_users step. */
export function usersCount(p) {
  const out = {};
  for (const k of ['count', 'min', 'max']) if (p[k] !== undefined && p[k] !== null && p[k] !== '' && Number.isFinite(Number(p[k]))) out[k] = Number(p[k]);
  if (!('count' in out) && !('min' in out) && !('max' in out)) out.count = 1;
  if (Array.isArray(p.users) && p.users.length) out.users = p.users.map(String);
  return out;
}

/** The checks of a download step, from automation_step's "download" (true or { contains, rows, ... }). */
export function downloadSpec(d) {
  if (!d || typeof d !== 'object') return {};
  const out = {};
  for (const k of ['name', 'type', 'minBytes', 'contains', 'notContains', 'rows', 'columns', 'sheet', 'extract', 'timeoutSec']) if (d[k] !== undefined && d[k] !== null && d[k] !== '') out[k] = d[k];
  if (typeof out.contains === 'string') out.contains = [out.contains];
  if (typeof out.notContains === 'string') out.notContains = [out.notContains];
  return out;
}

/** A user's sign-in in this browser for the site: its cookies, local storage and page. */
async function saveUserState(page, file) {
  let origin = null;
  try { origin = new URL(page.url()).origin; } catch {}
  const cookies = origin ? await page.context().cookies(origin).catch(() => []) : [];
  let local = [];
  try { local = await page.evaluate(() => Object.entries(localStorage)); } catch {}
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ origin, url: page.url(), cookies, localStorage: local }), { encoding: 'utf8', mode: 0o600 });
}

async function restoreUserState(page, st) {
  const ctx = page.context();
  if (st.origin) {
    const host = new URL(st.origin).hostname.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    await ctx.clearCookies({ domain: new RegExp(`(^|\\.)${host}$`) }).catch(() => ctx.clearCookies());
  }
  if (st.cookies?.length) await ctx.addCookies(st.cookies);
  if (st.origin) {
    await page.goto(st.origin, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    await page.evaluate((entries) => { try { localStorage.clear(); for (const [k, v] of entries) localStorage.setItem(k, v); } catch {} }, st.localStorage || []).catch(() => {});
  }
}

/**
 * switch_user: go on as another user (a role) in the same browser. While recording, the steps
 * after it run as that user on replay (in a browser of their own, signed in at the same time).
 * Each user's sign-in is kept for this recording, so switching back is quick.
 */
async function switchUser(page, params, { rec, recording, cwd }) {
  const want = String(params.actor || params.value || '').trim();
  if (!want) throw new Error('switch_user needs "actor": a role (automation_roles), or "main" for the user the recording started as.');
  const mainName = rec?.role || 'main';
  const target = want === 'main' || want === mainName ? 'main' : want;
  const current = (recording ? rec.actor : null) || 'main';
  const dir = path.join(recorderDir(), 'actors', recording ? rec.id : 'adhoc');
  if (target === current) return { actor: target, how: 'already', url: page.url() };
  if (recording) await announce(page, { action: 'actor', phase: 'begin', timestamp: Date.now(), source: 'agent' }, false);
  await saveUserState(page, path.join(dir, `${current}.json`));
  let how;
  const snap = path.join(dir, `${target}.json`);
  if (fs.existsSync(snap)) {
    const st = JSON.parse(fs.readFileSync(snap, 'utf8'));
    await restoreUserState(page, st);
    if (!params.url && st.url) await page.goto(st.url, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    how = 'kept';
  } else if (target === 'main') {
    throw new Error('The first user\'s sign-in was not kept; switch to a role instead.');
  } else {
    const { prepareRole } = await import('../env/roles.mjs');
    const { resolveFlowPath } = await import('../tools.mjs');
    let origin = null;
    try { origin = new URL(page.url()).origin; } catch {}
    const r = await prepareRole({ page, context: page.context() }, cwd, { role: target, env: null, origin, fresh: !!params.freshSignIn, resolveFlowPath });
    if (!r.ok) throw new Error(r.error);
    how = r.how;
  }
  if (params.url) await page.goto(typed0(params.url, cwd), { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
  const url = page.url();
  if (recording) {
    // the recorder script was put in again by the page loads; this marker ends the pause
    await page.waitForTimeout(300);
    await announce(page, { action: 'actor', phase: 'end', actor: target === 'main' ? null : target, url: params.url || url, title: await page.title().catch(() => ''), timestamp: Date.now(), source: 'agent' }, false);
  }
  return { actor: target, how, url };
}

const typed0 = (v, cwd) => resolveValue(String(v ?? ''), { vars: readVars(cwd) });

function pickPage(session, url) {
  let pages = [];
  try {
    pages = session.context.pages().filter((p) => {
      const u = p.url();
      return !p.isClosed() && !u.startsWith('chrome://') && !u.startsWith('devtools://');
    });
  } catch {}
  if (url) {
    const exact = pages.find((p) => p.url() === url);
    if (exact) return exact;
  }
  const nonBlank = pages.filter((p) => p.url() && p.url() !== 'about:blank');
  return nonBlank[nonBlank.length - 1] || pages[pages.length - 1] || session.page;
}

/** Send a node to the recorder (if this page is being recorded) and mute the page's own capture. */
async function announce(page, node, mute) {
  // the recorder also runs inside iframes: mute it there too while the agent acts
  if (mute) {
    for (const f of page.frames()) {
      if (f === page.mainFrame()) continue;
      await f.evaluate(() => { window.__opscodeRecorderMuted = true; }).catch(() => {});
    }
  }
  try {
    return await page.evaluate(async ({ n, mute }) => {
      if (mute) window.__opscodeRecorderMuted = true;
      if (typeof window.opscodeRecordStep !== 'function') return false;
      await window.opscodeRecordStep(n);
      return true;
    }, { n: node, mute });
  } catch {
    return false;
  }
}

async function unmute(page) {
  for (const f of page.frames()) {
    try {
      await f.evaluate(() => {
        // Values the agent typed are already in its node: do not record them again on blur.
        document.querySelectorAll('input, textarea').forEach((el) => { el.__opscodeLastRecordedValue = el.value; });
        window.__opscodeRecorderMuted = false;
      });
    } catch {}
  }
}

async function describeElement(locator) {
  try {
    return await locator.evaluate((el) => (window.__opscodeDescribe ? window.__opscodeDescribe(el) : null));
  } catch {
    return null;
  }
}

export async function performStep(params = {}, context = {}) {
  const action = String(params.action || '').toLowerCase();
  if (!STEP_ACTIONS.includes(action)) {
    return { ok: false, text: `Unknown action "${params.action}". Use one of: ${STEP_ACTIONS.join(', ')}.` };
  }
  const timeout = Number(params.timeoutMs) || 10000;
  const rec = readRecordingSession();
  const recording = !!(rec && rec.isRecording && rec.status === 'recording');

  let session;
  try {
    session = await getBrowserSession({ port: recording ? rec.port || undefined : undefined, persistent: true });
  } catch (err) {
    return { ok: false, text: `Could not reach the browser: ${err.message}` };
  }
  const page = pickPage(session, recording ? rec.currentUrl : null);

  const base = {
    action,
    description: params.description || '',
    label: params.label || undefined,
    source: 'agent',
    timestamp: Date.now(),
    url: page.url(),
    pageTitle: await page.title().catch(() => ''),
  };

  let node = null;
  let recorded = false;
  let outcome;
  let extracted;
  let dialogNode = null;
  let dl = null;
  let switched = null;
  let fileInfo = null;
  const cwd = context.cwd || process.cwd();
  const vars = readVars(cwd);
  // {{var:name}} in a value: typed resolved, recorded as written (so replays use the variable)
  const typed = (v) => resolveValue(String(v ?? ''), { vars });
  // {{totp:name}}: the authenticator code now (the step keeps the placeholder); role.x is the
  // current user's own key (<role>.x in the secrets)
  const who = recording ? (rec.actor && rec.actor !== 'main' ? rec.actor : rec.role) : null;
  const typedAsync = async (v) => (totpNames(String(v ?? '')).length ? fillTotp(typed(v), roleSecrets(readSecrets(cwd), who)) : typed(v));
  // replayed at the same moment as the step before it (two users at once, 0.12.0)
  if (params.together && !['switch_user', 'assert_users'].includes(action)) base.together = true;
  try {
    const scope = params.frame ? await scopeFor(page, params.frame, { timeout }) : page;
    if (params.frame) base.frame = typeof params.frame === 'string' ? (/^[#.[]|^iframe/i.test(params.frame) ? { selector: params.frame } : { name: params.frame, url: undefined, hint: params.frame }) : params.frame;
    // A dialog this action opens: answer it as asked (default accept) and record it after the action.
    if (params.dialog != null) {
      const want = typeof params.dialog === 'object' ? params.dialog : { accept: params.dialog !== 'dismiss' && params.dialog !== false };
      page.once('dialog', async (d) => {
        dialogNode = { action: 'dialog', accept: want.accept !== false, text: want.text, dialogType: d.type(), message: d.message().slice(0, 200), description: `${want.accept !== false ? 'Accept' : 'Dismiss'} ${d.type()} "${d.message().slice(0, 40)}"`, source: 'agent', timestamp: Date.now() };
        try { if (want.accept !== false) await d.accept(want.text != null ? String(want.text) : undefined); else await d.dismiss(); } catch {}
      });
    }
    // this action downloads a file: listen for it before acting (checks: params.download)
    const wantDownload = params.download != null && params.download !== false && ['click', 'press', 'goto'].includes(action);
    if (wantDownload) {
      dl = { spec: downloadSpec(params.download), href: null };
      dl.wait = page.waitForEvent('download', { timeout: (Number(dl.spec.timeoutSec) || 30) * 1000 }).then((d) => d, (e) => e);
      base.download = dl.spec;
    }
    if (params.actor && action !== 'switch_user') throw new Error('To act as another user, first call automation_step { action: "switch_user", actor }.');
    switch (action) {
      case 'switch_user': {
        switched = await switchUser(page, params, { rec, recording, cwd });
        recorded = recording && switched.how !== 'already';
        node = { action: 'switch_user', label: switched.actor === 'main' ? 'Back to the first user' : `Switch to ${switched.actor}` };
        break;
      }
      case 'goto': {
        let url = params.url || params.value;
        if (!url) throw new Error('goto needs "url".');
        if (!/^https?:\/\//i.test(url) && !url.startsWith('file://') && url !== 'about:blank') url = 'https://' + url;
        node = { ...base, url, description: base.description || `Navigate to ${url}` };
        recorded = await announce(page, node, false);
        try {
          await page.goto(typed(url), { waitUntil: 'domcontentloaded', timeout: 30000 });
        } catch (e) {
          if (!dl || !/Download is starting|ERR_ABORTED/i.test(String(e.message))) throw e;
          dl.href = typed(url);
        }
        break;
      }
      case 'extract': {
        if (!params.name) throw new Error('extract needs "name" (the variable to set), and "target" and/or "pattern".');
        const loc = params.target ? locatorFromTarget(scope, params.target) : scope.locator('body');
        await loc.waitFor({ state: 'visible', timeout });
        const selectorSet = params.target ? await describeElement(loc) : null;
        extracted = extractFrom(await loc.innerText({ timeout }), params.pattern);
        node = { ...base, selectorSet: selectorSet || (params.target ? { cssSelector: typeof params.target === 'string' ? params.target : null } : null), target: params.target, pattern: params.pattern || undefined, name: params.name, description: base.description || `Read ${params.name}` };
        if (!node.label) node.label = `Read "${params.name}"`;
        recorded = await announce(page, node, false);
        saveVars(cwd, { [params.name]: extracted });
        break;
      }
      case 'email': {
        // read a sign-up link or a one-time code from the test inbox (src/inbox/inbox.mjs)
        const extract = params.extract || 'code';
        const name = params.name || (extract === 'link' ? 'email.link' : 'email.code');
        const steps = recording ? rec.steps || [] : [];
        const fills = steps.filter((x) => x.action === 'fill' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(x.value || '')));
        const given = params.to ? typed(params.to) : null;
        const src = given ? [...fills].reverse().find((x) => String(x.value).toLowerCase() === given.toLowerCase()) : fills[fills.length - 1];
        const to = given || src?.value || null;
        const cfg = inboxConfig(readEnvConfig(cwd), null);
        const got = await runEmailStep(cfg, { ...params, extract }, { to, since: recording ? (rec.startTime || Date.now() - 600000) : Date.now() - 600000 });
        extracted = got.value;
        node = {
          ...base,
          // the address typed in that step on each replay (it gets new test data every run)
          to: src ? `{{node:${src.id}}}` : params.to || undefined,
          subject: params.subject || undefined,
          contains: params.contains || undefined,
          extract,
          linkText: params.linkText || undefined,
          name,
          open: extract === 'link' ? params.open !== false : undefined,
          timeout: params.timeoutMs ? Number(params.timeoutMs) : undefined,
          description: base.description || `Read the ${extract === 'link' ? 'link' : extract === 'code' ? 'code' : 'value'} from the email "${got.message.subject}"`,
        };
        if (!node.label) node.label = defaultLabel(node);
        recorded = await announce(page, node, false);
        saveVars(cwd, { [name]: extracted });
        if (extract === 'link' && params.open !== false) await page.goto(extracted, { waitUntil: 'domcontentloaded', timeout: 30000 });
        break;
      }
      case 'scrape': {
        // read data with a saved scraper on this page (kept with its history); recorded as a flow step
        if (!params.scraper) throw new Error('scrape needs "scraper" (a saved scraper: automation_scraper_save).');
        const spec = loadScraper(cwd, params.scraper);
        if (!spec) throw new Error(`No scraper "${params.scraper}".`);
        const got = await runScraper({ page }, cwd, { ...spec, url: undefined, urls: undefined, flow: undefined }, { here: true, source: { tool: 'automation_step' } });
        extracted = `${got.rows.length} item(s) (+${got.diff.added} −${got.diff.removed} ~${got.diff.changed})`;
        node = { ...base, scraper: spec.name, minItems: params.minItems != null ? Number(params.minItems) : undefined, description: base.description || `Scrape ${spec.name} on this page` };
        if (!node.label) node.label = defaultLabel(node);
        recorded = await announce(page, node, false);
        break;
      }
      case 'drag': {
        const from = locatorFromTarget(scope, params.target);
        const to = locatorFromTarget(scope, params.to);
        await from.waitFor({ state: 'visible', timeout });
        await to.waitFor({ state: 'visible', timeout });
        node = { ...base, selectorSet: await describeElement(from), to: await describeElement(to), target: params.target };
        if (!node.label) node.label = defaultLabel(node);
        recorded = await announce(page, node, true);
        await from.dragTo(to, { timeout });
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
      case 'assert_visible': {
        const loc = locatorFromTarget(scope, params.target);
        if (action === 'upload') await loc.waitFor({ state: 'attached', timeout });
        else await loc.waitFor({ state: 'visible', timeout });
        const selectorSet = await describeElement(loc);
        node = {
          ...base,
          selectorSet: selectorSet || { cssSelector: typeof params.target === 'string' ? params.target : null },
          target: params.target,
        };
        if (action === 'fill' || action === 'select') node.value = String(params.value ?? '');
        if (action === 'press') node.key = params.key || 'Enter';
        // a password typed by the agent goes to automation/.secrets.json like one typed by a person
        const ctx = selectorSet?.domContext || {};
        if (action === 'fill' && (params.sensitive || ctx.inputType === 'password' || /pass|secret|otp|pin|token/i.test(ctx.name || ctx.id || ''))) node.sensitive = true;
        if (action === 'fill') node.fieldName = params.fieldName || selectorSet?.domContext?.label || undefined;
        if ((action === 'fill' || action === 'select') && params.data != null) node.data = normalizeRule(params.data);
        if ((action === 'fill' || action === 'select') && params.exportAs) node.exportAs = String(params.exportAs);
        if (action === 'upload') node.files = (Array.isArray(params.files) ? params.files : [params.files || params.value]).filter(Boolean).map(String);
        if (!node.label) node.label = defaultLabel(node);
        if (dl && action === 'click') dl.href = await loc.evaluate((el) => { const a = el.closest('a[href]'); return a && !/^(blob:|javascript:|data:)/.test(a.href) ? a.href : null; }).catch(() => null);
        recorded = await announce(page, node, true);
        if (action === 'click') await robustClick(page, loc, { timeout });
        else if (action === 'fill') await robustFill(loc, await typedAsync(params.value), { timeout });
        else if (action === 'select') await loc.selectOption(typed(params.value), { timeout });
        else if (action === 'hover') await loc.hover({ timeout });
        else if (action === 'upload') {
          if (!node.files.length) throw new Error('upload needs "files": file names in automation/files/ or paths.');
          await loc.setInputFiles(resolveUploadFiles(cwd, node.files).paths, { timeout });
        }
        else if (action === 'check' || action === 'uncheck') {
          const want = action === 'check';
          if ((await loc.isChecked()) !== want) await robustClick(page, loc, { timeout });
          if ((await loc.isChecked()) !== want) throw new Error(`The box did not become ${want ? 'checked' : 'unchecked'}.`);
        }
        else if (action === 'press') await robustPress(page, loc, params.key || 'Enter', { timeout });
        break;
      }
      case 'assert_text': {
        if (!params.value) throw new Error('assert_text needs "value".');
        await page.getByText(String(params.value)).first().waitFor({ state: 'visible', timeout });
        node = { ...base, value: String(params.value) };
        recorded = await announce(page, node, false);
        break;
      }
      case 'assert_url': {
        if (!params.value) throw new Error('assert_url needs "value" (text the URL must contain).');
        const end = Date.now() + timeout;
        while (!page.url().includes(String(params.value))) {
          if (Date.now() > end) throw new Error(`URL ${page.url()} does not contain "${params.value}"`);
          await new Promise((r) => setTimeout(r, 150));
        }
        node = { ...base, value: String(params.value) };
        recorded = await announce(page, node, false);
        break;
      }
      case 'assert_users': {
        // how many users see a text: checked on replay, where each user has a browser of their own
        if (!params.value) throw new Error('assert_users needs "value" (the text) and "count" (or min / max).');
        node = { ...base, value: String(params.value), ...usersCount(params) };
        if (!node.label) node.label = defaultLabel(node);
        recorded = await announce(page, node, false);
        break;
      }
      case 'wait': {
        const ms = Math.min(Number(params.ms || params.value) || 1000, 60000);
        await page.waitForTimeout(ms);
        node = { ...base, ms };
        recorded = await announce(page, node, false);
        break;
      }
      case 'decision': {
        const condition = params.condition || null;
        outcome = await evaluateCondition(page, condition, Number(params.timeoutMs) || 1500);
        node = { ...base, condition, outcome };
        recorded = await announce(page, node, false);
        break;
      }
    }
    if (dl) fileInfo = await takeDownload(page, dl, cwd, recording ? rec.steps || [] : []);
    await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(300);
    if (dialogNode) await announce(page, dialogNode, false);
    // a value this fill publishes is usable at once by later steps
    if (node?.exportAs && params.value != null) saveVars(cwd, { [node.exportAs]: typed(params.value) });
  } catch (err) {
    await unmute(page);
    return { ok: false, text: `Step "${action}" failed: ${err.message}`, data: { action, url: page.url(), recorded } };
  } finally {
    if (session && !session.isCdp) await closeSession(session);
  }
  await unmute(page);

  const label = node?.label || defaultLabel(node || { action });
  const where = page.url();
  const parts = [`${recorded ? 'Recorded' : 'Did'}: ${label}${node?.description && node.description !== label ? ` (${node.description})` : ''}`];
  if (action === 'decision') parts.push(`Condition is ${outcome ? 'TRUE' : 'FALSE'}: the next steps go on the "${outcome ? 'yes' : 'no'}" branch.`);
  if (action === 'extract') parts.push(`${params.name} = "${extracted}" (use it as {{var:${params.name}}})`);
  if (action === 'scrape') parts.push(`Scraped ${extracted}.`);
  if (action === 'email') parts.push(`${node?.name} = "${extracted}" (use it as {{var:${node?.name}}})`);
  if (dialogNode) parts.push(`Dialog: ${dialogNode.description}`);
  if (action === 'assert_users') parts.push('This is checked when the flow is replayed: then each user has a browser of their own (here they share this one).');
  if (base.together) parts.push('On replay this step starts at the same moment as the step before it (each user in their own browser). Here it ran after it.');
  if (action === 'fill' && totpNames(String(params.value ?? '')).length) parts.push('Typed the authenticator code of this moment; on replay the code is made again from the same key.');
  if (switched) parts.push(switched.how === 'already' ? `Already acting as ${switched.actor === 'main' ? 'the first user' : switched.actor}.` : `Now acting as ${switched.actor === 'main' ? 'the first user' : switched.actor} (${switched.how === 'kept' ? 'their sign-in from earlier in this recording' : switched.how === 'saved' ? 'the saved sign-in' : switched.how === 'signed-in' ? 'signed in with the role\'s sign-in flow' : switched.how}).${recording ? ' The steps you record now run as this user; on replay each user has a browser of their own, signed in at the same time.' : ''}`);
  if (fileInfo) {
    parts.push(`Downloaded ${fileInfo.content.name} → ${fileInfo.rel}`);
    parts.push(contentPreview(fileInfo.content, { lines: 8 }));
    const bad = fileInfo.checks.filter((c) => !c.ok);
    if (fileInfo.checks.length) parts.push(`Checks: ${fileInfo.checks.map((c) => `${c.ok ? '✓' : '✗'} ${c.detail}`).join('; ')}`);
    if (!Object.keys(fileInfo.spec).some((k) => ['contains', 'rows', 'columns'].includes(k))) {
      const lines = notableLines(fileInfo.content, 3);
      parts.push(`No content checks yet. Add some with automation_flow_edit { op: "update", node, changes: { download: { contains: [${lines.map((l) => JSON.stringify(l)).join(', ')}]${fileInfo.content.rows ? `, rows: { min: 1 }` : ''} } } } (use {{var:x}} or {{node:id}} for values that change every run).`);
    }
    if (bad.length) {
      parts.push('The file did not pass its checks. The step is recorded with them: change them with automation_flow_edit if they are wrong.');
      return { ok: false, text: parts.join('\n'), data: { action, label, recorded, url: where, download: { file: fileInfo.rel, name: fileInfo.content.name, type: fileInfo.content.type, checks: fileInfo.checks } } };
    }
  }
  parts.push(`Page now: ${where}`);
  if (!recording) parts.push('(No recording is running, so this step was not saved. Start one with automation_record_start.)');
  return {
    ok: true,
    text: parts.join('\n'),
    data: { action, label, recorded, outcome, value: extracted, dialog: dialogNode || undefined, url: where, title: await page.title().catch(() => ''), actor: switched?.actor, download: fileInfo ? { file: fileInfo.rel, name: fileInfo.content.name, type: fileInfo.content.type, size: fileInfo.content.size, pages: fileInfo.content.pages, rows: fileInfo.content.rows ? fileInfo.content.rows.length - 1 : undefined, checks: fileInfo.checks, suggested: notableLines(fileInfo.content, 5) } : undefined },
  };
}

/** The file a step downloaded: saved under automation/downloads/, read and checked. */
async function takeDownload(page, dl, cwd, recSteps = []) {
  const got = await dl.wait;
  const dir = path.join(cwd, 'automation', 'downloads');
  fs.mkdirSync(dir, { recursive: true });
  let name;
  let file;
  if (got && !(got instanceof Error)) {
    name = got.suggestedFilename() || 'download';
    file = path.join(dir, `${Date.now()}-${name.replace(/[^\w.\- ]+/g, '_')}`);
    await got.saveAs(file);
  } else if (dl.href) {
    // the browser did not report a download: fetch the link with the page's sign-in
    const resp = await page.context().request.get(dl.href, { timeout: 30000 });
    if (!resp.ok()) throw new Error(`The file link answered ${resp.status()}`);
    const cd = resp.headers()['content-disposition'] || '';
    name = decodeURIComponent((/filename\*=UTF-8''([^;]+)/i.exec(cd) || /filename="?([^";]+)"?/i.exec(cd) || [])[1] || path.basename(new URL(dl.href).pathname) || 'download');
    file = path.join(dir, `${Date.now()}-${name.replace(/[^\w.\- ]+/g, '_')}`);
    fs.writeFileSync(file, await resp.body());
  } else {
    throw new Error(`No file was downloaded within ${Number(dl.spec.timeoutSec) || 30} s.`);
  }
  const content = readFileContent(file, { name });
  if (!dl.spec.name) dl.spec.name = namePattern(name);
  // {{var:x}} and {{node:id}} in the checks: this recording's values (the step keeps the placeholders)
  const fill = (t) => typed0(String(t).replace(/\{\{node:([^}]+)\}\}/g, (m, id) => recSteps.find((x) => x.id === id)?.value ?? m), cwd);
  const now = { ...dl.spec, contains: [].concat(dl.spec.contains || []).map(fill), notContains: [].concat(dl.spec.notContains || []).map(fill) };
  return { file, rel: path.relative(cwd, file), content, checks: checkFile(content, now), spec: dl.spec };
}
