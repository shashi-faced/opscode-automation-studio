import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { editFlow, cutAfter, targetToSelectorSet, buildNode } from '../src/flow/edit.mjs';
import { ensureFlowGraph, nextNodeId } from '../src/flow/graph.mjs';
import { rebaseUrl, rebaseFlow, flowOrigin, pathMatches, expectedAccess, judgeAccess, roleSecrets, normalizeBaseUrl, resolveEnv, saveEnvConfig } from '../src/env/environments.mjs';
import { fingerprintOf, hasFingerprint, recordHeal, listHeals, decideHeals, rejectedTargets, describeTarget } from '../src/runner/heal.mjs';
import { buildPlaywrightLocatorCode } from '../src/runner/compiler.mjs';
import { runContext } from '../src/env/runContext.mjs';
import { varsPath } from '../src/data/vars.mjs';

const line = () => ensureFlowGraph({ steps: [
  { id: 'n1', action: 'goto', url: 'http://a.test/form' },
  { id: 'n2', action: 'fill', value: 'x', fieldName: 'Name', selectorSet: { cssSelector: '#name', domContext: { label: 'Name' } } },
  { id: 'n3', action: 'click', selectorSet: { textSelector: 'Save' } },
] });
const order = (f) => {
  const out = [];
  let id = f.entry;
  while (id && out.length < 50) { out.push(id); id = nextNodeId(f, id, true); }
  return out;
};

test('insert, update, move and delete steps', () => {
  let f = line();
  let r = editFlow(f, { op: 'insert', after: 'n2', step: { action: 'fill', target: 'label=Email', value: 'a@b.io' } });
  assert.equal(r.nodeId, 'n4');
  assert.deepEqual(order(r.flow), ['n1', 'n2', 'n4', 'n3']);
  const n4 = r.flow.steps.find((s) => s.id === 'n4');
  assert.equal(n4.label, 'Fill "Email"');
  assert.equal(n4.fieldName, 'Email');
  assert.equal(n4.data.kind, 'email');
  f = r.flow;
  r = editFlow(f, { op: 'insert', before: 'n1', step: { action: 'wait', timeout: 100 } });
  assert.equal(r.flow.entry, 'n5');
  f = r.flow;
  r = editFlow(f, { op: 'move', node: 'n5', after: 'n3' });
  assert.deepEqual(order(r.flow), ['n1', 'n2', 'n4', 'n3', 'n5']);
  f = r.flow;
  r = editFlow(f, { op: 'update', node: 'n3', changes: { target: { role: 'button', name: 'Save customer' } } });
  const n3 = r.flow.steps.find((s) => s.id === 'n3');
  assert.equal(n3.label, 'Click "Save customer"');
  assert.equal(n3.selectorHistory[0].selectorSet.textSelector, 'Save');
  f = r.flow;
  r = editFlow(f, { op: 'update', node: 'n3', changes: { label: 'Save the customer' } });
  f = r.flow;
  r = editFlow(f, { op: 'update', node: 'n3', changes: { target: 'text=Save' } });
  assert.equal(r.flow.steps.find((s) => s.id === 'n3').label, 'Save the customer', 'a typed label stays');
  f = r.flow;
  r = editFlow(f, { op: 'delete', node: 'n4' });
  assert.deepEqual(order(r.flow), ['n1', 'n2', 'n3', 'n5']);
  r = editFlow(r.flow, { op: 'delete', node: 'n1' });
  assert.equal(r.flow.entry, 'n2');
  assert.throws(() => editFlow(f, { op: 'update', node: 'n3', changes: { selectorSet: {} } }), /Cannot change selectorSet/);
  assert.throws(() => editFlow(f, { op: 'insert', after: 'n9', step: { action: 'click', target: 'text=x' } }), /No node "n9"/);
  assert.throws(() => editFlow(f, { op: 'insert', after: 'n2', step: { action: 'click' } }), /needs a target/);
  assert.throws(() => editFlow(f, { op: 'insert', after: 'n2', step: { action: 'fly' } }), /Unknown action/);
});

test('decisions: insert on a branch, delete keeping one branch, cut after a node', () => {
  const f = ensureFlowGraph({ steps: [
    { id: 'n1', action: 'click', selectorSet: { textSelector: 'Go' } },
    { id: 'n2', action: 'decision', condition: { type: 'text', value: 'Welcome' } },
    { id: 'n3', action: 'click', selectorSet: { textSelector: 'Yes' } },
    { id: 'n4', action: 'click', selectorSet: { textSelector: 'No' } },
    { id: 'n5', action: 'click', selectorSet: { textSelector: 'More' } },
  ], edges: [
    { source: 'n1', target: 'n2', kind: 'next' }, { source: 'n2', target: 'n3', kind: 'yes' }, { source: 'n2', target: 'n4', kind: 'no' }, { source: 'n4', target: 'n5', kind: 'next' },
  ] });
  assert.throws(() => editFlow(f, { op: 'insert', after: 'n2', step: { action: 'wait' } }), /which branch/);
  const ins = editFlow(f, { op: 'insert', after: 'n2', branch: 'no', step: { action: 'wait', timeout: 5 } });
  assert.equal(nextNodeId(ins.flow, 'n2', false), ins.nodeId);
  assert.throws(() => editFlow(f, { op: 'delete', node: 'n2' }), /which branch to keep/);
  const del = editFlow(f, { op: 'delete', node: 'n2', keep: 'yes' });
  assert.deepEqual(del.removed.sort(), ['n2', 'n4', 'n5']);
  assert.equal(nextNodeId(del.flow, 'n1'), 'n3');
  assert.throws(() => editFlow(f, { op: 'move', node: 'n2', after: 'n5' }), /cannot be moved/);
  const cut = cutAfter(f, 'n4');
  assert.deepEqual(cut.removed, ['n5']);
  assert.equal(cut.flow.steps.length, 4);
});

test('hand-typed targets: selectors for the resolver, healer and compiler', () => {
  assert.deepEqual(targetToSelectorSet('label=Email'), { target: 'label=Email', domContext: { label: 'Email' } });
  assert.deepEqual(targetToSelectorSet('role=button[name=Save]').ariaSelector, { role: 'button', name: 'Save' });
  assert.equal(targetToSelectorSet('#x .y').cssSelector, '#x .y');
  assert.equal(targetToSelectorSet('testid=save').primarySelector, '[data-testid="save"]');
  assert.equal(buildPlaywrightLocatorCode({ selectorSet: targetToSelectorSet('label=Email') }), 'page.getByLabel("Email")');
  assert.equal(buildPlaywrightLocatorCode({ selectorSet: targetToSelectorSet({ role: 'link', name: 'Home' }) }), 'page.getByRole("link", { name: "Home" })');
  const n = buildNode({ steps: [] }, { action: 'goto', value: 'http://x.test/' });
  assert.equal(n.url, 'http://x.test/');
});

test('environments: URLs move to the base URL', () => {
  assert.equal(normalizeBaseUrl('staging.acme.io/'), 'https://staging.acme.io');
  assert.equal(rebaseUrl('http://localhost:3000/a/b?x=1#h', 'http://localhost:3000', 'https://st.acme.io'), 'https://st.acme.io/a/b?x=1#h');
  assert.equal(rebaseUrl('https://cdn.other.io/x', 'http://localhost:3000', 'https://st.acme.io'), 'https://cdn.other.io/x');
  assert.equal(rebaseUrl('http://localhost:3000/a', 'http://localhost:3000', 'https://acme.io/app'), 'https://acme.io/app/a');
  const flow = { startUrl: 'http://localhost:3000/login', steps: [
    { id: 'n1', action: 'goto', url: 'http://localhost:3000/login' },
    { id: 'n2', action: 'click', page: { url: 'http://localhost:3000/login' }, result: { url: 'http://localhost:3000/home', observed: true } },
  ] };
  assert.equal(flowOrigin(flow), 'http://localhost:3000');
  const r = rebaseFlow(flow, 'https://st.acme.io');
  assert.equal(r.startUrl, 'https://st.acme.io/login');
  assert.equal(r.steps[1].result.url, 'https://st.acme.io/home');
  assert.equal(flow.steps[1].result.url, 'http://localhost:3000/home', 'the original is not changed');
  assert.equal(rebaseFlow(flow, 'http://localhost:3000'), flow);
  assert.deepEqual(roleSecrets({ 'admin.password': 'p', 'staff.password': 'q', x: 1 }, 'admin')['role.password'], 'p');
});

test('environment config, run context and per-environment variables', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'oas-env-'));
  try {
    assert.equal(resolveEnv(cwd, null), null);
    saveEnvConfig(cwd, { default: 'local', environments: { local: { baseUrl: 'http://localhost:3000' }, staging: { baseUrl: 'https://st.acme.io', vars: { k: 'v' } } }, roles: {} });
    assert.equal(resolveEnv(cwd, null).name, 'local');
    assert.throws(() => resolveEnv(cwd, 'prod'), /No environment "prod". Known: local, staging/);
    assert.match(fs.readFileSync(path.join(cwd, 'automation', '.gitignore'), 'utf8'), /\.auth\//);
    const rc = runContext(cwd, { env: 'staging' }, { startUrl: 'http://localhost:3000/x', role: 'admin' });
    assert.equal(rc.startUrl({ startUrl: 'http://localhost:3000/x' }), 'https://st.acme.io/x');
    assert.equal(rc.role, 'admin');
    assert.equal(rc.runOpts.varsEnv, 'staging');
    assert.deepEqual(rc.runOpts.vars, { k: 'v' });
    assert.equal(runContext(cwd, {}, null).runOpts.varsEnv, undefined, 'the default environment shares vars.json');
    assert.match(varsPath(cwd, 'staging'), /vars\.staging\.json$/);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('access: allow/deny lists and judging a page', () => {
  assert.ok(pathMatches('/admin', '/admin'));
  assert.ok(pathMatches('/admin/users', '/admin'));
  assert.ok(!pathMatches('/administrator', '/admin'));
  assert.ok(pathMatches('/reports/7/edit', '/reports/*/edit'));
  assert.equal(expectedAccess({ allow: ['/admin'], deny: ['/admin/billing'] }, '/admin/billing'), 'deny');
  assert.equal(expectedAccess({ allow: ['/admin'] }, '/admin/users'), 'allow');
  assert.equal(expectedAccess({ allow: ['/admin'] }, '/x'), null);
  assert.equal(judgeAccess({ requestedPath: '/admin', finalUrl: 'http://a/admin', status: 403, text: '' }).verdict, 'blocked');
  assert.equal(judgeAccess({ requestedPath: '/admin', finalUrl: 'http://a/login?next=/admin', status: 200, text: 'Sign in' }).why, 'sent to /login');
  assert.equal(judgeAccess({ requestedPath: '/admin', finalUrl: 'http://a/admin', status: 200, text: 'Sorry, you do not have access to this page' }).verdict, 'blocked');
  assert.equal(judgeAccess({ requestedPath: '/admin', finalUrl: 'http://a/admin', status: 200, text: 'Admin settings' }).verdict, 'allowed');
  assert.equal(judgeAccess({ requestedPath: '/x', finalUrl: 'http://a/x', status: 500, text: '' }).verdict, 'error');
});

test('fingerprints and the suggestions store', () => {
  const step = { id: 'n3', action: 'click', label: 'Click "Save customer"', selectorSet: { textSelector: 'Save customer', cssSelector: '#save', domContext: { tag: 'button', nearbyHeading: 'New customer' } } };
  const fp = fingerprintOf(step);
  assert.equal(fp.text, 'Save customer');
  assert.equal(fp.id, 'save');
  assert.ok(hasFingerprint(fp));
  assert.ok(!hasFingerprint(fingerprintOf({ action: 'click', selectorSet: { xpathSelector: '/html/body/div' } })));
  assert.equal(describeTarget({ domContext: { label: 'Email' } }, { action: 'fill' }), 'field "Email"');

  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'oas-heal-'));
  try {
    const flowFile = path.join(cwd, 'automation', 'features', 'c', 'reg', 'flow.json');
    fs.mkdirSync(path.dirname(flowFile), { recursive: true });
    const flow = { id: 'flow-reg', name: 'Register', steps: [step], edges: [] };
    fs.writeFileSync(flowFile, JSON.stringify(flow));
    const healing = { strategy: 'FINGERPRINT', confidence: 0.8, selectorSet: { cssSelector: 'form > div.actions > button', textSelector: 'Save', domContext: { tag: 'button' } }, described: 'button "Save"', matchedOn: ['text', 'tag'] };
    const h1 = recordHeal(cwd, { flow, flowPath: flowFile, step, healing, runId: 'r1' });
    const h2 = recordHeal(cwd, { flow, flowPath: flowFile, step, healing, runId: 'r2' });
    assert.equal(h1.id, h2.id);
    assert.equal(listHeals(cwd)[0].count, 2);
    assert.equal(listHeals(cwd, { flow: 'Register' }).length, 1);
    const { done } = decideHeals(cwd, [h1.id], 'accept', {});
    assert.equal(done[0].status, 'accepted');
    const saved = JSON.parse(fs.readFileSync(flowFile, 'utf8')).steps[0];
    assert.equal(saved.selectorSet.cssSelector, 'form > div.actions > button');
    assert.equal(saved.selectorSet.domContext.nearbyHeading, 'New customer', 'what is not new is kept');
    assert.equal(saved.selectorHistory[0].selectorSet.cssSelector, '#save');
    assert.ok(fs.readdirSync(path.dirname(flowFile)).some((f) => f.endsWith('.spec.ts')));
    const h3 = recordHeal(cwd, { flow, flowPath: flowFile, step: saved, healing: { ...healing, selectorSet: { cssSelector: '#other' } }, runId: 'r3' });
    decideHeals(cwd, [h3.id], 'reject', {});
    assert.deepEqual(rejectedTargets(cwd, 'flow-reg', 'n3'), ['#other']);
    assert.match(decideHeals(cwd, [h3.id], 'accept', {}).errors[0], /already rejected/);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
