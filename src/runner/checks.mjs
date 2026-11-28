// Checks a replay can do besides "did each step work": screenshot comparison, accessibility and
// speed. They run after steps that open a new page and at the end of the run, and what they find
// is tracked as issues (visual-change, accessibility, performance), like failures.
//
// Screenshots: automation/baselines/<flow>/<env>/<device>/<node>.png. The first run saves the
// baseline; later runs compare (parts that change every run are masked: generated test data,
// dates, times, long numbers, and the flow's visualMask selectors). A change is an issue with the
// baseline, the new screenshot and a diff; automation_visual_approve makes the new one the baseline.
//
// Accessibility: axe-core on each page the run reaches (once per page pattern); serious and
// critical problems (or all with a11y: "all") become issues, once per page and rule.
//
// Speed: load times of each page (time to first byte, DOM ready, load, largest paint). Over a
// budget (automation/budgets.json: project default, per flow, per page) or much slower than the
// flow's usual (2x the median of its last passing runs and 1 s more) is an issue.
import fs from 'node:fs';
import path from 'node:path';
import { PNG } from 'pngjs';
import { compareImages } from './visual.mjs';
import { auditPage } from './audit.mjs';
import { pagePattern, samePage } from '../flow/graph.mjs';
import { recordFinding, closeFixedFinding } from '../issues/tracker.mjs';

const safe = (s) => String(s || 'default').replace(/[^a-z0-9_.-]+/gi, '-');

export function baselineFile(cwd, flowId, { env, device } = {}, key) {
  return path.join(cwd, 'automation', 'baselines', safe(flowId), safe(env || 'default'), safe(device || 'desktop'), `${safe(key)}.png`);
}

// ---- Budgets ---------------------------------------------------------------------------------

export function budgetsFile(cwd) {
  return path.join(cwd, 'automation', 'budgets.json');
}

export function readBudgets(cwd) {
  try {
    const b = JSON.parse(fs.readFileSync(budgetsFile(cwd), 'utf8')) || {};
    return { default: b.default || {}, flows: b.flows || {}, pages: b.pages || {} };
  } catch {
    return { default: {}, flows: {}, pages: {} };
  }
}

export function saveBudgets(cwd, b) {
  fs.mkdirSync(path.dirname(budgetsFile(cwd)), { recursive: true });
  fs.writeFileSync(budgetsFile(cwd), JSON.stringify(b, null, 2), 'utf8');
}

/** The limits for a page in a flow: page entry > flow > project default. Keys: loadMs, lcpMs, ttfbMs, stepMs. */
export function budgetFor(b, flowId, url, nodeId) {
  const flow = b.flows[flowId] || {};
  const pat = url ? pagePattern(url).replace(/^[^/]+/, '') : null;
  const page = pat ? Object.entries(b.pages).find(([k]) => pat === k || pat.startsWith(k.endsWith('/') ? k : `${k}/`) || pat === k.replace(/\/$/, ''))?.[1] || {} : {};
  const node = (flow.nodes || {})[nodeId] || {};
  return { ...b.default, ...flow, ...page, ...node, nodes: undefined };
}

const METRICS = [['loadMs', 'page load'], ['lcpMs', 'largest paint'], ['ttfbMs', 'server response'], ['dclMs', 'DOM ready']];

/** Over budget or a slowdown against the usual: [{ metric, value, limit, kind: 'budget'|'regression', usual? }] */
export function judgeSpeed(perf, budget, usual = {}) {
  const out = [];
  for (const [m] of METRICS) {
    const v = perf?.[m];
    if (v == null) continue;
    if (budget[m] != null && v > budget[m]) out.push({ metric: m, value: v, limit: budget[m], kind: 'budget' });
    else if (usual[m] != null && v > usual[m] * 2 && v - usual[m] > 1000) out.push({ metric: m, value: v, limit: Math.round(usual[m] * 2), usual: usual[m], kind: 'regression' });
  }
  return out;
}

/** Median page metrics of the flow's last passing runs, by page pattern. */
export function usualSpeed(cwd, flowId, { limit = 10 } = {}) {
  const dir = path.join(cwd, 'automation', 'runs');
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.startsWith('run-')).sort().reverse(); } catch {}
  const samples = {};
  let used = 0;
  for (const n of names) {
    if (used >= limit) break;
    let s;
    try { s = JSON.parse(fs.readFileSync(path.join(dir, n, 'run-summary.json'), 'utf8')); } catch { continue; }
    if (s.flowId !== flowId || !s.ok) continue;
    used++;
    for (const p of s.pages || []) {
      const k = pagePattern(p.url);
      const e = (samples[k] ||= {});
      for (const [m] of METRICS) if (p[m] != null) (e[m] ||= []).push(p[m]);
    }
  }
  const med = (a) => { const x = [...a].sort((p, q) => p - q); return x[Math.floor(x.length / 2)]; };
  const out = {};
  for (const [k, e] of Object.entries(samples)) {
    out[k] = {};
    for (const [m, a] of Object.entries(e)) if (a.length >= 3) out[k][m] = med(a);
  }
  return out;
}

/** Load times of the current document (null when the page has no navigation entry). */
export async function pageMetrics(page) {
  return page.evaluate(async () => {
    const nav = performance.getEntriesByType('navigation')[0];
    if (!nav) return null;
    let lcp = null;
    try {
      lcp = await new Promise((resolve) => {
        let last = null;
        const po = new PerformanceObserver((list) => { for (const e of list.getEntries()) last = e.startTime; });
        po.observe({ type: 'largest-contentful-paint', buffered: true });
        setTimeout(() => { po.disconnect(); resolve(last); }, 150);
      });
    } catch {}
    const r = (x) => (x > 0 ? Math.round(x) : null);
    return { url: location.href, ttfbMs: r(nav.responseStart), dclMs: r(nav.domContentLoadedEventEnd), loadMs: r(nav.loadEventEnd), lcpMs: r(lcp), at: Math.round(performance.timeOrigin) };
  }).catch(() => null);
}

// ---- Screenshots -------------------------------------------------------------------------------

/** Boxes to blank out before comparing: generated values, dates/times/long numbers, mask selectors. */
async function maskBoxes(page, { values = [], selectors = [] }) {
  return page.evaluate(({ values, selectors }) => {
    const boxes = [];
    const add = (el) => {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth) boxes.push({ x: r.left, y: r.top, w: r.width, h: r.height });
    };
    for (const s of selectors) { try { document.querySelectorAll(s).forEach(add); } catch {} }
    const dyn = /\b\d{1,2}[:/.-]\d{1,2}(?:[:/.-]\d{2,4})?\b|\b\d{5,}\b|\b(?:just now|\d+\s*(?:s|sec|min|mins|minutes?|hours?|days?)\s+ago)\b/i;
    const vals = values.filter((v) => v && String(v).length >= 3).map(String);
    const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const t = n.nodeValue || '';
      if (!t.trim()) continue;
      if (dyn.test(t) || vals.some((v) => t.includes(v))) {
        const range = document.createRange();
        range.selectNodeContents(n);
        for (const r of range.getClientRects()) if (r.width > 0 && r.height > 0) boxes.push({ x: r.left, y: r.top, w: r.width, h: r.height });
      }
    }
    document.querySelectorAll('input, textarea, select').forEach((el) => {
      const v = el.value;
      if (v && (vals.includes(v) || dyn.test(v))) add(el);
    });
    return boxes;
  }, { values, selectors }).catch(() => []);
}

function paintBoxes(buf, boxes, scale = 1) {
  if (!boxes.length) return buf;
  const png = PNG.sync.read(buf);
  for (const b of boxes) {
    const x0 = Math.max(0, Math.floor((b.x - 2) * scale)), y0 = Math.max(0, Math.floor((b.y - 2) * scale));
    const x1 = Math.min(png.width, Math.ceil((b.x + b.w + 2) * scale)), y1 = Math.min(png.height, Math.ceil((b.y + b.h + 2) * scale));
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      const i = (y * png.width + x) * 4;
      png.data[i] = 255; png.data[i + 1] = 0; png.data[i + 2] = 255; png.data[i + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

/** A stable screenshot of the viewport with the dynamic parts painted over. */
export async function stableShot(page, { values, selectors }) {
  await page.waitForLoadState('networkidle', { timeout: 2500 }).catch(() => {});
  await page.evaluate(() => {
    try { document.activeElement && document.activeElement.blur && document.activeElement.blur(); } catch {}
    if (!document.getElementById('__opscode_shot_css')) {
      const st = document.createElement('style');
      st.id = '__opscode_shot_css';
      st.textContent = '*,*::before,*::after{caret-color:transparent!important;animation:none!important;transition:none!important}';
      (document.head || document.documentElement).appendChild(st);
    }
  }).catch(() => {});
  const boxes = await maskBoxes(page, { values, selectors });
  const dpr = await page.evaluate(() => window.devicePixelRatio || 1).catch(() => 1);
  const buf = await page.screenshot({ animations: 'disabled', caret: 'hide', fullPage: false });
  await page.evaluate(() => document.getElementById('__opscode_shot_css')?.remove()).catch(() => {});
  return { buf: paintBoxes(buf, boxes, dpr), masked: boxes.length };
}

// ---- The checker ----------------------------------------------------------------------------------

/**
 * One per run. afterStep() after each passed step, finish() at the end; summary() for the run
 * result. Options: visual ('check' | 'update' | 'off'), a11y (true | 'all' | false), env, device.
 */
export function createChecker({ cwd, flow, flowPath, runId, runDir, options = {}, generatedValues = () => [] }) {
  const flowId = flow.id || flow.name;
  const visualMode = options.visual === 'update' ? 'update' : options.visual === 'check' || options.visual === true || (options.visual == null && flow.visual) ? 'check' : 'off';
  const a11yMode = options.a11y === 'all' ? 'all' : options.a11y === true || options.a11y === 'on' || (options.a11y == null && flow.a11y) ? 'on' : 'off';
  const budgets = readBudgets(cwd);
  const usual = usualSpeed(cwd, flowId);
  const where = { env: options.envName, device: options.device };
  const visual = [];
  const a11y = [];
  const pages = [];
  const speed = [];
  const issues = { opened: [], reopened: [], updated: [], closed: [] };
  const audited = new Set();
  let lastDoc = null;
  const shotsDir = path.join(runDir, 'visual');

  const note = (r) => {
    if (!r) return;
    if (r.opened) issues.opened.push(r.id);
    else if (r.reopened) issues.reopened.push(r.id);
    else issues.updated.push(r.id);
  };

  async function checkpoint(page, key, label) {
    if (visualMode === 'off') return null;
    const selectors = [...(flow.visualMask || []), ...((flow.steps || []).find((s) => s.id === key)?.visualMask || [])];
    let shot;
    try {
      shot = await stableShot(page, { values: generatedValues(), selectors });
    } catch (e) {
      const r = { nodeId: key, status: 'error', error: e.message };
      visual.push(r);
      return r;
    }
    fs.mkdirSync(shotsDir, { recursive: true });
    const current = path.join(shotsDir, `${safe(key)}.png`);
    fs.writeFileSync(current, shot.buf);
    const base = baselineFile(cwd, flowId, where, key);
    if (visualMode === 'update' || !fs.existsSync(base)) {
      fs.mkdirSync(path.dirname(base), { recursive: true });
      fs.copyFileSync(current, base);
      const r = { nodeId: key, label, status: visualMode === 'update' ? 'updated' : 'new', current: path.relative(cwd, current), baseline: path.relative(cwd, base), masked: shot.masked };
      visual.push(r);
      return r;
    }
    const maxDiffPercent = Number(flow.visualThreshold ?? options.visualThreshold ?? 0.5);
    const cmp = await compareImages(base, current, { maxDiffPercent, outDiffPath: path.join(shotsDir, `${safe(key)}-diff.png`) });
    const r = { nodeId: key, label, status: cmp.isMatch ? 'same' : 'changed', diffPercent: cmp.diffPercentage, current: path.relative(cwd, current), baseline: path.relative(cwd, base), diff: cmp.isMatch ? undefined : path.relative(cwd, cmp.diffPath), masked: shot.masked };
    visual.push(r);
    const fkey = `visual:${where.env || 'default'}/${where.device || 'desktop'}`;
    if (!cmp.isMatch) {
      note(recordFinding(cwd, flow, {
        nodeId: key, label: label || key, action: 'screenshot', category: 'visual-change', key: fkey, severity: cmp.diffPercentage > 10 ? 'medium' : 'low',
        title: `${label || key} looks different (${cmp.diffPercentage}% of the screen)`,
        hint: `Compare ${r.baseline} with ${r.current} (diff: ${r.diff}). If the change is intended, approve it: automation_visual_approve { flow: "${flow.name}", nodes: ["${key}"] }.`,
        error: `Screenshot differs from the baseline by ${cmp.diffPercentage}% (limit ${maxDiffPercent}%)`,
        pageUrl: page.url(), runId, runDir, flowPath,
        reproduce: `automation_flow_run { flow: "${flow.name}", visual: "check" }`,
      }));
    } else {
      const c = closeFixedFinding(cwd, flowId, key, 'visual-change', fkey, runId);
      if (c) issues.closed.push(c);
    }
    return r;
  }

  async function audit(page, nodeId) {
    if (a11yMode === 'off') return null;
    const pat = pagePattern(page.url());
    if (audited.has(pat)) return null;
    audited.add(pat);
    let res;
    try {
      res = await auditPage({ page });
    } catch (e) {
      a11y.push({ page: pat, error: e.message });
      return null;
    }
    const keep = res.violations.filter((v) => a11yMode === 'all' || v.impact === 'serious' || v.impact === 'critical');
    a11y.push({ page: pat, url: page.url(), score: res.score, problems: keep.map((v) => ({ rule: v.rule, impact: v.impact, count: v.nodesCount, description: v.description })) });
    const pseudo = { id: 'accessibility', name: 'Accessibility', feature: null };
    for (const v of keep) {
      note(recordFinding(cwd, pseudo, {
        nodeId: pat, label: pat, action: 'audit', category: 'accessibility', key: v.rule,
        severity: v.impact === 'critical' ? 'high' : v.impact === 'serious' ? 'medium' : 'low',
        title: `${pat}: ${v.description}`,
        hint: `${v.nodesCount} element(s): ${v.selectors.join(', ')}. How to fix: ${v.helpUrl}`,
        error: `${v.rule} (${v.impact}) on ${pat}`,
        pageUrl: page.url(), runId, runDir,
        reproduce: `automation_flow_run { flow: "${flow.name}", a11y: true }`,
      }));
    }
    const seen = new Set(keep.map((v) => v.rule));
    // rules fixed on this page: a "fixed" issue is closed
    try {
      const store = JSON.parse(fs.readFileSync(path.join(cwd, 'automation', 'issues', 'issues.json'), 'utf8'));
      for (const i of store.issues || []) {
        if (i.category === 'accessibility' && i.node?.id === pat && !seen.has(i.fingerprint.split('|').pop())) {
          const c = closeFixedFinding(cwd, 'accessibility', pat, 'accessibility', i.fingerprint.split('|').pop(), runId);
          if (c) issues.closed.push(c);
        }
      }
    } catch {}
    return res;
  }

  async function measure(page, nodeId, label) {
    const m = await pageMetrics(page);
    if (!m) return null;
    const doc = `${m.url}@${m.at}`;
    if (doc === lastDoc) return null;
    lastDoc = doc;
    pages.push({ nodeId, ...m });
    const budget = budgetFor(budgets, flowId, m.url, nodeId);
    const over = judgeSpeed(m, budget, usual[pagePattern(m.url)] || {});
    const pat = pagePattern(m.url).replace(/^[^/]+/, '');
    for (const o of over) {
      speed.push({ nodeId, page: pat, ...o });
      const name = METRICS.find(([k]) => k === o.metric)[1];
      note(recordFinding(cwd, flow, {
        nodeId, label: label || nodeId, action: 'speed', category: 'performance', key: `${o.kind}:${o.metric}:${pat}`, severity: o.value > o.limit * 2 ? 'medium' : 'low',
        title: o.kind === 'budget' ? `${pat}: ${name} ${o.value} ms, over the ${o.limit} ms limit` : `${pat}: ${name} ${o.value} ms, usually ${o.usual} ms`,
        hint: o.kind === 'budget' ? 'Make the page faster, or change the limit (automation_budgets).' : 'Slower than its last passing runs: look for a slow query, a big asset or a new blocking request.',
        error: `${name} ${o.value} ms (limit ${o.limit} ms)`,
        pageUrl: m.url, runId, runDir, flowPath,
        reproduce: `automation_flow_run { flow: "${flow.name}" }`,
      }));
    }
    for (const [metric] of METRICS) {
      if (over.some((o) => o.metric === metric) || m[metric] == null) continue;
      for (const kind of ['budget', 'regression']) {
        const c = closeFixedFinding(cwd, flowId, nodeId, 'performance', `${kind}:${metric}:${pat}`, runId);
        if (c) issues.closed.push(c);
      }
    }
    if (budget.stepMs != null) return { budget };
    return null;
  }

  return {
    visualMode,
    a11yMode,
    /** After a passed step. `changedPage`: the step opened another page (or is the flow's goto). */
    async afterStep(page, step, { changedPage, durationMs }) {
      if (!page) return {};
      const out = {};
      try { await measure(page, step.id, step.label); } catch {}
      const budget = budgetFor(budgets, flowId, page.url(), step.id);
      if (budget.stepMs != null && durationMs > budget.stepMs) {
        out.slow = { limit: budget.stepMs, durationMs };
        speed.push({ nodeId: step.id, metric: 'stepMs', value: durationMs, limit: budget.stepMs, kind: 'budget' });
        note(recordFinding(cwd, flow, {
          nodeId: step.id, label: step.label, action: step.action, category: 'performance', key: 'budget:stepMs', severity: 'low',
          title: `${step.id} "${step.label}" took ${durationMs} ms, over the ${budget.stepMs} ms limit`,
          hint: 'The step waits for the page (a slow request after the action?). Make it faster or change the limit (automation_budgets).',
          error: `step ${durationMs} ms (limit ${budget.stepMs} ms)`, pageUrl: page.url(), runId, runDir, flowPath,
        }));
      }
      if (changedPage || step.visual || step.action === 'screenshot') {
        const v = await checkpoint(page, step.id, step.label);
        if (v) out.visual = { status: v.status, diffPercent: v.diffPercent };
      }
      if (changedPage) await audit(page, step.id);
      return out;
    },
    async finish(page, lastNode) {
      if (!page) return;
      try { await measure(page, lastNode?.id || 'end', lastNode?.label); } catch {}
      if (visualMode !== 'off' && !visual.some((v) => v.nodeId === 'end')) await checkpoint(page, 'end', 'End of the flow');
      await audit(page, lastNode?.id || 'end');
    },
    summary() {
      return {
        visual: visual.length ? visual : undefined,
        a11y: a11y.length ? a11y : undefined,
        pages: pages.length ? pages : undefined,
        speed: speed.length ? speed : undefined,
        checkIssues: issues,
      };
    },
  };
}

/** Did this step lead to another page? (for checkpoints) */
export function changedPage(step, act, beforeUrl, afterUrl) {
  if (act === 'goto' || act === 'navigate') return true;
  if (!beforeUrl || !afterUrl) return false;
  return !samePage(beforeUrl, afterUrl);
}

/** Make the screenshots of a run the baselines (all, or some nodes). */
export function approveVisual(cwd, flow, run, { nodes, env, device } = {}) {
  const flowId = flow.id || flow.name;
  const done = [];
  for (const v of run.visual || []) {
    if (nodes?.length && !nodes.includes(v.nodeId)) continue;
    if (!v.current || !fs.existsSync(path.resolve(cwd, v.current))) continue;
    const base = baselineFile(cwd, flowId, { env: env ?? run.env, device: device ?? run.device }, v.nodeId);
    fs.mkdirSync(path.dirname(base), { recursive: true });
    fs.copyFileSync(path.resolve(cwd, v.current), base);
    done.push({ nodeId: v.nodeId, baseline: path.relative(cwd, base), was: v.status });
  }
  return done;
}
