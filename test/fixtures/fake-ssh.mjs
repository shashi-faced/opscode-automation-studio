#!/usr/bin/env node
// A stand-in for ssh in tests (OPSCODE_AUTOMATION_SSH): the "server" is this machine with its home
// in FAKE_SSH_HOME. It takes ssh's options, logs each call (host, -R tunnels, options) to
// FAKE_SSH_LOG, and runs the command with sh in that home, the way sshd would.
import fs from 'node:fs';
import { spawn } from 'node:child_process';

const args = process.argv.slice(2);
const withValue = new Set(['-o', '-p', '-i', '-R', '-L', '-l', '-F', '-J']);
const opts = [];
const tunnels = [];
let i = 0;
for (; i < args.length; i++) {
  const a = args[i];
  if (withValue.has(a)) {
    if (a === '-R') tunnels.push(args[i + 1]);
    else opts.push(`${a} ${args[i + 1]}`);
    i++;
    continue;
  }
  if (a.startsWith('-')) { opts.push(a); continue; }
  break;
}
const host = args[i];
const command = args.slice(i + 1).join(' ');
const home = process.env.FAKE_SSH_HOME;
if (process.env.FAKE_SSH_LOG) fs.appendFileSync(process.env.FAKE_SSH_LOG, JSON.stringify({ host, tunnels, opts, command: command.slice(0, 300) }) + '\n');
if (process.env.FAKE_SSH_REFUSE) {
  process.stderr.write(`${host}: Permission denied (publickey).\n`);
  process.exit(255);
}
if (!home || !host) {
  process.stderr.write('fake-ssh: FAKE_SSH_HOME and a host are needed\n');
  process.exit(255);
}
fs.mkdirSync(home, { recursive: true });
const env = { ...process.env, HOME: home };
delete env.FAKE_SSH_LOG;
const child = spawn('sh', ['-c', command], { cwd: home, env, stdio: 'inherit' });
child.on('close', (code) => process.exit(code ?? 255));
