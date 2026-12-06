// Jira and Linear (0.10.0): send a tracked issue there (like GitHub), and sync back: done there =
// fixed here (the next passing run closes it), reopened there = open here.
// automation/trackers.json: { "jira": { "baseUrl", "email", "project", "issueType", "labels" },
//                            "linear": { "teamId", "labels", "apiUrl" } }
// Tokens are secrets: jira.token (an API token of the email's account), linear.apiKey.
import fs from 'node:fs';
import path from 'node:path';
import { readSecrets, mergeSecrets } from '../flow/secrets.mjs';

const file = (cwd) => path.join(cwd, 'automation', 'trackers.json');
export const LINEAR_API = 'https://api.linear.app/graphql';

export function readTrackers(cwd) {
  try { return JSON.parse(fs.readFileSync(file(cwd), 'utf8')) || {}; } catch { return {}; }
}

/** Set up Jira or Linear; a token given here goes to the secrets file. Returns the saved config. */
export function setTracker(cwd, system, p = {}) {
  const cfg = readTrackers(cwd);
  if (system === 'jira') {
    const j = { ...(cfg.jira || {}) };
    for (const k of ['baseUrl', 'email', 'project', 'issueType']) if (p[k] !== undefined) j[k] = String(p[k]).trim();
    if (p.labels !== undefined) j.labels = [].concat(p.labels).filter(Boolean);
    if (j.baseUrl) j.baseUrl = j.baseUrl.replace(/\/+$/, '');
    if (!/^https?:\/\//.test(j.baseUrl || '')) throw new Error('Give the Jira address, e.g. https://yourteam.atlassian.net');
    if (!j.email) throw new Error('Give the email of the Jira account the API token belongs to');
    if (!j.project) throw new Error('Give the Jira project key, e.g. SHOP');
    j.issueType = j.issueType || 'Bug';
    if (p.token) mergeSecrets(cwd, { 'jira.token': String(p.token) });
    cfg.jira = j;
  } else if (system === 'linear') {
    const l = { ...(cfg.linear || {}) };
    if (p.teamId !== undefined) l.teamId = String(p.teamId).trim();
    if (p.labels !== undefined) l.labelIds = [].concat(p.labels).filter(Boolean);
    if (p.apiUrl !== undefined) l.apiUrl = String(p.apiUrl).trim();
    if (!l.teamId) throw new Error('Give the Linear team id (Settings → Teams, or ask the agent to list teams)');
    if (p.apiKey) mergeSecrets(cwd, { 'linear.apiKey': String(p.apiKey) });
    cfg.linear = l;
  } else throw new Error('system is "jira" or "linear"');
  fs.mkdirSync(path.dirname(file(cwd)), { recursive: true });
  fs.writeFileSync(file(cwd), JSON.stringify(cfg, null, 2), 'utf8');
  return cfg[system];
}

/** Atlassian document format from plain lines (Jira Cloud API v3). */
export function adf(text) {
  const paras = String(text).split('\n').map((line) => (line.trim()
    ? { type: 'paragraph', content: [{ type: 'text', text: line.replace(/\*\*/g, '').replace(/`/g, '') }] }
    : null)).filter(Boolean);
  return { type: 'doc', version: 1, content: paras.length ? paras : [{ type: 'paragraph', content: [{ type: 'text', text: ' ' }] }] };
}

async function call(url, init, what) {
  let resp;
  try {
    resp = await fetch(url, { ...init, signal: AbortSignal.timeout(30000) });
  } catch (e) {
    throw new Error(`${what}: ${e.message}`);
  }
  const text = await resp.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (!resp.ok) throw new Error(`${what}: HTTP ${resp.status} ${(json?.errorMessages || []).join(' ') || JSON.stringify(json?.errors || json?.error || text).slice(0, 200)}`);
  return json;
}

function jiraAuth(cwd, j) {
  const token = readSecrets(cwd)['jira.token'];
  if (!token) throw new Error('Missing secret "jira.token" (a Jira API token) in automation/.secrets.json');
  return { authorization: `Basic ${Buffer.from(`${j.email}:${token}`).toString('base64')}`, accept: 'application/json', 'content-type': 'application/json' };
}

function linearAuth(cwd) {
  const key = readSecrets(cwd)['linear.apiKey'];
  if (!key) throw new Error('Missing secret "linear.apiKey" (a Linear API key) in automation/.secrets.json');
  return { authorization: key, 'content-type': 'application/json' };
}

/** Create the issue in Jira or Linear. Returns { system, key, id, url, state }. */
export async function exportToTracker(cwd, system, issue, body) {
  const cfg = readTrackers(cwd);
  const title = `[Automation] ${issue.title}`.slice(0, 250);
  if (system === 'jira') {
    const j = cfg.jira;
    if (!j) throw new Error('Jira is not set up: automation_trackers { action: "set", system: "jira", baseUrl, email, project } and the secret jira.token');
    const priority = { high: 'High', medium: 'Medium', low: 'Low' }[issue.severity];
    const fields = { project: { key: j.project }, summary: title, issuetype: { name: j.issueType || 'Bug' }, description: adf(body), labels: [...(j.labels || []), 'automation-studio'] };
    let res;
    try {
      res = await call(`${j.baseUrl}/rest/api/3/issue`, { method: 'POST', headers: jiraAuth(cwd, j), body: JSON.stringify({ fields: priority ? { ...fields, priority: { name: priority } } : fields }) }, 'Jira');
    } catch (e) {
      // a project without the priority field: try without it
      if (!/priority/i.test(e.message)) throw e;
      res = await call(`${j.baseUrl}/rest/api/3/issue`, { method: 'POST', headers: jiraAuth(cwd, j), body: JSON.stringify({ fields }) }, 'Jira');
    }
    return { system: 'jira', key: res.key, id: res.id, url: `${j.baseUrl}/browse/${res.key}`, state: 'open', at: new Date().toISOString() };
  }
  if (system === 'linear') {
    const l = cfg.linear;
    if (!l) throw new Error('Linear is not set up: automation_trackers { action: "set", system: "linear", teamId } and the secret linear.apiKey');
    const priority = { high: 2, medium: 3, low: 4 }[issue.severity] || 0;
    const q = { query: 'mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id identifier url } } }', variables: { input: { teamId: l.teamId, title, description: body, priority, ...(l.labelIds?.length ? { labelIds: l.labelIds } : {}) } } };
    const res = await call(l.apiUrl || LINEAR_API, { method: 'POST', headers: linearAuth(cwd), body: JSON.stringify(q) }, 'Linear');
    if (res?.errors?.length) throw new Error(`Linear: ${res.errors.map((e) => e.message).join('; ')}`);
    const it = res?.data?.issueCreate?.issue;
    if (!it) throw new Error('Linear: no issue in the answer');
    return { system: 'linear', key: it.identifier, id: it.id, url: it.url, state: 'open', at: new Date().toISOString() };
  }
  throw new Error(`Unknown tracker "${system}"`);
}

/** The state of a linked issue there: 'done' | 'cancelled' | 'open'. */
export async function trackerState(cwd, ext) {
  const cfg = readTrackers(cwd);
  if (ext.system === 'jira') {
    const j = cfg.jira;
    const res = await call(`${j.baseUrl}/rest/api/3/issue/${encodeURIComponent(ext.key)}?fields=status,resolution`, { headers: jiraAuth(cwd, j) }, 'Jira');
    const cat = res?.fields?.status?.statusCategory?.key;
    const resolution = String(res?.fields?.resolution?.name || '');
    if (cat === 'done') return /won'?t|duplicate|cannot|declined|rejected/i.test(resolution) ? 'cancelled' : 'done';
    return 'open';
  }
  if (ext.system === 'linear') {
    const l = cfg.linear;
    const res = await call(l.apiUrl || LINEAR_API, { method: 'POST', headers: linearAuth(cwd), body: JSON.stringify({ query: 'query($id: String!) { issue(id: $id) { state { type name } } }', variables: { id: ext.id } }) }, 'Linear');
    const type = res?.data?.issue?.state?.type;
    return type === 'completed' ? 'done' : type === 'canceled' ? 'cancelled' : 'open';
  }
  throw new Error(`Unknown tracker "${ext.system}"`);
}
