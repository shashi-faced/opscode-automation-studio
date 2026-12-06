import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { judge, kindsFor, flowCalls, faultLine } from '../src/faults/faults.mjs';
import { normalizeRoute, routeMatches, routesInFile, scanCodeRoutes, buildCoverage } from '../src/coverage/coverage.mjs';
import { workflowYaml, summaryMarkdown, agentRepo, readCiConfig, saveCiConfig } from '../src/ci/ci.mjs';
import { readSecrets } from '../src/flow/secrets.mjs';
import { createFeature, createFlow } from '../src/graph/project.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'oas-p9-'));

test('broken-server tests: the calls of a flow, what to try, and the verdicts', () => {
  const flow = { steps: [
    { id: 'n1', action: 'goto', url: 'http://a.test/checkout', apiCalls: [{ method: 'GET', pattern: '/api/cart', response: { schema: { type: 'array' } } }] },
    { id: 'n2', action: 'click', label: 'Click "Pay now"', requests: [{ method: 'POST', pattern: '/api/pay' }] },
  ] };
  const calls = flowCalls(flow);
  assert.deepEqual(calls.map((c) => [c.method, c.pattern, c.write, c.array]), [['GET', '/api/cart', false, true], ['POST', '/api/pay', true, null]]);
  assert.deepEqual(kindsFor(calls[0]), ['error', 'empty']);
  assert.deepEqual(kindsFor(calls[1]), ['error', 'offline', 'slow']);
  assert.deepEqual(kindsFor(calls[1], ['empty', 'unauthorized']), ['unauthorized'], 'a write is never "empty"');
  const pay = calls[1];
  const cart = calls[0];
  assert.equal(judge(pay, 'error', null, false), 'not-called');
  assert.equal(judge(pay, 'error', { messages: ['Payment failed, please try again'] }, false), 'handled');
  assert.equal(judge(pay, 'error', { messages: [], wentOn: true }, false), 'false-success');
  assert.equal(judge(pay, 'error', { messages: [] }, true), 'false-success', 'the flow passed although the payment failed');
  assert.equal(judge(pay, 'offline', { messages: [], busy: true, pageErrors: ['Failed to fetch'] }, false), 'stuck');
  assert.equal(judge(pay, 'offline', { messages: [], busy: false, pageErrors: ['Failed to fetch'] }, false), 'broken');
  assert.equal(judge(pay, 'error', { messages: [], blank: true }, false), 'broken');
  assert.equal(judge(cart, 'error', { messages: [] }, true), 'silent', 'a read that fails quietly');
  assert.equal(judge(cart, 'empty', { messages: [], pageErrors: [] }, false), 'handled');
  assert.equal(judge(cart, 'empty', { messages: [], pageErrors: ["Cannot read properties of undefined (reading 'map')"] }, false), 'broken');
  assert.equal(judge(pay, 'slow', { busy: true }, true), 'handled');
  assert.equal(judge(pay, 'slow', { busy: false }, true), 'no-feedback');
  assert.equal(faultLine({ call: 'POST /api/pay', kind: 'error', ok: false, verdict: 'false-success', text: 'the page went on as if it worked', messages: [], issue: 'ISS-0003' }), '✗ POST /api/pay fails with a server error (500) → the page went on as if it worked (ISS-0003)');
});

test('coverage: routes from code of many frameworks', () => {
  assert.equal(normalizeRoute('/orders/[id]'), '/orders/:param');
  assert.equal(normalizeRoute('orders/:id/edit'), '/orders/:param/edit');
  assert.equal(normalizeRoute('/users/{userId}'), '/users/:param');
  assert.equal(normalizeRoute('/docs/[...slug]'), '/docs/**');
  assert.equal(normalizeRoute('/Orders/123'), '/orders/:param');
  assert.equal(normalizeRoute('/'), '/');
  assert.ok(routeMatches('/orders/:param', '/orders/42'));
  assert.ok(!routeMatches('/orders/:param', '/orders'));
  assert.ok(routeMatches('/docs/**', '/docs/a/b'));
  assert.ok(!routeMatches('/', '/orders'));
  const rr = routesInFile('src/App.tsx', '<Routes><Route path="/orders" element={<O/>} /><Route path="/orders/:id" element={<D/>} /></Routes>');
  assert.deepEqual(rr.map((r) => [r.kind, r.route]), [['page', '/orders'], ['page', '/orders/:param']]);
  assert.deepEqual(routesInFile('src/app/app-routing.module.ts', "const routes = [{ path: 'customers', component: C }, { path: 'customers/:id', component: D }]").map((r) => r.route), ['/customers', '/customers/:param']);
  assert.deepEqual(routesInFile('server/api.js', "app.get('/api/orders', list)\nrouter.post('/api/orders', create)\napp.get('/health', ok)").map((r) => [r.kind, r.method, r.route]), [['api', 'GET', '/api/orders'], ['api', 'POST', '/api/orders'], ['page', 'GET', '/health']]);
  assert.deepEqual(routesInFile('pages/orders/[id].tsx', 'export default function P() {}').map((r) => [r.kind, r.route]), [['page', '/orders/:param']]);
  assert.deepEqual(routesInFile('pages/api/pay.ts', 'export default function h() {}').map((r) => [r.kind, r.route]), [['api', '/api/pay']]);
  assert.deepEqual(routesInFile('app/(shop)/cart/page.tsx', 'export default function P() {}').map((r) => r.route), ['/cart']);
  assert.deepEqual(routesInFile('app/api/items/route.ts', 'export async function GET() {}\nexport async function POST() {}').map((r) => [r.method, r.route]), [['GET', '/api/items'], ['POST', '/api/items']]);
  assert.deepEqual(routesInFile('app.py', "@app.route('/login', methods=['GET', 'POST'])\ndef login(): pass\n@router.get('/api/items/{id}')").map((r) => [r.kind, r.method, r.route]), [['page', 'GET', '/login'], ['api', 'POST', '/login'], ['api', 'GET', '/api/items/:param']]);
  assert.deepEqual(routesInFile('shop/urls.py', "urlpatterns = [path('orders/<int:pk>/', v), path('api/items/', w)]").map((r) => [r.kind, r.route]), [['page', '/orders/:param'], ['api', '/api/items']]);
  assert.deepEqual(routesInFile('OrderController.java', '@GetMapping("/api/orders/{id}")\n@PostMapping(value = "/api/orders")').map((r) => [r.method, r.route]), [['GET', '/api/orders/:param'], ['POST', '/api/orders']]);
  assert.deepEqual(routesInFile('config/routes.rb', "get '/reports', to: 'r#index'\n  post 'api/orders', to: 'o#create'").map((r) => [r.kind, r.route]), [['page', '/reports'], ['api', '/api/orders']]);
  assert.deepEqual(routesInFile('src/orders.controller.ts', "@Controller('orders')\nclass C { @Get(':id') one() {} @Post() add() {} }").map((r) => [r.method, r.route]), [['GET', '/orders/:param'], ['POST', '/orders']]);
});

test('coverage: what the flows test against what the app has', () => {
  const cwd = tmp();
  try {
    const repo = path.join(cwd, 'app');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'node_modules', 'x'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'node_modules', 'x', 'r.js'), "app.get('/api/ignored', f)");
    fs.writeFileSync(path.join(repo, 'src', 'App.jsx'), '<Route path="/checkout" /><Route path="/orders/:id" /><Route path="/admin" />');
    fs.writeFileSync(path.join(repo, 'src', 'server.js'), "app.get('/api/cart', a)\napp.post('/api/pay', b)\napp.delete('/api/orders/:id', c)");
    assert.equal(scanCodeRoutes(repo).routes.length, 6);
    const { feature } = createFeature(cwd, { name: 'Shop' });
    const { flow } = createFlow(cwd, { featureId: feature.id, name: 'Pay', url: 'http://a.test/checkout' });
    fs.writeFileSync(path.join(cwd, flow.flowPath), JSON.stringify({ id: flow.id, name: 'Pay', version: 2, startUrl: 'http://a.test/checkout', entry: 'n1', edges: [{ from: 'n1', to: 'n2', kind: 'next' }, { from: 'n2', to: 'n3', kind: 'next' }], steps: [
      { id: 'n1', action: 'goto', url: 'http://a.test/checkout', apiCalls: [{ method: 'GET', pattern: '/api/cart' }] },
      { id: 'n2', action: 'click', url: 'http://a.test/checkout', requests: [{ method: 'POST', pattern: '/api/pay' }], result: { url: 'http://a.test/orders/7', observed: true } },
      { id: 'n3', action: 'assert_text', value: 'Thanks', url: 'http://a.test/checkout' },
    ] }));
    fs.writeFileSync(path.join(cwd, 'automation', 'explore.json'), JSON.stringify({ pages: [{ path: '/help', title: 'Help' }, { path: '/checkout', title: 'Checkout' }] }));
    const map = buildCoverage(cwd, { repo });
    const page = (r) => map.pages.find((p) => p.route === r);
    const api = (m, r) => map.apis.find((a) => a.method === m && a.route === r);
    assert.equal(page('/checkout').level, 'checked');
    assert.deepEqual(page('/checkout').sources.sort(), ['code', 'explore', 'flow']);
    assert.equal(page('/orders/:param').level, 'visited', 'a page an action led to');
    assert.equal(page('/admin').level, 'none');
    assert.equal(page('/help').level, 'none');
    assert.equal(api('POST', '/api/pay').level, 'checked');
    assert.equal(api('GET', '/api/cart').level, 'called');
    assert.equal(api('DELETE', '/api/orders/:param').level, 'none');
    assert.equal(map.apis.some((a) => a.route === '/api/ignored'), false, 'node_modules is skipped');
    assert.deepEqual(map.summary.pages, { total: 4, checked: 1, visited: 1, none: 2, percent: 50 });
    assert.deepEqual(map.summary.apis, { total: 3, checked: 1, called: 1, none: 1, percent: 67 });
    assert.equal(map.areas[0].area, 'admin', 'the least tested area first');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('pull-request checks: the workflow, the comment, the settings, secrets from the job', () => {
  assert.equal(agentRepo().slug, 'shashi-faced/opscode-automation-studio');
  const y = workflowYaml({ parallel: 4, env: 'staging' }, { slug: 'o/agent' });
  assert.match(y, /^name: Automation Studio$/m);
  assert.match(y, /  pull_request:\n  schedule:\n    - cron: '0 2 \* \* \*'/);
  assert.match(y, /npm install -g "git\+https:\/\/\$\{TOKEN:\+x-access-token:\$TOKEN@\}github\.com\/o\/agent\.git#main"/);
  assert.match(y, /opscode-automation ci --base "origin\/\$\{\{ github\.base_ref \}\}" --out "\$GITHUB_WORKSPACE\/automation-ci" --parallel 4 --env staging\n/);
  assert.match(y, /opscode-automation ci --all --out "\$GITHUB_WORKSPACE\/automation-ci" --parallel 4 --env staging\n/);
  assert.match(y, /OPSCODE_AUTOMATION_SECRETS: \$\{\{ secrets\.AUTOMATION_SECRETS \}\}/);
  assert.match(y, /gh pr comment \$\{\{ github\.event\.pull_request\.number \}\} --body-file automation-ci\/summary\.md --edit-last/);
  assert.doesNotMatch(y, /Start the app/);
  const s = workflowYaml({ start: 'npm ci && npm start', waitFor: 'http://localhost:3000', baseUrl: 'http://localhost:3000', nightly: '', workspace: 'web', failOn: 'never' }, { slug: 'o/a' });
  assert.match(s, /\(npm ci && npm start\) > app\.log 2>&1 &\n {10}for i in \$\(seq 1 120\); do curl -sf 'http:\/\/localhost:3000'/);
  assert.match(s, /--base-url http:\/\/localhost:3000 --fail-on never --cwd web/);
  assert.doesNotMatch(s, /schedule:/);

  const fail = summaryMarkdown({ source: 'origin/main...HEAD', affected: { changedFiles: 3, total: 9, unmatched: ['src/x.ts'], flows: [{ flowId: 'a', strength: 'strong', reasons: ['src/pay.ts changes /api/pay'] }, { flowId: 'b', strength: 'needed', reasons: ['runs first for Pay'] }] }, batch: { ok: false, passedFlows: 1, totalFlows: 2, report: 'automation/reports/b.html', results: [{ flowId: 'b', flowName: 'Sign in', status: 'pass', durationMs: 2100 }, { flowId: 'a', flowName: 'Pay', status: 'fail', failedStep: { label: 'Click Pay', error: 'Server call failed: POST /api/pay -> 500' }, issues: { opened: ['ISS-0004'] } }] } });
  assert.match(fail, /^## ❌ Automation Studio: 1 of 2 flows passed$/m);
  assert.match(fail, /Changed: 3 files \(`origin\/main\.\.\.HEAD`\) → 2 of 9 flows \(1 use what changed, 1 run first\)\./);
  assert.match(fail, /\| ✅ \| Sign in \| runs first for Pay \| 2\.1 s \|/);
  assert.match(fail, /\| ❌ \| Pay \| src\/pay\.ts changes \/api\/pay \| "Click Pay": Server call failed: POST \/api\/pay -> 500 \(ISS-0004\) \|/);
  assert.match(fail, /Not covered by any flow: `src\/x\.ts`\./);
  assert.match(fail, /automation-report/);
  assert.match(summaryMarkdown({ source: 'x', affected: { changedFiles: 1, total: 3, flows: [], unmatched: [] }, batch: null }), /## ✅ Automation Studio: no flow to run/);

  const cwd = tmp();
  try {
    assert.equal(readCiConfig(cwd).parallel, 3);
    saveCiConfig(cwd, { parallel: 2, env: 'staging', junk: 1 });
    assert.deepEqual([readCiConfig(cwd).parallel, readCiConfig(cwd).env, readCiConfig(cwd).junk], [2, 'staging', undefined]);
    fs.writeFileSync(path.join(cwd, 'automation', '.secrets.json'), '{"a":"1","b":"2"}');
    process.env.OPSCODE_AUTOMATION_SECRETS = '{"b":"job","c":"3"}';
    assert.deepEqual(readSecrets(cwd), { a: '1', b: 'job', c: '3' });
  } finally {
    delete process.env.OPSCODE_AUTOMATION_SECRETS;
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
