# @opscode/automation-studio

Opscode Automation Studio agent: automate a web app module feature by feature. Every action is
recorded as a node (what it does, inputs, target element, the page it led to), nodes are linked
into a flow (in order, with yes/no branches), flows are grouped under features, and every flow can
be replayed with self-healing selectors. The Opscode Graph tab shows it all, live while recording.

## How it works

- **Recorder daemon.** `automation_record_start` starts a small background process
  (`opscode-automation recorder-daemon`) that stays attached to the browser over CDP for the whole
  recording, so every page and new tab is recorded. Status and stop talk to it through files in
  `~/.opscode/run/` (`OPSCODE_AUTOMATION_RUN_DIR` overrides).
- **Browser.** Opscode's own browser (the Browser tab, headless or headed) when it is running;
  otherwise a Chrome the agent starts. `OPSCODE_AUTOMATION_CDP_PORT` points at a specific browser.
- **Who acts.** The user clicks and types in the browser, or the agent calls `automation_step`
  (goto, click, fill, select, check, uncheck, press, assert_text, assert_url, assert_visible, wait,
  decision). Both are recorded.
- **Flow format v2** (`automation/features/<feature>/<flow>/flow.json`): `steps` are the nodes
  (`id`, `action`, `label`, `description`, `selectorSet`, `value` / `key` / `url`, `page`, `result`,
  `source`, `condition`), `edges` link them (`next`, or `yes` / `no` from a decision), `entry` is the
  first node. Older flat flows load as a straight line.
- **Secrets.** Typed passwords are saved as `{{secret:<flow>.<field>}}`; the values go to
  `automation/.secrets.json` (git-ignored). Runs can override them with `inputs`.
- **Replay** walks the graph from the entry, evaluates decisions, and checks that each action that
  changed the page during recording reaches the same page again (ids in paths are ignored).
  Clicks use real mouse events, checked, with an in-page fallback if the page never got them (see
  `src/flow/input.mjs`).
- **Test data** (`src/data/`). Every fill/select node has a data rule (`data`): `generate` (a new
  realistic value of a kind each run: email, fullName, phone, company, number, date, zip, text,
  a pattern like `ORD-{n:5}`, ...), `fixed` (sign-in, search, codes), `list`, `any` (a random
  select option) or `secret`. Rules are suggested when a flow is saved and changed with
  `automation_flow_data`. Replays use fresh data by default; a generated value also replaces the
  recorded one later in the flow (assert texts, "confirm email", links to the new record). Values
  are unique against `automation/data/history.json` and saved with each run (`dataUsed`), so
  `replayRun` can repeat a failed run with the same data.
- **Issues** (`src/issues/tracker.mjs`). A failed run opens an issue per failing node and cause in
  `automation/issues/issues.json` (and a readable `ISSUES.md`): error, category, what the page
  said, failed requests, console errors, data used, screenshot, how to reproduce. open → fixed
  (developer) → closed by the next passing run; a failure after that reopens it as a regression.

- **More actions** (part 3): hover, upload (files in `automation/files/`, placeholders made when
  missing), drag, extract (a value on the page into a variable), browser dialogs (recorded and
  answered), steps inside iframes (`frame`).
- **Server checks.** Data-changing requests after an action are saved on its node while recording
  (`requests`); replay requires the same call to happen and succeed.
- **Variables** (`src/data/vars.mjs`): `exportAs` on a fill, `extract` steps, `{{var:name}}` in
  values and URLs, rule mode `var`; kept in `automation/data/vars.json` so flows can be chained.
- **Negative tests** (`src/data/negative.mjs`), **CSV data sets**, **cleanup** of created records,
  **GitHub issues**, **run history**, **explore** and **Playwright export** (`src/moreTools.mjs`).
- **Self-healing steps** (0.5.0, `src/runner/heal.mjs`). When none of a step's selectors finds its
  element, it is looked for by its fingerprint (role, text, label, name, placeholder, type, nearby
  heading). A clear best match is used for the run and kept as a suggestion in
  `automation/heals/heals.json`; accepting writes it into the flow (the old target stays in
  `selectorHistory`), rejecting makes that step fail instead of using the match again. `healing`:
  `suggest` (default), `auto`, `off`.
- **Editing flows** (`src/flow/edit.mjs`): insert, change, move and delete steps
  (`automation_flow_edit`; hand-typed targets like `label=Email` are kept as `selectorSet.target`),
  and record again from a node (`branchOf: { flow, node, replace: true }`).
- **Environments and roles** (`src/env/`). `automation/environments.json` holds environments (base
  URL, vars) and roles (sign-in flow, vars, allow/deny paths). A run on an environment moves the
  recorded site's URLs to its base URL and reads `automation/.secrets.<env>.json` over
  `.secrets.json`; variables are kept per environment (`vars.<env>.json`, the default environment
  uses `vars.json`). A run as a role signs in with the role's sign-in flow (`{{var:role.email}}`,
  `{{secret:role.password}}` from the `<role>.password` secret) and reuses the saved sign-in
  (`automation/.auth/`, git-ignored) for `maxAgeHours`; an expired one is renewed once.
  `automation_access_check` opens pages as each role and signed out and files access-control issues.
- **Checks on replay** (0.6.0, `src/runner/checks.mjs`): after steps that open a page and at the end.
  Screenshots (`visual: "check"`) against `automation/baselines/<flow>/<env>/<device>/<node>.png`
  (dates, times, long numbers, generated data and `visualMask` selectors masked; the first run makes
  the baselines; `automation_visual_approve` takes a new look); accessibility (`a11y`, axe, once per
  page pattern); speed (navigation timing and largest paint of every page, limits in
  `automation/budgets.json`, and a slowdown against the median of the flow's last passing runs).
  Findings are issues: visual-change, accessibility, performance.
- **Email steps** (`src/inbox/inbox.mjs`): a built-in SMTP inbox (`opscode-automation inbox-daemon`,
  messages in `<run dir>/inbox/`) or Mailpit / MailHog; an `email` step waits for the message to the
  address typed earlier in the run (`to: "{{node:n2}}"`) and reads a code or a link into a variable.
- **API tests** (`src/api/apiTests.mjs`): the recorder keeps request bodies, the answer's JSON shape and
  ids on each node (`requests`, plus JSON reads in `apiCalls`); passwords in bodies become
  `{{secret:...}}`. A suite (`automation/api/<flow>.api.json`) chains ids from earlier answers and runs
  through the browser context's request API (its cookies = the role's sign-in).
- **Scraper** (0.7.0, `src/scrape/`): `extract.mjs` reads items and typed fields in the page and
  detects tables, repeated item lists and next links; `run.mjs` follows pages (`next`, `pageParam`,
  `scroll`), opens detail pages (`follow`), follows robots.txt and waits between pages, and runs data
  checks (minItems, required, unique, type, range, drop vs the last run → data-quality issues);
  `store.mjs` keeps scrapers (`automation/scrapers/`) and every run with its diff against the previous
  one (`automation/data/scrapes/<id>/`), CSV/JSON export. A scraper can run a flow first, and a flow can
  have a `scrape` step.
- **Parallel runs** (0.8.0, `src/graph/project.mjs`): `automation_batch_run { parallel }` starts every
  flow whose prerequisites are done; worker 1 is Opscode's browser, the others are contexts of one
  headless browser (own cookies and sign-ins). Each batch is saved in `automation/runs/batches/`.
- **Reports** (`src/report/report.mjs`): `report.html` in every run folder (step pictures are small
  JPEGs in `steps/`); a batch writes one self-contained file in `automation/reports/` (pictures of
  failed flows inside, at most 12 MB).
- **Alerts** (`src/alerts/`): channels in `automation/alerts.json` (Slack, Teams, Discord, any webhook,
  email over SMTP with the report attached); webhook URLs and SMTP passwords live in
  `automation/.secrets.json` as `alerts.<id>` / `alerts.<id>.password`. Triggers: failure,
  regression, newIssue, fixed, pass, scrape. Sent after batch runs, scrapes, and flow runs with
  `alert: true`; a log in `automation/alerts-log.json`.
- **Flaky steps** (`src/runner/flaky.mjs`): from the last runs, steps that fail now and then get a
  fix by the kind of failure: `waitBefore` (load / networkidle), `timeoutMs`, `resultTimeoutMs`,
  `retry { times, delayMs }` (only when the page did not change and nothing but reads was sent).
  Server failures and rejected test data get no fix. `flakyFix.prev` keeps the old values for undo.
- **Change impact** (`src/impact/affected.mjs`): reads a PR (`gh pr diff`) or a git range, and matches
  the changed lines and paths with each flow's routes, API paths and element texts, plus
  `automation/affects.json` globs; shared files affect every flow; prerequisites are added.
- **Scraper watch and trends**: a scraper's `watch` picks changes worth an alert (new, gone, changed
  fields, a minimum change, a direction, an item crossing a limit); `automation_scrape_data`
  `trend` follows a number field over the runs.
- **Devices and browsers** (`src/env/devices.mjs`): `device` emulates a Playwright device on Opscode's
  Chromium over CDP (size, pixel ratio, touch, user agent; put back after the run); `browser`
  launches Playwright's Firefox / WebKit when installed (never downloaded by the agent).

## Tools

| Tool | What it does |
| --- | --- |
| `automation_module_plan` | Lay out a module as features and flows (+ order between flows) |
| `automation_record_start` | Start recording a flow (or a branch of a saved flow with `branchOf`) |
| `automation_step` | Do one action in the browser; recorded as a node while recording |
| `automation_record_status` | Live state of the recording, including its graph |
| `automation_record_stop` | Save the flow (+ Playwright spec) under its feature (`rejoin` for branches) |
| `automation_flow_get` | A saved flow's nodes and edges, and its last run |
| `automation_flow_run` | Replay a flow (`data`: fresh/recorded, `times`, `replayRun`, `dataset` CSV, `inputs`, `untilNode`, `fromNode`, `env`, `role`, `healing`, `visual`, `a11y`, `device`, `browser`) |
| `automation_heals` / `automation_heal_apply` | Self-healing suggestions; accept (write into the flow) or reject |
| `automation_flow_edit` | Insert, change, move or delete a flow's steps |
| `automation_environments` | Environments (base URL, vars) and the default one |
| `automation_roles` | User roles (sign-in flow, vars, allow/deny), a flow's role, sign in now |
| `automation_access_check` | Which role can open which page; access-control issues |
| `automation_visual_approve` | Make a run's screenshots the baselines (closes visual-change issues) |
| `automation_budgets` | Speed limits (project, flow, page, step) and the last run's page times |
| `automation_inbox` | Test inbox for email steps: start/stop the built-in SMTP inbox, use Mailpit/MailHog, list |
| `automation_api_tests` | API tests from a flow's recorded calls: create, run, show |
| `automation_targets` | Devices and browser engines (and which are installed) |
| `automation_scrape_detect` | What a page has to scrape: tables, item lists with fields and samples, next link |
| `automation_scraper_save` | Save a scraper (pages, items, fields, details, key, data checks) |
| `automation_scrape` | Run a scraper (or a spec); keep the run with history; data checks as issues |
| `automation_scrape_data` | Scrapers, rows (with filters), history, diff between runs, trend of a number field, CSV/JSON export |
| `automation_flow_data` | Show or change the test data rule of each form field, with sample values |
| `automation_issues` / `automation_issue_update` | List tracked failures; mark fixed / won't fix, note, assignee |
| `automation_flow_negative` | Wrong and boundary values per field; accepted ones become issues |
| `automation_cleanup` | Delete records runs created (cleanup flow or HTTP request) |
| `automation_issue_export` / `automation_issue_sync` | GitHub issue for a tracked issue; closed there = fixed here |
| `automation_run_history` | Pass rate, last runs, flaky / failing / slow steps per flow |
| `automation_explore` | Crawl an app, list pages and forms, propose (and lay out) features and flows |
| `automation_export` | Playwright project (one test per flow and branch path) with a CI workflow |
| `automation_batch_run` | Run all flows of a feature in dependency order (`parallel`, `title`, report, alerts) |
| `automation_affected` | Flows a PR / git diff / list of files affects (and run them) |
| `automation_report` | HTML report of a run or a batch (`share`: one file with the pictures) |
| `automation_flaky` | Flaky steps, why, and the fix (wait or retry); apply / undo |
| `automation_alerts` | Alert channels (Slack, Teams, Discord, webhook, email), triggers, test |
| `automation_flow_match` | Find a saved flow for a request |
| `automation_graph_get` / `_save` | Module graph (project, features, flows, layout, dependencies) |
| `automation_feature_create` / `automation_flow_create` | Add a feature / flow by hand |
| `automation_flow_compile` | Playwright spec of the main path |
| `automation_flow_accept_fix` | Keep a healed selector (older; prefer `automation_heal_apply`) |
| `automation_visual_diff` / `automation_audit` / `automation_doctor` | Pixel diff, WCAG audit, diagnostics |

## CLI

```bash
node bin/opscode-automation.mjs agent-manifest
node bin/opscode-automation.mjs tool <name> --b64 <base64 json> --cwd <workspace>
```

The last stdout line is the JSON result `{ ok, text, data }`.

## Testing

```bash
npm test
```

`test/e2e.test.mjs` starts a headless Chrome and a 4-page test site (`test/fixtures/site.mjs`),
records a journey the way the app does (one CLI process per call), replays it, records an agent
flow with a decision and its other branch, and lays out a module. It is skipped when no
Chrome/Chromium is installed.
