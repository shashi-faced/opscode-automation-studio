// 0.5.0 tools: self-healing suggestions, environments, user roles and access checks, and editing a
// flow's steps. runTool in tools.mjs hands these names here.
import fs from 'node:fs';
import path from 'node:path';
import { getBrowserSession, closeSession } from './cdp/session.mjs';
import { compileFlowFile } from './runner/compiler.mjs';
import { ensureFlowGraph, summarizeFlowGraph } from './flow/graph.mjs';
import { editFlow, EDITABLE_ACTIONS } from './flow/edit.mjs';
import { listHeals, decideHeals } from './runner/heal.mjs';
import { readEnvConfig, saveEnvConfig, normalizeBaseUrl, resolveEnv, flowOrigin } from './env/environments.mjs';
import { prepareRole, forgetRoleState, accessCheck } from './env/roles.mjs';
import { readSecrets, mergeSecrets } from './flow/secrets.mjs';
import { parseTotpSecret, totpCode } from './data/totp.mjs';
import { recordFinding, resolveFinding } from './issues/tracker.mjs';
import { loadProject, saveProject } from './graph/project.mjs';

export const STUDIO_TOOL_DEFS = [
  {
    name: 'automation_heals',
    description: 'Self-healing suggestions: steps whose element was not found by its saved selectors (the page changed) but was found again by what it looked like when recorded (role, text, label, name, placeholder, type, nearby heading). Each shows the old and new target, how sure the match is, and how often it was seen. Accept the right ones (automation_heal_apply) so the flow uses the new target; reject wrong ones so they are never used again.',
    parameters: {
      type: 'object',
      properties: {
        flow: { type: 'string', description: 'Only this flow (id or name)' },
        status: { type: 'string', enum: ['pending', 'accepted', 'rejected', 'superseded', 'all'], description: 'Default pending' },
      },
      required: [],
    },
  },
  {
    name: 'automation_heal_apply',
    description: 'Accept or reject self-healing suggestions. Accept writes the new target into the flow\'s step (the old one is kept in the step\'s selectorHistory) and recompiles its spec; reject marks the match as the wrong element: later runs fail at that step instead of using it.',
    parameters: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: { type: 'string' }, description: 'Suggestion ids (HEAL-0001, ...)' },
        flow: { type: 'string', description: 'With all: every pending suggestion of this flow' },
        all: { type: 'boolean', description: 'Every pending suggestion (of "flow", if given)' },
        action: { type: 'string', enum: ['accept', 'reject'], description: 'Default accept' },
      },
      required: [],
    },
  },
  {
    name: 'automation_environments',
    description: 'The environments flows run on (dev, staging, a prod-like copy): each has a base URL, and optional variables. Running a flow on an environment moves the recorded site\'s URLs to its base URL; its secrets come from automation/.secrets.<env>.json over automation/.secrets.json. Without "action" it lists them.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'set', 'remove', 'default'], description: 'list (default), set (add or change), remove, default (make it the default)' },
        name: { type: 'string', description: 'Environment name, e.g. "local", "staging"' },
        baseUrl: { type: 'string', description: 'With set: e.g. https://staging.example.com' },
        vars: { type: 'object', description: 'With set: variables for runs on it ({{var:name}})' },
      },
      required: [],
    },
  },
  {
    name: 'automation_roles',
    description: 'User roles flows run as (admin, staff, customer, ...). A role signs in with a sign-in flow, which can serve every role: set signIn and the role\'s vars (e.g. { "role.email": "admin@acme.io" }); the flow\'s email field then uses {{var:role.email}} and its password {{secret:role.password}}, read from the "<role>.password" secret in automation/.secrets.json (the user adds it; never pass passwords here). The signed-in state is saved and reused for maxAgeHours. allow/deny list paths the role may or may not open (automation_access_check). "assign" sets a flow\'s default role.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'set', 'remove', 'assign', 'signin', 'forget', 'code'], description: 'list (default); set (add/change a role); remove; assign (flow\'s default role, empty role clears); signin (sign in now to check it works); forget (drop the saved sign-in); code (the role\'s authenticator code now, to compare with the user\'s authenticator app)' },
        role: { type: 'string', description: 'Role name' },
        signIn: { type: 'string', description: 'With set: the sign-in flow (id or name)' },
        vars: { type: 'object', description: 'With set: variables the sign-in flow uses, e.g. { "role.email": "admin@acme.io" }' },
        allow: { type: 'array', items: { type: 'string' }, description: 'With set: paths the role may open ("/admin", "/reports/*")' },
        deny: { type: 'array', items: { type: 'string' }, description: 'With set: paths the role must not open' },
        maxAgeHours: { type: 'number', description: 'With set: reuse a sign-in this long (default 8)' },
        totp: { type: 'string', description: 'With set: the role\'s authenticator key for two-step sign-in (the base32 key the site shows under the QR code, or the otpauth:// link), saved as the secret "<role>.totp"; its sign-in flow then types {{totp:role.totp}}. Only from the app\'s Envs & roles panel or when the user gives it for this; never guess one.' },
        flow: { type: 'string', description: 'With assign: the flow' },
        env: { type: 'string', description: 'With signin/forget: the environment' },
      },
      required: [],
    },
  },
  {
    name: 'automation_access_check',
    description: 'Open pages as each role (and signed out, "guest") and check who can open what: a page is blocked when the server answers 401/403, sends the user to a sign-in page, or says access is denied. Compared with the roles\' allow/deny lists: a role that opens a page it is denied is a high issue (access-control); a role blocked from a page it is allowed is a medium issue. Returns a role × page table.',
    parameters: {
      type: 'object',
      properties: {
        roles: { type: 'array', items: { type: 'string' }, description: 'Default every role plus guest' },
        pages: { type: 'array', items: { type: 'string' }, description: 'Paths to open; default the roles\' allow/deny paths' },
        env: { type: 'string', description: 'Environment (default the default one, else the recorded site)' },
        freshSignIn: { type: 'boolean', description: 'Sign in again instead of reusing saved sign-ins' },
      },
      required: [],
    },
  },
  {
    name: 'automation_flow_edit',
    description: 'Edit a saved flow\'s steps without recording it again. Edits run in order: { op: "insert", after | before: node, branch?: "yes"|"no" (after a decision), step: { action, target, value, url, label, key, condition, ... } }; { op: "update", node, changes: { label, value, target, url, key, timeout, ... } }; { op: "delete", node, keep?: "yes"|"no" (deleting a decision) }; { op: "move", node, after | before: node }. A target is "label=Email", "text=Save", "placeholder=Search", "testid=save", "role=button[name=Save]", a CSS selector, or { role, name }. Actions: ' + EDITABLE_ACTIONS.join(', ') + '. To record the steps after a node again, use automation_record_start with branchOf { flow, node, replace: true }.',
    parameters: {
      type: 'object',
      properties: {
        flow: { type: 'string', description: 'Flow ID, name or path to flow.json' },
        edits: { type: 'array', items: { type: 'object' }, description: 'The edits, in order' },
        op: { type: 'string', description: 'A single edit instead of "edits": insert, update, delete or move (with its fields at the top level)' },
        node: { type: 'string' },
        after: { type: 'string' },
        before: { type: 'string' },
        branch: { type: 'string' },
        keep: { type: 'string' },
        step: { type: 'object' },
        changes: { type: 'object' },
      },
      required: ['flow'],
    },
  },
];

export const STUDIO_TOOL_NAMES = new Set(STUDIO_TOOL_DEFS.map((t) => t.name));

export async function runStudioTool(name, params, cwd, ctx) {
  try {
    switch (name) {
      case 'automation_heals': return heals(params, cwd);
      case 'automation_heal_apply': return healApply(params, cwd, ctx);
      case 'automation_environments': return environments(params, cwd);
      case 'automation_roles': return roles(params, cwd, ctx);
      case 'automation_access_check': return access(params, cwd, ctx);
      case 'automation_flow_edit': return flowEdit(params, cwd, ctx);
      default: return { ok: false, text: `Unknown tool "${name}".` };
    }
  } catch (e) {
    return { ok: false, text: e.message };
  }
}

// ---- Self-healing --------------------------------------------------------------------------------

function heals(params, cwd) {
  const list = listHeals(cwd, { status: params.status || 'pending', flow: params.flow });
  if (!list.length) return { ok: true, text: `No ${params.status && params.status !== 'all' ? params.status : 'pending'} self-healing suggestions${params.flow ? ` for "${params.flow}"` : ''}.`, data: { heals: [] } };
  const lines = list.map((h) => `${h.id} [${h.status}] ${h.flow.name} › ${h.nodeId} "${h.label}": ${h.from} → ${h.toText} (sure ${Math.round((h.confidence || 0) * 100)}%, by ${(h.matchedOn || []).join(', ') || h.strategy}; seen ${h.count}×, last ${h.lastRunId})`);
  return { ok: true, text: `${list.length} suggestion(s):\n${lines.join('\n')}\n\nAccept the right ones with automation_heal_apply; reject a wrong element.`, data: { heals: list } };
}

function healApply(params, cwd, ctx) {
  const action = params.action === 'reject' ? 'reject' : 'accept';
  let ids = Array.isArray(params.ids) ? params.ids : params.id ? [params.id] : [];
  if (!ids.length && params.all) ids = listHeals(cwd, { status: 'pending', flow: params.flow }).map((h) => h.id);
  if (!ids.length) return { ok: false, text: 'Give "ids" (HEAL-0001, ...) or "all" (with "flow" for one flow).' };
  const { done, errors } = decideHeals(cwd, ids, action, { resolveFlowPath: ctx.resolveFlowPath });
  const verb = action === 'accept' ? 'Accepted (the flow now uses the new target)' : 'Rejected (later runs fail at the step instead)';
  return {
    ok: errors.length === 0,
    text: `${done.length ? `${verb}: ${done.map((h) => `${h.id} ${h.flow.name} › ${h.nodeId} → ${h.toText}`).join('; ')}.` : 'Nothing changed.'}${errors.length ? `\nNot done: ${errors.join('; ')}` : ''}`,
    data: { done: done.map((h) => ({ id: h.id, status: h.status, flow: h.flow, nodeId: h.nodeId })), errors },
  };
}

// ---- Environments ----------------------------------------------------------------------------------

function envList(cfg) {
  const names = Object.keys(cfg.environments);
  return names.length ? names.map((n) => `- ${n}${cfg.default === n ? ' (default)' : ''}: ${cfg.environments[n].baseUrl || '(recorded URLs)'}${Object.keys(cfg.environments[n].vars || {}).length ? `, vars ${Object.keys(cfg.environments[n].vars).join(', ')}` : ''}`).join('\n') : '(none: flows run on the URLs they were recorded on)';
}

function environments(params, cwd) {
  const cfg = readEnvConfig(cwd);
  const action = params.action || 'list';
  if (action === 'list') return { ok: true, text: `Environments:\n${envList(cfg)}`, data: cfg };
  const name = String(params.name || '').trim();
  if (!name) return { ok: false, text: 'Give "name".' };
  if (action === 'set') {
    const prev = cfg.environments[name] || {};
    const env = { ...prev };
    if (params.baseUrl !== undefined) env.baseUrl = params.baseUrl ? normalizeBaseUrl(params.baseUrl) : null;
    if (params.vars) env.vars = { ...(prev.vars || {}), ...params.vars };
    if (!env.baseUrl) return { ok: false, text: 'An environment needs a baseUrl.' };
    cfg.environments[name] = env;
    if (!cfg.default) cfg.default = name;
    saveEnvConfig(cwd, cfg);
    return { ok: true, text: `Saved environment "${name}" (${env.baseUrl}).${cfg.default === name ? ' It is the default.' : ''}\nSecrets for it go in automation/.secrets.${name}.json (same names as automation/.secrets.json).\n${envList(cfg)}`, data: cfg };
  }
  if (!cfg.environments[name]) return { ok: false, text: `No environment "${name}".\n${envList(cfg)}` };
  if (action === 'remove') {
    delete cfg.environments[name];
    if (cfg.default === name) cfg.default = Object.keys(cfg.environments)[0] || null;
    saveEnvConfig(cwd, cfg);
    return { ok: true, text: `Removed "${name}".\n${envList(cfg)}`, data: cfg };
  }
  if (action === 'default') {
    cfg.default = name;
    saveEnvConfig(cwd, cfg);
    return { ok: true, text: `"${name}" is now the default environment.\n${envList(cfg)}`, data: cfg };
  }
  return { ok: false, text: `Unknown action "${action}".` };
}

// ---- Roles -------------------------------------------------------------------------------------------

function roleList(cfg) {
  const names = Object.keys(cfg.roles);
  return names.length ? names.map((n) => {
    const r = cfg.roles[n];
    return `- ${n}: sign in with "${r.signIn || '?'}"${Object.keys(r.vars || {}).length ? ` (${Object.entries(r.vars).map(([k, v]) => `${k}=${v}`).join(', ')})` : ''}${r.allow?.length ? `; allow ${r.allow.join(', ')}` : ''}${r.deny?.length ? `; deny ${r.deny.join(', ')}` : ''}`;
  }).join('\n') : '(none)';
}

/**
 * Let one sign-in flow serve every role: its email/username field reads {{var:role.email}} and its
 * password {{secret:role.password}}. The recorded password is copied to "<role>.password" for the
 * role whose email was recorded. Returns what changed.
 */
function parameterizeSignIn(cwd, flowFile, role, roleVars) {
  const flow = ensureFlowGraph(JSON.parse(fs.readFileSync(flowFile, 'utf8')));
  const fills = flow.steps.filter((s) => s.action === 'fill');
  const pw = fills.find((s) => s.sensitive || /\{\{secret:/.test(String(s.value || '')) || s.selectorSet?.domContext?.inputType === 'password');
  const user = fills.find((s) => s !== pw && (s.selectorSet?.domContext?.inputType === 'email' || /e-?mail|user|login/i.test(`${s.fieldName || ''} ${s.label || ''} ${s.selectorSet?.domContext?.name || ''}`)));
  const changed = [];
  const secrets = readSecrets(cwd);
  if (user && !(user.data?.mode === 'var')) {
    const recorded = user.value;
    user.recordedValue = recorded;
    user.data = { mode: 'var', name: 'role.email', why: 'the role\'s user (automation_roles)', source: 'user' };
    changed.push(`${user.id} "${user.fieldName || user.label}" uses {{var:role.email}}`);
    if (pw && roleVars?.['role.email'] && String(roleVars['role.email']).toLowerCase() === String(recorded || '').toLowerCase()) {
      const key = /\{\{secret:([^}]+)\}\}/.exec(String(pw.value || ''))?.[1];
      if (key && secrets[key] && !secrets[`${role}.password`]) {
        mergeSecrets(cwd, { [`${role}.password`]: secrets[key] });
        changed.push(`the recorded password is saved as "${role}.password"`);
      }
    }
  }
  // two-step sign-in: the code field types the role's authenticator code ({{totp:role.totp}})
  const roleKey = readSecrets(cwd)[`${role}.totp`];
  const codeField = fills.find((s) => s !== pw && s !== user && (/^\{\{totp:/.test(String(s.value || '')) || (roleKey && /otp|code|2fa|two.?(factor|step)|authenticat|verif|one.?time|token|mfa/i.test(`${s.fieldName || ''} ${s.label || ''} ${s.selectorSet?.domContext?.name || ''} ${s.selectorSet?.domContext?.placeholder || ''}`) && (/^\d{6,8}$/.test(String(s.value || '')) || /^\{\{secret:[^}]+\}\}$/.test(String(s.value || ''))))));
  if (codeField && codeField.value !== '{{totp:role.totp}}') {
    const own = /^\{\{totp:([^}]+)\}\}$/.exec(String(codeField.value || ''))?.[1];
    if (own && own !== 'role.totp' && secrets[own] && !secrets[`${role}.totp`] && roleVars?.['role.email'] && String(roleVars['role.email']).toLowerCase() === String(user?.recordedValue || user?.value || '').toLowerCase()) mergeSecrets(cwd, { [`${role}.totp`]: secrets[own] });
    codeField.recordedValue = codeField.value;
    codeField.value = '{{totp:role.totp}}';
    delete codeField.sensitive;
    codeField.data = { mode: 'fixed', why: 'authenticator code, made from the role\'s key on every run', source: 'user' };
    changed.push(`${codeField.id} "${codeField.fieldName || codeField.label}" types the role's authenticator code ({{totp:role.totp}})`);
  }
  if (pw && !/\{\{secret:role\.password\}\}/.test(String(pw.value || ''))) {
    pw.recordedValue = pw.value;
    pw.value = '{{secret:role.password}}';
    changed.push(`${pw.id} "${pw.fieldName || pw.label}" uses {{secret:role.password}}`);
  }
  if (changed.length) {
    flow.updatedAt = new Date().toISOString();
    fs.writeFileSync(flowFile, JSON.stringify(flow, null, 2), 'utf8');
    try { compileFlowFile(flowFile, undefined, { withFallbacks: true }); } catch {}
  }
  return changed;
}

async function roles(params, cwd, ctx) {
  const cfg = readEnvConfig(cwd);
  const action = params.action || 'list';
  if (action === 'list') {
    const assigned = [];
    try {
      for (const f of loadProject(cwd).features) for (const fl of f.flows || []) {
        try { const j = JSON.parse(fs.readFileSync(path.resolve(cwd, fl.flowPath), 'utf8')); if (j.role) assigned.push(`${fl.name} → ${j.role}`); } catch {}
      }
    } catch {}
    return { ok: true, text: `Roles:\n${roleList(cfg)}${assigned.length ? `\nFlows with a role: ${assigned.join(', ')}` : ''}`, data: { roles: cfg.roles, assigned } };
  }
  const role = String(params.role || '').trim();
  if (action === 'assign') {
    const fp = ctx.resolveFlowPath(cwd, params.flow);
    if (!fp) return { ok: false, text: `Flow not found: ${params.flow}` };
    if (role && !cfg.roles[role] && role !== 'guest') return { ok: false, text: `No role "${role}".\n${roleList(cfg)}` };
    const flow = JSON.parse(fs.readFileSync(fp, 'utf8'));
    if (role) flow.role = role; else delete flow.role;
    fs.writeFileSync(fp, JSON.stringify(flow, null, 2), 'utf8');
    return { ok: true, text: role ? `"${flow.name}" now runs as ${role}.` : `"${flow.name}" has no role now.` };
  }
  if (!role) return { ok: false, text: 'Give "role".' };
  if (action === 'set') {
    const prev = cfg.roles[role] || {};
    const r = { ...prev };
    if (params.signIn !== undefined) r.signIn = params.signIn || null;
    if (params.vars) r.vars = { ...(prev.vars || {}), ...params.vars };
    if (params.allow) r.allow = params.allow;
    if (params.deny) r.deny = params.deny;
    if (params.maxAgeHours) r.maxAgeHours = Number(params.maxAgeHours);
    let notes = [];
    let codeNow = null;
    if (params.totp) {
      try { codeNow = totpCode(params.totp); } catch (e) { return { ok: false, text: `That authenticator key does not work: ${e.message}. Give the base32 key the site shows under the QR code ("Can't scan it?"), or the otpauth:// link.` }; }
      mergeSecrets(cwd, { [`${role}.totp`]: String(params.totp).trim() });
      r.twoStep = true; // only a flag for the app (the key itself is a secret)
      notes.push(`authenticator key saved as the secret "${role}.totp" (code now ${codeNow.code}: the user's authenticator app should show the same)`);
    }
    if (r.signIn) {
      const fp = ctx.resolveFlowPath(cwd, r.signIn);
      if (!fp) return { ok: false, text: `Sign-in flow not found: ${r.signIn}` };
      notes = [...notes, ...parameterizeSignIn(cwd, fp, role, r.vars)];
    }
    cfg.roles[role] = r;
    saveEnvConfig(cwd, cfg);
    const hasPw = !!readSecrets(cwd)[`${role}.password`];
    return {
      ok: true,
      text: `Saved role "${role}".${notes.length ? `\nSign-in flow: ${notes.join('; ')}.` : ''}${!hasPw && r.signIn ? `\nAdd its password to automation/.secrets.json as "${role}.password" (or .secrets.<env>.json per environment) before running as ${role}.` : ''}\n${roleList(cfg)}`,
      data: { role: r, needsPassword: !hasPw && !!r.signIn, totp: codeNow ? { code: codeNow.code, secondsLeft: codeNow.secondsLeft } : undefined },
    };
  }
  if (action === 'remove') {
    if (!cfg.roles[role]) return { ok: false, text: `No role "${role}".` };
    delete cfg.roles[role];
    saveEnvConfig(cwd, cfg);
    return { ok: true, text: `Removed role "${role}".\n${roleList(cfg)}` };
  }
  if (action === 'code') {
    const key = readSecrets(cwd)[`${role}.totp`];
    if (!key) return { ok: false, text: `No authenticator key for ${role}: add it in Envs & roles (or automation_roles { action: "set", role, totp }).` };
    try {
      const c = totpCode(key);
      return { ok: true, text: `${role}'s authenticator code now: ${c.code} (for ${c.secondsLeft} s more${c.issuer ? `; ${c.issuer}${c.account ? ` ${c.account}` : ''}` : ''}). The user's authenticator app should show the same code.`, data: { code: c.code, secondsLeft: c.secondsLeft, issuer: c.issuer, account: c.account } };
    } catch (e) {
      return { ok: false, text: `The saved authenticator key of ${role} does not work: ${e.message}` };
    }
  }
  if (action === 'forget') {
    const env = resolveEnv(cwd, params.env || null);
    const gone = forgetRoleState(cwd, env?.name, role);
    return { ok: true, text: gone ? `Dropped the saved sign-in of ${role}; the next run signs in again.` : `No saved sign-in for ${role}.` };
  }
  if (action === 'signin') {
    const env = resolveEnv(cwd, params.env || null);
    let origin = env?.baseUrl || null;
    if (!origin) {
      const fp = cfg.roles[role]?.signIn && ctx.resolveFlowPath(cwd, cfg.roles[role].signIn);
      if (fp) origin = flowOrigin(JSON.parse(fs.readFileSync(fp, 'utf8')));
    }
    const session = await getBrowserSession({ headless: false });
    try {
      const r = await prepareRole(session, cwd, { role, env, origin, fresh: true, resolveFlowPath: ctx.resolveFlowPath });
      return r.ok ? { ok: true, text: `Signed in as ${role}${env ? ` on ${env.name}` : ''}; the sign-in is saved for later runs.`, data: r } : { ok: false, text: r.error, data: r };
    } finally {
      if (!session.isCdp) await closeSession(session);
    }
  }
  return { ok: false, text: `Unknown action "${action}".` };
}

async function access(params, cwd, ctx) {
  const env = resolveEnv(cwd, params.env || null);
  let baseOrigin = null;
  try {
    const p = loadProject(cwd);
    if (p.baseUrl) baseOrigin = new URL(p.baseUrl).origin;
  } catch {}
  const session = await getBrowserSession({ headless: false });
  let res;
  try {
    res = await accessCheck(session, cwd, { roles: params.roles, pages: params.pages, env, baseOrigin, resolveFlowPath: ctx.resolveFlowPath, fresh: !!params.freshSignIn });
  } finally {
    if (!session.isCdp) await closeSession(session);
  }
  const pseudo = { id: 'access-control', name: 'Access control', feature: null };
  const runId = `access-${Date.now()}`;
  const issues = [];
  for (const r of res.rows) {
    const key = `${env?.name || 'default'}:${r.path}`;
    if (r.problem) {
      const denied = r.expected === 'deny';
      const f = recordFinding(cwd, pseudo, {
        nodeId: r.role,
        label: `${r.role} on ${r.path}`,
        action: 'access',
        category: 'access-control',
        key,
        severity: denied ? 'high' : 'medium',
        title: denied ? `${r.role} can open ${r.path} (should be denied)` : `${r.role} cannot open ${r.path} (should be allowed)`,
        hint: denied ? 'The page must check the user\'s role on the server and answer 403 or send to sign-in.' : `Blocked: ${r.why}. Check the role's permissions, or the allow list.`,
        error: `${r.role} → ${r.path}: ${r.verdict} (${r.why}); expected ${r.expected}`,
        pageUrl: r.finalUrl,
        runId,
        reproduce: `automation_access_check { roles: ["${r.role}"], pages: ["${r.path}"]${env ? `, env: "${env.name}"` : ''} }`,
      });
      issues.push({ ...f, role: r.role, path: r.path });
      r.issue = f.id;
    } else if (r.expected) {
      resolveFinding(cwd, pseudo.id, r.role, 'access-control', key, runId);
    }
  }
  const mark = (r) => `${r.verdict === 'allowed' ? 'open' : r.verdict}${r.expected ? ` (should be ${r.expected === 'deny' ? 'blocked' : 'open'})` : ''}${r.problem ? ' ✗' : ''}`;
  const table = res.paths.map((p) => `${p}: ${res.roles.map((ro) => `${ro} ${mark(res.rows.find((x) => x.role === ro && x.path === p) || { verdict: '?' })}`).join(' | ')}`);
  return {
    ok: res.problems.length === 0,
    text: `Access check${env ? ` on ${env.name}` : ''}: ${res.rows.length} page opens, ${res.problems.length} problem(s).\n${table.join('\n')}${issues.length ? `\nIssues: ${issues.map((i) => `${i.id} ${i.role} ${i.path}${i.reopened ? ' (regression)' : ''}`).join(', ')}` : ''}`,
    data: { ...res, issues, env: env?.name || null },
  };
}

// ---- Flow editing --------------------------------------------------------------------------------------

function flowEdit(params, cwd, ctx) {
  const fp = ctx.resolveFlowPath(cwd, params.flow);
  if (!fp) return { ok: false, text: `Flow not found: ${params.flow}` };
  const edits = Array.isArray(params.edits) && params.edits.length ? params.edits : params.op ? [{ op: params.op, node: params.node, after: params.after, before: params.before, branch: params.branch, keep: params.keep, step: params.step, changes: params.changes }] : [];
  if (!edits.length) return { ok: false, text: 'Give "edits" (a list) or one edit with "op".' };
  let flow = ensureFlowGraph(JSON.parse(fs.readFileSync(fp, 'utf8')));
  const messages = [];
  const touched = [];
  for (let i = 0; i < edits.length; i++) {
    try {
      const r = editFlow(flow, edits[i]);
      flow = r.flow;
      messages.push(r.message);
      if (r.nodeId) touched.push(r.nodeId);
    } catch (e) {
      return { ok: false, text: `Edit ${i + 1} (${edits[i]?.op || '?'}) failed: ${e.message}${messages.length ? `\nNothing was saved (earlier edits: ${messages.join(' ')})` : '\nNothing was saved.'}` };
    }
  }
  fs.writeFileSync(fp, JSON.stringify(flow, null, 2), 'utf8');
  let spec = null;
  try { spec = compileFlowFile(fp, undefined, { withFallbacks: true }).specFile; } catch {}
  try {
    const project = loadProject(cwd);
    const rel = path.relative(cwd, fp);
    for (const f of project.features) for (const fl of f.flows || []) if (fl.flowPath === rel) fl.stepCount = flow.steps.length;
    saveProject(cwd, project);
  } catch {}
  const g = summarizeFlowGraph(flow);
  const outline = g.nodes.map((n) => `${n.id} [${n.action}] ${n.label}${g.edges.filter((e) => e.source === n.id).map((e) => ` → ${e.kind === 'next' ? '' : `${e.kind}:`}${e.target}`).join('')}`).join('\n');
  return {
    ok: true,
    text: `${messages.join('\n')}\nSaved ${path.relative(cwd, fp)} (${flow.steps.length} nodes)${spec ? ' and its spec' : ''}.\n${outline}\n\nReplay it to check (automation_flow_run).`,
    data: { flowPath: path.relative(cwd, fp), touched, entry: flow.entry, ...g },
  };
}
