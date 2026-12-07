// Text of a PDF, without a PDF library: objects and object streams, Flate streams, the page tree,
// fonts with ToUnicode maps (what Chrome, wkhtmltopdf, Word and most invoice generators write) or
// simple 1-byte encodings, and the text operators of each page (also inside form XObjects).
// Enough to check that an invoice or a report says what it should; not a renderer.
import zlib from 'node:zlib';

// ---- a small PDF object parser ------------------------------------------------------------
const WS = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]);
const DELIM = new Set([0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25]);

class Lexer {
  constructor(buf, pos = 0) { this.b = buf; this.p = pos; }
  skip() {
    const b = this.b;
    while (this.p < b.length) {
      const c = b[this.p];
      if (WS.has(c)) { this.p++; continue; }
      if (c === 0x25) { while (this.p < b.length && b[this.p] !== 0x0a && b[this.p] !== 0x0d) this.p++; continue; }
      break;
    }
  }
  /** The next token: { t: 'num'|'name'|'str'|'hex'|'op'|'[' |']'|'<<'|'>>'|'eof', v } */
  next() {
    this.skip();
    const b = this.b;
    if (this.p >= b.length) return { t: 'eof' };
    const c = b[this.p];
    if (c === 0x5b) { this.p++; return { t: '[' }; }
    if (c === 0x5d) { this.p++; return { t: ']' }; }
    if (c === 0x7b || c === 0x7d) { this.p++; return { t: 'op', v: String.fromCharCode(c) }; }
    if (c === 0x3c && b[this.p + 1] === 0x3c) { this.p += 2; return { t: '<<' }; }
    if (c === 0x3e && b[this.p + 1] === 0x3e) { this.p += 2; return { t: '>>' }; }
    if (c === 0x3c) {
      const end = b.indexOf(0x3e, this.p);
      const hex = b.toString('latin1', this.p + 1, end < 0 ? b.length : end).replace(/[^0-9a-fA-F]/g, '');
      this.p = end < 0 ? b.length : end + 1;
      return { t: 'hex', v: Buffer.from(hex.length % 2 ? `${hex}0` : hex, 'hex') };
    }
    if (c === 0x28) return { t: 'str', v: this.literal() };
    if (c === 0x2f) {
      let s = this.p + 1;
      let e = s;
      while (e < b.length && !WS.has(b[e]) && !DELIM.has(b[e])) e++;
      this.p = e;
      return { t: 'name', v: b.toString('latin1', s, e).replace(/#([0-9a-fA-F]{2})/g, (m, h) => String.fromCharCode(parseInt(h, 16))) };
    }
    let e = this.p;
    while (e < b.length && !WS.has(b[e]) && !DELIM.has(b[e])) e++;
    if (e === this.p) e++;
    const word = b.toString('latin1', this.p, e);
    this.p = e;
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(word)) return { t: 'num', v: Number(word) };
    return { t: 'op', v: word };
  }
  literal() {
    const b = this.b;
    const out = [];
    let depth = 0;
    this.p++;
    while (this.p < b.length) {
      const c = b[this.p++];
      if (c === 0x5c) {
        const n = b[this.p++];
        const esc = { 0x6e: 0x0a, 0x72: 0x0d, 0x74: 0x09, 0x62: 0x08, 0x66: 0x0c, 0x28: 0x28, 0x29: 0x29, 0x5c: 0x5c }[n];
        if (esc !== undefined) out.push(esc);
        else if (n >= 0x30 && n <= 0x37) {
          let oct = String.fromCharCode(n);
          for (let i = 0; i < 2 && b[this.p] >= 0x30 && b[this.p] <= 0x37; i++) oct += String.fromCharCode(b[this.p++]);
          out.push(parseInt(oct, 8) & 0xff);
        } else if (n === 0x0d) { if (b[this.p] === 0x0a) this.p++; } else if (n !== 0x0a) out.push(n);
        continue;
      }
      if (c === 0x28) depth++;
      if (c === 0x29) { if (depth === 0) break; depth--; }
      out.push(c);
    }
    return Buffer.from(out);
  }
}

/** Parse one object at the lexer's position (refs "1 0 R" become { ref: 1 }). */
function parseObj(lx, tok = lx.next()) {
  if (tok.t === '<<') {
    const d = {};
    for (;;) {
      const k = lx.next();
      if (k.t === '>>' || k.t === 'eof') return d;
      if (k.t !== 'name') continue;
      d[k.v] = parseObj(lx);
    }
  }
  if (tok.t === '[') {
    const a = [];
    for (;;) {
      const t = lx.next();
      if (t.t === ']' || t.t === 'eof') return a;
      a.push(parseObj(lx, t));
    }
  }
  if (tok.t === 'num') {
    // "n g R" is a reference
    const save = lx.p;
    const t2 = lx.next();
    if (t2.t === 'num' && Number.isInteger(tok.v)) {
      const t3 = lx.next();
      if (t3.t === 'op' && t3.v === 'R') return { ref: tok.v };
    }
    lx.p = save;
    return tok.v;
  }
  if (tok.t === 'name') return { name: tok.v };
  if (tok.t === 'str' || tok.t === 'hex') return tok.v;
  if (tok.t === 'op') return tok.v === 'true' ? true : tok.v === 'false' ? false : tok.v === 'null' ? null : tok.v;
  return null;
}

function decodeStream(dict, raw) {
  let data = raw;
  const f = dict.Filter;
  const filters = (Array.isArray(f) ? f : f ? [f] : []).map((x) => x?.name || x);
  for (const name of filters) {
    if (name === 'FlateDecode' || name === 'Fl') data = zlib.inflateSync(data, { finishFlush: zlib.constants.Z_SYNC_FLUSH });
    else if (name === 'ASCIIHexDecode' || name === 'AHx') data = Buffer.from(data.toString('latin1').replace(/[^0-9a-fA-F]/g, ''), 'hex');
    else return null; // images (DCT, JPX, CCITT...) and others: not text
  }
  return data;
}

/** All objects of the file: number → { value, stream (decoded Buffer | null) }. */
function readObjects(buf) {
  const s = buf.toString('latin1');
  const objs = new Map();
  const re = /(\d+)\s+(\d+)\s+obj\b/g;
  let m;
  while ((m = re.exec(s))) {
    const num = Number(m[1]);
    const lx = new Lexer(buf, m.index + m[0].length);
    let value;
    try { value = parseObj(lx); } catch { continue; }
    let stream = null;
    const after = s.slice(lx.p, lx.p + 30);
    const sm = /^\s*stream\r?\n/.exec(after);
    if (sm && value && typeof value === 'object') {
      const start = lx.p + sm[0].length;
      let end = typeof value.Length === 'number' ? start + value.Length : -1;
      if (end < 0 || !/^\s*endstream/.test(s.slice(end, end + 20))) end = s.indexOf('endstream', start);
      if (end < 0) end = buf.length;
      stream = { raw: buf.subarray(start, end) };
      re.lastIndex = end;
    }
    if (!objs.has(num) || stream) objs.set(num, { value, stream });
  }
  // compressed object streams (PDF 1.5+): the objects inside
  for (const [, o] of [...objs]) {
    if (o.value?.Type?.name !== 'ObjStm' || !o.stream) continue;
    let data;
    try { data = decodeStream(o.value, o.stream.raw); } catch { continue; }
    if (!data) continue;
    const first = Number(o.value.First) || 0;
    const head = new Lexer(data.subarray(0, first));
    const pairs = [];
    for (let i = 0; i < (Number(o.value.N) || 0); i++) {
      const a = head.next();
      const b = head.next();
      if (a.t !== 'num' || b.t !== 'num') break;
      pairs.push([a.v, b.v]);
    }
    for (const [num, off] of pairs) {
      if (objs.has(num)) continue;
      try { objs.set(num, { value: parseObj(new Lexer(data, first + off)), stream: null }); } catch {}
    }
  }
  return objs;
}

// ---- fonts ------------------------------------------------------------------------------------
// WinAnsi bytes 0x80-0x9f that are not Latin-1
const WIN = { 0x80: '€', 0x82: '‚', 0x83: 'ƒ', 0x84: '„', 0x85: '…', 0x86: '†', 0x87: '‡', 0x88: 'ˆ', 0x89: '‰', 0x8a: 'Š', 0x8b: '‹', 0x8c: 'Œ', 0x8e: 'Ž', 0x91: '‘', 0x92: '’', 0x93: '“', 0x94: '”', 0x95: '•', 0x96: '–', 0x97: '—', 0x98: '˜', 0x99: '™', 0x9a: 'š', 0x9b: '›', 0x9c: 'œ', 0x9e: 'ž', 0x9f: 'Ÿ' };
const GLYPHS = { space: ' ', rupee: '₹', rupeeindian: '₹', Euro: '€', endash: '–', emdash: '—', bullet: '•', quoteright: '’', quoteleft: '‘', quotedblleft: '“', quotedblright: '”', ellipsis: '…', fi: 'fi', fl: 'fl', hyphen: '-', period: '.', comma: ',', colon: ':', zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9' };

function utf16(buf) {
  let out = '';
  for (let i = 0; i + 1 < buf.length; i += 2) out += String.fromCharCode((buf[i] << 8) | buf[i + 1]);
  return out;
}

/** A ToUnicode CMap: { bytes, map: Map(code → text) }. */
export function parseCMap(text) {
  const map = new Map();
  let bytes = 0;
  const hexes = (str) => [...str.matchAll(/<([0-9a-fA-F]*)>/g)].map((x) => x[1]);
  for (const block of text.matchAll(/begincodespacerange([\s\S]*?)endcodespacerange/g)) for (const h of hexes(block[1])) bytes = Math.max(bytes, h.length / 2);
  for (const block of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    const h = hexes(block[1]);
    for (let i = 0; i + 1 < h.length; i += 2) { map.set(parseInt(h[i], 16), utf16(Buffer.from(h[i + 1], 'hex'))); if (!bytes) bytes = h[i].length / 2; }
  }
  for (const block of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    const body = block[1];
    const re = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(<[0-9a-fA-F]*>|\[[^\]]*\])/g;
    let m;
    while ((m = re.exec(body))) {
      const lo = parseInt(m[1], 16);
      const hi = parseInt(m[2], 16);
      if (!bytes) bytes = m[1].length / 2;
      if (hi - lo > 65535) continue;
      if (m[3].startsWith('[')) {
        hexes(m[3]).forEach((h, i) => map.set(lo + i, utf16(Buffer.from(h, 'hex'))));
      } else {
        const dst = Buffer.from(m[3].slice(1, -1), 'hex');
        for (let c = lo; c <= hi; c++) {
          const d = Buffer.from(dst);
          let carry = c - lo;
          for (let k = d.length - 1; k >= 0 && carry; k--) { const v = d[k] + carry; d[k] = v & 0xff; carry = v >> 8; }
          map.set(c, utf16(d));
        }
      }
    }
  }
  return { bytes: bytes || 1, map };
}

// ---- the document -------------------------------------------------------------------------------
export function pdfText(buf) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
  const objs = readObjects(buf);
  const get = (v) => {
    let x = v;
    for (let i = 0; i < 20 && x && typeof x === 'object' && 'ref' in x && Object.keys(x).length === 1; i++) x = objs.get(x.ref)?.value;
    return x ?? null;
  };
  const streamOf = (v) => {
    const o = v && typeof v === 'object' && 'ref' in v ? objs.get(v.ref) : null;
    if (!o?.stream) return null;
    if (o.stream.data === undefined) { try { o.stream.data = decodeStream(o.value, o.stream.raw); } catch { o.stream.data = null; } }
    return o.stream.data;
  };
  const fontCache = new Map();
  const fontFor = (ref) => {
    const key = ref && typeof ref === 'object' && 'ref' in ref ? ref.ref : null;
    if (key != null && fontCache.has(key)) return fontCache.get(key);
    const f = get(ref) || {};
    const sub = f.Subtype?.name || '';
    let cmap = null;
    if (f.ToUnicode) { const s = streamOf(f.ToUnicode); if (s) cmap = parseCMap(s.toString('latin1')); }
    const diffs = new Map();
    const enc = get(f.Encoding);
    if (enc && Array.isArray(enc.Differences)) {
      let code = 0;
      for (const d of enc.Differences) {
        if (typeof d === 'number') code = d;
        else if (d?.name) {
          const g = d.name;
          const u = /^uni([0-9A-F]{4})$/.exec(g);
          diffs.set(code++, GLYPHS[g] ?? (u ? String.fromCharCode(parseInt(u[1], 16)) : g.length === 1 ? g : ''));
        }
      }
    }
    const font = { two: sub === 'Type0', cmap, diffs };
    if (key != null) fontCache.set(key, font);
    return font;
  };
  const decode = (font, bytes) => {
    if (!font) return bytes.toString('latin1');
    const width = font.cmap ? font.cmap.bytes : font.two ? 2 : 1;
    let out = '';
    for (let i = 0; i + width <= bytes.length; i += width) {
      const code = width === 2 ? (bytes[i] << 8) | bytes[i + 1] : width === 1 ? bytes[i] : bytes.readUIntBE(i, width);
      if (font.cmap?.map.has(code)) out += font.cmap.map.get(code);
      else if (font.diffs.has(code)) out += font.diffs.get(code);
      else if (width === 1) out += WIN[code] || (code >= 32 ? String.fromCharCode(code) : '');
    }
    return out;
  };

  // pages in order: the page tree from the catalog (or every Page object)
  const pages = [];
  const seen = new Set();
  const walk = (ref, inherited, depth = 0) => {
    const key = ref?.ref;
    if (depth > 50 || (key != null && seen.has(key))) return;
    if (key != null) seen.add(key);
    const n = get(ref);
    if (!n || typeof n !== 'object') return;
    const res = n.Resources !== undefined ? n.Resources : inherited;
    if (n.Type?.name === 'Pages' || Array.isArray(n.Kids)) for (const k of get(n.Kids) || []) walk(k, res, depth + 1);
    else pages.push({ node: n, resources: res });
  };
  const catalog = [...objs.values()].find((o) => o.value?.Type?.name === 'Catalog')?.value;
  if (catalog?.Pages) walk(catalog.Pages, undefined);
  if (!pages.length) for (const [num, o] of objs) if (o.value?.Type?.name === 'Page') walk({ ref: num }, undefined);

  const texts = [];
  for (const p of pages) {
    const lines = [];
    let line = '';
    const contents = get(p.node.Contents);
    const parts = Array.isArray(contents) ? contents : [p.node.Contents];
    const data = Buffer.concat(parts.map((c) => streamOf(c) || Buffer.alloc(0)).flatMap((b) => [b, Buffer.from('\n')]));
    runContent(data, p.resources, 0);
    if (line.trim()) lines.push(line);
    texts.push(lines.map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n'));

    function runContent(bytes, resources, depth) {
      if (depth > 8) return;
      const res = get(resources) || {};
      const fonts = get(res.Font) || {};
      const xobjs = get(res.XObject) || {};
      const lx = new Lexer(bytes);
      const ops = [];
      let font = null;
      let size = 12;
      let leading = 0;
      let tm = [1, 0, 0, 1, 0, 0];
      let tlm = [1, 0, 0, 1, 0, 0];
      let lastY = null;
      let lastEndX = null;
      const newline = () => { if (line.trim()) lines.push(line); line = ''; lastEndX = null; };
      const moveTo = (m) => {
        const y = m[5];
        const x = m[4];
        if (lastY !== null && Math.abs(y - lastY) > Math.max(1, Math.abs(size * m[3]) * 0.4)) newline();
        else if (lastEndX !== null && x - lastEndX > Math.abs(size * m[0]) * 0.2 && !/\s$/.test(line)) line += ' ';
        lastY = y;
      };
      const show = (str) => {
        const t = decode(font, str);
        line += t;
        // where the text ends, roughly (no glyph widths): half an em per character
        lastEndX = tm[4] + t.length * size * tm[0] * 0.5;
        tm = [...tm.slice(0, 4), lastEndX, tm[5]];
      };
      for (;;) {
        const tok = lx.next();
        if (tok.t === 'eof') break;
        if (tok.t === 'op') {
          const op = tok.v;
          const a = ops;
          if (op === 'BI') { // inline image: skip its data
            const at = bytes.indexOf('ID', lx.p);
            const end = at < 0 ? -1 : bytes.indexOf('EI', at + 2);
            lx.p = end < 0 ? bytes.length : end + 2;
          } else if (op === 'BT') { tm = [1, 0, 0, 1, 0, 0]; tlm = [1, 0, 0, 1, 0, 0]; }
          else if (op === 'Tf') { font = a[0]?.name ? fontFor(fonts[a[0].name]) : font; size = typeof a[1] === 'number' ? a[1] : size; }
          else if (op === 'TL') leading = Number(a[0]) || 0;
          else if (op === 'Tm' && a.length >= 6) { tm = a.slice(0, 6).map(Number); tlm = [...tm]; moveTo(tm); }
          else if (op === 'Td' || op === 'TD') {
            const tx = Number(a[0]) || 0;
            const ty = Number(a[1]) || 0;
            if (op === 'TD') leading = -ty;
            tlm = [tlm[0], tlm[1], tlm[2], tlm[3], tlm[4] + tx * tlm[0] + ty * tlm[2], tlm[5] + tx * tlm[1] + ty * tlm[3]];
            tm = [...tlm];
            moveTo(tm);
          } else if (op === 'T*') { tlm = [tlm[0], tlm[1], tlm[2], tlm[3], tlm[4] - leading * tlm[2], tlm[5] - leading * tlm[3]]; tm = [...tlm]; newline(); lastY = tm[5]; }
          else if (op === 'Tj' && Buffer.isBuffer(a[0])) show(a[0]);
          else if ((op === "'" || op === '"') && Buffer.isBuffer(a[a.length - 1])) { newline(); show(a[a.length - 1]); }
          else if (op === 'TJ' && Array.isArray(a[0])) {
            for (const x of a[0]) {
              if (Buffer.isBuffer(x)) show(x);
              else if (typeof x === 'number' && x < -250 && !/\s$/.test(line)) line += ' ';
            }
          } else if (op === 'Do' && a[0]?.name) {
            const xo = xobjs[a[0].name];
            const xv = get(xo);
            if (xv?.Subtype?.name === 'Form') { const d = streamOf(xo); if (d) runContent(d, xv.Resources || resources, depth + 1); }
          } else if (op === 'ET') { /* text object ends; the line goes on until the position moves */ }
          ops.length = 0;
          continue;
        }
        let v;
        try { v = parseObj(lx, tok); } catch { v = null; }
        ops.push(v);
      }
    }
  }
  return { pages: pages.length, text: texts.join('\n\f\n'), pageTexts: texts };
}
