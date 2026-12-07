import fs from 'node:fs';
import path from 'node:path';
import { TOTP_TS } from '../data/totp.mjs';
import { usersExpectText } from './together.mjs';

/** A value for the spec: {{secret:x}} / {{input:x}} become environment variables. */
function valueCode(v) {
  const s = String(v ?? '');
  // {{totp:x}}: the authenticator code, made from the key in TOTP_<X>
  const t = /^\{\{totp:([^}]+)\}\}$/.exec(s);
  if (t) return `totp(process.env.TOTP_${t[1].toUpperCase().replace(/[^A-Z0-9]+/g, '_')} ?? '')`;
  const m = /^\{\{(secret|input):([^}]+)\}\}$/.exec(s);
  if (m) {
    const env = m[2].toUpperCase().replace(/[^A-Z0-9]+/g, '_');
    return `process.env.${env} ?? ''`;
  }
  // {{var:x}}: a value read or published earlier in this test, else an environment variable
  if (/\{\{var:[^}]+\}\}/.test(s)) {
    const parts = s.split(/(\{\{var:[^}]+\}\})/).filter(Boolean).map((p) => {
      const v2 = /^\{\{var:([^}]+)\}\}$/.exec(p);
      if (!v2) return p.replace(/[`\\$]/g, '\\$&');
      return `\${vars[${JSON.stringify(v2[1])}] ?? process.env.VAR_${v2[1].toUpperCase().replace(/[^A-Z0-9]+/g, '_')} ?? ''}`;
    });
    return '`' + parts.join('') + '`';
  }
  return JSON.stringify(s);
}

/** The main path of a flow graph: from the entry, following next / yes edges. */
function mainPath(flow) {
  const steps = Array.isArray(flow.steps) ? flow.steps : [];
  if (!Array.isArray(flow.edges) || !flow.edges.length || !steps.every((s) => s.id)) return steps;
  const byId = new Map(steps.map((s) => [s.id, s]));
  const out = [];
  const seen = new Set();
  let cur = flow.entry || steps[0]?.id;
  while (cur && byId.has(cur) && !seen.has(cur)) {
    seen.add(cur);
    out.push(byId.get(cur));
    const edges = flow.edges.filter((e) => e.source === cur);
    cur = (edges.find((e) => e.kind === 'next') || edges.find((e) => e.kind === 'yes') || edges[0])?.target;
  }
  return out;
}

/**
 * Builds the best Playwright locator expression for a step, with optional selector fallbacks.
 */
export function buildPlaywrightLocatorCode(step, options = {}) {
  const set = step.selectorSet || {};
  const candidates = [];

  // a target typed by hand (a step inserted or edited in the Graph)
  if (set.target) {
    const t = set.target;
    if (typeof t === 'string') {
      const m = /^(text|label|placeholder|testid|testId)=(.*)$/s.exec(t.trim());
      if (m) {
        const v = JSON.stringify(m[2].replace(/^"(.*)"$/s, '$1'));
        candidates.push(m[1] === 'text' ? `page.getByText(${v})` : m[1] === 'label' ? `page.getByLabel(${v})` : m[1] === 'placeholder' ? `page.getByPlaceholder(${v})` : `page.getByTestId(${v})`);
      } else candidates.push(`page.locator(${JSON.stringify(t)})`);
    } else if (t && typeof t === 'object') {
      if (t.selector) candidates.push(`page.locator(${JSON.stringify(t.selector)})`);
      else if (t.testId) candidates.push(`page.getByTestId(${JSON.stringify(t.testId)})`);
      else if (t.role) candidates.push(`page.getByRole(${JSON.stringify(t.role)}${t.name ? `, { name: ${JSON.stringify(t.name)} }` : ''})`);
      else if (t.label) candidates.push(`page.getByLabel(${JSON.stringify(t.label)})`);
      else if (t.placeholder) candidates.push(`page.getByPlaceholder(${JSON.stringify(t.placeholder)})`);
      else if (t.text) candidates.push(`page.getByText(${JSON.stringify(t.text)})`);
    }
  }

  if (set.primarySelector) {
    if (set.primarySelector.startsWith('[data-testid="') && set.primarySelector.endsWith('"]')) {
      const id = set.primarySelector.slice(14, -2);
      candidates.push(`page.getByTestId(${JSON.stringify(id)})`);
    } else {
      candidates.push(`page.locator(${JSON.stringify(set.primarySelector)})`);
    }
  }

  if (set.ariaSelector && set.ariaSelector.role) {
    const opts = set.ariaSelector.name ? `, { name: ${JSON.stringify(set.ariaSelector.name)} }` : '';
    candidates.push(`page.getByRole(${JSON.stringify(set.ariaSelector.role)}${opts})`);
  }

  if (set.textSelector) {
    candidates.push(`page.getByText(${JSON.stringify(set.textSelector)})`);
  }

  if (set.cssSelector) {
    candidates.push(`page.locator(${JSON.stringify(set.cssSelector)})`);
  }

  if (set.xpathSelector) {
    candidates.push(`page.locator(${JSON.stringify('xpath=' + set.xpathSelector)})`);
  }

  if (step.selector && !candidates.length) {
    candidates.push(`page.locator(${JSON.stringify(step.selector)})`);
  }

  const uniqueCandidates = [...new Set(candidates)];

  if (!uniqueCandidates.length) {
    return `page.locator('body')`;
  }

  if (options.withFallbacks && uniqueCandidates.length > 1) {
    let expr = uniqueCandidates[0];
    for (let i = 1; i < uniqueCandidates.length; i++) {
      expr += `.or(${uniqueCandidates[i]})`;
    }
    return expr;
  }

  return uniqueCandidates[0];
}

/**
 * Builds a locator expression with explicit selector fallbacks chained with .or()
 */
export function buildPlaywrightLocatorWithFallbacks(step) {
  return buildPlaywrightLocatorCode(step, { withFallbacks: true });
}

/**
 * Compiles a single step into TypeScript Playwright lines.
 */
export function compileStepToCode(step, index, options = {}) {
  const act = (step.action || '').toLowerCase();
  const desc = step.description ? `// Step ${index + 1}: ${step.description}` : `// Step ${index + 1}: ${act}`;
  let locatorCode = buildPlaywrightLocatorCode(step, options);
  // inside an iframe
  const frameSel = step.frame ? (step.frame.selector || (step.frame.name ? `iframe[name="${step.frame.name}"]` : null)) : null;
  if (frameSel) locatorCode = locatorCode.replace(/^page\./, `page.frameLocator(${JSON.stringify(frameSel)}).`);
  // the next step is a dialog this action opens: answer it first
  const pre = options.nextDialog ? `page.once('dialog', (d) => ${options.nextDialog.accept === false ? 'd.dismiss()' : `d.accept(${options.nextDialog.text != null ? JSON.stringify(String(options.nextDialog.text)) : ''})`});\n    ` : '';
  const out = compileOne(step, act, desc, locatorCode, index, options);
  return pre ? out.replace(/\n    /, `\n    ${pre}`) : out;
}

function compileOne(step, act, desc, locatorCode, index, options) {
  switch (act) {
    case 'hover':
      return `${desc}\n    await ${locatorCode}.hover();`;
    case 'upload':
      return `${desc}\n    await ${locatorCode}.setInputFiles(${JSON.stringify((step.files || []).map((f) => `files/${String(f).split('/').pop()}`))});`;
    case 'drag': {
      const to = buildPlaywrightLocatorCode({ selectorSet: step.to || {} }, options);
      return `${desc}\n    await ${locatorCode}.dragTo(${to});`;
    }
    case 'dialog':
      return `${desc}\n    // dialog answered by the handler set before the previous step`;
    case 'scrape':
      return `${desc}\n    // scrape step (scraper "${String(step.scraper || '').replace(/[\r\n"]/g, ' ')}"): run by Automation Studio, which keeps the data`;
    case 'email':
      // reading the test inbox needs Automation Studio (or your own mail helper): the value is given as VAR_<NAME>
      return `${desc}\n    // email step (${step.extract || 'code'}${step.subject ? `, subject "${String(step.subject).replace(/[\r\n]/g, ' ')}"` : ''}): read from the test inbox by Automation Studio; here from the environment\n    vars[${JSON.stringify(step.name || 'email.code')}] = process.env.${'VAR_' + String(step.name || 'email.code').toUpperCase().replace(/[^A-Z0-9]+/g, '_')} ?? '';${step.extract === 'link' && step.open !== false ? `\n    if (vars[${JSON.stringify(step.name || 'email.link')}]) await page.goto(vars[${JSON.stringify(step.name || 'email.link')}]);` : ''}`;
    case 'extract': {
      const src = step.selectorSet ? locatorCode : `page.locator('body')`;
      const pat = step.pattern ? `.match(new RegExp(${JSON.stringify(step.pattern)}, 'i'))` : '';
      return `${desc}\n    { const t = (await ${src}.innerText()).replace(/\\s+/g, ' ').trim();${step.pattern ? ` const m = t${pat}; expect(m, ${JSON.stringify(`pattern ${step.pattern}`)}).toBeTruthy(); vars[${JSON.stringify(step.name)}] = (m![1] ?? m![0]);` : ` vars[${JSON.stringify(step.name)}] = t;`} }`;
    }
    case 'goto':
    case 'navigate': {
      let targetUrl = step.url || step.value || '';
      if (targetUrl && !/^https?:\/\//i.test(targetUrl) && !targetUrl.startsWith('file://')) {
        targetUrl = 'https://' + targetUrl;
      }
      return `${desc}\n    await page.goto(${valueCode(targetUrl)}, { waitUntil: 'domcontentloaded' });`;
    }
    case 'click': {
      return `${desc}\n    await ${locatorCode}.click();`;
    }
    case 'fill': {
      if (options.fresh && options.fresh.has(String(step.value))) {
        return `${desc} (new test data each run: ${step.data?.kind || 'text'})\n    await ${locatorCode}.fill(DATA[${JSON.stringify(String(step.value))}]);`;
      }
      return `${desc}\n    await ${locatorCode}.fill(${valueCode(step.value)});${step.exportAs ? `\n    vars[${JSON.stringify(step.exportAs)}] = await ${locatorCode}.inputValue();` : ''}`;
    }
    case 'select': {
      const val = step.value ?? '';
      return `${desc}\n    await ${locatorCode}.selectOption(${JSON.stringify(val)});`;
    }
    case 'check': {
      return `${desc}\n    await ${locatorCode}.check();`;
    }
    case 'uncheck': {
      return `${desc}\n    await ${locatorCode}.uncheck();`;
    }
    case 'press': {
      const key = step.key || 'Enter';
      return `${desc}\n    await ${locatorCode}.press(${JSON.stringify(key)});`;
    }
    case 'wait': {
      const ms = step.timeout || step.ms || 1000;
      return `${desc}\n    await page.waitForTimeout(${ms});`;
    }
    case 'screenshot': {
      const shotPath = step.path || `screenshots/step-${index + 1}.png`;
      return `${desc}\n    await page.screenshot({ path: ${JSON.stringify(shotPath)} });`;
    }
    case 'assert':
    case 'assert_visible': {
      return `${desc}\n    await expect(${locatorCode}).toBeVisible();`;
    }
    case 'assert_text': {
      const text = JSON.stringify(String(step.value || ''));
      return `${desc}\n    await expect(page.getByText(${options.fresh?.size ? `T(${text})` : text}).first()).toBeVisible();`;
    }
    case 'assert_users': {
      // how many users see a text (the first user's page and the others' pages)
      const text = JSON.stringify(String(step.value || ''));
      const names = Array.isArray(step.users) && step.users.length ? step.users : null;
      const list = names ? `[${names.map((n) => (n === 'main' ? 'page' : `pages[${JSON.stringify(n)}]`)).join(', ')}]` : `[page${options.others?.length ? ', ...Object.values(pages)' : ''}]`;
      const n = 'seen.filter(Boolean).length';
      const has = (k) => step[k] != null && step[k] !== '';
      const expects = has('count') || (!has('min') && !has('max')) ? [`expect(${n}).toBe(${has('count') ? Number(step.count) : 1});`] : [has('min') ? `expect(${n}).toBeGreaterThanOrEqual(${Number(step.min)});` : '', has('max') ? `expect(${n}).toBeLessThanOrEqual(${Number(step.max)});` : ''].filter(Boolean);
      return `${desc}\n    { // ${usersExpectText(step)} of the users see it\n      const seen = await Promise.all(${list}.filter(Boolean).map((p) => p.getByText(${text}).first().isVisible()));\n      ${expects.join('\n      ')}\n    }`;
    }
    case 'assert_url': {
      return `${desc}\n    await expect(page).toHaveURL(new RegExp(${JSON.stringify(String(step.value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))}));`;
    }
    case 'decision': {
      const c = step.condition || {};
      return `${desc}\n    // Decision (${c.type || '?'} "${String(c.value ?? '').replace(/\n/g, ' ')}"): this spec follows the "yes" path; replay the flow in Opscode to run every branch.`;
    }
    case 'scroll': {
      return `${desc}\n    await page.evaluate(() => window.scrollBy(0, window.innerHeight));`;
    }
    default: {
      return `${desc}\n    // Custom action: ${act}`;
    }
  }
}

/**
 * Compiles an entire flow object or array of steps into a standalone Playwright spec file.
 */
export function compileFlowToSpec(flowInput, options = {}) {
  const flow = typeof flowInput === 'string' ? JSON.parse(flowInput) : flowInput;
  const flowName = flow.name || 'recorded-flow';
  // a given path (node ids, e.g. a branch) or the main path
  const byIdAll = new Map((flow.steps || []).map((s) => [s.id, s]));
  const steps = Array.isArray(options.path) ? options.path.map((id) => byIdAll.get(id)).filter(Boolean) : mainPath(flow);

  // Fields with a "generate" data rule get a fresh value each run (recorded value + a run tag).
  const fresh = new Map();
  for (const s of steps) {
    if (s.action === 'fill' && s.data?.mode === 'generate' && s.value != null && !/^\{\{/.test(String(s.value))) fresh.set(String(s.value), s.data.kind || 'text');
  }
  // other users of the flow (0.11.0): their steps run on their own page, in a context of their own
  const others = [...new Set(steps.map((s) => s.actor).filter((a) => a && a !== 'main' && a !== flow.role))];
  const rawCode = (s0, i) => {
    // {{totp:role.x}}: the key of the user doing the step (TOTP_<ROLE>_X)
    const who = s0.actor && s0.actor !== 'main' ? s0.actor : flow.role;
    const s = who && /\{\{totp:role\./.test(String(s0.value ?? '')) ? { ...s0, value: String(s0.value).replace(/\{\{totp:role\./g, `{{totp:${who}.`) } : s0;
    let code = compileStepToCode(s, i, { ...options, fresh, others, nextDialog: steps[i + 1]?.action === 'dialog' ? steps[i + 1] : null });
    if (s.download) code = `// downloads a file${s.download.name ? ` (${s.download.name})` : ''}; Automation Studio checks what it says${[].concat(s.download.contains || []).length ? `: ${[].concat(s.download.contains).map((x) => JSON.stringify(x)).join(', ')}` : ''}\n    ${code}`;
    return code;
  };
  const indent = (code, n) => code.split('\n').join('\n' + ' '.repeat(n));
  const codes = [];
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    // steps at the same moment (0.12.0): each user's part in parallel
    if (steps[i + 1]?.together && !s.together) {
      let j = i + 1;
      while (steps[j]?.together) j++;
      const group = steps.slice(i, j).map((x, k) => ({ x, k: i + k }));
      const lanes = [...new Set(group.map((g) => (g.x.actor && others.includes(g.x.actor) ? g.x.actor : '')))];
      const laneCode = lanes.map((who) => {
        const body = group.filter((g) => (g.x.actor && others.includes(g.x.actor) ? g.x.actor : '') === who).map((g) => rawCode(g.x, g.k).split('\n').map((l) => l.replace(/^ {4}/, '')).join('\n')).join('\n\n');
        return `(async () => { // ${who ? `as ${who}` : 'the first user'}\n${who ? `  const page = await userPage(${JSON.stringify(who)});\n` : ''}  ${indent(body, 2)}\n})()`;
      });
      codes.push(`// at the same moment: ${lanes.map((w) => w || 'the first user').join(' and ')}\n    await Promise.all([\n      ${laneCode.map((c) => indent(c, 6)).join(',\n      ')},\n    ]);`);
      i = j - 1;
      continue;
    }
    let code = rawCode(s, i);
    if (s.actor && others.includes(s.actor)) code = `{ // as ${s.actor}\n      const page = await userPage(${JSON.stringify(s.actor)});\n      ${code.split('\n').join('\n  ')}\n    }`;
    codes.push(code);
  }
  const stepCodes = codes.join('\n\n    ');
  const usesTotp = steps.some((s) => /\{\{totp:/.test(String(s.value ?? '')));
  const usersBlock = others.length
    ? `
    // Other users of this flow (${others.join(', ')}) act in a browser context of their own. Give each
    // one's sign-in as a Playwright storage state: AUTH_${others[0].toUpperCase().replace(/\W+/g, '_')}=path/to/state.json
    // (npx playwright codegen --save-storage=state.json <site>, then sign in as that user).
    const pages: Record<string, any> = {};
    const userPage = async (role: string) => pages[role] ||= await (await browser.newContext({ storageState: process.env['AUTH_' + role.toUpperCase().replace(/\\W+/g, '_')] || undefined, viewport: { width: 1280, height: 800 } })).newPage();
`
    : '';
  const dataBlock = fresh.size
    ? `
// Test data: these fields get a new value on every run, so repeated runs do not clash.
const RUN = Date.now().toString(36).slice(-5);
const fresh = (v: string, kind: string) => kind === 'email' ? v.replace(/@/, '.' + RUN + '@')
  : /\\d/.test(v) && kind !== 'text' ? v.replace(/\\d/g, () => String(Math.floor(Math.random() * 10))).replace(/^0/, '1')
  : v + ' ' + RUN;
const DATA: Record<string, string> = {
${[...fresh].map(([v, k]) => `  ${JSON.stringify(v)}: fresh(${JSON.stringify(v)}, ${JSON.stringify(k)}),`).join('\n')}
};
/** A text from the recording with the recorded test data swapped for this run's data. */
const T = (s: string) => Object.entries(DATA).reduce((a, [k, v]) => a.split(k).join(v), s);
`
    : '';

  return `import { test, expect } from '@playwright/test';${usesTotp ? `\nimport { createHmac } from 'node:crypto';` : ''}
${dataBlock}${usesTotp ? `\n// Authenticator-app codes: TOTP_<NAME> holds the key (base32, or the otpauth:// link of the QR code)\n${TOTP_TS}\n` : ''}
/**
 * Auto-generated by Opscode Automation Studio
 * Flow: ${flowName}
 * Created: ${flow.createdAt || new Date().toISOString()}
 * Steps: ${steps.length}
 */
test.describe(${JSON.stringify(flowName)}, () => {
  test(${JSON.stringify(options.testTitle || 'execute recorded journey')}, async ({ page${others.length ? ', browser' : ''} }) => {
    const vars: Record<string, string> = {};${usersBlock}
    // Set default viewport
    await page.setViewportSize({ width: 1280, height: 800 });

    ${stepCodes || '// No steps recorded'}
  });
});
`;
}

/**
 * CLI or tool handler to compile a flow.json file on disk
 */
export function compileFlowFile(flowFilePath, outSpecPath, options = {}) {
  let resolved = flowFilePath;
  if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
    resolved = path.join(resolved, 'flow.json');
  }
  const raw = fs.readFileSync(resolved, 'utf8');
  const flow = JSON.parse(raw);
  const spec = compileFlowToSpec(flow, options);

  const targetPath = outSpecPath || resolved.replace(/\.json$/i, '.spec.ts');
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, spec, 'utf8');

  return {
    ok: true,
    specFile: targetPath,
    stepCount: (flow.steps || []).length,
  };
}
