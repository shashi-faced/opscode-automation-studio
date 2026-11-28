// End to end for 0.6.0: screenshot comparison, accessibility, speed limits, phones, other browsers,
// email codes and links from the test inbox, and API tests from recorded calls; in a real headless
// Chrome against the fixture site.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { startHarness, tool, CHROME } from './fixtures/harness.mjs';
import { engineInstalled } from '../src/env/devices.mjs';

const freePort = () => new Promise((resolve) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

test('E2E 0.6.0: screenshots, accessibility, speed, devices, email, API tests', { skip: !CHROME && 'no Chrome/Chromium installed' }, async (t) => {
  const h = await startHarness();
  const { site, ws, env } = h;
  const step = async (s) => { const r = await tool(env, ws, 'automation_step', s); assert.equal(r.ok, true, r.text); return r; };
  const run = (p) => tool(env, ws, 'automation_flow_run', { flow: 'Open dashboard', ...p });
  try {
    await t.test('record "Open dashboard"', async () => {
      assert.equal((await tool(env, ws, 'automation_record_start', { url: `${site.url}/dashboard`, flowName: 'Open dashboard', featureName: 'Home' })).ok, true);
      await step({ action: 'assert_text', value: 'Welcome back' });
      await step({ action: 'click', target: { role: 'button', name: 'New order' } });
      await step({ action: 'assert_text', value: 'Create order' });
      assert.equal((await tool(env, ws, 'automation_record_stop')).ok, true);
    });

    await t.test('screenshots: baselines, the same look (a changing time is masked), a change, approve', async () => {
      const first = await run({ visual: 'check' });
      assert.equal(first.ok, true, first.text);
      assert.ok(first.data.visual.length >= 2, JSON.stringify(first.data.visual));
      assert.ok(first.data.visual.every((v) => v.status === 'new'));
      await new Promise((r) => setTimeout(r, 1100)); // the dashboard's time changes
      const same = await run({ visual: 'check' });
      assert.ok(same.data.visual.every((v) => v.status === 'same'), JSON.stringify(same.data.visual));
      site.ui.banner = true;
      const changed = await run({ visual: 'check' });
      site.ui.banner = false;
      const dash = changed.data.visual.find((v) => v.status === 'changed');
      assert.ok(dash, JSON.stringify(changed.data.visual));
      assert.ok(fs.existsSync(path.join(ws, dash.diff)));
      assert.match(changed.text, /look different/);
      const issue = (await tool(env, ws, 'automation_issues', {})).data.issues.find((i) => i.category === 'visual-change');
      assert.ok(issue, 'a visual-change issue');
      const ap = await tool(env, ws, 'automation_visual_approve', { flow: 'Open dashboard', nodes: [dash.nodeId] });
      assert.equal(ap.ok, true, ap.text);
      assert.deepEqual(ap.data.closed, [issue.id]);
      site.ui.banner = true;
      const now = await run({ visual: 'check' });
      site.ui.banner = false;
      assert.equal(now.data.visual.find((v) => v.nodeId === dash.nodeId).status, 'same', 'the banner is the approved look now');
    });

    await t.test('accessibility: an image without alt text becomes an issue; fixed, it closes', async () => {
      const clean = await run({ a11y: true });
      assert.equal(clean.ok, true, clean.text);
      assert.ok(clean.data.a11y.length >= 2);
      assert.ok(clean.data.a11y.every((p) => !p.problems.length), JSON.stringify(clean.data.a11y));
      site.bugs.imageNoAlt = true;
      const bad = await run({ a11y: true });
      site.bugs.imageNoAlt = false;
      const p = bad.data.a11y.find((x) => x.problems.length);
      assert.ok(p && p.problems.some((x) => x.rule === 'image-alt'), JSON.stringify(bad.data.a11y));
      const issue = (await tool(env, ws, 'automation_issues', {})).data.issues.find((i) => i.category === 'accessibility');
      assert.match(issue.title, /dashboard/);
      await tool(env, ws, 'automation_issue_update', { id: issue.id, status: 'fixed' });
      const again = await run({ a11y: true });
      assert.ok(again.data.issues.closed.includes(issue.id), JSON.stringify(again.data.issues));
    });

    await t.test('speed: a page over its limit is an issue', async () => {
      const set = await tool(env, ws, 'automation_budgets', { page: '/dashboard', set: { loadMs: 700 } });
      assert.equal(set.ok, true, set.text);
      site.bugs.slowDashboard = 1200;
      const slow = await run({});
      site.bugs.slowDashboard = 0;
      assert.equal(slow.ok, true, 'a slow page is not a failed step');
      assert.ok(slow.data.speed?.some((x) => x.metric === 'loadMs' && x.value > 700), JSON.stringify(slow.data.speed));
      assert.match(slow.text, /Slow: /);
      const issue = (await tool(env, ws, 'automation_issues', {})).data.issues.find((i) => i.category === 'performance');
      assert.match(issue.title, /over the 700 ms limit/);
      const list = await tool(env, ws, 'automation_budgets', { flow: 'Open dashboard' });
      assert.match(list.text, /Page \/dashboard: loadMs 700/);
      assert.match(list.text, /load \d+ ms/);
    });

    await t.test('a phone: the page gets a phone screen and user agent, and its own screenshot baselines', async () => {
      const ph = await run({ device: 'phone', visual: 'check' });
      assert.equal(ph.ok, true, ph.text);
      assert.equal(ph.data.device, 'Pixel 7');
      assert.match(ph.text, /on Pixel 7/);
      assert.match(site.visits.filter((v) => v.path === '/dashboard').at(-1).ua, /Android/);
      assert.ok(ph.data.visual.every((v) => v.status === 'new'), 'phone baselines are separate');
      assert.ok(fs.existsSync(path.join(ws, 'automation', 'baselines', 'flow-open-dashboard', 'default', 'Pixel-7')));
      await run({});
      assert.doesNotMatch(site.visits.filter((v) => v.path === '/dashboard').at(-1).ua, /Android/, 'the desktop browser is put back');
      const tg = await tool(env, ws, 'automation_targets', {});
      assert.ok(tg.data.devices.some((d) => /Pixel 7/.test(d.label)));
    });

    await t.test('other browsers: a clear message when the engine is not installed', { skip: engineInstalled('firefox') && 'firefox installed (covered below)' }, async () => {
      const ff = await run({ browser: 'firefox' });
      assert.equal(ff.ok, false);
      assert.match(ff.text, /npx playwright install firefox/);
    });

    await t.test('in Firefox, when installed', { skip: !engineInstalled('firefox') && 'firefox not installed' }, async () => {
      const ff = await run({ browser: 'firefox' });
      assert.equal(ff.ok, true, ff.text);
      assert.match(site.visits.filter((v) => v.path === '/dashboard').at(-1).ua, /Firefox/);
    });

    await t.test('email: sign up with a code and a confirm link from the test inbox; replays use a new address', async () => {
      const port = await freePort();
      const st = await tool(env, ws, 'automation_inbox', { action: 'start', port });
      assert.equal(st.ok, true, st.text);
      site.mail.port = port;
      assert.equal((await tool(env, ws, 'automation_record_start', { url: `${site.url}/signup`, flowName: 'Sign up', featureName: 'Account' })).ok, true);
      await step({ action: 'fill', target: 'label=Email', value: 'new.user@acme.io' });
      await step({ action: 'click', target: 'text=Create account' });
      const code = await step({ action: 'email', extract: 'code', name: 'otp', subject: 'sign-up code' });
      assert.match(code.text, /otp = "\d{6}"/);
      await step({ action: 'fill', target: 'label=Code', value: '{{var:otp}}' });
      await step({ action: 'click', target: 'text=Verify' });
      await step({ action: 'assert_text', value: 'Code accepted' });
      await step({ action: 'email', extract: 'link', name: 'confirm.link' });
      await step({ action: 'assert_text', value: 'Email verified' });
      assert.equal((await tool(env, ws, 'automation_record_stop')).ok, true);
      const flow = (await tool(env, ws, 'automation_flow_get', { flow: 'Sign up' })).data;
      const emailNodes = flow.nodes.filter((n) => n.action === 'email');
      assert.equal(emailNodes.length, 2);
      const r = await tool(env, ws, 'automation_flow_run', { flow: 'Sign up' });
      assert.equal(r.ok, true, r.text);
      const typed = r.data.dataUsed.find((d) => /@/.test(d.value)).value;
      assert.notEqual(typed, 'new.user@acme.io');
      assert.equal(site.signups.get(typed)?.verified, true, `${typed} verified`);
      const list = await tool(env, ws, 'automation_inbox', { action: 'list', to: typed });
      assert.match(list.text, /Your sign-up code/);
    });

    await t.test('API tests: from the calls the notes page made; a renamed field is an api-contract issue', async () => {
      assert.equal((await tool(env, ws, 'automation_record_start', { url: `${site.url}/notes`, flowName: 'Add note', featureName: 'Notes' })).ok, true);
      await step({ action: 'fill', target: 'label=Title', value: 'Groceries list' });
      await step({ action: 'fill', target: 'label=Text', value: 'milk, eggs' });
      await step({ action: 'click', target: 'text=Save note' });
      await step({ action: 'assert_text', value: 'Saved note' });
      assert.equal((await tool(env, ws, 'automation_record_stop')).ok, true);
      const made = await tool(env, ws, 'automation_api_tests', { flow: 'Add note', action: 'create' });
      assert.equal(made.ok, true, made.text);
      const reqs = made.data.requests;
      assert.deepEqual(reqs.map((r) => r.method), ['POST', 'GET'], 'the save, then the read of what was saved');
      const post = reqs.find((r) => r.method === 'POST');
      const get = reqs.find((r) => r.method === 'GET');
      assert.ok(post && get, made.text);
      assert.match(get.url, /\/api\/notes\/\{\{res:r\d\.id\}\}$/);
      assert.equal(post.expect.status, 201);
      const before = site.notes.length;
      const ok = await tool(env, ws, 'automation_api_tests', { flow: 'Add note' });
      assert.equal(ok.ok, true, ok.text);
      assert.equal(site.notes.length, before + 1);
      assert.notEqual(site.notes.at(-1).title, 'Groceries list', 'new test data');
      site.bugs.notesApiShape = true;
      const bad = await tool(env, ws, 'automation_api_tests', { flow: 'Add note' });
      site.bugs.notesApiShape = false;
      assert.equal(bad.ok, false);
      assert.match(bad.text, /body\.title: missing/);
      const issue = (await tool(env, ws, 'automation_issues', {})).data.issues.find((i) => i.category === 'api-contract');
      assert.ok(issue, 'an api-contract issue');
    });
  } finally {
    await tool(env, ws, 'automation_inbox', { action: 'stop' }).catch(() => {});
    await h.close();
  }
});
