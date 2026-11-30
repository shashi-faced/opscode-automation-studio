// End to end for 0.8.0 in a real headless Chrome: a flaky step found in the history and fixed,
// three flows at once (dependency order kept) with a shareable report, alerts to a webhook and by
// email, the flows a change affects (a diff and a git range), and a price-drop alert from a scraper.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { startHarness, tool, CHROME } from './fixtures/harness.mjs';
import { startSmtpCatcher } from '../src/inbox/inbox.mjs';

test('E2E 0.8.0: flaky fixes, parallel runs, reports, alerts, change impact, scraper alerts', { skip: !CHROME && 'no Chrome/Chromium installed' }, async (t) => {
  const h = await startHarness();
  const { site, ws, env } = h;
  const posts = [];
  const hook = http.createServer((req, res) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => { posts.push(JSON.parse(Buffer.concat(c).toString())); res.end('ok'); }); });
  await new Promise((r) => hook.listen(0, '127.0.0.1', r));
  const inboxDir = path.join(h.tmp, 'alert-inbox');
  const smtp = await startSmtpCatcher({ port: 0, dir: inboxDir });
  const mails = () => { try { return fs.readdirSync(inboxDir).map((n) => JSON.parse(fs.readFileSync(path.join(inboxDir, n), 'utf8'))); } catch { return []; } };
  const step = async (s) => { const r = await tool(env, ws, 'automation_step', s); assert.equal(r.ok, true, r.text); return r; };
  const record = async (url, flowName, featureName, steps) => {
    assert.equal((await tool(env, ws, 'automation_record_start', { url, flowName, featureName })).ok, true);
    for (const s of steps) await step(s);
    const stop = await tool(env, ws, 'automation_record_stop');
    assert.equal(stop.ok, true, stop.text);
  };
  try {
    await t.test('record three flows', async () => {
      await record(`${site.url}/late`, 'Continue checkout', 'Checkout', [{ action: 'click', target: { role: 'button', name: 'Continue' } }, { action: 'assert_text', value: 'Order placed' }]);
      await record(`${site.url}/reports`, 'Open reports', 'Reports', [{ action: 'assert_text', value: 'Monthly report' }]);
      await record(`${site.url}/prices`, 'Open prices', 'Catalogue', [{ action: 'assert_text', value: 'Desk Lamp' }]);
    });

    await t.test('a step that fails now and then is found in the history and fixed', async () => {
      const ok3 = await tool(env, ws, 'automation_flow_run', { flow: 'Continue checkout', times: 3, healing: 'off' });
      assert.equal(ok3.ok, true, ok3.text);
      site.bugs.lateButtonMs = 11000;
      const bad = await tool(env, ws, 'automation_flow_run', { flow: 'Continue checkout', healing: 'off' });
      assert.equal(bad.ok, false, 'the button came too late');
      const list = await tool(env, ws, 'automation_flaky', {});
      assert.equal(list.data.flaky.length, 1, list.text);
      const f = list.data.flaky[0];
      assert.equal(f.kind, 'slow-element', JSON.stringify(f.errors));
      assert.deepEqual([f.failed, f.passed], [1, 3]);
      assert.deepEqual(f.change, { timeoutMs: 15000, waitBefore: 'networkidle' });
      const ap = await tool(env, ws, 'automation_flaky', { action: 'apply', ids: [f.id] });
      assert.equal(ap.ok, true, ap.text);
      const fixed = await tool(env, ws, 'automation_flow_run', { flow: 'Continue checkout', healing: 'off' });
      site.bugs.lateButtonMs = 0;
      assert.equal(fixed.ok, true, fixed.text);
      assert.match(fixed.text, /Report: automation\/runs\/run-\d+-[\w-]+\/report\.html/);
      const report = fs.readFileSync(path.join(ws, fixed.data.report), 'utf8');
      assert.match(report, /Continue checkout: passed/);
      assert.match(report, /src="steps\/step-\d\.jpg"/);
      assert.equal((await tool(env, ws, 'automation_flaky', {})).data.flaky[0].applied, true);
    });

    await t.test('alert channels: a webhook and email (the URL is kept as a secret)', async () => {
      const a = await tool(env, ws, 'automation_alerts', { action: 'set', channel: { id: 'team', type: 'webhook', url: `http://127.0.0.1:${hook.address().port}/alerts` } });
      assert.equal(a.ok, true, a.text);
      assert.equal(a.data.url, '{{secret:alerts.team}}');
      assert.equal((await tool(env, ws, 'automation_alerts', { action: 'set', channel: { id: 'qa', type: 'email', to: ['qa@acme.io'], smtp: { host: '127.0.0.1', port: smtp.port, from: 'bot@acme.io' } } })).ok, true);
      const tst = await tool(env, ws, 'automation_alerts', { action: 'test', id: 'team' });
      assert.equal(tst.ok, true, tst.text);
      assert.equal(posts.pop().title, 'Automation Studio: test alert');
    });

    await t.test('three flows at once, in dependency order, with a report and alerts', async () => {
      const proj = JSON.parse(fs.readFileSync(path.join(ws, 'automation', 'project.json'), 'utf8'));
      const id = (name) => proj.features.flatMap((f) => f.flows).find((f) => f.name === name).id;
      proj.canvasLayout = { ...(proj.canvasLayout || {}), edges: [...(proj.canvasLayout?.edges || []), { id: 'dep1', type: 'depends-on', source: `flow:${id('Open reports')}`, target: `flow:${id('Open prices')}` }] };
      fs.writeFileSync(path.join(ws, 'automation', 'project.json'), JSON.stringify(proj, null, 2));
      site.bugs.reportsDown = true;
      const b = await tool(env, ws, 'automation_batch_run', { parallel: 3, continueOnError: true, title: 'Nightly', headless: true });
      site.bugs.reportsDown = false;
      assert.equal(b.ok, false);
      assert.match(b.text, /Batch run FAILED: 2\/3 flows passed \(1 failed\) in [\d.]+s, 3 at a time/);
      assert.match(b.text, /✗ Open reports: .*Monthly report/);
      const byName = Object.fromEntries(b.data.results.map((r) => [r.flowName, r]));
      assert.ok(new Set(b.data.results.map((r) => r.worker)).size >= 2, 'more than one browser was used');
      const run = (r) => JSON.parse(fs.readFileSync(path.join(ws, 'automation', 'runs', r.runId, 'run-summary.json'), 'utf8'));
      const reports = run(byName['Open reports']);
      assert.ok(Date.parse(run(byName['Open prices']).timestamp) >= Date.parse(reports.timestamp) + reports.durationMs - 5, 'Open prices waited for Open reports');
      // the report: one file, the failed flow first
      const html = fs.readFileSync(path.join(ws, b.data.report), 'utf8');
      assert.match(html, /Nightly: 2 of 3 flows passed/);
      assert.ok(html.indexOf('id="run-') === html.indexOf(`id="${byName['Open reports'].runId}"`), 'the failed flow comes first');
      // alerts
      const p = posts.pop();
      assert.equal(p.title, 'Nightly: 1 of 3 flows failed');
      assert.match(p.text, /Open reports: step .*Monthly report/);
      assert.match(p.text, /Report: automation\/reports\/batch-\d+\.html/);
      const m = mails().find((x) => x.subject === 'Nightly: 1 of 3 flows failed');
      assert.ok(m, JSON.stringify(mails().map((x) => x.subject)));
      assert.match(m.html, /Nightly: 2 of 3 flows passed/, 'the report is attached');
      assert.match(b.text, /Alert sent to team, qa\./);
      const rep = await tool(env, ws, 'automation_report', { batch: 'latest' });
      assert.equal(rep.ok, true, rep.text);
    });

    await t.test('only the flows a change affects', async () => {
      const d = await tool(env, ws, 'automation_affected', { diff: "diff --git a/server/reports.js b/server/reports.js\n--- a/server/reports.js\n+++ b/server/reports.js\n@@ -1 +1 @@\n-app.get('/reports', old)\n+app.get('/reports', show)\n" });
      assert.equal(d.ok, true, d.text);
      assert.deepEqual(d.data.flows.map((f) => [f.flowName, f.strength]), [['Open reports', 'strong']]);
      // a git range of the app's code: the prices page changed; reports runs first (dependency)
      const app = path.join(h.tmp, 'app');
      fs.mkdirSync(path.join(app, 'src'), { recursive: true });
      const git = (...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: app, stdio: 'pipe' });
      git('init', '-q');
      fs.writeFileSync(path.join(app, 'src', 'server.js'), "app.get('/health', ok)\n");
      git('add', '.'); git('commit', '-qm', 'one');
      fs.writeFileSync(path.join(app, 'src', 'server.js'), "app.get('/health', ok)\napp.get('/prices', priceList)\n");
      fs.writeFileSync(path.join(app, 'README.md'), 'docs\n');
      git('add', '.'); git('commit', '-qm', 'two');
      const g = await tool(env, ws, 'automation_affected', { repo: app, base: 'HEAD~1', run: true, parallel: 2, headless: true });
      assert.equal(g.ok, true, g.text);
      assert.deepEqual(g.data.flows.map((f) => [f.flowName, f.strength]), [['Open prices', 'strong'], ['Open reports', 'needed']]);
      assert.deepEqual(g.data.ignored, ['README.md']);
      assert.equal(g.data.run.passedFlows, 2);
    });

    await t.test('a scraper alerts when a price drops; the trend of the price', async () => {
      const save = await tool(env, ws, 'automation_scraper_save', {
        name: 'Products', url: `${site.url}/products`, items: '.card', delayMs: 50, maxPages: 3, next: 'a[rel~="next"]',
        fields: { name: 'h3 a', url: 'h3 a@href', price: { selector: '.price', type: 'price' } },
        watch: { added: false, removed: false, fields: ['price'], minChangePct: 5, direction: 'down' },
      });
      assert.equal(save.ok, true, save.text);
      posts.length = 0;
      const first = await tool(env, ws, 'automation_scrape', { scraper: 'Products' });
      assert.equal(first.ok, true, first.text);
      assert.match(first.text, /Watching for changes from the next run on/);
      assert.equal(posts.length, 0, 'nothing to say on the first run');
      site.products[0].price = 399; // Desk Lamp 499 → 399
      site.products[1].price = 720; // Office Chair 699 → 720: up, not watched
      const second = await tool(env, ws, 'automation_scrape', { scraper: 'Products' });
      assert.equal(second.ok, true, second.text);
      assert.match(second.text, /Watched changes \(1\):\n• Desk Lamp: price 499 → 399 \(-20%\)/);
      assert.equal(posts.length, 1);
      assert.match(posts[0].title, /^Scraper Products: 1 change \(12 items\)/);
      const trend = await tool(env, ws, 'automation_scrape_data', { action: 'trend', scraper: 'Products', field: 'price', top: 2 });
      assert.equal(trend.ok, true, trend.text);
      assert.equal(trend.data.runs.length, 2);
      assert.deepEqual(trend.data.series.map((s) => [s.name, s.points.map((x) => x.v)]), [['Desk Lamp', [499, 399]], ['Office Chair', [699, 720]]]);
    });
  } finally {
    hook.close();
    await smtp.close();
    await h.close();
  }
});
