// Two (or more) users in one test (0.11.0). A step with `actor: "<role>"` runs as that role, in a
// browser context of its own (its own cookies and sign-in, signed in with the role's saved sign-in
// or its sign-in flow), while the flow's own user keeps their page. Each user's page stays where
// it was between their steps, so "the buyer sees the approval" works without signing in again.
import { chromium } from 'playwright-core';
import { deviceSpec } from '../env/devices.mjs';
import { findSystemBrowserExecutable } from '../cdp/session.mjs';
import { flowOrigin, normalizeBaseUrl } from '../env/environments.mjs';

/** The other user a step runs as, or null for the flow's own user. */
export function actorOf(step, mainRole) {
  const a = step?.actor ? String(step.actor).trim() : '';
  if (!a || a === 'main' || a === mainRole) return null;
  return a;
}

/** The users of a flow: its own role first, then the others its steps run as. */
export function flowActors(flow) {
  const others = [...new Set((flow?.steps || []).map((s) => s.actor).filter((a) => a && a !== 'main' && a !== flow.role))];
  return { main: flow?.role || null, others };
}

/**
 * Browsers for the other users of one run. get(role) opens a context and signs it in (once);
 * close() closes them. The user's own browser (Opscode's Browser tab) gets no extra windows: the
 * other users run in a headless browser (or in new contexts of the run's own headless browser).
 */
export function createActorPool({ session, cwd, flow, options = {} }) {
  const pool = new Map();
  let helper = null;
  const own = session?.browser && typeof session.browser.newContext === 'function' && ['worker', 'standalone', 'firefox', 'webkit'].includes(session.mode);
  async function browser() {
    if (own) return session.browser;
    if (!helper) {
      const exe = findSystemBrowserExecutable();
      helper = await chromium.launch({ headless: true, ...(exe ? { executablePath: exe } : {}), args: ['--no-sandbox', '--disable-dev-shm-usage'] });
    }
    return helper;
  }
  return {
    async get(role) {
      if (pool.has(role)) return pool.get(role);
      const b = await browser();
      const spec = options.device ? deviceSpec(options.device) : null;
      const { name, defaultBrowserType, ...ctxOpts } = spec || {};
      const context = await b.newContext({ ...(spec ? ctxOpts : { viewport: { width: 1280, height: 800 } }), acceptDownloads: true });
      const page = await context.newPage();
      const s = { role, context, page, browser: b, mode: 'actor', isCdp: false };
      const env = options.envName ? { name: options.envName, baseUrl: options.baseUrl, varsEnv: options.varsEnv } : null;
      const origin = options.baseUrl ? normalizeBaseUrl(options.baseUrl) : flowOrigin(flow);
      const { prepareRole } = await import('../env/roles.mjs');
      const resolveFlowPath = options.resolveFlowPath || (await import('../tools.mjs')).resolveFlowPath;
      const r = await prepareRole(s, cwd, { role, env, origin, fresh: !!options.freshSignIn, resolveFlowPath });
      if (!r.ok) {
        await context.close().catch(() => {});
        throw new Error(`Could not sign in as ${role} (a user of this flow): ${r.error}`);
      }
      s.signIn = r.how;
      pool.set(role, s);
      return s;
    },
    list: () => [...pool.values()],
    async close() {
      for (const s of pool.values()) await s.context.close().catch(() => {});
      pool.clear();
      if (helper) await helper.close().catch(() => {});
      helper = null;
    },
  };
}
