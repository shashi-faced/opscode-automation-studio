// Alerts (0.8.0): tell the team when runs fail, issues come back, or scraped data changes. Channels
// are in automation/alerts.json; webhook URLs and SMTP passwords are secrets (automation/.secrets.json,
// referenced as {{secret:alerts.<id>}}), never in the config file.
//
// { "channels": [ { "id": "team", "type": "slack" | "teams" | "discord" | "webhook", "url": "{{secret:alerts.team}}" },
//                 { "id": "qa", "type": "email", "to": ["qa@x.test"], "smtp": { "host", "port", "secure", "user", "pass": "{{secret:alerts.qa.password}}", "from" } } ],
//   "on": { "failure": true, "regression": true, "newIssue": true, "fixed": false, "pass": false, "scrape": true },
//   "attachReport": true }
import fs from 'node:fs';
import path from 'node:path';
import { readSecrets, mergeSecrets } from '../flow/secrets.mjs';
import { loadIssues } from '../issues/tracker.mjs';
import { sendMail } from './smtp.mjs';
import { esc } from '../report/report.mjs';

export const CHANNEL_TYPES = ['slack', 'teams', 'discord', 'webhook', 'email'];
export const DEFAULT_ON = { failure: true, regression: true, newIssue: true, fixed: false, pass: false, scrape: true };

const file = (cwd) => path.join(cwd, 'automation', 'alerts.json');

export function readAlerts(cwd) {
  let c = {};
  try { c = JSON.parse(fs.readFileSync(file(cwd), 'utf8')); } catch {}
  return { channels: Array.isArray(c.channels) ? c.channels : [], on: { ...DEFAULT_ON, ...(c.on || {}) }, attachReport: c.attachReport !== false, history: [] };
}

export function saveAlerts(cwd, cfg) {
  fs.mkdirSync(path.dirname(file(cwd)), { recursive: true });
  const { history, ...rest } = cfg;
  fs.writeFileSync(file(cwd), JSON.stringify(rest, null, 2), 'utf8');
}

const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'alerts';

/**
 * Add or change a channel. A url / password given here goes into the secrets file; the config keeps
 * only {{secret:...}}. Returns the channel as saved.
 */
export function setChannel(cwd, ch) {
  const type = String(ch.type || '').toLowerCase();
  if (!CHANNEL_TYPES.includes(type)) throw new Error(`Channel type must be one of ${CHANNEL_TYPES.join(', ')}`);
  const cfg = readAlerts(cwd);
  const id = slug(ch.id || ch.name || type);
  const prev = cfg.channels.find((c) => c.id === id) || {};
  const out = { ...prev, id, type, ...(ch.name ? { name: String(ch.name) } : {}) };
  if (type === 'email') {
    const to = [].concat(ch.to || prev.to || []).flatMap((x) => String(x).split(/[,;\s]+/)).filter(Boolean);
    if (!to.length) throw new Error('Give "to": who gets the email');
    for (const t of to) if (!/^[^@\s]+@[^@\s]+$/.test(t)) throw new Error(`Not an email address: ${t}`);
    const smtp = { ...(prev.smtp || {}), ...(ch.smtp || {}) };
    if (!smtp.host) throw new Error('Give smtp.host (and port, user, from); for a test, the built-in inbox: localhost 1025');
    if (smtp.pass && !/^\{\{secret:/.test(smtp.pass)) {
      mergeSecrets(cwd, { [`alerts.${id}.password`]: String(smtp.pass) });
      smtp.pass = `{{secret:alerts.${id}.password}}`;
    }
    out.to = to;
    out.smtp = { host: String(smtp.host), port: Number(smtp.port) || 587, ...(smtp.secure ? { secure: true } : {}), ...(smtp.user ? { user: String(smtp.user) } : {}), ...(smtp.pass ? { pass: smtp.pass } : {}), ...(smtp.from ? { from: String(smtp.from) } : {}) };
  } else {
    const url = ch.url || prev.url;
    if (!url) throw new Error('Give the webhook "url"');
    if (/^\{\{secret:/.test(url)) out.url = url;
    else {
      if (!/^https?:\/\//i.test(url)) throw new Error('The webhook url must start with http:// or https://');
      mergeSecrets(cwd, { [`alerts.${id}`]: String(url) });
      out.url = `{{secret:alerts.${id}}}`;
    }
  }
  if (ch.on && typeof ch.on === 'object') out.on = ch.on;
  cfg.channels = [...cfg.channels.filter((c) => c.id !== id), out];
  saveAlerts(cwd, cfg);
  return out;
}

export function removeChannel(cwd, id) {
  const cfg = readAlerts(cwd);
  const before = cfg.channels.length;
  cfg.channels = cfg.channels.filter((c) => c.id !== id);
  saveAlerts(cwd, cfg);
  return before !== cfg.channels.length;
}

/** A channel for listing: where it goes, without the secret. */
export function channelLine(c) {
  if (c.type === 'email') return `${c.id}: email to ${c.to.join(', ')} via ${c.smtp.host}:${c.smtp.port}`;
  return `${c.id}: ${c.type} webhook (${c.url})`;
}

function fill(v, secrets) {
  return String(v || '').replace(/\{\{secret:([^}]+)\}\}/g, (m, k) => {
    if (secrets[k] == null) throw new Error(`Missing secret "${k}" in automation/.secrets.json`);
    return secrets[k];
  });
}

const ICON = { fail: '❌', pass: '✅', warn: '⚠️', info: 'ℹ️' };

/** An alert from a batch (or single) run. Returns null when nothing in it is worth an alert. */
export function runAlert(cwd, batch, { title = 'Test run', on = DEFAULT_ON, report = null } = {}) {
  const results = batch.results || [];
  const failed = results.filter((r) => r.status === 'fail');
  const skipped = results.filter((r) => r.status === 'idle');
  const ids = (k) => [...new Set(results.flatMap((r) => r.issues?.[k] || []))];
  const opened = ids('opened');
  const reopened = ids('reopened');
  const closed = ids('closed');
  const kinds = [];
  if (failed.length) kinds.push('failure');
  if (reopened.length) kinds.push('regression');
  if (opened.length) kinds.push('newIssue');
  if (closed.length) kinds.push('fixed');
  if (!failed.length && !skipped.length) kinds.push('pass');
  if (!kinds.some((k) => on[k])) return null;
  const store = loadIssues(cwd);
  const issueText = (id) => { const i = store.issues.find((x) => x.id === id); return i ? `${i.id} ${i.title}` : id; };
  const where = [batch.env && `on ${batch.env}`, batch.role && `as ${batch.role}`].filter(Boolean).join(' ');
  const level = failed.length || skipped.length ? 'fail' : reopened.length ? 'warn' : 'pass';
  const head = failed.length
    ? `${title}: ${failed.length} of ${batch.totalFlows ?? results.length} flow${(batch.totalFlows ?? results.length) === 1 ? '' : 's'} failed${where ? ` (${where})` : ''}`
    : `${title}: all ${batch.totalFlows ?? results.length} flow${results.length === 1 ? '' : 's'} passed${where ? ` (${where})` : ''}`;
  const lines = [];
  for (const r of failed.slice(0, 15)) {
    const iss = [...(r.issues?.opened || []), ...(r.issues?.reopened || []), ...(r.issues?.updated || [])][0];
    lines.push(`${r.flowName}: ${r.failedStep?.label ? `step "${r.failedStep.label}": ` : ''}${String(r.failedStep?.error || r.summary || '').slice(0, 220)}${iss ? ` (${iss})` : ''}`);
  }
  if (failed.length > 15) lines.push(`… and ${failed.length - 15} more`);
  if (skipped.length) lines.push(`Skipped: ${skipped.map((r) => r.flowName).join(', ')}`);
  const sections = [];
  if (reopened.length) sections.push({ title: 'Back again (regressions)', items: reopened.map(issueText) });
  if (opened.length) sections.push({ title: 'New issues', items: opened.map(issueText) });
  if (closed.length && on.fixed) sections.push({ title: 'Fixed', items: closed.map(issueText) });
  return { level, title: head, lines, sections, report, kinds };
}

/** An alert from a scraper run: watched changes and failed data checks. null when nothing to say. */
export function scrapeAlert(spec, res, { on = DEFAULT_ON } = {}) {
  if (!on.scrape) return null;
  const changes = res.watch?.items || [];
  const failed = (res.checks || []).filter((c) => !c.ok);
  if (!changes.length && !failed.length) return null;
  const lines = changes.slice(0, 20).map(changeLine);
  if (changes.length > 20) lines.push(`… and ${changes.length - 20} more`);
  const sections = failed.length ? [{ title: 'Data checks failed', items: failed.map((c) => c.detail) }] : [];
  return { level: failed.length ? 'fail' : 'info', title: `Scraper ${spec.name}: ${changes.length ? `${changes.length} change${changes.length === 1 ? '' : 's'}` : ''}${changes.length && failed.length ? ', ' : ''}${failed.length ? `${failed.length} check${failed.length === 1 ? '' : 's'} failed` : ''} (${res.rows?.length ?? res.count ?? 0} items)`, lines, sections, kinds: ['scrape'] };
}

export function changeLine(c) {
  const name = c.name || c.key;
  if (c.kind === 'added') return `New: ${name}${c.value != null ? ` (${c.field} ${c.value})` : ''}`;
  if (c.kind === 'removed') return `Gone: ${name}`;
  if (c.kind === 'below') return `${name}: ${c.field} ${c.to} is below ${c.limit}${c.from != null ? ` (was ${c.from})` : ''}`;
  if (c.kind === 'above') return `${name}: ${c.field} ${c.to} is above ${c.limit}${c.from != null ? ` (was ${c.from})` : ''}`;
  return `${name}: ${c.field} ${c.from ?? '—'} → ${c.to ?? '—'}${c.pct != null ? ` (${c.pct > 0 ? '+' : ''}${c.pct}%)` : ''}`;
}

export function alertText(a) {
  const out = [`${ICON[a.level] || ''} ${a.title}`.trim()];
  for (const l of a.lines) out.push(`• ${l}`);
  for (const s of a.sections || []) {
    out.push('', `${s.title}:`);
    for (const i of s.items.slice(0, 15)) out.push(`• ${i}`);
  }
  if (a.report) out.push('', `Report: ${a.report}`);
  return out.join('\n');
}

export function alertHtml(a) {
  const color = a.level === 'fail' ? '#c0262d' : a.level === 'warn' ? '#a15c00' : a.level === 'pass' ? '#17803d' : '#1d4ed8';
  const list = (items) => `<ul>${items.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>`;
  return `<div style="font:14px/1.5 system-ui,sans-serif"><h2 style="font-size:17px;color:${color};margin:0 0 8px">${esc(a.title)}</h2>${a.lines.length ? list(a.lines) : ''}${(a.sections || []).map((s) => `<h3 style="font-size:14px;margin:12px 0 4px">${esc(s.title)}</h3>${list(s.items.slice(0, 15))}`).join('')}${a.report ? `<p style="color:#666">The full report is attached (${esc(path.basename(a.report))}).</p>` : ''}</div>`;
}

async function post(url, body) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${(await r.text().catch(() => '')).slice(0, 120)}`);
}

/**
 * Send an alert to every channel (or `only` ids) whose triggers match. Returns [{ channel, ok, error? }].
 */
export async function sendAlert(cwd, alert, { only = null, test = false } = {}) {
  if (!alert) return [];
  const cfg = readAlerts(cwd);
  const secrets = readSecrets(cwd);
  const out = [];
  for (const ch of cfg.channels) {
    if (only && !only.includes(ch.id)) continue;
    const on = { ...cfg.on, ...(ch.on || {}) };
    if (!test && alert.kinds && !alert.kinds.some((k) => on[k])) continue;
    try {
      const text = alertText(alert);
      if (ch.type === 'email') {
        const smtp = { ...ch.smtp, pass: ch.smtp.pass ? fill(ch.smtp.pass, secrets) : undefined };
        const attachments = [];
        if (cfg.attachReport && alert.report) {
          const abs = path.resolve(cwd, alert.report);
          if (fs.existsSync(abs) && fs.statSync(abs).size < 15 * 1024 * 1024) attachments.push({ filename: path.basename(abs), contentType: 'text/html', content: fs.readFileSync(abs) });
        }
        await sendMail(smtp, { to: ch.to, subject: alert.title, text, html: alertHtml(alert), attachments });
      } else {
        const url = fill(ch.url, secrets);
        if (ch.type === 'slack') await post(url, { text });
        else if (ch.type === 'teams') await post(url, { text: text.replace(/\n/g, '\n\n') });
        else if (ch.type === 'discord') await post(url, { content: text.slice(0, 1990) });
        else await post(url, { title: alert.title, level: alert.level, text, lines: alert.lines, sections: alert.sections, report: alert.report || null });
      }
      out.push({ channel: ch.id, ok: true });
    } catch (e) {
      out.push({ channel: ch.id, ok: false, error: String(e.message || e).slice(0, 200) });
    }
  }
  try {
    const logFile = path.join(cwd, 'automation', 'alerts-log.json');
    let log = [];
    try { log = JSON.parse(fs.readFileSync(logFile, 'utf8')); } catch {}
    log.push({ at: new Date().toISOString(), title: alert.title, level: alert.level, sent: out });
    fs.writeFileSync(logFile, JSON.stringify(log.slice(-100), null, 2), 'utf8');
  } catch {}
  return out;
}

export function sentText(sent) {
  if (!sent?.length) return '';
  const ok = sent.filter((s) => s.ok).map((s) => s.channel);
  const bad = sent.filter((s) => !s.ok);
  return `Alert sent to ${ok.length ? ok.join(', ') : 'no channel'}${bad.length ? `; failed: ${bad.map((s) => `${s.channel} (${s.error})`).join(', ')}` : ''}.`;
}
