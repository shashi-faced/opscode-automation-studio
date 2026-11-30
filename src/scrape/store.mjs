// Scrapers and the data they collect, with history.
//
//   automation/scrapers/<id>.json                the scraper (what to read, where, checks)
//   automation/data/scrapes/<id>/<runId>.json    every run: rows, pages, errors, checks, diff
//   automation/data/scrapes/<id>/history.json    one line per run: count, added, removed, changed
//
// Each run is compared with the previous one by the scraper's key field (by default the first url
// field, else all fields), so the history says what is new, gone or changed (e.g. a price).
import fs from 'node:fs';
import path from 'node:path';

export const slugOf = (s) => String(s || 'scraper').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'scraper';

export function scrapersDir(cwd) {
  return path.join(cwd, 'automation', 'scrapers');
}

export function dataDir(cwd, id) {
  return path.join(cwd, 'automation', 'data', 'scrapes', slugOf(id));
}

export function listScrapers(cwd) {
  let names = [];
  try { names = fs.readdirSync(scrapersDir(cwd)).filter((n) => n.endsWith('.json')); } catch {}
  return names.map((n) => { try { return JSON.parse(fs.readFileSync(path.join(scrapersDir(cwd), n), 'utf8')); } catch { return null; } }).filter(Boolean);
}

export function loadScraper(cwd, name) {
  const want = String(name || '').toLowerCase();
  return listScrapers(cwd).find((s) => s.id === name || s.id === slugOf(name) || String(s.name).toLowerCase() === want) || null;
}

export function saveScraper(cwd, spec) {
  const id = spec.id || slugOf(spec.name);
  const out = { ...spec, id, updatedAt: new Date().toISOString(), createdAt: spec.createdAt || new Date().toISOString() };
  fs.mkdirSync(scrapersDir(cwd), { recursive: true });
  fs.writeFileSync(path.join(scrapersDir(cwd), `${id}.json`), JSON.stringify(out, null, 2), 'utf8');
  return out;
}

export function removeScraper(cwd, id, { keepData = true } = {}) {
  try { fs.unlinkSync(path.join(scrapersDir(cwd), `${slugOf(id)}.json`)); } catch { return false; }
  if (!keepData) fs.rmSync(dataDir(cwd, id), { recursive: true, force: true });
  return true;
}

/** The field that identifies a row: the scraper's key, else the first url field, else none. */
export function keyField(spec) {
  if (spec.key) return spec.key;
  const f = Object.entries(spec.fields || {}).find(([k, v]) => (typeof v === 'object' && v.type === 'url') || (typeof v === 'string' && /@href$/.test(v)) || k === 'url');
  return f ? f[0] : null;
}

const rowKey = (r, key) => (key ? String(r[key] ?? '') : JSON.stringify(Object.fromEntries(Object.entries(r).filter(([k]) => !k.startsWith('__')))));

/** What changed between two runs' rows: { added, removed, changed: [{ key, fields: { f: [old, new] } }] }. */
export function diffRows(prev = [], cur = [], key = null) {
  const a = new Map(prev.map((r) => [rowKey(r, key), r]));
  const b = new Map(cur.map((r) => [rowKey(r, key), r]));
  const added = [], removed = [], changed = [];
  for (const [k, r] of b) if (!a.has(k)) added.push(r);
  for (const [k, r] of a) if (!b.has(k)) removed.push(r);
  if (key) {
    for (const [k, r] of b) {
      const o = a.get(k);
      if (!o) continue;
      const fields = {};
      for (const f of new Set([...Object.keys(o), ...Object.keys(r)])) {
        if (f.startsWith('__')) continue;
        if (JSON.stringify(o[f]) !== JSON.stringify(r[f])) fields[f] = [o[f], r[f]];
      }
      if (Object.keys(fields).length) changed.push({ key: k, fields });
    }
  }
  return { added, removed, changed };
}

export function readHistoryOf(cwd, id) {
  try { return JSON.parse(fs.readFileSync(path.join(dataDir(cwd, id), 'history.json'), 'utf8')) || []; } catch { return []; }
}

export function readRun(cwd, id, runId) {
  const hist = readHistoryOf(cwd, id);
  const rid = runId || hist[hist.length - 1]?.runId;
  if (!rid) return null;
  try { return JSON.parse(fs.readFileSync(path.join(dataDir(cwd, id), `${rid}.json`), 'utf8')); } catch { return null; }
}

/** Save a run, compare it with the previous one, keep at most `keep` runs. Returns the saved run. */
export function saveRun(cwd, spec, run, { keep = 50 } = {}) {
  const id = spec.id || slugOf(spec.name);
  const dir = dataDir(cwd, id);
  fs.mkdirSync(dir, { recursive: true });
  const prev = readRun(cwd, id);
  const key = keyField(spec);
  const d = prev ? diffRows(prev.rows, run.rows, key) : { added: run.rows, removed: [], changed: [] };
  const saved = {
    ...run,
    scraper: { id, name: spec.name },
    key,
    previousRunId: prev?.runId || null,
    diff: { added: d.added.length, removed: d.removed.length, changed: d.changed.length, addedRows: d.added.slice(0, 20), removedRows: d.removed.slice(0, 20), changedRows: d.changed.slice(0, 20) },
  };
  fs.writeFileSync(path.join(dir, `${run.runId}.json`), JSON.stringify(saved, null, 2), 'utf8');
  const hist = readHistoryOf(cwd, id);
  hist.push({ runId: run.runId, at: run.at, count: run.rows.length, pages: run.pages?.length || 0, added: d.added.length, removed: d.removed.length, changed: d.changed.length, problems: (run.checks || []).filter((c) => !c.ok).length, watched: run.watch?.total || 0, ok: run.ok, source: run.source || null });
  const drop = hist.length > keep ? hist.splice(0, hist.length - keep) : [];
  for (const h of drop) { try { fs.unlinkSync(path.join(dir, `${h.runId}.json`)); } catch {} }
  fs.writeFileSync(path.join(dir, 'history.json'), JSON.stringify(hist, null, 2), 'utf8');
  return saved;
}

const csvCell = (v) => {
  if (v == null) return '';
  const s = Array.isArray(v) ? v.join('; ') : typeof v === 'object' ? JSON.stringify(v) : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function toCsv(rows, columns) {
  const cols = columns || [...new Set(rows.flatMap((r) => Object.keys(r)))].filter((c) => !c.startsWith('__'));
  return [cols.map(csvCell).join(','), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(','))].join('\n') + '\n';
}

/** Rows matching { field: "text it contains" } (case-insensitive), numbers with { field: { min, max } }. */
export function filterRows(rows, query = {}) {
  return rows.filter((r) => Object.entries(query).every(([k, q]) => {
    const v = r[k];
    if (q && typeof q === 'object') return typeof v === 'number' && (q.min == null || v >= q.min) && (q.max == null || v <= q.max);
    return String(v ?? '').toLowerCase().includes(String(q).toLowerCase());
  }));
}

/** A readable name for a row: name / title / the first text that is not a link. */
export function rowName(r, key) {
  for (const k of ['name', 'title', 'product', 'item', 'label']) if (typeof r[k] === 'string' && r[k].trim()) return r[k].trim().slice(0, 80);
  const t = Object.entries(r).find(([k, v]) => !k.startsWith('__') && k !== key && typeof v === 'string' && v.trim() && !/^https?:/i.test(v));
  return t ? t[1].trim().slice(0, 80) : key ? String(r[key] ?? '') : '';
}

/**
 * Changes worth an alert (0.8.0), against the previous run. watch: { added, removed, changed (default
 * true), fields: [changed fields to watch, default all], minChangePct (numbers), direction: up | down,
 * below: { field: limit }, above: { field: limit } } (an item crossing a limit). The first run only
 * sets the starting point. Returns { items: [{ kind, key, name, field, from, to, pct, limit }], total }.
 */
export function watchChanges(watch, prevRows, rows, key) {
  if (!watch || !Array.isArray(prevRows)) return { items: [], total: 0 };
  const id = (r) => (key ? String(r[key] ?? '') : JSON.stringify(Object.fromEntries(Object.entries(r).filter(([k]) => !k.startsWith('__')))));
  const prev = new Map(prevRows.map((r) => [id(r), r]));
  const cur = new Map(rows.map((r) => [id(r), r]));
  const fields = Array.isArray(watch.fields) && watch.fields.length ? watch.fields : null;
  const minPct = Number(watch.minChangePct) || 0;
  const items = [];
  if (watch.added !== false) for (const [k, r] of cur) if (!prev.has(k)) items.push({ kind: 'added', key: k, name: rowName(r, key), ...(fields ? { field: fields[0], value: r[fields[0]] } : {}) });
  if (watch.removed !== false) for (const [k, r] of prev) if (!cur.has(k)) items.push({ kind: 'removed', key: k, name: rowName(r, key) });
  if (watch.changed !== false && key) {
    for (const [k, r] of cur) {
      const p = prev.get(k);
      if (!p) continue;
      for (const f of fields || Object.keys(r).filter((x) => !x.startsWith('__') && x !== key)) {
        const a = p[f];
        const b = r[f];
        if (JSON.stringify(a ?? null) === JSON.stringify(b ?? null)) continue;
        let pct = null;
        if (typeof a === 'number' && typeof b === 'number') {
          if (a !== 0) pct = Math.round(((b - a) / Math.abs(a)) * 1000) / 10;
          if (pct != null && Math.abs(pct) < minPct) continue;
          if (watch.direction === 'down' && !(b < a)) continue;
          if (watch.direction === 'up' && !(b > a)) continue;
        }
        items.push({ kind: 'changed', key: k, name: rowName(r, key), field: f, from: a ?? null, to: b ?? null, pct });
      }
    }
  }
  for (const [kind, limits] of [['below', watch.below], ['above', watch.above]]) {
    for (const [f, limit] of Object.entries(limits || {})) {
      for (const [k, r] of cur) {
        const v = r[f];
        if (typeof v !== 'number') continue;
        const crosses = (x) => typeof x === 'number' && (kind === 'below' ? x < limit : x > limit);
        const p = prev.get(k);
        if (crosses(v) && !crosses(p?.[f])) items.push({ kind, key: k, name: rowName(r, key), field: f, to: v, from: p?.[f] ?? null, limit });
      }
    }
  }
  return { items: items.slice(0, 200), total: items.length };
}

/**
 * A number field over the runs (0.8.0): per run count, min, average, max; and per item (by key) its
 * values, the items that changed most first. field: default the first number field.
 */
export function trendOf(cwd, id, field, { key = null, top = 8, runs = 50 } = {}) {
  const hist = readHistoryOf(cwd, id).slice(-Math.max(2, Math.min(200, runs)));
  const points = [];
  const series = new Map();
  let numeric = [];
  let f = field;
  for (const h of hist) {
    const run = readRun(cwd, id, h.runId);
    if (!run) continue;
    if (!numeric.length) numeric = [...new Set(run.rows.flatMap((r) => Object.entries(r).filter(([k, v]) => !k.startsWith('__') && typeof v === 'number').map(([k]) => k)))];
    if (!f) f = numeric[0];
    if (!f) { points.push({ runId: h.runId, at: h.at, count: run.rows.length }); continue; }
    const vals = run.rows.map((r) => r[f]).filter((v) => typeof v === 'number' && Number.isFinite(v));
    const sum = vals.reduce((a, b) => a + b, 0);
    points.push({ runId: h.runId, at: h.at, count: run.rows.length, n: vals.length, min: vals.length ? Math.min(...vals) : null, max: vals.length ? Math.max(...vals) : null, avg: vals.length ? Math.round((sum / vals.length) * 100) / 100 : null });
    const k = key || run.key;
    if (k) {
      for (const r of run.rows) {
        const v = r[f];
        if (typeof v !== 'number') continue;
        const kk = String(r[k] ?? '');
        const s = series.get(kk) || { key: kk, name: rowName(r, k), points: [] };
        s.points.push({ at: h.at, v });
        series.set(kk, s);
      }
    }
  }
  const ranked = [...series.values()]
    .map((s) => { const vs = s.points.map((p) => p.v); return { ...s, spread: Math.max(...vs) - Math.min(...vs) }; })
    .sort((a, b) => b.spread - a.spread || b.points.length - a.points.length)
    .slice(0, Math.max(0, Math.min(30, top)));
  return { field: f || null, numericFields: numeric, runs: points, series: ranked };
}
