// A small SMTP client for alert emails: STARTTLS or TLS, AUTH PLAIN/LOGIN, text + HTML, attachments.
import net from 'node:net';
import tls from 'node:tls';
import os from 'node:os';

const b64 = (s) => Buffer.from(String(s), 'utf8').toString('base64');
const wrap76 = (s) => s.replace(/(.{76})/g, '$1\r\n');
const encodeHeader = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${b64(s)}?=`);

/** The raw message (CRLF lines, dot-stuffed by send). */
export function buildMessage({ from, to, subject, text, html, attachments = [] }) {
  const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const mixed = `mixed-${id}`;
  const alt = `alt-${id}`;
  const head = [
    `From: ${from}`,
    `To: ${[].concat(to).join(', ')}`,
    `Subject: ${encodeHeader(subject || '')}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${id}@opscode.local>`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${mixed}"`,
  ];
  const parts = [];
  parts.push(`--${mixed}`, `Content-Type: multipart/alternative; boundary="${alt}"`, '');
  parts.push(`--${alt}`, 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', wrap76(b64(text || '')));
  if (html) parts.push(`--${alt}`, 'Content-Type: text/html; charset=utf-8', 'Content-Transfer-Encoding: base64', '', wrap76(b64(html)));
  parts.push(`--${alt}--`);
  for (const a of attachments) {
    const data = Buffer.isBuffer(a.content) ? a.content : Buffer.from(String(a.content || ''), 'utf8');
    parts.push(`--${mixed}`, `Content-Type: ${a.contentType || 'application/octet-stream'}; name="${a.filename}"`, `Content-Disposition: attachment; filename="${a.filename}"`, 'Content-Transfer-Encoding: base64', '', wrap76(data.toString('base64')));
  }
  parts.push(`--${mixed}--`, '');
  return [...head, '', ...parts].join('\r\n');
}

/** Send one message. smtp: { host, port, secure, user, pass, from, startTls (default when offered) } */
export function sendMail(smtp, msg, { timeoutMs = 20000 } = {}) {
  const host = smtp.host || 'localhost';
  const port = Number(smtp.port) || (smtp.secure ? 465 : 25);
  const from = smtp.from || msg.from || `opscode@${os.hostname()}`;
  const rcpts = [].concat(msg.to).filter(Boolean);
  if (!rcpts.length) return Promise.reject(new Error('No recipient'));
  const raw = buildMessage({ ...msg, from }).replace(/\r\n\./g, '\r\n..');
  const addr = (s) => (/<([^>]+)>/.exec(s)?.[1] || s).trim();
  return new Promise((resolve, reject) => {
    let sock = smtp.secure ? tls.connect({ host, port, servername: host }) : net.connect({ host, port });
    let buf = '';
    let waiting = null;
    let ext = '';
    const timer = setTimeout(() => finish(new Error(`SMTP ${host}:${port} did not answer in time`)), timeoutMs);
    const finish = (err, val) => {
      clearTimeout(timer);
      try { sock.end(); } catch {}
      if (err) reject(err); else resolve(val);
    };
    const onData = (d) => {
      buf += d.toString('utf8');
      // a reply ends with a line "NNN text" (not "NNN-text")
      const lines = buf.split('\r\n');
      const last = lines.length >= 2 ? lines[lines.length - 2] : '';
      if (/^\d{3} /.test(last) && waiting) {
        const reply = buf;
        buf = '';
        const w = waiting;
        waiting = null;
        w(reply);
      }
    };
    const attach = (s) => { s.on('data', onData); s.on('error', (e) => finish(e)); };
    attach(sock);
    const read = () => new Promise((r) => { waiting = r; if (buf && /^\d{3} /m.test(buf.split('\r\n').slice(-2)[0] || '')) onData(Buffer.alloc(0)); });
    const cmd = async (line, want) => {
      if (line != null) sock.write(`${line}\r\n`);
      const reply = await read();
      const code = Number(reply.slice(0, 3));
      if (want && !want.includes(code)) throw new Error(`SMTP: "${(line || '').replace(/^(AUTH \w+) .*/, '$1 …')}" → ${reply.trim().split('\r\n').pop()}`);
      return reply;
    };
    (async () => {
      await cmd(null, [220]);
      ext = await cmd(`EHLO ${os.hostname() || 'opscode'}`, [250]);
      if (!smtp.secure && smtp.startTls !== false && /STARTTLS/i.test(ext)) {
        await cmd('STARTTLS', [220]);
        sock.removeAllListeners('data');
        sock = tls.connect({ socket: sock, servername: host, rejectUnauthorized: smtp.rejectUnauthorized !== false });
        attach(sock);
        await new Promise((r, j) => { sock.once('secureConnect', r); sock.once('error', j); });
        ext = await cmd(`EHLO ${os.hostname() || 'opscode'}`, [250]);
      }
      if (smtp.user) {
        if (/AUTH[^\r\n]*PLAIN/i.test(ext)) await cmd(`AUTH PLAIN ${b64(`\0${smtp.user}\0${smtp.pass || ''}`)}`, [235]);
        else {
          await cmd('AUTH LOGIN', [334]);
          await cmd(b64(smtp.user), [334]);
          await cmd(b64(smtp.pass || ''), [235]);
        }
      }
      await cmd(`MAIL FROM:<${addr(from)}>`, [250]);
      for (const r of rcpts) await cmd(`RCPT TO:<${addr(r)}>`, [250, 251]);
      await cmd('DATA', [354]);
      await cmd(`${raw}\r\n.`, [250]);
      sock.write('QUIT\r\n');
      finish(null, { ok: true, to: rcpts });
    })().catch((e) => finish(e));
  });
}
