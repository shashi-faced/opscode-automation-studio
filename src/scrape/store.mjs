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
  hist.push({ runId: run.runId, at: run.at, count: run.rows.length, pages: run.pages?.length || 0, added: d.added.length, removed: d.removed.length, changed: d.changed.length, problems: (run.checks || []).filter((c) => !c.ok).length, ok: run.ok, source: run.source || null });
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
