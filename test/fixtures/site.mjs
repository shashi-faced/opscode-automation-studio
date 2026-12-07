// A tiny multi-page "module" used to test recording and replay end to end:
// login -> dashboard -> new order form (text, select, checkbox) -> orders list.
import http from 'node:http';
import crypto from 'node:crypto';
import net from 'node:net';
import { makePdf, makeXlsx } from './files.mjs';

const page = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head>
<body><header><nav><a href="/dashboard">Dashboard</a> <a href="/orders">Orders</a> <a href="/customers">Customers</a> <a href="/notes">Notes</a></nav></header><main><h1>${title}</h1>${body}</main></body></html>`;

export function startFixtureSite(port = 0) {
  const orders = [];
  const customers = [];
  const bugs = { customerServerError: false, notesApiError: false, acceptsBadPhone: false, unescapedNames: false, adminOpen: false, notesApiShape: false, slowDashboard: 0, imageNoAlt: false, missingPrices: false, lateButtonMs: 0, reportsDown: false, payIgnoresErrors: false, cartNoErrorText: false, cartDelayMs: 0, invoiceWrongTotal: false, bookRace: false };
  // ui.banner: a big banner on the dashboard (screenshot tests); mail.port: SMTP server sign-up mail goes to
  const mail = { port: 0, sent: [] };
  // a product catalogue to scrape: 12 products, 4 per page, each with a detail page
  const products = Array.from({ length: 12 }, (_, i) => ({ id: 201 + i, name: ['Desk Lamp', 'Office Chair', 'Notebook', 'Pen Set', 'Monitor Stand', 'Keyboard', 'Mouse Pad', 'Desk Mat', 'Cable Box', 'Lamp Shade', 'Plant Pot', 'Wall Clock'][i], price: 499 + i * 200, rating: (3.5 + (i % 4) * 0.4).toFixed(1), stock: 5 + i }));
  const signups = new Map();
  // ui.redesign: the customer form gets new ids, labels, layout and button text (self-healing tests)
  const ui = { redesign: false, banner: false, secureHeaders: false };
  // test data resets asked for by hooks (POST /test/reset)
  const resets = [];
  // signed-in sessions (cookie sid): admin@... is an admin, others are staff
  const sessions = new Map();
  const passwords = { 'admin@acme.io': 'secret', 'staff@acme.io': 'staffpw', 'secure@acme.io': 'securepw' };
  const visits = [];
  const userOf = (req) => sessions.get(/(?:^|;\s*)sid=([^;]+)/.exec(req.headers.cookie || '')?.[1]) || null;
  const notes = [];
  const uploads = [];
  // quotes (0.11.0): staff ask for one, an admin approves it, staff download the invoice
  const quotes = [];
  // 0.12.0: two-step sign-in with an authenticator app (these accounts), and the last seat
  const twoFactor = { 'secure@acme.io': 'JBSWY3DPEHPK3PXP' };
  const pendingCodes = new Map();
  const codesSeen = [];
  const seats = { left: 1, bookings: [] };
  const totpAt = (b32, t) => {
    const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let bits = 0; let v = 0; const out = [];
    for (const ch of b32) { v = (v << 5) | A.indexOf(ch); bits += 5; if (bits >= 8) { out.push((v >>> (bits - 8)) & 255); bits -= 8; } }
    const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(Math.floor(t / 30000)));
    const h = crypto.createHmac('sha1', Buffer.from(out)).update(msg).digest(); const o = h[19] & 15;
    return String((((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1e6).padStart(6, '0');
  };
  const readBody = (req) => new Promise((r) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => r(Buffer.concat(c))); });
  const esc = (v) => String(v ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const customerForm = (msg = '', v = {}) => ui.redesign ? page('New customer', `${msg ? `<p role="alert" class="error">${esc(msg)}</p>` : ''}<form action="/customers/create" method="get" class="cf-v2">
        <div class="row"><label for="cf-fullname">Name</label><input id="cf-fullname" name="name" value="${esc(v.name)}"></div>
        <div class="row"><label for="cf-mail">Email address</label><input id="cf-mail" name="email" type="email" value="${esc(v.email)}"></div>
        <div class="row"><label for="cf-mobile">Mobile number</label><input id="cf-mobile" name="phone" type="tel" value="${esc(v.phone)}"></div>
        <div class="row"><label for="cf-org">Company name</label><input id="cf-org" name="company" maxlength="40" value="${esc(v.company)}"></div>
        <div class="actions"><a href="/customers">Cancel</a> <button type="submit" class="primary">Save</button></div></form>`) : page('New customer', `${msg ? `<p role="alert" class="error">${esc(msg)}</p>` : ''}<form action="/customers/create" method="get">
        <label for="name">Full name</label><input id="name" name="name" value="${esc(v.name)}">
        <label for="cemail">Email</label><input id="cemail" name="email" type="email" value="${esc(v.email)}">
        <label for="phone">Mobile</label><input id="phone" name="phone" type="tel" value="${esc(v.phone)}">
        <label for="company">Company</label><input id="company" name="company" maxlength="40" value="${esc(v.company)}">
        <button type="submit">Save customer</button></form>`);
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const SECURE = { 'content-security-policy': "default-src 'self' 'unsafe-inline' data:; frame-ancestors 'none'", 'x-content-type-options': 'nosniff', 'referrer-policy': 'strict-origin-when-cross-origin' };
    const send = (html, code = 200) => { res.writeHead(code, { 'content-type': 'text/html', ...(ui.secureHeaders ? SECURE : { 'x-powered-by': 'Express' }) }); res.end(html); };
    if (url.pathname === '/test/reset' && req.method === 'POST') {
      const body = String(await readBody(req));
      if (req.headers['x-reset-key'] !== 'k123') { res.writeHead(403); return res.end('no'); }
      resets.push(body);
      res.writeHead(204); return res.end();
    }
    if (url.pathname === '/robots.txt') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('User-agent: *\nDisallow: /private\n'); }
    if (url.pathname === '/products' || url.pathname === '/private/products') {
      const q = String(url.searchParams.get('q') || '').toLowerCase();
      const list = products.filter((p) => !q || p.name.toLowerCase().includes(q));
      const n = Math.max(1, Number(url.searchParams.get('page')) || 1);
      const pageItems = list.slice((n - 1) * 4, n * 4);
      const more = n * 4 < list.length;
      const money = (v) => '₹' + v.toLocaleString('en-IN') + '.00';
      return send(page('Products', `<form action="/products" method="get"><label for="q">Search</label><input id="q" name="q" value="${esc(q)}"><button type="submit">Search</button></form>
        <div class="grid">${pageItems.map((p) => `<div class="card"><h3 class="name"><a href="/products/${p.id}">${esc(p.name)}</a></h3>${bugs.missingPrices && p.id % 2 ? '' : `<span class="price">${money(p.price)}</span>`} <span class="rating">${p.rating}</span></div>`).join('')}</div>
        <nav class="pages">${n > 1 ? `<a href="/products?page=${n - 1}${q ? `&q=${q}` : ''}">Previous</a>` : ''} ${more ? `<a rel="next" href="${url.pathname}?page=${n + 1}${q ? `&q=${q}` : ''}">Next</a>` : ''}</nav>`));
    }
    if (/^\/products\/\d+$/.test(url.pathname)) {
      const p = products.find((x) => x.id === Number(url.pathname.split('/').pop()));
      if (!p) return send(page('Not found', ''), 404);
      return send(page(p.name, `<p class="stock">In stock: ${p.stock}</p><p class="sku">SKU-${p.id}</p>`));
    }
    if (url.pathname === '/prices') {
      return send(page('Price list', `<table id="prices"><thead><tr><th>Item</th><th>Price</th><th>Updated</th></tr></thead><tbody>${products.slice(0, 5).map((p) => `<tr><td><a href="/products/${p.id}">${esc(p.name)}</a></td><td>₹${p.price}</td><td>2026-11-0${(p.id % 9) + 1}</td></tr>`).join('')}</tbody></table>`));
    }
    if (url.pathname === '/' || url.pathname === '/login') {
      return send(page('Sign in', `<form action="/session" method="get">
        <label for="email">Email</label><input id="email" name="email" type="email">
        <label for="password">Password</label><input id="password" name="password" type="password">
        <button type="submit" data-testid="login-submit">Sign in</button></form>`));
    }
    if (url.pathname === '/session') {
      const email = String(url.searchParams.get('email') || '').toLowerCase();
      if (url.searchParams.get('password') !== (passwords[email] || 'secret')) return send(page('Sign in failed', '<p id="error">Wrong password</p><a href="/login">Try again</a>'));
      if (twoFactor[email]) {
        const pid = Math.random().toString(36).slice(2);
        pendingCodes.set(pid, email);
        res.writeHead(302, { location: '/login/code', 'set-cookie': `pending=${pid}; Path=/; HttpOnly` }); return res.end();
      }
      const sid = Math.random().toString(36).slice(2);
      sessions.set(sid, { email, role: email.startsWith('admin') ? 'admin' : 'staff' });
      res.writeHead(302, { location: '/dashboard', 'set-cookie': `sid=${sid}; Path=/; HttpOnly` }); return res.end();
    }
    if (url.pathname === '/login/code') {
      return send(page('Two-step sign-in', `<form action="/session/code" method="get"><label for="otp">Authentication code</label><input id="otp" name="otp" inputmode="numeric" autocomplete="one-time-code"><button type="submit">Verify</button></form>`));
    }
    if (url.pathname === '/session/code') {
      const email = pendingCodes.get(/(?:^|;\s*)pending=([^;]+)/.exec(req.headers.cookie || '')?.[1]);
      const code = String(url.searchParams.get('otp') || '').trim();
      codesSeen.push(code);
      const now = Date.now();
      if (!email || ![now - 30000, now, now + 30000].some((t) => totpAt(twoFactor[email], t) === code)) return send(page('Sign in failed', '<p id="error">Wrong code</p><a href="/login">Try again</a>'));
      const sid = Math.random().toString(36).slice(2);
      sessions.set(sid, { email, role: 'staff' });
      res.writeHead(302, { location: '/dashboard', 'set-cookie': `sid=${sid}; Path=/; HttpOnly` }); return res.end();
    }
    // --- the last seat: two users book it at the same moment (bugs.bookRace: both get it)
    if (url.pathname === '/seats') {
      if (!userOf(req)) { res.writeHead(302, { location: '/login' }); return res.end(); }
      return send(page('Workshop seats', `<p id="left">Seats left: ${seats.left}</p><button id="book" type="button">Book a seat</button><p id="msg" role="status"></p>
        <script>document.getElementById('book').onclick = async () => { const r = await fetch('/api/book', { method: 'POST' }); const j = await r.json(); document.getElementById('msg').textContent = j.message; };</script>`));
    }
    if (url.pathname === '/api/book' && req.method === 'POST') {
      const u = userOf(req);
      if (!u) { res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{"message":"Sign in first"}'); }
      const answer = (code, message) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify({ message })); };
      if (bugs.bookRace) {
        // read, think, write: two at once both see a free seat
        const left = seats.left;
        await new Promise((r) => setTimeout(r, 250));
        if (left <= 0) return answer(409, 'Sold out');
        seats.left = left - 1;
        seats.bookings.push(u.email);
        return answer(200, `Booked: seat for ${u.email}`);
      }
      if (seats.left <= 0) return answer(409, 'Sold out');
      seats.left -= 1;
      seats.bookings.push(u.email);
      await new Promise((r) => setTimeout(r, 250));
      return answer(200, `Booked: seat for ${u.email}`);
    }
    if (url.pathname === '/account') {
      const u = userOf(req);
      if (!u) { res.writeHead(302, { location: '/login' }); return res.end(); }
      visits.push({ path: '/account', email: u.email });
      return send(page('Account', `<p id="who">Signed in as ${esc(u.email)} (${u.role})</p>`));
    }
    if (url.pathname === '/admin') {
      const u = userOf(req);
      if (!u) { res.writeHead(302, { location: '/login' }); return res.end(); }
      if (u.role !== 'admin' && !bugs.adminOpen) return send(page('Forbidden', '<p>Access denied: admins only.</p>'), 403);
      return send(page('Admin', '<p>Admin settings</p>'));
    }
    if (url.pathname === '/dashboard') {
      visits.push({ path: '/dashboard', ua: req.headers['user-agent'] || '' });
      if (bugs.slowDashboard) await new Promise((r) => setTimeout(r, bugs.slowDashboard));
      const now = new Date().toTimeString().slice(0, 8);
      return send(page('Dashboard', `${ui.banner ? '<div style="background:#b91c1c;color:#fff;padding:60px 20px;font-size:28px">Big sale this week</div>' : ''}<p>Welcome back. Last update ${now}</p>${bugs.imageNoAlt ? '<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" width="40" height="40">' : ''}<a href="/orders/new" role="button" aria-label="New order">+ New order</a>`));
    }
    // --- sign-up with an email code and a confirm link (the email goes to mail.port over SMTP)
    if (url.pathname === '/signup') {
      return send(page('Sign up', `<form action="/signup/send" method="get"><label for="semail">Email</label><input id="semail" name="email" type="email"><button type="submit">Create account</button></form>`));
    }
    if (url.pathname === '/signup/send') {
      const email = String(url.searchParams.get('email') || '').toLowerCase();
      const code = String(100000 + Math.floor(Math.random() * 900000));
      const token = Math.random().toString(36).slice(2, 12);
      signups.set(email, { code, token, verified: false });
      const host = req.headers.host;
      await sendMail(mail.port, email, 'Your sign-up code', `Hello,\r\n\r\nYour verification code is ${code}.\r\nOr confirm your email: http://${host}/verify?token=${token}\r\n`, `<p>Your verification code is <b>${code}</b>.</p><p><a href="http://${host}/verify?token=${token}">Confirm my email</a></p>`).catch((e) => mail.sent.push({ error: e.message }));
      mail.sent.push({ to: email, code, token });
      return send(page('Check your email', `<p>We sent a code to ${esc(email)}.</p><form action="/signup/code" method="get"><input type="hidden" name="email" value="${esc(email)}"><label for="code">Code</label><input id="code" name="code"><button type="submit">Verify</button></form>`));
    }
    if (url.pathname === '/signup/code') {
      const sgn = signups.get(String(url.searchParams.get('email') || '').toLowerCase());
      if (!sgn || sgn.code !== url.searchParams.get('code')) return send(page('Wrong code', '<p role="alert">That code is not right.</p>'));
      return send(page('Welcome', `<p>Code accepted for ${esc(url.searchParams.get('email'))}.</p>`));
    }
    if (url.pathname === '/verify') {
      const hit = [...signups.entries()].find(([, v]) => v.token === url.searchParams.get('token'));
      if (!hit) return send(page('Link expired', '<p>This link is not valid.</p>'), 400);
      hit[1].verified = true;
      return send(page('Email verified', `<p>Email verified for ${esc(hit[0])}.</p>`));
    }
    if (url.pathname === '/orders/new') {
      return send(page('New order', `<form action="/orders/create" method="get">
        <label for="customer">Customer</label><input id="customer" name="customer">
        <label for="plan">Plan</label><select id="plan" name="plan"><option value="basic">Basic</option><option value="pro">Pro</option></select>
        <label><input type="checkbox" id="rush" name="rush"> Rush delivery</label>
        <button type="submit">Create order</button></form>`));
    }
    if (url.pathname === '/orders/create') {
      orders.push({ customer: url.searchParams.get('customer'), plan: url.searchParams.get('plan'), rush: !!url.searchParams.get('rush') });
      res.writeHead(302, { location: '/orders' }); return res.end();
    }
    // --- SPA notes: fetch POST / DELETE (server checks, extract, confirm dialog)
    if (url.pathname === '/notes') {
      return send(page('Notes', `<form id="nf"><label for="title">Title</label><input id="title" name="title" required>
        <label for="body">Text</label><textarea id="body" name="body"></textarea><button type="submit">Save note</button></form>
        <p id="status" role="status"></p><ul id="notes"></ul>
        <script>
          const list = document.getElementById('notes');
          const render = (n) => { const li = document.createElement('li'); li.id = 'note-' + n.id; li.textContent = n.title + ' '; const b = document.createElement('button'); b.textContent = 'Delete ' + n.title; b.onclick = async () => { if (!confirm('Delete note ' + n.title + '?')) return; const r = await fetch('/api/notes/' + n.id, { method: 'DELETE' }); if (r.ok) { li.remove(); document.getElementById('status').textContent = 'Deleted note #' + n.id; } }; li.appendChild(b); list.appendChild(li); };
          document.getElementById('nf').onsubmit = async (e) => { e.preventDefault(); const r = await fetch('/api/notes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: title.value, body: body.value }) });
            if (!r.ok) { document.getElementById('status').textContent = 'Could not save (' + r.status + ')'; return; } const n = await r.json(); render(n); const d = await (await fetch('/api/notes/' + n.id)).json(); document.getElementById('status').textContent = 'Saved note #' + n.id + ': ' + (d.title || n.title); };
        </script>`));
    }
    if (url.pathname === '/api/notes' && req.method === 'POST') {
      const body = JSON.parse(String(await readBody(req)) || '{}');
      if (bugs.notesApiError) { res.writeHead(500, { 'content-type': 'application/json' }); return res.end('{"error":"db down"}'); }
      const n = { id: 100 + notes.length + 1, title: body.title || '', body: body.body || '' };
      notes.push(n);
      res.writeHead(201, { 'content-type': 'application/json' }); return res.end(JSON.stringify(bugs.notesApiShape ? { id: n.id, name: n.title, body: n.body } : n));
    }
    if (/^\/api\/notes\/\d+$/.test(url.pathname) && req.method === 'DELETE') {
      const id = Number(url.pathname.split('/').pop());
      const i = notes.findIndex((n) => n.id === id);
      if (i >= 0) notes.splice(i, 1);
      res.writeHead(i >= 0 ? 204 : 404); return res.end();
    }
    if (/^\/api\/notes\/\d+$/.test(url.pathname)) {
      const n = notes.find((x) => x.id === Number(url.pathname.split('/').pop()));
      // the page's fetch gets JSON; opening the URL in the browser gets a page
      if (!/text\/html/.test(req.headers.accept || '')) { res.writeHead(n ? 200 : 404, { 'content-type': 'application/json' }); return res.end(JSON.stringify(n || { error: 'not found' })); }
      return send(page(n ? 'Note' : 'No note', n ? `<h2 id="note-title">${esc(n.title)}</h2>` : '<p>Not found</p>'), n ? 200 : 404);
    }
    // --- upload, drag and drop, hover menu, iframe
    if (url.pathname === '/upload') {
      return send(page('Upload', `<label for="file">Attachment</label><input id="file" type="file" name="file"><button id="up">Upload</button><p id="result"></p>
        <script>document.getElementById('up').onclick = async () => { const f = document.getElementById('file').files[0]; if (!f) return; const r = await fetch('/api/upload?name=' + encodeURIComponent(f.name), { method: 'POST', body: f }); const j = await r.json(); document.getElementById('result').textContent = 'Uploaded ' + j.name + ' (' + j.size + ' bytes)'; };</script>`));
    }
    if (url.pathname === '/api/upload' && req.method === 'POST') {
      const buf = await readBody(req);
      uploads.push({ name: url.searchParams.get('name'), size: buf.length });
      res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(uploads[uploads.length - 1]));
    }
    if (url.pathname === '/board') {
      return send(page('Board', `<style>.col{display:inline-block;width:200px;min-height:120px;border:1px solid #999;margin:8px;vertical-align:top}.card{padding:6px;margin:6px;background:#eef}</style>
        <div class="col" id="todo"><h3>Todo</h3><div class="card" draggable="true" id="task-a">Task A</div></div>
        <div class="col" id="done"><h3>Done</h3></div><p id="moved"></p>
        <script>
          document.querySelectorAll('.card').forEach((c) => c.addEventListener('dragstart', (e) => e.dataTransfer.setData('text/plain', c.id)));
          const done = document.getElementById('done');
          done.addEventListener('dragover', (e) => e.preventDefault());
          done.addEventListener('drop', (e) => { e.preventDefault(); const c = document.getElementById(e.dataTransfer.getData('text/plain')); if (c) { done.appendChild(c); document.getElementById('moved').textContent = 'Done: ' + c.textContent; } });
        </script>`));
    }
    if (url.pathname === '/menu') {
      return send(page('Menu', `<style>.sub{display:none}.menu:hover .sub{display:block}</style><div class="menu"><span id="more">More ▾</span><div class="sub"><a href="/reports">Reports</a></div></div>`));
    }
    if (url.pathname === '/reports') return send(page('Reports', bugs.reportsDown ? '<p>Not available right now</p>' : '<p>Monthly report</p>'));
    // a cart that loads from an API and a Pay button that posts (broken-server tests):
    // bugs.payIgnoresErrors = goes to "paid" even when the payment call fails;
    // bugs.cartNoErrorText = a failed cart load shows nothing
    if (url.pathname === '/api/cart') { if (bugs.cartDelayMs) await new Promise((r) => setTimeout(r, bugs.cartDelayMs)); res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(products.slice(0, 2).map((p) => ({ id: p.id, name: p.name, price: p.price })))); }
    if (url.pathname === '/api/pay' && req.method === 'POST') { await readBody(req); res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"paid":true}'); }
    if (url.pathname === '/checkout') {
      return send(page('Checkout', `<ul id="items"></ul><p id="msg" role="status"></p><button id="pay">Pay now</button><script>
        const msg = document.getElementById('msg'), pay = document.getElementById('pay');
        fetch('/api/cart').then((r) => r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status))).then((items) => {
          const ul = document.getElementById('items');
          if (!items.length) { ul.innerHTML = '<li>Your cart is empty</li>'; return; }
          for (const it of items) { const li = document.createElement('li'); li.textContent = it.name + ' ₹' + it.price; ul.appendChild(li); }
        }).catch(() => { if (!${bugs.cartNoErrorText}) msg.textContent = 'Could not load your cart. Try again.'; });
        pay.onclick = async () => {
          msg.textContent = 'Paying…'; pay.disabled = true;
          const r = await fetch('/api/pay', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
          if (r.ok || ${bugs.payIgnoresErrors}) { location.href = '/paid'; return; }
          msg.textContent = 'Payment failed, please try again'; pay.disabled = false;
        };
      </script>`));
    }
    if (url.pathname === '/paid') return send(page('Paid', '<p>Thank you for your order</p>'));
    // a button that appears when a slow API answers (bugs.lateButtonMs): a flaky step
    if (url.pathname === '/api/ready') { await new Promise((r) => setTimeout(r, bugs.lateButtonMs)); res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"ready":true}'); }
    if (url.pathname === '/late') {
      return send(page('Checkout', `<p id="state">Loading…</p><div id="slot"></div><script>
        fetch('/api/ready').then(() => { document.getElementById('state').textContent = 'Ready'; const b = document.createElement('button'); b.textContent = 'Continue'; b.onclick = () => { document.getElementById('state').textContent = 'Order placed'; }; document.getElementById('slot').appendChild(b); });
        </script>`));
    }
    if (url.pathname === '/widget') {
      return send(page('Checkout', `<iframe id="pay" name="pay" src="/frame-form" style="width:420px;height:160px"></iframe>`));
    }
    if (url.pathname === '/frame-form') {
      return send(`<!doctype html><html><body><label for="card">Name on card</label><input id="card"><button id="paybtn">Pay</button><p id="paid"></p>
        <script>document.getElementById('paybtn').onclick = () => { document.getElementById('paid').textContent = 'Paid by ' + document.getElementById('card').value; };</script></body></html>`);
    }
    if (url.pathname === '/customers/new') return send(customerForm());
    if (url.pathname === '/customers/create') {
      const c = Object.fromEntries(['name', 'email', 'phone', 'company'].map((k) => [k, url.searchParams.get(k) || '']));
      if (bugs.customerServerError) return send(page('Server error', '<p>Something went wrong</p>'), 500);
      if (customers.some((x) => x.email.toLowerCase() === c.email.toLowerCase())) return send(customerForm('Email already registered', c));
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(c.email)) return send(customerForm('Enter a valid email', c));
      if (!c.name.trim()) return send(customerForm('Name is required', c));
      if (!bugs.acceptsBadPhone && !/^\d{10}$/.test(c.phone.replace(/\D/g, ''))) return send(customerForm('Enter a valid mobile number', c));
      customers.push(c);
      res.writeHead(302, { location: '/customers' }); return res.end();
    }
    if (url.pathname === '/customers') {
      const show = (v) => (bugs.unescapedNames ? v : esc(v));
      return send(page('Customers', `<a href="/customers/new">New customer</a> <a href="/customers/remove">Remove a customer</a><ul id="customers">${customers.map((c, i) => `<li><a href="/customers/${i}">${show(c.name)}</a> · ${esc(c.email)} · ${esc(c.company)}</li>`).join('')}</ul>`));
    }
    if (url.pathname === '/customers/remove') {
      return send(page('Remove customer', `<form action="/customers/remove/do" method="get"><label for="remail">Email</label><input id="remail" name="email"><button type="submit">Remove</button></form>`));
    }
    if (url.pathname === '/customers/remove/do') {
      const i = customers.findIndex((c) => c.email === url.searchParams.get('email'));
      if (i >= 0) customers.splice(i, 1);
      res.writeHead(302, { location: '/customers' }); return res.end();
    }
    if (url.pathname === '/api/customers' && req.method === 'DELETE') {
      const i = customers.findIndex((c) => c.email === url.searchParams.get('email'));
      if (i >= 0) customers.splice(i, 1);
      res.writeHead(i >= 0 ? 204 : 404); return res.end();
    }
    if (url.pathname === '/orders') {
      return send(page('Orders', `<ul id="orders">${orders.map(o => `<li class="order">${o.customer} - ${o.plan}${o.rush ? ' - rush' : ''}</li>`).join('')}</ul>
        <p><a href="/orders/export.csv">Export CSV</a> <a href="/orders/export.xlsx">Export Excel</a> <button id="json">Export JSON</button></p>
        <script>document.getElementById('json').onclick = async () => { const r = await fetch('/api/orders'); const b = new Blob([await r.text()], { type: 'application/json' }); const a = document.createElement('a'); a.href = URL.createObjectURL(b); a.download = 'orders.json'; document.body.appendChild(a); a.click(); a.remove(); };</script>`));
    }
    if (url.pathname === '/api/orders') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(orders)); }
    if (url.pathname === '/orders/export.csv') {
      res.writeHead(200, { 'content-type': 'text/csv', 'content-disposition': 'attachment; filename="orders.csv"' });
      return res.end(['Customer,Plan,Rush', ...orders.map((o) => `"${o.customer}",${o.plan},${o.rush ? 'yes' : 'no'}`)].join('\r\n'));
    }
    if (url.pathname === '/orders/export.xlsx') {
      res.writeHead(200, { 'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'content-disposition': 'attachment; filename="orders.xlsx"' });
      return res.end(makeXlsx([['Customer', 'Plan', 'Rush'], ...orders.map((o) => [o.customer, o.plan, o.rush ? 'yes' : 'no'])]));
    }
    // --- quotes: two users (staff ask, admin approves), a live status and an invoice PDF
    const quoteRow = (q) => `<li id="quote-${q.id}">${q.id} ${esc(q.item)} x ${q.qty}: <span class="status">${q.status}</span>${q.status === 'Approved' ? ` <a href="/quotes/${q.id}/invoice.pdf">Download invoice ${q.id}</a>` : ''}</li>`;
    if (url.pathname === '/quotes/new') {
      if (!userOf(req)) { res.writeHead(302, { location: '/login' }); return res.end(); }
      return send(page('New quote', `<form id="qf"><label for="item">Item</label><input id="item"><label for="qty">Quantity</label><input id="qty" type="number"><button type="submit">Request quote</button></form><p id="qstatus" role="status"></p><a href="/quotes">My quotes</a>
        <script>document.getElementById('qf').onsubmit = async (e) => { e.preventDefault(); const r = await fetch('/api/quotes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ item: item.value, qty: Number(qty.value) }) }); const q = await r.json(); document.getElementById('qstatus').textContent = 'Quote ' + q.id + ' requested'; };</script>`));
    }
    if (url.pathname === '/quotes') {
      const u = userOf(req);
      if (!u) { res.writeHead(302, { location: '/login' }); return res.end(); }
      return send(page('My quotes', `<ul id="quotes">${quotes.filter((q) => q.by === u.email).map(quoteRow).join('')}</ul>
        <script>setInterval(async () => { const r = await fetch('/api/quotes'); if (!r.ok) return; const list = await r.json(); const html = list.map((q) => '<li id="quote-' + q.id + '">' + q.id + ' ' + q.item + ' x ' + q.qty + ': <span class="status">' + q.status + '</span>' + (q.status === 'Approved' ? ' <a href="/quotes/' + q.id + '/invoice.pdf">Download invoice ' + q.id + '</a>' : '') + '</li>').join(''); const ul = document.getElementById('quotes'); if (ul.dataset.html !== html) { ul.dataset.html = html; if (ul.innerHTML.replace(/&amp;/g, '&') !== html) ul.innerHTML = html; } }, 400);</script>`));
    }
    if (url.pathname === '/api/quotes' && req.method === 'POST') {
      const u = userOf(req);
      if (!u) { res.writeHead(401); return res.end(); }
      const b = JSON.parse(String(await readBody(req)) || '{}');
      const q = { id: `Q-${quotes.length + 1}`, item: String(b.item || ''), qty: Number(b.qty) || 1, by: u.email, status: 'Pending' };
      quotes.push(q);
      res.writeHead(201, { 'content-type': 'application/json' }); return res.end(JSON.stringify(q));
    }
    if (url.pathname === '/api/quotes') {
      const u = userOf(req);
      if (!u) { res.writeHead(401); return res.end(); }
      res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(quotes.filter((q) => q.by === u.email)));
    }
    if (url.pathname === '/admin/quotes') {
      const u = userOf(req);
      if (!u) { res.writeHead(302, { location: '/login' }); return res.end(); }
      if (u.role !== 'admin') return send(page('Forbidden', '<p>Access denied: admins only.</p>'), 403);
      return send(page('Quotes to approve', `<ul>${quotes.filter((q) => q.status === 'Pending').map((q) => `<li>${q.id} ${esc(q.item)} x ${q.qty} from ${esc(q.by)} <button data-id="${q.id}">Approve ${q.id}</button></li>`).join('') || '<li>Nothing to approve</li>'}</ul><p id="astatus" role="status"></p>
        <script>document.querySelectorAll('button[data-id]').forEach((b) => b.onclick = async () => { const r = await fetch('/api/quotes/' + b.dataset.id + '/approve', { method: 'POST' }); if (r.ok) { document.getElementById('astatus').textContent = 'Approved ' + b.dataset.id; b.closest('li').remove(); } });</script>`));
    }
    const ap = /^\/api\/quotes\/(Q-\d+)\/approve$/.exec(url.pathname);
    if (ap && req.method === 'POST') {
      const u = userOf(req);
      const q = quotes.find((x) => x.id === ap[1]);
      if (!u || u.role !== 'admin' || !q) { res.writeHead(403); return res.end(); }
      q.status = 'Approved';
      res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(q));
    }
    const inv = /^\/quotes\/(Q-\d+)\/invoice\.pdf$/.exec(url.pathname);
    if (inv) {
      const u = userOf(req);
      const q = quotes.find((x) => x.id === inv[1]);
      if (!u || !q || q.by !== u.email || q.status !== 'Approved') { res.writeHead(404); return res.end(); }
      const total = (q.qty * 499 + (bugs.invoiceWrongTotal ? 1 : 0)).toFixed(2);
      res.writeHead(200, { 'content-type': 'application/pdf', 'content-disposition': `attachment; filename="invoice-${q.id}.pdf"` });
      return res.end(makePdf([`Invoice for quote ${q.id}`, `Item: ${q.item} x ${q.qty}`, `Total: Rs ${total}`, 'Thank you for your business']));
    }
    send(page('Not found', ''), 404);
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => {
    resolve({ server, quotes, seats, twoFactor, codesSeen, totpAt, resets, orders, customers, notes, uploads, bugs, ui, sessions, visits, mail, signups, products, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(r => server.close(r)) });
  }));
}

if (process.argv[1] && process.argv[1].endsWith('site.mjs')) {
  startFixtureSite(Number(process.argv[2] || 0)).then(s => console.log(s.url));
}

/** Send a message over SMTP (what an app does to send its sign-up mail). */
export function sendMail(port, to, subject, text, html) {
  if (!port) return Promise.reject(new Error('no mail server'));
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1');
    const boundary = 'b' + Date.now();
    const msg = [`From: Shop <noreply@shop.test>`, `To: ${to}`, `Subject: ${subject}`, 'MIME-Version: 1.0', `Content-Type: multipart/alternative; boundary="${boundary}"`, '', `--${boundary}`, 'Content-Type: text/plain; charset=utf-8', '', text, `--${boundary}`, 'Content-Type: text/html; charset=utf-8', 'Content-Transfer-Encoding: quoted-printable', '', html.replace(/=/g, '=3D'), `--${boundary}--`, ''].join('\r\n');
    const cmds = ['EHLO shop.test', 'MAIL FROM:<noreply@shop.test>', `RCPT TO:<${to}>`, 'DATA', `${msg}\r\n.`, 'QUIT'];
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', (d) => {
      buf += d;
      // one reply line (or the last line of a multi-line reply) per command
      while (/^\d{3} .*\r\n/m.test(buf)) {
        const m = /^(\d{3}) .*\r\n/m.exec(buf);
        buf = buf.slice(m.index + m[0].length);
        if (m[1][0] === '4' || m[1][0] === '5') { sock.destroy(); return reject(new Error(`SMTP ${m[0].trim()}`)); }
        const next = cmds.shift();
        if (next === undefined) { sock.end(); return resolve(); }
        sock.write(`${next}\r\n`);
      }
    });
    sock.on('error', reject);
    sock.on('close', () => resolve());
  });
}

