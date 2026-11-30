// Run flows as a phone or tablet, or in another browser engine.
//
// device: "desktop" (default), "phone", "tablet", or a Playwright device name ("iPhone 14",
// "Pixel 7", "iPad Mini", ...). In Chromium (Opscode's browser) the page is emulated: screen size,
// pixel ratio, touch, mobile user agent; it is put back after the run.
// browser: "chromium" (default), "firefox" or "webkit". Those two need Playwright's browser
// builds (npx playwright install firefox webkit); they are not downloaded here.
import fs from 'node:fs';
import { chromium, firefox, webkit, devices } from 'playwright-core';
import { getBrowserSession, closeSession, findSystemBrowserExecutable } from '../cdp/session.mjs';

export const DEVICE_ALIASES = {
  phone: 'Pixel 7',
  mobile: 'Pixel 7',
  android: 'Pixel 7',
  iphone: 'iPhone 14',
  ios: 'iPhone 14',
  tablet: 'iPad Mini',
  ipad: 'iPad Mini',
};

/** The Playwright descriptor for a device name, or null for desktop. Throws for an unknown name. */
export function deviceSpec(name) {
  if (!name || /^desktop$/i.test(name)) return null;
  const key = DEVICE_ALIASES[String(name).toLowerCase()] || name;
  const found = devices[key] || Object.entries(devices).find(([k]) => k.toLowerCase() === String(key).toLowerCase())?.[1];
  if (!found) {
    const some = ['phone', 'tablet', 'iPhone 14', 'Pixel 7', 'iPad Mini', 'Galaxy S9+'];
    throw new Error(`Unknown device "${name}". Use desktop, ${some.join(', ')} or another Playwright device name.`);
  }
  return { name: key, ...found };
}

export function deviceLabel(name) {
  const s = deviceSpec(name);
  return s ? `${s.name} (${s.viewport.width}×${s.viewport.height})` : 'desktop';
}

const ENGINES = { chromium, firefox, webkit };

/** Is a Playwright browser build present for this engine? */
export function engineInstalled(engine) {
  try {
    const p = ENGINES[engine].executablePath();
    return !!p && fs.existsSync(p);
  } catch {
    return false;
  }
}

export function engineMissingText(engine) {
  return `${engine === 'webkit' ? 'WebKit (Safari\'s engine)' : 'Firefox'} is not installed for Playwright. Install it once with: npx playwright install ${engine} (a download of about 80-100 MB), then run again.`;
}

/** Emulate a device on a Chromium page through CDP. Returns restore(). */
export async function emulateDevice(page, spec) {
  const ctx = page.context();
  const cdp = await ctx.newCDPSession(page);
  const ua = await page.evaluate(() => navigator.userAgent).catch(() => null);
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: spec.viewport.width,
    height: spec.viewport.height,
    deviceScaleFactor: spec.deviceScaleFactor || 1,
    mobile: !!spec.isMobile,
    screenWidth: spec.screen?.width || spec.viewport.width,
    screenHeight: spec.screen?.height || spec.viewport.height,
  });
  if (spec.hasTouch) await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  if (spec.userAgent) await cdp.send('Emulation.setUserAgentOverride', { userAgent: spec.userAgent });
  return async () => {
    try {
      await cdp.send('Emulation.clearDeviceMetricsOverride');
      if (spec.hasTouch) await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false });
      if (spec.userAgent && ua) await cdp.send('Emulation.setUserAgentOverride', { userAgent: ua });
      await cdp.detach();
    } catch {}
  };
}

/**
 * A browser session for a run: Opscode's browser (or the agent's Chrome) for Chromium, with the
 * device emulated; a fresh Firefox / WebKit for those engines. close() puts things back.
 */
export async function openRunSession({ url, headless = false, device = null, browser = null } = {}) {
  const engine = String(browser || 'chromium').toLowerCase();
  if (!ENGINES[engine]) throw new Error(`Unknown browser "${browser}". Use chromium, firefox or webkit.`);
  const spec = deviceSpec(device);
  if (engine !== 'chromium') {
    if (!engineInstalled(engine)) throw new Error(engineMissingText(engine));
    const b = await ENGINES[engine].launch({ headless: headless || !process.env.DISPLAY });
    const { name, defaultBrowserType, ...ctxOpts } = spec || {};
    const context = await b.newContext(spec ? ctxOpts : { viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    if (url) await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    return { browser: b, context, page, mode: engine, isCdp: false, engine, device: spec?.name || null, close: () => b.close().catch(() => {}) };
  }
  const session = await getBrowserSession({ headless, url: spec ? undefined : url });
  let restore = null;
  if (spec) {
    restore = await emulateDevice(session.page, spec);
    if (url) await session.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
  }
  return {
    ...session,
    engine: 'chromium',
    device: spec?.name || null,
    close: async () => {
      if (restore) await restore();
      if (!session.isCdp) await closeSession(session);
    },
  };
}

/**
 * Extra browsers for parallel runs (0.8.0): one headless browser, and a context of its own (its own
 * cookies and sign-ins) for each worker. open() gives a session like openRunSession's.
 */
export async function openWorkerPool({ device = null, browser = null } = {}) {
  const engine = String(browser || 'chromium').toLowerCase();
  if (!ENGINES[engine]) throw new Error(`Unknown browser "${browser}". Use chromium, firefox or webkit.`);
  const spec = deviceSpec(device);
  let b;
  if (engine === 'chromium') {
    const exe = findSystemBrowserExecutable();
    b = await chromium.launch({ headless: true, ...(exe ? { executablePath: exe } : {}), args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  } else {
    if (!engineInstalled(engine)) throw new Error(engineMissingText(engine));
    b = await ENGINES[engine].launch({ headless: true });
  }
  const { name, defaultBrowserType, ...ctxOpts } = spec || {};
  if (engine === 'firefox') delete ctxOpts.isMobile;
  return {
    engine,
    async open() {
      const context = await b.newContext(spec ? ctxOpts : { viewport: { width: 1280, height: 800 } });
      const page = await context.newPage();
      return { browser: b, context, page, mode: 'worker', isCdp: false, engine, device: spec?.name || null, close: () => context.close().catch(() => {}) };
    },
    close: () => b.close().catch(() => {}),
  };
}

/** Engines and a few device names, for listing. */
export function availableTargets() {
  return {
    browsers: Object.keys(ENGINES).map((e) => ({ name: e, installed: e === 'chromium' ? true : engineInstalled(e) })),
    devices: ['desktop', 'phone', 'tablet', 'iPhone 14', 'iPhone SE', 'Pixel 7', 'Galaxy S9+', 'iPad Mini', 'iPad Pro 11'].map((d) => ({ name: d, label: deviceLabel(d) })),
  };
}
