// Reading data off pages: repeated items (cards, rows) with fields, typed values, and a detector
// that proposes what a page has to scrape (tables, repeated item lists, a "next page" link).
//
// A scraper spec:
//   { items: "css of one item" (omit: the whole page is one row),
//     fields: { name: "css" | "css@attr" | { selector, attr: text|href|src|value|html|<attr>, type, regex, all } },
//     ... }
// types: text (default), number, int, price, date, url, bool. "all": every match, as a list.

/** "h3.title@href" → { selector: "h3.title", attr: "href" }. */
export function fieldSpec(f) {
  if (f == null) return { selector: null };
  if (typeof f === 'string') {
    const m = /^(.*?)@([\w-]+)$/.exec(f.trim());
    return m ? { selector: m[1].trim() || null, attr: m[2] } : { selector: f.trim() || null };
  }
  return { ...f };
}

export function normalizeSpec(spec) {
  const fields = {};
  for (const [k, v] of Object.entries(spec.fields || {})) fields[k] = fieldSpec(v);
  return { ...spec, fields };
}

/** Runs in the page: rows of { field: raw value }. Self-contained (it is serialized). */
export function extractInPage({ items, fields, limit = 1000 }) {
  const abs = (u) => { try { return new URL(u, location.href).href; } catch { return u; } };
  const read = (el, f) => {
    if (!el) return null;
    const attr = f.attr || 'text';
    if (attr === 'text') return (el.innerText ?? el.textContent ?? '').replace(/\s+/g, ' ').trim() || null;
    if (attr === 'html') return el.innerHTML;
    if (attr === 'value') return el.value ?? null;
    const v = el.getAttribute(attr);
    if (v == null) return null;
    return attr === 'href' || attr === 'src' ? abs(v) : v;
  };
  const pick = (root, f) => {
    if (!f.selector || f.selector === ':scope') return f.all ? [root] : root;
    try { return f.all ? Array.from(root.querySelectorAll(f.selector)) : root.querySelector(f.selector); } catch { return f.all ? [] : null; }
  };
  let roots;
  try { roots = items ? Array.from(document.querySelectorAll(items)) : [document.body]; } catch { roots = []; }
  return roots.slice(0, limit).map((r) => {
    const row = {};
    for (const [k, f] of Object.entries(fields)) {
      const got = pick(r, f);
      row[k] = f.all ? got.map((e) => read(e, f)).filter((x) => x != null) : read(got, f);
    }
    return row;
  });
}

/** "₹1,299.00" → 1299, "1.299,50 €" → 1299.5, "-3" → -3; null when there is no number. */
export function parseNumber(s) {
  if (typeof s === 'number') return s;
  const t = String(s ?? '').replace(/[^\d.,-]/g, '');
  if (!/\d/.test(t)) return null;
  let x = t;
  const lastDot = x.lastIndexOf('.'), lastComma = x.lastIndexOf(',');
  if (lastDot >= 0 && lastComma >= 0) {
    x = lastComma > lastDot ? x.replace(/\./g, '').replace(',', '.') : x.replace(/,/g, '');
  } else if (lastComma >= 0) {
    x = /,\d{3}$/.test(x) && x.split(',').length >= 2 && !/,\d{1,2}$/.test(x) ? x.replace(/,/g, '') : x.replace(',', '.');
  } else if ((x.match(/\./g) || []).length > 1) {
    x = x.replace(/\./g, '');
  }
  const n = Number(x.replace(/(?!^)-/g, ''));
  return Number.isFinite(n) ? n : null;
}

/** A raw value as its field's type (null when it does not parse). */
export function typed(raw, f = {}) {
  if (Array.isArray(raw)) return raw.map((r) => typed(r, { ...f, all: false }));
  let v = raw;
  if (v != null && f.regex) {
    const m = new RegExp(f.regex, 'i').exec(String(v));
    v = m ? (m[1] !== undefined ? m[1] : m[0]) : null;
  }
  if (v == null || v === '') return null;
  switch (f.type) {
    case 'number':
    case 'price': return parseNumber(v);
    case 'int': { const n = parseNumber(v); return n == null ? null : Math.round(n); }
    case 'date': {
      // a written date is a calendar day: no time zone shift
      const iso = /^(\d{4}-\d{2}-\d{2})/.exec(String(v).trim());
      if (iso) return iso[1];
      const ms = Date.parse(String(v));
      if (!Number.isFinite(ms)) return null;
      const d = new Date(ms);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    }
    case 'bool': return /^(true|yes|1|in stock|available|on)$/i.test(String(v).trim());
    case 'url': try { return new URL(String(v)).href; } catch { return null; }
    default: return String(v);
  }
}

/** Rows with typed values. Also counts values that did not parse, per field (for data checks). */
export function typeRows(rawRows, fields) {
  const bad = {};
  const rows = rawRows.map((r) => {
    const out = {};
    for (const [k, f] of Object.entries(fields)) {
      const v = typed(r[k], f);
      if (r[k] != null && r[k] !== '' && v == null && f.type && f.type !== 'text') bad[k] = (bad[k] || 0) + 1;
      out[k] = v;
    }
    if (r.__page) out.__page = r.__page;
    return out;
  });
  return { rows, unparsed: bad };
}

/**
 * Runs in the page: what there is to scrape. Tables (header → fields), lists of repeated items
 * (≥ 3 siblings alike) with their likely fields (title, link, image, price, other texts), and a
 * next-page link. Self-contained.
 */
export function detectInPage({ max = 5 }) {
  const esc = (s) => (window.CSS && CSS.escape ? CSS.escape(s) : String(s).replace(/[^\w-]/g, '\\$&'));
  const pathOf = (el) => {
    if (el.id && document.querySelectorAll('#' + esc(el.id)).length === 1) return '#' + esc(el.id);
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && cur !== document.body && parts.length < 5) {
      if (cur.id && document.querySelectorAll('#' + esc(cur.id)).length === 1) { parts.unshift('#' + esc(cur.id)); break; }
      let p = cur.tagName.toLowerCase();
      const cls = Array.from(cur.classList).filter((c) => /^[a-z][\w-]{1,30}$/i.test(c)).slice(0, 2);
      if (cls.length) p += '.' + cls.map(esc).join('.');
      parts.unshift(p);
      cur = cur.parentElement;
    }
    return parts.join(' > ') || 'body';
  };
  const sig = (el) => el.tagName + '.' + Array.from(el.classList).sort().join('.');
  const text = (el) => (el.innerText || '').replace(/\s+/g, ' ').trim();
  const rel = (item, el) => {
    if (el === item) return ':scope';
    const tag = el.tagName.toLowerCase();
    const cls = Array.from(el.classList).filter((c) => /^[a-z][\w-]{1,30}$/i.test(c))[0];
    const s = cls ? `${tag}.${esc(cls)}` : tag;
    if (item.querySelectorAll(s).length === 1) return s;
    const nth = Array.from(el.parentElement.children).filter((c) => c.tagName === el.tagName).indexOf(el) + 1;
    return `${tag}:nth-of-type(${nth})`;
  };
  const PRICE = /(?:[$€£₹¥]|rs\.?|inr|usd|eur)\s?\d|\d[\d,.]*\s?(?:[$€£₹¥]|rs\.?|inr|usd|eur)\b/i;
  const out = [];

  // tables
  for (const t of Array.from(document.querySelectorAll('table'))) {
    const rows = Array.from(t.querySelectorAll('tbody tr')).filter((r) => r.querySelector('td'));
    const bodyRows = rows.length ? rows : Array.from(t.querySelectorAll('tr')).filter((r) => r.querySelector('td'));
    if (bodyRows.length < 2) continue;
    let heads = Array.from(t.querySelectorAll('thead th')).map(text);
    if (!heads.length) heads = Array.from(t.querySelectorAll('tr:first-child th')).map(text);
    const cols = bodyRows[0].querySelectorAll('td').length;
    const fields = {};
    for (let i = 0; i < cols; i++) {
      const name = (heads[i] || `column ${i + 1}`).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || `col${i + 1}`;
      const cell = bodyRows[0].querySelectorAll('td')[i];
      const link = cell && cell.querySelector('a[href]');
      fields[name] = { selector: `td:nth-child(${i + 1})` };
      if (PRICE.test(text(cell || document.body))) fields[name].type = 'price';
      if (link) fields[`${name}_link`] = { selector: `td:nth-child(${i + 1}) a`, attr: 'href', type: 'url' };
    }
    out.push({ kind: 'table', items: `${pathOf(t)} tr:has(td)`, fields, count: bodyRows.length, score: bodyRows.length * cols });
  }

  // repeated items
  const groups = new Map();
  for (const el of Array.from(document.body.querySelectorAll('*'))) {
    if (!el.parentElement || ['SCRIPT', 'STYLE', 'TR', 'TD', 'TH', 'TBODY', 'OPTION', 'BR'].includes(el.tagName)) continue;
    if (text(el).length < 3) continue;
    const key = pathOf(el.parentElement) + ' >> ' + sig(el);
    const g = groups.get(key) || { parent: el.parentElement, els: [] };
    if (g.parent === el.parentElement) g.els.push(el);
    groups.set(key, g);
  }
  for (const g of groups.values()) {
    if (g.els.length < 3) continue;
    const first = g.els[0];
    if (first.closest('nav, header, footer') && !first.closest('main')) continue;
    const fields = {};
    const used = new Set();
    const add = (name, el, extra = {}) => {
      if (!el || used.has(el)) return;
      let n = name, i = 2;
      while (fields[n]) n = `${name}_${i++}`;
      fields[n] = { selector: rel(first, el), ...extra };
      used.add(el);
    };
    add('title', first.querySelector('h1,h2,h3,h4,h5,h6,strong,[class*="title" i],[class*="name" i]'));
    const link = first.matches('a[href]') ? first : first.querySelector('a[href]');
    if (link) fields[fields.url ? 'url_2' : 'url'] = { selector: link === first ? ':scope' : rel(first, link), attr: 'href', type: 'url' };
    const img = first.querySelector('img[src]');
    if (img) fields.image = { selector: rel(first, img), attr: 'src', type: 'url' };
    const leaves = Array.from(first.querySelectorAll('*')).filter((e) => !e.children.length && text(e));
    for (const e of leaves) {
      if (used.has(e) || [...used].some((u) => u.contains && u.contains(e))) continue;
      const t = text(e);
      if (PRICE.test(t)) { add('price', e, { type: 'price' }); continue; }
      const cls = Array.from(e.classList).find((c) => /^[a-z][\w-]{1,30}$/i.test(c));
      if (cls && Object.keys(fields).length < 8) add(cls.replace(/[^a-z0-9]+/gi, '_').toLowerCase(), e, /^\d[\d.,]*$/.test(t) ? { type: 'number' } : {});
    }
    if (!Object.keys(fields).length) fields.text = { selector: ':scope' };
    const items = pathOf(g.parent) + ' > ' + (() => { const tag = first.tagName.toLowerCase(); const cls = Array.from(first.classList).filter((c) => /^[a-z][\w-]{1,30}$/i.test(c)); return cls.length ? `${tag}.${cls.map(esc).join('.')}` : tag; })();
    out.push({ kind: 'list', items, fields, count: g.els.length, score: g.els.length * (1 + Object.keys(fields).length) });
  }

  // nested duplicates: keep the outer one when it has the same count
  out.sort((a, b) => b.score - a.score);
  const picked = [];
  for (const c of out) {
    if (picked.some((p) => p.count === c.count && (c.items.startsWith(p.items) || p.items.startsWith(c.items)))) continue;
    picked.push(c);
    if (picked.length >= max) break;
  }

  // a next-page link
  let next = null;
  const nx = document.querySelector('a[rel~="next"]')
    || Array.from(document.querySelectorAll('a[href], button')).find((e) => /^(next( page)?|›|»|>|→|load more|show more)$/i.test(text(e)) || /next/i.test(e.getAttribute('aria-label') || ''));
  if (nx) next = nx.matches('a[rel~="next"]') ? 'a[rel~="next"]' : (nx.tagName === 'A' ? `a:text-is("${text(nx)}")` : `button:text-is("${text(nx)}")`);
  return { candidates: picked.map(({ score, ...c }) => c), next, title: document.title, url: location.href };
}
