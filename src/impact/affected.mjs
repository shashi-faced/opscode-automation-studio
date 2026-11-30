// Run only what a change affects (0.8.0). From a PR or a git diff of the app's code, pick the flows
// that use the changed pages, APIs or elements, plus the flows they need first (dependsOn).
//
// A flow is picked when:
//   - automation/affects.json maps the changed file to it ({ "src/billing/**": ["Checkout", "feature:Billing"] }),
//   - the changed lines name one of its pages or API paths ("/orders/new", "/api/orders"),
//   - the changed lines name one of its elements (label, button text, test id, id, placeholder),
//   - the file's path matches its pages ("src/pages/orders/OrderForm.tsx" ~ /orders/new) (weaker).
// Shared files (package.json, lock files, global styles, the app shell, routes, auth) affect every
// flow. Docs and test files affect none.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ensureFlowGraph } from '../flow/graph.mjs';
import { fingerprintOf } from '../runner/heal.mjs';
import { loadProject } from '../graph/project.mjs';

const readJson = (p, d = null) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return d; } };

const IGNORE = [/\.(md|mdx|txt|rst)$/i, /(^|\/)docs?\//i, /(^|\/)(__tests__|tests?|e2e|cypress|playwright)\//i, /\.(test|spec)\.[cm]?[jt]sx?$/i, /(^|\/)\.github\//, /(^|\/)automation\//, /(^|\/)LICENSE/i, /(^|\/)CHANGELOG/i, /\.(png|jpe?g|gif|svg|ico|webp)$/i];
const SHARED = [
  /(^|\/)package(-lock)?\.json$/, /(^|\/)(yarn\.lock|pnpm-lock\.yaml|bun\.lockb?)$/, /(^|\/)(requirements\.txt|Pipfile(\.lock)?|poetry\.lock|go\.(mod|sum)|Gemfile(\.lock)?|composer\.(json|lock))$/,
  /(^|\/)(vite|webpack|next|nuxt|angular|tsconfig|babel|postcss|tailwind)[.\w-]*\.(js|cjs|mjs|ts|json)$/i,
  /(^|\/)(index|globals?|app|main|styles?)\.(s?css|less)$/i,
  /(^|\/)(App|app|main|index|_app|_document|layout|root)\.(jsx?|tsx?|vue|svelte)$/,
  /(^|\/)(index\.html)$/, /(^|\/)(routes?|router|routing)(\.[\w-]+)?\.(jsx?|tsx?|vue)$/i, /app[.-]routing\.module\.ts$/,
  /(^|\/)(auth|session|middleware|interceptors?)[\w.-]*\.(jsx?|tsx?|py|rb|go|java|php)$/i,
];
const GENERIC = new Set(['src', 'app', 'apps', 'lib', 'libs', 'pages', 'page', 'components', 'component', 'views', 'view', 'routes', 'route', 'containers', 'modules', 'module', 'features', 'feature', 'shared', 'common', 'utils', 'util', 'helpers', 'helper', 'hooks', 'services', 'service', 'store', 'stores', 'api', 'apis', 'controllers', 'controller', 'handlers', 'handler', 'server', 'client', 'web', 'frontend', 'backend', 'public', 'static', 'assets', 'styles', 'style', 'index', 'main', 'types', 'type', 'model', 'models', 'schema', 'schemas', 'tsx', 'jsx', 'ts', 'js', 'vue', 'svelte', 'html', 'css', 'scss', 'py', 'rb', 'go', 'java', 'php', 'new', 'edit', 'list', 'form', 'item', 'detail', 'details', 'view', 'base', 'core', 'v1', 'v2', 'id', 'the', 'and', 'for', 'with', 'www', 'http', 'https', 'com', 'org', 'module', 'spec', 'test', 'dist', 'build']);

/** Meaningful words of a path or route: OrderForm.tsx → order (form is generic). */
export function words(s) {
  return String(s || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 2 && !/^\d+$/.test(w) && !GENERIC.has(w))
    .map((w) => (w.endsWith('ies') ? `${w.slice(0, -3)}y` : w.endsWith('ses') ? w.slice(0, -2) : w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w));
}

/** The route of a URL (a hash route counts): https://a.test/#/auth/login → /auth/login. */
export function routeOf(url) {
  try {
    const u = new URL(url);
    if (u.hash.startsWith('#/')) return u.hash.slice(1).split('?')[0];
    return u.pathname;
  } catch {
    return String(url || '').startsWith('/') ? String(url).split('?')[0] : null;
  }
}

/** Glob to RegExp: ** any folders, * within a folder, ? one character. */
export function globRe(glob) {
  let re = '';
  const g = String(glob).replace(/^\.\//, '');
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*' && g[i + 1] === '*') { re += '.*'; i++; if (g[i + 1] === '/') i++; }
    else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

/** What a flow uses: its routes, API paths and the names of its elements. */
export function flowFacts(flow) {
  const f = ensureFlowGraph(flow);
  const routes = new Set();
  const apis = new Set();
  const texts = new Set();
  // the fixed part of a route or API path: /orders/123/edit → /orders, /api/orders/:id → /api/orders
  const fixedPart = (r) => {
    const segs = [];
    for (const seg of String(r).split('/').slice(1)) {
      if (!seg || seg.startsWith(':') || /^\d+$|^[0-9a-f-]{16,}$/i.test(seg)) break;
      segs.push(seg);
    }
    return segs.length ? `/${segs.join('/')}` : null;
  };
  const addRoute = (u) => { const r = fixedPart(routeOf(u) || ''); if (r) routes.add(r); };
  addRoute(f.startUrl);
  for (const n of f.steps || []) {
    for (const u of [n.url, n.page?.url, n.result?.url]) if (u) addRoute(u);
    for (const r of [...(n.requests || []), ...(n.apiCalls || [])]) { const a = r.pattern && fixedPart(String(r.pattern).replace(/^[A-Z]+\s+/, '')); if (a) apis.add(a); }
    const fp = fingerprintOf(n);
    for (const t of [fp.name, fp.text, fp.label, fp.placeholder, fp.testId, fp.id, fp.nameAttr, n.fieldName]) {
      const s = String(t || '').trim();
      if (s.length >= 4 && s.length <= 60 && !/^mat-|^\d|^:r\d|^ember\d|^[a-f0-9-]{16,}$/i.test(s)) texts.add(s);
    }
  }
  return { routes: [...routes], apis: [...apis], texts: [...texts] };
}

/** Split a unified diff into { file: changed lines text }. */
export function parsePatch(patch) {
  const files = {};
  let cur = null;
  for (const line of String(patch || '').split('\n')) {
    const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (m) { cur = m[2]; files[cur] = files[cur] || ''; continue; }
    const plus = /^\+\+\+ b\/(.+)$/.exec(line);
    if (plus) { cur = plus[1]; files[cur] = files[cur] || ''; continue; }
    if (!cur || line.startsWith('+++') || line.startsWith('---')) continue;
    if ((line[0] === '+' || line[0] === '-') && files[cur].length < 200000) files[cur] += `${line.slice(1)}\n`;
  }
  return files;
}

const sh = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 });

/**
 * The change: { pr, repo } (GitHub CLI), { base, head, repo, working } (git), or { files, diff }.
 * Returns { source, files: { path: changedText } }.
 */
export function readChange(cwd, { pr, repo, base, head, working, files, diff, ghRepo } = {}) {
  if (diff || (Array.isArray(files) && files.length)) {
    const out = diff ? parsePatch(diff) : {};
    for (const f of files || []) if (!(f in out)) out[f] = '';
    return { source: 'given', files: out };
  }
  const dir = repo ? path.resolve(cwd, String(repo).replace(/^~(?=\/|$)/, process.env.HOME || '~')) : cwd;
  if (pr) {
    const args = ['pr', 'diff', String(pr)];
    if (ghRepo) args.push('-R', String(ghRepo));
    let patch;
    try { patch = sh(process.env.OPSCODE_GH || 'gh', args, dir); } catch (e) { throw new Error(`Could not read PR #${pr} with the GitHub CLI (gh): ${String(e.stderr || e.message).split('\n')[0]}. Is gh installed and signed in, and is ${dir} the app's repository?`); }
    return { source: `PR #${pr}`, files: parsePatch(patch) };
  }
  let b = base;
  if (!b) {
    for (const c of ['origin/main', 'origin/master', 'main', 'master']) {
      try { sh('git', ['rev-parse', '--verify', '--quiet', c], dir); b = c; break; } catch {}
    }
  }
  const range = working ? [b || 'HEAD'] : [`${b || 'HEAD~1'}...${head || 'HEAD'}`];
  let patch;
  try { patch = sh('git', ['diff', '--no-color', '--unified=0', ...range], dir); } catch (e) { throw new Error(`git diff failed in ${dir}: ${String(e.stderr || e.message).split('\n')[0]}`); }
  return { source: working ? `uncommitted changes vs ${b || 'HEAD'}` : `${b || 'HEAD~1'}...${head || 'HEAD'}`, files: parsePatch(patch) };
}

const has = (text, needle) => {
  const n = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^A-Za-z0-9_-])${n}([^A-Za-z0-9_-]|$)`, 'm').test(text);
};

/**
 * Which flows a change affects. Returns { flows: [{ flowId, flowName, feature, strength, reasons }],
 * shared: [files that affect everything], unmatched: [files], ignored: [files] }.
 */
export function affectedFlows(cwd, change, { resolveFlowPath, ignoreShared = false } = {}) {
  const project = loadProject(cwd);
  const all = project.features.flatMap((ft) => (ft.flows || []).map((fl) => ({ ...fl, feature: ft.name, featureId: ft.id })));
  const facts = new Map();
  for (const fl of all) {
    const fp = resolveFlowPath ? resolveFlowPath(cwd, fl.id) : path.resolve(cwd, fl.flowPath);
    const flow = fp ? readJson(fp) : null;
    facts.set(fl.id, flow ? flowFacts(flow) : { routes: [], apis: [], texts: [] });
  }
  // a text most flows have (e.g. "Email" on every sign-in) says little
  const textCount = new Map();
  for (const f of facts.values()) for (const t of new Set(f.texts.map((x) => x.toLowerCase()))) textCount.set(t, (textCount.get(t) || 0) + 1);
  const common = (t) => all.length > 2 && (textCount.get(t.toLowerCase()) || 0) > all.length / 2;
  const map = readJson(path.join(cwd, 'automation', 'affects.json'), {}) || {};

  const hits = new Map();
  const hit = (fl, strength, reason) => {
    const h = hits.get(fl.id) || { flowId: fl.id, flowName: fl.name, feature: fl.feature, strength: 'weak', reasons: [] };
    if (strength === 'strong') h.strength = 'strong';
    if (!h.reasons.includes(reason) && h.reasons.length < 6) h.reasons.push(reason);
    hits.set(fl.id, h);
  };
  const shared = [];
  const ignored = [];
  const unmatched = [];
  for (const [file, text] of Object.entries(change.files)) {
    if (IGNORE.some((re) => re.test(file))) { ignored.push(file); continue; }
    let matched = false;
    for (const [glob, targets] of Object.entries(map)) {
      if (!globRe(glob).test(file)) continue;
      for (const t of [].concat(targets)) {
        const want = String(t);
        const flows = want.startsWith('feature:')
          ? all.filter((fl) => fl.feature.toLowerCase() === want.slice(8).toLowerCase() || fl.featureId === want.slice(8))
          : want === '*' ? all : all.filter((fl) => fl.id === want || fl.name.toLowerCase() === want.toLowerCase());
        for (const fl of flows) { hit(fl, 'strong', `${file} is mapped to it (affects.json: ${glob})`); matched = true; }
      }
    }
    if (!ignoreShared && SHARED.some((re) => re.test(file))) { shared.push(file); continue; }
    const fileWords = new Set(words(file));
    for (const fl of all) {
      const f = facts.get(fl.id);
      if (text) {
        const r = [...f.routes, ...f.apis].find((x) => x.length > 2 && has(text, x));
        if (r) { hit(fl, 'strong', `${file} changes ${r}`); matched = true; continue; }
        const t = f.texts.find((x) => !common(x) && (has(text, x) || text.includes(`"${x}"`) || text.includes(`'${x}'`) || text.includes(`>${x}<`)));
        if (t) { hit(fl, 'strong', `${file} changes "${t}" (an element the flow uses)`); matched = true; continue; }
      }
      const routeWords = new Set([...f.routes, ...f.apis].flatMap((r) => words(r)));
      const same = [...fileWords].filter((w) => routeWords.has(w) || words(fl.name).includes(w) || words(fl.feature).includes(w));
      if (same.length) { hit(fl, 'weak', `${file} looks related (${same.slice(0, 3).join(', ')})`); matched = true; }
    }
    if (!matched) unmatched.push(file);
  }
  if (shared.length) for (const fl of all) hit(fl, 'strong', `shared file changed: ${shared.slice(0, 2).join(', ')}${shared.length > 2 ? ` +${shared.length - 2}` : ''}`);

  // the flows they need first (dependsOn): Sign in before Create order
  const edges = (project.canvasLayout?.edges || []).filter((e) => e.type === 'depends-on');
  const queue = [...hits.keys()];
  while (queue.length) {
    const id = queue.shift();
    for (const e of edges) {
      const src = e.source?.replace(/^flow:/, '');
      const tgt = e.target?.replace(/^flow:/, '');
      if (tgt !== id || hits.has(src)) continue;
      const fl = all.find((x) => x.id === src);
      if (!fl) continue;
      hits.set(src, { flowId: fl.id, flowName: fl.name, feature: fl.feature, strength: 'needed', reasons: [`runs first for ${hits.get(id).flowName}`] });
      queue.push(src);
    }
  }
  const rank = { strong: 0, weak: 1, needed: 2 };
  const flows = [...hits.values()].sort((a, b) => rank[a.strength] - rank[b.strength] || a.flowName.localeCompare(b.flowName));
  return { flows, shared, unmatched, ignored, total: all.length, changedFiles: Object.keys(change.files).length };
}
