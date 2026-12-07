// 0.12.0: heavy runs on a server (automation_server; src/remote/remote.mjs does the work).
// runTool in tools.mjs sends a call to the server when serverFor() says so.
import { readServer, saveServer, checkServer, onServer, runOnServer, localPorts } from './remote/remote.mjs';

export const SERVER_TOOL_DEFS = [
  {
    name: 'automation_server',
    description: 'Run the heavy work on a server instead of this computer: Opscode Server, or any Linux machine with Node.js 18+ and Chrome, reached over SSH with the user\'s own SSH key (never a password). The project\'s automation folder is copied there, the same Automation Studio version runs the tool headless, and the run folders, reports and issues come back here. Sites on this computer (localhost:3000) are reached from the server through the SSH connection. use "heavy" (default): batch runs, nightly runs, load tests, strength checks with a run, broken-server tests, invalid-data tests, access checks, affected-flow runs and two-users-at-once runs go to the server; "all": every replay too; "off": everything here. Any of these tools also takes where: "server" or "here" for one call. Recording always stays on this computer (it needs the user\'s browser). action set { host: "user@server", port?, identity? (key file), dir?, node? (path of node), use?, tunnel? } saves it and checks the server; check: Node.js, Chrome, CPUs, memory, and copies this agent version there; show (default).',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['show', 'set', 'check', 'off', 'remove'], description: 'show (default); set; check; off (keep the server, run everything here); remove (forget the server)' },
        host: { type: 'string', description: 'With set: user@host (or a Host name from ~/.ssh/config)' },
        port: { type: 'number', description: 'With set: SSH port (default 22)' },
        identity: { type: 'string', description: 'With set: SSH key file (default: ssh\'s own)' },
        dir: { type: 'string', description: 'With set: folder for runs on the server (default ~/.opscode/automation-runs)' },
        node: { type: 'string', description: 'With set: path of node on the server when it is not found by itself (nvm)' },
        use: { type: 'string', enum: ['heavy', 'all', 'off'], description: 'With set: what goes to the server (default heavy)' },
        tunnel: { type: 'boolean', description: 'With set: reach this computer\'s localhost sites from the server over SSH (default true)' },
      },
      required: [],
    },
  },
];

export const SERVER_TOOL_NAMES = new Set(SERVER_TOOL_DEFS.map((t) => t.name));

/** Calls that may run on the server, and which of them are heavy (go there with use "heavy"). */
const REMOTE_OK = new Set(['automation_flow_run', 'automation_batch_run', 'automation_load', 'automation_test_strength', 'automation_faults', 'automation_flow_negative', 'automation_affected', 'automation_access_check', 'automation_flow_race', 'automation_security', 'automation_audit']);
function heavy(name, p) {
  switch (name) {
    case 'automation_batch_run':
    case 'automation_load':
    case 'automation_flow_negative':
    case 'automation_access_check':
      return true;
    case 'automation_test_strength': return !!p.deep && p.action !== 'fix';
    case 'automation_faults': return !p.list;
    case 'automation_affected': return !!p.run;
    case 'automation_flow_race': return p.run !== false;
    default: return false;
  }
}
/** Calls that never go to the server even with where: "server" (they only read or list). */
function listsOnly(name, p) {
  return (name === 'automation_test_strength' && (!p.deep || p.action === 'fix')) || (name === 'automation_faults' && p.list) || (name === 'automation_affected' && !p.run) || (name === 'automation_flow_race' && p.run === false);
}

/** The server a call goes to, or null (here). */
export function serverFor(cwd, name, params = {}) {
  if (onServer() || !REMOTE_OK.has(name) || params.where === 'here' || listsOnly(name, params)) return null;
  const cfg = readServer(cwd);
  if (params.where === 'server') return cfg || { missing: true };
  if (!cfg || cfg.use === 'off') return null;
  if (cfg.use === 'all') return cfg;
  return heavy(name, params) ? cfg : null;
}

export { runOnServer };

export async function runServerTool(name, params, cwd) {
  try {
    if (name !== 'automation_server') return { ok: false, text: `Unknown tool "${name}".` };
    const action = params.action || 'show';
    const cfg = readServer(cwd);
    if (onServer()) return { ok: false, text: 'This is already the server.' };
    if (action === 'show') {
      if (!cfg) return { ok: true, text: 'No server: everything runs on this computer. Add one with automation_server { action: "set", host: "user@server" } (SSH with a key; the server needs Node.js 18+ and Chrome, as Opscode Server has).', data: { server: null } };
      return { ok: true, text: `${serverText(cfg)}${cfg.lastCheck ? `\n${checkText(cfg.lastCheck)}` : ''}`, data: { server: cfg } };
    }
    if (action === 'remove') {
      if (!cfg) return { ok: true, text: 'No server was set.' };
      const fs = await import('node:fs');
      const { serverFile } = await import('./remote/remote.mjs');
      fs.rmSync(serverFile(cwd), { force: true });
      return { ok: true, text: `Forgot the server ${cfg.host}: everything runs on this computer.`, data: { server: null } };
    }
    if (action === 'off') {
      if (!cfg) return { ok: true, text: 'No server is set: everything runs here.' };
      saveServer(cwd, { ...cfg, use: 'off' });
      return { ok: true, text: `Runs stay on this computer now (the server ${cfg.host} is kept: set use "heavy" to use it again).`, data: { server: { ...cfg, use: 'off' } } };
    }
    if (action === 'set') {
      const host = String(params.host ?? cfg?.host ?? '').trim();
      if (!host) return { ok: false, text: 'Give "host": user@server (or a Host name from ~/.ssh/config).' };
      if (/[\s;|&`$<>'"\\]/.test(host) || host.startsWith('-')) return { ok: false, text: `"${host}" is not a server address: user@host.` };
      const next = { ...(cfg && cfg.host === host ? cfg : {}), host };
      for (const k of ['identity', 'dir', 'node']) if (params[k] !== undefined) { if (params[k]) next[k] = String(params[k]); else delete next[k]; }
      if (params.port !== undefined) { if (Number(params.port) > 0) next.port = Number(params.port); else delete next.port; }
      if (params.tunnel !== undefined) next.tunnel = params.tunnel !== false;
      next.use = params.use || next.use || 'heavy';
      if (next.dir && /\.\.|[;|&`$<>'"\\]/.test(next.dir)) return { ok: false, text: `"${next.dir}" is not a usable folder.` };
      if (next.node && /[;|&`$<>'"\\]/.test(next.node)) return { ok: false, text: `"${next.node}" is not a usable path.` };
      saveServer(cwd, next);
      return check(cwd, next, params);
    }
    if (action === 'check') {
      if (!cfg) return { ok: false, text: 'No server set: automation_server { action: "set", host: "user@server" }.' };
      return check(cwd, cfg, params);
    }
    return { ok: false, text: `Unknown action "${action}".` };
  } catch (e) {
    return { ok: false, text: `${name} failed: ${e.message}` };
  }
}

async function check(cwd, cfg, params) {
  const r = await checkServer(cfg, { install: params.install !== false });
  const lastCheck = { at: new Date().toISOString(), ok: r.ok, error: r.error, nodeVersion: r.nodeVersion, chrome: r.chrome, cpus: r.cpus, memMb: r.memMb, memFreeMb: r.memFreeMb, diskFreeMb: r.diskFreeMb, os: r.os, opscodeServer: r.opscodeServer, agent: r.agent?.key, problems: r.problems || (r.error ? [r.error] : []) };
  const next = { ...cfg, lastCheck };
  if (r.node && !cfg.node && r.node !== 'node' && !/^\/usr\/(local\/)?bin\/node$/.test(r.node)) next.node = r.node;
  saveServer(cwd, next);
  const ports = cfg.tunnel === false ? [] : localPorts(cwd);
  return {
    ok: r.ok,
    text: `${serverText(next)}\n${checkText(lastCheck)}${r.agent?.copied ? '\nCopied this Automation Studio version to the server.' : ''}${ports.length ? `\nThis computer's sites on port ${ports.join(', ')} are reached from the server over the SSH connection.` : ''}`,
    data: { server: next, check: r },
  };
}

function serverText(cfg) {
  const use = cfg.use === 'off' ? 'not used now (everything runs here)' : cfg.use === 'all' ? 'every replay runs there' : 'heavy runs go there (batch and nightly runs, load tests, strength checks with a run, broken-server and invalid-data tests, access checks, two users at once)';
  return `Server: ${cfg.host}${cfg.port ? `:${cfg.port}` : ''}: ${use}.`;
}

function checkText(c) {
  if (!c) return '';
  if (c.error) return `✗ ${c.error}`;
  const facts = [c.os, c.cpus ? `${c.cpus} CPUs` : null, c.memMb ? `${Math.round(c.memMb / 1024 * 10) / 10} GB memory (${Math.round((c.memFreeMb || 0) / 1024 * 10) / 10} GB free)` : null, c.diskFreeMb ? `${Math.round(c.diskFreeMb / 1024)} GB disk free` : null, c.nodeVersion ? `Node.js ${c.nodeVersion}` : null, c.chrome ? `Chrome ${c.chrome}` : null, c.opscodeServer ? 'Opscode Server installed' : null].filter(Boolean);
  return `${c.ok ? '✓ Ready' : '✗ Not ready'}: ${facts.join(', ')}.${(c.problems || []).length ? `\n${c.problems.map((p) => `- ${p}`).join('\n')}` : ''}`;
}
