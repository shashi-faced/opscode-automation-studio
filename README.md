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
- **Broken-server tests** (0.9.0, `src/faults/faults.mjs`): one replay per API call and kind
  (`error` 500, `offline`, `unauthorized` 401, `slow`, `empty`): the executor routes that call
  (`options.faults`), skips its server check, and keeps what the page shows right after
  (`faultReactions`: error-like messages, a loading sign, a blank page, script errors, whether it
  went on to the recorded next page). Verdicts: handled, false-success, broken, stuck, silent,
  no-feedback; problems are error-handling issues; results in `automation/faults/<flow>.json`.
- **Coverage map** (`src/coverage/coverage.mjs`): routes from the app's code (React Router, Vue,
  Angular, Next.js pages/app, Express/Koa/Fastify, NestJS, Flask, FastAPI, Django, Spring, Rails),
  explored pages (`automation/explore.json`), the flows, runs' fetch/xhr calls and API test suites;
  `automation/coverage.json`.
- **Pull-request checks** (`src/ci/ci.mjs`): `opscode-automation ci --base origin/main` runs the flows a
  change affects (`--all` every flow) headless, writes `summary.md` (the PR comment), `result.json`
  and `report.html`, appends to the job summary, and exits 1 when a flow fails. `automation_ci setup`
  writes `.github/workflows/automation-studio.yml` (install from this repository, optional app start,
  the check, the report as an artifact, a sticky PR comment). Secrets come from
  `OPSCODE_AUTOMATION_SECRETS` (the repository secret AUTOMATION_SECRETS).
- **Security checks** (0.10.0, `src/security/security.mjs`): passive; the run's document answers,
  cookies and in-page facts give rules (CSP, frame protection, nosniff, HSTS, Referrer-Policy, server
  version, cookie Secure / HttpOnly / SameSite, mixed content, insecure forms, secrets in URLs, CORS
  with credentials); `security: true` on runs or `automation_security`. Issues per site or page.
- **Load tests** (`src/load/load.mjs`): the flow's API suite from N users (Playwright request
  contexts with the role's saved cookies, new data each round) for a time; per call median / 95% /
  99% / slowest, errors, requests per second and a per-second timeline; `automation/load/<flow>.json`.
  A non-local target needs `confirm: true`.
- **Test data hooks** (`src/data/hooks.mjs`): `automation/hooks.json` commands or requests at
  beforeAll / beforeEach / afterEach / afterAll (project or flow); flow runs and batches run them.
- **Recordings** (`src/runner/recording.mjs`): a CDP screencast (last 400 frames) kept for failed runs
  in `<run>/recording/` and played in the report; a Playwright trace (`trace.zip`) outside the user's
  own browser, or with `trace: "always"`.
- **Jira and Linear** (`src/issues/trackers.mjs`): `automation_trackers` set-up, `automation_issue_export
  { to }` and `automation_issue_sync` (tokens: `jira.token`, `linear.apiKey` secrets).
- **Page map** (`src/story/pageMap.mjs`): forms, fields, buttons and links of a page with ready targets,
  for recording a flow from a user story.
- **Two users in one test** (0.11.0, `src/runner/actors.mjs`): a node with `actor: "<role>"` runs as
  that role in a browser context of its own (a headless browser next to the user's Opscode browser),
  signed in with the role's saved sign-in or sign-in flow; each user's page stays where it was.
  Recording: `automation_record_start { role }`, then `automation_step { action: "switch_user", actor }`
  (the recorder pauses while that user signs in; each user's sign-in is kept for the recording).
  `automation_flow_join` joins saved flows, a user per part. The Playwright export opens a context per
  user (`AUTH_<ROLE>` storage state).
- **Downloaded files** (`src/files/read.mjs`, `src/files/pdf.mjs`): a node with `download` waits for the
  file its action downloads, saves it in `<run>/downloads/`, reads it (PDF text with ToUnicode fonts and
  object streams, CSV, Excel, Word, JSON, HTML, text; no extra packages) and checks `contains`,
  `notContains`, `rows`, `columns`, `name`, `type`, `sheet`, `extract`. The recorder marks a click that
  downloads; `automation_step { download }` shows what the file says; `automation_file_check` reads any file.
- **Test strength** (`src/quality/strength.mjs`): findings from the flow (no checks, unchecked saves and
  endings, address-only or generic checks, unchecked downloads) and, with `deep`, from runs: a probe run
  (each page before and after each step: always-true checks, suggested checks with test data written as
  the recorded values), a run with the server's writes failing (500) and one with its JSON reads empty,
  checks kept on. Score out of 100; `automation/quality/<flow>.json`; `action: "fix"` inserts the suggestions.
- **Two users at the same moment** (0.12.0, `src/runner/together.mjs`, `src/raceTools.mjs`): a node
  with `together: true` starts at the same moment as the node before it. The executor opens every
  user's page, finds each user's first element, then fires all users' actions at once (`Promise.all`;
  the run says how many ms apart), lets each page show the server's answer, and records server errors
  per user. `assert_users { value, count | min | max, users? }` checks how many users see a text (the same
  answer twice in a row). `automation_flow_race` builds such a flow from a saved one (each user goes up
  to the save step, or only the first user with `setup: "first"`), runs it once and says what each user
  got: all through (a double booking), a server error, or one winner; `expect` adds the users check. The
  Playwright export runs the users' parts in `Promise.all`.
- **Authenticator codes** (0.12.0, `src/data/totp.mjs`): `{{totp:<secret>}}` in a value types the TOTP
  code of that moment (RFC 6238; a base32 key or an `otpauth://` link; SHA1/256/512, digits, period; a
  code with under 4 s left waits for the next one). `role.totp` is the user's own key (`<role>.totp`,
  set with `automation_roles { action: "set", role, totp }`; `code` shows the code now). A code typed by
  hand while recording that matches a saved key becomes `{{totp:...}}`; a role's sign-in flow types
  `{{totp:role.totp}}`. Codes are masked in run data; the export makes them with `TOTP_<NAME>`.
- **Heavy runs on a server** (0.12.0, `src/remote/remote.mjs`, `src/serverTools.mjs`):
  `automation/server.json` names a host reached with `ssh -o BatchMode=yes` (the user's key, never a
  password). A call goes there when `use` is `heavy` (batch, load, deep strength, faults, negative,
  access, affected runs, race runs), `all` (every replay), or the call says `where: "server"`. The
  project's `automation/` folder (without run folders: only their summaries, and without
  `server.json`) is sent as a tar stream to `~/.opscode/automation-runs/projects/<name>-<hash>`, this
  agent version (content hash) is copied once to `.../agent/<version>`, the tool runs there headless
  with `OPSCODE_AUTOMATION_ON_SERVER=1` (never to another server), progress lines come back live, and the
  files the run wrote (not secrets) come back with the server's paths changed to this computer's.
  Ports of `localhost` sites in the flows and environments are forwarded with `ssh -R`, so the server
  reaches this computer's app at the same URL. `OPSCODE_AUTOMATION_SSH` replaces the ssh command (tests).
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
| `automation_issue_export` / `automation_issue_sync` | GitHub, Jira or Linear issue for a tracked issue; done there = fixed here |
| `automation_run_history` | Pass rate, last runs, flaky / failing / slow steps per flow |
| `automation_explore` | Crawl an app, list pages and forms, propose (and lay out) features and flows |
| `automation_export` | Playwright project (one test per flow and branch path) with a CI workflow |
| `automation_batch_run` | Run all flows of a feature in dependency order (`parallel`, `title`, report, alerts) |
| `automation_affected` | Flows a PR / git diff / list of files affects (and run them) |
| `automation_report` | HTML report of a run or a batch (`share`: one file with the pictures) |
| `automation_flaky` | Flaky steps, why, and the fix (wait or retry); apply / undo |
| `automation_alerts` | Alert channels (Slack, Teams, Discord, webhook, email), triggers, test |
| `automation_faults` | Broken-server tests: each API call fails, is slow or empty; what the page shows |
| `automation_coverage` | Pages and API calls of the app (code, explore) and which flows test them |
| `automation_ci` | Pull-request checks: GitHub Actions workflow setup, settings, local preview |
| `automation_security` | Passive security checks of a flow's pages or of URLs |
| `automation_load` | Load test: many users send a flow's API calls; times, errors, throughput |
| `automation_hooks` | Test data setup / reset: commands or requests around runs |
| `automation_trackers` | Jira and Linear set-up (then `automation_issue_export { to }`) |
| `automation_page_map` | A page's forms, fields, buttons and links with targets (tests from a story) |
| `automation_flow_join` | One flow from several, each part done by its user (role) |
| `automation_file_check` | Read a downloaded file (PDF, CSV, Excel, Word, JSON) or check it |
| `automation_test_strength` | Score how much each flow checks; sabotage runs; add the missing checks |
| `automation_flow_race` | Two (or more) users do one step at the same moment; what each got; the users check |
| `automation_server` | A server for heavy runs (SSH): set, check, show, off |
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
