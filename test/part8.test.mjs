import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { failureKind, fixFor, findFlakySteps, applyFlakyFixes, undoFlakyFixes, changeText } from '../src/runner/flaky.mjs';
import { mayRetry } from '../src/runner/executor.mjs';
import { words, routeOf, globRe, parsePatch, flowFacts, affectedFlows } from '../src/impact/affected.mjs';
import { createFeature, createFlow, loadProject, saveProject } from '../src/graph/project.mjs';
import { runAlert, scrapeAlert, alertText, setChannel, readAlerts, sendAlert, changeLine } from '../src/alerts/alerts.mjs';
import { buildMessage } from '../src/alerts/smtp.mjs';
import { startSmtpCatcher } from '../src/inbox/inbox.mjs';
import { watchChanges, trendOf, saveRun } from '../src/scrape/store.mjs';
import { writeRunReport, writeBatchReport } from '../src/report/report.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'oas-p8-'));

test('flaky: kinds of failure and the fix for each', () => {
  assert.equal(failureKind('Could not find the element for step n3 "Click Save"'), 'slow-element');
  assert.equal(failureKind('locator.click: Timeout 5000ms exceeded.'), 'slow-element');
  assert.equal(failureKind('<div class="overlay"> intercepts pointer events'), 'not-ready');
  assert.equal(failureKind('Expected this step to lead to a.test/orders/:id, but the page is a.test/orders/new'), 'slow-page');
  assert.equal(failureKind('Server call failed: POST /api/orders -> 500'), 'server');
  assert.equal(failureKind('Email already registered'), 'data');
  assert.equal(failureKind('something odd'), 'other');
  const slow = fixFor({ action: 'click' }, ['slow-element', 'slow-element', 'other']);
  assert.deepEqual(slow.change, { timeoutMs: 15000, waitBefore: 'networkidle' });
  assert.deepEqual(fixFor({ action: 'click', timeoutMs: 12000 }, ['slow-element']).change.timeoutMs, 24000);
  assert.deepEqual(fixFor({ action: 'fill' }, ['not-ready']).change, { retry: { times: 2, delayMs: 700 }, waitBefore: 'load' });
  assert.equal(fixFor({ action: 'click' }, ['server', 'server']).change, null, 'a server failure is not hidden');
  assert.equal(fixFor({ action: 'fill' }, ['data']).change, null);
  assert.match(changeText(slow.change), /wait for the page's requests first, wait up to 15 s for the element/);
});

test('flaky: retry only when the action did not happen', () => {
  const page = { url: () => 'http://a.test/orders/new' };
  const err = new Error('Could not find the element for step n4');
  assert.equal(mayRetry({}, 'click', err, 'http://a.test/orders/new', page, { networkCalls: [{ method: 'GET' }] }), true);
  assert.equal(mayRetry({}, 'click', err, 'http://a.test/orders/new', page, { networkCalls: [{ method: 'POST' }] }), false, 'a Save is never sent twice');
  assert.equal(mayRetry({}, 'click', err, 'http://a.test/customers', page, {}), false, 'the page changed: the click happened');
  assert.equal(mayRetry({}, 'click', new Error('Server call failed: POST /x -> 500'), null, page, {}), false);
  assert.equal(mayRetry({}, 'goto', err, null, page, {}), false);
});

test('flaky: found in the run history, applied and undone', () => {
  const cwd = tmp();
  try {
    const flowFile = path.join(cwd, 'flow.json');
    fs.writeFileSync(flowFile, JSON.stringify({ id: 'checkout', name: 'Checkout', version: 2, entry: 'n1', steps: [{ id: 'n1', action: 'goto', url: 'http://a.test/late' }, { id: 'n2', action: 'click', label: 'Click "Continue"', timeoutMs: 5000 }], edges: [{ from: 'n1', to: 'n2', kind: 'next' }] }));
    const runs = path.join(cwd, 'automation', 'runs');
    const write = (i, ok, err) => {
      fs.mkdirSync(path.join(runs, `run-${1000 + i}-checkout`), { recursive: true });
      fs.writeFileSync(path.join(runs, `run-${1000 + i}-checkout`, 'run-summary.json'), JSON.stringify({ runId: `run-${1000 + i}-checkout`, flowId: 'checkout', flowName: 'Checkout', ok, results: [{ nodeId: 'n1', status: 'passed' }, { nodeId: 'n2', status: ok ? 'passed' : 'failed', error: err }] }));
    };
    write(1, true); write(2, false, 'Could not find the element for step n2'); write(3, true); write(4, true);
    const resolveFlowPath = () => flowFile;
    const list = findFlakySteps(cwd, { resolveFlowPath });
    assert.equal(list.length, 1);
    assert.equal(list[0].id, 'checkout:n2');
    assert.equal(list[0].kind, 'slow-element');
    assert.deepEqual([list[0].failed, list[0].passed, list[0].rate], [1, 3, 25]);
    const r = applyFlakyFixes(cwd, list, { resolveFlowPath });
    assert.equal(r.done.length, 1);
    let node = JSON.parse(fs.readFileSync(flowFile, 'utf8')).steps[1];
    assert.equal(node.timeoutMs, 15000);
    assert.equal(node.waitBefore, 'networkidle');
    assert.equal(node.flakyFix.prev.timeoutMs, 5000);
    assert.equal(findFlakySteps(cwd, { resolveFlowPath })[0].applied, true);
    undoFlakyFixes(cwd, ['checkout:n2'], { resolveFlowPath });
    node = JSON.parse(fs.readFileSync(flowFile, 'utf8')).steps[1];
    assert.deepEqual([node.timeoutMs, node.waitBefore, node.flakyFix], [5000, undefined, undefined]);
    assert.equal(findFlakySteps(cwd, { resolveFlowPath, minRuns: 5 }).length, 0, 'too few runs');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('change impact: words, routes, globs, patches', () => {
  assert.deepEqual(words('src/pages/orders/OrderForm.tsx'), ['order', 'order']);
  assert.deepEqual(words('/api/customers/:id'), ['customer']);
  assert.equal(routeOf('https://a.test/#/auth/login?x=1'), '/auth/login');
  assert.equal(routeOf('https://a.test/orders/12/edit'), '/orders/12/edit');
  assert.ok(globRe('src/billing/**').test('src/billing/a/b.ts'));
  assert.ok(globRe('src/*.css').test('src/app.css'));
  assert.ok(!globRe('src/*.css').test('src/x/app.css'));
  const files = parsePatch('diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-const x = "/orders"\n+const x = "/orders/new"\n context\ndiff --git a/README.md b/README.md\n+++ b/README.md\n+hello\n');
  assert.deepEqual(Object.keys(files), ['src/a.ts', 'README.md']);
  assert.equal(files['src/a.ts'], 'const x = "/orders"\nconst x = "/orders/new"\n');
  const facts = flowFacts({ startUrl: 'https://a.test/#/orders/new', steps: [{ id: 'n1', action: 'click', url: 'https://a.test/orders/123/edit', requests: [{ method: 'POST', pattern: '/api/orders/:id' }], selectorSet: { ariaSelector: { role: 'button', name: 'Save order' }, domContext: { id: 'mat-input-0' } } }] });
  assert.deepEqual(facts.routes, ['/orders/new', '/orders']);
  assert.deepEqual(facts.apis, ['/api/orders']);
  assert.deepEqual(facts.texts, ['Save order']);
});

test('change impact: the flows a change affects, and what they need first', () => {
  const cwd = tmp();
  try {
    const { feature: auth } = createFeature(cwd, { name: 'Authentication' });
    const { feature: orders } = createFeature(cwd, { name: 'Orders' });
    const { feature: cust } = createFeature(cwd, { name: 'Customers' });
    const mk = (featureId, name, steps) => {
      const { flow } = createFlow(cwd, { featureId, name, url: 'http://a.test/' });
      const fp = path.join(cwd, flow.flowPath);
      fs.writeFileSync(fp, JSON.stringify({ id: flow.id, name, version: 2, startUrl: steps[0].url, entry: 'n1', steps, edges: [] }));
      return flow;
    };
    const signIn = mk(auth.id, 'Sign in', [{ id: 'n1', action: 'goto', url: 'http://a.test/login' }, { id: 'n2', action: 'fill', fieldName: 'Email', selectorSet: { domContext: { label: 'Email' } } }]);
    const create = mk(orders.id, 'Create order', [{ id: 'n1', action: 'goto', url: 'http://a.test/orders/new' }, { id: 'n2', action: 'click', selectorSet: { ariaSelector: { role: 'button', name: 'Place order' } }, requests: [{ method: 'POST', pattern: '/api/orders' }] }]);
    const customer = mk(cust.id, 'Register customer', [{ id: 'n1', action: 'goto', url: 'http://a.test/customers/new' }]);
    const project = loadProject(cwd);
    project.canvasLayout = { ...(project.canvasLayout || {}), edges: [{ type: 'depends-on', source: `flow:${signIn.id}`, target: `flow:${create.id}` }] };
    saveProject(cwd, project);
    const run = (files) => affectedFlows(cwd, { files }, {});
    // the changed lines name an API path the flow calls
    let r = run({ 'server/routes/orders.js': "router.post('/api/orders', create)\n" });
    assert.deepEqual(r.flows.map((f) => [f.flowName, f.strength]), [['Create order', 'strong'], ['Sign in', 'needed']]);
    // the changed lines name a button the flow clicks
    r = run({ 'src/components/Checkout.tsx': '<button>Place order</button>\n' });
    assert.equal(r.flows[0].flowName, 'Create order');
    assert.match(r.flows[0].reasons[0], /"Place order"/);
    // only the file path looks like the pages: weak
    r = run({ 'src/pages/customers/List.tsx': '' });
    assert.deepEqual(r.flows.map((f) => [f.flowName, f.strength]), [['Register customer', 'weak']]);
    // shared files affect every flow; docs and tests none
    r = run({ 'package.json': '', 'docs/setup.md': '', 'src/orders.test.ts': '' });
    assert.equal(r.flows.length, 3);
    assert.deepEqual(r.ignored, ['docs/setup.md', 'src/orders.test.ts']);
    // affects.json maps files to flows or features
    fs.writeFileSync(path.join(cwd, 'automation', 'affects.json'), JSON.stringify({ 'src/billing/**': ['feature:Customers'] }));
    r = run({ 'src/billing/tax.ts': 'export const rate = 0.18\n', 'src/misc/util.ts': 'x\n' });
    assert.deepEqual(r.flows.map((f) => f.flowName), ['Register customer']);
    assert.deepEqual(r.unmatched, ['src/misc/util.ts']);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('alerts: text of a batch, a scraper, channels with secrets, webhook and email', async () => {
  const cwd = tmp();
  const posts = [];
  const hook = http.createServer((req, res) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => { posts.push(JSON.parse(Buffer.concat(c).toString())); res.end('ok'); }); });
  await new Promise((r) => hook.listen(0, '127.0.0.1', r));
  const smtp = await startSmtpCatcher({ port: 0, dir: path.join(cwd, 'inbox') });
  try {
    const batch = { totalFlows: 3, env: 'staging', results: [
      { flowName: 'Sign in', status: 'pass' },
      { flowName: 'Create order', status: 'fail', failedStep: { label: 'Click Save', error: 'Server call failed: POST /api/orders -> 500' }, issues: { opened: ['ISS-0001'] } },
      { flowName: 'Reports', status: 'idle', summary: 'Skipped' },
    ] };
    const a = runAlert(cwd, batch, { title: 'Nightly regression' });
    assert.equal(a.level, 'fail');
    assert.equal(a.title, 'Nightly regression: 1 of 3 flows failed (on staging)');
    assert.match(alertText(a), /• Create order: step "Click Save": Server call failed: POST \/api\/orders -> 500 \(ISS-0001\)/);
    assert.match(alertText(a), /Skipped: Reports/);
    assert.equal(runAlert(cwd, { totalFlows: 1, results: [{ flowName: 'x', status: 'pass' }] }, {}), null, 'a pass is quiet by default');
    const s = scrapeAlert({ name: 'Products' }, { rows: [1, 2], watch: { items: [{ kind: 'changed', name: 'Desk Lamp', field: 'price', from: 499, to: 449, pct: -10 }] }, checks: [] });
    assert.match(alertText(s), /Scraper Products: 1 change \(2 items\)\n• Desk Lamp: price 499 → 449 \(-10%\)/);
    assert.equal(changeLine({ kind: 'below', name: 'Pen', field: 'price', to: 90, from: 120, limit: 100 }), 'Pen: price 90 is below 100 (was 120)');

    const ch = setChannel(cwd, { id: 'Team Hook', type: 'webhook', url: `http://127.0.0.1:${hook.address().port}/x` });
    assert.equal(ch.id, 'team-hook');
    assert.equal(ch.url, '{{secret:alerts.team-hook}}', 'the url is a secret');
    assert.doesNotMatch(fs.readFileSync(path.join(cwd, 'automation', 'alerts.json'), 'utf8'), /127\.0\.0\.1/);
    setChannel(cwd, { id: 'qa', type: 'email', to: 'qa@acme.io, lead@acme.io', smtp: { host: '127.0.0.1', port: smtp.port, from: 'Automation <bot@acme.io>' } });
    assert.throws(() => setChannel(cwd, { type: 'email', to: 'nope', smtp: { host: 'x' } }), /Not an email/);
    assert.throws(() => setChannel(cwd, { type: 'pager', url: 'x' }), /Channel type/);
    fs.mkdirSync(path.join(cwd, 'automation', 'reports'), { recursive: true });
    fs.writeFileSync(path.join(cwd, 'automation', 'reports', 'r.html'), '<html><title>Report R</title></html>');
    const sent = await sendAlert(cwd, { ...a, report: 'automation/reports/r.html' });
    assert.deepEqual(sent.map((x) => [x.channel, x.ok, x.error]), [['team-hook', true, undefined], ['qa', true, undefined]]);
    assert.equal(posts[0].title, a.title);
    assert.match(posts[0].text, /Create order/);
    const mails = fs.readdirSync(path.join(cwd, 'inbox')).map((n) => JSON.parse(fs.readFileSync(path.join(cwd, 'inbox', n), 'utf8')));
    assert.equal(mails.length, 1);
    assert.equal(mails[0].subject, a.title);
    assert.deepEqual(mails[0].to, ['qa@acme.io', 'lead@acme.io']);
    assert.match(mails[0].text, /Create order/);
    assert.match(mails[0].html, /Report R/, 'the report is attached');
    // triggers: with failure off, this alert goes nowhere
    const cfg = readAlerts(cwd);
    fs.writeFileSync(path.join(cwd, 'automation', 'alerts.json'), JSON.stringify({ ...cfg, on: { ...cfg.on, failure: false, newIssue: false } }));
    assert.deepEqual(await sendAlert(cwd, a), []);
    assert.match(buildMessage({ from: 'a@b.c', to: ['x@y.z'], subject: 'Héllo', text: 'hi' }), /Subject: =\?UTF-8\?B\?/);
  } finally {
    hook.close();
    await smtp.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('scraper watch rules and trends', () => {
  const prev = [{ url: 'u1', name: 'Desk Lamp', price: 500 }, { url: 'u2', name: 'Chair', price: 1000 }, { url: 'u3', name: 'Pen', price: 120 }];
  const cur = [{ url: 'u1', name: 'Desk Lamp', price: 480 }, { url: 'u2', name: 'Chair', price: 800 }, { url: 'u3', name: 'Pen', price: 90 }, { url: 'u4', name: 'Clock', price: 300 }];
  const all = watchChanges({}, prev, cur, 'url').items;
  assert.deepEqual(all.map((c) => c.kind), ['added', 'changed', 'changed', 'changed']);
  const drops = watchChanges({ added: false, fields: ['price'], minChangePct: 10, direction: 'down' }, prev, cur, 'url').items;
  assert.deepEqual(drops.map((c) => [c.name, c.from, c.to, c.pct]), [['Chair', 1000, 800, -20], ['Pen', 120, 90, -25]]);
  const below = watchChanges({ added: false, removed: false, changed: false, below: { price: 100 } }, prev, cur, 'url').items;
  assert.deepEqual(below.map((c) => [c.kind, c.name, c.to]), [['below', 'Pen', 90]]);
  assert.deepEqual(watchChanges({}, null, cur, 'url').items, [], 'the first run only sets the start');

  const cwd = tmp();
  try {
    const spec = { id: 'products', name: 'Products', fields: { url: 'a@href', price: { selector: '.p', type: 'price' } } };
    saveRun(cwd, spec, { runId: 'scrape-1', at: '2026-11-28T10:00:00Z', ok: true, rows: prev, pages: [] });
    saveRun(cwd, spec, { runId: 'scrape-2', at: '2026-11-29T10:00:00Z', ok: true, rows: cur, pages: [] });
    const t = trendOf(cwd, 'products', null, { top: 2 });
    assert.equal(t.field, 'price');
    assert.deepEqual(t.runs.map((r) => [r.count, r.min, r.max]), [[3, 120, 1000], [4, 90, 800]]);
    assert.deepEqual(t.series.map((x) => [x.name, x.points.map((p) => p.v)]), [['Chair', [1000, 800]], ['Pen', [120, 90]]]);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('reports: a run with its steps, a batch with its flows', () => {
  const cwd = tmp();
  try {
    const runDir = path.join(cwd, 'automation', 'runs', 'run-1-checkout');
    fs.mkdirSync(path.join(runDir, 'steps'), { recursive: true });
    fs.mkdirSync(path.join(runDir, 'failures'), { recursive: true });
    fs.writeFileSync(path.join(runDir, 'steps', 'step-1.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    fs.writeFileSync(path.join(runDir, 'failures', 'step-2-failure.png'), Buffer.from([0x89, 0x50]));
    const run = { runId: 'run-1-checkout', runDir, flowId: 'checkout', flowName: 'Checkout <b>', timestamp: '2026-11-30T10:00:00Z', ok: false, durationMs: 4200, passedSteps: 1, failedSteps: 1, env: 'staging',
      dataUsed: [{ nodeId: 'n1', field: 'Email', value: 'a@b.io', source: 'generate' }],
      results: [{ stepIndex: 1, nodeId: 'n1', description: 'Fill Email', status: 'passed', durationMs: 300, shot: 'steps/step-1.jpg', retries: 1 }, { stepIndex: 2, nodeId: 'n2', label: 'Click Save', status: 'failed', error: 'Server call failed: POST /api/x -> 500', failureScreenshot: path.join(runDir, 'failures', 'step-2-failure.png'), pageMessages: ['Could not save'] }],
      pages: [{ nodeId: 'n1', url: 'http://a.test/x', loadMs: 900, lcpMs: 1200 }] };
    fs.writeFileSync(path.join(runDir, 'run-summary.json'), JSON.stringify(run));
    const local = writeRunReport(cwd, run);
    assert.equal(local.file, 'automation/runs/run-1-checkout/report.html');
    const html = fs.readFileSync(path.join(cwd, local.file), 'utf8');
    assert.match(html, /Checkout &lt;b&gt;: failed/);
    assert.match(html, /src="steps\/step-1\.jpg"/);
    assert.match(html, /typed “a@b\.io” <span class="tag">generate<\/span>/);
    assert.match(html, /retried 1×/);
    assert.match(html, /The page said:<\/b> “Could not save”/);
    const shared = writeRunReport(cwd, run, { share: true });
    assert.match(fs.readFileSync(path.join(cwd, shared.file), 'utf8'), /src="data:image\/jpeg;base64,/);
    const b = writeBatchReport(cwd, { batchId: 'batch-1', totalFlows: 2, passedFlows: 1, startedAt: '2026-11-30T10:00:00Z', durationMs: 9000, parallel: 2, results: [{ flowName: 'Checkout <b>', status: 'fail', runId: 'run-1-checkout', failedStep: { label: 'Click Save', error: 'boom' } }, { flowName: 'Sign in', status: 'pass' }] }, { title: 'Nightly' });
    const bh = fs.readFileSync(path.join(cwd, b.file), 'utf8');
    assert.match(bh, /Nightly: 1 of 2 flows passed/);
    assert.match(bh, /2 at a time/);
    assert.match(bh, /href="#run-1-checkout"/);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
