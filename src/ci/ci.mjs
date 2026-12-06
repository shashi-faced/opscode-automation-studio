// Pull-request checks (0.9.0): a GitHub Actions workflow runs only the flows a pull request
// affects (all of them at night), posts the result as a comment and a check, and keeps the
// report as a download. `opscode-automation ci` is what the job runs; it works the same locally.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readChange, affectedFlows } from '../impact/affected.mjs';
import { loadProject } from '../graph/project.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const readJson = (p, d = null) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return d; } };

export const CI_DEFAULTS = {
  parallel: 3,
  env: null,
  baseUrl: null,
  start: null,
  waitFor: null,
  nightly: '0 2 * * *',
  failOn: 'fail',
  node: '20',
  workspace: '.',
  agentRef: 'main',
};

export function ciFile(cwd) {
  return path.join(cwd, 'automation', 'ci.json');
}

export function readCiConfig(cwd) {
  return { ...CI_DEFAULTS, ...(readJson(ciFile(cwd), {}) || {}) };
}

export function saveCiConfig(cwd, cfg) {
  const out = Object.fromEntries(Object.entries({ ...CI_DEFAULTS, ...cfg }).filter(([k]) => k in CI_DEFAULTS));
  fs.mkdirSync(path.dirname(ciFile(cwd)), { recursive: true });
  fs.writeFileSync(ciFile(cwd), JSON.stringify(out, null, 2), 'utf8');
  return out;
}

/** Where CI installs the agent from: this package's own repository (package.json). */
export function agentRepo() {
  const pkg = readJson(path.join(ROOT, 'package.json'), {}) || {};
  const url = String(pkg.repository?.url || pkg.repository || '').replace(/^git\+/, '').replace(/\.git$/, '');
  const m = /github\.com[/:]([^/]+\/[^/]+)$/.exec(url);
  return { slug: m ? m[1] : null, version: pkg.version || null };
}

const q = (s) => `'${String(s).replace(/'/g, "''")}'`;

/** The GitHub Actions workflow for a CI config. */
export function workflowYaml(cfg, { slug = agentRepo().slug } = {}) {
  const c = { ...CI_DEFAULTS, ...cfg };
  if (!slug) throw new Error('Unknown agent repository (package.json repository)');
  const ws = c.workspace && c.workspace !== '.' ? c.workspace : null;
  const args = ['--out "$GITHUB_WORKSPACE/automation-ci"', `--parallel ${Number(c.parallel) || 1}`, c.env ? `--env ${c.env}` : '', c.baseUrl ? `--base-url ${c.baseUrl}` : '', c.failOn === 'never' ? '--fail-on never' : '', ws ? `--cwd ${ws}` : ''].filter(Boolean).join(' ');
  const lines = [
    '# Automation Studio: runs the flows a pull request affects (every flow at night) and reports.',
    '# Made by automation_ci; settings in automation/ci.json. Secrets: add the JSON of',
    '# automation/.secrets.json as the repository secret AUTOMATION_SECRETS.',
    'name: Automation Studio',
    'on:',
    '  pull_request:',
    ...(c.nightly ? ['  schedule:', `    - cron: ${q(c.nightly)}`] : []),
    '  workflow_dispatch:',
    'permissions:',
    '  contents: read',
    '  pull-requests: write',
    'concurrency:',
    '  group: automation-studio-${{ github.ref }}',
    '  cancel-in-progress: true',
    'jobs:',
    '  flows:',
    '    runs-on: ubuntu-latest',
    '    timeout-minutes: 60',
    '    steps:',
    '      - uses: actions/checkout@v4',
    '        with:',
    '          fetch-depth: 0',
    '      - uses: actions/setup-node@v4',
    '        with:',
    `          node-version: ${q(c.node)}`,
    '      - name: Install Automation Studio',
    '        env:',
    '          TOKEN: ${{ secrets.AUTOMATION_STUDIO_TOKEN }}',
    `        run: npm install -g "git+https://\${TOKEN:+x-access-token:$TOKEN@}github.com/${slug}.git#${c.agentRef}"`,
  ];
  if (c.start) {
    lines.push(
      '      - name: Start the app',
      '        run: |',
      `          (${c.start}) > app.log 2>&1 &`,
      ...(c.waitFor ? [`          for i in $(seq 1 120); do curl -sf ${q(c.waitFor)} > /dev/null && exit 0; sleep 2; done`, '          echo "The app did not answer in 4 minutes"; tail -80 app.log; exit 1'] : ['          sleep 20']),
    );
  }
  lines.push(
    '      - name: Run the flows',
    '        env:',
    '          OPSCODE_AUTOMATION_SECRETS: ${{ secrets.AUTOMATION_SECRETS }}',
    '        run: |',
    '          if [ "${{ github.event_name }}" = "pull_request" ]; then',
    `            opscode-automation ci --base "origin/\${{ github.base_ref }}" ${args}`,
    '          else',
    `            opscode-automation ci --all ${args}`,
    '          fi',
    '      - name: Keep the report',
    '        if: always()',
    '        uses: actions/upload-artifact@v4',
    '        with:',
    '          name: automation-report',
    '          path: automation-ci/',
    '          if-no-files-found: ignore',
    '      - name: Comment on the pull request',
    "        if: always() && github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository",
    '        env:',
    '          GH_TOKEN: ${{ github.token }}',
    '        run: |',
    '          [ -f automation-ci/summary.md ] || exit 0',
    '          gh pr comment ${{ github.event.pull_request.number }} --body-file automation-ci/summary.md --edit-last || gh pr comment ${{ github.event.pull_request.number }} --body-file automation-ci/summary.md',
  );
  return `${lines.join('\n')}\n`;
}

export function workflowFile(repo) {
  return path.join(repo, '.github', 'workflows', 'automation-studio.yml');
}

const secs = (ms) => (ms == null ? '' : `${(ms / 1000).toFixed(1)} s`);
const cell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ').slice(0, 160);

/** The pull-request comment (and job summary) for a CI run. */
export function summaryMarkdown(r) {
  const out = [];
  const b = r.batch;
  if (!b) {
    out.push(`## ✅ Automation Studio: no flow to run`, '', r.note || 'No flow uses what this change touches.');
  } else {
    const icon = b.ok ? '✅' : '❌';
    out.push(`## ${icon} Automation Studio: ${b.passedFlows} of ${b.totalFlows} flow${b.totalFlows === 1 ? '' : 's'} passed`, '');
  }
  if (r.affected) {
    const a = r.affected;
    const kinds = ['strong', 'weak', 'needed'].map((k) => [k, a.flows.filter((f) => f.strength === k).length]).filter(([, n]) => n);
    const words = { strong: 'use what changed', weak: 'look related', needed: 'run first' };
    out.push(`Changed: ${a.changedFiles} file${a.changedFiles === 1 ? '' : 's'} (\`${r.source}\`) → ${a.flows.length} of ${a.total} flows${kinds.length ? ` (${kinds.map(([k, n]) => `${n} ${words[k]}`).join(', ')})` : ''}.`, '');
  } else if (r.all) {
    out.push(`Every flow (${r.reason || 'scheduled run'}).`, '');
  }
  if (b) {
    const why = new Map((r.affected?.flows || []).map((f) => [f.flowId, f.reasons[0] || '']));
    out.push('| | Flow | Why it ran | Result |', '|---|---|---|---|');
    for (const x of b.results) {
      const mark = x.status === 'pass' ? '✅' : x.status === 'idle' ? '⏭️' : '❌';
      const res = x.status === 'pass' ? secs(x.durationMs) : x.status === 'idle' ? 'skipped' : `${x.failedStep?.label ? `"${x.failedStep.label}": ` : ''}${x.failedStep?.error || x.summary || 'failed'}${x.issues?.opened?.[0] ? ` (${x.issues.opened[0]})` : x.issues?.reopened?.[0] ? ` (${x.issues.reopened[0]}, back again)` : ''}`;
      out.push(`| ${mark} | ${cell(x.flowName)} | ${cell(why.get(x.flowId) || (r.all ? 'all flows' : ''))} | ${cell(res)} |`);
    }
    out.push('');
  }
  if (r.affected?.unmatched?.length) out.push(`Not covered by any flow: ${r.affected.unmatched.slice(0, 8).map((f) => `\`${f}\``).join(', ')}${r.affected.unmatched.length > 8 ? ` and ${r.affected.unmatched.length - 8} more` : ''}.`, '');
  if (b?.report) out.push('The full report (every step with its picture) is in the **automation-report** download of this run.', '');
  out.push('<sub>Automation Studio</sub>');
  return `${out.join('\n')}\n`;
}

/**
 * What the CI job does: pick the flows (a change: --base; or --all), run them headless, write
 * <out>/summary.md, result.json and report.html. Returns { ok, exitCode, ...files }.
 */
export async function runCi(cwd, opts = {}, { runTool, resolveFlowPath }) {
  const cfg = readCiConfig(cwd);
  const outDir = path.resolve(cwd, opts.out || 'automation-ci');
  const parallel = Number(opts.parallel ?? cfg.parallel) || 1;
  const env = opts.env ?? cfg.env;
  const baseUrl = opts.baseUrl ?? cfg.baseUrl;
  const failOn = opts.failOn || cfg.failOn;
  let project = { features: [] };
  try { project = loadProject(cwd); } catch {}
  const total = project.features.flatMap((f) => f.flows || []).length;
  const r = { at: new Date().toISOString(), all: !!opts.all, reason: opts.reason || null, source: null, affected: null, batch: null };
  let flowIds = null;
  if (!opts.all) {
    const change = readChange(cwd, { repo: opts.repo, base: opts.base, head: opts.head, pr: opts.pr, files: opts.files, diff: opts.diff });
    r.source = change.source;
    r.affected = affectedFlows(cwd, change, { resolveFlowPath });
    flowIds = r.affected.flows.map((f) => f.flowId);
  }
  if (!total) r.note = 'This project has no flows yet.';
  if (opts.all || flowIds.length) {
    const res = await runTool('automation_batch_run', {
      ...(flowIds ? { flowIds } : {}),
      continueOnError: true,
      headless: opts.headless !== false,
      parallel,
      env: env || undefined,
      baseUrl: baseUrl || undefined,
      title: opts.all ? 'All flows' : `Pull request check (${r.source})`,
      report: true,
    });
    r.batch = res.data && Array.isArray(res.data.results) ? res.data : { ok: false, totalFlows: flowIds?.length || total, passedFlows: 0, results: [], summary: res.text };
    if (!r.batch.results.length && !res.ok) r.note = res.text;
  }
  fs.mkdirSync(outDir, { recursive: true });
  const summary = summaryMarkdown(r);
  fs.writeFileSync(path.join(outDir, 'summary.md'), summary, 'utf8');
  let report = null;
  if (r.batch?.report) {
    const src = path.resolve(cwd, r.batch.report);
    if (fs.existsSync(src)) { report = path.join(outDir, 'report.html'); fs.copyFileSync(src, report); }
  }
  fs.writeFileSync(path.join(outDir, 'result.json'), JSON.stringify(r, null, 2), 'utf8');
  if (process.env.GITHUB_STEP_SUMMARY) { try { fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary); } catch {} }
  const ok = !r.batch || !!r.batch.ok;
  return {
    ok,
    exitCode: ok || failOn === 'never' ? 0 : 1,
    summary,
    summaryFile: path.relative(cwd, path.join(outDir, 'summary.md')),
    resultFile: path.relative(cwd, path.join(outDir, 'result.json')),
    report: report ? path.relative(cwd, report) : null,
    result: r,
  };
}
