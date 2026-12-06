// Coverage map (0.9.0): every page and API call of the app, and which ones the flows test.
// The app's pages and calls come from its code (routes of React Router, Vue, Angular, Next.js,
// Express/Koa/Fastify, Flask/FastAPI, Django, Spring, Rails), from exploring it
// (automation/explore.json), from the flows, from what runs saw, and from API test suites.
// A page is "checked" when a flow checks something on it, "visited" when a flow only goes there;
// a call is "checked" when a replay verifies it (a saved server check or an API test), "called"
// when it only happens in runs.
import fs from 'node:fs';
import path from 'node:path';
import { ensureFlowGraph } from '../flow/graph.mjs';
import { loadProject } from '../graph/project.mjs';
import { routeOf } from '../impact/affected.mjs';

const readJson = (p, d = null) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return d; } };
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', 'coverage', 'automation', 'vendor', '.next', '.nuxt', '.svelte-kit', 'target', '__pycache__', '.venv', 'venv', 'env', '.idea', '.vscode', 'public', 'static', 'assets', 'test', 'tests', '__tests__', 'e2e', 'cypress', 'playwright', 'storybook-static']);
const CODE_EXT = /\.(m?[jt]sx?|vue|svelte|py|rb|go|java|kt|php)$/i;

/** A route with its dynamic parts as ":param": /orders/[id] → /orders/:param. */
export function normalizeRoute(r) {
  let s = String(r || '').trim();
  if (!s) return null;
  s = s.replace(/^\^|\$$/g, '').replace(/\?.*$/, '').replace(/#.*$/, '');
  if (!s.startsWith('/')) s = `/${s}`;
  const segs = s.split('/').filter(Boolean).map((seg) => {
    if (/^\[\.\.\..+\]$|^\*\*?$|^\(\.\*\)$/.test(seg)) return '**';
    if (/^:|^\[.+\]$|^\{.+\}$|^<.+>$|^\(\?P<.+>.*\)$|^\d+$|^[0-9a-f-]{16,}$/i.test(seg)) return ':param';
    return seg.toLowerCase();
  });
  return `/${segs.join('/')}`.replace(/\/$/, '') || '/';
}

/** Does a route (with :param / **) match another? */
export function routeMatches(a, b) {
  const x = a.split('/').filter(Boolean);
  const y = b.split('/').filter(Boolean);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if (x[i] === '**' || y[i] === '**') return true;
    if (x[i] === undefined || y[i] === undefined) return false;
    if (x[i] !== y[i] && x[i] !== ':param' && y[i] !== ':param') return false;
  }
  return true;
}

/** Routes in one source file: [{ kind: 'page' | 'api', method, route, file, line }]. */
export function routesInFile(rel, text) {
  const out = [];
  const add = (kind, method, route, idx) => {
    const r = normalizeRoute(route);
    if (!r || r.length > 200 || /\s/.test(route)) return;
    const line = text.slice(0, idx).split('\n').length;
    out.push({ kind, method: method ? String(method).toUpperCase() : null, route: r, file: rel, line });
  };
  const unix = rel.split(path.sep).join('/');
  // Next.js: pages/ and app/ folders
  let m = /(?:^|\/)pages\/(.+)\.(?:[jt]sx?|mdx)$/.exec(unix);
  if (m && !/(^|\/)_(app|document|error)$/.test(m[1])) {
    const r = `/${m[1].replace(/(^|\/)index$/, '')}`;
    if (r.startsWith('/api/') || r === '/api') add('api', null, r, 0); else add('page', null, r, 0);
  }
  m = /(?:^|\/)app\/(.*?)\/?(page|route)\.(?:[jt]sx?)$/.exec(unix);
  if (m) {
    const r = `/${m[1].split('/').filter((s) => !/^\(.*\)$/.test(s) && !s.startsWith('@')).join('/')}`;
    if (m[2] === 'route') for (const mm of text.matchAll(/export\s+(?:async\s+)?function\s+(GET|POST|PUT|PATCH|DELETE)\b/g)) add('api', mm[1], r, mm.index);
    else add('page', null, r, 0);
  }
  // client routers: <Route path="/x">, { path: '/x' } (React Router, Vue Router, Angular: no leading slash in routing files)
  for (const mm of text.matchAll(/<Route\b[^>]*?\bpath=\{?\s*["'`]([^"'`]+)["'`]/g)) add('page', null, mm[1], mm.index);
  const routingFile = /rout(e|er|es|ing)/i.test(unix);
  for (const mm of text.matchAll(/\bpath\s*:\s*["'`]([^"'`]*)["'`]/g)) {
    if (mm[1].startsWith('/') || (routingFile && mm[1] && !mm[1].includes('.'))) add('page', null, mm[1], mm.index);
  }
  // Express / Koa / Fastify / Hono / NestJS-like: app.get('/x'), router.post("/x")
  for (const mm of text.matchAll(/\b(?:app|router|server|api|routes?|fastify|hono|r)\.(get|post|put|patch|delete|all)\(\s*["'`](\/[^"'`]*)["'`]/gi)) {
    const kind = /^(get|all)$/i.test(mm[1]) && !/\/api(\/|$)|\/v\d+\//.test(mm[2]) ? 'page' : 'api';
    add(kind, /all/i.test(mm[1]) ? null : mm[1], mm[2], mm.index);
  }
  // NestJS controllers: @Get('x') with @Controller('orders')
  const ctrl = /@Controller\(\s*["'`]([^"'`]*)["'`]/.exec(text)?.[1];
  if (ctrl !== undefined) for (const mm of text.matchAll(/@(Get|Post|Put|Patch|Delete)\(\s*(?:["'`]([^"'`]*)["'`])?\s*\)/g)) add('api', mm[1], `/${ctrl}/${mm[2] || ''}`, mm.index);
  // Flask / FastAPI
  for (const mm of text.matchAll(/@\w+\.route\(\s*["'](\/[^"']*)["'](?:[^)]*methods\s*=\s*\[([^\]]*)\])?/g)) {
    const methods = mm[2] ? mm[2].match(/[A-Za-z]+/g) : ['GET'];
    for (const me of methods) add(/^get$/i.test(me) && !/\/api(\/|$)/.test(mm[1]) ? 'page' : 'api', me, mm[1], mm.index);
  }
  for (const mm of text.matchAll(/@\w+\.(get|post|put|patch|delete)\(\s*["'](\/[^"']*)["']/g)) add('api', mm[1], mm[2], mm.index);
  // Django urls.py
  if (/urls\.py$/.test(unix)) for (const mm of text.matchAll(/\b(?:re_)?path\(\s*r?["']([^"']*)["']/g)) add(/^\^?api\//.test(mm[1]) ? 'api' : 'page', null, mm[1].replace(/<(?:\w+:)?(\w+)>/g, ':$1'), mm.index);
  // Spring
  for (const mm of text.matchAll(/@(Get|Post|Put|Patch|Delete|Request)Mapping\(\s*(?:value\s*=\s*|path\s*=\s*)?["'](\/[^"']*)["']/g)) add('api', mm[1] === 'Request' ? null : mm[1], mm[2], mm.index);
  // Rails routes.rb
  if (/routes\.rb$/.test(unix)) for (const mm of text.matchAll(/^\s*(get|post|put|patch|delete)\s+["'](\/?[^"']+)["']/gm)) add(/^get$/i.test(mm[1]) && !/^\/?api\//.test(mm[2]) ? 'page' : 'api', mm[1], mm[2], mm.index);
  // one route once (two patterns can see the same line), in the order of the file
  const seen = new Set();
  return out
    .map((r, i) => ({ r, i }))
    .sort((a, b) => a.r.line - b.r.line || a.i - b.i)
    .map((x) => x.r)
    .filter((r) => { const k = `${r.method || ''} ${r.route} ${r.line}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

/** Every route in the app's code (at most `maxFiles` files). */
export function scanCodeRoutes(repo, { maxFiles = 6000 } = {}) {
  const found = [];
  let files = 0;
  const walk = (dir) => {
    if (files >= maxFiles) return;
    let names = [];
    try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const d of names) {
      if (files >= maxFiles) return;
      const p = path.join(dir, d.name);
      if (d.isDirectory()) { if (!SKIP_DIRS.has(d.name) && !d.name.startsWith('.')) walk(p); continue; }
      if (!CODE_EXT.test(d.name) || /\.(test|spec|d)\.[jt]sx?$/.test(d.name)) continue;
      let text;
      try { if (fs.statSync(p).size > 600000) continue; text = fs.readFileSync(p, 'utf8'); } catch { continue; }
      files++;
      found.push(...routesInFile(path.relative(repo, p), text));
    }
  };
  walk(repo);
  return { routes: found, files };
}

const ASSERT = /^assert/;

/** What the flows, runs, explore results and API suites say about pages and calls. */
export function observedSurface(cwd, { resolveFlowPath } = {}) {
  let project = { features: [] };
  try { project = loadProject(cwd); } catch {}
  const flows = project.features.flatMap((f) => (f.flows || []).map((fl) => ({ ...fl, feature: f.name })));
  const origins = new Set();
  const pages = [];
  const apis = [];
  const originOf = (u) => { try { return new URL(u).origin; } catch { return null; } };
  for (const fl of flows) {
    const fp = resolveFlowPath ? resolveFlowPath(cwd, fl.id) : path.resolve(cwd, fl.flowPath || '');
    const flow = fp ? readJson(fp) : null;
    if (!flow) continue;
    const g = ensureFlowGraph(flow);
    if (g.startUrl && originOf(g.startUrl)) origins.add(originOf(g.startUrl));
    for (const n of g.steps || []) {
      // an assert step checks the page it is on; a page an action led to is visited
      const isAssert = ASSERT.test(String(n.action || ''));
      for (const [u, on] of [[n.url, true], [n.page?.url, true], [n.result?.url, false]]) {
        if (!u) continue;
        if (originOf(u)) origins.add(originOf(u));
        const r = routeOf(u);
        if (r) pages.push({ route: normalizeRoute(r), flow: fl.name, checked: isAssert && on, source: 'flow' });
      }
      for (const r of n.requests || []) apis.push({ method: String(r.method || 'GET').toUpperCase(), route: normalizeRoute(r.pattern), flow: fl.name, checked: true, source: 'flow' });
      for (const r of n.apiCalls || []) apis.push({ method: String(r.method || 'GET').toUpperCase(), route: normalizeRoute(r.pattern), flow: fl.name, checked: false, source: 'flow' });
    }
  }
  // environments are the same app
  const envs = readJson(path.join(cwd, 'automation', 'environments.json'), {}) || {};
  for (const e of Object.values(envs.environments || {})) if (e?.baseUrl && originOf(e.baseUrl)) origins.add(originOf(e.baseUrl));
  // what runs saw (fetch / xhr to the app)
  const runsDir = path.join(cwd, 'automation', 'runs');
  let names = [];
  try { names = fs.readdirSync(runsDir).filter((n) => n.startsWith('run-')).sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1])).slice(0, 300); } catch {}
  for (const n of names) {
    const s = readJson(path.join(runsDir, n, 'run-summary.json'));
    for (const r of s?.results || []) {
      for (const c of r.networkCalls || []) {
        if (!['fetch', 'xhr'].includes(c.resourceType) || !origins.has(originOf(c.url))) continue;
        try { apis.push({ method: String(c.method || 'GET').toUpperCase(), route: normalizeRoute(new URL(c.url).pathname), flow: s.flowName, checked: false, source: 'run' }); } catch {}
      }
    }
  }
  // API test suites check their calls
  const apiDir = path.join(cwd, 'automation', 'api');
  let suites = [];
  try { suites = fs.readdirSync(apiDir).filter((n) => n.endsWith('.api.json')); } catch {}
  for (const f of suites) {
    const suite = readJson(path.join(apiDir, f), {});
    for (const r of suite?.requests || []) {
      const p = r.pattern || (() => { try { return new URL(String(r.url).replace(/\{\{[^}]+\}\}/g, 'x'), 'http://x').pathname; } catch { return null; } })();
      if (p) apis.push({ method: String(r.method || 'GET').toUpperCase(), route: normalizeRoute(p), flow: suite.flowName || f, checked: true, source: 'api-test' });
    }
  }
  // explored pages
  const ex = readJson(path.join(cwd, 'automation', 'explore.json'));
  const explored = (ex?.pages || []).filter((p) => p.path && !p.error).map((p) => ({ route: normalizeRoute(p.path), title: p.title || p.heading || '', forms: p.forms || 0 }));
  return { flows: flows.length, origins: [...origins], pages, apis, explored };
}

/**
 * The coverage map: { pages: [{ route, level, flows, sources, title, file }], apis: [{ method, route, level, flows, sources, file }],
 * summary, areas }. repo: the app's code folder (scanned for routes).
 */
export function buildCoverage(cwd, { repo = null, resolveFlowPath } = {}) {
  const seen = observedSurface(cwd, { resolveFlowPath });
  const code = repo ? scanCodeRoutes(repo) : { routes: [], files: 0 };
  const pages = [];
  const apis = [];
  const pageFor = (route) => {
    let p = pages.find((x) => routeMatches(x.route, route));
    if (!p) { p = { route, level: 'none', flows: [], sources: [], title: '', file: null }; pages.push(p); }
    return p;
  };
  const apiFor = (method, route) => {
    let a = apis.find((x) => (!x.method || !method || x.method === method) && routeMatches(x.route, route));
    if (!a) { a = { method, route, level: 'none', flows: [], sources: [], file: null }; apis.push(a); }
    if (!a.method && method) a.method = method;
    return a;
  };
  const src = (x, s) => { if (!x.sources.includes(s)) x.sources.push(s); };
  // the inventory first: code, then explored pages (their routes name pages best)
  for (const r of code.routes) {
    if (r.kind === 'page') { const p = pageFor(r.route); src(p, 'code'); p.file = p.file || `${r.file}:${r.line}`; }
    else { const a = apiFor(r.method, r.route); src(a, 'code'); a.file = a.file || `${r.file}:${r.line}`; }
  }
  for (const e of seen.explored) { const p = pageFor(e.route); src(p, 'explore'); p.title = p.title || e.title; }
  const rank = { none: 0, called: 1, visited: 1, checked: 2 };
  for (const v of seen.pages) {
    const p = pageFor(v.route);
    src(p, v.source);
    if (!p.flows.includes(v.flow)) p.flows.push(v.flow);
    const lvl = v.checked ? 'checked' : 'visited';
    if (rank[lvl] > rank[p.level]) p.level = lvl;
  }
  for (const v of seen.apis) {
    const a = apiFor(v.method, v.route);
    src(a, v.source);
    if (v.flow && !a.flows.includes(v.flow)) a.flows.push(v.flow);
    const lvl = v.checked ? 'checked' : 'called';
    if (rank[lvl] > rank[a.level]) a.level = lvl;
  }
  const count = (list, ...levels) => list.filter((x) => levels.includes(x.level)).length;
  const pct = (n, d) => (d ? Math.round((n / d) * 100) : 0);
  const summary = {
    pages: { total: pages.length, checked: count(pages, 'checked'), visited: count(pages, 'visited'), none: count(pages, 'none'), percent: pct(count(pages, 'checked', 'visited'), pages.length) },
    apis: { total: apis.length, checked: count(apis, 'checked'), called: count(apis, 'called'), none: count(apis, 'none'), percent: pct(count(apis, 'checked', 'called'), apis.length) },
  };
  // areas: the first part of the route (/orders/..., /api/orders/... → orders)
  const areaOf = (r) => r.split('/').filter((s) => s && s !== 'api' && !/^v\d+$/.test(s) && s !== ':param')[0] || '(home)';
  const areas = new Map();
  for (const [list, k] of [[pages, 'pages'], [apis, 'apis']]) {
    for (const x of list) {
      const a = areas.get(areaOf(x.route)) || { area: areaOf(x.route), pages: { total: 0, covered: 0 }, apis: { total: 0, covered: 0 } };
      a[k].total++;
      if (x.level !== 'none') a[k].covered++;
      areas.set(a.area, a);
    }
  }
  const order = (a, b) => rank[a.level] - rank[b.level] || a.route.localeCompare(b.route);
  pages.sort(order);
  apis.sort(order);
  return {
    at: new Date().toISOString(),
    repo: repo || null,
    codeFiles: code.files,
    origins: seen.origins,
    flows: seen.flows,
    sources: { code: code.routes.length, explored: seen.explored.length },
    summary,
    areas: [...areas.values()].sort((a, b) => (a.pages.covered + a.apis.covered) / Math.max(1, a.pages.total + a.apis.total) - (b.pages.covered + b.apis.covered) / Math.max(1, b.pages.total + b.apis.total)),
    pages,
    apis,
  };
}

export function coverageFile(cwd) {
  return path.join(cwd, 'automation', 'coverage.json');
}
