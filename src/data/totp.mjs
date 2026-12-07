// Authenticator-app codes (0.12.0): the 6-digit code of a two-step sign-in, made from the secret
// key the site shows when the authenticator is set up (RFC 6238 TOTP, RFC 4226 HOTP). A step types
// {{totp:<name>}}; the key is the secret <name> in automation/.secrets.json: the base32 key
// ("JBSW Y3DP EHPK 3PXP") or the otpauth:// link of the QR code.
import crypto from 'node:crypto';

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** Base32 (RFC 4648) to bytes; spaces, dashes and padding are ignored, letters in any case. */
export function base32Decode(text) {
  const clean = String(text || '').toUpperCase().replace(/[\s\-=]/g, '');
  if (!clean) throw new Error('The authenticator key is empty');
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    const v = B32.indexOf(ch);
    if (v < 0) throw new Error(`The authenticator key has a character that is not base32: "${ch}"${/[018]/.test(ch) ? ' (keys use the letters O, I and B, not 0, 1 and 8)' : ''}`);
    value = (value << 5) | v;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** The key, digits, period and algorithm of a secret: a base32 key or an otpauth://totp/ link. */
export function parseTotpSecret(secret) {
  const s = String(secret || '').trim();
  if (/^otpauth:\/\//i.test(s)) {
    let u;
    try { u = new URL(s); } catch { throw new Error('The otpauth:// link is not a valid address'); }
    if (u.host.toLowerCase() !== 'totp') throw new Error(`Only time-based codes (otpauth://totp/) are supported, not ${u.host}`);
    const key = u.searchParams.get('secret');
    if (!key) throw new Error('The otpauth:// link has no secret');
    const label = decodeURIComponent(u.pathname.replace(/^\//, ''));
    return {
      key: base32Decode(key),
      digits: Number(u.searchParams.get('digits')) || 6,
      period: Number(u.searchParams.get('period')) || 30,
      algorithm: (u.searchParams.get('algorithm') || 'SHA1').toUpperCase(),
      issuer: u.searchParams.get('issuer') || label.split(':')[0] || undefined,
      account: label.includes(':') ? label.split(':').slice(1).join(':') : label || undefined,
    };
  }
  return { key: base32Decode(s), digits: 6, period: 30, algorithm: 'SHA1' };
}

/** HOTP (RFC 4226): the code for one counter value. */
export function hotp(key, counter, { digits = 6, algorithm = 'SHA1' } = {}) {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const alg = { SHA1: 'sha1', SHA256: 'sha256', SHA512: 'sha512' }[String(algorithm).toUpperCase()];
  if (!alg) throw new Error(`Unknown authenticator algorithm ${algorithm} (SHA1, SHA256 or SHA512)`);
  const h = crypto.createHmac(alg, key).update(buf).digest();
  const off = h[h.length - 1] & 0x0f;
  const bin = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  return String(bin % 10 ** digits).padStart(digits, '0');
}

/** The code of a secret now (or at `time`, ms), and how many seconds it stays valid. */
export function totpCode(secret, { time = Date.now() } = {}) {
  const p = typeof secret === 'object' && secret?.key ? secret : parseTotpSecret(secret);
  const t = Math.floor(time / 1000);
  const code = hotp(p.key, Math.floor(t / p.period), p);
  return { code, secondsLeft: p.period - (t % p.period), period: p.period, digits: p.digits, issuer: p.issuer, account: p.account };
}

/** Names of the {{totp:x}} placeholders in a value. */
export function totpNames(value) {
  return typeof value === 'string' ? [...value.matchAll(/\{\{totp:([^}]+)\}\}/g)].map((m) => m[1].trim()) : [];
}

/**
 * Replace {{totp:name}} with the current code. A code about to run out (under minLeft seconds) is
 * not used: this waits for the next one, so the site does not get a code that just expired.
 */
export async function fillTotp(value, secrets, { minLeft = 4, now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const names = totpNames(value);
  if (!names.length) return value;
  let out = value;
  for (const name of names) {
    const secret = secrets?.[name];
    if (secret == null || secret === '') throw new Error(`No authenticator key "${name}": add it in Envs & roles (a role's authenticator key) or to automation/.secrets.json as "${name}" (the base32 key or the otpauth:// link of the QR code)`);
    let c = totpCode(secret, { time: now() });
    if (c.secondsLeft < minLeft) {
      await sleep(c.secondsLeft * 1000 + 200);
      c = totpCode(secret, { time: now() });
    }
    out = out.split(`{{totp:${name}}}`).join(c.code);
  }
  return out;
}

/** Secrets that are authenticator keys: names with "totp" in them, or otpauth:// links. */
export function totpSecrets(secrets) {
  return Object.entries(secrets || {}).filter(([k, v]) => typeof v === 'string' && v && (/totp|authenticator|2fa|mfa/i.test(k) || /^otpauth:\/\//i.test(v)));
}

/**
 * A code typed by a person while recording (from their phone) is useless on replay. When a typed
 * number is the code of a saved authenticator key at the time it was typed, the step types
 * {{totp:<key>}} instead (role.x for the key of the user doing the step). Returns how many.
 */
export function recognizeTotp(flow, secrets, mainRole) {
  const keys = totpSecrets(secrets);
  if (!keys.length) return 0;
  let n = 0;
  for (const s of flow.steps || []) {
    if (s.action !== 'fill' || !/^\d{6,8}$/.test(String(s.value ?? '').trim())) continue;
    const typed = String(s.value).trim();
    const at = Number(s.timestamp) || Date.now();
    const hit = keys.find(([, v]) => {
      try {
        const p = parseTotpSecret(v);
        // typed up to 90 s after the code showed (and a little clock difference)
        for (let dt = -90; dt <= 30; dt += p.period) if (totpCode(p, { time: at + dt * 1000 }).code === typed) return true;
      } catch {}
      return false;
    });
    if (!hit) continue;
    const who = s.actor && s.actor !== 'main' ? s.actor : mainRole;
    const name = who && hit[0].startsWith(`${who}.`) ? `role.${hit[0].slice(who.length + 1)}` : hit[0];
    s.value = `{{totp:${name}}}`;
    delete s.sensitive;
    if (s.data?.mode && s.data.source === 'auto') delete s.data;
    n++;
  }
  return n;
}

/** A TypeScript function for exported Playwright specs (no packages; the spec imports createHmac from node:crypto). */
export const TOTP_TS = `function totp(secret: string): string {
  let key = secret.trim(); let digits = 6; let period = 30; let alg = 'sha1';
  if (/^otpauth:/i.test(key)) { const u = new URL(key); key = u.searchParams.get('secret') || ''; digits = Number(u.searchParams.get('digits')) || 6; period = Number(u.searchParams.get('period')) || 30; alg = (u.searchParams.get('algorithm') || 'SHA1').toLowerCase(); }
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = 0; let v = 0; const bytes: number[] = [];
  for (const ch of key.toUpperCase().replace(/[\\s=-]/g, '')) { v = (v << 5) | A.indexOf(ch); bits += 5; if (bits >= 8) { bytes.push((v >>> (bits - 8)) & 255); bits -= 8; } }
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 1000 / period)));
  const h = createHmac(alg, Buffer.from(bytes)).update(msg).digest(); const o = h[h.length - 1] & 15;
  return String((((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 10 ** digits).padStart(digits, '0');
}`;
