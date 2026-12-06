// Load tests (0.10.0): many users at once replay a flow's API calls (its API test suite, with new
// test data each time and the role's saved sign-in) for a while, without a browser. Reports
// response times (median, 95th percentile, slowest), errors and requests per second, per call and
// over time; a call that errors or is too slow under load becomes a performance issue.
import fs from 'node:fs';
import path from 'node:path';
import { request as pwRequest } from 'playwright-core';
import { buildSuite, readSuite, runSuite, freshSubs } from '../api/apiTests.mjs';
import { resolveEnv, readEnvSecrets, authStateFile, roleSecrets } from '../env/environments.mjs';
import { readSecrets } from '../flow/secrets.mjs';
import { readVars } from '../data/vars.mjs';
import { recordFinding, closeFixedFinding } from '../issues/tracker.mjs';
import { normalizeBaseUrl } from '../env/environments.mjs';
import { isLocal } from '../security/security.mjs';

const clamp = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d; };

export function percentile(sorted, p) {
  if (!sorted.length) return null;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i];
}

/** Numbers of one call from its samples [{ ms, ok, error }]. */
export function callStats(samples) {
  const ms = samples.filter((s) => s.ms != null).map((s) => s.ms).sort((a, b) => a - b);
  const errors = samples.filter((s) => s.error).length;
  return {
    count: samples.length,
    errors,
    unexpected: samples.filter((s) => !s.error && !s.ok).length,
    errorRate: samples.length ? Math.round((errors / samples.length) * 1000) / 10 : 0,
    p50: percentile(ms, 50),
    p95: percentile(ms, 95),
    p99: percentile(ms, 99),
    max: ms.length ? ms[ms.length - 1] : null,
    avg: ms.length ? Math.round(ms.reduce((a, b) => a + b, 0) / ms.length) : null,
  };
}

/** Problems of a call under load against the limits. */
export function loadProblems(stats, { maxErrorRate = 1, p95Ms = 2000 } = {}) {
  const out = [];
  if (stats.errorRate > maxErrorRate) out.push(`${stats.errorRate}% errors (limit ${maxErrorRate}%)`);
  if (stats.p95 != null && stats.p95 > p95Ms) out.push(`95% answered within ${stats.p95} ms (limit ${p95Ms} ms)`);
  return out;
}

export function loadFile(cwd, flowId) {
  return path.join(cwd, 'automation', 'load', `${String(flowId).replace(/[^a-z0-9_-]+/gi, '-')}.json`);
}

/**
 * Run a load test. opts: { users, durationSec, rampUpSec, thinkMs, readsOnly, env, baseUrl, role,
 * maxErrorRate, p95Ms, confirm }. A target that is not on this computer needs confirm: true.
 */
export async function runLoad(cwd, flow, opts = {}, { onProgress } = {}) {
  const flowId = flow.id || flow.name;
  const users = clamp(opts.users, 1, 200, 10);
  const durationMs = clamp(opts.durationSec, 2, 600, 30) * 1000;
  const rampMs = Math.min(durationMs / 2, clamp(opts.rampUpSec, 0, 300, Math.min(10, durationMs / 3000)) * 1000);
  const thinkMs = clamp(opts.thinkMs, 0, 10000, 300);
  const limits = { maxErrorRate: clamp(opts.maxErrorRate, 0, 100, 1), p95Ms: clamp(opts.p95Ms, 50, 120000, 2000) };
  const suite = JSON.parse(JSON.stringify(readSuite(cwd, flowId) || buildSuite(flow)));
  if (opts.readsOnly) suite.requests = suite.requests.filter((r) => r.read || r.method === 'GET');
  if (!suite.requests.length) throw new Error(`${flow.name} has no recorded API calls to load (record it again with 0.6.0 or later, or it makes no calls)`);
  const env = opts.baseUrl ? { name: opts.env || 'load', baseUrl: normalizeBaseUrl(opts.baseUrl) } : resolveEnv(cwd, opts.env || null);
  const target = env?.baseUrl || suite.origin;
  if (!isLocal(target) && opts.confirm !== true) {
    const e = new Error(`A load test sends ${users} users to ${target} for ${durationMs / 1000} s${suite.requests.some((r) => !r.read && r.method !== 'GET') ? ', and creates data there on every round (readsOnly: true sends only the reads)' : ''}. Only test a server you own and that may take it (not production without its owners' yes). Run again with confirm: true once the user agrees.`);
    e.needsConfirm = true;
    throw e;
  }
  const role = opts.role || flow.role || null;
  let cookies = [];
  if (role && !/^(guest|anonymous|signed-out|none)$/i.test(role)) {
    try { cookies = JSON.parse(fs.readFileSync(authStateFile(cwd, env?.name || 'default', role), 'utf8')).cookies || []; } catch {}
    if (!cookies.length) throw new Error(`No saved sign-in for ${role}${env ? ` on ${env.name}` : ''}: sign in once (automation_roles { action: "signin", role: "${role}" }) and run the load test again.`);
  }
  const secrets = roleSecrets({ ...readSecrets(cwd), ...readEnvSecrets(cwd, env?.name) }, role);
  const vars = readVars(cwd, env?.name && env.name !== 'default' ? env.name : undefined);
  const samples = new Map(suite.requests.map((r) => [r.id, { id: r.id, name: r.name, method: r.method, pattern: r.name.replace(/^[A-Z]+\s+/, ''), fromNode: r.fromNode, list: [] }]));
  const timeline = [];
  const t0 = Date.now();
  const end = t0 + durationMs;
  let rounds = 0;
  let active = 0;
  const bucket = (at) => {
    const s = Math.floor((at - t0) / 1000);
    while (timeline.length <= s) timeline.push({ s: timeline.length, requests: 0, errors: 0, msSum: 0, users: 0 });
    return timeline[s];
  };
  const user = async (n) => {
    await new Promise((r) => setTimeout(r, users > 1 ? (rampMs * n) / (users - 1) : 0));
    if (Date.now() >= end) return;
    const ctx = await pwRequest.newContext({ ignoreHTTPSErrors: true, ...(cookies.length ? { storageState: { cookies, origins: [] } } : {}) });
    active++;
    try {
      while (Date.now() < end) {
        const subs = freshSubs(cwd, flow);
        const res = await runSuite(ctx, suite, { baseUrl: env?.baseUrl, subs, secrets, vars, timeoutMs: 30000 });
        const at = Date.now();
        for (const r of res) {
          if (r.skipped) continue;
          const error = r.status == null || r.status === 0 || r.status >= 500 ? (r.error || `HTTP ${r.status}`) : null;
          samples.get(r.id)?.list.push({ ms: r.ms, ok: r.ok, error, status: r.status });
          const b = bucket(at);
          b.requests++;
          if (error) b.errors++;
          b.msSum += r.ms || 0;
        }
        bucket(at).users = active;
        rounds++;
        onProgress?.({ step: Math.min(100, Math.round(((at - t0) / durationMs) * 100)), total: 100, description: `${active} users, ${rounds} rounds` });
        if (thinkMs) await new Promise((r) => setTimeout(r, thinkMs));
      }
    } finally {
      active--;
      await ctx.dispose().catch(() => {});
    }
  };
  await Promise.all(Array.from({ length: users }, (_, i) => user(i)));
  const seconds = Math.max(1, (Date.now() - t0) / 1000);
  const calls = [...samples.values()].map((s) => {
    const st = callStats(s.list);
    const statuses = {};
    for (const x of s.list) statuses[x.status || 'error'] = (statuses[x.status || 'error'] || 0) + 1;
    const errorsSeen = [...new Set(s.list.filter((x) => x.error).map((x) => x.error))].slice(0, 3);
    return { id: s.id, name: s.name, method: s.method, pattern: s.pattern, fromNode: s.fromNode, ...st, statuses, errorsSeen, problems: loadProblems(st, limits) };
  });
  const all = calls.flatMap((c) => samples.get(c.id).list);
  const total = callStats(all);
  const result = {
    flowId, flowName: flow.name, at: new Date(t0).toISOString(), target, env: env?.name || null, role,
    users, durationMs: Math.round(seconds * 1000), rampMs, thinkMs, rounds, readsOnly: !!opts.readsOnly, limits,
    total: { ...total, rps: Math.round((all.length / seconds) * 10) / 10 },
    calls,
    timeline: timeline.map((b) => ({ s: b.s, requests: b.requests, errors: b.errors, avgMs: b.requests ? Math.round(b.msSum / b.requests) : null, users: b.users })),
  };
  // issues: a call that errors or is slow under load
  const issues = { opened: [], reopened: [], updated: [], closed: [] };
  for (const c of calls) {
    const key = `load:${c.method} ${c.pattern}`;
    if (c.problems.length) {
      const r = recordFinding(cwd, flow, {
        nodeId: c.fromNode || 'load', label: c.name, action: 'load', category: 'performance', key, severity: c.errorRate > 5 ? 'high' : 'medium',
        title: `${c.name} under ${users} users: ${c.problems.join(', ')}`.slice(0, 180),
        hint: c.errors ? 'The server fails when many users call it at once: look at its logs for the errors (timeouts, database connections, locks).' : 'It slows down under load: look for slow database queries, missing indexes or work that could be cached.',
        error: `${c.count} calls, ${c.errors} errors${c.errorsSeen.length ? ` (${c.errorsSeen.join('; ')})` : ''}, median ${c.p50} ms, 95% ${c.p95} ms, slowest ${c.max} ms`,
        runId: `load-${t0}`, reproduce: `automation_load { flow: "${flow.name}", users: ${users}, durationSec: ${durationMs / 1000} }`,
      });
      (r.opened ? issues.opened : r.reopened ? issues.reopened : issues.updated).push(r.id);
      c.issue = r.id;
    } else if (c.count) {
      const id = closeFixedFinding(cwd, flowId, c.fromNode || 'load', 'performance', key, `load-${t0}`);
      if (id) issues.closed.push(id);
    }
  }
  result.issues = issues;
  result.ok = calls.every((c) => !c.problems.length);
  try {
    const f = loadFile(cwd, flowId);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    let hist = [];
    try { hist = JSON.parse(fs.readFileSync(f, 'utf8')).history || []; } catch {}
    hist.push({ at: result.at, users, durationMs: result.durationMs, rps: result.total.rps, p95: result.total.p95, errorRate: result.total.errorRate, ok: result.ok });
    fs.writeFileSync(f, JSON.stringify({ ...result, history: hist.slice(-30) }, null, 2), 'utf8');
  } catch {}
  return result;
}
