// Security checks (0.10.0): passive checks of every page a replay opens. Nothing is attacked; the
// checks read what the app sends: security headers, cookie flags, mixed http/https content, forms
// and passwords over http, secrets in URLs, version numbers the server gives away, CORS that lets
// any site read answers with the user's cookies. Findings are security issues, once per site
// (headers, cookies) or per page.
import { recordFinding, resolveFinding } from '../issues/tracker.mjs';
import { pagePattern } from '../flow/graph.mjs';

export const SECURITY_RULES = {
  'missing-csp': { severity: 'medium', scope: 'site', title: 'No Content-Security-Policy', hint: 'Send a Content-Security-Policy header: it limits where scripts may come from, so an injected script does not run.' },
  'missing-frame-protection': { severity: 'medium', scope: 'site', title: 'Pages can be shown inside another site (clickjacking)', hint: 'Send X-Frame-Options: DENY (or SAMEORIGIN) or a CSP frame-ancestors rule.' },
  'missing-nosniff': { severity: 'low', scope: 'site', title: 'No X-Content-Type-Options: nosniff', hint: 'Send X-Content-Type-Options: nosniff so browsers do not guess file types.' },
  'missing-hsts': { severity: 'medium', scope: 'site', title: 'No Strict-Transport-Security on HTTPS', hint: 'Send Strict-Transport-Security (e.g. max-age=31536000; includeSubDomains) so browsers always use HTTPS.' },
  'missing-referrer-policy': { severity: 'low', scope: 'site', title: 'No Referrer-Policy', hint: 'Send Referrer-Policy: strict-origin-when-cross-origin (or stricter) so full URLs do not leak to other sites.' },
  'server-version': { severity: 'low', scope: 'site', title: 'The server tells its software and version', hint: 'Remove the version from the Server header and drop X-Powered-By: it helps attackers pick known bugs.' },
  'cookie-not-secure': { severity: 'high', scope: 'site', title: 'A cookie is sent over plain HTTP too (no Secure flag)', hint: 'Set the Secure flag on every cookie of an HTTPS site.' },
  'cookie-not-httponly': { severity: 'medium', scope: 'site', title: 'A sign-in cookie can be read by scripts (no HttpOnly)', hint: 'Set HttpOnly on session and token cookies so an injected script cannot steal them.' },
  'cookie-samesite-none': { severity: 'low', scope: 'site', title: 'A cookie is sent with requests from any site (SameSite=None)', hint: 'Use SameSite=Lax or Strict unless the cookie must work inside other sites.' },
  'mixed-content': { severity: 'high', scope: 'page', title: 'An HTTPS page loads files over plain HTTP', hint: 'Load every script, style, image and call over HTTPS.' },
  'insecure-form': { severity: 'high', scope: 'page', title: 'A form or password is sent over plain HTTP', hint: 'Serve the page and post the form over HTTPS.' },
  'secret-in-url': { severity: 'high', scope: 'page', title: 'A password or token is in the address (URL)', hint: 'Send secrets in the request body or a header: addresses end up in logs, history and the Referer header.' },
  'cors-any-origin': { severity: 'high', scope: 'site', title: 'Any website may read API answers with the user\'s cookies (CORS)', hint: 'Do not answer Access-Control-Allow-Origin with any origin while allowing credentials: list the sites that may call the API.' },
};

const SECRET_PARAM = /^(password|passwd|pwd|pass|token|access_token|refresh_token|id_token|secret|client_secret|api_?key|apikey|session|sessionid|sid|auth|jwt)$/i;
const SESSION_COOKIE = /sess|sid|token|auth|jwt|login|remember/i;

export function isLocal(u) {
  try { return /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|.+\.localhost|.+\.test)$/i.test(new URL(u).hostname); } catch { return false; }
}

/** Header rules for a page's own (document) response. headers: lower-case names. */
export function headerFindings(url, headers, { metaCsp = false } = {}) {
  const out = [];
  const h = (n) => headers[n];
  const https = String(url).startsWith('https:');
  const csp = h('content-security-policy') || '';
  if (!csp && !metaCsp) out.push({ rule: 'missing-csp', detail: 'no Content-Security-Policy header' });
  if (!h('x-frame-options') && !/frame-ancestors/i.test(csp)) out.push({ rule: 'missing-frame-protection', detail: 'no X-Frame-Options and no frame-ancestors' });
  if (!/nosniff/i.test(h('x-content-type-options') || '')) out.push({ rule: 'missing-nosniff', detail: 'no X-Content-Type-Options: nosniff' });
  if (https && !h('strict-transport-security')) out.push({ rule: 'missing-hsts', detail: 'no Strict-Transport-Security' });
  if (!h('referrer-policy')) out.push({ rule: 'missing-referrer-policy', detail: 'no Referrer-Policy' });
  const server = h('server') || '';
  if (/\d/.test(server) || h('x-powered-by')) out.push({ rule: 'server-version', detail: [server && /\d/.test(server) ? `Server: ${server}` : '', h('x-powered-by') ? `X-Powered-By: ${h('x-powered-by')}` : ''].filter(Boolean).join(', ') });
  return out;
}

/** Cookie rules (Playwright cookies of the site). */
export function cookieFindings(url, cookies) {
  const out = [];
  const https = String(url).startsWith('https:');
  for (const c of cookies) {
    if (https && !c.secure) out.push({ rule: 'cookie-not-secure', detail: `cookie "${c.name}" has no Secure flag` });
    if (SESSION_COOKIE.test(c.name) && !c.httpOnly) out.push({ rule: 'cookie-not-httponly', detail: `cookie "${c.name}" has no HttpOnly flag` });
    if (c.sameSite === 'None') out.push({ rule: 'cookie-samesite-none', detail: `cookie "${c.name}" is SameSite=None` });
  }
  return out;
}

/** Rules about the page itself (from inPageFacts). */
export function pageFindings(url, facts) {
  const out = [];
  const https = String(url).startsWith('https:');
  if (https && facts.httpResources?.length) out.push({ rule: 'mixed-content', detail: `loads ${facts.httpResources.slice(0, 3).join(', ')}${facts.httpResources.length > 3 ? ` +${facts.httpResources.length - 3}` : ''}` });
  if (https && facts.httpForms?.length) out.push({ rule: 'insecure-form', detail: `a form posts to ${facts.httpForms[0]}` });
  if (!https && !isLocal(url) && facts.passwordFields) out.push({ rule: 'insecure-form', detail: 'a password field on an HTTP page' });
  try {
    const bad = [...new URL(url).searchParams.keys()].filter((k) => SECRET_PARAM.test(k));
    if (bad.length) out.push({ rule: 'secret-in-url', detail: `the address has ${bad.join(', ')}` });
  } catch {}
  return out;
}

/** CORS rule for an API answer: any origin (or the caller's, reflected) together with credentials. */
export function corsFinding(headers, sentOrigin) {
  const acao = headers['access-control-allow-origin'];
  const creds = /true/i.test(headers['access-control-allow-credentials'] || '');
  if (!acao || !creds) return null;
  if (acao === '*' || (sentOrigin && acao === sentOrigin && /evil|example\.invalid/.test(sentOrigin))) return { rule: 'cors-any-origin', detail: `Access-Control-Allow-Origin: ${acao} with credentials` };
  return null;
}

/** Facts read in the page: http resources and forms, password fields, a CSP meta tag. */
export async function inPageFacts(page) {
  return page.evaluate(() => {
    const res = performance.getEntriesByType('resource').map((e) => e.name).filter((n) => n.startsWith('http:'));
    const forms = [...document.forms].map((f) => f.action).filter((a) => String(a).startsWith('http:'));
    return {
      httpResources: [...new Set(res)].slice(0, 20),
      httpForms: [...new Set(forms)].slice(0, 5),
      passwordFields: document.querySelectorAll('input[type=password]').length,
      metaCsp: !!document.querySelector('meta[http-equiv="Content-Security-Policy" i]'),
    };
  }).catch(() => ({ httpResources: [], httpForms: [], passwordFields: 0, metaCsp: false }));
}

/**
 * One per run (like the screenshot / accessibility checker): attach() listens to the page's own
 * answers, afterStep() checks a page the step opened, finish() the last one. summary() for the run.
 */
export function createSecurityChecker({ cwd, flow, runId, runDir, options = {} }) {
  const on = options.security === true || options.security === 'on' || (options.security == null && flow.security);
  const findings = [];
  const docs = new Map(); // url → headers of the document answer
  const apis = [];
  const issues = { opened: [], reopened: [], updated: [], closed: [] };
  const checkedSites = new Set();
  const checkedPages = new Set();
  const seenRules = new Map(); // scopeKey → Set(rule)
  const pages = new Set();
  const onResponse = async (resp) => {
    try {
      const type = resp.request().resourceType();
      if (type === 'document') docs.set(resp.url(), await resp.allHeaders());
      else if ((type === 'fetch' || type === 'xhr') && apis.length < 200) apis.push({ url: resp.url(), headers: await resp.allHeaders() });
    } catch {}
  };
  const record = (f, scope, scopeKey, nodeId, label, pageUrl) => {
    const rule = SECURITY_RULES[f.rule];
    const set = seenRules.get(scopeKey) || new Set();
    if (set.has(f.rule)) return;
    set.add(f.rule);
    seenRules.set(scopeKey, set);
    findings.push({ ...f, scope: scopeKey, severity: rule.severity, nodeId, page: pageUrl });
    const r = recordFinding(cwd, flow, {
      nodeId: scope === 'site' ? 'site' : nodeId, label: scope === 'site' ? scopeKey : label, action: 'security', category: 'security', key: `${f.rule}:${scopeKey}`, severity: rule.severity,
      title: `${rule.title} (${scopeKey})`.slice(0, 180), hint: rule.hint, error: f.detail, pageUrl, runId, runDir,
      reproduce: `automation_security { flow: "${flow.name}" }`,
    });
    (r.opened ? issues.opened : r.reopened ? issues.reopened : issues.updated).push(r.id);
  };
  const resolveAll = (scope, scopeKey, nodeId, found) => {
    for (const [id, rule] of Object.entries(SECURITY_RULES)) {
      if (rule.scope !== scope || found.has(id)) continue;
      const closed = resolveFinding(cwd, flow.id || flow.name, scope === 'site' ? 'site' : nodeId, 'security', `${id}:${scopeKey}`, runId);
      if (closed) { /* a fixed issue verified (or an open one passing): nothing to report */ }
    }
  };
  async function check(page, nodeId, label) {
    if (!on || !page || typeof page.url !== 'function') return;
    const url = page.url();
    if (!/^https?:/.test(url)) return;
    let origin;
    try { origin = new URL(url).origin; } catch { return; }
    const facts = await inPageFacts(page);
    // the site: headers of a document answer and cookies, once per run
    if (!checkedSites.has(origin)) {
      const headers = docs.get(url) || [...docs.entries()].find(([u]) => u.startsWith(origin))?.[1];
      if (headers) {
        checkedSites.add(origin);
        const found = [...headerFindings(url, headers, { metaCsp: facts.metaCsp })];
        try { found.push(...cookieFindings(url, await page.context().cookies(url))); } catch {}
        for (const a of apis.filter((x) => x.url.startsWith(origin))) { const c = corsFinding(a.headers); if (c) { found.push(c); break; } }
        for (const f of found) record(f, 'site', origin, nodeId, label, url);
        resolveAll('site', origin, nodeId, new Set(found.map((f) => f.rule)));
      }
    }
    const key = pagePattern(url);
    if (!checkedPages.has(key)) {
      checkedPages.add(key);
      const found = pageFindings(url, facts);
      for (const f of found) record(f, 'page', key.replace(/^[^/]+/, '') || '/', nodeId, label, url);
      resolveAll('page', key.replace(/^[^/]+/, '') || '/', nodeId, new Set(found.map((f) => f.rule)));
    }
  }
  return {
    on,
    // every page of the run (the other users' pages too, 0.11.0)
    attach(p) {
      if (!on || !p || typeof p.on !== 'function' || pages.has(p)) return;
      pages.add(p);
      p.on('response', onResponse);
    },
    detach() {
      for (const p of pages) if (typeof p.off === 'function') p.off('response', onResponse);
      pages.clear();
    },
    async afterStep(p, step, { changedPage }) {
      if (on && changedPage) await check(p, step.id, step.label).catch(() => {});
    },
    async finish(p, lastNode) {
      if (on) await check(p, lastNode?.id || 'end', lastNode?.label || 'end').catch(() => {});
    },
    summary() {
      return on ? { security: { sites: [...checkedSites], pages: [...checkedPages].length, findings }, securityIssues: issues } : {};
    },
  };
}
