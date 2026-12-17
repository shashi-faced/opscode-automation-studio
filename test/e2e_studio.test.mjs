// End to end for 0.5.0: environments, self-healing steps (suggest, accept, reject, auto by default), editing flow
// steps and recording again from a node, and user roles with an access check, in a real headless
// Chrome against the fixture site.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startHarness, tool, CHROME } from './fixtures/harness.mjs';
import { startFixtureSite } from './fixtures/site.mjs';

test('E2E 0.5.0: environments, self-healing, flow editing, roles', { skip: !CHROME && 'no Chrome/Chromium installed' }, async (t) => {
  const h = await startHarness();
  const { site, ws, env } = h;
  const staging = await startFixtureSite();
  const step = async (s) => { const r = await tool(env, ws, 'automation_step', s); assert.equal(r.ok, true, r.text); return r; };
  const flowJson = () => JSON.parse(fs.readFileSync(path.join(ws, 'automation', 'features', 'customers', 'register-customer', 'flow.json'), 'utf8'));
  try {
    await t.test('record "Register customer"', async () => {
      assert.equal((await tool(env, ws, 'automation_record_start', { url: `${site.url}/customers/new`, flowName: 'Register customer', featureName: 'Customers' })).ok, true);
      await step({ action: 'fill', target: 'label=Full name', value: 'Asha Rao' });
      await step({ action: 'fill', target: 'label=Email', value: 'asha@acme.io' });
      await step({ action: 'fill', target: 'label=Mobile', value: '9876543210' });
      await step({ action: 'fill', target: 'label=Company', value: 'Acme Pvt Ltd' });
      await step({ action: 'click', target: 'text=Save customer' });
      await step({ action: 'assert_text', value: 'Asha Rao' });
      assert.equal((await tool(env, ws, 'automation_record_stop')).ok, true);
    });

    await t.test('run on another environment: the same flow creates the customer on staging', async () => {
      const set = await tool(env, ws, 'automation_environments', { action: 'set', name: 'local', baseUrl: site.url });
      assert.equal(set.ok, true, set.text);
      assert.equal((await tool(env, ws, 'automation_environments', { action: 'set', name: 'staging', baseUrl: staging.url })).ok, true);
      const before = site.customers.length;
      const run = await tool(env, ws, 'automation_flow_run', { flow: 'Register customer', env: 'staging' });
      assert.equal(run.ok, true, run.text);
      assert.match(run.text, /on staging/);
      assert.equal(staging.customers.length, 1);
      assert.equal(site.customers.length, before);
      assert.equal((await tool(env, ws, 'automation_flow_run', { flow: 'Register customer' })).ok, true, 'the default environment is local');
      assert.equal(site.customers.length, before + 1);
      assert.match(await tool(env, ws, 'automation_flow_run', { flow: 'Register customer', env: 'prod' }).then((r) => r.text), /No environment "prod"/);
    });

    await t.test('a redesigned form heals: the run passes and suggests the new targets', async () => {
      site.ui.redesign = true;
      const strict = await tool(env, ws, 'automation_flow_run', { flow: 'Register customer', healing: 'off' });
      assert.equal(strict.ok, false, 'with healing off the changed form fails');
      const run = await tool(env, ws, 'automation_flow_run', { flow: 'Register customer', healing: 'suggest' });
      assert.equal(run.ok, true, run.text);
      const heals = run.data.heals || [];
      assert.ok(heals.length >= 4, JSON.stringify(heals));
      for (const [from, to] of [['Full name', 'Name'], ['Email', 'Email address'], ['Mobile', 'Mobile number'], ['Company', 'Company name']]) {
        assert.ok(heals.some((x) => x.from === `field "${from}"` && x.to === `field "${to}"`), `${from} → ${to} in ${JSON.stringify(heals)}`);
      }
      assert.match(run.text, /Self-healed \d+ step/);
      assert.ok(site.customers.some((c) => /\d{10}/.test(c.phone) && c.email !== 'asha@acme.io'));
      const list = await tool(env, ws, 'automation_heals', { flow: 'Register customer' });
      assert.equal(list.data.heals.length, heals.length);
    });

    await t.test('accepting writes the new targets: the next run needs no healing', async () => {
      const acc = await tool(env, ws, 'automation_heal_apply', { flow: 'Register customer', all: true });
      assert.equal(acc.ok, true, acc.text);
      const n = flowJson().steps.find((s) => s.selectorSet?.domContext?.label === 'Mobile number');
      assert.ok(n && n.selectorHistory?.length, 'the mobile step uses the new field');
      assert.equal(n.selectorSet.cssSelector, '#cf-mobile');
      const run = await tool(env, ws, 'automation_flow_run', { flow: 'Register customer', healing: 'off' });
      assert.equal(run.ok, true, run.text);
      assert.equal(run.data.heals, undefined);
    });

    await t.test('the default (auto) writes each fix into the flow: the next strict run passes', async () => {
      const file = path.join(ws, 'automation', 'features', 'customers', 'register-customer', 'flow.json');
      const before = fs.readFileSync(file, 'utf8');
      site.ui.redesign = false; // the old form again: the steps now point at the redesigned one
      const run = await tool(env, ws, 'automation_flow_run', { flow: 'Register customer' });
      assert.equal(run.ok, true, run.text);
      assert.ok((run.data.heals || []).length >= 4, JSON.stringify(run.data.heals));
      assert.ok(run.data.heals.every((h) => h.applied === true), 'every fix written into the flow');
      const strict = await tool(env, ws, 'automation_flow_run', { flow: 'Register customer', healing: 'off' });
      assert.equal(strict.ok, true, strict.text);
      fs.writeFileSync(file, before); // back to the redesigned targets for the next test
    });

    await t.test('a rejected match is not used again: the step fails instead', async () => {
      site.ui.redesign = false;
      const run = await tool(env, ws, 'automation_flow_run', { flow: 'Register customer', healing: 'suggest' });
      assert.equal(run.ok, true, run.text);
      const company = run.data.heals.find((x) => /Company/.test(x.label));
      assert.equal((await tool(env, ws, 'automation_heal_apply', { ids: [company.id], action: 'reject' })).ok, true);
      const again = await tool(env, ws, 'automation_flow_run', { flow: 'Register customer', healing: 'suggest' });
      assert.equal(again.ok, false);
      const failed = again.data.results.find((r) => r.status === 'failed');
      assert.equal(failed.nodeId, company.nodeId);
      assert.match(failed.error, /rejected as the wrong element/);
      // the old form is back for good: accept the others' way back by recording targets again below
      await tool(env, ws, 'automation_heal_apply', { flow: 'Register customer', all: true });
    });

    await t.test('edit steps in the flow: insert, change, move, delete; then record again from a node', async () => {
      const f = flowJson();
      const company = f.steps.find((s) => /Company/.test(s.label));
      const ed = await tool(env, ws, 'automation_flow_edit', { flow: 'Register customer', edits: [
        { op: 'update', node: company.id, changes: { target: 'label=Company' } },
        { op: 'insert', after: f.entry, step: { action: 'assert_text', value: 'New customer' } },
      ] });
      assert.equal(ed.ok, true, ed.text);
      const added = ed.data.touched[1];
      const mv = await tool(env, ws, 'automation_flow_edit', { flow: 'Register customer', op: 'move', node: added, before: f.entry });
      assert.equal(mv.ok, true, mv.text);
      assert.equal(mv.data.entry, added);
      assert.equal((await tool(env, ws, 'automation_flow_run', { flow: 'Register customer' })).ok, true);
      assert.equal((await tool(env, ws, 'automation_flow_edit', { flow: 'Register customer', op: 'delete', node: added })).ok, true);
      const run = await tool(env, ws, 'automation_flow_run', { flow: 'Register customer', healing: 'off' });
      assert.equal(run.ok, true, run.text);

      // record again from the Company field: replays up to it, then the new steps replace the old ones
      const rec = await tool(env, ws, 'automation_record_start', { branchOf: { flow: 'Register customer', node: company.id, replace: true } });
      assert.equal(rec.ok, true, rec.text);
      assert.match(rec.text, /again from/);
      await step({ action: 'click', target: 'text=Save customer' });
      await step({ action: 'assert_text', value: 'Customers' });
      const stop = await tool(env, ws, 'automation_record_stop');
      assert.equal(stop.ok, true, stop.text);
      const g = flowJson();
      const order = [];
      for (let id = g.entry; id && order.length < 20;) { order.push(g.steps.find((s) => s.id === id)); id = g.edges.find((e) => e.source === id)?.target; }
      assert.deepEqual(order.slice(-2).map((s) => s.action), ['click', 'assert_text']);
      assert.equal(order[order.length - 1].value, 'Customers');
      assert.equal(g.steps.length, order.length, 'the old steps after the node are gone');
      assert.equal((await tool(env, ws, 'automation_flow_run', { flow: 'Register customer' })).ok, true);
    });

    await t.test('roles: one sign-in flow for every role, saved sign-ins, and runs as a role', async () => {
      assert.equal((await tool(env, ws, 'automation_record_start', { url: `${site.url}/login`, flowName: 'Sign in', featureName: 'Account' })).ok, true);
      await step({ action: 'fill', target: 'label=Email', value: 'admin@acme.io' });
      await step({ action: 'fill', target: 'label=Password', value: 'secret' });
      await step({ action: 'click', target: 'testid=login-submit' });
      assert.equal((await tool(env, ws, 'automation_record_stop')).ok, true);
      assert.equal((await tool(env, ws, 'automation_record_start', { url: `${site.url}/account`, flowName: 'Open account', featureName: 'Account' })).ok, true);
      await step({ action: 'assert_text', value: 'Signed in as' });
      assert.equal((await tool(env, ws, 'automation_record_stop')).ok, true);

      const admin = await tool(env, ws, 'automation_roles', { action: 'set', role: 'admin', signIn: 'Sign in', vars: { 'role.email': 'admin@acme.io' }, allow: ['/admin'] });
      assert.equal(admin.ok, true, admin.text);
      assert.match(admin.text, /saved as "admin.password"/);
      const staff = await tool(env, ws, 'automation_roles', { action: 'set', role: 'staff', signIn: 'Sign in', vars: { 'role.email': 'staff@acme.io' }, deny: ['/admin'] });
      assert.equal(staff.data.needsPassword, true);
      const secretsFile = path.join(ws, 'automation', '.secrets.json');
      fs.writeFileSync(secretsFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(secretsFile, 'utf8')), 'staff.password': 'staffpw' }));

      const asStaff = await tool(env, ws, 'automation_flow_run', { flow: 'Open account', role: 'staff' });
      assert.equal(asStaff.ok, true, asStaff.text);
      assert.match(asStaff.text, /Signed in as staff: signed-in/);
      assert.equal(site.visits.at(-1).email, 'staff@acme.io');
      const again = await tool(env, ws, 'automation_flow_run', { flow: 'Open account', role: 'staff' });
      assert.match(again.text, /saved sign-in/);
      assert.ok(fs.existsSync(path.join(ws, 'automation', '.auth', 'local-staff.json')));
      assert.equal((await tool(env, ws, 'automation_roles', { action: 'assign', flow: 'Open account', role: 'admin' })).ok, true);
      assert.equal((await tool(env, ws, 'automation_flow_run', { flow: 'Open account' })).ok, true);
      assert.equal(site.visits.at(-1).email, 'admin@acme.io');
      const guest = await tool(env, ws, 'automation_flow_run', { flow: 'Open account', role: 'guest' });
      assert.equal(guest.ok, false, 'signed out, the account page sends to sign-in');
      // a saved sign-in the server forgot: the run signs in again and passes
      site.sessions.clear();
      const expired = await tool(env, ws, 'automation_flow_run', { flow: 'Open account', role: 'staff' });
      assert.equal(expired.ok, true, expired.text);
      assert.match(expired.text, /signed in again/);
    });

    await t.test('access check: who can open what, and an access-control issue', async () => {
      const ok = await tool(env, ws, 'automation_access_check', { pages: ['/admin', '/account'] });
      assert.equal(ok.ok, true, ok.text);
      const v = (role, p) => ok.data.rows.find((r) => r.role === role && r.path === p).verdict;
      assert.equal(v('admin', '/admin'), 'allowed');
      assert.equal(v('staff', '/admin'), 'blocked');
      assert.equal(v('guest', '/admin'), 'blocked');
      assert.equal(v('staff', '/account'), 'allowed');
      site.bugs.adminOpen = true;
      const bad = await tool(env, ws, 'automation_access_check', { roles: ['staff'], pages: ['/admin'] });
      site.bugs.adminOpen = false;
      assert.equal(bad.ok, false);
      const issue = await tool(env, ws, 'automation_issues', { id: bad.data.issues[0].id });
      assert.equal(issue.data.category, 'access-control');
      assert.equal(issue.data.severity, 'high');
      assert.match(issue.data.title, /staff can open \/admin/);
    });
  } finally {
    await staging.close();
    await h.close();
  }
});
