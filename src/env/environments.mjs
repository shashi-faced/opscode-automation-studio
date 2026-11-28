// Environments and user roles.
//
// automation/environments.json:
// {
//   "default": "local",
//   "environments": { "local": { "baseUrl": "http://localhost:3000", "vars": {} },
//                     "staging": { "baseUrl": "https://staging.example.com" } },
//   "roles": { "admin": { "signIn": "Sign in", "vars": { "role.email": "admin@acme.io" },
//                         "deny": [], "allow": ["/admin"] },
//              "staff": { "signIn": "Sign in", "vars": { "role.email": "staff@acme.io" }, "deny": ["/admin"] } }
// }
//
// A flow keeps the URLs it was recorded on. Run it on another environment and every URL on the
// recorded site (the flow's start URL origin) is moved to that environment's base URL. Secrets come
// from automation/.secrets.json with automation/.secrets.<env>.json on top; variables saved by runs
// are kept per environment (automation/data/vars.<env>.json).
//
// A role signs in once with its sign-in flow (that flow can use {{var:role.email}} and
// {{secret:role.password}}, read from the role's vars and the "<role>.password" secret), and the
// signed-in browser state (cookies, local storage) is kept in automation/.auth/<env>-<role>.json
// for later runs until it is older than maxAgeHours (default 8).
import fs from 'node:fs';
import path from 'node:path';

export function envFile(cwd) {
  return path.join(cwd, 'automation', 'environments.json');
}

export function readEnvConfig(cwd) {
  try {
    const c = JSON.parse(fs.readFileSync(envFile(cwd), 'utf8')) || {};
    return { default: c.default || null, environments: c.environments || {}, roles: c.roles || {} };
  } catch {
    return { default: null, environments: {}, roles: {} };
  }
}

export function saveEnvConfig(cwd, cfg) {
  fs.mkdirSync(path.dirname(envFile(cwd)), { recursive: true });
  fs.writeFileSync(envFile(cwd), JSON.stringify(cfg, null, 2), 'utf8');
  ensureIgnored(cwd);
}

/** Keep signed-in states and per-environment secrets out of git. */
function ensureIgnored(cwd) {
  const gi = path.join(cwd, 'automation', '.gitignore');
  let text = '';
  try { text = fs.readFileSync(gi, 'utf8'); } catch {}
  const want = ['.auth/', '.secrets.*.json'];
  const missing = want.filter((w) => !text.split('\n').includes(w));
  if (missing.length) fs.writeFileSync(gi, `${text}${text && !text.endsWith('\n') ? '\n' : ''}${missing.join('\n')}\n`, 'utf8');
}

export function normalizeBaseUrl(u) {
  if (!u) return null;
  let s = String(u).trim();
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  const x = new URL(s);
  return `${x.origin}${x.pathname.replace(/\/+$/, '')}`;
}

/** The environment to run on: the named one, else the default one, else none (recorded URLs). */
export function resolveEnv(cwd, name) {
  const cfg = readEnvConfig(cwd);
  const envName = name || cfg.default || null;
  if (!envName) return null;
  const env = cfg.environments[envName];
  if (!env) {
    if (!name) return null;
    const known = Object.keys(cfg.environments);
    throw new Error(`No environment "${envName}". ${known.length ? `Known: ${known.join(', ')}.` : 'Add one with automation_environments.'}`);
  }
  return { name: envName, baseUrl: env.baseUrl ? normalizeBaseUrl(env.baseUrl) : null, vars: env.vars || {} };
}

export function readEnvSecrets(cwd, envName) {
  if (!envName) return {};
  try {
    return JSON.parse(fs.readFileSync(path.join(cwd, 'automation', `.secrets.${envName}.json`), 'utf8')) || {};
  } catch {
    return {};
  }
}

/** The origin a flow was recorded on (its start URL, else its first page). */
export function flowOrigin(flow) {
  const cands = [flow.startUrl, ...(flow.steps || []).map((s) => s.url || s.page?.url)];
  for (const c of cands) {
    try {
      if (c && /^https?:\/\//i.test(c)) return new URL(c).origin;
    } catch {}
  }
  return null;
}

/** Move a URL on `fromOrigin` to `toBase` (keeps path, query and hash). Other URLs stay. */
export function rebaseUrl(url, fromOrigin, toBase) {
  if (!url || !fromOrigin || !toBase || typeof url !== 'string') return url;
  try {
    const u = new URL(url);
    if (u.origin !== fromOrigin) return url;
    const b = new URL(toBase);
    const basePath = b.pathname.replace(/\/+$/, '');
    return `${b.origin}${basePath}${u.pathname}${u.search}${u.hash}`;
  } catch {
    return url;
  }
}

/** A copy of the flow with every recorded-site URL on the environment's base URL. */
export function rebaseFlow(flow, toBase) {
  const from = flowOrigin(flow);
  if (!from || !toBase) return flow;
  const to = normalizeBaseUrl(toBase);
  if (new URL(to).origin === from && new URL(to).pathname.replace(/\/+$/, '') === '') return flow;
  const rb = (u) => rebaseUrl(u, from, to);
  const out = { ...flow, startUrl: rb(flow.startUrl), endUrl: rb(flow.endUrl) };
  out.steps = (flow.steps || []).map((s) => {
    const n = { ...s };
    if (n.url) n.url = rb(n.url);
    if ((n.action === 'goto' || n.action === 'navigate') && typeof n.value === 'string' && /^https?:/i.test(n.value)) n.value = rb(n.value);
    if (n.page?.url) n.page = { ...n.page, url: rb(n.page.url) };
    if (n.result?.url) n.result = { ...n.result, url: rb(n.result.url) };
    if (n.frame?.url) n.frame = { ...n.frame, url: rb(n.frame.url) };
    return n;
  });
  return out;
}

/** Secrets as a role sees them: "<role>.x" is also readable as "role.x". */
export function roleSecrets(secrets, role) {
  if (!role) return secrets;
  const out = { ...secrets };
  for (const [k, v] of Object.entries(secrets)) if (k.startsWith(`${role}.`)) out[`role.${k.slice(role.length + 1)}`] = v;
  return out;
}

export function authStateFile(cwd, envName, role) {
  const safe = (s) => String(s || 'default').replace(/[^a-z0-9_-]+/gi, '-');
  return path.join(cwd, 'automation', '.auth', `${safe(envName)}-${safe(role)}.json`);
}

/** Does a URL path match a role's allow/deny entry ("/admin", "/admin/*", "*\/settings")? */
export function pathMatches(p, pattern) {
  const pat = String(pattern || '').trim();
  if (!pat) return false;
  if (!pat.includes('*')) return p === pat || p.startsWith(pat.endsWith('/') ? pat : `${pat}/`) || p === pat.replace(/\/$/, '');
  const re = new RegExp(`^${pat.split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
  return re.test(p);
}

/** What a role should get on a path: 'allow', 'deny' or null (not said). Deny wins. */
export function expectedAccess(roleCfg, p) {
  if (!roleCfg) return null;
  if ((roleCfg.deny || []).some((d) => pathMatches(p, d))) return 'deny';
  if ((roleCfg.allow || []).some((a) => pathMatches(p, a))) return 'allow';
  return null;
}

const BLOCK_TEXT = /\b(access denied|forbidden|not authori[sz]ed|unauthori[sz]ed|permission denied|don'?t have (the )?permission|you do not have access|sign in to continue|please (log|sign) in)\b/i;
const LOGIN_PATH = /(^|\/)(login|log-in|signin|sign-in|sign_in|auth|sso)(\/|$)/i;

/**
 * Judge whether a page opened for a role: blocked when the response is 401/403, the page sent the
 * user to a sign-in page, or the page says access is denied; otherwise allowed.
 */
export function judgeAccess({ requestedPath, finalUrl, status, text }) {
  let finalPath = requestedPath;
  try { finalPath = new URL(finalUrl).pathname; } catch {}
  if (status === 401 || status === 403) return { verdict: 'blocked', why: `HTTP ${status}` };
  if (finalPath !== requestedPath && LOGIN_PATH.test(finalPath) && !LOGIN_PATH.test(requestedPath)) return { verdict: 'blocked', why: `sent to ${finalPath}` };
  const m = BLOCK_TEXT.exec(String(text || '').slice(0, 4000));
  if (m) return { verdict: 'blocked', why: `page says "${m[0]}"` };
  if (status >= 400) return { verdict: 'error', why: `HTTP ${status}` };
  return { verdict: 'allowed', why: finalPath !== requestedPath ? `opened (ended on ${finalPath})` : 'opened' };
}
