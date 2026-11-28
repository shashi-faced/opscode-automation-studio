// API tests from what the app's pages called while a flow was recorded.
//
// The recorder keeps, on each action's node, the data-changing requests (POST/PUT/PATCH/DELETE)
// with their body and the shape of the JSON answer, and the JSON reads (GET fetch/xhr) in
// `apiCalls`. automation_api_tests turns a flow's calls into a suite
// (automation/api/<flow>.api.json): each request with the expected status and response shape.
// Running it sends the requests with the browser's sign-in (cookies of the run's role), with new
// test data where the flow's fields have data rules, and ids from earlier answers (create, then
// read or delete what was created). A different status or a missing/renamed field is an issue
// (api-contract).
import fs from 'node:fs';
import path from 'node:path';
import { planRunData } from '../data/runData.mjs';
import { readHistory } from '../data/runData.mjs';
import { rebaseUrl, flowOrigin } from '../env/environments.mjs';

// ---- JSON shapes ------------------------------------------------------------------------------

/** The shape of a JSON value: { type, props?, items? } (depth-limited). */
export function inferSchema(v, depth = 0) {
  if (v === null) return { type: 'null' };
  if (Array.isArray(v)) return { type: 'array', items: v.length && depth < 4 ? inferSchema(v[0], depth + 1) : undefined };
  if (typeof v === 'object') {
    if (depth >= 4) return { type: 'object' };
    const props = {};
    for (const [k, x] of Object.entries(v).slice(0, 40)) props[k] = inferSchema(x, depth + 1);
    return { type: 'object', props };
  }
  return { type: typeof v };
}

/** Differences between a value and a recorded shape: ["body.id: missing", "body.total: number → string"]. */
export function checkSchema(v, schema, at = 'body') {
  if (!schema) return [];
  const type = v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;
  if (schema.type !== type) {
    if (schema.type === 'null' || type === 'null') return []; // optional value now (not) set
    return [`${at}: ${schema.type} → ${type}`];
  }
  const out = [];
  if (type === 'object' && schema.props) {
    for (const [k, s] of Object.entries(schema.props)) {
      if (!(k in v)) out.push(`${at}.${k}: missing`);
      else out.push(...checkSchema(v[k], s, `${at}.${k}`));
    }
  }
  if (type === 'array' && schema.items && v.length) out.push(...checkSchema(v[0], schema.items, `${at}[0]`));
  return out;
}

/** Id-like scalar values of an answer ({ id: 42, order: { number: "A-7" } } → { id: 42, "order.number": "A-7" }), to chain requests. */
export function idValues(v, prefix = '', out = {}, depth = 0) {
  if (!v || typeof v !== 'object' || Array.isArray(v) || depth > 2) return out;
  for (const [k, x] of Object.entries(v)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if ((typeof x === 'number' || typeof x === 'string') && /(^|_|\.)(id|uuid|number|code|slug|key|token)$|Id$/i.test(k) && String(x).length <= 64) out[key] = x;
    else if (x && typeof x === 'object' && !Array.isArray(x)) idValues(x, key, out, depth + 1);
  }
  return out;
}

const MAX_BODY = 8000;

/** What the recorder keeps about a request it saw (body, content type, answer shape, ids). */
export async function describeExchange(req, resp) {
  const out = {};
  try {
    const ct = (await req.allHeaders?.())?.['content-type'] || req.headers()['content-type'];
    if (ct) out.contentType = ct;
  } catch {}
  try {
    const body = req.postData();
    if (body) out.body = body.length > MAX_BODY ? body.slice(0, MAX_BODY) : body;
  } catch {}
  if (resp) {
    try {
      const rct = resp.headers()['content-type'] || '';
      if (/json/i.test(rct)) {
        const json = await resp.json();
        out.response = { schema: inferSchema(json), ids: idValues(json) };
      }
    } catch {}
  }
  return out;
}

// ---- Suites --------------------------------------------------------------------------------------

export function suiteFile(cwd, flowId) {
  return path.join(cwd, 'automation', 'api', `${String(flowId).replace(/[^a-z0-9_-]+/gi, '-')}.api.json`);
}

/**
 * A suite from a flow's recorded calls, in the order they happened. Values one answer gave that a
 * later request used (an id in a URL or body) become {{res:<request>.<field>}}.
 */
export function buildSuite(flow) {
  const reqs = [];
  const steps = flow.steps || [];
  for (const s of steps) {
    // in the order the page sent them (a save, then the read of what was saved)
    const own = [...(s.requests || []).map((c) => ({ node: s, call: c, read: false })), ...(s.apiCalls || []).map((c) => ({ node: s, call: c, read: true }))];
    own.sort((a, b) => (a.call.at || 0) - (b.call.at || 0));
    reqs.push(...own);
  }
  const requests = [];
  const known = []; // [{ value, ref }]
  let n = 0;
  for (const { node, call, read } of reqs) {
    if (!call.url) continue;
    const id = `r${++n}`;
    let url = call.url;
    let body = call.body ?? null;
    for (const k of known) {
      const v = String(k.value);
      if (v.length < 1) continue;
      const seg = new RegExp(`(/)${v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=/|$|\\?)`);
      if (seg.test(url)) url = url.replace(seg, `$1{{res:${k.ref}}}`);
      if (typeof body === 'string' && v.length >= 2) body = body.split(`"${v}"`).join(`"{{res:${k.ref}}}"`).split(`:${v},`).join(`:"{{res:${k.ref}}}",`).split(`:${v}}`).join(`:"{{res:${k.ref}}}"}`);
    }
    requests.push({
      id,
      name: `${call.method} ${call.pattern || url}`,
      fromNode: node.id,
      step: node.label,
      method: call.method,
      url,
      contentType: call.contentType || (body ? 'application/json' : undefined),
      body,
      expect: { status: call.status || 200, schema: call.response?.schema },
      read,
    });
    for (const [k, v] of Object.entries(call.response?.ids || {})) known.push({ value: v, ref: `${id}.${k}` });
  }
  return { flow: { id: flow.id, name: flow.name }, origin: flowOrigin(flow), createdAt: new Date().toISOString(), requests };
}

const get = (obj, p) => p.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);

/**
 * Run a suite with an APIRequestContext (the browser's, so its cookies are sent). `subs` replace
 * recorded test values by new ones; `baseUrl` moves the recorded site to an environment.
 */
export async function runSuite(request, suite, { baseUrl, subs = [], secrets = {}, vars = {}, timeoutMs = 15000 } = {}) {
  const answers = {};
  const results = [];
  for (const r of suite.requests) {
    const fill = (s) => {
      if (s == null) return s;
      let out = String(s).replace(/\{\{res:(r\d+)\.([^}]+)\}\}/g, (m, rid, p) => {
        const v = get(answers[rid], p);
        return v === undefined ? m : String(v);
      });
      for (const [from, to] of subs) if (out.includes(from)) out = out.split(from).join(to);
      out = out.replace(/\{\{secret:([^}]+)\}\}/g, (m, n) => (secrets[n] != null ? String(secrets[n]) : m)).replace(/\{\{var:([^}]+)\}\}/g, (m, n) => (vars[n] != null ? String(vars[n]) : m));
      return out;
    };
    let url = fill(r.url);
    if (baseUrl) url = rebaseUrl(url, suite.origin, baseUrl);
    const missing = /\{\{(res|secret|var):[^}]+\}\}/.exec(`${url}${fill(r.body) || ''}`);
    if (missing) { results.push({ id: r.id, name: r.name, ok: false, error: missing[1] === 'res' ? `needs ${missing[0]}: the request it comes from did not answer it` : `missing value ${missing[0]}`, skipped: true }); continue; }
    const t0 = Date.now();
    let resp;
    try {
      resp = await request.fetch(url, { method: r.method, headers: r.contentType ? { 'content-type': r.contentType } : {}, data: r.body != null ? fill(r.body) : undefined, timeout: timeoutMs, failOnStatusCode: false, maxRedirects: 0 });
    } catch (e) {
      results.push({ id: r.id, name: r.name, ok: false, error: e.message.split('\n')[0], ms: Date.now() - t0 });
      continue;
    }
    const status = resp.status();
    let json;
    try { json = /json/i.test(resp.headers()['content-type'] || '') ? await resp.json() : undefined; } catch {}
    if (json !== undefined) answers[r.id] = json;
    const problems = [];
    const want = r.expect?.status || 200;
    const sameClass = Math.floor(status / 100) === Math.floor(want / 100);
    if (status !== want && !(sameClass && want < 300)) problems.push(`status ${status}, expected ${want}`);
    if (r.expect?.schema && status < 400) {
      if (json === undefined) problems.push('the answer is not JSON any more');
      else problems.push(...checkSchema(json, r.expect.schema));
    }
    results.push({ id: r.id, name: r.name, fromNode: r.fromNode, url, status, ms: Date.now() - t0, ok: problems.length === 0, problems });
  }
  return results;
}

/** Recorded test values → new ones for this run (from the flow's data rules). */
export function freshSubs(cwd, flow) {
  const plan = planRunData(flow, { mode: 'fresh', history: readHistory(cwd) });
  const subs = [...plan.subs];
  for (const s of flow.steps || []) {
    const v = plan.values[s.id];
    if (v && s.value != null && String(s.value).length >= 3 && String(s.value) !== String(v.value) && !subs.some(([f]) => f === String(s.value))) subs.push([String(s.value), String(v.value)]);
  }
  subs.sort((a, b) => b[0].length - a[0].length);
  return subs;
}

export function readSuite(cwd, flowId) {
  try { return JSON.parse(fs.readFileSync(suiteFile(cwd, flowId), 'utf8')); } catch { return null; }
}

export function writeSuite(cwd, flowId, suite) {
  const f = suiteFile(cwd, flowId);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(suite, null, 2), 'utf8');
  return f;
}
