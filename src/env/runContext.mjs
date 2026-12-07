// What every replay tool needs to run on an environment, as a role, with a healing mode.
import { readEnvConfig, resolveEnv, rebaseUrl, flowOrigin, normalizeBaseUrl } from './environments.mjs';
import { prepareRole } from './roles.mjs';
import { deviceSpec, openRunSession } from './devices.mjs';

/**
 * params: { env, role, healing, freshSignIn }. flow: the flow to run (for its recorded site and
 * default role). Returns { env, role, runOpts, startUrl(flow), prepare(session) }.
 */
export function runContext(cwd, params = {}, flow = null, { resolveFlowPath } = {}) {
  const cfg = readEnvConfig(cwd);
  // baseUrl: a one-off environment (CI: the app started in the job, a preview deployment)
  const env = params.baseUrl ? { name: params.env || 'ci', baseUrl: normalizeBaseUrl(params.baseUrl), vars: {} } : resolveEnv(cwd, params.env || null);
  if (env) env.varsEnv = env.name !== cfg.default ? env.name : null;
  const role = params.role || flow?.role || null;
  const device = deviceSpec(params.device || null)?.name || null;
  const browser = params.browser && params.browser !== 'chromium' ? String(params.browser).toLowerCase() : null;
  const runOpts = {
    baseUrl: env?.baseUrl || undefined,
    envName: env?.name,
    varsEnv: env?.varsEnv || undefined,
    role: role || undefined,
    vars: env?.vars && Object.keys(env.vars).length ? { ...env.vars } : undefined,
    healing: params.healing || undefined,
    visual: params.visual || undefined,
    a11y: params.a11y === undefined ? undefined : params.a11y,
    security: params.security === undefined ? undefined : params.security,
    record: params.record || undefined,
    trace: params.trace || undefined,
    device: device || undefined,
    browser: browser || undefined,
    // the flow's other users (0.11.0) sign in with these
    freshSignIn: params.freshSignIn ? true : undefined,
    resolveFlowPath: resolveFlowPath || undefined,
  };
  const startUrl = (f) => {
    const u = f?.startUrl || f?.steps?.find((s) => s.url)?.url;
    if (!u || !/^https?:/i.test(u)) return undefined;
    return env?.baseUrl ? rebaseUrl(u, flowOrigin(f), env.baseUrl) : u;
  };
  let preparedRole = null;
  const prepare = async (session, forRole = role, { fresh = !!params.freshSignIn } = {}) => {
    if (!forRole) return { ok: true };
    if (preparedRole === forRole && !fresh) return { ok: true, how: 'kept' };
    const origin = env?.baseUrl ? normalizeBaseUrl(env.baseUrl) : flow ? flowOrigin(flow) : null;
    const r = await prepareRole(session, cwd, { role: forRole, env, origin, fresh, resolveFlowPath });
    if (r.ok) preparedRole = forRole;
    return r;
  };
  /** The browser for the run (device emulated, or another engine). close() when done. */
  const open = (url, { headless = !!params.headless } = {}) => openRunSession({ url, headless, device, browser });
  return { env, role, device, browser, runOpts, startUrl, prepare, open, label: [env ? `on ${env.name}` : '', role ? `as ${role}` : '', device ? `on ${device}` : '', browser ? `in ${browser}` : ''].filter(Boolean).join(' ') };
}

/** runFlow options without the undefined ones (so they do not replace a caller's own). */
export function cleanOpts(o) {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
}
