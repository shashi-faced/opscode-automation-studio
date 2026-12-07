// 0.12.0: two users at the same moment (automation_flow_race). From a saved flow it builds a test
// where two (or more) users do the same step at once, e.g. two buyers book the last seat, two
// admins approve the same request, and runs it once to show what each user got: a double booking,
// a server error, or one winner and a clear message for the other.
// runTool in tools.mjs hands these names here.
import fs from 'node:fs';
import path from 'node:path';
import { ensureFlowGraph, getNode, makeEdge, outgoing } from './flow/graph.mjs';
import { saveRecordedFlow } from './recorder/recorder.mjs';
import { compileFlowFile } from './runner/compiler.mjs';
import { readEnvConfig } from './env/environments.mjs';
import { loadProject } from './graph/project.mjs';
import { runContext, cleanOpts } from './env/runContext.mjs';
import { runFlow } from './runner/executor.mjs';
import { isSave, newTexts } from './quality/strength.mjs';
import { usersExpectText } from './runner/together.mjs';

export const RACE_TOOL_DEFS = [
  {
    name: 'automation_flow_race',
    description: 'Two users at the same moment: from a saved flow, build a test where two (or more) users do one step at the very same moment, each in a browser of their own, e.g. two buyers book the last seat, two admins approve the same request, two users save the same record. Each user first does the flow\'s steps before that step (setup "each", default) or only the first user does them and the others open that page (setup "first"). Then all click at once (within milliseconds) and the run shows what each user got: both "Booked" (a double booking), a server error, or one winner and a message for the other. expect { text, count } adds the check "exactly <count> users see <text>" (assert_users). Each user is a role (automation_roles); the first is the flow\'s own user. run: false only builds the flow. To mark steps of any flow as "at the same moment" use automation_flow_edit { op: "update", node, changes: { together: true } } (the step starts with the one before it) and assert_users steps.',
    parameters: {
      type: 'object',
      properties: {
        flow: { type: 'string', description: 'The flow to build from (id or name)' },
        step: { type: 'string', description: 'The step done at the same moment (node id or label); default the flow\'s last save / pay / submit click' },
        users: { type: 'array', items: { type: 'string' }, description: 'Who does it: roles, at least two users in all; the first is the flow\'s own user ("main" = the flow\'s own role, or the browser\'s own sign-in). Default [the flow\'s role, the only other role] when there is one' },
        setup: { type: 'string', enum: ['each', 'first'], description: 'each (default): every user does the steps before the step; first: only the first user does, the others open that page' },
        expect: { type: 'object', description: '{ text, count } (or min / max): how many users should see the text afterwards, e.g. { text: "Booked", count: 1 }' },
        name: { type: 'string', description: 'Name of the new flow (default "<flow>: <users> at once")' },
        featureName: { type: 'string' },
        run: { type: 'boolean', description: 'Run it once and show what each user got (default true)' },
        env: { type: 'string' }, baseUrl: { type: 'string' },
      },
      required: ['flow'],
    },
  },
];

export const RACE_TOOL_NAMES = new Set(RACE_TOOL_DEFS.map((t) => t.name));

export async function runRaceTool(name, params, cwd, ctx) {
  try {
    if (name === 'automation_flow_race') return await flowRace(params, cwd, ctx);
    return { ok: false, text: `Unknown tool "${name}".` };
  } catch (e) {
    return { ok: false, text: `${name} failed: ${e.message}` };
  }
}

/** The flow's main path: from the entry along next / yes edges. */
function mainPath(flow) {
  const out = [];
  const seen = new Set();
  let cur = flow.entry;
  while (cur && !seen.has(cur)) {
    const n = getNode(flow, cur);
    if (!n) break;
    seen.add(cur);
    out.push(n);
    const outs = outgoing(flow, cur);
    cur = (outs.find((e) => e.kind === 'next') || outs.find((e) => e.kind === 'yes') || outs[0])?.target;
  }
  return out;
}

/** Copy nodes for one user: new ids, the user's actor, {{node:id}} pointing at the copies. */
function copyFor(nodes, who, nextId, map) {
  return nodes.map((n) => {
    const c = JSON.parse(JSON.stringify(n));
    map.set(n.id, nextId());
    c.id = map.get(n.id);
    if (who) c.actor = who; else delete c.actor;
    delete c.together;
    c.joinedFrom = { node: n.id };
    return c;
  }).map((c) => JSON.parse(JSON.stringify(c).replace(/\{\{node:([^}]+)\}\}/g, (m, id) => (map.has(id) ? `{{node:${map.get(id)}}}` : m))));
}

async function flowRace(params, cwd, ctx) {
  const fp = ctx.resolveFlowPath(cwd, params.flow);
  if (!fp) return { ok: false, text: `Flow not found: ${params.flow}` };
  const flow = ensureFlowGraph(JSON.parse(fs.readFileSync(fp, 'utf8')));
  const pathNodes = mainPath(flow);
  let step = null;
  if (params.step) {
    const want = String(params.step).trim().toLowerCase();
    step = pathNodes.find((n) => n.id.toLowerCase() === want) || pathNodes.find((n) => String(n.label || '').toLowerCase() === want) || pathNodes.find((n) => String(n.label || '').toLowerCase().includes(want));
    if (!step) return { ok: false, text: `No step "${params.step}" on the flow's main path. Steps: ${pathNodes.map((n) => `${n.id} "${n.label || n.action}"`).join(', ')}` };
  } else {
    step = [...pathNodes].reverse().find((n) => isSave(n)) || [...pathNodes].reverse().find((n) => ['click', 'press'].includes(n.action));
    if (!step) return { ok: false, text: `"${flow.name}" has no save / submit click to do at the same moment: give "step".` };
  }
  if (!['click', 'press', 'fill', 'select', 'check', 'uncheck', 'goto'].includes(step.action)) return { ok: false, text: `"${step.label || step.id}" (${step.action}) cannot be done at the same moment: pick a click, key press, typing or page visit.` };
  const cfg = readEnvConfig(cwd);
  const mainRole = flow.role || null;
  let users = Array.isArray(params.users) ? params.users.map((u) => String(u).trim()).filter(Boolean) : [];
  if (!users.length) {
    const others = Object.keys(cfg.roles).filter((r) => r !== mainRole);
    if (others.length !== 1) return { ok: false, text: `Who does it at the same moment? Give "users" (roles), e.g. ["${mainRole || 'main'}", "${others[0] || 'buyer2'}"]. Roles: ${Object.keys(cfg.roles).join(', ') || 'none yet (automation_roles { action: "set", role, signIn })'}.` };
    users = [mainRole || 'main', others[0]];
  }
  if (users.length < 2) return { ok: false, text: 'Give at least two users.' };
  if (new Set(users).size !== users.length) return { ok: false, text: `Each user is a different role (${users.join(', ')}): two buyers are two roles, e.g. "buyer" and "buyer2", each with its own account.` };
  const first = users[0] === 'main' || users[0] === mainRole ? null : users[0];
  const unknown = users.filter((u) => u !== 'main' && u !== mainRole && !cfg.roles[u]);
  if (unknown.length) return { ok: false, text: `No role ${unknown.map((u) => `"${u}"`).join(', ')}. Each user is a role with its own account and sign-in (automation_roles { action: "set", role, signIn, vars }). Roles: ${Object.keys(cfg.roles).join(', ') || 'none'}.` };
  const before = pathNodes.slice(0, pathNodes.indexOf(step));
  const setup = params.setup === 'first' ? 'first' : 'each';

  let counter = 0;
  const nextId = () => `n${++counter}`;
  const steps = [];
  const maps = users.map(() => new Map());
  users.forEach((u, i) => {
    const who = i === 0 ? null : u;
    if (setup === 'each' || i === 0) steps.push(...copyFor(before, who, nextId, maps[i]));
    else if (step.page?.url || step.url) steps.push({ id: nextId(), action: 'goto', url: step.action === 'goto' ? step.url : step.page.url, actor: who, label: `${who} opens the page`, source: 'edit' });
  });
  const raceIds = [];
  users.forEach((u, i) => {
    const who = i === 0 ? null : u;
    const [c] = copyFor([step], who, nextId, maps[i]);
    if (i > 0) c.together = true;
    c.label = `${step.label || step.action}${i === 0 ? '' : ` (${u}, same moment)`}`;
    raceIds.push(c.id);
    steps.push(c);
  });
  const exp = params.expect && typeof params.expect === 'object' && params.expect.text ? params.expect : null;
  if (exp) {
    const n = { id: nextId(), action: 'assert_users', value: String(exp.text), source: 'edit' };
    for (const k of ['count', 'min', 'max']) if (exp[k] != null && exp[k] !== '') n[k] = Number(exp[k]);
    if (n.count == null && n.min == null && n.max == null) n.count = 1;
    n.label = `${usersExpectText(n).replace(/^./, (c) => c.toUpperCase())} of ${users.length} users see "${n.value}"`;
    steps.push(n);
  }
  const edges = steps.slice(1).map((s, i) => makeEdge(steps[i].id, s.id, 'next'));
  const name = String(params.name || `${flow.name}: ${users.map((u) => (u === 'main' ? 'first user' : u)).join(' and ')} at once`).trim();
  let featureName = params.featureName || null;
  if (!featureName) {
    try {
      const rel = path.relative(cwd, fp);
      featureName = loadProject(cwd).features.find((f) => (f.flows || []).some((fl) => fl.flowPath === rel))?.name || null;
    } catch {}
  }
  const res = saveRecordedFlow({ cwd, flowName: name, startUrl: flow.startUrl, featureName }, { steps, edges, entry: steps[0].id }, { cwd, flowName: name, featureName, description: `${users.join(' and ')} do "${step.label || step.action}" at the same moment (from "${flow.name}")` });
  const saved = JSON.parse(fs.readFileSync(res.flowFile, 'utf8'));
  // the first user is the flow's own user: its role, or the flow's role
  if (first || mainRole) saved.role = first || mainRole; else delete saved.role;
  saved.race = { from: flow.name, step: step.id, users, setup };
  fs.writeFileSync(res.flowFile, JSON.stringify(saved, null, 2), 'utf8');
  try { compileFlowFile(res.flowFile, undefined, { withFallbacks: true }); } catch {}
  const built = `Built "${name}" (${saved.steps.length} steps): ${setup === 'each' ? `each of ${users.join(', ')} goes up to "${step.label || step.id}"` : `${users[0]} goes up to "${step.label || step.id}", the others open that page`}, then all do it at the same moment${exp ? `, then the check "${usersExpectText(exp)} of them see ${JSON.stringify(exp.text)}"` : ''}.\nFlow: ${path.relative(cwd, res.flowFile)}.`;
  const data = { flowId: res.flowId, flowName: name, flowFile: path.relative(cwd, res.flowFile), users, step: step.id, raceNodes: raceIds, setup };
  if (params.run === false) return { ok: true, text: built, data };

  // run it once and see what each user got
  const rc = runContext(cwd, params, saved, { resolveFlowPath: ctx.resolveFlowPath });
  const session = await rc.open(undefined, { headless: params.headless ?? false });
  let run;
  try {
    if (rc.role) {
      const s = await rc.prepare(session);
      if (!s.ok) return { ok: false, text: `${built}\nCould not sign in as ${rc.role}: ${s.error}`, data };
    }
    const start = rc.startUrl(saved);
    if (start && session.page) await session.page.goto(start, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    run = await runFlow(session, res.flowFile, { ...cleanOpts(rc.runOpts), cwd, probe: true, onProgress: ctx.onProgress });
  } finally {
    await session.close?.().catch?.(() => {});
  }
  const report = raceReport(run, users, raceIds, exp);
  data.run = { runId: run.runId, ok: run.ok, report: run.report || undefined };
  data.got = report.users;
  data.spreadMs = report.spreadMs;
  data.suggest = report.suggest;
  data.verdict = report.verdict;
  const checkFailed = exp && run.results.some((r) => r.action === 'assert_users' && r.status === 'failed');
  return { ok: report.verdict !== 'not-reached' && !checkFailed, text: `${built}\n\n${report.text}`, data };
}

/** What each user got from the step done at the same moment, and what to check. */
export function raceReport(run, users, raceIds, exp) {
  const g = (run.together || []).find((x) => raceIds.every((id) => x.nodes.includes(id)));
  const out = [];
  const lines = [];
  if (!g) {
    const f = run.results.find((r) => r.status === 'failed');
    return { users: [], spreadMs: null, verdict: 'not-reached', suggest: null, text: `The run did not get to the step${f ? `: it failed at "${f.label || f.nodeId}" (${String(f.error || '').split('\n')[0]})` : ''}. Fix the flow first (it must pass for each user up to that step).` };
  }
  users.forEach((u, i) => {
    const r = run.results.find((x) => x.nodeId === raceIds[i]);
    const p = (run.probe || []).find((x) => x.nodeId === raceIds[i]);
    const texts = p ? newTexts(p.before, p.after).slice(0, 4) : [];
    const nm = i === 0 ? run.role || 'first user' : u;
    const errs = g.serverErrors.filter((e) => e.user === nm);
    out.push({ user: u === 'main' ? 'first user' : u, status: r?.status || 'not run', error: r?.error, startMs: r?.together?.startMs, sees: texts, serverErrors: errs.map((e) => `${e.status} ${e.method} ${e.url.replace(/^https?:\/\/[^/]+/, '')}`) });
  });
  lines.push(`All ${users.length} users did it within ${g.spreadMs} ms of each other.`);
  for (const u of out) lines.push(`- ${u.user}: ${u.status === 'passed' ? 'done' : u.status}${u.error ? ` (${u.error})` : ''}${u.sees.length ? `; then sees ${u.sees.map((t) => JSON.stringify(t)).join(', ')}` : '; nothing new on the page'}${u.serverErrors.length ? `; server error ${u.serverErrors.join(', ')}` : ''}`);
  let verdict = 'see';
  let suggest = null;
  // a "sold out / already taken" answer, or one that means the user got it
  const NEG = /sold out|unavailable|already|taken|conflict|error|fail|not available|no longer|try again|sorry|denied|locked|could not|couldn't|cannot|can't/i;
  const tops = out.map((u) => u.sees.find((t) => !/^\d+$/.test(t)) || null);
  const through = tops.filter((t) => t && !NEG.test(t));
  const shared = commonText(through);
  if (out.some((u) => u.serverErrors.length)) {
    verdict = 'server-error';
    lines.push('The server failed when they did it at once: the app does not handle two users doing this together (a missing lock, a unique key the code does not expect, a deadlock). That is a bug even when only one of them should win.');
  } else if (through.length === out.length && shared) {
    verdict = 'all-through';
    suggest = { text: shared, count: 1 };
    lines.push(`Every user got ${JSON.stringify(shared)}. If only one of them may have it (the last seat, a unique name, one approval), the app let them all through: add the check { text: ${JSON.stringify(shared)}, count: 1 } (expect), and the test fails until it is fixed. If all of them may have it, use count: ${out.length}.`);
  } else if (through.length && through.length < out.length) {
    verdict = 'one-wins';
    suggest = { text: shared || through[0], count: through.length };
    const lost = [...new Set(tops.filter((t) => t && NEG.test(t)))];
    lines.push(`${through.length === 1 ? 'One user' : `${through.length} users`} got ${JSON.stringify(shared || through[0])}${lost.length ? `, the others ${lost.map((t) => JSON.stringify(t)).join(', ')}` : ''}: the app chose between them. To keep it that way add the check { text: ${JSON.stringify(shared || through[0])}, count: ${through.length} } (expect).`);
  } else if (tops.length && !through.length && tops.every(Boolean)) {
    verdict = 'none-through';
    lines.push('Nobody got it: every user was turned away. If one of them should have got it, that is a bug (both blocked each other).');
  }
  if (exp) {
    const check = run.results.find((r) => r.action === 'assert_users');
    if (check) lines.push(check.status === 'failed' ? `✗ The check failed: ${check.error}` : `✓ The check passed: ${usersExpectText(exp)} of them see ${JSON.stringify(exp.text)} (${check.value || ''}).`);
  }
  if (run.report) lines.push(`Report: ${run.report}`);
  return { users: out, spreadMs: g.spreadMs, verdict, suggest, text: lines.join('\n') };
}

/** The words the texts start with (up to a ":" or "."), e.g. "Booked" from "Booked: seat for a@x" and "Booked: seat for b@x". */
export function commonText(texts) {
  const list = (texts || []).filter(Boolean);
  if (!list.length) return null;
  if (list.length === 1) return list[0];
  const words = list.map((t) => t.split(/\s+/));
  const same = [];
  for (let i = 0; i < words[0].length; i++) {
    if (words.every((w) => w[i] === words[0][i])) same.push(words[0][i]);
    else break;
  }
  let t = same.join(' ');
  const cut = t.search(/[:.!—–]/);
  if (cut > 0) t = t.slice(0, cut);
  t = t.trim();
  return t.length >= 3 && /[A-Za-z]{3}/.test(t) ? t : null;
}
