// Edit a saved flow's steps without recording it again: insert, change, delete and move nodes, and
// cut a flow after a node (to record the rest again from there).
import { ensureFlowGraph, getNode, makeEdge, nodeIdFor, defaultLabel } from './graph.mjs';
import { suggestRule } from '../data/generate.mjs';

export const EDITABLE_ACTIONS = ['goto', 'click', 'fill', 'select', 'check', 'uncheck', 'press', 'hover', 'upload', 'drag', 'extract', 'assert_text', 'assert_url', 'assert_visible', 'wait', 'scroll', 'screenshot', 'decision', 'dialog', 'email', 'scrape', 'assert_users'];
const TARGET_ACTIONS = new Set(['click', 'fill', 'select', 'check', 'uncheck', 'press', 'hover', 'upload', 'drag', 'assert_visible', 'extract']);
const CHANGE_KEYS = new Set(['label', 'description', 'value', 'url', 'key', 'target', 'timeout', 'condition', 'action', 'fieldName', 'files', 'name', 'pattern', 'accept', 'text', 'to', 'subject', 'contains', 'extract', 'linkText', 'open', 'visual', 'visualMask', 'scraper', 'minItems', 'actor', 'download', 'together', 'count', 'min', 'max', 'users']);

/**
 * A selectorSet for a target typed by hand: "label=Email", "text=Save", "placeholder=Search",
 * "testid=save", "role=button[name=Save]", a CSS selector, or { role, name } / { label } / ...
 * Keeps the target as given (the resolver's first layer) plus what the healer can look for.
 */
export function targetToSelectorSet(target) {
  if (target == null || target === '') throw new Error('A target is needed (e.g. "label=Email", "text=Save", { role: "button", name: "Save" } or a CSS selector).');
  let t = target;
  if (typeof t === 'string') {
    const s = t.trim();
    const role = /^role=(\w+)(?:\[name=["']?(.+?)["']?\])?$/.exec(s);
    if (role) t = { role: role[1], ...(role[2] ? { name: role[2] } : {}) };
    else t = s;
  }
  const set = { target: t, domContext: {} };
  if (typeof t === 'string') {
    const m = /^(text|label|placeholder|testid|testId)=(.*)$/s.exec(t);
    if (m) {
      const v = m[2].replace(/^"(.*)"$/s, '$1');
      if (m[1] === 'text') set.textSelector = v;
      else if (m[1] === 'label') set.domContext.label = v;
      else if (m[1] === 'placeholder') set.domContext.placeholder = v;
      else set.primarySelector = `[data-testid="${v.replace(/"/g, '\\"')}"]`;
    } else {
      set.cssSelector = t;
    }
  } else if (typeof t === 'object') {
    if (t.role) set.ariaSelector = { role: t.role, name: t.name || undefined };
    if (t.label) set.domContext.label = t.label;
    if (t.placeholder) set.domContext.placeholder = t.placeholder;
    if (t.text) set.textSelector = t.text;
    if (t.testId) set.primarySelector = `[data-testid="${String(t.testId).replace(/"/g, '\\"')}"]`;
    if (t.selector) set.cssSelector = t.selector;
  } else {
    throw new Error('A target is a string or an object.');
  }
  return set;
}

function newNodeId(flow) {
  let i = flow.steps.length;
  let id;
  do { id = nodeIdFor(i++); } while (getNode(flow, id));
  return id;
}

function reachable(flow) {
  const seen = new Set();
  const stack = flow.entry ? [flow.entry] : [];
  while (stack.length) {
    const id = stack.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    for (const e of flow.edges) if (e.source === id) stack.push(e.target);
  }
  return seen;
}

/** Build a node from a step description given by the user or agent. */
export function buildNode(flow, spec, id) {
  const action = String(spec.action || '').toLowerCase();
  if (!EDITABLE_ACTIONS.includes(action)) throw new Error(`Unknown action "${spec.action}". Use one of: ${EDITABLE_ACTIONS.join(', ')}.`);
  const node = { id: id || newNodeId(flow), action, source: 'edit' };
  for (const k of ['label', 'description', 'value', 'url', 'key', 'timeout', 'condition', 'fieldName', 'files', 'name', 'pattern', 'accept', 'text', 'exportAs', 'to', 'subject', 'contains', 'extract', 'linkText', 'open', 'visual', 'visualMask', 'scraper', 'minItems', 'actor', 'download', 'together', 'count', 'min', 'max', 'users']) if (spec[k] !== undefined && spec[k] !== null && spec[k] !== '') node[k] = spec[k];
  if (spec.target != null) node.selectorSet = targetToSelectorSet(spec.target);
  else if (spec.selectorSet) node.selectorSet = spec.selectorSet;
  if (TARGET_ACTIONS.has(action) && !node.selectorSet && !(action === 'extract')) throw new Error(`A "${action}" step needs a target.`);
  if (action === 'goto' && !node.url && node.value) node.url = node.value;
  if (action === 'goto' && !node.url) throw new Error('A goto step needs a url.');
  if (action === 'decision' && !node.condition) throw new Error('A decision needs a condition { type: url | text | visible, value }.');
  if (action === 'scrape' && !node.scraper) throw new Error('A scrape step needs "scraper" (a saved scraper).');
  if (action === 'assert_users' && !node.value) throw new Error('An assert_users step needs "value" (the text) and count (or min / max).');
  if (action === 'assert_users' && node.count == null && node.min == null && node.max == null) node.count = 1;
  if (node.together === false) delete node.together;
  if (action === 'email') {
    node.extract = node.extract || 'code';
    if (!node.name) node.name = node.extract === 'link' ? 'email.link' : 'email.code';
  }
  if (action === 'fill' && !node.fieldName) node.fieldName = node.selectorSet?.domContext?.label || spec.label || undefined;
  if ((action === 'fill' || action === 'select') && node.value != null && !spec.data) {
    try { node.data = suggestRule(node); } catch {}
  } else if (spec.data) node.data = spec.data;
  node.label = node.label || defaultLabel(node);
  return node;
}

/**
 * Apply one edit to a flow (mutates a copy, returns { flow, message, nodeId, removed }).
 *   { op: 'insert', after | before: nodeId, branch?: 'yes'|'no', step: { action, target, value, url, label, ... } }
 *   { op: 'update', node, changes: { label, value, target, url, ... } }
 *   { op: 'delete', node, keep?: 'yes'|'no' (deleting a decision: the branch to keep) }
 *   { op: 'move', node, after | before: nodeId }
 */
export function editFlow(input, op) {
  const flow = ensureFlowGraph(JSON.parse(JSON.stringify(input)));
  const kind = String(op?.op || '').toLowerCase();
  const need = (id, what = 'node') => {
    const n = getNode(flow, id);
    if (!n) throw new Error(`No ${what} "${id}" in the flow. Nodes: ${flow.steps.map((s) => s.id).join(', ')}`);
    return n;
  };

  if (kind === 'insert') {
    if (!op.step) throw new Error('insert needs "step".');
    const node = buildNode(flow, op.step);
    insertNode(flow, node, op, need);
    return done(flow, `Inserted ${node.id} "${node.label}" ${op.after ? `after ${op.after}` : `before ${op.before}`}.`, node.id);
  }

  if (kind === 'update') {
    const node = need(op.node);
    const changes = op.changes || {};
    // a label made from the step (not typed by someone) follows the step's new value or target
    const autoLabel = node.label === defaultLabel({ ...node, label: undefined });
    const bad = Object.keys(changes).filter((k) => !CHANGE_KEYS.has(k));
    if (bad.length) throw new Error(`Cannot change ${bad.join(', ')}. Changeable: ${[...CHANGE_KEYS].join(', ')}.`);
    if (changes.action) {
      const a = String(changes.action).toLowerCase();
      if (!EDITABLE_ACTIONS.includes(a)) throw new Error(`Unknown action "${changes.action}".`);
      if ((a === 'decision') !== (node.action === 'decision')) throw new Error('A node cannot be turned into or out of a decision; delete it and insert a new one.');
      node.action = a;
    }
    if (changes.target !== undefined) {
      node.selectorHistory = [{ selectorSet: node.selectorSet || null, replacedAt: new Date().toISOString(), by: 'edit' }, ...(node.selectorHistory || [])].slice(0, 5);
      node.selectorSet = targetToSelectorSet(changes.target);
      delete node.selector;
    }
    for (const k of ['label', 'description', 'value', 'url', 'key', 'timeout', 'condition', 'fieldName', 'files', 'name', 'pattern', 'accept', 'text', 'to', 'subject', 'contains', 'extract', 'linkText', 'open', 'visual', 'visualMask', 'scraper', 'minItems', 'actor', 'download', 'together', 'count', 'min', 'max', 'users']) {
      if (changes[k] === undefined) continue;
      if (k === 'together' && changes[k] === false) { delete node.together; continue; }
      if (changes[k] === null || changes[k] === '') delete node[k];
      else node[k] = changes[k];
    }
    if (changes.label === undefined && autoLabel) node.label = defaultLabel({ ...node, label: undefined });
    node.editedAt = new Date().toISOString();
    return done(flow, `Changed ${node.id} "${node.label}".`, node.id);
  }

  if (kind === 'delete') {
    const node = need(op.node);
    const outs = flow.edges.filter((e) => e.source === node.id);
    let cont = null;
    if (node.action === 'decision') {
      const keep = op.keep || (outs.length === 1 ? outs[0].kind : null);
      if (!keep) throw new Error(`${node.id} is a decision: say which branch to keep ("keep": "yes" or "no"); the other branch's steps are removed.`);
      cont = outs.find((e) => e.kind === keep)?.target || null;
    } else {
      cont = (outs.find((e) => e.kind === 'next') || outs[0])?.target || null;
    }
    const ins = flow.edges.filter((e) => e.target === node.id);
    flow.edges = flow.edges.filter((e) => e.source !== node.id && e.target !== node.id);
    if (cont) for (const e of ins) if (!flow.edges.some((x) => x.source === e.source && x.kind === e.kind)) flow.edges.push(makeEdge(e.source, cont, e.kind));
    if (flow.entry === node.id) flow.entry = cont || null;
    flow.steps = flow.steps.filter((s) => s.id !== node.id);
    let removed = [];
    if (node.action === 'decision') removed = prune(flow);
    if (!flow.entry) flow.entry = flow.steps[0]?.id || null;
    return done(flow, `Deleted ${node.id} "${node.label}"${removed.length ? ` and the dropped branch (${removed.join(', ')})` : ''}.`, node.id, [node.id, ...removed]);
  }

  if (kind === 'move') {
    const node = need(op.node);
    const ref = op.after || op.before;
    if (!ref) throw new Error('move needs "after" or "before".');
    need(ref);
    if (ref === node.id) throw new Error('A node cannot move next to itself.');
    if (node.action === 'decision') throw new Error('A decision cannot be moved (its branches go with it); delete and insert instead.');
    const outs = flow.edges.filter((e) => e.source === node.id);
    if (outs.some((e) => e.kind !== 'next')) throw new Error(`${node.id} has branches; it cannot be moved.`);
    const moved = editFlow(flow, { op: 'delete', node: node.id }).flow;
    const copy = { ...node };
    insertNode(moved, copy, op, (id) => {
      const n = getNode(moved, id);
      if (!n) throw new Error(`No node "${id}".`);
      return n;
    });
    return done(moved, `Moved ${node.id} "${node.label}" ${op.after ? `after ${op.after}` : `before ${op.before}`}.`, node.id);
  }

  throw new Error(`Unknown edit "${op?.op}". Use insert, update, delete or move.`);
}

function insertNode(flow, node, op, need) {
  if (op.after) {
    const prev = need(op.after);
    let kind = 'next';
    if (prev.action === 'decision') {
      kind = op.branch || null;
      if (kind !== 'yes' && kind !== 'no') throw new Error(`${prev.id} is a decision: say which branch to insert on ("branch": "yes" or "no").`);
    }
    const old = flow.edges.find((e) => e.source === prev.id && e.kind === kind) || (kind === 'next' ? flow.edges.find((e) => e.source === prev.id) : null);
    flow.steps.push(node);
    if (old) {
      flow.edges = flow.edges.filter((e) => e !== old);
      flow.edges.push(makeEdge(prev.id, node.id, old.kind));
      flow.edges.push(makeEdge(node.id, old.target, node.action === 'decision' ? 'yes' : 'next'));
    } else {
      flow.edges.push(makeEdge(prev.id, node.id, kind));
    }
  } else if (op.before) {
    const nextN = need(op.before);
    flow.steps.push(node);
    const ins = flow.edges.filter((e) => e.target === nextN.id);
    flow.edges = flow.edges.filter((e) => e.target !== nextN.id);
    for (const e of ins) flow.edges.push(makeEdge(e.source, node.id, e.kind));
    flow.edges.push(makeEdge(node.id, nextN.id, node.action === 'decision' ? 'yes' : 'next'));
    if (flow.entry === nextN.id) flow.entry = node.id;
  } else {
    throw new Error('insert needs "after" or "before" (a node id).');
  }
}

/** Remove nodes no longer reachable from the entry; returns their ids. */
function prune(flow) {
  const keep = reachable(flow);
  const removed = flow.steps.filter((s) => !keep.has(s.id)).map((s) => s.id);
  if (removed.length) {
    flow.steps = flow.steps.filter((s) => keep.has(s.id));
    flow.edges = flow.edges.filter((e) => keep.has(e.source) && keep.has(e.target));
  }
  return removed;
}

function done(flow, message, nodeId, removed = []) {
  flow.stepCount = flow.steps.length;
  flow.updatedAt = new Date().toISOString();
  return { flow, message, nodeId, removed };
}

/**
 * Cut the flow after `nodeId` (its `when` edge, default next): the steps that only that edge led to
 * are removed, so a recording can continue from the node and replace them.
 */
export function cutAfter(input, nodeId, when = 'next') {
  const flow = ensureFlowGraph(JSON.parse(JSON.stringify(input)));
  if (!getNode(flow, nodeId)) throw new Error(`No node "${nodeId}".`);
  flow.edges = flow.edges.filter((e) => !(e.source === nodeId && (e.kind === when || (when === 'next' && e.kind === 'next'))));
  const removed = prune(flow);
  flow.stepCount = flow.steps.length;
  return { flow, removed };
}
