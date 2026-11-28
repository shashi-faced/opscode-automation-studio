import test from 'node:test';
import assert from 'node:assert/strict';
import { inferSchema, checkSchema, idValues, buildSuite } from '../src/api/apiTests.mjs';
import { parseMessage, extractFromMessage, linksOf, lastTypedEmail } from '../src/inbox/inbox.mjs';
import { judgeSpeed, budgetFor, changedPage } from '../src/runner/checks.mjs';
import { deviceSpec, deviceLabel } from '../src/env/devices.mjs';
import { compileFlowToSpec } from '../src/runner/compiler.mjs';
import { editFlow } from '../src/flow/edit.mjs';
import { ensureFlowGraph, extractSecrets, defaultLabel } from '../src/flow/graph.mjs';

test('answer shapes: infer, check, ids', () => {
  const s = inferSchema({ id: 7, title: 'x', tags: ['a'], owner: { id: 'u1', name: null } });
  assert.deepEqual(s.props.tags, { type: 'array', items: { type: 'string' } });
  assert.deepEqual(checkSchema({ id: 8, title: 'y', tags: [], owner: { id: 'u2', name: 'Z' } }, s), []);
  assert.deepEqual(checkSchema({ id: '8', tags: ['a'], owner: {} }, s), ['body.id: number → string', 'body.title: missing', 'body.owner.id: missing', 'body.owner.name: missing']);
  assert.deepEqual(checkSchema([1], { type: 'object' }), ['body: object → array']);
  assert.deepEqual(idValues({ id: 7, title: 'x', order: { number: 'A-7', items: [] }, userId: 3 }), { id: 7, 'order.number': 'A-7', userId: 3 });
});

test('an API suite chains ids from earlier answers', () => {
  const flow = { id: 'f', name: 'Notes', startUrl: 'http://a.test/notes', steps: [
    { id: 'n3', action: 'click', label: 'Click "Save note"',
      requests: [{ method: 'POST', url: 'http://a.test/api/notes', pattern: '/api/notes', status: 201, contentType: 'application/json', body: '{"title":"Hi","ownerId":101}', response: { schema: { type: 'object', props: { id: { type: 'number' } } }, ids: { id: 101 } } }],
      apiCalls: [] },
    { id: 'n4', action: 'click', requests: [{ method: 'DELETE', url: 'http://a.test/api/notes/101', pattern: '/api/notes/:id', status: 204 }] },
  ] };
  const suite = buildSuite(flow);
  assert.equal(suite.origin, 'http://a.test');
  assert.deepEqual(suite.requests.map((r) => [r.id, r.method, r.url]), [['r1', 'POST', 'http://a.test/api/notes'], ['r2', 'DELETE', 'http://a.test/api/notes/{{res:r1.id}}']]);
  assert.equal(suite.requests[0].expect.status, 201);
});

test('emails: MIME, codes and links', () => {
  const raw = 'From: Shop <a@shop.test>\r\nTo: Asha <Asha.R@Acme.io>\r\nSubject: =?UTF-8?B?WW91ciBjb2Rl?=\r\nContent-Type: multipart/alternative; boundary="X"\r\n\r\n--X\r\nContent-Type: text/plain\r\n\r\nUse 2 to 3 people. Your code: 004512\r\n--X\r\nContent-Type: text/html\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n<a href=3D"https://shop.test/help">Help</a> <a href=3D"https://shop.test/confirm?t=3D9">Confirm</a>\r\n--X--\r\n';
  const m = parseMessage(raw);
  assert.equal(m.subject, 'Your code');
  assert.deepEqual(m.to, ['asha.r@acme.io']);
  assert.equal(extractFromMessage(m, 'code'), '004512');
  assert.equal(extractFromMessage(m, 'link'), 'https://shop.test/confirm?t=9');
  assert.equal(extractFromMessage(m, 'link', { linkText: 'help' }), 'https://shop.test/help');
  assert.equal(extractFromMessage(m, 'code: (\\d+)'), '004512');
  assert.equal(linksOf(m).length, 2);
  assert.throws(() => extractFromMessage({ subject: 'Hi', text: 'no digits here' }, 'code'), /No code/);
  assert.equal(lastTypedEmail([{ value: 'x' }, { value: 'a@b.io' }], ['c@d.io', 'nope']), 'c@d.io');
});

test('speed: budgets and slowdowns', () => {
  const b = { default: { loadMs: 3000 }, flows: { f: { lcpMs: 2000, nodes: { n3: { stepMs: 500 } } } }, pages: { '/customers': { loadMs: 800 } } };
  assert.deepEqual(budgetFor(b, 'f', 'http://a.test/customers/new', 'n1'), { loadMs: 800, lcpMs: 2000, nodes: undefined });
  assert.equal(budgetFor(b, 'f', 'http://a.test/x', 'n3').stepMs, 500);
  assert.deepEqual(judgeSpeed({ loadMs: 900, lcpMs: 100 }, { loadMs: 800 }), [{ metric: 'loadMs', value: 900, limit: 800, kind: 'budget' }]);
  assert.deepEqual(judgeSpeed({ loadMs: 2600 }, {}, { loadMs: 1000 }), [{ metric: 'loadMs', value: 2600, limit: 2000, usual: 1000, kind: 'regression' }]);
  assert.deepEqual(judgeSpeed({ loadMs: 1500 }, {}, { loadMs: 700 }), [], 'slower but less than 1 s more');
  assert.ok(changedPage({}, 'goto'));
  assert.ok(changedPage({}, 'click', 'http://a/x', 'http://a/y'));
  assert.ok(!changedPage({}, 'click', 'http://a/x/1', 'http://a/x/2'));
});

test('devices', () => {
  assert.equal(deviceSpec('desktop'), null);
  assert.equal(deviceSpec('phone').name, 'Pixel 7');
  assert.equal(deviceSpec('ipad mini').viewport.width, 768);
  assert.match(deviceLabel('iPhone 14'), /iPhone 14 \(\d+×\d+\)/);
  assert.throws(() => deviceSpec('nokia 3310'), /Unknown device/);
});

test('email steps: editing, labels, export, and passwords out of request bodies', () => {
  const f = ensureFlowGraph({ steps: [{ id: 'n1', action: 'fill', value: 'a@b.io', selectorSet: { domContext: { label: 'Email' } } }] });
  const r = editFlow(f, { op: 'insert', after: 'n1', step: { action: 'email', extract: 'link', to: '{{node:n1}}' } });
  const n = r.flow.steps.find((s) => s.id === r.nodeId);
  assert.equal(n.name, 'email.link');
  assert.equal(n.label, 'Read email: link → email.link');
  assert.equal(defaultLabel({ action: 'email', name: 'otp' }), 'Read email: code → otp');
  const spec = compileFlowToSpec({ name: 'x', steps: [{ id: 'n1', action: 'email', extract: 'code', name: 'otp' }] });
  assert.match(spec, /process\.env\.VAR_OTP/);
  const withPw = { steps: [
    { id: 'n1', action: 'fill', value: 's3cr3t!', sensitive: true, fieldName: 'Password' },
    { id: 'n2', action: 'click', requests: [{ method: 'POST', url: 'http://a/login', body: '{"email":"a@b.io","password":"s3cr3t!"}' }, { method: 'POST', url: 'http://a/x', body: 'password=s3cr3t%21' }] },
  ] };
  const sec = extractSecrets(withPw, 'flow-sign-in');
  assert.deepEqual(sec, { 'flow-sign-in.password': 's3cr3t!' });
  assert.equal(withPw.steps[1].requests[0].body, '{"email":"a@b.io","password":"{{secret:flow-sign-in.password}}"}');
  assert.equal(withPw.steps[1].requests[1].body, 'password={{secret:flow-sign-in.password}}');
});
