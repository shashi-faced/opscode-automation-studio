// 0.12.0 without a browser: authenticator codes (RFC 6238 vectors, keys, otpauth links, codes typed
// by hand while recording), steps at the same moment (groups, the users check, edits, the Playwright
// export, the race report), and heavy runs on a server (which calls go there, what is sent, and a
// whole run through a stand-in for ssh).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { base32Decode, parseTotpSecret, hotp, totpCode, fillTotp, totpNames, recognizeTotp, totpSecrets } from '../src/data/totp.mjs';
import { togetherGroup, usersCountOk, usersExpectText, togetherProblems } from '../src/runner/together.mjs';
import { compileFlowToSpec } from '../src/runner/compiler.mjs';
import { editFlow } from '../src/flow/edit.mjs';
import { ensureFlowGraph, extractSecrets, defaultLabel } from '../src/flow/graph.mjs';
import { suggestRule } from '../src/data/generate.mjs';
import { raceReport, commonText } from '../src/raceTools.mjs';
import { serverFor } from '../src/serverTools.mjs';
import { sshArgs, projectFiles, localPorts, remoteWorkspace, sshProblem, saveServer, runOnServer, q } from '../src/remote/remote.mjs';
import { runTool } from '../src/tools.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'oas-p12-'));
const FAKE_SSH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-ssh.mjs');
const B32 = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'; // "12345678901234567890"
const chain = (steps) => ensureFlowGraph({ name: 'F', entry: steps[0].id, steps, edges: steps.slice(1).map((s, i) => ({ id: `e${i}`, source: steps[i].id, target: s.id, kind: 'next' })) });

test('TOTP: RFC 6238 vectors (SHA1, SHA256), base32, otpauth links', () => {
  const key = Buffer.from('12345678901234567890');
  for (const [t, want] of [[59, '94287082'], [1111111109, '07081804'], [1234567890, '89005924'], [2000000000, '69279037']]) assert.equal(hotp(key, Math.floor(t / 30), { digits: 8 }), want);
  assert.equal(hotp(Buffer.from('12345678901234567890123456789012'), 1, { digits: 8, algorithm: 'SHA256' }), '46119246');
  assert.equal(base32Decode('gezd gnbv-gy3t qojq gezdgnbvgy3tqojq====').toString(), '12345678901234567890');
  assert.throws(() => base32Decode('GEZ0'), /O, I and B, not 0, 1 and 8/);
  const p = parseTotpSecret(`otpauth://totp/Acme:staff%40acme.io?secret=${B32}&issuer=Acme&digits=8&period=60`);
  assert.deepEqual([p.digits, p.period, p.issuer, p.account], [8, 60, 'Acme', 'staff@acme.io']);
  assert.throws(() => parseTotpSecret('otpauth://hotp/x?secret=AAAA'), /time-based/);
  assert.equal(totpCode(B32, { time: 59000 }).code, '287082');
  assert.equal(totpCode(B32, { time: 59000 }).secondsLeft, 1);
  assert.deepEqual(totpNames('a {{totp:role.totp}} b {{totp:x}}'), ['role.totp', 'x']);
});

test('TOTP in a step: a code about to run out is not used; a missing key says where to add it', async () => {
  let now = 58000;
  const slept = [];
  const v = await fillTotp('{{totp:k}}', { k: B32 }, { now: () => now, sleep: async (ms) => { slept.push(ms); now += ms; } });
  assert.deepEqual(slept, [2200]);
  assert.equal(v, totpCode(B32, { time: 60200 }).code);
  assert.equal(await fillTotp('no code', {}), 'no code');
  await assert.rejects(fillTotp('{{totp:role.totp}}', {}), /No authenticator key "role.totp": add it in Envs & roles/);
});

test('TOTP: a code typed by hand while recording becomes {{totp:...}}; it is not a secret or test data', () => {
  const at = Date.parse('2026-12-07T10:00:10Z');
  const flow = chain([
    { id: 'n1', action: 'fill', value: 'staff@acme.io', fieldName: 'Email' },
    { id: 'n2', action: 'fill', value: 'staffpw', sensitive: true, fieldName: 'Password' },
    { id: 'n3', action: 'fill', value: totpCode(B32, { time: at - 20000 }).code, sensitive: true, fieldName: 'Authentication code', timestamp: at },
    { id: 'n4', action: 'fill', value: '424242', fieldName: 'Pin', timestamp: at, actor: 'admin' },
  ]);
  const secrets = { 'staff.totp': B32, 'staff.password': 'x', other: 'y' };
  assert.deepEqual(totpSecrets(secrets).map(([k]) => k), ['staff.totp']);
  assert.equal(recognizeTotp(flow, secrets, 'staff'), 1);
  assert.equal(flow.steps[2].value, '{{totp:role.totp}}');
  assert.equal(flow.steps[2].sensitive, undefined);
  assert.equal(flow.steps[3].value, '424242');
  const moved = extractSecrets(flow, 'signin');
  assert.deepEqual(Object.keys(moved), ['signin.password']);
  assert.equal(flow.steps[2].value, '{{totp:role.totp}}');
  assert.equal(suggestRule({ action: 'fill', value: '{{totp:role.totp}}' }).mode, 'fixed');
  // without a role: the key's own name
  const f2 = chain([{ id: 'n1', action: 'fill', value: totpCode(B32, { time: at }).code, timestamp: at }]);
  recognizeTotp(f2, { 'secure.totp': B32 }, null);
  assert.equal(f2.steps[0].value, '{{totp:secure.totp}}');
});

test('together: groups follow the path; the users check counts; problems are explained', () => {
  const flow = chain([
    { id: 'n1', action: 'goto', url: 'http://x/seats' },
    { id: 'n2', action: 'click', selectorSet: { target: 'text=Book' } },
    { id: 'n3', action: 'click', selectorSet: { target: 'text=Book' }, actor: 'b2', together: true },
    { id: 'n4', action: 'click', selectorSet: { target: 'text=Book' }, actor: 'b3', together: true },
    { id: 'n5', action: 'assert_users', value: 'Booked', count: 1 },
  ]);
  assert.deepEqual(togetherGroup(flow, flow.steps[1]).map((n) => n.id), ['n2', 'n3', 'n4']);
  assert.deepEqual(togetherGroup(flow, flow.steps[0]).map((n) => n.id), ['n1']);
  assert.deepEqual(togetherProblems(flow), []);
  assert.equal(usersCountOk({ count: 1 }, 1), true);
  assert.equal(usersCountOk({ count: 1 }, 2), false);
  assert.equal(usersCountOk({}, 1), true);
  assert.equal(usersCountOk({ min: 2 }, 3), true);
  assert.equal(usersCountOk({ min: 1, max: 1 }, 0), false);
  assert.equal(usersCountOk({ count: 0 }, 0), true);
  assert.deepEqual([usersExpectText({ count: 1 }), usersExpectText({ count: 0 }), usersExpectText({ min: 2 }), usersExpectText({ max: 0 })], ['exactly 1', 'none', 'at least 2', 'none']);
  assert.equal(defaultLabel({ action: 'assert_users', value: 'Booked', count: 1 }), 'Exactly 1 user sees "Booked"');
  assert.equal(defaultLabel({ action: 'assert_users', value: 'Booked', min: 2 }), 'At least 2 users see "Booked"');
  const same = chain([{ id: 'n1', action: 'click', selectorSet: { target: 'a' } }, { id: 'n2', action: 'extract', name: 'x', together: true }]);
  const probs = togetherProblems(same);
  assert.match(probs[0].text, /one user does them all/);
  assert.match(probs[1].text, /cannot be done at the same moment/);
});

test('flow edits: together on and off, assert_users steps', () => {
  let flow = chain([{ id: 'n1', action: 'click', selectorSet: { target: 'text=Book' } }, { id: 'n2', action: 'click', selectorSet: { target: 'text=Book' }, actor: 'b2' }]);
  flow = editFlow(flow, { op: 'update', node: 'n2', changes: { together: true } }).flow;
  assert.equal(flow.steps[1].together, true);
  flow = editFlow(flow, { op: 'insert', after: 'n2', step: { action: 'assert_users', value: 'Booked' } }).flow;
  const check = flow.steps.find((s) => s.action === 'assert_users');
  assert.equal(check.count, 1);
  assert.equal(check.label, 'Exactly 1 user sees "Booked"');
  flow = editFlow(flow, { op: 'update', node: 'n2', changes: { together: false } }).flow;
  assert.equal(flow.steps[1].together, undefined);
  assert.throws(() => editFlow(flow, { op: 'insert', after: 'n2', step: { action: 'assert_users' } }), /needs "value"/);
});

test('Playwright export: users at the same moment in Promise.all, the users check, authenticator codes', () => {
  const flow = { ...chain([
    { id: 'n1', action: 'fill', value: '{{totp:role.totp}}', selectorSet: { target: 'label=Authentication code' } },
    { id: 'n2', action: 'click', selectorSet: { target: 'text=Book a seat' } },
    { id: 'n3', action: 'click', selectorSet: { target: 'text=Book a seat' }, actor: 'buyer2', together: true },
    { id: 'n4', action: 'assert_users', value: 'Booked', count: 1 },
  ]), role: 'buyer' };
  const spec = compileFlowToSpec(flow);
  assert.match(spec, /import \{ createHmac \} from 'node:crypto';/);
  assert.match(spec, /function totp\(secret: string\): string/);
  assert.match(spec, /fill\(totp\(process\.env\.TOTP_BUYER_TOTP \?\? ''\)\)/);
  assert.match(spec, /\/\/ at the same moment: the first user and buyer2\n\s+await Promise\.all\(\[/);
  assert.match(spec, /\(async \(\) => \{ \/\/ as buyer2\n\s+const page = await userPage\("buyer2"\);/);
  assert.match(spec, /expect\(seen\.filter\(Boolean\)\.length\)\.toBe\(1\);/);
  assert.match(spec, /\[page, \.\.\.Object\.values\(pages\)\]/);
});

test('race report: all through, one wins, a server error; the shared words of the answers', () => {
  assert.equal(commonText(['Booked: seat for a@x.io', 'Booked: seat for b@x.io']), 'Booked');
  assert.equal(commonText(['Saved', 'Done']), null);
  const run = (texts, errs = []) => ({
    role: 'buyer', ok: true, results: [{ nodeId: 'n3', status: 'passed', together: { startMs: 0 } }, { nodeId: 'n4', status: 'passed', together: { startMs: 3 } }],
    together: [{ nodes: ['n3', 'n4'], users: ['buyer', 'buyer2'], spreadMs: 3, serverErrors: errs }],
    probe: [{ nodeId: 'n3', before: ['Seats left: 1'], after: ['Seats left: 1', texts[0]] }, { nodeId: 'n4', before: ['Seats left: 1'], after: ['Seats left: 1', texts[1]] }],
  });
  const a = raceReport(run(['Booked: seat for buyer@acme.io', 'Booked: seat for buyer2@acme.io']), ['buyer', 'buyer2'], ['n3', 'n4'], null);
  assert.equal(a.verdict, 'all-through');
  assert.deepEqual(a.suggest, { text: 'Booked', count: 1 });
  assert.match(a.text, /within 3 ms/);
  const b = raceReport(run(['Booked: seat for buyer@acme.io', 'Sold out']), ['buyer', 'buyer2'], ['n3', 'n4'], null);
  assert.equal(b.verdict, 'one-wins');
  assert.deepEqual(b.suggest, { text: 'Booked: seat for buyer@acme.io', count: 1 });
  assert.match(b.text, /the others "Sold out"/);
  const c = raceReport(run(['Booked', 'Something went wrong'], [{ user: 'buyer2', method: 'POST', url: 'http://h/api/book', status: 500 }]), ['buyer', 'buyer2'], ['n3', 'n4'], null);
  assert.equal(c.verdict, 'server-error');
  assert.equal(c.users[1].serverErrors[0], '500 POST /api/book');
  const d = raceReport({ ok: false, results: [{ nodeId: 'n1', status: 'failed', label: 'Open', error: 'boom' }], together: [] }, ['buyer', 'buyer2'], ['n3', 'n4'], null);
  assert.equal(d.verdict, 'not-reached');
});

test('server: which calls go there (heavy, all, off, where), ssh options, what is sent, ports, errors', () => {
  const ws = tmp();
  fs.mkdirSync(path.join(ws, 'automation', 'runs', 'run-1-a', 'steps'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'automation', 'runs', 'run-1-a', 'run-summary.json'), '{}');
  fs.writeFileSync(path.join(ws, 'automation', 'runs', 'run-1-a', 'steps', 'step-1.jpg'), 'x');
  fs.mkdirSync(path.join(ws, 'automation', 'a'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'automation', 'a', 'flow.json'), JSON.stringify({ steps: [{ url: 'http://localhost:3000/x' }, { url: 'http://127.0.0.1:5173/' }, { url: 'http://localhost/' }, { url: 'https://example.com' }] }));
  fs.writeFileSync(path.join(ws, 'automation', '.secrets.json'), '{}');
  assert.equal(serverFor(ws, 'automation_batch_run', {}), null);
  assert.deepEqual(serverFor(ws, 'automation_batch_run', { where: 'server' }), { missing: true });
  saveServer(ws, { host: 'qa@box', use: 'heavy' });
  assert.deepEqual(projectFiles(ws).sort(), ['automation/.secrets.json', 'automation/a/flow.json', 'automation/runs/run-1-a/run-summary.json']);
  assert.equal(serverFor(ws, 'automation_batch_run', {}).host, 'qa@box');
  assert.equal(serverFor(ws, 'automation_flow_run', {}), null);
  assert.equal(serverFor(ws, 'automation_flow_run', { where: 'server' }).host, 'qa@box');
  assert.equal(serverFor(ws, 'automation_test_strength', { deep: true }).host, 'qa@box');
  assert.equal(serverFor(ws, 'automation_test_strength', {}), null);
  assert.equal(serverFor(ws, 'automation_test_strength', { where: 'server' }), null, 'only reading: stays here');
  assert.equal(serverFor(ws, 'automation_batch_run', { where: 'here' }), null);
  assert.equal(serverFor(ws, 'automation_step', { where: 'server' }), null, 'recording stays here');
  saveServer(ws, { host: 'qa@box', use: 'all' });
  assert.equal(serverFor(ws, 'automation_flow_run', {}).host, 'qa@box');
  saveServer(ws, { host: 'qa@box', use: 'off' });
  assert.equal(serverFor(ws, 'automation_batch_run', {}), null);
  assert.deepEqual(localPorts(ws, ['http://localhost:8080']), [3000, 5173, 8080]);
  assert.deepEqual(sshArgs({ host: 'qa@box', port: 2222 }, { tunnels: [3000] }).slice(-7), ['-p', '2222', '-o', 'ExitOnForwardFailure=yes', '-R', '3000:localhost:3000', 'qa@box']);
  assert.ok(sshArgs({ host: 'h' }).includes('BatchMode=yes'));
  assert.match(remoteWorkspace({ host: 'h' }, ws), /^\.opscode\/automation-runs\/projects\/oas-p12-[a-z0-9-]+-[0-9a-f]{8}$/);
  assert.equal(q("it's"), `'it'\\''s'`);
  assert.match(sshProblem('qa@box: Permission denied (publickey).', { host: 'qa@box' }), /ssh-copy-id qa@box/);
  assert.match(sshProblem('Warning: remote port forwarding failed for listen port 3000', { host: 'h' }), /Port 3000 is already in use on the server/);
});

test('server: a whole call through ssh (stand-in): the project goes, the tool runs there, results come back', async () => {
  const ws = tmp();
  const home = tmp();
  const log = path.join(home, 'ssh.log');
  process.env.OPSCODE_AUTOMATION_SSH = FAKE_SSH;
  process.env.FAKE_SSH_HOME = path.join(home, 'server-home');
  process.env.FAKE_SSH_LOG = log;
  try {
    const c = await runTool('automation_flow_create', { featureId: 'Seats', name: 'Book a seat', url: 'http://localhost:4321/seats', steps: [{ action: 'goto', url: 'http://localhost:4321/seats' }, { action: 'click', target: { role: 'button', name: 'Book a seat' } }] }, { cwd: ws });
    assert.equal(c.ok, true, c.text);
    fs.writeFileSync(path.join(ws, 'automation', 'environments.json'), JSON.stringify({ roles: { buyer: { signIn: null }, buyer2: { signIn: null } } }));
    fs.writeFileSync(path.join(ws, 'automation', '.secrets.json'), JSON.stringify({ 'buyer.password': 'pw' }));
    const set = await runTool('automation_server', { action: 'set', host: 'qa@build-box', node: process.execPath }, { cwd: ws });
    assert.match(set.text, /Server: qa@build-box: heavy runs go there/);
    assert.match(set.text, /Node\.js v\d+/);
    assert.match(set.text, /Copied this Automation Studio version to the server/);
    assert.match(set.text, /port 4321 are reached from the server/);
    // a call that needs no browser, sent to the server on purpose: building a race flow there
    const progress = [];
    const r = await runOnServer(JSON.parse(fs.readFileSync(path.join(ws, 'automation', 'server.json'), 'utf8')), ws, 'automation_flow_race', { flow: 'Book a seat', users: ['buyer', 'buyer2'], run: false, expect: { text: 'Booked', count: 1 } }, { onProgress: (p) => progress.push(p) });
    assert.equal(r.ok, true, r.text);
    assert.match(r.text, /^Ran on the server qa@build-box \(\d+ s, \d+ file\(s\) brought back\)/);
    assert.equal(r.data.server.agentCopied, false, 'the agent version is already there');
    assert.deepEqual(r.data.server.tunnels, [4321]);
    const built = path.join(ws, r.data.flowFile);
    assert.ok(fs.existsSync(built), 'the new flow came back');
    const flow = JSON.parse(fs.readFileSync(built, 'utf8'));
    assert.deepEqual(flow.steps.map((s) => [s.action, s.actor || 'main', !!s.together]), [['goto', 'main', false], ['goto', 'buyer2', false], ['click', 'main', false], ['click', 'buyer2', true], ['assert_users', 'main', false]]);
    assert.ok(!JSON.stringify(flow).includes(process.env.FAKE_SSH_HOME), 'server paths are this computer\'s');
    const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(calls.every((x) => x.host === 'qa@build-box' && x.opts.includes('-o BatchMode=yes')));
    assert.ok(calls.some((x) => x.tunnels.includes('4321:localhost:4321')));
    const serverWs = path.join(process.env.FAKE_SSH_HOME, '.opscode', 'automation-runs', 'projects');
    const proj = fs.readdirSync(serverWs)[0];
    assert.ok(!fs.existsSync(path.join(serverWs, proj, 'automation', 'server.json')), 'the server setting is not sent');
    assert.ok(fs.readdirSync(path.join(serverWs, proj)).every((f) => !f.startsWith('.started')), 'no marker left');
    // where: "server" without a server set / a refused key
    process.env.FAKE_SSH_REFUSE = '1';
    const bad = await runTool('automation_server', { action: 'check' }, { cwd: ws });
    assert.equal(bad.ok, false);
    assert.match(bad.text, /refused the SSH key for qa@build-box/);
  } finally {
    delete process.env.FAKE_SSH_REFUSE;
    delete process.env.OPSCODE_AUTOMATION_SSH;
    delete process.env.FAKE_SSH_HOME;
    delete process.env.FAKE_SSH_LOG;
  }
});
