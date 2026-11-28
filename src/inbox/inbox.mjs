// A test inbox for sign-up links and one-time codes.
//
// Built in: a small SMTP server (default port 1025) that keeps every message it receives as JSON in
// <run dir>/inbox/. Point the app's mail settings (in its dev/test environment) at
// localhost:1025. Or use Mailpit / MailHog: automation_inbox { action: "use", type: "mailpit",
// url: "http://localhost:8025" } (kept in automation/environments.json as "inbox", per environment).
//
// An "email" step waits for a message to an address (by default the email typed earlier in the
// same run), then reads a link or a code from it into a variable.
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';

export function inboxDir() {
  const base = process.env.OPSCODE_AUTOMATION_RUN_DIR || path.join(os.homedir(), '.opscode', 'run');
  return path.join(base, 'inbox');
}

// ---- MIME ------------------------------------------------------------------------------------

function decodeQP(s) {
  return s.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function decodeBody(body, encoding, charset) {
  const enc = String(encoding || '').toLowerCase();
  let buf;
  if (enc === 'base64') buf = Buffer.from(body.replace(/\s+/g, ''), 'base64');
  else if (enc === 'quoted-printable') buf = Buffer.from(decodeQP(body), 'latin1');
  else return body;
  return buf.toString(/utf-?8/i.test(charset || 'utf-8') ? 'utf8' : 'latin1');
}

function decodeWords(s) {
  return String(s || '').replace(/=\?([^?]+)\?([BQ])\?([^?]*)\?=/gi, (_, cs, enc, text) => {
    try {
      const buf = enc.toUpperCase() === 'B' ? Buffer.from(text, 'base64') : Buffer.from(decodeQP(text.replace(/_/g, ' ')), 'latin1');
      return buf.toString(/utf-?8/i.test(cs) ? 'utf8' : 'latin1');
    } catch {
      return text;
    }
  });
}

function splitHead(raw) {
  const i = raw.search(/\r?\n\r?\n/);
  const head = i < 0 ? raw : raw.slice(0, i);
  const body = i < 0 ? '' : raw.slice(i).replace(/^\r?\n\r?\n/, '');
  const headers = {};
  for (const line of head.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const m = /^([^:]+):\s*(.*)$/.exec(line);
    if (m) headers[m[1].toLowerCase()] = m[2];
  }
  return { headers, body };
}

const param = (h, name) => new RegExp(`${name}="?([^";]+)"?`, 'i').exec(h || '')?.[1] || null;

/** { subject, from, to: [], text, html } from a raw RFC 822 message. */
export function parseMessage(raw) {
  const { headers, body } = splitHead(raw);
  const out = { subject: decodeWords(headers.subject || ''), from: decodeWords(headers.from || ''), to: [], text: '', html: '' };
  out.to = String(headers.to || '').split(',').map((x) => (/<([^>]+)>/.exec(x)?.[1] || x).trim().toLowerCase()).filter(Boolean);
  const walk = (hdrs, content) => {
    const type = String(hdrs['content-type'] || 'text/plain').toLowerCase();
    if (type.startsWith('multipart/')) {
      const boundary = param(hdrs['content-type'], 'boundary');
      if (!boundary) return;
      for (const part of content.split(`--${boundary}`).slice(1)) {
        if (part.startsWith('--')) break;
        const p = splitHead(part.replace(/^\r?\n/, ''));
        walk(p.headers, p.body);
      }
      return;
    }
    const text = decodeBody(content, hdrs['content-transfer-encoding'], param(hdrs['content-type'], 'charset'));
    if (type.startsWith('text/html')) out.html += text;
    else if (type.startsWith('text/')) out.text += text;
  };
  walk(headers, body);
  return out;
}

// ---- Built-in SMTP catcher ------------------------------------------------------------------------

/** Start an SMTP server that saves messages into `dir`. Returns { port, close }. */
export function startSmtpCatcher({ port = 1025, host = '127.0.0.1', dir = inboxDir() } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const server = net.createServer((sock) => {
    sock.setEncoding('latin1');
    let buf = '';
    let inData = false;
    let env = { from: null, rcpt: [] };
    const reply = (s) => sock.write(`${s}\r\n`);
    reply('220 opscode-test-inbox ESMTP');
    sock.on('data', (chunk) => {
      buf += chunk;
      while (true) {
        if (inData) {
          const end = buf.indexOf('\r\n.\r\n');
          if (end < 0) return;
          const raw = buf.slice(0, end).replace(/\r\n\.\./g, '\r\n.');
          buf = buf.slice(end + 5);
          inData = false;
          try {
            const msg = parseMessage(Buffer.from(raw, 'latin1').toString('utf8'));
            const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
            const to = env.rcpt.length ? env.rcpt : msg.to;
            fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ id, at: new Date().toISOString(), envelopeFrom: env.from, ...msg, to }, null, 2));
          } catch {}
          env = { from: null, rcpt: [] };
          reply('250 OK: queued');
          continue;
        }
        const nl = buf.indexOf('\r\n');
        if (nl < 0) return;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        const cmd = line.slice(0, 4).toUpperCase();
        if (cmd === 'EHLO') { reply('250-opscode-test-inbox'); reply('250 8BITMIME'); }
        else if (cmd === 'HELO') reply('250 opscode-test-inbox');
        else if (cmd === 'MAIL') { env.from = /<([^>]*)>/.exec(line)?.[1] || null; reply('250 OK'); }
        else if (cmd === 'RCPT') { const a = /<([^>]*)>/.exec(line)?.[1]; if (a) env.rcpt.push(a.toLowerCase()); reply('250 OK'); }
        else if (cmd === 'DATA') { inData = true; reply('354 End data with <CR><LF>.<CR><LF>'); }
        else if (cmd === 'RSET') { env = { from: null, rcpt: [] }; reply('250 OK'); }
        else if (cmd === 'NOOP') reply('250 OK');
        else if (cmd === 'QUIT') { reply('221 Bye'); sock.end(); return; }
        else if (cmd === 'AUTH') reply('235 Authentication successful');
        else if (cmd === 'STAR') reply('454 TLS not available');
        else reply('250 OK');
      }
    });
    sock.on('error', () => {});
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve({ port: server.address().port, close: () => new Promise((r) => server.close(r)) }));
  });
}

// ---- Reading messages -------------------------------------------------------------------------------

/** Messages from the configured inbox, newest first: [{ id, at, to, subject, text, html }]. */
export async function listMessages(cfg = {}) {
  const type = cfg.type || 'builtin';
  if (type === 'builtin') {
    const dir = cfg.dir || inboxDir();
    let names = [];
    try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch {}
    return names.map((n) => { try { return JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')); } catch { return null; } })
      .filter(Boolean).sort((a, b) => String(b.at).localeCompare(String(a.at)));
  }
  const base = String(cfg.url || '').replace(/\/+$/, '');
  if (!base) throw new Error(`The ${type} inbox needs a url (e.g. http://localhost:8025).`);
  if (type === 'mailpit') {
    const list = await (await fetch(`${base}/api/v1/messages?limit=50`)).json();
    const out = [];
    for (const m of list.messages || []) {
      const full = await (await fetch(`${base}/api/v1/message/${m.ID}`)).json();
      out.push({ id: m.ID, at: m.Created, to: (m.To || []).map((t) => String(t.Address).toLowerCase()), subject: m.Subject || '', text: full.Text || '', html: full.HTML || '' });
    }
    return out;
  }
  if (type === 'mailhog') {
    const list = await (await fetch(`${base}/api/v2/messages?limit=50`)).json();
    return (list.items || []).map((m) => {
      const raw = m.Raw?.Data || '';
      const parsed = raw ? parseMessage(raw) : { subject: (m.Content?.Headers?.Subject || [''])[0], text: m.Content?.Body || '', html: '' };
      return { id: m.ID, at: m.Created, to: (m.To || []).map((t) => `${t.Mailbox}@${t.Domain}`.toLowerCase()), subject: parsed.subject, text: parsed.text, html: parsed.html };
    });
  }
  throw new Error(`Unknown inbox type "${type}". Use builtin, mailpit or mailhog.`);
}

export function clearBuiltin(dir = inboxDir()) {
  let n = 0;
  try { for (const f of fs.readdirSync(dir)) if (f.endsWith('.json')) { fs.unlinkSync(path.join(dir, f)); n++; } } catch {}
  return n;
}

const LINK_WORDS = /verify|confirm|activate|reset|token|magic|login|sign/i;

/** All http(s) links of a message: from hrefs first, then the text. */
export function linksOf(msg) {
  const out = [];
  const html = String(msg.html || '');
  for (const m of html.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) out.push({ url: m[1].replace(/&amp;/g, '&'), text: m[2].replace(/<[^>]+>/g, '').trim() });
  for (const m of String(msg.text || '').matchAll(/https?:\/\/[^\s<>"')\]]+/g)) if (!out.some((l) => l.url === m[0])) out.push({ url: m[0], text: '' });
  return out;
}

/** Read what a step asks from a message: "link" (a verify/confirm link), "code" (a 4-8 digit code) or a regex. */
export function extractFromMessage(msg, what = 'code', { linkText } = {}) {
  if (what === 'link') {
    const links = linksOf(msg).filter((l) => /^https?:/i.test(l.url));
    if (!links.length) throw new Error(`No link in the email "${msg.subject}".`);
    const want = linkText ? links.find((l) => l.text.toLowerCase().includes(String(linkText).toLowerCase())) : null;
    return (want || links.find((l) => LINK_WORDS.test(l.url) || LINK_WORDS.test(l.text)) || links[0]).url;
  }
  const hay = `${msg.subject}\n${msg.text || String(msg.html || '').replace(/<[^>]+>/g, ' ')}`;
  if (what === 'code') {
    const near = /(?:code|otp|pin|password|passcode)\D{0,40}?(\d{4,8})\b/i.exec(hay) || /\b(\d{4,8})\b(?=\D{0,40}(?:code|otp|pin))/i.exec(hay);
    const any = near || /\b(\d{6})\b/.exec(hay) || /\b(\d{4,8})\b/.exec(hay);
    if (!any) throw new Error(`No code in the email "${msg.subject}".`);
    return any[1];
  }
  let re;
  try { re = new RegExp(what, 'i'); } catch (e) { throw new Error(`Bad pattern ${what}: ${e.message}`); }
  const m = re.exec(`${hay}\n${String(msg.html || '')}`);
  if (!m) throw new Error(`"${what}" not found in the email "${msg.subject}".`);
  return m[1] !== undefined ? m[1] : m[0];
}

/** Wait for a message to `to` (received after `since`), with a subject containing `subject`. */
export async function waitForMessage(cfg, { to, subject, contains, since = 0, timeoutMs = 30000 } = {}) {
  const want = String(to || '').toLowerCase().trim();
  const end = Date.now() + timeoutMs;
  let seen = 0;
  while (true) {
    const msgs = await listMessages(cfg);
    seen = msgs.length;
    const hit = msgs.find((m) =>
      (!want || (m.to || []).some((t) => t === want))
      && (!since || Date.parse(m.at) >= since - 2000)
      && (!subject || String(m.subject).toLowerCase().includes(String(subject).toLowerCase()))
      && (!contains || `${m.text}\n${m.html}`.toLowerCase().includes(String(contains).toLowerCase())));
    if (hit) return hit;
    if (Date.now() > end) throw new Error(`No email${want ? ` to ${want}` : ''}${subject ? ` with subject "${subject}"` : ''} arrived in ${Math.round(timeoutMs / 1000)} s (the inbox has ${seen} message(s)). Is the app sending mail to the test inbox?`);
    await new Promise((r) => setTimeout(r, 400));
  }
}

// ---- The inbox daemon (built-in SMTP in the background) -------------------------------------------

export function daemonFile() {
  return path.join(path.dirname(inboxDir()), 'inbox-daemon.json');
}

export function daemonStatus() {
  try {
    const d = JSON.parse(fs.readFileSync(daemonFile(), 'utf8'));
    try { process.kill(d.pid, 0); return { running: true, ...d }; } catch { return { running: false, ...d }; }
  } catch {
    return { running: false };
  }
}

/** Body of `opscode-automation inbox-daemon --port N`. */
export async function runInboxDaemon(port = 1025) {
  const srv = await startSmtpCatcher({ port });
  fs.mkdirSync(path.dirname(daemonFile()), { recursive: true });
  fs.writeFileSync(daemonFile(), JSON.stringify({ pid: process.pid, port: srv.port, dir: inboxDir(), startedAt: new Date().toISOString() }));
  const stop = async () => { await srv.close(); process.exit(0); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

// ---- The "email" step ---------------------------------------------------------------------------------

/** The inbox to read for an environment: environments.<env>.inbox, else the project's inbox, else built in. */
export function inboxConfig(envCfg, envName) {
  return (envName && envCfg?.environments?.[envName]?.inbox) || envCfg?.inbox || { type: 'builtin' };
}

const EMAILISH = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The email address typed last in this run (the default "to" of an email step). */
export function lastTypedEmail(dataUsed = [], typed = []) {
  for (const v of [...typed].reverse()) if (EMAILISH.test(String(v || ''))) return String(v);
  for (const d of [...dataUsed].reverse()) if (EMAILISH.test(String(d.value || ''))) return String(d.value);
  return null;
}

/**
 * Wait for the email a step expects and read from it. step: { to, subject, contains, extract:
 * "link" | "code" | regex, linkText, name, timeout }. Returns { value, message }.
 */
export async function runEmailStep(cfg, step, { to, since = 0 } = {}) {
  const want = step.to && !/\{\{/.test(step.to) ? step.to : to;
  if (!want) throw new Error('An email step needs "to" (or an email typed earlier in the flow).');
  const msg = await waitForMessage(cfg, { to: want, subject: step.subject, contains: step.contains, since, timeoutMs: Number(step.timeout) || 30000 });
  const value = extractFromMessage(msg, step.extract || 'code', { linkText: step.linkText });
  return { value, message: { subject: msg.subject, to: msg.to, at: msg.at } };
}
