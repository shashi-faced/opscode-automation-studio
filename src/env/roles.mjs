// Run as a user role: sign in with the role's sign-in flow once, keep the browser's signed-in
// state, and put it back before later runs. Also: check which pages each role can open.
import fs from 'node:fs';
import path from 'node:path';
import { runFlow } from '../runner/executor.mjs';
import { readEnvConfig, authStateFile, flowOrigin, rebaseUrl, expectedAccess, judgeAccess, normalizeBaseUrl } from './environments.mjs';

const GUEST = new Set(['guest', 'anonymous', 'signed-out', 'none']);

function contextOf(page) {
  return typeof page?.context === 'function' ? page.context() : null;
}

/** Sign out: drop cookies, and local/session storage of the site. */
export async function clearSignIn(page, origin) {
  const ctx = contextOf(page);
  if (ctx) await ctx.clearCookies().catch(() => {});
  if (origin) {
    await page.goto(origin, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    await page.evaluate(() => { try { localStorage.clear(); sessionStorage.clear(); } catch {} }).catch(() => {});
  }
}

async function saveState(page, file, origin) {
  const ctx = contextOf(page);
  const cookies = ctx ? await ctx.cookies().catch(() => []) : [];
  let local = [];
  try {
    if (origin && page.url().startsWith(origin)) local = await page.evaluate(() => Object.entries(localStorage));
  } catch {}
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ savedAt: new Date().toISOString(), origin, cookies, localStorage: local }, null, 2), { encoding: 'utf8', mode: 0o600 });
}

async function restoreState(page, state) {
  const ctx = contextOf(page);
  if (ctx && state.cookies?.length) await ctx.addCookies(state.cookies);
  if (state.origin && state.localStorage?.length) {
    await page.goto(state.origin, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    await page.evaluate((entries) => { for (const [k, v] of entries) localStorage.setItem(k, v); }, state.localStorage).catch(() => {});
  }
}

/**
 * Put the browser in the role's signed-in state for `env`. Returns { ok, role, how: 'saved' |
 * 'signed-in' | 'guest', error? }. `origin` is the site the flows run on (env base URL or the
 * recorded site).
 */
export async function prepareRole(session, cwd, { role, env, origin, fresh = false, resolveFlowPath }) {
  const page = session?.page;
  if (!page) return { ok: false, role, error: 'no browser page' };
  const cfg = readEnvConfig(cwd);
  if (GUEST.has(String(role).toLowerCase())) {
    await clearSignIn(page, origin);
    return { ok: true, role, how: 'guest' };
  }
  const rc = cfg.roles[role];
  if (!rc) {
    const known = Object.keys(cfg.roles);
    return { ok: false, role, error: `No role "${role}". ${known.length ? `Known: ${known.join(', ')}, guest.` : 'Add one with automation_roles.'}` };
  }
  const envName = env?.name || 'default';
  const file = authStateFile(cwd, envName, role);
  const maxAgeMs = (Number(rc.maxAgeHours) || 8) * 3600 * 1000;
  if (!fresh) {
    try {
      const st = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Date.now() - Date.parse(st.savedAt) < maxAgeMs) {
        await clearSignIn(page, null);
        await restoreState(page, st);
        return { ok: true, role, how: 'saved', savedAt: st.savedAt };
      }
    } catch {}
  }
  if (!rc.signIn) return { ok: false, role, error: `Role "${role}" has no sign-in flow. Set one: automation_roles { action: "set", role: "${role}", signIn: "<flow name>" }.` };
  const signInPath = resolveFlowPath(cwd, rc.signIn);
  if (!signInPath) return { ok: false, role, error: `Sign-in flow "${rc.signIn}" of role "${role}" not found.` };
  await clearSignIn(page, origin);
  const signFlow = JSON.parse(fs.readFileSync(signInPath, 'utf8'));
  const start = env?.baseUrl ? rebaseUrl(signFlow.startUrl, flowOrigin(signFlow), env.baseUrl) : signFlow.startUrl;
  if (start) await page.goto(start, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
  const res = await runFlow(session, signInPath, {
    cwd,
    dataMode: 'recorded',
    baseUrl: env?.baseUrl || undefined,
    envName: env?.name,
    varsEnv: env?.varsEnv,
    role,
    vars: { 'role.name': role, ...(rc.vars || {}) },
    trackIssues: false,
    healing: 'suggest',
  });
  if (!res.ok) {
    const f = res.results.find((r) => r.status === 'failed') || {};
    return { ok: false, role, error: `Signing in as ${role} failed at ${f.nodeId || '?'} ${f.label || ''}: ${f.error || res.summary}`, runId: res.runId };
  }
  const siteOrigin = (() => { try { return new URL(page.url()).origin; } catch { return origin; } })();
  await saveState(page, file, siteOrigin);
  return { ok: true, role, how: 'signed-in', runId: res.runId };
}

export function forgetRoleState(cwd, envName, role) {
  try { fs.unlinkSync(authStateFile(cwd, envName || 'default', role)); return true; } catch { return false; }
}

/**
 * Open each page as each role and compare with what the role may open (roles' allow/deny lists).
 * Returns { rows: [{ role, path, verdict, why, expected, problem }], problems }.
 */
export async function accessCheck(session, cwd, { roles, pages, env, baseOrigin, resolveFlowPath, fresh = false }) {
  const cfg = readEnvConfig(cwd);
  const page = session.page;
  const base = env?.baseUrl || baseOrigin;
  if (!base) throw new Error('No site to check: give "env" (with a base URL) or record a flow first.');
  const roleList = roles?.length ? roles : [...Object.keys(cfg.roles), 'guest'];
  const paths = [...new Set((pages?.length ? pages : roleList.flatMap((r) => [...(cfg.roles[r]?.allow || []), ...(cfg.roles[r]?.deny || [])])).map((p) => String(p).replace(/\*.*$/, '').trim()).filter(Boolean))];
  if (!paths.length) throw new Error('No pages to check: give "pages" (e.g. ["/admin", "/reports"]) or set allow/deny lists on the roles.');
  const rows = [];
  for (const role of roleList) {
    let prep = await prepareRole(session, cwd, { role, env, origin: normalizeBaseUrl(base), fresh, resolveFlowPath });
    if (!prep.ok) {
      for (const p of paths) rows.push({ role, path: p, verdict: 'error', why: prep.error, expected: null, problem: false });
      continue;
    }
    let roleRows = await openPages(page, cfg, role, paths, base);
    // a saved sign-in the server no longer knows sends every page to sign-in: sign in again once
    if (prep.how === 'saved' && roleRows.some((r) => /^sent to /.test(r.why))) {
      prep = await prepareRole(session, cwd, { role, env, origin: normalizeBaseUrl(base), fresh: true, resolveFlowPath });
      if (prep.ok) roleRows = await openPages(page, cfg, role, paths, base);
    }
    rows.push(...roleRows);
  }
  return { rows, problems: rows.filter((r) => r.problem), roles: roleList, paths };
}

async function openPages(page, cfg, role, paths, base) {
  const rows = [];
  for (const p of paths) {
    const url = `${normalizeBaseUrl(base)}${p.startsWith('/') ? p : `/${p}`}`;
    let status = 0;
    try {
      const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      status = resp ? resp.status() : 0;
    } catch {}
    const text = await page.evaluate(() => (document.body ? document.body.innerText : '')).catch(() => '');
    const j = judgeAccess({ requestedPath: new URL(url).pathname, finalUrl: page.url(), status, text });
    const rc = GUEST.has(role) ? cfg.roles[role] || { deny: Object.values(cfg.roles).flatMap((r) => r.allow || []) } : cfg.roles[role];
    const expected = expectedAccess(rc, new URL(url).pathname);
    const problem = (expected === 'deny' && j.verdict === 'allowed') || (expected === 'allow' && j.verdict !== 'allowed');
    rows.push({ role, path: new URL(url).pathname, verdict: j.verdict, why: j.why, expected, problem, finalUrl: page.url(), status });
  }
  return rows;
}
