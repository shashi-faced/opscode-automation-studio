import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { headerFindings, cookieFindings, pageFindings, corsFinding, isLocal } from '../src/security/security.mjs';
import { percentile, callStats, loadProblems, runLoad } from '../src/load/load.mjs';
import { readHooks, saveHooks, hooksFor, runHooks, checkHook } from '../src/data/hooks.mjs';
import { adf } from '../src/issues/trackers.mjs';
import { pageMapText } from '../src/story/pageMap.mjs';
import { recordFinding, loadIssues } from '../src/issues/tracker.mjs';
import { runTool } from '../src/tools.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'oas-p10-'));
const serve = (handler) => new Promise((resolve) => { const s = http.createServer(handler); s.listen(0, '127.0.0.1', () => resolve({ s, url: `http://127.0.0.1:${s.address().port}` })); });
const body = (req) => new Promise((r) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => r(Buffer.concat(c).toString())); });

test('security rules: headers, cookies, the page, CORS', () => {
  const rules = (list) => list.map((f) => f.rule);
  assert.deepEqual(rules(headerFindings('https://shop.example.com/', { server: 'nginx/1.18.0' })), ['missing-csp', 'missing-frame-protection', 'missing-nosniff', 'missing-hsts', 'missing-referrer-policy', 'server-version']);
  assert.deepEqual(rules(headerFindings('http://localhost:3000/', {})), ['missing-csp', 'missing-frame-protection', 'missing-nosniff', 'missing-referrer-policy'], 'no HSTS rule over plain http');
  assert.deepEqual(headerFindings('https://a.example.com/', { 'content-security-policy': "default-src 'self'; frame-ancestors 'none'", 'x-content-type-options': 'nosniff', 'strict-transport-security': 'max-age=1', 'referrer-policy': 'no-referrer', server: 'nginx' }), []);
  assert.deepEqual(rules(headerFindings('http://x.test/', { 'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff', 'referrer-policy': 'x' }, { metaCsp: true })), []);
  assert.deepEqual(rules(cookieFindings('https://a.example.com/', [{ name: 'sid', secure: false, httpOnly: false, sameSite: 'Lax' }, { name: 'theme', secure: true, httpOnly: false, sameSite: 'None' }])), ['cookie-not-secure', 'cookie-not-httponly', 'cookie-samesite-none']);
  assert.deepEqual(rules(pageFindings('https://a.example.com/login?token=abc&x=1', { httpResources: ['http://cdn.test/a.js'], httpForms: ['http://a.example.com/post'], passwordFields: 1 })), ['mixed-content', 'insecure-form', 'secret-in-url']);
  assert.deepEqual(rules(pageFindings('http://shop.example.com/login', { passwordFields: 1 })), ['insecure-form']);
  assert.deepEqual(rules(pageFindings('http://localhost:3000/login', { passwordFields: 1 })), [], 'your own computer is fine over http');
  assert.equal(corsFinding({ 'access-control-allow-origin': '*', 'access-control-allow-credentials': 'true' }).rule, 'cors-any-origin');
  assert.equal(corsFinding({ 'access-control-allow-origin': 'https://app.example.com', 'access-control-allow-credentials': 'true' }), null);
  assert.ok(isLocal('http://127.0.0.1:8080/x') && isLocal('http://shop.test/') && !isLocal('https://shop.example.com'));
});

test('load test: numbers, limits, and a run against a server', async () => {
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 50), 5);
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95), 10);
  const st = callStats([{ ms: 100, ok: true }, { ms: 300, ok: true }, { ms: 200, ok: false, error: 'HTTP 500' }, { ms: 50, ok: false }]);
  assert.deepEqual([st.count, st.errors, st.unexpected, st.errorRate, st.p50, st.max, st.avg], [4, 1, 1, 25, 100, 300, 163]);
  assert.deepEqual(loadProblems(st, { maxErrorRate: 1, p95Ms: 250 }), ['25% errors (limit 1%)', '95% answered within 300 ms (limit 250 ms)']);
  let orders = 0;
  const { s, url } = await serve(async (req, res) => {
    if (req.url === '/api/items') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('[{"id":1}]'); }
    if (req.url === '/api/orders' && req.method === 'POST') { await body(req); orders++; await new Promise((r) => setTimeout(r, 120)); res.writeHead(orders % 4 === 0 ? 500 : 201, { 'content-type': 'application/json' }); return res.end('{"id":7}'); }
    res.writeHead(404); res.end();
  });
  const cwd = tmp();
  try {
    const flow = { id: 'shop', name: 'Shop', startUrl: `${url}/`, steps: [
      { id: 'n1', action: 'goto', url: `${url}/`, apiCalls: [{ method: 'GET', url: `${url}/api/items`, pattern: '/api/items', status: 200, at: 1, response: { schema: { type: 'array' } } }] },
      { id: 'n2', action: 'click', requests: [{ method: 'POST', url: `${url}/api/orders`, pattern: '/api/orders', status: 201, at: 2, body: '{"qty":1}', contentType: 'application/json' }] },
    ] };
    const r = await runLoad(cwd, flow, { users: 3, durationSec: 2, rampUpSec: 0, thinkMs: 0, p95Ms: 100 });
    const items = r.calls.find((c) => c.name === 'GET /api/items');
    const ord = r.calls.find((c) => c.name === 'POST /api/orders');
    assert.ok(items.count >= 6, JSON.stringify(items));
    assert.equal(items.problems.length, 0);
    assert.ok(ord.errors > 0, 'every 4th order fails');
    assert.ok(ord.problems.some((p) => /errors/.test(p)) && ord.problems.some((p) => /95%/.test(p)), JSON.stringify(ord.problems));
    assert.equal(r.ok, false);
    assert.ok(r.timeline.length >= 2);
    assert.ok(loadIssues(cwd).issues.some((i) => i.category === 'performance' && /POST \/api\/orders under 3 users/.test(i.title)));
    const reads = await runLoad(cwd, flow, { users: 2, durationSec: 1, readsOnly: true, thinkMs: 0 });
    assert.deepEqual(reads.calls.map((c) => c.name), ['GET /api/items']);
    await assert.rejects(() => runLoad(cwd, { ...flow, startUrl: 'https://shop.example.com/', steps: [{ id: 'n1', apiCalls: [{ method: 'GET', url: 'https://shop.example.com/api/items', pattern: '/api/items' }] }] }, { users: 50 }), /Run again with confirm: true/);
  } finally {
    s.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('test data hooks: commands and requests, before stops, after cleans up', async () => {
  const seen = [];
  const { s, url } = await serve(async (req, res) => { seen.push({ path: req.url, key: req.headers['x-key'], body: await body(req) }); res.writeHead(req.url === '/test/fail' ? 500 : 204); res.end(); });
  const cwd = tmp();
  try {
    fs.mkdirSync(path.join(cwd, 'automation'), { recursive: true });
    fs.writeFileSync(path.join(cwd, 'automation', '.secrets.json'), '{"reset.key":"k9"}');
    saveHooks(cwd, {
      beforeAll: [{ name: 'Reset', request: { method: 'POST', url: '/test/reset', headers: { 'x-key': '{{secret:reset.key}}' }, body: { all: true } } }],
      beforeEach: [{ name: 'Mark', command: 'echo "$AUTOMATION_STAGE $AUTOMATION_FLOW" >> hooks.log' }],
      flows: { checkout: { beforeEach: [{ command: 'echo own >> hooks.log' }] } },
    });
    const cfg = readHooks(cwd);
    assert.equal(hooksFor(cfg, 'beforeEach', { id: 'checkout', name: 'Checkout' }).length, 2);
    assert.equal(hooksFor(cfg, 'beforeEach', { id: 'x', name: 'Other' }).length, 1);
    assert.equal(hooksFor(cfg, 'beforeAll', { id: 'checkout' }).length, 1, 'flows have no own beforeAll');
    const a = await runHooks(cwd, 'beforeAll', { baseUrl: url });
    assert.equal(a.ok, true, JSON.stringify(a));
    assert.deepEqual(seen[0], { path: '/test/reset', key: 'k9', body: '{"all":true}' });
    const b = await runHooks(cwd, 'beforeEach', { flow: { id: 'checkout', name: 'Checkout' } });
    assert.equal(b.ok, true);
    assert.equal(fs.readFileSync(path.join(cwd, 'hooks.log'), 'utf8'), 'beforeEach Checkout\nown\n');
    saveHooks(cwd, { beforeEach: [{ name: 'Broken', command: 'echo nope >&2; exit 3' }, { name: 'Never', command: 'echo x >> never.log' }], afterEach: [{ name: 'A', request: { url: '/test/fail' } }, { name: 'B', command: 'echo b >> after.log' }] });
    const c = await runHooks(cwd, 'beforeEach', {});
    assert.equal(c.ok, false);
    assert.equal(c.results.length, 1, 'a failed before hook stops');
    assert.match(c.results[0].error, /Command failed/);
    assert.match(c.results[0].output, /nope/);
    assert.equal(fs.existsSync(path.join(cwd, 'never.log')), false);
    const d = await runHooks(cwd, 'afterEach', { baseUrl: url });
    assert.deepEqual(d.results.map((x) => x.ok), [false, true], 'after hooks all run');
    assert.match(d.results[0].error, /answered 500/);
    assert.throws(() => checkHook({ name: 'x' }), /command" or "request/);
  } finally {
    s.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('Jira and Linear: set up, send an issue, sync it back', async () => {
  const calls = [];
  let jiraDone = false;
  let linearState = 'started';
  const { s, url } = await serve(async (req, res) => {
    const b = await body(req);
    calls.push({ method: req.method, path: req.url, auth: req.headers.authorization, body: b ? JSON.parse(b) : null });
    res.setHeader('content-type', 'application/json');
    if (req.url === '/rest/api/3/issue' && req.method === 'POST') { res.writeHead(201); return res.end('{"id":"10001","key":"SHOP-7"}'); }
    if (req.url.startsWith('/rest/api/3/issue/SHOP-7')) return res.end(JSON.stringify({ fields: { status: { statusCategory: { key: jiraDone ? 'done' : 'indeterminate' } }, resolution: jiraDone ? { name: 'Done' } : null } }));
    if (req.url === '/graphql') {
      const q = JSON.parse(b);
      if (/issueCreate/.test(q.query)) return res.end(JSON.stringify({ data: { issueCreate: { success: true, issue: { id: 'lin-1', identifier: 'ENG-12', url: 'https://linear.app/x/issue/ENG-12' } } } }));
      return res.end(JSON.stringify({ data: { issue: { state: { type: linearState, name: linearState } } } }));
    }
    res.writeHead(404); res.end('{}');
  });
  const cwd = tmp();
  try {
    const flow = { id: 'checkout', name: 'Checkout' };
    const a = recordFinding(cwd, flow, { nodeId: 'n3', label: 'Pay', category: 'server-error', key: 'k1', severity: 'high', title: 'Pay fails', error: 'POST /api/pay -> 500', runId: 'r1', reproduce: 'automation_flow_run { flow: "Checkout" }' });
    const b = recordFinding(cwd, flow, { nodeId: 'n4', label: 'Thanks', category: 'wrong-result', key: 'k2', severity: 'medium', title: 'No thanks page', error: 'x', runId: 'r1' });
    assert.equal((await runTool('automation_issue_export', { id: a.id, to: 'jira' }, { cwd })).ok, false, 'not set up yet');
    const setJ = await runTool('automation_trackers', { action: 'set', system: 'jira', baseUrl: `${url}/`, email: 'qa@acme.io', project: 'SHOP', token: 'tok' }, { cwd });
    assert.equal(setJ.ok, true, setJ.text);
    assert.doesNotMatch(fs.readFileSync(path.join(cwd, 'automation', 'trackers.json'), 'utf8'), /tok/, 'the token is a secret');
    assert.equal((await runTool('automation_trackers', { action: 'set', system: 'linear', teamId: 'team-1', apiKey: 'lin_key', apiUrl: `${url}/graphql` }, { cwd })).ok, true);
    const ej = await runTool('automation_issue_export', { id: a.id, to: 'jira' }, { cwd });
    assert.equal(ej.ok, true, ej.text);
    assert.match(ej.text, /SHOP-7 http:\/\/127\.0\.0\.1:\d+\/browse\/SHOP-7/);
    const jc = calls.find((c) => c.path === '/rest/api/3/issue');
    assert.equal(jc.auth, `Basic ${Buffer.from('qa@acme.io:tok').toString('base64')}`);
    assert.equal(jc.body.fields.project.key, 'SHOP');
    assert.equal(jc.body.fields.summary, '[Automation] Pay fails');
    assert.equal(jc.body.fields.description.type, 'doc');
    assert.equal(jc.body.fields.priority.name, 'High');
    const el = await runTool('automation_issue_export', { id: b.id, to: 'linear' }, { cwd });
    assert.match(el.text, /ENG-12/);
    const lc = calls.find((c) => c.path === '/graphql');
    assert.equal(lc.auth, 'lin_key');
    assert.equal(lc.body.variables.input.teamId, 'team-1');
    assert.equal(lc.body.variables.input.priority, 3);
    // done in Jira, cancelled in Linear
    jiraDone = true;
    linearState = 'canceled';
    const sync = await runTool('automation_issue_sync', {}, { cwd });
    assert.equal(sync.ok, true, sync.text);
    const st = loadIssues(cwd).issues;
    assert.equal(st.find((i) => i.id === a.id).status, 'fixed');
    assert.equal(st.find((i) => i.id === b.id).status, 'wont_fix');
    // reopened in Jira
    jiraDone = false;
    await runTool('automation_issue_sync', {}, { cwd });
    assert.equal(loadIssues(cwd).issues.find((i) => i.id === a.id).status, 'open');
    assert.deepEqual(adf('a\n\nb').content.length, 2);
  } finally {
    s.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('page map text', () => {
  const t = pageMapText({ url: 'http://a.test/c', title: 'Checkout', headings: ['Checkout'], forms: [{ name: '', submit: 'Pay now', fields: [{ label: 'Card name', type: 'text', required: true, target: 'label=Card name' }, { label: 'Plan', type: 'select', options: ['Basic', 'Pro'], target: '#plan' }] }], buttons: [{ name: 'Pay now', target: 'role=button[name="Pay now"]' }], links: [{ text: 'Help', target: 'text=Help' }], tables: [], messages: [] });
  assert.match(t, /Form  \(submit: Pay now\):\n  - Card name \[text, required\] → target label=Card name\n  - Plan \[select\] options: Basic, Pro → target #plan/);
  assert.match(t, /Buttons: "Pay now"/);
});
