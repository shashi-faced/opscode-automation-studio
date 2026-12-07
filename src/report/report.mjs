// Run reports (0.8.0): one HTML file per run with every step, its picture, the data typed, what
// healed or was retried, the failure (error, page messages, failed calls, screenshot), screenshot
// differences, accessibility and speed results and the issues. A batch report has every flow of a
// batch run. "share" reports are one self-contained file (pictures inside) to attach or send.
import fs from 'node:fs';
import path from 'node:path';
import { loadIssues } from '../issues/tracker.mjs';
import { readRecording } from '../runner/recording.mjs';

const MAX_EMBED = 12 * 1024 * 1024;
const readJson = (p, d = null) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return d; } };

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const secs = (ms) => (ms == null ? '' : ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)} s`);
const when = (iso) => { try { return new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }); } catch { return iso || ''; } };

/** A run summary by id, or 'latest' (of a flow). */
export function readRun(cwd, runId = 'latest', flow = null) {
  const dir = path.join(cwd, 'automation', 'runs');
  if (runId && runId !== 'latest') return readJson(path.join(dir, runId, 'run-summary.json'));
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.startsWith('run-')); } catch {}
  names.sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]));
  for (const n of names) {
    const s = readJson(path.join(dir, n, 'run-summary.json'));
    if (s && (!flow || [s.flowId, s.flowName].some((x) => String(x || '').toLowerCase() === String(flow).toLowerCase()))) return s;
  }
  return null;
}

/** Picture source: inside the file (share) or a path relative to the report. */
function imageSrc(cwd, file, ctx) {
  if (!file) return null;
  const abs = path.isAbsolute(file) ? file : fs.existsSync(path.join(ctx.runDir || '', file)) ? path.join(ctx.runDir, file) : path.join(cwd, file);
  if (!fs.existsSync(abs)) return null;
  if (!ctx.embed) return path.relative(ctx.outDir, abs).split(path.sep).join('/');
  const size = fs.statSync(abs).size;
  if (ctx.used + size > MAX_EMBED) { ctx.skipped++; return null; }
  ctx.used += size;
  const type = /\.jpe?g$/i.test(abs) ? 'image/jpeg' : 'image/png';
  return `data:${type};base64,${fs.readFileSync(abs).toString('base64')}`;
}

const pic = (src, alt, cls = 'shot') => (src ? `<img class="${cls}" loading="lazy" src="${esc(src)}" alt="${esc(alt)}">` : '');

function issueList(cwd, ids, store) {
  const all = store || loadIssues(cwd);
  return ids.map((id) => all.issues.find((i) => i.id === id)).filter(Boolean);
}

/** The HTML of one run. opts: { pictures: 'all' | 'failed' | 'none', open } */
export function runSection(cwd, run, ctx, { pictures = 'all', open = true } = {}) {
  ctx.runDir = run.runDir || path.join(cwd, 'automation', 'runs', run.runId);
  const ok = run.ok;
  const results = run.results || [];
  const failed = results.find((r) => r.status === 'failed');
  const healed = results.filter((r) => r.healed).length;
  const retried = results.filter((r) => r.retries).length;
  const data = new Map();
  for (const d of run.dataUsed || []) if (!data.has(d.nodeId)) data.set(d.nodeId, d);
  const showPics = pictures === 'all' || (pictures === 'failed' && !ok);
  const meta = [when(run.timestamp), secs(run.durationMs), run.env && `on ${run.env}`, run.role && `as ${run.role}`, run.actors?.length && `with ${run.actors.join(', ')}`, run.device, run.browser, run.dataMode === 'recorded' ? 'recorded data' : 'new test data', run.replayRun && `replay of ${run.replayRun}`].filter(Boolean);
  const parts = [];
  parts.push(`<section class="run ${ok ? 'pass' : 'fail'}" id="${esc(run.runId)}"><details${open ? ' open' : ''}><summary><h2>${esc(run.flowName)}</h2><span class="badge ${ok ? 'pass' : 'fail'}">${ok ? 'Passed' : 'Failed'}</span><span class="meta">${esc(meta.join(' · '))}</span></summary>`);
  parts.push(`<p class="counts">${results.length} step${results.length === 1 ? '' : 's'} · ${run.passedSteps ?? results.filter((r) => r.status !== 'failed').length} passed${run.failedSteps ? ` · <b class="bad">${run.failedSteps} failed</b>` : ''}${healed ? ` · ${healed} healed` : ''}${retried ? ` · ${retried} retried` : ''} · <span class="mono">${esc(run.runId)}</span></p>`);

  if (failed) {
    const shot = imageSrc(cwd, failed.failureScreenshot, ctx);
    parts.push(`<div class="failure"><h3>Failed at step ${failed.stepIndex}: ${esc(failed.label || failed.description || failed.nodeId)}</h3><pre>${esc(String(failed.error || '').split('\n').slice(0, 6).join('\n'))}</pre>`);
    if (failed.pageMessages?.length) parts.push(`<p><b>The page said:</b> ${failed.pageMessages.map((m) => `“${esc(m)}”`).join(', ')}</p>`);
    if (failed.failedRequests?.length) parts.push(`<p><b>Failed calls:</b> ${failed.failedRequests.slice(0, 5).map((c) => `<span class="mono">${esc(c.method)} ${esc(c.url)} → ${esc(c.status || c.errorText || 'no answer')}</span>`).join('<br>')}</p>`);
    const cause = failed.aiDiagnosis?.explanation || failed.aiDiagnosis?.summary;
    if (cause && !/All deterministic selector layers/i.test(cause)) parts.push(`<p><b>Likely cause:</b> ${esc(String(cause).slice(0, 400))}</p>`);
    if (failed.pageUrl) parts.push(`<p class="meta">Page: <span class="mono">${esc(failed.pageUrl)}</span></p>`);
    parts.push(`${pic(shot, 'The page when the step failed', 'shot wide')}</div>`);
  }

  // the recording of the failure: a player over the screencast frames
  if (run.recording?.frames && pictures !== 'none') {
    let frames = readRecording(ctx.runDir);
    const max = ctx.embed ? 120 : 400;
    if (frames.length > max) { const stepN = frames.length / max; frames = Array.from({ length: max }, (_, i) => frames[Math.floor(i * stepN)]); }
    const list = frames.map((f) => ({ src: imageSrc(cwd, f.file, ctx), ms: f.ms })).filter((f) => f.src);
    if (list.length > 1) {
      const id = `rec-${String(run.runId).replace(/[^a-z0-9-]/gi, '')}`;
      parts.push(`<div class="recording" id="${id}"><h3>Recording${run.recording.durationMs ? ` (${secs(run.recording.durationMs)})` : ''}</h3><img class="shot wide" alt="Recording of the run" src="${esc(list[0].src)}"><div class="player"><button type="button" aria-label="Play">▶</button><input type="range" min="0" max="${list.length - 1}" value="0" aria-label="Position"><span class="meta">0.0 s</span></div><script>(function(){var f=${JSON.stringify(list).replace(/</g, '\u003c')};var r=document.getElementById(${JSON.stringify(id)}),img=r.querySelector('img'),b=r.querySelector('button'),s=r.querySelector('input'),t=r.querySelector('.meta'),i=0,timer=null;function show(n){i=n;img.src=f[n].src;s.value=n;t.textContent=(f[n].ms/1000).toFixed(1)+' s';}function stop(){clearTimeout(timer);timer=null;b.textContent='▶';}function next(){if(i>=f.length-1){stop();return;}var d=Math.min(1000,Math.max(60,f[i+1].ms-f[i].ms));show(i+1);timer=setTimeout(next,d);}b.onclick=function(){if(timer){stop();}else{if(i>=f.length-1)show(0);b.textContent='❚❚';timer=setTimeout(next,100);}};s.oninput=function(){stop();show(+s.value);};})();</script></div>`);
    }
  }
  if (run.trace) parts.push(`<p class="meta">Playwright trace (every action with the page, network and console): <span class="mono">${esc(path.join(path.relative(cwd, ctx.runDir), run.trace))}</span>. Open it with <span class="mono">npx playwright show-trace &lt;file&gt;</span>, or drop the file on trace.playwright.dev (it stays on your computer).</p>`);

  parts.push('<ol class="steps">');
  for (const r of results) {
    const d = data.get(r.nodeId);
    const sub = [];
    if (r.actor) sub.push(`<span class="tag">as ${esc(r.actor)}</span>`);
    if (r.together) sub.push(`<span class="tag">same moment${r.together.startMs != null ? ` +${esc(r.together.startMs)} ms` : ''}</span>`);
    if (d) sub.push(`typed “${esc(d.value)}” <span class="tag">${esc(d.source)}</span>`);
    if (r.value != null && r.value !== '') sub.push(`read “${esc(String(r.value).slice(0, 80))}”`);
    if (r.outcome !== undefined && r.action === 'decision') sub.push(`went the ${r.outcome ? 'yes' : 'no'} way`);
    const heal = (run.heals || []).find((h) => h.nodeId === r.nodeId);
    if (r.healed) sub.push(`<span class="tag warn">healed</span> ${heal ? `${esc(heal.from)} → ${esc(heal.to)}` : esc(r.healingDetails?.healedSelector || r.healedStrategy || '')}`);
    if (r.retries) sub.push(`<span class="tag warn">retried ${r.retries}×</span>`);
    if (r.slow) sub.push('<span class="tag warn">slow</span>');
    if (r.visual?.status === 'changed') sub.push('<span class="tag bad">looks different</span>');
    sub.push(secs(r.durationMs));
    const src = showPics && r.shot ? imageSrc(cwd, r.shot, ctx) : null;
    parts.push(`<li class="step ${esc(r.status)}"><span class="dot" aria-hidden="true"></span><div class="body"><div class="desc">${esc(r.description || r.label || r.action)}</div><div class="sub">${sub.join(' · ')}</div>${r.status === 'failed' ? `<div class="err">${esc(String(r.error || '').split('\n')[0])}</div>` : ''}</div>${src ? `<details class="thumb"><summary>picture</summary>${pic(src, `After step ${r.stepIndex}`)}</details>` : ''}</li>`);
  }
  parts.push('</ol>');

  // files the run downloaded (0.11.0), with what they were checked for
  if ((run.downloads || []).length) {
    parts.push('<h3>Downloaded files</h3><table><tr><th>File</th><th>What it is</th><th>Checks</th></tr>');
    for (const d of run.downloads) {
      const abs = path.join(cwd, d.file);
      const href = fs.existsSync(abs) && !ctx.embed ? path.relative(ctx.outDir, abs).split(path.sep).join('/') : null;
      const what = [String(d.type || '').toUpperCase(), d.pages && `${d.pages} page${d.pages === 1 ? '' : 's'}`, d.rows != null && `${d.rows} row${d.rows === 1 ? '' : 's'}`, d.size != null && `${d.size >= 1024 ? `${(d.size / 1024).toFixed(1)} KB` : `${d.size} bytes`}`].filter(Boolean).join(', ');
      const checks = (d.checks || []).map((c) => `<div class="${c.ok ? '' : 'bad'}">${c.ok ? '✓' : '✗'} ${esc(c.detail)}</div>`).join('') || '<span class="meta">only that it came</span>';
      parts.push(`<tr><td class="mono">${href ? `<a href="${esc(href)}">${esc(d.name)}</a>` : esc(d.name)}${d.actor ? ` <span class="tag">as ${esc(d.actor)}</span>` : ''}</td><td>${esc(what)}</td><td>${checks}</td></tr>`);
    }
    parts.push('</table>');
  }

  const changed = (run.visual || []).filter((v) => v.status === 'changed');
  if (changed.length) {
    parts.push('<h3>Looks different from the approved screenshot</h3>');
    for (const v of changed) {
      parts.push(`<div class="visual"><p>${esc(v.label || v.nodeId)}: ${v.diffPercent != null ? `${Number(v.diffPercent).toFixed(2)}% of the page changed` : 'changed'}</p><div class="trio"><figure>${pic(imageSrc(cwd, v.baseline, ctx), 'Approved')}<figcaption>Approved</figcaption></figure><figure>${pic(imageSrc(cwd, v.current, ctx), 'This run')}<figcaption>This run</figcaption></figure><figure>${pic(imageSrc(cwd, v.diff, ctx), 'Differences')}<figcaption>Differences</figcaption></figure></div></div>`);
    }
  }
  const a11y = (run.a11y || []).filter((a) => a.problems?.length);
  if (a11y.length) {
    parts.push('<h3>Accessibility</h3><table><tr><th>Page</th><th>Problem</th><th>Impact</th><th>Elements</th></tr>');
    for (const a of a11y) for (const p of a.problems) parts.push(`<tr><td class="mono">${esc(a.page)}</td><td>${esc(p.description || p.rule)}</td><td>${esc(p.impact)}</td><td>${esc(p.count)}</td></tr>`);
    parts.push('</table>');
  }
  const sec = run.security?.findings || [];
  if (sec.length) {
    parts.push('<h3>Security</h3><table><tr><th>Where</th><th>Problem</th><th>Severity</th></tr>');
    for (const f of sec) parts.push(`<tr><td class="mono">${esc(f.scope)}</td><td>${esc(f.detail)}</td><td class="${f.severity === 'high' ? 'bad' : ''}">${esc(f.severity)}</td></tr>`);
    parts.push('</table>');
  }
  if (run.pages?.length) {
    const over = new Set((run.speed || []).map((s) => `${s.nodeId}:${s.metric}`));
    parts.push('<h3>Speed</h3><table><tr><th>Page</th><th>Server</th><th>DOM ready</th><th>Load</th><th>Largest paint</th></tr>');
    for (const p of run.pages) {
      const cell = (m) => `<td class="${over.has(`${p.nodeId}:${m}`) ? 'bad' : ''}">${secs(p[m])}</td>`;
      let route = p.url;
      try { const u = new URL(p.url); route = u.pathname + (u.hash || ''); } catch {}
      parts.push(`<tr><td class="mono">${esc(route)}</td>${cell('ttfbMs')}${cell('dclMs')}${cell('loadMs')}${cell('lcpMs')}</tr>`);
    }
    parts.push('</table>');
  }
  if (run.scrapes?.length) {
    parts.push('<h3>Data read</h3><ul>');
    for (const s of run.scrapes) parts.push(`<li>${esc(s.scraper)}: ${s.count} item(s), ${s.added} new, ${s.removed} gone, ${s.changed} changed${s.failedChecks?.length ? ` · <b class="bad">${esc(s.failedChecks.join('; '))}</b>` : ''}</li>`);
    parts.push('</ul>');
  }
  const iss = run.issues && !run.issues.error ? run.issues : null;
  if (iss) {
    const store = loadIssues(cwd);
    const rows = [['opened', 'New'], ['reopened', 'Back again'], ['closed', 'Fixed']].flatMap(([k, label]) => issueList(cwd, iss[k] || [], store).map((i) => `<li><span class="tag ${k === 'closed' ? 'pass' : 'bad'}">${label}</span> <b>${esc(i.id)}</b> ${esc(i.title)}</li>`));
    if (rows.length) parts.push(`<h3>Issues</h3><ul class="issues">${rows.join('')}</ul>`);
  }
  parts.push('</details></section>');
  return parts.join('\n');
}

const CSS = `
:root{--bg:#f7f7f5;--card:#fff;--fg:#1d1d1b;--muted:#6b6b66;--line:#e4e4df;--pass:#17803d;--fail:#c0262d;--warn:#a15c00;--tagbg:#f0f0ec;--mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
@media (prefers-color-scheme:dark){:root{--bg:#161615;--card:#1f1f1d;--fg:#ececea;--muted:#a3a39d;--line:#34342f;--pass:#4ac26b;--fail:#ff6b6b;--warn:#f0a73a;--tagbg:#2a2a27}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
main{max-width:1080px;margin:0 auto;padding:24px 16px 64px}h1{font-size:22px;margin:0 0 4px}h2{font-size:17px;margin:0;display:inline}h3{font-size:14px;margin:18px 0 8px}
.meta{color:var(--muted);font-size:12.5px}.mono{font-family:var(--mono);font-size:12px;word-break:break-all}.bad{color:var(--fail)}b.bad{font-weight:600}
.run{background:var(--card);border:1px solid var(--line);border-radius:10px;margin:14px 0;padding:4px 16px 12px;border-left:4px solid var(--pass)}.run.fail{border-left-color:var(--fail)}
.run>details>summary{cursor:pointer;list-style:none;padding:10px 0;display:flex;flex-wrap:wrap;gap:8px;align-items:baseline}.run>details>summary::-webkit-details-marker{display:none}
.badge{font-size:12px;font-weight:600;padding:1px 8px;border-radius:99px;color:#fff;background:var(--pass)}.badge.fail{background:var(--fail)}
.counts{margin:0 0 8px;color:var(--muted)}.failure{border:1px solid var(--fail);border-radius:8px;padding:10px 12px;margin:8px 0 12px}.failure h3{margin:0 0 6px;color:var(--fail)}
pre{white-space:pre-wrap;font-family:var(--mono);font-size:12px;background:var(--tagbg);padding:8px;border-radius:6px;margin:6px 0}
.steps{list-style:none;padding:0;margin:0}.step{display:flex;gap:10px;align-items:flex-start;padding:7px 0;border-top:1px solid var(--line)}
.dot{width:10px;height:10px;border-radius:50%;margin-top:6px;flex:none;background:var(--pass)}.step.failed .dot{background:var(--fail)}.step.healed .dot{background:var(--warn)}
.body{flex:1;min-width:0}.desc{font-weight:500}.sub{color:var(--muted);font-size:12.5px}.err{color:var(--fail);font-size:12.5px;font-family:var(--mono)}
.tag{font-size:11px;padding:0 6px;border-radius:4px;background:var(--tagbg);color:var(--muted)}.tag.warn{color:var(--warn)}.tag.bad{color:var(--fail)}.tag.pass{color:var(--pass)}
.thumb summary{cursor:pointer;color:var(--muted);font-size:12px}.thumb[open]{flex-basis:100%}
img.shot{display:block;max-width:100%;border:1px solid var(--line);border-radius:6px;margin-top:6px}img.wide{max-height:520px;object-fit:contain}
.trio{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:8px}figure{margin:0}figcaption{font-size:12px;color:var(--muted)}
table{border-collapse:collapse;width:100%;font-size:13px}th,td{text-align:left;padding:5px 8px;border-bottom:1px solid var(--line)}th{color:var(--muted);font-weight:500}
.player{display:flex;gap:8px;align-items:center;margin-top:6px}.player button{border:1px solid var(--line);background:var(--card);color:var(--fg);border-radius:6px;padding:2px 10px;cursor:pointer}.player input{flex:1}
.overview td:first-child{white-space:nowrap}.issues{padding-left:18px}a{color:inherit}
@media (max-width:600px){main{padding:16px 16px 48px}.step{flex-wrap:wrap}}
`;

function htmlPage(title, body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${CSS}</style></head><body><main>${body}</main></body></html>`;
}

function footer(ctx) {
  return `<p class="meta">Made by Automation Studio on ${esc(when(new Date().toISOString()))}.${ctx.skipped ? ` ${ctx.skipped} picture(s) left out to keep the file small.` : ''}</p>`;
}

/**
 * Write a run's report. share: one file with the pictures inside, in automation/reports/; otherwise
 * report.html next to the run (pictures linked). Returns { file (relative to cwd), bytes }.
 */
export function writeRunReport(cwd, runOrId, { share = false } = {}) {
  const run = typeof runOrId === 'string' ? readRun(cwd, runOrId) : runOrId;
  if (!run) throw new Error(`No run ${runOrId}`);
  const outDir = share ? path.join(cwd, 'automation', 'reports') : run.runDir || path.join(cwd, 'automation', 'runs', run.runId);
  const ctx = { embed: share, outDir, used: 0, skipped: 0 };
  const body = `<h1>${esc(run.flowName)}: ${run.ok ? 'passed' : 'failed'}</h1><p class="meta">${esc(run.summary || '')}</p>${runSection(cwd, run, ctx)}${footer(ctx)}`;
  const file = path.join(outDir, share ? `${run.runId}.html` : 'report.html');
  fs.mkdirSync(outDir, { recursive: true });
  const html = htmlPage(`${run.flowName} · ${run.ok ? 'passed' : 'failed'}`, body);
  fs.writeFileSync(file, html, 'utf8');
  return { file: path.relative(cwd, file), bytes: Buffer.byteLength(html) };
}

/** A batch's report (every flow), one shareable file: pictures of failed flows only. */
export function writeBatchReport(cwd, batch, { share = true, title } = {}) {
  if (!batch) throw new Error('No batch run');
  const outDir = path.join(cwd, 'automation', 'reports');
  const ctx = { embed: share, outDir, used: 0, skipped: 0 };
  const runs = (batch.results || []).map((r) => ({ r, run: r.runId ? readRun(cwd, r.runId) : null }));
  const passed = batch.passedFlows ?? runs.filter((x) => x.r.status === 'pass').length;
  const head = `<h1>${esc(title || 'Test run')}: ${passed} of ${batch.totalFlows} flows passed</h1><p class="meta">${esc([when(batch.startedAt), secs(batch.durationMs), batch.env && `on ${batch.env}`, batch.role && `as ${batch.role}`, batch.parallel > 1 && `${batch.parallel} at a time`].filter(Boolean).join(' · '))}</p>`;
  const rows = runs.map(({ r }) => `<tr><td><span class="badge ${r.status === 'pass' ? 'pass' : 'fail'}">${r.status === 'pass' ? 'Passed' : r.status === 'idle' ? 'Skipped' : 'Failed'}</span></td><td>${r.runId ? `<a href="#${esc(r.runId)}">${esc(r.flowName)}</a>` : esc(r.flowName)}</td><td>${esc(secs(r.durationMs))}</td><td>${r.failedStep ? `${esc(r.failedStep.label)}: <span class="bad">${esc(r.failedStep.error)}</span>` : r.status === 'idle' ? esc(r.summary) : ''}</td></tr>`).join('');
  const sections = runs
    .filter((x) => x.run)
    .sort((a, b) => Number(a.run.ok) - Number(b.run.ok))
    .map(({ run }) => runSection(cwd, run, ctx, { pictures: 'failed', open: !run.ok }))
    .join('\n');
  const body = `${head}<table class="overview"><tr><th></th><th>Flow</th><th>Time</th><th>Failed step</th></tr>${rows}</table>${sections}${footer(ctx)}`;
  const file = path.join(outDir, `${batch.batchId || `batch-${Date.now()}`}.html`);
  fs.mkdirSync(outDir, { recursive: true });
  const html = htmlPage(`${title || 'Test run'} · ${passed}/${batch.totalFlows} passed`, body);
  fs.writeFileSync(file, html, 'utf8');
  return { file: path.relative(cwd, file), bytes: Buffer.byteLength(html) };
}
