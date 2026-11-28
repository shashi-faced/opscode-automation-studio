// End to end for the scraper (0.7.0) in a real headless Chrome: find what a page has, save a
// scraper with pages and detail pages, keep runs with history (new / gone / changed), data checks
// as issues, robots.txt, export, a scraper after a flow, and a scrape step inside a flow.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startHarness, tool, CHROME } from './fixtures/harness.mjs';

test('E2E scraper: detect, pages, details, history, checks, robots, export, flows', { skip: !CHROME && 'no Chrome/Chromium installed' }, async (t) => {
  const h = await startHarness();
  const { site, ws, env } = h;
  const step = async (s) => { const r = await tool(env, ws, 'automation_step', s); assert.equal(r.ok, true, r.text); return r; };
  try {
    await t.test('detect: the product cards, their fields and the next link; the price table', async () => {
      const d = await tool(env, ws, 'automation_scrape_detect', { url: `${site.url}/products` });
      assert.equal(d.ok, true, d.text);
      const cards = d.data.candidates.find((c) => c.kind === 'list' && c.count === 4);
      assert.ok(cards, d.text);
      assert.match(cards.items, /card/);
      assert.ok(cards.fields.url && cards.fields.price, JSON.stringify(cards.fields));
      assert.equal(cards.sample[0].price, 499);
      assert.match(cards.sample[0].url, /\/products\/201$/);
      assert.equal(d.data.next, 'a[rel~="next"]');
      const tbl = await tool(env, ws, 'automation_scrape_detect', { url: `${site.url}/prices` });
      const table = tbl.data.candidates.find((c) => c.kind === 'table');
      assert.ok(table, tbl.text);
      assert.deepEqual(Object.keys(table.fields).slice(0, 3), ['item', 'item_link', 'price']);
      assert.equal(table.sample[0].price, 499);
    });

    await t.test('a scraper with pages and detail pages; the data is kept', async () => {
      const saved = await tool(env, ws, 'automation_scraper_save', {
        name: 'Products', url: `${site.url}/products`, items: '.card',
        fields: { name: 'h3 a', url: 'h3 a@href', price: { selector: '.price', type: 'price' }, rating: { selector: '.rating', type: 'number' } },
        next: 'a[rel~="next"]', maxPages: 5, delayMs: 50,
        follow: { link: 'url', fields: { stock: { selector: '.stock', type: 'int' } }, max: 20 },
        checks: { minItems: 10, required: ['price'], unique: ['url'] },
      });
      assert.equal(saved.ok, true, saved.text);
      const prev = await tool(env, ws, 'automation_scrape', { scraper: 'Products', preview: true });
      assert.equal(prev.data.rows.length, 4, prev.text);
      const r = await tool(env, ws, 'automation_scrape', { scraper: 'Products' });
      assert.equal(r.ok, true, r.text);
      assert.equal(r.data.count, 12);
      assert.equal(r.data.pages.length, 3);
      assert.match(r.text, /First run/);
      const lamp = r.data.sample.find((x) => x.name === 'Desk Lamp');
      assert.deepEqual([lamp.price, lamp.rating, lamp.stock], [499, 3.5, 5]);
      assert.ok(fs.existsSync(path.join(ws, 'automation', 'data', 'scrapes', 'products', `${r.data.runId}.json`)));
    });

    await t.test('the next run says what is new, gone and changed; the history and a diff', async () => {
      site.products[1].price = 999; // Office Chair: 699 → 999
      site.products.splice(2, 1); // Notebook gone
      site.products.push({ id: 301, name: 'Bookshelf', price: 2499, rating: '4.2', stock: 3 });
      const r = await tool(env, ws, 'automation_scrape', { scraper: 'Products' });
      assert.equal(r.ok, true, r.text);
      assert.deepEqual([r.data.diff.added, r.data.diff.removed, r.data.diff.changed], [1, 1, 1]);
      assert.match(r.text, /price 699 → 999/);
      const hist = await tool(env, ws, 'automation_scrape_data', { action: 'history', scraper: 'Products' });
      assert.equal(hist.data.history.length, 2);
      const diff = await tool(env, ws, 'automation_scrape_data', { action: 'diff', scraper: 'Products' });
      assert.equal(diff.data.added[0].name, 'Bookshelf');
      assert.equal(diff.data.removed[0].name, 'Notebook');
      const show = await tool(env, ws, 'automation_scrape_data', { action: 'show', scraper: 'Products', query: { price: { min: 2400 } } });
      assert.deepEqual(show.data.rows.map((x) => x.name), ['Plant Pot', 'Wall Clock', 'Bookshelf']);
      const list = await tool(env, ws, 'automation_scrape_data', {});
      assert.match(list.text, /Products: 2 run\(s\)/);
    });

    await t.test('QA of the data: missing prices fail a check and become a data-quality issue; fixed, it closes', async () => {
      site.bugs.missingPrices = true;
      const bad = await tool(env, ws, 'automation_scrape', { scraper: 'Products' });
      site.bugs.missingPrices = false;
      assert.equal(bad.ok, false);
      assert.match(bad.text, /✗ 6 of 12 item\(s\) have no price/);
      const issue = (await tool(env, ws, 'automation_issues', {})).data.issues.find((i) => i.category === 'data-quality');
      assert.equal(issue.flow.name, 'Scraper Products');
      await tool(env, ws, 'automation_issue_update', { id: issue.id, status: 'fixed' });
      const good = await tool(env, ws, 'automation_scrape', { scraper: 'Products' });
      assert.equal(good.ok, true, good.text);
      assert.ok(good.data.issues.closed.includes(issue.id), JSON.stringify(good.data.issues));
    });

    await t.test('export to CSV', async () => {
      const ex = await tool(env, ws, 'automation_scrape_data', { action: 'export', scraper: 'Products' });
      assert.equal(ex.ok, true, ex.text);
      const csv = fs.readFileSync(path.join(ws, ex.data.file), 'utf8').split('\n');
      assert.equal(csv[0], 'name,url,price,rating,stock');
      assert.equal(csv.length - 2, 12);
      assert.equal((await tool(env, ws, 'automation_scrape_data', { action: 'export', scraper: 'Products', out: '/etc/x.csv' })).ok, false);
    });

    await t.test('robots.txt: a disallowed page is not opened', async () => {
      const r = await tool(env, ws, 'automation_scrape', { name: 'Private', url: `${site.url}/private/products`, items: '.card', fields: { name: 'h3 a' } });
      assert.equal(r.ok, false);
      assert.match(r.text, /Skipped \(robots\.txt\): .*\/private\/products/);
      assert.equal(r.data.count, 0);
    });

    await t.test('a scraper after a flow (search), and a scrape step inside a flow', async () => {
      assert.equal((await tool(env, ws, 'automation_record_start', { url: `${site.url}/products`, flowName: 'Search lamps', featureName: 'Catalogue' })).ok, true);
      await step({ action: 'fill', target: 'label=Search', value: 'lamp', data: 'fixed' });
      await step({ action: 'click', target: { role: 'button', name: 'Search' } });
      await step({ action: 'assert_url', value: 'q=lamp' });
      assert.equal((await tool(env, ws, 'automation_record_stop')).ok, true);
      const s = await tool(env, ws, 'automation_scrape', { name: 'Lamp results', flow: 'Search lamps', items: '.card', fields: { name: 'h3 a', url: 'h3 a@href' }, delayMs: 50 });
      assert.equal(s.ok, true, s.text);
      assert.deepEqual(s.data.sample.map((x) => x.name).sort(), ['Desk Lamp', 'Lamp Shade']);
      const g = (await tool(env, ws, 'automation_flow_get', { flow: 'Search lamps' })).data;
      const last = g.nodes.find((n) => !g.edges.some((e) => e.source === n.id));
      const ed = await tool(env, ws, 'automation_flow_edit', { flow: 'Search lamps', op: 'insert', after: last.id, step: { action: 'scrape', scraper: 'Lamp results', minItems: 2 } });
      assert.equal(ed.ok, true, ed.text);
      const run = await tool(env, ws, 'automation_flow_run', { flow: 'Search lamps' });
      assert.equal(run.ok, true, run.text);
      assert.equal(run.data.scrapes[0].count, 2);
      assert.equal((await tool(env, ws, 'automation_scrape_data', { action: 'history', scraper: 'Lamp results' })).data.history.length, 2);
    });
  } finally {
    await h.close();
  }
});
