// What is in a downloaded file (0.11.0): PDF text, CSV / Excel rows, Word text, JSON, HTML and
// plain text, and the checks a download step makes on it (name, type, size, texts, rows, columns).
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { pdfText } from './pdf.mjs';

/** Entries of a zip file (Excel and Word files are zips). read(name) gives the bytes. */
export function unzip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('not a zip file');
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const files = new Map();
  for (let n = 0; n < count && off + 46 <= buf.length; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) break;
    const method = buf.readUInt16LE(off + 10);
    const csize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const local = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    files.set(name, { method, data: buf.subarray(start, start + csize) });
    off += 46 + nameLen + extraLen + commentLen;
  }
  return {
    names: [...files.keys()],
    read(name) {
      const f = files.get(name);
      if (!f) return null;
      return f.method === 8 ? zlib.inflateRawSync(f.data) : f.data;
    },
  };
}

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
export function xmlText(s) {
  return String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => (e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ENT[e.toLowerCase()] ?? m));
}

function colIndex(ref) {
  const letters = /^[A-Z]+/i.exec(ref || '')?.[0]?.toUpperCase() || '';
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** Sheets of an .xlsx: [{ name, rows: string[][] }]. */
export function xlsxSheets(zip) {
  const str = (n) => zip.read(n)?.toString('utf8') || '';
  const shared = [...str('xl/sharedStrings.xml').matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => [...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => xmlText(t[1])).join(''));
  const rels = new Map([...str('xl/_rels/workbook.xml.rels').matchAll(/<Relationship\b([^>]*)\/?>/g)].map((m) => [/Id="([^"]+)"/.exec(m[1])?.[1], /Target="([^"]+)"/.exec(m[1])?.[1]]));
  const sheets = [];
  for (const m of str('xl/workbook.xml').matchAll(/<sheet\b([^>]*)\/?>/g)) {
    const name = xmlText(/name="([^"]*)"/.exec(m[1])?.[1] || `Sheet${sheets.length + 1}`);
    const rid = /r:id="([^"]+)"/.exec(m[1])?.[1];
    let target = rels.get(rid) || `worksheets/sheet${sheets.length + 1}.xml`;
    target = target.startsWith('/') ? target.slice(1) : `xl/${target}`;
    const rows = [];
    for (const r of str(target).matchAll(/<row\b[^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g)) {
      const row = [];
      for (const c of (r[1] || '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = c[1];
        const inner = c[2] || '';
        const t = /\bt="([^"]+)"/.exec(attrs)?.[1];
        const at = colIndex(/\br="([^"]+)"/.exec(attrs)?.[1]);
        let v = xmlText(/<v>([\s\S]*?)<\/v>/.exec(inner)?.[1] ?? '');
        if (t === 's') v = shared[Number(v)] ?? '';
        else if (t === 'inlineStr') v = [...inner.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((x) => xmlText(x[1])).join('');
        else if (t === 'b') v = v === '1' ? 'TRUE' : 'FALSE';
        row[at >= 0 ? at : row.length] = v;
      }
      rows.push(Array.from(row, (x) => x ?? ''));
    }
    while (rows.length && rows[rows.length - 1].every((x) => x === '')) rows.pop();
    sheets.push({ name, rows });
  }
  return sheets;
}

/** Rows of a CSV / TSV (quotes, the delimiter worked out from the first line). */
export function csvRows(text) {
  const s = String(text).replace(/^﻿/, '');
  const first = s.split(/\r?\n/, 1)[0] || '';
  const count = (d) => first.split('"').filter((_, i) => i % 2 === 0).join('').split(d).length - 1;
  const delim = [',', ';', '\t', '|'].sort((a, b) => count(b) - count(a))[0];
  const rows = [];
  let row = [];
  let cell = '';
  let q = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === '"' && s[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c;
    } else if (c === '"') q = true;
    else if (c === delim) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((x) => x.trim() !== ''));
}

const rowsText = (rows) => rows.map((r) => r.join(' | ')).join('\n');
const TEXT_EXT = /\.(txt|log|md|xml|ics|vcf|yaml|yml|ini|conf)$/i;

/** What a file is and what it says: { type, size, text, rows?, sheets?, pages?, error? }. */
export function readFileContent(file, { name } = {}) {
  const buf = Buffer.isBuffer(file) ? file : fs.readFileSync(file);
  const fname = name || (typeof file === 'string' ? path.basename(file) : 'file');
  const ext = path.extname(fname).toLowerCase();
  const out = { name: fname, size: buf.length, type: 'binary', text: '' };
  try {
    if (buf.subarray(0, 5).toString('latin1') === '%PDF-' || ext === '.pdf') {
      const p = pdfText(buf);
      return { ...out, type: 'pdf', text: p.text, pages: p.pages, ...(p.text.trim() ? {} : { note: 'The PDF has no text (a scanned page or only pictures?)' }) };
    }
    if (buf[0] === 0x50 && buf[1] === 0x4b) {
      const z = unzip(buf);
      if (z.names.includes('xl/workbook.xml')) {
        const sheets = xlsxSheets(z);
        return { ...out, type: 'xlsx', sheets, rows: sheets[0]?.rows || [], text: sheets.map((s) => `${s.name}\n${rowsText(s.rows)}`).join('\n\n') };
      }
      if (z.names.includes('word/document.xml')) {
        const xml = z.read('word/document.xml').toString('utf8');
        const text = xml.split(/<\/w:p>/).map((p) => [...p.matchAll(/<w:t[^>]*>([\s\S]*?)<\/w:t>|<w:tab\/>/g)].map((m) => (m[1] != null ? xmlText(m[1]) : '\t')).join('')).filter((x) => x.trim()).join('\n');
        return { ...out, type: 'docx', text };
      }
      return { ...out, type: 'zip', files: z.names, text: z.names.join('\n') };
    }
    const utf = buf.toString('utf8').replace(/^﻿/, '');
    const printable = utf.length ? (utf.match(/[\x09\x0a\x0d\x20-\x7e -￿]/g) || []).length / utf.length : 1;
    if (printable < 0.9) return out;
    if (ext === '.csv' || ext === '.tsv') { const rows = csvRows(utf); return { ...out, type: 'csv', rows, text: rowsText(rows) }; }
    if (ext === '.json' || /^\s*[[{]/.test(utf)) {
      try {
        const json = JSON.parse(utf);
        const list = Array.isArray(json) ? json : Array.isArray(json?.data) ? json.data : Array.isArray(json?.items) ? json.items : null;
        const objs = list && list.length && list.every((x) => x && typeof x === 'object' && !Array.isArray(x));
        const cols = objs ? [...new Set(list.flatMap((x) => Object.keys(x)))] : null;
        return { ...out, type: 'json', json, ...(objs ? { rows: [cols, ...list.map((x) => cols.map((c) => (x[c] == null ? '' : typeof x[c] === 'object' ? JSON.stringify(x[c]) : String(x[c]))))] } : {}), text: JSON.stringify(json, null, 1) };
      } catch {}
    }
    if (ext === '.html' || ext === '.htm' || /^\s*<(!doctype|html)/i.test(utf)) {
      const text = xmlText(utf.replace(/<(script|style)[\s\S]*?<\/\1>/gi, '').replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, '\n').replace(/<[^>]+>/g, ' ')).split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');
      return { ...out, type: 'html', text };
    }
    // a file with commas or tabs on every line reads as a table
    const lines = utf.split(/\r?\n/).filter(Boolean);
    if (!TEXT_EXT.test(ext) && lines.length > 1 && lines.slice(0, 5).every((l) => /[,;\t]/.test(l))) { const rows = csvRows(utf); return { ...out, type: 'csv', rows, text: rowsText(rows) }; }
    return { ...out, type: 'text', text: utf };
  } catch (e) {
    return { ...out, error: `Could not read the ${ext.slice(1) || 'file'}: ${e.message}` };
  }
}

/** A short view of a file for people and the agent: type, size and the first lines or rows. */
export function contentPreview(c, { lines = 12 } = {}) {
  const head = [`${c.name}: ${c.type.toUpperCase()}, ${c.size >= 1024 ? `${(c.size / 1024).toFixed(1)} KB` : `${c.size} bytes`}${c.pages ? `, ${c.pages} page${c.pages === 1 ? '' : 's'}` : ''}${c.rows ? `, ${Math.max(0, c.rows.length - 1)} data row${c.rows.length === 2 ? '' : 's'}` : ''}${c.sheets?.length > 1 ? ` (${c.sheets.length} sheets)` : ''}`];
  if (c.error) head.push(c.error);
  if (c.note) head.push(c.note);
  const body = String(c.text || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, lines).map((l) => `  ${l.slice(0, 160)}`);
  return [...head, ...body].join('\n');
}

const norm = (s) => String(s).replace(/\s+/g, ' ').trim().toLowerCase();
const squash = (s) => String(s).replace(/\s+/g, '').toLowerCase();
/** Does the file say this? (Spacing does not matter: PDF text often loses or adds spaces.) */
export function fileHas(c, want) {
  const text = c.text || '';
  return norm(text).includes(norm(want)) || squash(text).includes(squash(want));
}

function nameMatches(name, pattern) {
  const p = String(pattern);
  if (p.startsWith('/') && p.lastIndexOf('/') > 0) {
    try { return new RegExp(p.slice(1, p.lastIndexOf('/')), p.slice(p.lastIndexOf('/') + 1) || 'i').test(name); } catch {}
  }
  const re = new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i');
  return re.test(name);
}

/** A name pattern for a recorded file name: numbers and dates become * ("invoice-1042.pdf" → "invoice-*.pdf"). */
export function namePattern(name) {
  return String(name || '').replace(/\d[\d\-_.:T]*\d|\d/g, '*').replace(/\*+/g, '*');
}

/**
 * The checks of a download step on a file. expect: { name, type, minBytes, contains, notContains,
 * rows: n | { min, max }, columns, sheet }. Returns [{ what, ok, detail }].
 */
export function checkFile(c, expect = {}) {
  const out = [];
  const add = (what, ok, detail) => out.push({ what, ok, detail });
  if (!c.size) add('size', false, 'The file is empty');
  else if (expect.minBytes && c.size < Number(expect.minBytes)) add('size', false, `The file has ${c.size} bytes, at least ${expect.minBytes} expected`);
  if (c.error) add('read', false, c.error);
  if (expect.name && !nameMatches(c.name, expect.name)) add('name', false, `The file is called "${c.name}", not like "${expect.name}"`);
  else if (expect.name) add('name', true, `named ${c.name}`);
  if (expect.type && String(expect.type).toLowerCase() !== c.type) add('type', false, `The file is ${c.type.toUpperCase()}, ${String(expect.type).toUpperCase()} expected`);
  const sheet = expect.sheet && c.sheets ? c.sheets.find((s) => s.name.toLowerCase() === String(expect.sheet).toLowerCase()) : null;
  if (expect.sheet && c.sheets && !sheet) add('sheet', false, `No sheet "${expect.sheet}" (sheets: ${c.sheets.map((s) => s.name).join(', ')})`);
  const scope = sheet ? { ...c, rows: sheet.rows, text: rowsText(sheet.rows) } : c;
  for (const t of [].concat(expect.contains || []).filter((x) => x !== '' && x != null)) {
    const ok = fileHas(scope, t);
    add('contains', ok, ok ? `says "${t}"` : `The file does not say "${t}"${c.note ? ` (${c.note})` : ''}`);
  }
  for (const t of [].concat(expect.notContains || []).filter(Boolean)) {
    const ok = !fileHas(scope, t);
    add('notContains', ok, ok ? `does not say "${t}"` : `The file says "${t}"`);
  }
  if (expect.rows != null || expect.columns) {
    if (!scope.rows) add('rows', false, `The file has no rows (it is ${c.type.toUpperCase()}, not a table)`);
    else {
      const data = Math.max(0, scope.rows.length - 1);
      const r = typeof expect.rows === 'number' ? { min: expect.rows } : expect.rows || {};
      if (r.min != null) add('rows', data >= Number(r.min), data >= Number(r.min) ? `${data} rows` : `${data} data row${data === 1 ? '' : 's'}, at least ${r.min} expected`);
      if (r.max != null) add('rows', data <= Number(r.max), data <= Number(r.max) ? `${data} rows` : `${data} data rows, at most ${r.max} expected`);
      if (expect.columns) {
        const head = (scope.rows[0] || []).map(norm);
        const missing = [].concat(expect.columns).filter((col) => !head.includes(norm(col)));
        add('columns', !missing.length, missing.length ? `No column${missing.length > 1 ? 's' : ''} ${missing.map((m) => `"${m}"`).join(', ')} (columns: ${scope.rows[0]?.join(', ') || 'none'})` : `columns ${[].concat(expect.columns).join(', ')}`);
      }
    }
  }
  return out;
}

/** Lines of a file worth checking: totals, numbers with words, headings (for suggestions). */
export function notableLines(c, max = 5) {
  const lines = String(c.text || '').split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter((l) => l.length >= 4 && l.length <= 80);
  const score = (l) => (/total|amount|grand|balance|due|subtotal/i.test(l) ? 4 : /invoice|order|paid|tax|gst|report|statement/i.test(l) ? 2 : 0) + (/[A-Za-z]/.test(l) && /\d/.test(l) ? 1 : 0);
  return [...new Set(lines)].map((l, i) => ({ l, s: score(l), i })).sort((a, b) => b.s - a.s || a.i - b.i).slice(0, max).map((x) => x.l);
}
