import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseNumber, typed, fieldSpec, typeRows } from '../src/scrape/extract.mjs';
import { parseRobots, allowedBy } from '../src/scrape/robots.mjs';
import { diffRows, toCsv, filterRows, keyField, saveRun, readHistoryOf, readRun, saveScraper, loadScraper, listScrapers } from '../src/scrape/store.mjs';
import { checkData } from '../src/scrape/run.mjs';

test('values: numbers, prices, dates, urls, regex', () => {
  assert.equal(parseNumber('₹1,299.00'), 1299);
  assert.equal(parseNumber('₹1,00,000.50'), 100000.5);
  assert.equal(parseNumber('1.299,50 €'), 1299.5);
  assert.equal(parseNumber('$ 12'), 12);
  assert.equal(parseNumber('1,5'), 1.5);
  assert.equal(parseNumber('12,000'), 12000);
  assert.equal(parseNumber('-3.25'), -3.25);
  assert.equal(parseNumber('n/a'), null);
  assert.equal(typed('In stock: 12', { type: 'int' }), 12);
  assert.equal(typed('Rated 4.5 of 5', { type: 'number', regex: 'Rated ([\\d.]+)' }), 4.5);
  assert.equal(typed('Nov 3, 2026', { type: 'date' }), '2026-11-03');
  assert.equal(typed('not a url', { type: 'url' }), null);
  assert.equal(typed('In stock', { type: 'bool' }), true);
  assert.deepEqual(fieldSpec('h3 a@href'), { selector: 'h3 a', attr: 'href' });
  assert.deepEqual(fieldSpec('.price'), { selector: '.price' });
  const { rows, unparsed } = typeRows([{ p: '₹10', d: 'soon' }, { p: 'free', d: '2026-01-02' }], { p: { type: 'price' }, d: { type: 'date' } });
  assert.deepEqual(rows, [{ p: 10, d: null }, { p: null, d: '2026-01-02' }]);
  assert.deepEqual(unparsed, { d: 1, p: 1 });
});

test('robots.txt', () => {
  const r = parseRobots('User-agent: Googlebot\nDisallow: /\n\nUser-agent: *\nDisallow: /private\nDisallow: /*.pdf$\nAllow: /private/open\nCrawl-delay: 2\n');
  assert.deepEqual(r, { allow: ['/private/open'], disallow: ['/private', '/*.pdf$'], delayMs: 2000 });
  assert.equal(allowedBy(r, '/products?page=2'), true);
  assert.equal(allowedBy(r, '/private/list'), false);
  assert.equal(allowedBy(r, '/private/open/x'), true);
  assert.equal(allowedBy(r, '/docs/a.pdf'), false);
  assert.equal(allowedBy(r, '/docs/a.pdf?x'), true);
  assert.equal(allowedBy(parseRobots(''), '/anything'), true);
});

test('history: diff by key, CSV, filters', () => {
  const a = [{ url: 'u1', price: 10 }, { url: 'u2', price: 20 }, { url: 'u3', price: 30 }];
  const b = [{ url: 'u1', price: 10 }, { url: 'u2', price: 25 }, { url: 'u4', price: 40 }];
  const d = diffRows(a, b, 'url');
  assert.deepEqual(d.added, [{ url: 'u4', price: 40 }]);
  assert.deepEqual(d.removed, [{ url: 'u3', price: 30 }]);
  assert.deepEqual(d.changed, [{ key: 'u2', fields: { price: [20, 25] } }]);
  assert.equal(diffRows(a, b, null).added.length, 2, 'without a key a changed row is new + gone');
  assert.equal(keyField({ fields: { name: 'h3', link: 'a@href' } }), 'link');
  assert.equal(keyField({ fields: { name: 'h3' }, key: 'name' }), 'name');
  assert.equal(toCsv([{ a: 'x,y', b: 'say "hi"', __page: 'p' }, { a: 1, b: ['p', 'q'] }]), 'a,b\n"x,y","say ""hi"""\n1,p; q\n');
  assert.deepEqual(filterRows(b, { url: 'U4' }), [{ url: 'u4', price: 40 }]);
  assert.deepEqual(filterRows(b, { price: { min: 20, max: 30 } }), [{ url: 'u2', price: 25 }]);
});

test('data checks', () => {
  const spec = { fields: { url: 'a@href', price: { selector: '.p', type: 'price' } }, checks: { minItems: 3, required: ['price'], unique: ['url'], range: { price: { min: 1 } } } };
  const res = { rows: [{ url: 'u1', price: 5 }, { url: 'u1', price: null }, { url: 'u2', price: 0 }], unparsed: { price: 1 }, errors: [] };
  const c = checkData(spec, res, { rows: new Array(10).fill({}) });
  const failed = c.filter((x) => !x.ok).map((x) => `${x.check}:${x.field || ''}`);
  assert.deepEqual(failed, ['required:price', 'unique:url', 'type:price', 'range:price', 'drop:']);
  assert.match(c.find((x) => x.check === 'drop').detail, /70% fewer items/);
  assert.ok(checkData({ fields: {} }, { rows: [{}], errors: [] }, null).every((x) => x.ok));
});

test('scrapers and runs are kept with history', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'oas-scrape-'));
  try {
    const spec = saveScraper(cwd, { name: 'Products', url: 'http://a.test/p', items: '.card', fields: { url: 'a@href', price: '.p' } });
    assert.equal(spec.id, 'products');
    assert.equal(loadScraper(cwd, 'products').name, 'Products');
    assert.equal(listScrapers(cwd).length, 1);
    const r1 = saveRun(cwd, spec, { runId: 'scrape-1', at: '2026-11-28T10:00:00Z', ok: true, rows: [{ url: 'u1', price: '1' }], pages: [{}] });
    assert.equal(r1.diff.added, 1);
    const r2 = saveRun(cwd, spec, { runId: 'scrape-2', at: '2026-11-28T11:00:00Z', ok: true, rows: [{ url: 'u1', price: '2' }, { url: 'u2', price: '3' }], pages: [{}] });
    assert.deepEqual([r2.diff.added, r2.diff.removed, r2.diff.changed], [1, 0, 1]);
    assert.equal(r2.previousRunId, 'scrape-1');
    assert.deepEqual(readHistoryOf(cwd, 'products').map((h) => h.count), [1, 2]);
    assert.equal(readRun(cwd, 'products').runId, 'scrape-2');
    for (let i = 3; i <= 5; i++) saveRun(cwd, spec, { runId: `scrape-${i}`, at: 'x', ok: true, rows: [], pages: [] }, { keep: 3 });
    assert.deepEqual(readHistoryOf(cwd, 'products').map((h) => h.runId), ['scrape-3', 'scrape-4', 'scrape-5']);
    assert.equal(readRun(cwd, 'products', 'scrape-1'), null, 'old runs are dropped');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
