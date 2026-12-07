// 0.11.0 without a browser: reading downloaded files (PDF, CSV, Excel, Word, JSON), the checks of a
// download step, the test strength findings and score, suggested checks from a probe run, joining
// flows into a multi-user flow, and which user a step runs as.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pdfText, parseCMap } from '../src/files/pdf.mjs';
import { readFileContent, checkFile, csvRows, namePattern, notableLines, contentPreview, fileHas } from '../src/files/read.mjs';
import { staticFindings, scoreOf, deepFindings, newTexts, stableText, probeCalls, isSave } from '../src/quality/strength.mjs';
import { actorOf, flowActors } from '../src/runner/actors.mjs';
import { downloadSpec } from '../src/recorder/stepTool.mjs';
import { editFlow } from '../src/flow/edit.mjs';
import { runTool } from '../src/tools.mjs';
import { makePdf, makeXlsx, makeZip } from './fixtures/files.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'oas-p11-'));

test('PDF text: Helvetica in a compressed stream, lines, escapes; a ToUnicode map', () => {
  const pdf = makePdf(['Invoice for quote Q-7', 'Item: Desk Lamp (blue) x 2', 'Total: Rs 998.00']);
  const r = pdfText(pdf);
  assert.equal(r.pages, 1);
  assert.deepEqual(r.text.split('\n'), ['Invoice for quote Q-7', 'Item: Desk Lamp (blue) x 2', 'Total: Rs 998.00']);
  const cm = parseCMap('1 begincodespacerange <0000> <FFFF> endcodespacerange 2 beginbfchar <0003> <0020> <0011> <20B9> endbfchar 1 beginbfrange <0024> <0026> <0041> endbfrange');
  assert.equal(cm.bytes, 2);
  assert.deepEqual([cm.map.get(3), cm.map.get(0x11), cm.map.get(0x24), cm.map.get(0x26)], [' ', '₹', 'A', 'C']);
});

test('reading files: CSV, Excel, Word, JSON, HTML, text; preview and notable lines', () => {
  const dir = tmp();
  assert.deepEqual(csvRows('Name;City\n"Rao; K";Pune\n'), [['Name', 'City'], ['Rao; K', 'Pune']]);
  fs.writeFileSync(path.join(dir, 'o.csv'), 'Customer,Plan\n"Acme, Ltd",pro\nBeta,basic\n');
  const csv = readFileContent(path.join(dir, 'o.csv'));
  assert.equal(csv.type, 'csv');
  assert.equal(csv.rows.length, 3);
  fs.writeFileSync(path.join(dir, 'o.xlsx'), makeXlsx([['Customer', 'Plan', 'Total'], ['Acme & Co', 'pro', 1200], ['Beta', 'basic', 300]]));
  const x = readFileContent(path.join(dir, 'o.xlsx'));
  assert.equal(x.type, 'xlsx');
  assert.deepEqual(x.rows, [['Customer', 'Plan', 'Total'], ['Acme & Co', 'pro', '1200'], ['Beta', 'basic', '300']]);
  assert.equal(x.sheets[0].name, 'Orders');
  fs.writeFileSync(path.join(dir, 'a.docx'), makeZip({ 'word/document.xml': '<w:document><w:body><w:p><w:r><w:t>Offer letter</w:t></w:r></w:p><w:p><w:r><w:t xml:space="preserve">Salary: </w:t></w:r><w:r><w:t>12 LPA</w:t></w:r></w:p></w:body></w:document>' }));
  assert.equal(readFileContent(path.join(dir, 'a.docx')).text, 'Offer letter\nSalary: 12 LPA');
  fs.writeFileSync(path.join(dir, 'o.json'), JSON.stringify([{ id: 1, name: 'A' }, { id: 2, name: 'B', tag: 'x' }]));
  const j = readFileContent(path.join(dir, 'o.json'));
  assert.deepEqual(j.rows, [['id', 'name', 'tag'], ['1', 'A', ''], ['2', 'B', 'x']]);
  fs.writeFileSync(path.join(dir, 'r.html'), '<html><body><h1>Report</h1><script>x()</script><p>Total &amp; tax</p></body></html>');
  assert.equal(readFileContent(path.join(dir, 'r.html')).text, 'Report\nTotal & tax');
  fs.writeFileSync(path.join(dir, 'b.bin'), Buffer.from([0, 1, 2, 3, 255, 254, 0, 0, 9]));
  assert.equal(readFileContent(path.join(dir, 'b.bin')).type, 'binary');
  const inv = readFileContent(makePdf(['Invoice INV-9', 'Customer: Acme', 'Grand total: Rs 1,177.64']), { name: 'invoice-9.pdf' });
  assert.match(contentPreview(inv), /^invoice-9\.pdf: PDF, \d+ bytes, 1 page\n {2}Invoice INV-9/);
  assert.equal(notableLines(inv)[0], 'Grand total: Rs 1,177.64');
  assert.ok(fileHas(inv, 'grandtotal: rs 1,177.64'), 'spaces and case do not matter');
});

test('download checks: name, type, texts, rows, columns, sheet; name patterns; the step spec', () => {
  const x = readFileContent(makeXlsx([['Customer', 'Plan'], ['Acme', 'pro']]), { name: 'orders-2026-12-07.xlsx' });
  const ok = checkFile(x, { name: 'orders-*.xlsx', type: 'xlsx', contains: ['Acme'], rows: { min: 1, max: 5 }, columns: ['customer', 'Plan'] });
  assert.ok(ok.every((c) => c.ok), JSON.stringify(ok));
  const bad = checkFile(x, { name: 'invoice-*.pdf', type: 'pdf', contains: ['Beta'], notContains: ['Acme'], rows: 3, columns: ['Total'], sheet: 'Data' });
  assert.deepEqual(bad.filter((c) => !c.ok).map((c) => c.what), ['name', 'type', 'sheet', 'contains', 'notContains', 'rows', 'columns']);
  assert.match(bad.find((c) => c.what === 'columns').detail, /No column "Total" \(columns: Customer, Plan\)/);
  assert.deepEqual(checkFile({ name: 'e.csv', size: 0, type: 'csv', text: '' }, {}).map((c) => c.detail), ['The file is empty']);
  assert.equal(namePattern('invoice-1042.pdf'), 'invoice-*.pdf');
  assert.equal(namePattern('orders-2026-12-07T10:20.xlsx'), 'orders-*.xlsx');
  assert.ok(checkFile({ name: 'Report Q4.pdf', size: 9, type: 'pdf', text: 'x' }, { name: '/report q\\d/i' })[0].ok, 'a /regex/ name');
  assert.deepEqual(downloadSpec({ contains: 'Total', rows: { min: 1 }, junk: 1, name: '' }), { contains: ['Total'], rows: { min: 1 } });
  assert.deepEqual(downloadSpec(true), {});
});

const node = (id, action, extra = {}) => ({ id, action, label: extra.label || `${action} ${id}`, ...extra });

test('test strength from the flow: no checks, unchecked saves, ends, URL-only, generic checks, downloads', () => {
  const weak = { name: 'Add customer', steps: [node('n1', 'goto', { url: 'http://x/customers/new' }), node('n2', 'fill', { value: 'Ravi' }), node('n3', 'click', { label: 'Save customer' })] };
  const a = staticFindings(weak);
  assert.deepEqual(a.findings.map((f) => f.kind), ['no-checks', 'unchecked-action']);
  assert.deepEqual(scoreOf(a.findings), { score: 50, grade: 'fair' });
  const good = { name: 'Add customer', steps: [...weak.steps, node('n4', 'assert_text', { value: 'Customer Ravi saved' })] };
  assert.deepEqual(staticFindings(good).findings, []);
  assert.deepEqual(scoreOf([]), { score: 100, grade: 'strong' });
  const serverOnly = { name: 'Pay', steps: [node('n1', 'goto'), node('n2', 'click', { label: 'Pay now', requests: [{ method: 'POST', pattern: 'x/api/pay' }] }), node('n3', 'assert_url', { value: '/paid' })] };
  assert.deepEqual(staticFindings(serverOnly).findings.map((f) => f.kind), ['url-only'], 'an assert after the save counts');
  const generic = { name: 'G', steps: [node('n1', 'goto'), node('n2', 'click', { label: 'Open' }), node('n3', 'assert_text', { value: 'Dashboard' }), node('n4', 'assert_visible', { selectorSet: { cssSelector: 'body' } })] };
  assert.deepEqual(staticFindings(generic).findings.map((f) => f.kind), ['generic-check', 'generic-check']);
  const end = { name: 'E', steps: [node('n1', 'goto'), node('n2', 'assert_text', { value: 'Orders list' }), node('n3', 'click', { label: 'Next page' })] };
  assert.deepEqual(staticFindings(end).findings.map((f) => f.kind), ['unchecked-end']);
  const dl = { name: 'D', steps: [node('n1', 'goto'), node('n2', 'assert_text', { value: 'Invoices' }), node('n3', 'click', { label: 'Download invoice', download: { name: 'invoice-*.pdf' } })] };
  assert.deepEqual(staticFindings(dl).findings.map((f) => f.kind), ['download-unchecked']);
  dl.steps[2].download.contains = ['Total'];
  assert.deepEqual(staticFindings(dl).findings, []);
  // a save checked only by its server answer
  const so = { name: 'S', steps: [node('n1', 'goto'), node('n2', 'assert_text', { value: 'Notes list' }), node('n3', 'click', { label: 'Save', requests: [{ method: 'POST', pattern: 'x/api/notes' }] })] };
  assert.deepEqual(staticFindings(so).findings.map((f) => f.kind), ['server-only']);
  assert.ok(isSave(node('x', 'click', { label: 'Approve Q-1' })) && !isSave(node('y', 'click', { label: 'Open menu' })));
  // capped: three unchecked saves cost 30, not 45
  const many = { name: 'M', steps: [node('n1', 'goto'), node('a', 'click', { label: 'Save' }), node('b', 'click', { label: 'Delete' }), node('c', 'click', { label: 'Submit' }), node('d', 'assert_url', { value: '/' })] };
  const m = staticFindings({ ...many, edges: [] });
  assert.equal(scoreOf(m.findings.filter((f) => f.kind === 'unchecked-action')).score, 70);
});

test('test strength with a run: always-true checks, suggested checks with stable values, sabotage', () => {
  const flow = { name: 'Pay', steps: [node('n1', 'goto'), node('n2', 'fill', { value: 'Asha Rao', label: 'Name' }), node('n3', 'click', { label: 'Pay now' }), node('n4', 'assert_text', { value: 'Dashboard' })] };
  const st = staticFindings(flow);
  const probe = {
    dataUsed: [{ nodeId: 'n2', value: 'Meera Iyer', source: 'generated' }],
    probe: [
      { nodeId: 'n1', action: 'goto', before: [], after: ['Dashboard', 'Checkout', 'Pay now'] },
      { nodeId: 'n2', action: 'fill', before: ['Dashboard', 'Checkout'], after: ['Dashboard', 'Checkout'] },
      { nodeId: 'n3', action: 'click', before: ['Dashboard', 'Checkout', 'Pay now'], after: ['Dashboard', 'Paid', 'Thank you Meera Iyer for your order', 'Order 12:30:01'] },
      { nodeId: 'n4', action: 'assert_text', before: ['Dashboard', 'Paid'], after: ['Dashboard', 'Paid'] },
    ],
    downloads: [],
  };
  const d = deepFindings(st.flow, probe, { staticList: st.findings, sabotage: { writes: { ran: true, passed: true, calls: ['POST /api/pay'], nodeId: 'n3' }, reads: { ran: true, passed: false, calls: ['GET /api/cart'] } } });
  assert.deepEqual(d.findings.map((f) => f.kind), ['always-true', 'misses-server-error']);
  assert.equal(d.suggestions.length, 1);
  assert.equal(d.suggestions[0].after, 'n3');
  assert.equal(d.suggestions[0].step.value, 'Thank you Asha Rao for your order', 'the run\'s new value written as the recorded one');
  assert.deepEqual(newTexts(['A'], ['A', 'Saved note #4', 'Last update 10:20:30', 'xy', 'Welcome back']), ['Saved note #4', 'Welcome back']);
  assert.equal(stableText('Hi Meera Iyer', { steps: [{ id: 'n2', value: 'x' }] }, [{ nodeId: 'n2', value: 'Meera Iyer', source: 'generated' }]), null, 'a recorded value too short to stand in');
  const calls = probeCalls({ results: [{ nodeId: 'n3', networkCalls: [{ method: 'POST', url: 'http://h/api/pay', resourceType: 'fetch', status: 200 }, { method: 'GET', url: 'http://h/api/cart', resourceType: 'xhr', status: 200 }, { method: 'GET', url: 'http://h/app.js', resourceType: 'script', status: 200 }] }] });
  assert.deepEqual([calls.writes.length, calls.reads.length], [1, 1]);
  // a download's lines become its checks
  const dlFlow = { name: 'D', steps: [node('n1', 'goto'), node('n2', 'click', { label: 'Download', download: { name: 'invoice-*.pdf' } })] };
  const s2 = staticFindings(dlFlow);
  const d2 = deepFindings(s2.flow, { probe: [], dataUsed: [], downloads: [{ nodeId: 'n2', name: 'invoice-3.pdf', lines: ['Total: Rs 998.00'] }] }, { staticList: s2.findings });
  assert.deepEqual(d2.suggestions[0].changes.download, { name: 'invoice-*.pdf', contains: ['Total: Rs 998.00'] });
  // applying the suggestion
  const fixed = editFlow(st.flow, { op: 'insert', after: d.suggestions[0].after, step: d.suggestions[0].step }).flow;
  assert.equal(fixed.steps.length, 5);
});

test('users of a flow: which user a step runs as', () => {
  assert.equal(actorOf({ actor: 'admin' }, 'staff'), 'admin');
  assert.equal(actorOf({ actor: 'staff' }, 'staff'), null, 'the flow\'s own user');
  assert.equal(actorOf({ actor: 'main' }, null), null);
  assert.equal(actorOf({}, 'staff'), null);
  assert.deepEqual(flowActors({ role: 'staff', steps: [{ actor: 'admin' }, {}, { actor: 'staff' }, { actor: 'admin' }] }), { main: 'staff', others: ['admin'] });
});

test('joining flows: a user per part, edges across parts, roles checked', async () => {
  const ws = tmp();
  const mk = async (name, steps, role) => {
    const r = await runTool('automation_flow_create', { featureId: 'Quotes', name, steps, url: 'http://127.0.0.1:9/' }, { cwd: ws });
    assert.equal(r.ok, true, r.text);
    if (role) {
      const fp = path.join(ws, r.data.flow.flowPath);
      fs.writeFileSync(fp, JSON.stringify({ ...JSON.parse(fs.readFileSync(fp, 'utf8')), role }, null, 2));
    }
  };
  await mk('Request a quote', [{ action: 'goto', url: 'http://127.0.0.1:9/quotes/new' }, { action: 'fill', target: 'label=Item', value: 'Desk Lamp' }, { action: 'click', target: 'text=Request quote' }], 'staff');
  await mk('Approve the quote', [{ action: 'goto', url: 'http://127.0.0.1:9/admin/quotes' }, { action: 'click', target: 'text=Approve' }]);
  await mk('See it approved', [{ action: 'goto', url: 'http://127.0.0.1:9/quotes' }, { action: 'assert_text', value: 'Approved' }]);
  const noRole = await runTool('automation_flow_join', { name: 'Quote approval', parts: [{ flow: 'Request a quote' }, { flow: 'Approve the quote', actor: 'admin' }, { flow: 'See it approved' }] }, { cwd: ws });
  assert.equal(noRole.ok, false);
  assert.match(noRole.text, /No role "admin"/);
  fs.mkdirSync(path.join(ws, 'automation'), { recursive: true });
  const envFile = fs.readdirSync(path.join(ws, 'automation')).find((f) => /env/.test(f));
  const roles = await runTool('automation_roles', { action: 'set', role: 'admin' }, { cwd: ws });
  assert.equal(roles.ok, true, roles.text + (envFile || ''));
  const j = await runTool('automation_flow_join', { name: 'Quote approval', parts: [{ flow: 'Request a quote' }, { flow: 'Approve the quote', actor: 'admin' }, { flow: 'See it approved', actor: 'staff' }] }, { cwd: ws });
  assert.equal(j.ok, true, j.text);
  assert.deepEqual([j.data.main, j.data.others, j.data.steps], ['staff', ['admin'], 7]);
  const flow = JSON.parse(fs.readFileSync(path.join(ws, j.data.flowFile), 'utf8'));
  assert.equal(flow.role, 'staff');
  assert.deepEqual(flow.steps.map((s) => s.actor || '-'), ['-', '-', '-', 'admin', 'admin', '-', '-']);
  assert.deepEqual(flow.edges.map((e) => `${e.source}>${e.target}`), ['n1>n2', 'n2>n3', 'n4>n5', 'n3>n4', 'n6>n7', 'n5>n6']);
  assert.equal(flow.steps[3].joinedFrom.flow, 'Approve the quote');
  assert.match(j.text, /staff does "Request a quote", then admin does "Approve the quote", then staff does "See it approved"/);
  // a step's user can be changed in the editor
  const ed = await runTool('automation_flow_edit', { flow: 'Quote approval', op: 'update', node: 'n5', changes: { actor: null } }, { cwd: ws });
  assert.equal(ed.ok, true, ed.text);
  // strength of every flow, from the flows alone
  const sAll = await runTool('automation_test_strength', {}, { cwd: ws });
  assert.equal(sAll.ok, true, sAll.text);
  assert.match(sAll.text, /^4 flows: /);
  assert.ok(fs.existsSync(path.join(ws, 'automation', 'quality')));
  const fc = await runTool('automation_file_check', { file: path.join(ws, 'nothing.pdf') }, { cwd: ws });
  assert.equal(fc.ok, false);
});
