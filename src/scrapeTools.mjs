// Scraper tools (0.7.0): find what a page has to scrape, save scrapers, run them (alone, after a
// flow, or as a flow step), and read the collected data with its history.
// runTool in tools.mjs hands these names here.
import fs from 'node:fs';
import path from 'node:path';
import { runFlow } from './runner/executor.mjs';
import { detectInPage, extractInPage, normalizeSpec, typeRows } from './scrape/extract.mjs';
import { runScraper } from './scrape/run.mjs';
import { listScrapers, loadScraper, saveScraper, removeScraper, readHistoryOf, readRun, diffRows, toCsv, filterRows, keyField, slugOf, dataDir, trendOf } from './scrape/store.mjs';
import { readAlerts, sendAlert, scrapeAlert, changeLine, sentText } from './alerts/alerts.mjs';
import { runContext, cleanOpts } from './env/runContext.mjs';
import { rebaseUrl } from './env/environments.mjs';

const SPEC_PROPS = {
  url: { type: 'string', description: 'The first page to read' },
  urls: { type: 'array', items: { type: 'string' }, description: 'Several start pages instead of url' },
  flow: { type: 'string', description: 'A recorded flow to run first (sign in, search, filter); the scraper reads the page it ends on (or url, if given)' },
  items: { type: 'string', description: 'CSS selector of one item (a product card, a table row). Omit to read the page as one row' },
  fields: { type: 'object', description: 'What to read from each item: { name: "css" | "css@attr" | { selector, attr: text|href|src|value|<attribute>, type: text|number|int|price|date|url|bool, regex, all } }. Selectors are relative to the item; ":scope" is the item itself' },
  next: { type: 'string', description: 'Selector of the "next page" link or button (Playwright selector, e.g. a[rel=next], text=Next)' },
  pageParam: { type: 'string', description: 'Or: the URL parameter with the page number (e.g. "page")' },
  scroll: { description: 'Or: infinite scroll; true (up to 10 scrolls) or a number of scrolls' },
  maxPages: { type: 'number', description: 'Pages per start URL (default 5)' },
  maxItems: { type: 'number', description: 'Stop after this many items (default 5000)' },
  follow: { type: 'object', description: 'Open each item\'s page for more fields: { link: <url field>, fields: { ... }, max: 20, waitFor? }' },
  key: { type: 'string', description: 'The field that identifies an item across runs (default: the first url field), for the history (new / removed / changed)' },
  checks: { type: 'object', description: 'Data checks (QA of the data): { minItems, required: [fields], unique: [fields], range: { field: { min, max } }, maxDrop: % fewer items than the last run (default 50) }. A failed check is a data-quality issue' },
  delayMs: { type: 'number', description: 'Wait between pages (default 1000 ms; robots.txt crawl-delay is honoured)' },
  respectRobots: { type: 'boolean', description: 'Follow robots.txt (default true). Only set false for a site the user owns or may crawl, after asking them' },
  watch: { type: 'object', description: 'Changes to alert on (0.8.0), against the previous run: { added, removed, changed (default true), fields: [fields whose changes count, default all], minChangePct: ignore smaller number changes, direction: "up" | "down", below: { price: 500 }, above: { field: limit } (an item crossing a limit) }. Changes go to the alert channels (automation_alerts)' },
};

export const SCRAPE_TOOL_DEFS = [
  {
    name: 'automation_scrape_detect',
    description: 'Open a page (or run a flow to reach it) and find what it has to scrape: tables, lists of repeated items (cards, rows) with their likely fields (title, link, image, price, other texts) and sample rows, and a "next page" link. Use it before saving a scraper; then pick or adjust a candidate.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'The page to look at' },
        flow: { type: 'string', description: 'Or: a flow to run first; the page it ends on is looked at' },
        env: { type: 'string' }, role: { type: 'string' }, device: { type: 'string' },
      },
      required: [],
    },
  },
  {
    name: 'automation_scraper_save',
    description: 'Save a scraper (automation/scrapers/<name>.json): where to read, what to read from each item, how to go to the next page, which detail pages to open, which field identifies an item, and checks of the data. Run it with automation_scrape. Saving again with the same name changes it.',
    parameters: { type: 'object', properties: { name: { type: 'string', description: 'Scraper name, e.g. "Products"' }, description: { type: 'string' }, ...SPEC_PROPS, env: { type: 'string', description: 'Default environment' }, role: { type: 'string', description: 'Default role (signed-in scraping)' } }, required: ['name'] },
  },
  {
    name: 'automation_scrape',
    description: 'Run a scraper: read every page, check the data, and keep the run with its history (what is new, removed or changed since the last run, e.g. a price). Pass "scraper" for a saved one, or a spec (url, items, fields, ...) with "name" to save and run it at once. Returns the count, the changes, failed data checks (data-quality issues) and sample rows. The data stays in automation/data/scrapes/<scraper>/.',
    parameters: {
      type: 'object',
      properties: {
        scraper: { type: 'string', description: 'A saved scraper (name or id)' },
        name: { type: 'string', description: 'With a spec: the name to save it under' },
        ...SPEC_PROPS,
        env: { type: 'string', description: 'Environment (moves the URLs to its base URL; your own app)' },
        role: { type: 'string', description: 'Sign in as this role first (automation_roles)' },
        device: { type: 'string', description: 'Read the phone / tablet version' },
        preview: { type: 'boolean', description: 'Only the first page, not saved: to check the selectors' },
        alert: { type: 'boolean', description: 'Send watched changes and failed data checks to the alert channels (default true when channels are set up)' },
      },
      required: [],
    },
  },
  {
    name: 'automation_scrape_data',
    description: 'The scraped data and its history. list: every scraper with its last run; show: rows of a run (default the latest), with query to filter ({ field: "text" } or { field: { min, max } }); history: every run with its count and changes; diff: what changed between two runs (default the last two); export: write CSV or JSON to a file in the workspace; remove: delete a scraper (keepData default true).',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'show', 'history', 'diff', 'trend', 'export', 'remove'], description: 'Default list. trend: a number field over the runs (min, average, max per run, and the items that changed most)' },
        field: { type: 'string', description: 'trend: the number field (default the first one, e.g. price)' },
        top: { type: 'number', description: 'trend: how many items to follow (default 8)' },
        scraper: { type: 'string' },
        runId: { type: 'string', description: 'show/export/diff: this run (default the latest)' },
        against: { type: 'string', description: 'diff: the older run (default the one before)' },
        query: { type: 'object', description: 'show/export: filter rows' },
        limit: { type: 'number', description: 'show: at most this many rows (default 20)' },
        format: { type: 'string', enum: ['csv', 'json'], description: 'export: default csv' },
        out: { type: 'string', description: 'export: file path in the workspace (default automation/exports/<scraper>-<date>.<ext>)' },
        keepData: { type: 'boolean', description: 'remove: keep the collected data (default true)' },
      },
      required: [],
    },
  },
];

export const SCRAPE_TOOL_NAMES = new Set(SCRAPE_TOOL_DEFS.map((t) => t.name));

const SPEC_KEYS = Object.keys(SPEC_PROPS);
const pickSpec = (p) => Object.fromEntries(SPEC_KEYS.filter((k) => p[k] !== undefined).map((k) => [k, p[k]]));

export async function runScrapeTool(name, params, cwd, ctx) {
  try {
    switch (name) {
      case 'automation_scrape_detect': return detect(params, cwd, ctx);
      case 'automation_scraper_save': return save(params, cwd);
      case 'automation_scrape': return scrape(params, cwd, ctx);
      case 'automation_scrape_data': return data(params, cwd);
      default: return { ok: false, text: `Unknown tool "${name}".` };
    }
  } catch (e) {
    return { ok: false, text: e.message };
  }
}

/** A browser on the scraper's start: after its flow (sign-in, search) when it has one. */
async function openFor(cwd, ctx, spec, params) {
  let flow = null, fp = null;
  if (spec.flow) {
    fp = ctx.resolveFlowPath(cwd, spec.flow);
    if (!fp) throw new Error(`Flow not found: ${spec.flow}`);
    flow = JSON.parse(fs.readFileSync(fp, 'utf8'));
  }
  const rc = runContext(cwd, { env: params.env || spec.env, role: params.role || spec.role, device: params.device }, flow || { startUrl: spec.url || spec.urls?.[0], role: spec.role });
  const start = flow ? rc.startUrl(flow) : undefined;
  const session = await rc.open(start);
  try {
    const signIn = await rc.prepare(session);
    if (!signIn.ok) throw new Error(`Could not sign in as ${rc.role}: ${signIn.error}`);
    if (flow) {
      if (rc.role && start) await session.page.goto(start, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      const r = await runFlow(session, fp, { ...cleanOpts(rc.runOpts), cwd, dataMode: 'fresh' });
      if (!r.ok) {
        const f = r.results.find((x) => x.status === 'failed') || {};
        throw new Error(`The flow "${flow.name}" failed at ${f.nodeId} ${f.label || ''}: ${f.error || r.summary}`);
      }
    }
  } catch (e) {
    await session.close();
    throw e;
  }
  // an environment (given, or the scraper's own) moves the scraper's URLs (your own app on staging, ...)
  const moved = { ...spec };
  if ((params.env || spec.env) && rc.env?.baseUrl) {
    if (moved.url) moved.url = rebaseUrl(moved.url, new URL(moved.url).origin, rc.env.baseUrl);
    if (moved.urls) moved.urls = moved.urls.map((u) => rebaseUrl(u, new URL(u).origin, rc.env.baseUrl));
  }
  return { session, spec: moved, rc, here: !!flow && !moved.url && !moved.urls?.length };
}

async function detect(params, cwd, ctx) {
  if (!params.url && !params.flow) return { ok: false, text: 'Give "url" (or "flow").' };
  const { session, spec, here } = await openFor(cwd, ctx, { url: params.url, flow: params.flow }, params);
  try {
    if (!here) await session.page.goto(spec.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await session.page.waitForLoadState('networkidle', { timeout: 4000 }).catch(() => {});
    const found = await session.page.evaluate(detectInPage, { max: 5 });
    for (const c of found.candidates) {
      const raw = await session.page.evaluate(extractInPage, { items: c.items, fields: c.fields, limit: 3 });
      c.sample = typeRows(raw, normalizeSpec(c).fields).rows;
      c.required = Object.keys(c.fields).filter((k) => c.sample.every((r) => r[k] != null && r[k] !== ''));
    }
    const lines = found.candidates.map((c, i) => `${i + 1}. ${c.kind} of ${c.count}: items "${c.items}"\n   fields: ${Object.entries(c.fields).map(([k, f]) => `${k} = ${f.selector}${f.attr ? `@${f.attr}` : ''}${f.type ? ` (${f.type})` : ''}`).join('; ')}\n   first: ${JSON.stringify(c.sample[0] || {}).slice(0, 220)}`);
    return {
      ok: true,
      text: `${found.title} (${found.url}): ${found.candidates.length} thing(s) to scrape${found.next ? `, next page: ${found.next}` : ''}.\n${lines.join('\n') || 'Nothing repeated found; give items and fields yourself.'}\n\nSave one with automation_scraper_save { name, url, items, fields, next, key, checks } (rename fields to what they are).`,
      data: found,
    };
  } finally {
    await session.close();
  }
}

function validateSpec(spec) {
  if (!spec.url && !spec.urls?.length && !spec.flow) throw new Error('A scraper needs "url", "urls" or "flow".');
  if (!spec.fields || !Object.keys(spec.fields).length) throw new Error('A scraper needs "fields" (what to read from each item).');
  for (const u of [spec.url, ...(spec.urls || [])].filter(Boolean)) if (!/^https?:\/\//i.test(u)) throw new Error(`Not a web address: ${u}`);
}

function describe(spec) {
  const n = normalizeSpec(spec);
  return `${spec.name}: ${spec.flow ? `after flow "${spec.flow}", ` : ''}${spec.url || (spec.urls || []).join(', ') || 'the page the flow ends on'}${spec.items ? `, items "${spec.items}"` : ''}; fields ${Object.entries(n.fields).map(([k, f]) => `${k}${f.type ? ` (${f.type})` : ''}`).join(', ')}${spec.next ? `; next "${spec.next}"` : spec.pageParam ? `; pages by ?${spec.pageParam}=` : spec.scroll ? '; infinite scroll' : ''}; up to ${spec.maxPages || 5} page(s)${spec.follow ? `; opens each ${spec.follow.link}` : ''}; key ${keyField(spec) || '(all fields)'}${spec.checks ? `; checks ${JSON.stringify(spec.checks)}` : ''}${spec.respectRobots === false ? '; robots.txt NOT followed' : ''}`;
}

function save(params, cwd) {
  const prev = loadScraper(cwd, params.name);
  const spec = { ...(prev || {}), name: params.name, description: params.description ?? prev?.description, ...pickSpec(params), env: params.env ?? prev?.env, role: params.role ?? prev?.role };
  validateSpec(spec);
  const saved = saveScraper(cwd, spec);
  return { ok: true, text: `${prev ? 'Changed' : 'Saved'} scraper ${describe(saved)}.\nRun it: automation_scrape { scraper: "${saved.name}" } (preview: true to try one page).`, data: saved };
}

async function scrape(params, cwd, ctx) {
  let spec;
  if (params.scraper) {
    spec = loadScraper(cwd, params.scraper);
    if (!spec) return { ok: false, text: `No scraper "${params.scraper}". Saved: ${listScrapers(cwd).map((s) => s.name).join(', ') || 'none'}.` };
    spec = { ...spec, ...pickSpec(params) };
  } else {
    spec = { name: params.name || (params.url ? new URL(params.url).hostname : 'scrape'), ...pickSpec(params) };
    validateSpec(spec);
    if (params.name && !params.preview) spec = saveScraper(cwd, spec);
  }
  if (params.preview) spec = { ...spec, maxPages: 1, maxItems: 20, follow: spec.follow ? { ...spec.follow, max: 2 } : undefined };
  const { session, spec: s, here, rc } = await openFor(cwd, ctx, spec, params);
  let run;
  try {
    if (params.preview) {
      const { scrapePages } = await import('./scrape/run.mjs');
      const r = await scrapePages(session, s, { here });
      return { ok: r.rows.length > 0, text: `Preview of ${spec.name} (first page, not saved): ${r.rows.length} item(s).${r.errors.length ? ` Problems: ${r.errors.map((e) => e.error).join('; ')}.` : ''}${r.skipped.length ? ` Skipped (robots.txt): ${r.skipped.map((x) => x.url).join(', ')}.` : ''}\n${r.rows.slice(0, 5).map((x) => JSON.stringify(stripMeta(x))).join('\n')}`, data: { rows: r.rows.slice(0, 20), errors: r.errors, unparsed: r.unparsed } };
    }
    run = await runScraper(session, cwd, s, { here, source: { tool: 'automation_scrape', env: rc.env?.name || null, role: rc.role || null } });
  } finally {
    await session.close();
  }
  const bad = run.checks.filter((c) => !c.ok);
  const d = run.diff;
  const iss = run.issues;
  // watched changes and failed checks go to the alert channels
  let sent = [];
  if (params.alert !== false) {
    const cfg = readAlerts(cwd);
    if (cfg.channels.length) {
      try { sent = await sendAlert(cwd, scrapeAlert(spec, run, { on: cfg.on })); } catch (e) { sent = [{ channel: '?', ok: false, error: e.message }]; }
    }
  }
  const watched = run.watch?.items || [];
  return {
    ok: bad.length === 0,
    text: `Scraped ${spec.name}${rc.label ? ` (${rc.label})` : ''}: ${run.rows.length} item(s) from ${run.pages.length} page(s) in ${(run.durationMs / 1000).toFixed(1)} s.${run.previousRunId ? ` Since the last run: ${d.added} new, ${d.removed} gone, ${d.changed} changed${d.changedRows.length ? ` (${d.changedRows.slice(0, 3).map((c) => `${c.key}: ${Object.entries(c.fields).map(([f, [a, b]]) => `${f} ${JSON.stringify(a)} → ${JSON.stringify(b)}`).join(', ')}`).join('; ')})` : ''}.` : ' First run.'}${run.skipped.length ? `\nSkipped (robots.txt): ${run.skipped.map((x) => x.url).join(', ')}` : ''}\nData checks: ${bad.length ? bad.map((c) => `✗ ${c.detail}`).join('; ') : `all ${run.checks.length} passed`}.${iss.opened.length || iss.reopened.length ? ` Issues: ${[...iss.opened, ...iss.reopened].join(', ')}.` : ''}${iss.closed.length ? ` Closed: ${iss.closed.join(', ')}.` : ''}${watched.length ? `\nWatched changes (${run.watch.total}):\n${watched.slice(0, 10).map((c) => `• ${changeLine(c)}`).join('\n')}` : spec.watch && !run.previousRunId ? '\nWatching for changes from the next run on.' : ''}${sent.length ? `\n${sentText(sent)}` : ''}\nSample:\n${run.rows.slice(0, 5).map((x) => JSON.stringify(stripMeta(x))).join('\n')}\n\nData: ${path.relative(cwd, dataDir(cwd, spec.id || slugOf(spec.name)))}/ (automation_scrape_data for history and export).`,
    data: { watch: run.watch, alerts: sent.length ? sent : undefined, runId: run.runId, scraper: run.scraper, count: run.rows.length, pages: run.pages, diff: { added: d.added, removed: d.removed, changed: d.changed, changedRows: d.changedRows.slice(0, 10) }, checks: run.checks, issues: iss, skipped: run.skipped, errors: run.errors, sample: run.rows.slice(0, 10).map(stripMeta), columns: columnsOf(run.rows) },
  };
}

const stripMeta = (r) => Object.fromEntries(Object.entries(r).filter(([k]) => !k.startsWith('__')));
const columnsOf = (rows) => [...new Set(rows.flatMap((r) => Object.keys(r)))].filter((c) => !c.startsWith('__'));

function data(params, cwd) {
  const action = params.action || 'list';
  if (action === 'list') {
    const all = listScrapers(cwd).map((s) => {
      const h = readHistoryOf(cwd, s.id);
      const last = h[h.length - 1];
      return { id: s.id, name: s.name, url: s.url || s.urls?.[0] || null, flow: s.flow || null, runs: h.length, last: last || null, description: s.description || '', watch: s.watch || null, role: s.role || null, env: s.env || null };
    });
    return { ok: true, text: all.length ? all.map((s) => `- ${s.name}: ${s.runs} run(s)${s.last ? `, last ${s.last.at} ${s.last.count} items (+${s.last.added} −${s.last.removed} ~${s.last.changed})${s.last.problems ? `, ${s.last.problems} failed check(s)` : ''}` : ''}`).join('\n') : 'No scrapers yet (automation_scrape_detect, then automation_scraper_save).', data: { scrapers: all } };
  }
  const spec = loadScraper(cwd, params.scraper);
  if (!spec) return { ok: false, text: `No scraper "${params.scraper}".` };
  if (action === 'remove') {
    removeScraper(cwd, spec.id, { keepData: params.keepData !== false });
    return { ok: true, text: `Removed scraper ${spec.name}${params.keepData === false ? ' and its data' : ' (its data is kept)'}.` };
  }
  if (action === 'history') {
    const h = readHistoryOf(cwd, spec.id);
    return { ok: true, text: h.length ? h.slice(-30).reverse().map((x) => `${x.at} ${x.runId}: ${x.count} items, +${x.added} −${x.removed} ~${x.changed}${x.problems ? `, ${x.problems} failed check(s)` : ''}`).join('\n') : 'No runs yet.', data: { history: h } };
  }
  if (action === 'trend') {
    const t = trendOf(cwd, spec.id, params.field, { key: keyField(spec), top: params.top ?? 8 });
    if (!t.runs.length) return { ok: false, text: `No runs of ${spec.name} yet.` };
    if (!t.field) return { ok: false, text: `${spec.name} has no number field to follow (give fields a type: price, number or int).`, data: t };
    const first = t.runs.find((r) => r.avg != null);
    const last = [...t.runs].reverse().find((r) => r.avg != null);
    return {
      ok: true,
      text: `${spec.name}, ${t.field} over ${t.runs.length} run(s): average ${first?.avg} → ${last?.avg}, lowest ${last?.min}, highest ${last?.max}.${t.series.length ? `\nChanged most:\n${t.series.slice(0, 5).map((x) => `• ${x.name}: ${x.points.map((p) => p.v).join(' → ')}`).join('\n')}` : ''}${t.numericFields.length > 1 ? `\nOther number fields: ${t.numericFields.filter((x) => x !== t.field).join(', ')}.` : ''}`,
      data: t,
    };
  }
  const run = readRun(cwd, spec.id, params.runId);
  if (!run) return { ok: false, text: `No run of ${spec.name}${params.runId ? ` with id ${params.runId}` : ''} yet.` };
  if (action === 'diff') {
    const h = readHistoryOf(cwd, spec.id);
    const olderId = params.against || h[h.findIndex((x) => x.runId === run.runId) - 1]?.runId;
    const older = olderId ? readRun(cwd, spec.id, olderId) : null;
    if (!older) return { ok: false, text: 'There is no earlier run to compare with.' };
    const d = diffRows(older.rows, run.rows, keyField(spec));
    return {
      ok: true,
      text: `${older.runId} → ${run.runId}: ${d.added.length} new, ${d.removed.length} gone, ${d.changed.length} changed.\n${[...d.added.slice(0, 5).map((r) => `+ ${JSON.stringify(stripMeta(r))}`), ...d.removed.slice(0, 5).map((r) => `- ${JSON.stringify(stripMeta(r))}`), ...d.changed.slice(0, 10).map((c) => `~ ${c.key}: ${Object.entries(c.fields).map(([f, [a, b]]) => `${f} ${JSON.stringify(a)} → ${JSON.stringify(b)}`).join(', ')}`)].join('\n')}`,
      data: { from: older.runId, to: run.runId, added: d.added.map(stripMeta), removed: d.removed.map(stripMeta), changed: d.changed },
    };
  }
  const rows = filterRows(run.rows, params.query || {}).map(stripMeta);
  if (action === 'show') {
    const limit = Math.max(1, Math.min(500, Number(params.limit) || 20));
    return { ok: true, text: `${spec.name}, ${run.runId} (${run.at}): ${rows.length} row(s)${params.query ? ' matching' : ''}.\n${rows.slice(0, limit).map((r) => JSON.stringify(r)).join('\n')}`, data: { runId: run.runId, at: run.at, total: rows.length, columns: columnsOf(run.rows), rows: rows.slice(0, limit), checks: run.checks, diff: run.diff ? { added: run.diff.added, removed: run.diff.removed, changed: run.diff.changed } : null } };
  }
  if (action === 'export') {
    const fmt = params.format === 'json' ? 'json' : 'csv';
    const out = path.resolve(cwd, params.out || path.join('automation', 'exports', `${spec.id}-${run.at.slice(0, 10)}.${fmt}`));
    if (!out.startsWith(path.resolve(cwd) + path.sep)) return { ok: false, text: 'Export inside the workspace only.' };
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, fmt === 'json' ? JSON.stringify(rows, null, 2) : toCsv(rows, columnsOf(run.rows)), 'utf8');
    return { ok: true, text: `Wrote ${rows.length} row(s) of ${spec.name} (${run.runId}) to ${path.relative(cwd, out)}.`, data: { file: path.relative(cwd, out), rows: rows.length } };
  }
  return { ok: false, text: `Unknown action "${action}".` };
}
