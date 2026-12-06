// End to end for 0.9.0 in a real headless Chrome: broken-server tests on a checkout (handled,
// stuck, the page going on as if a payment worked, a quiet failed load), the coverage map from the
// app's code and exploring it, and the pull-request check (`opscode-automation ci`) on a git
// repository: the flows a commit affects, the comment, exit codes, and the workflow from setup.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startHarness, tool, CHROME } from './fixtures/harness.mjs';

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'opscode-automation.mjs');
const cli = (env, cwd, args) => new Promise((resolve) => {
  execFile(process.execPath, [BIN, ...args, '--quiet'], { cwd, env, timeout: 300000, maxBuffer: 16 << 20 }, (err, stdout) => {
    const last = String(stdout).trim().split('\n').pop();
    let json = null;
    try { json = JSON.parse(last); } catch {}
    resolve({ code: err ? err.code ?? 1 : 0, json, stdout: String(stdout) });
  });
});

test('E2E 0.9.0: broken-server tests, coverage map, pull-request checks', { skip: !CHROME && 'no Chrome/Chromium installed' }, async (t) => {
  const h = await startHarness();
  const { site, ws, env } = h;
  const step = async (s) => { const r = await tool(env, ws, 'automation_step', s); assert.equal(r.ok, true, r.text); return r; };
  const git = (...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: ws, stdio: 'pipe' }).toString();
  try {
    await t.test('record paying for the cart', async () => {
      assert.equal((await tool(env, ws, 'automation_record_start', { url: `${site.url}/checkout`, flowName: 'Pay for cart', featureName: 'Checkout' })).ok, true);
      await step({ action: 'assert_text', value: 'Desk Lamp' });
      await step({ action: 'click', target: { role: 'button', name: 'Pay now' } });
      await step({ action: 'assert_text', value: 'Thank you for your order' });
      const stop = await tool(env, ws, 'automation_record_stop');
      assert.equal(stop.ok, true, stop.text);
      const list = await tool(env, ws, 'automation_faults', { flow: 'Pay for cart', list: true });
      assert.equal(list.ok, true, list.text);
      assert.deepEqual(list.data.calls.map((c) => `${c.method} ${c.pattern}`).sort(), ['GET /api/cart', 'POST /api/pay']);
    });

    await t.test('broken server: what the page does when each call fails, is slow or empty', async () => {
      const r = await tool(env, ws, 'automation_faults', { flow: 'Pay for cart', delayMs: 2500 });
      const by = Object.fromEntries(r.data.results.map((x) => [`${x.method} ${x.pattern} ${x.kind}`, x]));
      assert.equal(by['POST /api/pay error'].verdict, 'handled', r.text);
      assert.deepEqual(by['POST /api/pay error'].messages, ['Payment failed, please try again']);
      assert.equal(by['POST /api/pay offline'].verdict, 'stuck', r.text);
      assert.equal(by['POST /api/pay slow'].verdict, 'handled', 'shows "Paying…" while waiting');
      assert.equal(by['GET /api/cart error'].verdict, 'handled');
      assert.equal(by['GET /api/cart empty'].verdict, 'handled');
      assert.equal(r.ok, false, 'one problem: an endless "Paying…" without a connection');
      assert.match(r.text, /✗ POST \/api\/pay cannot reach the server \(no connection\) → it keeps loading and never says what happened \(ISS-\d+\)/);
      const issue = (await tool(env, ws, 'automation_issues', {})).data.issues.find((i) => i.category === 'error-handling');
      assert.ok(issue, 'an error-handling issue');
      assert.ok(fs.existsSync(path.join(ws, by['POST /api/pay offline'].shot)), 'a picture of what the page showed');
    });

    await t.test('broken server: a payment that "works" when the server fails; a quiet failed load', async () => {
      site.bugs.payIgnoresErrors = true;
      site.bugs.cartNoErrorText = true;
      const pay = await tool(env, ws, 'automation_faults', { flow: 'Pay for cart', calls: ['POST /api/pay'], kinds: ['error'] });
      const cart = await tool(env, ws, 'automation_faults', { flow: 'Pay for cart', calls: ['GET /api/cart'], kinds: ['error'] });
      site.bugs.payIgnoresErrors = false;
      site.bugs.cartNoErrorText = false;
      assert.equal(pay.data.results[0].verdict, 'false-success', pay.text);
      assert.equal(pay.data.results[0].severity, 'high');
      assert.equal(cart.data.results[0].verdict, 'silent', cart.text);
      const fixed = await tool(env, ws, 'automation_faults', { flow: 'Pay for cart', calls: ['POST /api/pay'], kinds: ['error'] });
      assert.equal(fixed.ok, true, fixed.text);
      const normal = await tool(env, ws, 'automation_flow_run', { flow: 'Pay for cart' });
      assert.equal(normal.ok, true, `the flow itself still passes: ${normal.text}`);
    });

    await t.test('coverage map: the code and an explore against what the flows test', async () => {
      fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
      fs.writeFileSync(path.join(ws, 'package.json'), '{"name":"shop"}');
      fs.writeFileSync(path.join(ws, 'src', 'server.js'), "app.get('/checkout', page)\napp.get('/api/cart', cart)\napp.post('/api/pay', pay)\napp.delete('/api/orders/:id', remove)\napp.get('/admin', admin)\n");
      const c = await tool(env, ws, 'automation_coverage', { explore: `${site.url}/checkout`, maxPages: 10 });
      assert.equal(c.ok, true, c.text);
      const page = (r) => c.data.pages.find((p) => p.route === r);
      const api = (m, r) => c.data.apis.find((a) => a.method === m && a.route === r);
      assert.equal(page('/checkout').level, 'checked');
      assert.equal(page('/paid').level, 'checked', 'the last step checks the thank-you page');
      assert.equal(page('/admin').level, 'none');
      assert.ok(page('/dashboard'), 'found by exploring (linked from the menu)');
      assert.equal(api('POST', '/api/pay').level, 'checked');
      assert.equal(api('GET', '/api/cart').level, 'called');
      assert.equal(api('DELETE', '/api/orders/:param').level, 'none');
      assert.match(c.text, /Not tested \(\d+\):[\s\S]*page \/admin \(src\/server\.js:5\)/);
      assert.ok(fs.existsSync(path.join(ws, 'automation', 'coverage.json')));
    });

    await t.test('pull-request check: the flows a commit affects, the comment, the exit code', async () => {
      git('init', '-q');
      fs.writeFileSync(path.join(ws, '.gitignore'), 'automation/runs/\nautomation/reports/\nautomation-ci/\n');
      git('add', '.'); git('commit', '-qm', 'flows');
      fs.appendFileSync(path.join(ws, 'src', 'server.js'), "app.post('/api/pay', payV2)\n");
      fs.writeFileSync(path.join(ws, 'README.md'), 'docs\n');
      git('add', '.'); git('commit', '-qm', 'pay v2');
      const ok = await cli(env, ws, ['ci', '--base', 'HEAD~1', '--out', 'automation-ci', '--parallel', '2']);
      assert.equal(ok.code, 0, ok.stdout.slice(-2000));
      const md = fs.readFileSync(path.join(ws, 'automation-ci', 'summary.md'), 'utf8');
      assert.match(md, /## ✅ Automation Studio: 1 of 1 flow passed/);
      assert.match(md, /\| ✅ \| Pay for cart \| src\/server\.js changes \/api\/pay \|/);
      assert.ok(fs.existsSync(path.join(ws, 'automation-ci', 'report.html')));
      assert.equal(JSON.parse(fs.readFileSync(path.join(ws, 'automation-ci', 'result.json'), 'utf8')).affected.ignored[0], 'README.md');
      // the flow fails: the check fails (exit 1) and says where
      site.products[0].name = 'Table Lamp';
      const bad = await cli(env, ws, ['ci', '--base', 'HEAD~1', '--out', 'automation-ci']);
      assert.equal(bad.code, 1);
      assert.match(fs.readFileSync(path.join(ws, 'automation-ci', 'summary.md'), 'utf8'), /## ❌ Automation Studio: 0 of 1 flow passed[\s\S]*\| ❌ \| Pay for cart \|.*Desk Lamp/);
      assert.equal((await cli(env, ws, ['ci', '--base', 'HEAD~1', '--out', 'automation-ci', '--fail-on', 'never'])).code, 0);
      site.products[0].name = 'Desk Lamp';
      // a change no flow uses: nothing to run, a pass
      fs.writeFileSync(path.join(ws, 'src', 'mail.js'), 'export const footer = 1\n');
      git('add', '.'); git('commit', '-qm', 'mail');
      const none = await cli(env, ws, ['ci', '--base', 'HEAD~1', '--out', 'automation-ci']);
      assert.equal(none.code, 0);
      assert.match(fs.readFileSync(path.join(ws, 'automation-ci', 'summary.md'), 'utf8'), /no flow to run[\s\S]*Not covered by any flow: `src\/mail\.js`/);
    });

    await t.test('pull-request check: setup writes the workflow; preview shows the comment', async () => {
      const s = await tool(env, ws, 'automation_ci', { action: 'setup', parallel: 2, baseUrl: 'http://localhost:3000', start: 'npm ci && npm start', waitFor: 'http://localhost:3000' });
      assert.equal(s.ok, true, s.text);
      const yml = fs.readFileSync(path.join(ws, '.github', 'workflows', 'automation-studio.yml'), 'utf8');
      assert.match(yml, /opscode-automation ci --base "origin\/\$\{\{ github\.base_ref \}\}" --out "\$GITHUB_WORKSPACE\/automation-ci" --parallel 2 --base-url http:\/\/localhost:3000\n/);
      assert.match(yml, /\(npm ci && npm start\) > app\.log 2>&1 &/);
      assert.match(s.text, /Commit and push \.github\/workflows\/automation-studio\.yml/);
      assert.equal(JSON.parse(fs.readFileSync(path.join(ws, 'automation', 'ci.json'), 'utf8')).parallel, 2);
      const show = await tool(env, ws, 'automation_ci', {});
      assert.match(show.text, /Pull-request checks are set up/);
      fs.writeFileSync(path.join(ws, 'automation', 'ci.json'), JSON.stringify({ parallel: 1 }));
      const p = await tool(env, ws, 'automation_ci', { action: 'preview', base: 'HEAD~2' });
      assert.equal(p.ok, true, p.text);
      assert.match(p.text, /1 of 1 flow passed/);
    });
  } finally {
    await h.close();
  }
});
