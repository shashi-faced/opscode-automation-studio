// Two users at the same moment (0.12.0). A node with `together: true` starts at the same moment
// as the node before it: a step and the "together" steps right after it form a group, each user's
// steps of the group run in that user's own browser, and all users go at once (the executor waits
// until every user's first element is found, then fires them together). After it, assert_users
// checks how many users see a text: "exactly 1 of the 2 buyers sees Booked".
import { getNode, nextNodeId, outgoing } from '../flow/graph.mjs';

/** What can be done at the same moment: page visits, clicks, typing, choosing, keys, waits, text checks. */
export const TOGETHER_ACTIONS = new Set(['goto', 'navigate', 'click', 'fill', 'select', 'check', 'uncheck', 'press', 'hover', 'assert_text', 'assert_visible', 'wait']);

/** The group a node starts: it and the nodes after it marked together (one path, no decisions). */
export function togetherGroup(flow, node) {
  const group = [node];
  if (!node || node.action === 'decision') return group;
  let cur = node;
  for (let i = 0; i < 50; i++) {
    if (outgoing(flow, cur.id).length !== 1) break;
    const id = nextNodeId(flow, cur.id, undefined);
    const nx = id ? getNode(flow, id) : null;
    if (!nx || !nx.together || nx.action === 'decision' || group.includes(nx)) break;
    group.push(nx);
    cur = nx;
  }
  return group;
}

/** Does n users seeing the text pass an assert_users step (count, or min / max; default exactly 1)? */
export function usersCountOk(step, n) {
  const has = (k) => step[k] != null && step[k] !== '' && Number.isFinite(Number(step[k]));
  if (!has('count') && !has('min') && !has('max')) return n === 1;
  if (has('count') && n !== Number(step.count)) return false;
  if (has('min') && n < Number(step.min)) return false;
  if (has('max') && n > Number(step.max)) return false;
  return true;
}

/** "exactly 1", "at least 2", "none", "1 to 2" for messages. */
export function usersExpectText(step) {
  const has = (k) => step[k] != null && step[k] !== '' && Number.isFinite(Number(step[k]));
  if (has('count')) return Number(step.count) === 0 ? 'none' : `exactly ${Number(step.count)}`;
  if (has('min') && has('max')) return `${step.min} to ${step.max}`;
  if (has('min')) return `at least ${step.min}`;
  if (has('max')) return Number(step.max) === 0 ? 'none' : `at most ${step.max}`;
  return 'exactly 1';
}

/** Problems with a flow's together steps (for edits and the race tool): same user twice, etc. */
export function togetherProblems(flow, mainRole = flow?.role || null) {
  const out = [];
  const seen = new Set();
  for (const n of flow?.steps || []) {
    if (seen.has(n.id) || n.together) continue;
    const g = togetherGroup(flow, n);
    if (g.length < 2) continue;
    g.forEach((x) => seen.add(x.id));
    const users = new Set(g.map((x) => (x.actor && x.actor !== 'main' && x.actor !== mainRole ? x.actor : 'main')));
    if (users.size < 2) out.push({ nodes: g.map((x) => x.id), text: `Steps ${g.map((x) => x.id).join(', ')} are marked to happen at the same moment, but one user does them all: give them to different users (actor), or they just run one after the other.` });
    const bad = g.filter((x) => !TOGETHER_ACTIONS.has(String(x.action || '').toLowerCase()) || x.download);
    if (bad.length) out.push({ nodes: bad.map((x) => x.id), text: `${bad.map((x) => `"${x.label || x.action}"`).join(', ')} cannot be done at the same moment as other steps (only page visits, clicks, typing, choosing, keys, waits and text checks).` });
  }
  return out;
}
