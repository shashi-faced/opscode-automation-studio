// Recordings of runs (0.10.0): a screencast of the page while a flow runs (Chromium, CDP), kept
// when the run fails, so a developer can watch what happened step by step in the report; and a
// Playwright trace (DOM snapshots, network, console) of failed runs to open in the trace viewer.
// The trace covers the whole browser context, so it is only taken where the context is the run's
// own (worker browsers, CI, Firefox/WebKit), not in the user's Opscode browser, unless asked.
import fs from 'node:fs';
import path from 'node:path';

const MAX_FRAMES = 400;

/**
 * Start recording. mode: 'failures' (default) | 'always' | 'off' for the screencast; trace:
 * 'failures' | 'always' | 'off'. Returns { stop({ keep }) → { frames, index, trace } | null }.
 */
export async function startRecording(session, { runDir, mode = 'failures', trace = 'failures' } = {}) {
  const page = session?.page;
  if (!page || typeof page.context !== 'function') return null;
  const context = page.context();
  const frames = [];
  let cdp = null;
  if (mode !== 'off' && typeof context.newCDPSession === 'function') {
    try {
      cdp = await context.newCDPSession(page);
      cdp.on('Page.screencastFrame', (f) => {
        frames.push({ t: f.metadata?.timestamp || Date.now() / 1000, data: f.data });
        if (frames.length > MAX_FRAMES) frames.shift();
        cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
      });
      await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 55, maxWidth: 1000, maxHeight: 700, everyNthFrame: 1 });
    } catch {
      cdp = null;
    }
  }
  // the user's own browser: no trace unless asked ("always")
  const ownBrowser = session.mode === 'opscode-cdp';
  let tracing = false;
  if (trace === 'always' || (trace === 'failures' && !ownBrowser)) {
    try {
      await context.tracing.start({ screenshots: true, snapshots: true, title: path.basename(runDir || 'run') });
      tracing = true;
    } catch {}
  }
  const startedAt = new Date().toISOString();
  return {
    async stop({ keep = false } = {}) {
      const keepAll = keep || mode === 'always';
      if (cdp) {
        await cdp.send('Page.stopScreencast').catch(() => {});
        await cdp.detach().catch(() => {});
      }
      const out = {};
      if (tracing) {
        if (keep || trace === 'always') {
          const file = path.join(runDir, 'recording', 'trace.zip');
          fs.mkdirSync(path.dirname(file), { recursive: true });
          await context.tracing.stop({ path: file }).catch(() => {});
          if (fs.existsSync(file)) out.trace = path.relative(runDir, file);
        } else {
          await context.tracing.stop().catch(() => {});
        }
      }
      if (keepAll && frames.length) {
        const dir = path.join(runDir, 'recording');
        fs.mkdirSync(dir, { recursive: true });
        const t0 = frames[0].t;
        const list = frames.map((f, i) => {
          const name = `f-${String(i + 1).padStart(4, '0')}.jpg`;
          fs.writeFileSync(path.join(dir, name), Buffer.from(f.data, 'base64'));
          return { file: `recording/${name}`, ms: Math.round((f.t - t0) * 1000) };
        });
        fs.writeFileSync(path.join(dir, 'recording.json'), JSON.stringify({ startedAt, frames: list }, null, 2));
        out.frames = list.length;
        out.index = 'recording/recording.json';
        out.durationMs = list[list.length - 1].ms;
      }
      return Object.keys(out).length ? out : null;
    },
  };
}

/** The frames of a run's recording: [{ file, ms }] (paths relative to the run folder). */
export function readRecording(runDir) {
  try { return JSON.parse(fs.readFileSync(path.join(runDir, 'recording', 'recording.json'), 'utf8')).frames || []; } catch { return []; }
}
