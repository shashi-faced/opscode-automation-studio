// Self-healing steps.
//
// When none of a step's saved selectors finds its element (the page changed: a new id, a renamed
// button, a moved field), the element is looked for again by its fingerprint: what was saved about
// it while recording (role, visible text, label, name, placeholder, type, nearby heading). A clear
// best match is used for this run, and the new target is kept as a suggestion in
// automation/heals/heals.json. Nothing changes in flow.json until the suggestion is accepted
// (automation_heal_apply, or the Graph tab). A rejected suggestion is never used again: the step
// fails instead, because that element is the wrong one.
import fs from 'node:fs';
import path from 'node:path';
import { compileFlowFile } from './compiler.mjs';
import { ensureFlowGraph, getNode } from '../flow/graph.mjs';

/** What a step's element looked like when it was recorded. */
export function fingerprintOf(step) {
  const set = step?.selectorSet || {};
  const ctx = set.domContext || {};
  const t = set.target && typeof set.target === 'object' ? set.target : {};
  const testId = /^\[data-(?:testid|cy|qa)="(.+)"\]$/.exec(set.primarySelector || '')?.[1] || t.testId || null;
  const idFromCss = /^#([A-Za-z][\w-]*)$/.exec(set.cssSelector || '')?.[1] || null;
  const fp = {
    action: String(step?.action || '').toLowerCase(),
    tag: ctx.tag || null,
    inputType: ctx.inputType || null,
    role: set.ariaSelector?.role || ctx.role || t.role || null,
    name: set.ariaSelector?.name || t.name || null,
    text: set.textSelector || t.text || null,
    label: ctx.label || t.label || (step?.action === 'fill' || step?.action === 'select' ? step?.fieldName : null) || null,
    nameAttr: ctx.name || null,
    placeholder: ctx.placeholder || t.placeholder || null,
    id: ctx.id || idFromCss,
    testId,
    heading: ctx.nearbyHeading || null,
  };
  return fp;
}

/** Enough to look for: at least one thing that names the element. */
export function hasFingerprint(fp) {
  return !!(fp && (fp.name || fp.text || fp.label || fp.nameAttr || fp.placeholder || fp.id || fp.testId));
}

/**
 * Runs in the page (or frame): score every candidate element against the fingerprint, mark the best
 * one with data-opscode-heal, and describe it (new selectors). Kept self-contained: it is serialized.
 */
function findInPage({ fp, token, rejected }) {
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9@.]+/g, ' ').trim();
  const sim = (a, b) => {
    a = norm(a); b = norm(b);
    if (!a || !b) return 0;
    if (a === b) return 1;
    const ta = new Set(a.split(' ')), tb = new Set(b.split(' '));
    let inter = 0;
    for (const x of ta) if (tb.has(x)) inter++;
    const j = inter / (ta.size + tb.size - inter);
    if (a.includes(b) || b.includes(a)) return Math.max(0.75, j);
    return j;
  };
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
  };
  const implicitRole = (el) => {
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (tag === 'button' || (tag === 'input' && ['submit', 'button', 'reset', 'image'].includes(type))) return 'button';
    if (tag === 'a' && el.hasAttribute('href')) return 'link';
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'input' && type === 'checkbox') return 'checkbox';
    if (tag === 'input' && type === 'radio') return 'radio';
    if (tag === 'input') return 'textbox';
    return null;
  };
  const labelOf = (el) => {
    const parts = [];
    if (el.labels) for (const l of el.labels) parts.push(l.innerText || l.textContent || '');
    const by = el.getAttribute('aria-labelledby');
    if (by) for (const id of by.split(/\s+/)) { const e = document.getElementById(id); if (e) parts.push(e.textContent || ''); }
    return parts.join(' ').replace(/\s+/g, ' ').trim();
  };
  const headingOf = (el) => {
    let cur = el;
    for (let depth = 0; cur && depth < 8; depth++) {
      let sib = cur.previousElementSibling;
      while (sib) {
        if (/^H[1-4]$/.test(sib.tagName)) return (sib.textContent || '').trim();
        const h = sib.querySelector && sib.querySelector('h1,h2,h3,h4');
        if (h) return (h.textContent || '').trim();
        sib = sib.previousElementSibling;
      }
      cur = cur.parentElement;
    }
    return '';
  };
  const cssPath = (el) => {
    if (el.id && document.querySelectorAll('#' + CSS.escape(el.id)).length === 1) return '#' + CSS.escape(el.id);
    const name = el.getAttribute('name');
    if (name) {
      const s = el.tagName.toLowerCase() + '[name="' + name.replace(/"/g, '\\"') + '"]';
      if (document.querySelectorAll(s).length === 1) return s;
    }
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && cur !== document.body && parts.length < 6) {
      let part = cur.tagName.toLowerCase();
      if (cur.id && document.querySelectorAll('#' + CSS.escape(cur.id)).length === 1) { parts.unshift('#' + CSS.escape(cur.id)); break; }
      const parent = cur.parentElement;
      if (parent) {
        const same = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
        if (same.length > 1) part += ':nth-of-type(' + (same.indexOf(cur) + 1) + ')';
      }
      parts.unshift(part);
      cur = cur.parentElement;
    }
    return parts.join(' > ');
  };

  const act = fp.action;
  const sel = 'a, button, input, select, textarea, summary, [role], [contenteditable="true"], [onclick], [tabindex]';
  const cands = Array.from(document.querySelectorAll(sel)).filter((el) => {
    if (!visible(el)) return false;
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (tag === 'input' && type === 'hidden') return false;
    const textEntry = (tag === 'input' && !['submit', 'button', 'reset', 'image', 'checkbox', 'radio', 'file'].includes(type)) || tag === 'textarea' || el.isContentEditable || el.getAttribute('role') === 'textbox';
    if (act === 'fill' || act === 'press') return textEntry || (act === 'press');
    if (act === 'select') return tag === 'select' || el.getAttribute('role') === 'combobox' || el.getAttribute('role') === 'listbox';
    if (act === 'check' || act === 'uncheck') return type === 'checkbox' || type === 'radio' || ['checkbox', 'radio', 'switch'].includes(el.getAttribute('role'));
    if (act === 'upload') return type === 'file';
    return true;
  });

  const scored = [];
  for (const el of cands) {
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute('type') || '').toLowerCase() || (tag === 'input' ? 'text' : '');
    const role = el.getAttribute('role') || implicitRole(el);
    const text = (el.innerText || el.value || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    const aria = el.getAttribute('aria-label') || '';
    const label = labelOf(el);
    const placeholder = el.getAttribute('placeholder') || '';
    const nameAttr = el.getAttribute('name') || '';
    const testId = (el.dataset && (el.dataset.testid || el.dataset.cy || el.dataset.qa)) || '';
    const accName = aria || label || (role === 'button' || role === 'link' ? text : '') || placeholder;
    let s = 0;
    const why = [];
    const add = (pts, what) => { if (pts > 0) { s += pts; why.push(what); } };
    if (fp.testId && testId === fp.testId) add(6, 'test id');
    if (fp.id && el.id === fp.id) add(3, 'id');
    if (fp.nameAttr && nameAttr === fp.nameAttr) add(3, 'name');
    if (fp.label) add(4 * Math.max(sim(fp.label, label), sim(fp.label, aria), 0.8 * sim(fp.label, placeholder)), 'label');
    if (fp.name) add(4 * Math.max(sim(fp.name, accName), sim(fp.name, text)), 'name');
    if (fp.text) add(4 * Math.max(sim(fp.text, text), sim(fp.text, aria)), 'text');
    if (fp.placeholder) add(2.5 * sim(fp.placeholder, placeholder), 'placeholder');
    if (fp.heading) add(1 * sim(fp.heading, headingOf(el)), 'heading');
    if (s > 0) {
      if (fp.tag && fp.tag === tag) add(1, 'tag');
      if (fp.inputType && fp.inputType === type) add(1.5, 'type');
      if (fp.role && fp.role === role) add(1, 'role');
    }
    if (s > 0) scored.push({ el, s, why, tag, type, role, text, aria, label, placeholder, nameAttr, testId, accName });
  }
  scored.sort((a, b) => b.s - a.s);
  const best = scored[0];
  if (!best) return { found: false, reason: 'no element on the page looks like it', candidates: 0 };
  const second = scored[1];
  const css = cssPath(best.el);
  if (best.s < 4) return { found: false, reason: `best match is weak (score ${best.s.toFixed(1)}: ${best.why.join(', ')})`, candidates: scored.length };
  if (second && best.s - second.s < 1.5) return { found: false, reason: `two elements match about equally ("${(best.accName || best.text).slice(0, 40)}" and "${(second.accName || second.text).slice(0, 40)}")`, candidates: scored.length };
  if (rejected && rejected.includes(css)) return { found: false, reason: `the only match (${css}) was rejected as the wrong element`, candidates: scored.length, rejected: true };
  best.el.setAttribute('data-opscode-heal', token);
  const selectorSet = {
    primarySelector: best.testId ? '[data-testid="' + best.testId.replace(/"/g, '\\"') + '"]' : null,
    ariaSelector: best.aria ? { role: best.role || 'button', name: best.aria } : null,
    textSelector: (best.role === 'button' || best.role === 'link') && best.text && best.text.length < 60 ? best.text : null,
    cssSelector: css,
    xpathSelector: null,
    domContext: {
      label: best.label || undefined,
      tag: best.tag,
      inputType: best.tag === 'input' ? best.type : undefined,
      name: best.nameAttr || undefined,
      placeholder: best.placeholder || undefined,
      role: best.role || undefined,
      id: best.el.id || undefined,
      nearbyHeading: headingOf(best.el) || undefined,
    },
  };
  const kind = best.role === 'button' ? 'button' : best.role === 'link' ? 'link' : best.tag === 'select' ? 'dropdown' : best.role === 'checkbox' ? 'checkbox' : best.tag === 'input' || best.tag === 'textarea' ? 'field' : best.tag;
  const described = `${kind} "${(best.label || best.accName || best.text || best.placeholder || css).slice(0, 60)}"`;
  return {
    found: true,
    selectorSet,
    described,
    score: Math.round(best.s * 10) / 10,
    margin: second ? Math.round((best.s - second.s) * 10) / 10 : null,
    matchedOn: best.why,
    candidates: scored.length,
  };
}

/**
 * Look for a step's element by its fingerprint in `scope` (a Page or Frame). Returns
 * { locator, selectorSet, described, confidence, matchedOn } or { failed: reason }.
 */
export async function healByFingerprint(scope, step, { rejected = [] } = {}) {
  const fp = fingerprintOf(step);
  if (!hasFingerprint(fp)) return { failed: 'nothing was saved about the element to look for' };
  const token = `h${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  let res;
  try {
    res = await scope.evaluate(findInPage, { fp, token, rejected });
  } catch (e) {
    return { failed: `could not look at the page: ${e.message}` };
  }
  if (!res?.found) return { failed: res?.reason || 'not found', rejected: !!res?.rejected };
  const confidence = Math.min(0.95, 0.45 + res.score * 0.04 + (res.margin == null ? 0.1 : Math.min(res.margin, 5) * 0.02));
  return {
    locator: scope.locator(`[data-opscode-heal="${token}"]`).first(),
    selectorSet: res.selectorSet,
    described: res.described,
    confidence: Math.round(confidence * 100) / 100,
    matchedOn: res.matchedOn,
    score: res.score,
  };
}

/** One line for a step's target: what a person would call it. */
export function describeTarget(set, step = {}) {
  if (!set) return step.selector || '(no target)';
  const ctx = set.domContext || {};
  if (set.target) return typeof set.target === 'string' ? set.target : JSON.stringify(set.target);
  if (ctx.label && (step.action === 'fill' || step.action === 'select' || step.action === 'check')) return `field "${ctx.label}"`;
  if (set.ariaSelector?.name) return `${set.ariaSelector.role || 'element'} "${set.ariaSelector.name}"`;
  if (set.textSelector) return `"${String(set.textSelector).slice(0, 60)}"`;
  return set.primarySelector || set.cssSelector || set.xpathSelector || '(no target)';
}

// ---- Suggestions store --------------------------------------------------------------------------

export function healsFile(cwd) {
  return path.join(cwd, 'automation', 'heals', 'heals.json');
}

export function loadHeals(cwd) {
  try {
    const s = JSON.parse(fs.readFileSync(healsFile(cwd), 'utf8'));
    if (s && Array.isArray(s.heals)) return { nextNumber: s.nextNumber || s.heals.length + 1, heals: s.heals };
  } catch {}
  return { nextNumber: 1, heals: [] };
}

function saveHeals(cwd, store) {
  fs.mkdirSync(path.dirname(healsFile(cwd)), { recursive: true });
  fs.writeFileSync(healsFile(cwd), JSON.stringify(store, null, 2), 'utf8');
}

const healKey = (set) => (set ? set.cssSelector || set.primarySelector || set.textSelector || JSON.stringify(set.ariaSelector || {}) : '');

/** css selectors of rejected suggestions for a node (not used again when healing). */
export function rejectedTargets(cwd, flowId, nodeId) {
  return loadHeals(cwd).heals.filter((h) => h.flow.id === flowId && h.nodeId === nodeId && h.status === 'rejected').map((h) => healKey(h.to));
}

/**
 * Keep a suggestion from a healed step. The same new target for the same node counts up instead of
 * adding another. Returns the suggestion.
 */
export function recordHeal(cwd, { flow, flowPath, step, healing, runId }) {
  const store = loadHeals(cwd);
  const now = new Date().toISOString();
  const to = healing.selectorSet || (healing.healedSelector ? { cssSelector: healing.healedSelector } : null);
  if (!to) return null;
  const flowId = flow.id || flow.name;
  let h = store.heals.find((x) => x.flow.id === flowId && x.nodeId === step.id && healKey(x.to) === healKey(to) && (x.status === 'pending' || x.status === 'rejected'));
  if (h) {
    h.count = (h.count || 1) + 1;
    h.lastSeen = now;
    h.lastRunId = runId;
    h.confidence = healing.confidence ?? h.confidence;
  } else {
    h = {
      id: `HEAL-${String(store.nextNumber++).padStart(4, '0')}`,
      status: 'pending',
      flow: { id: flowId, name: flow.name || flowId, feature: flow.feature || null, path: flowPath ? path.relative(cwd, flowPath) : null },
      nodeId: step.id,
      label: step.label || step.description || step.id,
      action: step.action,
      from: describeTarget(step.selectorSet, step),
      fromSet: step.selectorSet || null,
      to,
      toText: healing.described || describeTarget(to, step),
      strategy: healing.strategy || 'FINGERPRINT',
      confidence: healing.confidence ?? null,
      matchedOn: healing.matchedOn || [],
      firstSeen: now,
      lastSeen: now,
      lastRunId: runId,
      count: 1,
    };
    store.heals.push(h);
  }
  saveHeals(cwd, store);
  return h;
}

export function listHeals(cwd, { status = 'pending', flow } = {}) {
  let list = loadHeals(cwd).heals;
  if (status && status !== 'all') list = list.filter((h) => h.status === status);
  if (flow) {
    const f = String(flow).toLowerCase();
    list = list.filter((h) => h.flow.id.toLowerCase() === f || String(h.flow.name).toLowerCase() === f || h.flow.path === flow);
  }
  return list;
}

/** Write a suggestion's target into its flow.json node (old target kept in selectorHistory). */
export function applyHealToFlow(flowFile, h) {
  const flow = ensureFlowGraph(JSON.parse(fs.readFileSync(flowFile, 'utf8')));
  const node = getNode(flow, h.nodeId);
  if (!node) throw new Error(`Node ${h.nodeId} is no longer in ${flowFile}`);
  const old = node.selectorSet || {};
  node.selectorHistory = [{ selectorSet: old, replacedAt: new Date().toISOString(), by: h.id }, ...(node.selectorHistory || [])].slice(0, 5);
  node.selectorSet = {
    ...h.to,
    domContext: { ...(old.domContext || {}), ...Object.fromEntries(Object.entries(h.to.domContext || {}).filter(([, v]) => v !== undefined)) },
    boundingBox: old.boundingBox,
  };
  delete node.selector;
  delete node.healed;
  flow.updatedAt = new Date().toISOString();
  fs.writeFileSync(flowFile, JSON.stringify(flow, null, 2), 'utf8');
  try { compileFlowFile(flowFile, undefined, { withFallbacks: true }); } catch {}
  return node;
}

/**
 * Accept or reject suggestions. Accepting writes the new target into the flow; other pending
 * suggestions for the same node are dropped (superseded).
 */
export function decideHeals(cwd, ids, action, { resolveFlowPath, by = 'user' } = {}) {
  const store = loadHeals(cwd);
  const done = [];
  const errors = [];
  const now = new Date().toISOString();
  for (const id of ids) {
    const h = store.heals.find((x) => x.id === id);
    if (!h) { errors.push(`${id}: no such suggestion`); continue; }
    if (h.status !== 'pending' && !(action === 'reject' && h.status === 'accepted')) { errors.push(`${id}: already ${h.status}`); continue; }
    if (action === 'accept') {
      const file = (h.flow.path && fs.existsSync(path.resolve(cwd, h.flow.path)) ? path.resolve(cwd, h.flow.path) : null) || resolveFlowPath?.(cwd, h.flow.id);
      if (!file) { errors.push(`${id}: flow ${h.flow.name} not found`); continue; }
      try {
        applyHealToFlow(file, h);
      } catch (e) { errors.push(`${id}: ${e.message}`); continue; }
      h.status = 'accepted';
      h.decidedAt = now;
      h.decidedBy = by;
      for (const o of store.heals) if (o !== h && o.status === 'pending' && o.flow.id === h.flow.id && o.nodeId === h.nodeId) { o.status = 'superseded'; o.decidedAt = now; }
    } else {
      h.status = 'rejected';
      h.decidedAt = now;
      h.decidedBy = by;
    }
    done.push(h);
  }
  saveHeals(cwd, store);
  return { done, errors };
}
