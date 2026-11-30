// Run a scraper in the browser: open its pages (following "next", a page number in the URL, or
// infinite scroll), read the items, open each item's detail page if asked, type the values, check
// the data, and keep the run with its history (src/scrape/store.mjs).
//
// Polite by default: robots.txt is followed (paths it disallows are skipped, its crawl-delay is
// waited), at least 1 s between pages, at most 5 pages and 20 detail pages unless the scraper says
// more.
import { extractInPage, normalizeSpec, typeRows, fieldSpec } from './extract.mjs';
import { mayVisit } from './robots.mjs';
import { keyField, readRun, saveRun, slugOf, watchChanges } from './store.mjs';
import { recordFinding, closeFixedFinding } from '../issues/tracker.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (v, lo, hi, d) => Math.max(lo, Math.min(hi, Number.isFinite(Number(v)) ? Number(v) : d));

async function firstText(page, items) {
  return page.evaluate((sel) => { try { const e = sel ? document.querySelector(sel) : document.body; return e ? (e.innerText || '').slice(0, 200) : ''; } catch { return ''; } }, items).catch(() => '');
}

async function count(page, items) {
  return page.evaluate((sel) => { try { return sel ? document.querySelectorAll(sel).length : 1; } catch { return 0; } }, items).catch(() => 0);
}

/**
 * Read the data. here: start on the page the browser is on (after a flow). Returns
 * { rows, pages, skipped, errors, unparsed, durationMs }.
 */
export async function scrapePages(session, rawSpec, { here = false, onProgress } = {}) {
  const spec = normalizeSpec(rawSpec);
  const page = session.page;
  const maxPages = clamp(spec.maxPages, 1, 500, 5);
  const maxItems = clamp(spec.maxItems, 1, 100000, 5000);
  const baseDelay = clamp(spec.delayMs, 0, 60000, 1000);
  const respect = spec.respectRobots !== false;
  const waitMs = clamp(spec.waitMs, 0, 60000, 8000);
  const t0 = Date.now();
  const rows = [], pages = [], skipped = [], errors = [];
  let delay = baseDelay;

  const visit = async (url) => {
    if (respect) {
      const r = await mayVisit(url).catch(() => ({ ok: true }));
      if (r.delayMs) delay = Math.max(delay, Math.min(r.delayMs, 30000));
      if (!r.ok) { skipped.push({ url, why: 'robots.txt disallows it' }); return false; }
    }
    const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    if (resp && resp.status() >= 400) { errors.push({ url, error: `HTTP ${resp.status()}` }); return false; }
    return true;
  };

  const starts = here ? [null] : (Array.isArray(spec.urls) && spec.urls.length ? spec.urls : [spec.url]).filter(Boolean);
  if (!starts.length) throw new Error('A scraper needs "url" (or "urls", or a "flow" that ends on the page).');
  for (let si = 0; si < starts.length && rows.length < maxItems; si++) {
    if (starts[si]) {
      if (si > 0) await sleep(delay);
      try { if (!(await visit(starts[si]))) continue; } catch (e) { errors.push({ url: starts[si], error: e.message.split('\n')[0] }); continue; }
    }
    for (let n = 1; n <= maxPages && rows.length < maxItems; n++) {
      if (spec.items) {
        try { await page.waitForSelector(spec.items, { timeout: waitMs, state: 'attached' }); } catch { errors.push({ url: page.url(), error: `no "${spec.items}" on the page` }); break; }
      }
      if (spec.scroll) {
        const times = clamp(spec.scroll === true ? 10 : spec.scroll, 1, 100, 10);
        let last = await count(page, spec.items), still = 0;
        for (let i = 0; i < times && still < 2; i++) {
          await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)).catch(() => {});
          await sleep(Math.max(600, Math.min(delay, 3000)));
          const c = await count(page, spec.items);
          still = c === last ? still + 1 : 0;
          last = c;
        }
      }
      const raw = await page.evaluate(extractInPage, { items: spec.items || null, fields: spec.fields, limit: maxItems - rows.length });
      for (const r of raw) r.__page = page.url();
      rows.push(...raw);
      pages.push({ url: page.url(), count: raw.length });
      onProgress?.({ page: n, url: page.url(), rows: rows.length });
      if (!raw.length) break;

      let nextUrl = null;
      if (spec.pageParam) {
        const u = new URL(page.url());
        const cur = Number(u.searchParams.get(spec.pageParam) || spec.firstPage || 1);
        u.searchParams.set(spec.pageParam, String(cur + 1));
        nextUrl = u.href;
      } else if (spec.next) {
        const loc = page.locator(spec.next).first();
        if (!(await loc.count().catch(() => 0)) || !(await loc.isVisible().catch(() => false)) || (await loc.isDisabled().catch(() => false))) break;
        const href = await loc.getAttribute('href').catch(() => null);
        if (href && !/^(javascript:|#)/i.test(href)) nextUrl = new URL(href, page.url()).href;
        else {
          // a button that loads the next page in place
          const before = await firstText(page, spec.items);
          await sleep(delay);
          await loc.click({ timeout: 5000 }).catch(() => {});
          const end = Date.now() + waitMs;
          while (Date.now() < end && (await firstText(page, spec.items)) === before) await sleep(200);
          if ((await firstText(page, spec.items)) === before) break;
          continue;
        }
      } else break;
      if (!nextUrl || nextUrl === page.url() || pages.some((p) => p.url === nextUrl)) break;
      await sleep(delay);
      try { if (!(await visit(nextUrl))) break; } catch (e) { errors.push({ url: nextUrl, error: e.message.split('\n')[0] }); break; }
    }
  }

  // one row per key (pages can overlap)
  const key = keyField(rawSpec);
  const seen = new Set();
  let unique = rows;
  if (key) unique = rows.filter((r) => { const k = String(r[key] ?? ''); if (!k) return true; if (seen.has(k)) return false; seen.add(k); return true; });

  // detail pages
  let fields = spec.fields;
  if (spec.follow?.link && spec.follow.fields) {
    const ff = {};
    for (const [k, v] of Object.entries(spec.follow.fields)) ff[k] = fieldSpec(v);
    fields = { ...spec.fields, ...ff };
    const maxDetails = clamp(spec.follow.max, 0, 2000, 20);
    let done = 0;
    for (const r of unique) {
      if (done >= maxDetails) break;
      const u = r[spec.follow.link];
      if (!u || !/^https?:/i.test(String(u))) continue;
      await sleep(delay);
      try {
        if (!(await visit(String(u)))) continue;
        if (spec.follow.waitFor) await page.waitForSelector(spec.follow.waitFor, { timeout: waitMs }).catch(() => {});
        const [d] = await page.evaluate(extractInPage, { items: null, fields: ff, limit: 1 });
        Object.assign(r, d || {});
        done++;
      } catch (e) {
        errors.push({ url: String(u), error: e.message.split('\n')[0] });
      }
    }
  }
  const { rows: typedRows, unparsed } = typeRows(unique, fields);
  return { rows: typedRows, pages, skipped, errors, unparsed, durationMs: Date.now() - t0 };
}

/**
 * Data checks (QA of the scraped data): minItems (default 1), required fields, unique fields,
 * values that did not parse as their type, ranges, and a drop in the number of items against the
 * previous run (maxDrop %, default 50). Returns [{ check, field?, ok, detail }].
 */
export function checkData(spec, res, prev) {
  const c = spec.checks || {};
  const rows = res.rows;
  const out = [];
  const min = c.minItems ?? 1;
  out.push({ check: 'minItems', ok: rows.length >= min, detail: `${rows.length} item(s), at least ${min} expected` });
  for (const f of c.required || []) {
    const empty = rows.filter((r) => r[f] == null || r[f] === '' || (Array.isArray(r[f]) && !r[f].length)).length;
    out.push({ check: 'required', field: f, ok: empty === 0, detail: empty ? `${empty} of ${rows.length} item(s) have no ${f}` : `every item has ${f}` });
  }
  for (const f of c.unique || []) {
    const vals = rows.map((r) => r[f]).filter((v) => v != null && v !== '');
    const dup = vals.length - new Set(vals.map(String)).size;
    out.push({ check: 'unique', field: f, ok: dup === 0, detail: dup ? `${dup} duplicate ${f} value(s)` : `${f} is unique` });
  }
  for (const [f, n] of Object.entries(res.unparsed || {})) out.push({ check: 'type', field: f, ok: false, detail: `${n} ${f} value(s) are not a valid ${normalizeSpec(spec).fields[f]?.type || 'value'}` });
  for (const [f, r] of Object.entries(c.range || {})) {
    const bad = rows.filter((x) => typeof x[f] === 'number' && ((r.min != null && x[f] < r.min) || (r.max != null && x[f] > r.max))).length;
    out.push({ check: 'range', field: f, ok: bad === 0, detail: bad ? `${bad} ${f} value(s) outside ${r.min ?? '-∞'}..${r.max ?? '∞'}` : `${f} within range` });
  }
  if (prev && prev.rows?.length) {
    const maxDrop = c.maxDrop ?? 50;
    const drop = Math.round((1 - rows.length / prev.rows.length) * 100);
    out.push({ check: 'drop', ok: drop <= maxDrop, detail: drop > 0 ? `${drop}% fewer items than the previous run (${prev.rows.length} → ${rows.length})` : `no drop (${prev.rows.length} → ${rows.length})` });
  }
  if (res.errors?.length) out.push({ check: 'pages', ok: false, detail: res.errors.map((e) => `${e.url}: ${e.error}`).join('; ').slice(0, 300) });
  return out;
}

/** Scrape, check, keep the run with its history, and track failed checks as data-quality issues. */
export async function runScraper(session, cwd, spec, { here = false, source = null, onProgress } = {}) {
  const id = spec.id || slugOf(spec.name);
  const runId = `scrape-${Date.now()}-${id}`;
  const res = await scrapePages(session, spec, { here, onProgress });
  const prev = readRun(cwd, id);
  const checks = checkData(spec, res, prev);
  const ok = checks.every((c) => c.ok);
  const watch = spec.watch ? watchChanges(spec.watch, prev?.rows || null, res.rows, keyField(spec)) : undefined;
  const saved = saveRun(cwd, spec, { runId, at: new Date().toISOString(), ok, source, ...res, checks, watch });
  const pseudo = { id: `scraper:${id}`, name: `Scraper ${spec.name}`, feature: 'Data' };
  const issues = { opened: [], reopened: [], updated: [], closed: [] };
  for (const c of checks) {
    const key = `${c.check}:${c.field || ''}`;
    if (!c.ok) {
      const f = recordFinding(cwd, pseudo, {
        nodeId: c.field || c.check, label: c.field || c.check, action: 'scrape', category: 'data-quality', key,
        severity: c.check === 'minItems' || c.check === 'drop' ? 'high' : 'medium',
        title: `${spec.name}: ${c.detail}`.slice(0, 160),
        hint: c.check === 'type' ? 'The page shows these values in another format now, or the field reads the wrong element.' : c.check === 'drop' || c.check === 'minItems' ? 'The page lists fewer items: a broken list or filter, a changed page layout (check the items selector), or the site blocked the scraper.' : 'Check the page and the scraper\'s selectors.',
        error: c.detail, runId,
        reproduce: `automation_scrape { scraper: "${spec.name}" }`,
      });
      (f.opened ? issues.opened : f.reopened ? issues.reopened : issues.updated).push(f.id);
    } else {
      const closed = closeFixedFinding(cwd, pseudo.id, c.field || c.check, 'data-quality', key, runId);
      if (closed) issues.closed.push(closed);
    }
  }
  return { ...saved, issues };
}
