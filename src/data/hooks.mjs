// Test data setup and reset (0.10.0): put the app in a known state before runs and clean up after,
// with a command (a seed or reset script of the project: "npm run db:reset", "psql -f seed.sql") or
// an HTTP request (a test-only endpoint: POST /test/reset). automation/hooks.json:
//   { "beforeAll": [hook], "beforeEach": [...], "afterEach": [...], "afterAll": [...],
//     "flows": { "<flow id or name>": { "beforeEach": [...], "afterEach": [...] } } }
// hook: { "name", "command", "timeoutMs" } or { "name", "request": { "method", "url", "headers", "body" }, "expectStatus" }
// beforeAll / afterAll run once around a batch (or a flow run), beforeEach / afterEach around every
// flow run. A failed before hook stops the run: the app is not in the state the flow needs.
import fs from 'node:fs';
import path from 'node:path';
import { exec } from 'node:child_process';
import { readSecrets } from '../flow/secrets.mjs';
import { readVars } from './vars.mjs';

export const STAGES = ['beforeAll', 'beforeEach', 'afterEach', 'afterAll'];
const file = (cwd) => path.join(cwd, 'automation', 'hooks.json');

export function readHooks(cwd) {
  let c = {};
  try { c = JSON.parse(fs.readFileSync(file(cwd), 'utf8')) || {}; } catch {}
  const out = { flows: c.flows && typeof c.flows === 'object' ? c.flows : {} };
  for (const s of STAGES) out[s] = Array.isArray(c[s]) ? c[s] : [];
  return out;
}

export function saveHooks(cwd, cfg) {
  const out = { flows: cfg.flows || {} };
  for (const s of STAGES) if (cfg[s]?.length) out[s] = cfg[s];
  if (!Object.keys(out.flows).length) delete out.flows;
  fs.mkdirSync(path.dirname(file(cwd)), { recursive: true });
  fs.writeFileSync(file(cwd), JSON.stringify(out, null, 2), 'utf8');
  return readHooks(cwd);
}

/** A hook is valid: a command or a request. */
export function checkHook(h) {
  if (!h || typeof h !== 'object') throw new Error('A hook is { name, command } or { name, request: { method, url } }');
  if (!h.command && !h.request) throw new Error(`Hook "${h.name || '?'}" needs "command" or "request"`);
  if (h.command && typeof h.command !== 'string') throw new Error('"command" is a text');
  if (h.request && !h.request.url) throw new Error(`Hook "${h.name || '?'}": the request needs a "url"`);
  return { name: String(h.name || h.command || `${h.request.method || 'POST'} ${h.request.url}`).slice(0, 80), ...h };
}

/** The hooks of a stage for a flow: the project's, then the flow's own (Each stages). */
export function hooksFor(cfg, stage, flow = null) {
  const own = flow ? cfg.flows[flow.id] || cfg.flows[flow.name] || Object.entries(cfg.flows).find(([k]) => k.toLowerCase() === String(flow.name || '').toLowerCase())?.[1] : null;
  return [...(cfg[stage] || []), ...(stage.endsWith('Each') && own?.[stage] ? own[stage] : [])];
}

function fill(v, { secrets, vars, baseUrl }) {
  if (v == null) return v;
  if (typeof v === 'object') return JSON.parse(fill(JSON.stringify(v), { secrets, vars, baseUrl }));
  return String(v)
    .replace(/\{\{secret:([^}]+)\}\}/g, (m, k) => { if (secrets[k] == null) throw new Error(`Missing secret "${k}" (automation/.secrets.json)`); return secrets[k]; })
    .replace(/\{\{var:([^}]+)\}\}/g, (m, k) => (vars[k] != null ? String(vars[k]) : m))
    .replace(/\{\{baseUrl\}\}/g, baseUrl || '');
}

const tail = (s, n = 1500) => { const t = String(s || '').trim(); return t.length > n ? `…${t.slice(-n)}` : t; };

/**
 * Run the hooks of a stage. ctx: { flow, envName, baseUrl, runId }. Returns { ok, results }.
 * Each hook: { name, ok, ms, output?, status?, error? }.
 */
export async function runHooks(cwd, stage, ctx = {}) {
  const cfg = readHooks(cwd);
  const list = hooksFor(cfg, stage, ctx.flow);
  const results = [];
  if (!list.length) return { ok: true, results };
  const secrets = readSecrets(cwd);
  const vars = readVars(cwd, ctx.envName && ctx.envName !== 'default' ? ctx.envName : undefined);
  const origin = (() => { try { return ctx.baseUrl ? new URL(ctx.baseUrl).origin : ctx.flow?.startUrl ? new URL(ctx.flow.startUrl).origin : null; } catch { return null; } })();
  for (const raw of list) {
    const h = checkHook(raw);
    const t0 = Date.now();
    try {
      if (h.command) {
        const out = await new Promise((resolve, reject) => {
          exec(fill(h.command, { secrets, vars, baseUrl: origin }), {
            cwd: h.cwd ? path.resolve(cwd, h.cwd) : cwd,
            timeout: Math.max(1000, Math.min(30 * 60000, Number(h.timeoutMs) || 120000)),
            maxBuffer: 8 << 20,
            env: { ...process.env, AUTOMATION_STAGE: stage, AUTOMATION_FLOW: ctx.flow?.name || '', AUTOMATION_FLOW_ID: ctx.flow?.id || '', AUTOMATION_ENV: ctx.envName || '', AUTOMATION_BASE_URL: origin || '', AUTOMATION_RUN_ID: ctx.runId || '' },
          }, (err, stdout, stderr) => {
            if (err) { err.output = `${stdout || ''}${stderr || ''}`; reject(err); } else resolve(`${stdout || ''}${stderr || ''}`);
          });
        });
        results.push({ name: h.name, ok: true, ms: Date.now() - t0, output: tail(out, 600) });
      } else {
        const r = h.request;
        let url = fill(r.url, { secrets, vars, baseUrl: origin });
        if (!/^https?:/i.test(url)) {
          if (!origin) throw new Error(`"${url}" is relative, and there is no environment or recorded site to put it on`);
          url = new URL(url, origin).href;
        }
        const body = r.body == null ? undefined : typeof r.body === 'string' ? fill(r.body, { secrets, vars, baseUrl: origin }) : JSON.stringify(fill(r.body, { secrets, vars, baseUrl: origin }));
        const headers = { ...(r.body != null && typeof r.body !== 'string' ? { 'content-type': 'application/json' } : {}), ...fill(r.headers || {}, { secrets, vars, baseUrl: origin }) };
        const resp = await fetch(url, { method: String(r.method || 'POST').toUpperCase(), headers, body, signal: AbortSignal.timeout(Math.max(1000, Number(h.timeoutMs) || 60000)) });
        const text = await resp.text().catch(() => '');
        const want = h.expectStatus;
        const good = want ? [].concat(want).map(Number).includes(resp.status) : resp.status < 300;
        if (!good) throw Object.assign(new Error(`${r.method || 'POST'} ${url} answered ${resp.status}${want ? ` (expected ${[].concat(want).join(' or ')})` : ''}`), { output: text });
        results.push({ name: h.name, ok: true, ms: Date.now() - t0, status: resp.status, output: tail(text, 300) });
      }
    } catch (e) {
      results.push({ name: h.name, ok: false, ms: Date.now() - t0, error: String(e.killed ? `timed out after ${Number(h.timeoutMs) || 120000} ms` : e.message).split('\n')[0].slice(0, 300), output: tail(e.output, 600) });
      // a failing before hook stops; after hooks all run (clean up as much as possible)
      if (stage.startsWith('before')) break;
    }
  }
  return { ok: results.every((r) => r.ok), results };
}

export function hooksText(stage, r) {
  if (!r?.results?.length) return '';
  return `${stage}: ${r.results.map((x) => `${x.ok ? '✓' : '✗'} ${x.name}${x.ok ? '' : ` (${x.error})`}`).join('; ')}`;
}
