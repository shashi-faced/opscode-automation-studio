// End to end for 0.12.0 in a real headless Chrome: a two-step sign-in where the code from the
// authenticator app is typed by hand while recording and made again on every replay; two buyers
// booking the last seat at the same moment (a double booking found, the check added, the fix
// passes); and a replay sent to a "server" (a stand-in for ssh that runs it in another home folder).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startHarness, tool, CHROME } from './fixtures/harness.mjs';

const FAKE_SSH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-ssh.mjs');
const KEY = 'JBSWY3DPEHPK3PXP';

test('E2E 0.12.0: authenticator codes, two users at the same moment, runs on a server', { skip: !CHROME && 'no Chrome/Chromium installed' }, async (t) => {
  const h = await startHarness();
  const { site, ws, env } = h;
  const step = async (s) => { const r = await tool(env, ws, 'automation_step', s); assert.equal(r.ok, true, r.text); return r; };
  const flowOf = (name) => {
    const proj = JSON.parse(fs.readFileSync(path.join(ws, 'automation', 'project.json'), 'utf8'));
    const fl = proj.features.flatMap((f) => f.flows).find((x) => x.name === name);
    return { ...JSON.parse(fs.readFileSync(path.join(ws, fl.flowPath), 'utf8')), file: path.join(ws, fl.flowPath) };
  };
  try {
    await t.test('two-step sign-in: the code typed by hand is recognised and made again on replay', async () => {
      // the key is saved first (Envs & roles: the role's authenticator key)
      const set = await tool(env, ws, 'automation_roles', { action: 'set', role: 'secure', totp: KEY.toLowerCase().replace(/(.{4})/g, '$1 ') });
      assert.equal(set.ok, true, set.text);
      assert.match(set.text, /authenticator key saved as the secret "secure\.totp" \(code now \d{6}/);
      assert.equal(set.data.totp.code, site.totpAt(KEY, Date.now()).padStart(6, '0'));
      assert.equal((await tool(env, ws, 'automation_record_start', { url: `${site.url}/login`, flowName: 'Secure sign in', featureName: 'Account' })).ok, true);
      await step({ action: 'fill', target: 'label=Email', value: 'secure@acme.io' });
      await step({ action: 'fill', target: 'label=Password', value: 'securepw' });
      await step({ action: 'click', target: 'testid=login-submit' });
      // what a person does: reads the code on their phone and types it
      await step({ action: 'fill', target: 'label=Authentication code', value: site.totpAt(KEY, Date.now()) });
      await step({ action: 'click', target: { role: 'button', name: 'Verify' } });
      await step({ action: 'assert_url', value: '/dashboard' });
      const stop = await tool(env, ws, 'automation_record_stop');
      assert.equal(stop.ok, true, stop.text);
      const f = flowOf('Secure sign in');
      const code = f.steps.find((s) => /Authentication code/.test(`${s.fieldName} ${s.label}`));
      assert.equal(code.value, '{{totp:secure.totp}}', JSON.stringify(code));
      assert.equal(code.data.mode, 'fixed');
      assert.ok(!JSON.stringify(JSON.parse(fs.readFileSync(path.join(ws, 'automation', '.secrets.json'), 'utf8'))).match(/"\d{6}"/), 'no code saved as a password');
      // the role signs in with it: the code field now types the role's own key
      const role = await tool(env, ws, 'automation_roles', { action: 'set', role: 'secure', signIn: 'Secure sign in', vars: { 'role.email': 'secure@acme.io' } });
      assert.equal(role.ok, true, role.text);
      assert.equal(flowOf('Secure sign in').steps.find((s) => s.id === code.id).value, '{{totp:role.totp}}');
      const seen = site.codesSeen.length;
      const signin = await tool(env, ws, 'automation_roles', { action: 'signin', role: 'secure' });
      assert.equal(signin.ok, true, signin.text);
      assert.equal(site.codesSeen.length, seen + 1);
      const sent = site.codesSeen.at(-1);
      assert.ok([-30000, 0, 30000].some((d) => site.totpAt(KEY, Date.now() + d) === sent), `the code typed (${sent}) is a code of now`);
      // a flow run as the role: signed in with a new code first
      assert.equal((await tool(env, ws, 'automation_flow_create', { featureId: 'Account', name: 'My account', url: `${site.url}/account`, steps: [{ action: 'goto', url: `${site.url}/account` }, { action: 'assert_text', value: 'Signed in as secure@acme.io' }] })).ok, true);
      const run = await tool(env, ws, 'automation_flow_run', { flow: 'My account', role: 'secure', freshSignIn: true });
      assert.equal(run.ok, true, run.text);
      assert.equal(site.codesSeen.length, seen + 2);
      const c = await tool(env, ws, 'automation_roles', { action: 'code', role: 'secure' });
      assert.match(c.text, /secure's authenticator code now: \d{6}/);
      const spec = fs.readFileSync(path.join(path.dirname(flowOf('Secure sign in').file), fs.readdirSync(path.dirname(flowOf('Secure sign in').file)).find((x) => x.endsWith('.spec.ts'))), 'utf8');
      assert.match(spec, /totp\(process\.env\.TOTP_ROLE_TOTP \?\? ''\)/);
    });

    await t.test('roles: two buyers with accounts of their own', async () => {
      assert.equal((await tool(env, ws, 'automation_record_start', { url: `${site.url}/login`, flowName: 'Sign in', featureName: 'Account' })).ok, true);
      await step({ action: 'fill', target: 'label=Email', value: 'buyer@acme.io' });
      await step({ action: 'fill', target: 'label=Password', value: 'secret' });
      await step({ action: 'click', target: 'testid=login-submit' });
      assert.equal((await tool(env, ws, 'automation_record_stop')).ok, true);
      for (const r of ['buyer', 'buyer2']) assert.equal((await tool(env, ws, 'automation_roles', { action: 'set', role: r, signIn: 'Sign in', vars: { 'role.email': `${r}@acme.io` } })).ok, true);
      const secretsFile = path.join(ws, 'automation', '.secrets.json');
      fs.writeFileSync(secretsFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(secretsFile, 'utf8')), 'buyer2.password': 'secret' }));
    });

    let raceFlow;
    await t.test('the last seat: both buyers at the same moment get it (a race), the check catches it', async () => {
      assert.equal((await tool(env, ws, 'automation_record_start', { url: `${site.url}/seats`, flowName: 'Book a seat', featureName: 'Seats', role: 'buyer' })).ok, true);
      await step({ action: 'click', target: { role: 'button', name: 'Book a seat' } });
      await step({ action: 'assert_text', value: 'Booked' });
      assert.equal((await tool(env, ws, 'automation_record_stop')).ok, true);
      Object.assign(site.seats, { left: 1, bookings: [] });
      site.bugs.bookRace = true;
      const r = await tool(env, ws, 'automation_flow_race', { flow: 'Book a seat', users: ['buyer', 'buyer2'] });
      assert.equal(r.ok, true, r.text);
      assert.deepEqual(site.seats.bookings.sort(), ['buyer2@acme.io', 'buyer@acme.io'], r.text);
      assert.equal(r.data.verdict, 'all-through', r.text);
      assert.deepEqual(r.data.suggest, { text: 'Booked', count: 1 });
      assert.ok(r.data.spreadMs < 200, `clicks ${r.data.spreadMs} ms apart`);
      assert.match(r.text, /Every user got "Booked"/);
      // the test with the check: fails while the bug is there
      Object.assign(site.seats, { left: 1, bookings: [] });
      const r2 = await tool(env, ws, 'automation_flow_race', { flow: 'Book a seat', users: ['buyer', 'buyer2'], expect: { text: 'Booked', count: 1 }, name: 'Last seat, two buyers' });
      assert.equal(r2.ok, false, r2.text);
      assert.match(r2.text, /✗ The check failed: 2 of 2 users see "Booked" \(buyer, buyer2\); expected exactly 1/);
      raceFlow = flowOf('Last seat, two buyers');
      assert.equal(raceFlow.role, 'buyer');
      assert.deepEqual(raceFlow.steps.filter((s) => s.together).map((s) => s.actor), ['buyer2']);
      const html = fs.readFileSync(path.join(ws, r2.data.run.report), 'utf8');
      assert.match(html, /same moment/);
      // fixed: one gets it, the other is told it is sold out
      site.bugs.bookRace = false;
      Object.assign(site.seats, { left: 1, bookings: [] });
      const ok = await tool(env, ws, 'automation_flow_run', { flow: 'Last seat, two buyers' });
      assert.equal(ok.ok, true, ok.text);
      assert.equal(site.seats.bookings.length, 1);
      assert.match(ok.text, /At the same moment: buyer and buyer2 \(\d+ ms apart\)/);
      assert.deepEqual(ok.data.together.map((g) => g.users), [['buyer', 'buyer2']]);
      const spec = fs.readFileSync(path.join(path.dirname(raceFlow.file), fs.readdirSync(path.dirname(raceFlow.file)).find((x) => x.endsWith('.spec.ts'))), 'utf8');
      assert.match(spec, /await Promise\.all\(\[/);
    });

    await t.test('a replay on the server: sent over ssh, run there, the run folder comes back', async () => {
      const serverHome = path.join(h.tmp, 'server-home');
      const log = path.join(h.tmp, 'ssh.log');
      const env2 = { ...env, OPSCODE_AUTOMATION_SSH: FAKE_SSH, FAKE_SSH_HOME: serverHome, FAKE_SSH_LOG: log };
      const set = await tool(env2, ws, 'automation_server', { action: 'set', host: 'qa@build-box', node: process.execPath });
      assert.match(set.text, /Server: qa@build-box/);
      assert.match(set.text, /Copied this Automation Studio version to the server/);
      Object.assign(site.seats, { left: 1, bookings: [] });
      const r = await tool(env2, ws, 'automation_flow_run', { flow: 'Last seat, two buyers', where: 'server' });
      assert.equal(r.ok, true, r.text);
      assert.match(r.text, /^Ran on the server qa@build-box/);
      assert.equal(r.data.server.host, 'qa@build-box');
      assert.equal(site.seats.bookings.length, 1, 'the server booked through the tunnel');
      assert.ok(fs.existsSync(path.join(ws, r.data.report)), 'the report came back');
      const summary = JSON.parse(fs.readFileSync(path.join(path.dirname(path.join(ws, r.data.report)), 'run-summary.json'), 'utf8'));
      assert.ok(summary.runDir.startsWith(ws), `paths are this computer's: ${summary.runDir}`);
      const port = new URL(site.url).port;
      assert.ok(fs.readFileSync(log, 'utf8').includes(`${port}:localhost:${port}`), 'the site is reached over the ssh connection');
      // heavy runs go there by themselves; a single replay stays here
      const here = await tool(env2, ws, 'automation_flow_run', { flow: 'Book a seat' });
      assert.ok(!/Ran on the server/.test(here.text));
    });
  } finally {
    await h.close();
  }
});
