// End to end for 0.10.0 in a real headless Chrome: security checks of a flow's pages and of a URL,
// a recording (and a Playwright trace) of a failed run in its report, test data hooks around runs,
// a load test of a flow's calls, and the page map.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startHarness, tool, CHROME } from './fixtures/harness.mjs';

test('E2E 0.10.0: security, recordings, test data hooks, load test, page map', { skip: !CHROME && 'no Chrome/Chromium installed' }, async (t) => {
  const h = await startHarness();
  const { site, ws, env } = h;
  const step = async (s) => { const r = await tool(env, ws, 'automation_step', s); assert.equal(r.ok, true, r.text); return r; };
  try {
    await t.test('record paying for the cart', async () => {
      assert.equal((await tool(env, ws, 'automation_record_start', { url: `${site.url}/checkout`, flowName: 'Pay for cart', featureName: 'Checkout' })).ok, true);
      await step({ action: 'assert_text', value: 'Desk Lamp' });
      await step({ action: 'click', target: { role: 'button', name: 'Pay now' } });
      await step({ action: 'assert_text', value: 'Thank you for your order' });
      assert.equal((await tool(env, ws, 'automation_record_stop')).ok, true);
    });

    await t.test('security: the pages of a flow, then with the headers fixed; a token in a URL', async () => {
      const r = await tool(env, ws, 'automation_security', { flow: 'Pay for cart' });
      assert.equal(r.ok, false, r.text);
      const rules = r.data.security.findings.map((f) => f.rule).sort();
      assert.deepEqual(rules, ['missing-csp', 'missing-frame-protection', 'missing-nosniff', 'missing-referrer-policy', 'server-version']);
      assert.match(r.text, /X-Powered-By: Express/);
      const issues = (await tool(env, ws, 'automation_issues', {})).data.issues.filter((i) => i.category === 'security');
      assert.equal(issues.length, 5, 'one issue per rule for the site');
      site.ui.secureHeaders = true;
      const fixed = await tool(env, ws, 'automation_security', { flow: 'Pay for cart' });
      site.ui.secureHeaders = false;
      assert.equal(fixed.ok, true, fixed.text);
      const u = await tool(env, ws, 'automation_security', { url: `${site.url}/checkout?access_token=abc123` });
      assert.match(u.text, /HIGH A password or token is in the address/);
    });

    await t.test('a failed run keeps a recording and a trace; the report plays it', async () => {
      site.products[0].name = 'Table Lamp';
      const r = await tool(env, ws, 'automation_flow_run', { flow: 'Pay for cart', trace: 'always' });
      site.products[0].name = 'Desk Lamp';
      assert.equal(r.ok, false);
      assert.ok(r.data.recording?.frames >= 1, JSON.stringify(r.data.recording));
      const runDir = path.join(ws, 'automation', 'runs', r.data.runId);
      assert.ok(fs.existsSync(path.join(runDir, 'recording', 'recording.json')));
      assert.ok(fs.existsSync(path.join(runDir, 'recording', 'trace.zip')), 'trace kept');
      const html = fs.readFileSync(path.join(ws, r.data.report), 'utf8');
      assert.match(html, /<h3>Recording/);
      assert.match(html, /trace\.zip/);
      const ok = await tool(env, ws, 'automation_flow_run', { flow: 'Pay for cart' });
      assert.equal(ok.ok, true, ok.text);
      assert.equal(ok.data.recording, undefined, 'a passing run keeps no recording');
      assert.equal(fs.existsSync(path.join(ws, 'automation', 'runs', ok.data.runId, 'recording')), false);
    });

    await t.test('test data hooks: reset before, a note after; a failing setup stops the run', async () => {
      fs.writeFileSync(path.join(ws, 'automation', '.secrets.json'), JSON.stringify({ 'reset.key': 'k123' }));
      assert.equal((await tool(env, ws, 'automation_hooks', { action: 'add', stage: 'beforeAll', hook: { name: 'Reset the shop', request: { method: 'POST', url: '/test/reset', headers: { 'x-reset-key': '{{secret:reset.key}}' }, body: { cart: 'default' } } } })).ok, true);
      assert.equal((await tool(env, ws, 'automation_hooks', { action: 'add', stage: 'afterEach', flow: 'Pay for cart', hook: { name: 'Note', command: 'echo "$AUTOMATION_FLOW $AUTOMATION_RUN_ID" >> after.log' } })).ok, true);
      const r = await tool(env, ws, 'automation_flow_run', { flow: 'Pay for cart', times: 2 });
      assert.equal(r.ok, true, r.text);
      assert.deepEqual(site.resets, ['{"cart":"default"}'], 'before all: once');
      assert.equal(fs.readFileSync(path.join(ws, 'after.log'), 'utf8').trim().split('\n').length, 2, 'after each: every run');
      const list = await tool(env, ws, 'automation_hooks', {});
      assert.match(list.text, /beforeAll: Reset the shop \(POST \/test\/reset\)/);
      fs.writeFileSync(path.join(ws, 'automation', '.secrets.json'), JSON.stringify({ 'reset.key': 'wrong' }));
      const bad = await tool(env, ws, 'automation_flow_run', { flow: 'Pay for cart' });
      assert.equal(bad.ok, false);
      assert.match(bad.text, /Setup failed, the flow did not run\. Before all: ✗ Reset the shop \(POST .*answered 403\)/);
      const batch = await tool(env, ws, 'automation_batch_run', {});
      assert.match(batch.text, /setup failed, no flow ran/);
      assert.equal((await tool(env, ws, 'automation_hooks', { action: 'remove', stage: 'beforeAll', index: 0 })).ok, true);
    });

    await t.test('load test of the flow\'s calls; a slow cart over the limit', async () => {
      const r = await tool(env, ws, 'automation_load', { flow: 'Pay for cart', users: 4, durationSec: 3, rampUpSec: 1, thinkMs: 50 });
      assert.equal(r.ok, true, r.text);
      assert.deepEqual(r.data.calls.map((c) => c.name).sort(), ['GET /api/cart', 'POST /api/pay']);
      assert.ok(r.data.calls.every((c) => c.count > 3 && c.errors === 0), r.text);
      assert.ok(r.data.total.rps > 1);
      site.bugs.cartDelayMs = 250;
      const slow = await tool(env, ws, 'automation_load', { flow: 'Pay for cart', users: 3, durationSec: 2, thinkMs: 0, p95Ms: 150, readsOnly: true });
      site.bugs.cartDelayMs = 0;
      assert.equal(slow.ok, false);
      assert.match(slow.text, /✗ GET \/api\/cart: .*95% answered within \d+ ms \(limit 150 ms\)/);
      assert.ok(fs.existsSync(path.join(ws, 'automation', 'load')));
    });

    await t.test('page map: what a page offers, with targets', async () => {
      const m = await tool(env, ws, 'automation_page_map', { url: `${site.url}/customers/new` });
      assert.equal(m.ok, true, m.text);
      assert.deepEqual(m.data.forms[0].fields.map((f) => f.target), ['label=Full name', 'label=Email', 'label=Mobile', 'label=Company']);
      assert.equal(m.data.forms[0].submit, 'Save customer');
      assert.ok(m.data.buttons.some((b) => b.target === 'role=button[name="Save customer"]'));
      assert.match(m.text, /- Email \[email\] → target label=Email/);
    });
  } finally {
    await h.close();
  }
});
