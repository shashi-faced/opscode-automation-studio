// Heavy runs on a server (0.12.0): Opscode Server, or any Linux machine with Node.js and Chrome,
// reached over SSH with the user's own key (BatchMode: never a password prompt). The project's
// automation/ folder goes to the server, the same agent version runs the tool there (headless),
// and what the run wrote (run folders, reports, issues, history) comes back. A site on this
// computer (localhost:3000) is reached from the server through the SSH connection (-R), so
// "localhost:3000" means this computer's app on the server too.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const AGENT_PARTS = ['bin', 'src', 'agent', 'package.json', 'node_modules'];

export const serverFile = (cwd) => path.join(cwd, 'automation', 'server.json');
/** Set on the server: a run there never goes on to another server. */
export const onServer = () => process.env.OPSCODE_AUTOMATION_ON_SERVER === '1';

export function readServer(cwd) {
  try {
    const c = JSON.parse(fs.readFileSync(serverFile(cwd), 'utf8'));
    return c && c.host ? c : null;
  } catch {
    return null;
  }
}

export function saveServer(cwd, cfg) {
  fs.mkdirSync(path.dirname(serverFile(cwd)), { recursive: true });
  fs.writeFileSync(serverFile(cwd), JSON.stringify(cfg, null, 2), 'utf8');
}

/** A value for the remote shell, in single quotes. */
export const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/** The server's folder for runs: relative to the SSH user's home unless absolute. */
export const baseDir = (cfg) => String(cfg.dir || '.opscode/automation-runs').replace(/\/+$/, '');

/** ssh arguments: never asks for a password; -R for this computer's sites. */
export function sshArgs(cfg, { tunnels = [] } = {}) {
  const a = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=30', '-o', 'StrictHostKeyChecking=accept-new'];
  if (cfg.port) a.push('-p', String(cfg.port));
  if (cfg.identity) a.push('-i', String(cfg.identity).replace(/^~(?=\/|$)/, os.homedir()));
  if (tunnels.length) {
    a.push('-o', 'ExitOnForwardFailure=yes');
    for (const p of tunnels) a.push('-R', `${p}:localhost:${p}`);
  }
  a.push(String(cfg.host));
  return a;
}

/**
 * Run a command on the server. input: bytes for its stdin (a tar stream). onLine(line, stream):
 * each output line as it comes (progress). Returns { code, stdout (Buffer), stderr }.
 */
export function sshRun(cfg, command, { input = null, tunnels = [], onLine = null, timeoutMs = 0 } = {}) {
  return new Promise((resolve) => {
    const bin = process.env.OPSCODE_AUTOMATION_SSH || 'ssh';
    let child;
    try {
      child = spawn(bin, [...sshArgs(cfg, { tunnels }), command], { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      return resolve({ code: 255, stdout: Buffer.alloc(0), stderr: `Could not start ${bin}: ${e.message}` });
    }
    const out = [];
    let err = '';
    const lineBuf = { stdout: '', stderr: '' };
    const feed = (stream, chunk) => {
      if (!onLine) return;
      lineBuf[stream] += chunk.toString('utf8');
      const parts = lineBuf[stream].split('\n');
      lineBuf[stream] = parts.pop();
      for (const l of parts) if (l.trim()) onLine(l, stream);
    };
    child.stdout.on('data', (c) => { out.push(c); feed('stdout', c); });
    child.stderr.on('data', (c) => { err += c.toString('utf8'); feed('stderr', c); });
    let timer = null;
    if (timeoutMs) timer = setTimeout(() => { err += `\nStopped after ${Math.round(timeoutMs / 1000)} s.`; child.kill('SIGTERM'); }, timeoutMs);
    child.on('error', (e) => { err += `\n${e.message}`; });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code: code ?? 255, stdout: Buffer.concat(out), stderr: err });
    });
    child.stdin.on('error', () => {});
    if (input) child.stdin.end(input); else child.stdin.end();
  });
}

/** Run a local command (tar) with stdin bytes; returns { code, stdout, stderr }. */
function local(cmd, args, { input = null, cwd } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    let err = '';
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => { err += c; });
    child.on('error', (e) => { err += e.message; });
    child.on('close', (code) => resolve({ code: code ?? 1, stdout: Buffer.concat(out), stderr: err }));
    child.stdin.on('error', () => {});
    if (input) child.stdin.end(input); else child.stdin.end();
  });
}

/** What SSH said, in words a person can act on. */
export function sshProblem(stderr, cfg) {
  const e = String(stderr || '');
  if (/Permission denied|publickey/i.test(e)) return `The server refused the SSH key for ${cfg.host}. Add this computer's public key to the server (ssh-copy-id ${cfg.host}), or give the key file (identity). Passwords are not used.`;
  if (/Could not resolve hostname|Name or service not known/i.test(e)) return `No server named ${String(cfg.host).replace(/^.*@/, '')}: check the address.`;
  if (/Connection refused/i.test(e)) return `${cfg.host} refused the connection${cfg.port ? ` on port ${cfg.port}` : ''}: is SSH running there?`;
  if (/timed out|Connection timed out/i.test(e)) return `${cfg.host} did not answer (timed out): check the address, the network or a VPN.`;
  if (/remote port forwarding failed for listen port (\d+)/i.test(e)) {
    const p = /listen port (\d+)/i.exec(e)[1];
    return `Port ${p} is already in use on the server, so this computer's site on localhost:${p} cannot be reached from there. Stop what uses it on the server, or run on an environment the server can reach itself (tunnel: false).`;
  }
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(e)) return `The server's SSH host key changed or is unknown (${cfg.host}). Connect once with ssh ${cfg.host} to check and accept it.`;
  return e.trim().split('\n').slice(-3).join(' ').slice(0, 400) || 'SSH failed';
}

/** The agent's files, and a key that changes when any of them changes (the server keeps that version). */
export function agentKey() {
  const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  const h = crypto.createHash('sha1');
  const walk = (p) => {
    let st;
    try { st = fs.statSync(p); } catch { return; }
    if (st.isDirectory()) {
      for (const n of fs.readdirSync(p).sort()) if (n !== '.git') walk(path.join(p, n));
    } else h.update(`${path.relative(ROOT, p)}:${st.size}:${Math.floor(st.mtimeMs)}\n`);
  };
  for (const part of ['bin', 'src', 'agent', 'package.json', 'package-lock.json']) walk(path.join(ROOT, part));
  return `${version}-${h.digest('hex').slice(0, 10)}`;
}

/** Put this agent version on the server (once per version). Returns { key, installed, error }. */
export async function ensureAgent(cfg, { onLine } = {}) {
  const key = agentKey();
  const dir = `${baseDir(cfg)}/agent/${key}`;
  const has = await sshRun(cfg, `test -f ${q(dir)}/bin/opscode-automation.mjs && echo yes || echo no`);
  if (has.code !== 0) return { key, error: sshProblem(has.stderr, cfg) };
  if (has.stdout.toString().trim().endsWith('yes')) return { key, installed: false };
  onLine?.(`Copying Automation Studio ${key} to the server (once per version)…`);
  const parts = AGENT_PARTS.filter((p) => fs.existsSync(path.join(ROOT, p)));
  const tar = await local('tar', ['czf', '-', '--exclude=.git', '-C', ROOT, ...parts]);
  if (tar.code !== 0) return { key, error: `Could not pack the agent: ${tar.stderr}` };
  const tmp = `${dir}.part`;
  const put = await sshRun(cfg, `set -e; rm -rf ${q(tmp)}; mkdir -p ${q(tmp)}; tar xzf - -C ${q(tmp)}; rm -rf ${q(dir)}; mv ${q(tmp)} ${q(dir)}; cd ${q(`${baseDir(cfg)}/agent`)} && for d in *; do [ "$d" = ${q(key)} ] || rm -rf "$d"; done`, { input: tar.stdout, timeoutMs: 600000 });
  if (put.code !== 0) return { key, error: `Could not copy the agent to the server: ${sshProblem(put.stderr, cfg)}` };
  return { key, installed: true, bytes: tar.stdout.length };
}

/** The project's files a run needs: automation/ without old run folders (their summaries stay: history). */
export function projectFiles(cwd) {
  const out = [];
  const root = path.join(cwd, 'automation');
  const skipTop = new Set(['server.json', 'downloads', '.remote']);
  const walk = (abs, rel) => {
    let list;
    try { list = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
    for (const d of list) {
      const r = rel ? `${rel}/${d.name}` : d.name;
      if (!rel && skipTop.has(d.name)) continue;
      if (d.name === 'node_modules' || d.name === '.git') continue;
      if (rel === 'runs' && d.isDirectory()) {
        if (fs.existsSync(path.join(abs, d.name, 'run-summary.json'))) out.push(`automation/runs/${d.name}/run-summary.json`);
        continue;
      }
      if (d.isDirectory()) walk(path.join(abs, d.name), r);
      else if (d.isFile()) out.push(`automation/${r}`);
    }
  };
  walk(root, '');
  return out;
}

/** Ports of this computer's sites the flows use (localhost:3000): reached from the server over SSH. */
export function localPorts(cwd, extra = []) {
  const ports = new Set();
  const scan = (text) => {
    for (const m of String(text).matchAll(/https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::(\d+))?/gi)) ports.add(Number(m[1] || (m[0].startsWith('https') ? 443 : 80)));
  };
  for (const f of projectFiles(cwd)) {
    if (!/(flow\.json|environments\.json|project\.json)$/.test(f)) continue;
    try { scan(fs.readFileSync(path.join(cwd, f), 'utf8')); } catch {}
  }
  for (const x of extra) if (x) scan(x);
  // ports under 1024 need root on the server: those are left out
  return [...ports].filter((p) => p >= 1024).sort((a, b) => a - b).slice(0, 12);
}

/** The project's folder on the server: one per project folder on this computer. */
export function remoteWorkspace(cfg, cwd) {
  const slug = path.basename(cwd).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 40) || 'project';
  const h = crypto.createHash('sha1').update(path.resolve(cwd)).digest('hex').slice(0, 8);
  return `${baseDir(cfg)}/projects/${slug}-${h}`;
}

/**
 * Run one tool on the server. Returns the tool's result with data.server, or { ok: false } with
 * what went wrong. ctx.onProgress gets the run's progress.
 */
export async function runOnServer(cfg, cwd, name, params, ctx = {}) {
  const t0 = Date.now();
  const say = (description) => ctx.onProgress?.({ server: cfg.host, description });
  const agent = await ensureAgent(cfg, { onLine: say });
  if (agent.error) return { ok: false, text: `Could not run on the server ${cfg.host}: ${agent.error}` };
  const ws = remoteWorkspace(cfg, cwd);
  const files = projectFiles(cwd);
  const listFile = path.join(os.tmpdir(), `oas-remote-${process.pid}-${Date.now()}.txt`);
  fs.writeFileSync(listFile, files.join('\n'));
  const pack = await local('tar', ['czf', '-', '-C', cwd, '-T', listFile]);
  fs.rmSync(listFile, { force: true });
  if (pack.code !== 0) return { ok: false, text: `Could not pack the project: ${pack.stderr}` };
  const mark = `.started-${process.pid}-${Date.now()}`;
  const node = cfg.node || 'node';
  // the paths in the call are the project's own: relative on the server
  const remoteParams = JSON.parse(JSON.stringify(params).split(`${path.resolve(cwd)}/`).join(''));
  delete remoteParams.where;
  remoteParams.headless = true;
  const b64 = Buffer.from(JSON.stringify(remoteParams)).toString('base64');
  const tunnels = cfg.tunnel === false ? [] : localPorts(cwd, [params.baseUrl, params.url]);
  // the agent: under the SSH user's home unless the folder is absolute ($HOME expands in "")
  const agentBin = `${baseDir(cfg).startsWith('/') ? '' : '$HOME/'}${baseDir(cfg)}/agent/${agent.key}/bin/opscode-automation.mjs`.replace(/["`\\]/g, '');
  const script = [
    'set -e',
    `mkdir -p ${q(ws)}`,
    `cd ${q(ws)}`,
    'echo "@@WS $PWD" >&2',
    // a fresh copy of the project's files; the server's own run folders stay (history)
    'if [ -d automation ]; then find automation -mindepth 1 -maxdepth 1 ! -name runs -exec rm -rf {} +; fi',
    'tar xzf -',
    `touch ${q(mark)}`,
    'set +e',
    `OPSCODE_AUTOMATION_ON_SERVER=1 HEADLESS=true ${q(node)} "${agentBin}" tool ${q(name)} --b64 ${q(b64)} --cwd "$PWD"`,
    'echo "@@EXIT $?" >&2',
  ].join('\n');
  say(`Running ${name} on ${cfg.host}${tunnels.length ? ` (this computer's ports ${tunnels.join(', ')} reach it over SSH)` : ''}`);
  let result = null;
  const run = await sshRun(cfg, `sh -c ${q(script)}`, {
    input: pack.stdout,
    tunnels,
    timeoutMs: Number(params.serverTimeoutSec) > 0 ? Number(params.serverTimeoutSec) * 1000 : 6 * 3600 * 1000,
    onLine: (line, stream) => {
      if (stream !== 'stdout') return;
      try {
        const o = JSON.parse(line);
        if (o && o.progress) ctx.onProgress?.({ ...o.progress, server: cfg.host });
      } catch {}
    },
  });
  const remoteWs = /@@WS (.+)/.exec(run.stderr)?.[1]?.trim();
  const exit = /@@EXIT (\d+)/.exec(run.stderr)?.[1];
  for (const l of run.stdout.toString('utf8').trim().split('\n').reverse()) {
    try {
      const o = JSON.parse(l);
      if (o && typeof o.ok === 'boolean' && !o.progress) { result = o; break; }
    } catch {}
  }
  if (!result) {
    const why = exit == null ? sshProblem(run.stderr, cfg) : run.stderr.replace(/@@(WS|EXIT)[^\n]*\n?/g, '').trim().split('\n').slice(-4).join(' ').slice(0, 500);
    return { ok: false, text: `The run on the server ${cfg.host} failed: ${why || 'no answer'}${/node: (command )?not found|node: No such file/i.test(run.stderr) ? ` (Node.js is not found there: install Node.js 18+ or give its path with automation_server { action: "set", node })` : ''}` };
  }
  // bring back what the run wrote
  const pull = await sshRun(cfg, `cd ${q(ws)} && find automation -type f -newer ${q(mark)} ! -name '.secrets*' -print > ${q(`${mark}.list`)}; tar czf - -T ${q(`${mark}.list`)}; rm -f ${q(mark)} ${q(`${mark}.list`)}`, { timeoutMs: 1800000 });
  let pulled = [];
  if (pull.code === 0 && pull.stdout.length) {
    const ex = await local('tar', ['xzvf', '-', '-C', cwd], { input: pull.stdout });
    pulled = ex.stdout.toString('utf8').split('\n').map((l) => l.trim()).filter(Boolean);
  }
  // paths of the server's copy become this computer's
  const fix = (text) => (remoteWs ? String(text).split(remoteWs).join(path.resolve(cwd)) : String(text));
  for (const f of pulled) {
    if (!/\.(json|html|md|txt)$/i.test(f)) continue;
    const abs = path.join(cwd, f);
    try {
      const t = fs.readFileSync(abs, 'utf8');
      if (remoteWs && t.includes(remoteWs)) fs.writeFileSync(abs, fix(t), 'utf8');
    } catch {}
  }
  const out = JSON.parse(fix(JSON.stringify(result)));
  const secs = Math.round((Date.now() - t0) / 1000);
  out.text = `Ran on the server ${cfg.host} (${secs} s, ${pulled.length} file(s) brought back).\n${out.text || ''}`;
  out.data = { ...(out.data || {}), server: { host: cfg.host, seconds: secs, pulled: pulled.length, agent: agent.key, agentCopied: !!agent.installed, tunnels } };
  return out;
}

/** What the server has: Node.js, Chrome, CPUs, memory, Opscode Server, this agent version. */
export async function checkServer(cfg, { install = true, onLine } = {}) {
  const script = [
    'command -v node >/dev/null 2>&1 && echo "node=$(command -v node)"',
    'ls -1 "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | tail -n 1 | sed "s/^/nvmnode=/"',
    'for c in google-chrome google-chrome-stable chromium chromium-browser; do p=$(command -v $c 2>/dev/null) && { echo "chrome=$p"; break; }; done',
    'echo "cpus=$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null)"',
    'free -m 2>/dev/null | awk \'/^Mem:/{print "memMb="$2; print "memFreeMb="$7}\'',
    'echo "os=$(uname -sm)"',
    'df -Pm "$HOME" 2>/dev/null | awk \'NR==2{print "diskFreeMb="$4}\'',
    'command -v opscode >/dev/null 2>&1 && echo "opscode=$(command -v opscode)"',
    'test -d "$HOME/.opscode/server" && echo "opscodeServer=yes"',
    'command -v Xvfb >/dev/null 2>&1 && echo "xvfb=yes"',
    'echo "home=$HOME"',
  ].join('; ');
  const r = await sshRun(cfg, script, { timeoutMs: 60000 });
  if (r.code !== 0 && !r.stdout.length) return { ok: false, error: sshProblem(r.stderr, cfg) };
  const kv = Object.fromEntries(r.stdout.toString('utf8').split('\n').map((l) => /^(\w+)=(.*)$/.exec(l.trim())).filter(Boolean).map((m) => [m[1], m[2]]));
  const node = cfg.node || kv.node || kv.nvmnode || null;
  let nodeVersion = null;
  if (node) {
    const v = await sshRun(cfg, `${q(node)} -v`, { timeoutMs: 30000 });
    nodeVersion = v.code === 0 ? v.stdout.toString().trim() : null;
  }
  const problems = [];
  if (!node || !nodeVersion) problems.push('Node.js is not installed (or not found): install Node.js 18 or newer on the server (Opscode Server needs 20+), or give its path (node).');
  else if (Number(/v(\d+)/.exec(nodeVersion)?.[1]) < 18) problems.push(`Node.js ${nodeVersion} is too old: 18 or newer is needed.`);
  if (!kv.chrome) problems.push('No Chrome or Chromium on the server: install it (Ubuntu/Debian: the google-chrome-stable .deb, or apt install chromium).');
  let agent = null;
  if (install && !problems.some((p) => p.startsWith('Node'))) {
    agent = await ensureAgent({ ...cfg, node }, { onLine });
    if (agent.error) problems.push(agent.error);
  }
  return {
    ok: problems.length === 0,
    node, nodeVersion, chrome: kv.chrome || null,
    cpus: Number(kv.cpus) || null, memMb: Number(kv.memMb) || null, memFreeMb: Number(kv.memFreeMb) || null, diskFreeMb: Number(kv.diskFreeMb) || null,
    os: kv.os || null, opscodeServer: kv.opscodeServer === 'yes' || !!kv.opscode, xvfb: kv.xvfb === 'yes',
    agent: agent ? { key: agent.key, copied: !!agent.installed } : null,
    problems,
  };
}
