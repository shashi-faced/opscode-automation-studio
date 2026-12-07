// End to end for 0.11.0 in a real headless Chrome: a flow recorded as staff where an admin
// approves the quote (switch_user), replayed with both users signed in at once; the invoice PDF it
// downloads is read and checked; flows joined into a multi-user flow; CSV / Excel / blob downloads;
// and test strength with a run (sabotage, suggested checks, fix).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startHarness, tool, CHROME } from './fixtures/harness.mjs';

test('E2E 0.11.0: two users in one test, downloaded files, test strength', { skip: !CHROME && 'no Chrome/Chromium installed' }, async (t) => {
  const h = await startHarness();
  const { site, ws, env } = h;
  const step = async (s) => { const r = await tool(env, ws, 'automation_step', s); assert.equal(r.ok, true, r.text); return r; };
  const flowOf = (name) => {
    const proj = JSON.parse(fs.readFileSync(path.join(ws, 'automation', 'project.json'), 'utf8'));
    const fl = proj.features.flatMap((f) => f.flows).find((x) => x.name === name);
    return JSON.parse(fs.readFileSync(path.join(ws, fl.flowPath), 'utf8'));
  };
  try {
    await t.test('roles: staff and admin sign in with one flow', async () => {
      assert.equal((await tool(env, ws, 'automation_record_start', { url: `${site.url}/login`, flowName: 'Sign in', featureName: 'Account' })).ok, true);
      await step({ action: 'fill', target: 'label=Email', value: 'admin@acme.io' });
      await step({ action: 'fill', target: 'label=Password', value: 'secret' });
      await step({ action: 'click', target: 'testid=login-submit' });
      assert.equal((await tool(env, ws, 'automation_record_stop')).ok, true);
      assert.equal((await tool(env, ws, 'automation_roles', { action: 'set', role: 'admin', signIn: 'Sign in', vars: { 'role.email': 'admin@acme.io' } })).ok, true);
      assert.equal((await tool(env, ws, 'automation_roles', { action: 'set', role: 'staff', signIn: 'Sign in', vars: { 'role.email': 'staff@acme.io' } })).ok, true);
      const secretsFile = path.join(ws, 'automation', '.secrets.json');
      fs.writeFileSync(secretsFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(secretsFile, 'utf8')), 'staff.password': 'staffpw' }));
    });

    await t.test('record as staff; an admin approves; staff download the invoice', async () => {
      const r = await tool(env, ws, 'automation_record_start', { url: `${site.url}/quotes/new`, flowName: 'Quote approval', featureName: 'Quotes', role: 'staff' });
      assert.equal(r.ok, true, r.text);
      await step({ action: 'fill', target: 'label=Item', value: 'Desk Lamp', data: 'fixed' });
      await step({ action: 'fill', target: 'label=Quantity', value: '2', data: 'fixed' });
      await step({ action: 'click', target: { role: 'button', name: 'Request quote' } });
      await step({ action: 'extract', name: 'quote.id', target: '#qstatus', pattern: '(Q-\\d+)' });
      const sw = await step({ action: 'switch_user', actor: 'admin', url: `${site.url}/admin/quotes` });
      assert.match(sw.text, /Now acting as admin/);
      await step({ action: 'click', target: { role: 'button', name: 'Approve' } });
      await step({ action: 'assert_text', value: 'Approved Q-' });
      const back = await step({ action: 'switch_user', actor: 'main', url: `${site.url}/quotes` });
      assert.match(back.text, /Now acting as the first user \(their sign-in from earlier/);
      await step({ action: 'assert_text', value: 'Approved' });
      const dl = await tool(env, ws, 'automation_step', { action: 'click', target: 'text=Download invoice', download: { contains: ['Invoice for quote {{var:quote.id}}', 'Total: Rs 998.00'] } });
      assert.equal(dl.ok, true, dl.text);
      assert.equal(dl.data.download.type, 'pdf');
      assert.match(dl.text, /Invoice for quote Q-1/);
      const stop = await tool(env, ws, 'automation_record_stop');
      assert.equal(stop.ok, true, stop.text);
      assert.deepEqual(site.quotes.map((q) => [q.id, q.by, q.status]), [['Q-1', 'staff@acme.io', 'Approved']]);
      const f = flowOf('Quote approval');
      assert.equal(f.role, 'staff');
      const admin = f.steps.filter((s) => s.actor === 'admin');
      assert.deepEqual(admin.map((s) => s.action), ['goto', 'click', 'assert_text'], JSON.stringify(f.steps.map((s) => [s.action, s.actor, s.label])));
      assert.ok(!f.steps.some((s) => /Sign in|login/i.test(`${s.label} ${s.url || ''}`)), 'the sign-in of the admin is not recorded');
      const d = f.steps.find((s) => s.download);
      assert.deepEqual(d.download.contains, ['Invoice for quote {{var:quote.id}}', 'Total: Rs 998.00']);
    });

    await t.test('replay: both users at once, the invoice checked; a wrong total fails', async () => {
      site.quotes.length = 0;
      const r = await tool(env, ws, 'automation_flow_run', { flow: 'Quote approval' });
      assert.equal(r.ok, true, r.text);
      assert.deepEqual(r.data.actors, ['admin']);
      assert.equal(r.data.downloads.length, 1);
      assert.ok(r.data.downloads[0].checks.every((c) => c.ok), JSON.stringify(r.data.downloads[0].checks));
      assert.match(r.text, /Other users: admin/);
      assert.match(r.text, /Downloaded invoice-Q-1\.pdf \(pdf, 1 page\(s\)\)/);
      assert.ok(fs.existsSync(path.join(ws, r.data.downloads[0].file)));
      assert.equal(site.quotes[0].status, 'Approved');
      const html = fs.readFileSync(path.join(ws, r.data.report), 'utf8');
      assert.match(html, /<h3>Downloaded files<\/h3>/);
      assert.match(html, /<span class="tag">as admin<\/span>/);
      site.quotes.length = 0;
      site.bugs.invoiceWrongTotal = true;
      const bad = await tool(env, ws, 'automation_flow_run', { flow: 'Quote approval' });
      site.bugs.invoiceWrongTotal = false;
      assert.equal(bad.ok, false);
      assert.match(bad.text, /The downloaded file invoice-Q-1\.pdf: The file does not say "Total: Rs 998\.00"/);
    });

    await t.test('join three flows, each by its user', async () => {
      site.quotes.length = 0;
      assert.equal((await tool(env, ws, 'automation_record_start', { url: `${site.url}/quotes/new`, flowName: 'Request a quote', featureName: 'Quotes', role: 'staff' })).ok, true);
      await step({ action: 'fill', target: 'label=Item', value: 'Notebook', data: 'fixed' });
      await step({ action: 'fill', target: 'label=Quantity', value: '3', data: 'fixed' });
      await step({ action: 'click', target: { role: 'button', name: 'Request quote' } });
      await step({ action: 'assert_text', value: 'requested' });
      assert.equal((await tool(env, ws, 'automation_record_stop')).ok, true);
      assert.equal((await tool(env, ws, 'automation_record_start', { url: `${site.url}/admin/quotes`, flowName: 'Approve the quote', featureName: 'Quotes', role: 'admin' })).ok, true);
      await step({ action: 'click', target: { role: 'button', name: 'Approve' } });
      await step({ action: 'assert_text', value: 'Approved Q-' });
      assert.equal((await tool(env, ws, 'automation_record_stop')).ok, true);
      assert.equal(flowOf('Approve the quote').role, 'admin');
      const j = await tool(env, ws, 'automation_flow_join', { name: 'Quote approved, joined', parts: [{ flow: 'Request a quote' }, { flow: 'Approve the quote' }] });
      assert.equal(j.ok, true, j.text);
      assert.deepEqual([j.data.main, j.data.others], ['staff', ['admin']]);
      site.quotes.length = 0;
      const r = await tool(env, ws, 'automation_flow_run', { flow: 'Quote approved, joined' });
      assert.equal(r.ok, true, r.text);
      assert.deepEqual(site.quotes.map((q) => [q.by, q.status]), [['staff@acme.io', 'Approved']]);
    });

    await t.test('exports: a CSV and an Excel file from links, JSON from a page script', async () => {
      site.orders.push({ customer: 'Acme Traders', plan: 'pro', rush: false }, { customer: 'Beta Labs', plan: 'basic', rush: true });
      assert.equal((await tool(env, ws, 'automation_record_start', { url: `${site.url}/orders`, flowName: 'Export orders', featureName: 'Orders' })).ok, true);
      const csv = await tool(env, ws, 'automation_step', { action: 'click', target: 'text=Export CSV', download: { rows: { min: 2 }, columns: ['Customer', 'Plan'] } });
      assert.equal(csv.ok, true, csv.text);
      assert.equal(csv.data.download.type, 'csv');
      assert.equal(csv.data.download.rows, 2);
      const xl = await tool(env, ws, 'automation_step', { action: 'click', target: 'text=Export Excel', download: true });
      assert.equal(xl.ok, true, xl.text);
      assert.equal(xl.data.download.type, 'xlsx');
      assert.match(xl.text, /No content checks yet/);
      const js = await tool(env, ws, 'automation_step', { action: 'click', target: 'text=Export JSON', download: { contains: ['Beta Labs'] } });
      assert.equal(js.ok, true, js.text);
      assert.equal(js.data.download.type, 'json');
      assert.equal((await tool(env, ws, 'automation_record_stop')).ok, true);
      const f = flowOf('Export orders');
      assert.deepEqual(f.steps.filter((s) => s.download).map((s) => s.download.name), ['orders.csv', 'orders.xlsx', 'orders.json']);
      const r = await tool(env, ws, 'automation_flow_run', { flow: 'Export orders' });
      assert.equal(r.ok, true, r.text);
      assert.deepEqual(r.data.downloads.map((d) => d.type), ['csv', 'xlsx', 'json']);
      const s = await tool(env, ws, 'automation_test_strength', { flow: 'Export orders' });
      assert.match(s.text, /downloads orders\.xlsx, but only that a file comes is checked/);
      const file = await tool(env, ws, 'automation_file_check', { file: r.data.downloads[1].file, checks: { contains: ['Acme Traders'], columns: ['Rush'] } });
      assert.equal(file.ok, true, file.text);
    });

    await t.test('test strength: a weak payment flow, sabotage runs, suggested check, fixed', async () => {
      const c = await tool(env, ws, 'automation_flow_create', { featureId: 'Shop', name: 'Pay quickly', url: `${site.url}/checkout`, steps: [{ action: 'goto', url: `${site.url}/checkout` }, { action: 'click', target: { role: 'button', name: 'Pay now' } }] });
      assert.equal(c.ok, true, c.text);
      const s0 = await tool(env, ws, 'automation_test_strength', { flow: 'Pay quickly' });
      assert.deepEqual(s0.data.flows[0].findings.map((f) => f.kind), ['no-checks', 'unchecked-action']);
      site.bugs.payIgnoresErrors = true;
      const deep = await tool(env, ws, 'automation_test_strength', { flow: 'Pay quickly', deep: true });
      site.bugs.payIgnoresErrors = false;
      assert.equal(deep.ok, true, deep.text);
      const r = deep.data.flows[0];
      assert.ok(r.findings.some((f) => f.kind === 'misses-server-error'), deep.text);
      assert.equal(r.grade, 'weak', deep.text);
      assert.equal(r.suggestions[0].step.value, 'Thank you for your order', deep.text);
      const fix = await tool(env, ws, 'automation_test_strength', { action: 'fix', flow: 'Pay quickly', apply: 'all' });
      assert.equal(fix.ok, true, fix.text);
      assert.equal(flowOf('Pay quickly').steps.at(-1).value, 'Thank you for your order');
      const again = await tool(env, ws, 'automation_test_strength', { flow: 'Pay quickly', deep: true });
      const r2 = again.data.flows[0];
      assert.ok(!r2.findings.some((f) => f.kind === 'misses-server-error'), again.text);
      assert.match(again.text, /Notices when saving fails on the server/);
      assert.ok(r2.score >= 80, again.text);
    });
  } finally {
    await h.close();
  }
});
