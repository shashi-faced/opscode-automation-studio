import path from 'node:path';
import fs from 'node:fs';
import { getBrowserSession, closeSession } from './cdp/session.mjs';
import { startRecordingDaemon, stopRecording, getRecordingStatus } from './recorder/recorder.mjs';
import { performStep, STEP_ACTIONS } from './recorder/stepTool.mjs';
import { applyDataRules, normalizeRule, describeRule, DATA_KINDS, DATA_MODES } from './data/generate.mjs';
import { planRunData, readHistory } from './data/runData.mjs';
import { listIssues, updateIssue, issueLine, ISSUE_STATUSES } from './issues/tracker.mjs';
import { MORE_TOOL_DEFS, MORE_TOOL_NAMES, runMoreTool, runDataset } from './moreTools.mjs';
import { ensureFlowGraph, summarizeFlowGraph, getNode } from './flow/graph.mjs';
import { runFlow } from './runner/executor.mjs';
import { compileFlowFile, compileFlowToSpec } from './runner/compiler.mjs';
import { commitHealedFlow } from './runner/autoUpdater.mjs';
import { compareImages } from './runner/visual.mjs';
import { auditPage } from './runner/audit.mjs';
import { runDoctor } from './doctor.mjs';
import { runContext, cleanOpts } from './env/runContext.mjs';
import { prepareRole } from './env/roles.mjs';
import { cutAfter } from './flow/edit.mjs';
import { STUDIO_TOOL_DEFS, STUDIO_TOOL_NAMES, runStudioTool } from './studioTools.mjs';
import { QA_TOOL_DEFS, QA_TOOL_NAMES, runQaTool } from './qaTools.mjs';
import { OPS_TOOL_DEFS, OPS_TOOL_NAMES, runOpsTool, runAlert } from './opsTools.mjs';
import { EXTRA_TOOL_DEFS, EXTRA_TOOL_NAMES, runExtraTool } from './extraTools.mjs';
import { QUALITY_TOOL_DEFS, QUALITY_TOOL_NAMES, runQualityTool } from './qualityTools.mjs';
import { RACE_TOOL_DEFS, RACE_TOOL_NAMES, runRaceTool } from './raceTools.mjs';
import { SERVER_TOOL_DEFS, SERVER_TOOL_NAMES, runServerTool, serverFor, runOnServer } from './serverTools.mjs';
import { readAlerts, sendAlert, sentText } from './alerts/alerts.mjs';
import { writeBatchReport } from './report/report.mjs';
import { batchFile } from './graph/project.mjs';
import { runHooks, hooksText } from './data/hooks.mjs';
import { SCRAPE_TOOL_DEFS, SCRAPE_TOOL_NAMES, runScrapeTool } from './scrapeTools.mjs';
import {
  loadProject,
  saveProject,
  updateCanvasLayout,
  createFeature,
  createFlow,
  matchFlow,
  batchRunFlows,
} from './graph/project.mjs';

// Browser session kept for the audit tool within one process
let activeBrowserSession = null;

export const TOOL_DEFS = [
  {
    name: 'automation_record_start',
    description: 'Start an interactive recording session on a URL in Opscode\'s internal browser. Injects an in-page floating widget with pause, undo, and stop buttons, capturing all clicks, inputs, navigation, and multi-layer selectors.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'The web page URL to record (e.g. "https://news.ycombinator.com" or "http://localhost:5173")' },
        flowName: { type: 'string', description: 'A descriptive name for the test flow (e.g. "login-flow", "checkout-journey")' },
        featureName: { type: 'string', description: 'Optional feature group name to assign this flow under' },
        featureId: { type: 'string', description: 'Optional feature group ID to assign this flow under' },
        role: { type: 'string', description: 'Record as this role (automation_roles): the browser is signed in as it first, and the flow runs as it. To have another user do some of the steps, use automation_step { action: "switch_user", actor } while recording.' },
        branchOf: {
          type: 'object',
          description: 'Record a branch of an existing flow instead of a new flow: { flow, node, when: "yes" | "no" | "next" }. Get the browser to that node first (automation_flow_run with untilNode). url is then optional. Record again from a node: { flow, node, replace: true }: the steps after the node are replaced by the new recording; the flow is replayed up to the node first (prepare: false to skip that).',
        },
      },
      required: [],
    },
  },
  {
    name: 'automation_record_stop',
    description: 'Conclude the active recording session, save the captured steps to automation/<flow>/flow.json, and automatically compile an idiomatic, standalone Playwright test spec (.spec.ts).',
    parameters: {
      type: 'object',
      properties: {
        flowName: { type: 'string', description: 'Optional flow name override' },
        featureName: { type: 'string', description: 'Optional feature group name to assign this flow under' },
        featureId: { type: 'string', description: 'Optional feature group ID to assign this flow under' },
        rejoin: { type: 'string', description: 'When recording a branch: node id the branch joins back into (e.g. "n7")' },
      },
      required: [],
    },
  },
  {
    name: 'automation_step',
    description: 'Do one action in the browser yourself. While a recording is running, the action is recorded as a node of the flow with your description. Use it to automate a feature step by step. Actions: goto (url), click / check / uncheck / assert_visible (target), fill (target, value), select (target, value), press (target, key), assert_text (value), assert_url (value), wait (ms), decision (condition): a branch point; the following steps go on its yes or no branch depending on the condition now. Also: hover (target), upload (target = the file input, files), drag (target, to), extract (name, target and/or pattern): read a value shown on the page into a variable usable as {{var:name}} in later steps and flows. scrape (scraper, minItems?): read data with a saved scraper on this page (the data is kept with its history). email (extract: "code" | "link" | a regex, name, subject?, to?): wait for an email in the test inbox (automation_inbox) to the address typed earlier in the flow and read a one-time code or a sign-up link from it (a link is opened unless open: false). Any action can work inside an iframe (frame) and answer a browser dialog it opens (dialog). Values may contain {{var:name}}. switch_user (actor, url?): go on as another user (a role, or "main" for the user the recording started as); the steps after it run as that user, and on replay each user has a browser of their own, signed in at the same time (e.g. a buyer asks for a quote, an admin approves it, the buyer sees it approved). download (on click, press or goto: true, or checks { contains: [texts], notContains, rows: { min, max }, columns: [names], name: "invoice-*.pdf", type: "pdf"|"csv"|"xlsx"|..., extract: { name, pattern } }): the action downloads a file (PDF, CSV, Excel, Word, JSON, text); it is saved, read, and checked on every replay. The result shows what the file says, to choose the checks. Two users at once: together: true on a step makes it start at the same moment as the step before it on replay; assert_users (value, count | min | max, users?) checks how many users see a text (e.g. exactly 1 of 2 buyers sees "Booked"); checked on replay only. Two-step sign-in with an authenticator app: fill the code field with value "{{totp:role.totp}}" (the current user\'s authenticator key, saved in Envs & roles) or "{{totp:<secret name>}}": the code of that moment is typed, and made again on every replay.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: STEP_ACTIONS, description: 'What to do' },
        target: { description: 'Element: CSS selector string, "text=Save", "label=Email", "placeholder=Search", "testid=submit", or an object { role, name } / { label } / { text } / { selector } / { testId }' },
        value: { type: 'string', description: 'Text to type, option to select, or text/URL part to check' },
        url: { type: 'string', description: 'URL for goto' },
        key: { type: 'string', description: 'Key for press (default Enter)' },
        ms: { type: 'number', description: 'Milliseconds for wait' },
        condition: { type: 'object', description: 'For decision: { type: "url" | "text" | "visible", value } (visible takes a target in value or target)' },
        description: { type: 'string', description: 'What this step does for the feature, in plain words (shown on the node)' },
        label: { type: 'string', description: 'Short node title (optional)' },
        sensitive: { type: 'boolean', description: 'fill only: the value is a password or secret; it is stored outside flow.json' },
        data: { description: 'fill/select only: test data rule for replays. "fixed" (always this value), a kind ("email", "fullName", "phone", "company", "number", "date", ...: a new realistic value every run), a pattern ("ORD-{n:5}", "{firstName} QA {tag}"), or an object { mode: "generate"|"fixed"|"list"|"any", kind, pattern, values, min, max }. Omit it and a rule is suggested when the flow is saved.' },
        exportAs: { type: 'string', description: 'fill/select only: publish the value typed in each run as a variable (e.g. "customer.email") that later steps and other flows use as {{var:customer.email}}' },
        to: { description: 'drag only: the drop target (same forms as target). email only: the address (default: the email typed last in this flow)' },
        extract: { type: 'string', description: 'email only: "code" (a 4-8 digit code, default), "link" (a verify/confirm/reset link) or a regular expression' },
        subject: { type: 'string', description: 'email only: part of the subject to wait for' },
        contains: { type: 'string', description: 'email only: text the email must contain' },
        linkText: { type: 'string', description: 'email + link only: text of the link to take' },
        open: { type: 'boolean', description: 'email + link only: open the link (default true)' },
        files: { description: 'upload only: file name(s) in automation/files/ or paths; a missing file is created as a small placeholder' },
        name: { type: 'string', description: 'extract / email: variable name to set' },
        scraper: { type: 'string', description: 'scrape only: the saved scraper to run on this page' },
        minItems: { type: 'number', description: 'scrape only: fail the step with fewer items' },
        pattern: { type: 'string', description: 'extract only: regular expression; its first group (or the whole match) is the value, e.g. "Order #(\\d+)"' },
        frame: { description: 'The iframe the element is in: a CSS selector of the iframe ("#payment"), its name, or part of its URL' },
        dialog: { description: 'A browser dialog (alert/confirm/prompt) this action opens: "accept" (default when given), "dismiss", or { accept, text } for a prompt' },
        timeoutMs: { type: 'number', description: 'How long to wait for the element (default 10000)' },
        actor: { type: 'string', description: 'switch_user only: the role to act as next ("main": the first user)' },
        together: { type: 'boolean', description: 'On replay this step starts at the same moment as the step before it, each user in their own browser (two users at once: record a step as one user, switch_user, record the same step as the other with together: true, then assert_users). While recording it runs after it.' },
        count: { type: 'number', description: 'assert_users: exactly this many users see the text (default 1)' },
        min: { type: 'number', description: 'assert_users: at least this many' },
        max: { type: 'number', description: 'assert_users: at most this many' },
        users: { type: 'array', items: { type: 'string' }, description: 'assert_users: which users to look at (roles, "main"); default all users of the flow' },
        download: { description: 'click / press / goto: the action downloads a file. true, or the checks to make on it: { contains, notContains, rows, columns, name, type, sheet, minBytes, extract: { name, pattern }, timeoutSec }. Texts may use {{var:x}} and {{node:id}} (a value typed earlier in this run).' },
      },
      required: ['action'],
    },
  },
  {
    name: 'automation_flow_get',
    description: 'Get a saved flow as a graph: its nodes (action, label, target, inputs, page, result) and edges (next, yes, no), plus its last run.',
    parameters: {
      type: 'object',
      properties: {
        flow: { type: 'string', description: 'Flow ID, name or path to flow.json' },
      },
      required: ['flow'],
    },
  },
  {
    name: 'automation_module_plan',
    description: 'Lay out a big module as features and flows in one call, before recording them. Example: { module: "Orders", features: [{ name: "Create order", flows: ["Create basic order", "Create rush order"] }, { name: "Order list", flows: ["Filter by status"] }], dependsOn: [["Login", "Create basic order"]] }. Empty flows are placeholders you then record one by one.',
    parameters: {
      type: 'object',
      properties: {
        module: { type: 'string', description: 'Module name (used as a prefix in descriptions)' },
        baseUrl: { type: 'string', description: 'Base URL of the app' },
        features: { type: 'array', description: 'List of { name, description?, flows: [string | { name, description, url }] }' },
        dependsOn: { type: 'array', description: 'Optional list of [beforeFlowName, afterFlowName] pairs: the first must run before the second' },
      },
      required: ['features'],
    },
  },
  {
    name: 'automation_record_status',
    description: 'Check whether a browser recording session is currently active, elapsed time, captured step count, and recently recorded actions.',
    parameters: {
      type: 'object',
      properties: {},
      required: [],
    },
  },
  {
    name: 'automation_flow_run',
    description: 'Replay a recorded test flow (flow.json) in the browser using the 5-layer self-healing engine and deterministic DOM scanning. Returns pass/fail status and step timings.',
    parameters: {
      type: 'object',
      properties: {
        flow: { type: 'string', description: 'Path to flow.json, flow ID or flow name' },
        continueOnError: { type: 'boolean', description: 'Whether to continue running remaining steps after a failure' },
        headless: { type: 'boolean', description: 'Run headlessly (default: false to view execution)' },
        inputs: { type: 'object', description: 'Values for {{input:name}} placeholders and overrides for {{secret:name}}' },
        untilNode: { type: 'string', description: 'Stop after this node id (to put the browser in that state, e.g. before recording a branch)' },
        fromNode: { type: 'string', description: 'Start at this node id instead of the start' },
        data: { type: 'string', enum: ['fresh', 'recorded'], description: 'Form data: "fresh" (default) makes new values from each field\'s data rule so repeated runs do not clash; "recorded" types the recorded values' },
        times: { type: 'number', description: 'Run the flow this many times in a row, each with different data (1-20, default 1)' },
        replayRun: { type: 'string', description: 'Run id of an earlier run: replay with exactly the data that run used (to reproduce a failure or verify a fix)' },
        dataset: { type: 'string', description: 'A CSV file in the workspace: run once per row. Column names are field names or node ids (a column "expect" = pass/fail, "var:<name>" columns set variables); other fields get fresh data' },
        env: { type: 'string', description: 'Environment to run on (automation_environments): the recorded site\'s URLs move to its base URL, and its secrets and variables are used. Default: the default environment, else the recorded URLs' },
        role: { type: 'string', description: 'User role to run as (automation_roles): signs in with the role\'s sign-in flow first (or reuses its saved sign-in). "guest" runs signed out. Default: the flow\'s role, if it has one' },
        freshSignIn: { type: 'boolean', description: 'Sign in again for the role instead of reusing the saved sign-in' },
        healing: { type: 'string', enum: ['suggest', 'auto', 'off'], description: 'When a step\'s element is not found by its selectors: "auto" (default) finds it by what it looked like when recorded, continues, and writes the new target into the flow; "suggest" only keeps it as a suggestion to accept (automation_heals); "off" fails the step' },
        visual: { type: 'string', enum: ['check', 'update', 'off'], description: 'Screenshot comparison after each step that opens a page and at the end: "check" compares with the baselines (the first run makes them; generated data, dates and numbers are masked) and a difference becomes a visual-change issue; "update" makes this run\'s screenshots the baselines. Default: the flow\'s setting, else off' },
        a11y: { description: 'Accessibility check (axe) of every page the run reaches: true (serious and critical problems become issues) or "all" (every problem)' },
        device: { type: 'string', description: 'Run as a phone or tablet: "phone", "tablet", "iPhone 14", "Pixel 7", "iPad Mini", ... (default desktop)' },
        browser: { type: 'string', enum: ['chromium', 'firefox', 'webkit'], description: 'Browser engine (default chromium, Opscode\'s browser). firefox and webkit need Playwright\'s builds installed' },
        alert: { type: 'boolean', description: 'Send the result to the alert channels (automation_alerts) like a batch run does (default false)' },
        hooks: { type: 'boolean', description: 'Run the test data setup / reset hooks (automation_hooks; default true)' },
        security: { type: 'boolean', description: 'Security checks of every page the run opens: headers, cookie flags, mixed content, forms over http, secrets in URLs, CORS (security issues)' },
        record: { type: 'string', enum: ['failures', 'always', 'off'], description: 'Screencast of the run, kept for failed runs (default) or always; shown in the report' },
        trace: { type: 'string', enum: ['failures', 'always', 'off'], description: 'Playwright trace (actions, DOM, network): failures (default, not in your own Opscode browser), always, off' },
      },
      required: ['flow'],
    },
  },
  {
    name: 'automation_flow_data',
    description: 'Show or change the test data rules of a flow\'s form fields. Each fill/select node has a rule: generate (a new realistic value of a kind every run: ' + DATA_KINDS.join(', ') + '), fixed (the recorded value: sign-in, search, codes), list (one of given values), any (select: a random option), secret. Without "rules" it lists every field with its rule, reason and sample values for the next run. Use it after recording to check the suggested rules and fix them.',
    parameters: {
      type: 'object',
      properties: {
        flow: { type: 'string', description: 'Flow ID, name or path to flow.json' },
        rules: { type: 'object', description: 'Changes: { <node id or field name>: rule }. A rule is "fixed", "any", a kind ("email", "phone", ...), a pattern ("INV-{n:6}", "{company} {tag}"), or { mode, kind, pattern, values, min, max, range: "future"|"past"|"birth" }' },
        reset: { type: 'boolean', description: 'Throw away all rules and suggest them again' },
        exports: { type: 'object', description: 'Publish field values as variables: { <node id or field name>: "customer.email" } (empty string removes). Another flow then uses rule "var:customer.email" or {{var:customer.email}}' },
        samples: { type: 'number', description: 'How many sample runs to preview (default 2, max 5)' },
      },
      required: ['flow'],
    },
  },
  {
    name: 'automation_issues',
    description: 'List tracked failures (issues) from replays: each failing node of a flow becomes an issue with the error, what the page said, failed requests, the data used, a screenshot and how to reproduce. Default: open and fixed issues. Also written to automation/issues/ISSUES.md for developers.',
    parameters: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: [...ISSUE_STATUSES, 'all'], description: 'Filter by status (default: open + fixed)' },
        flow: { type: 'string', description: 'Only issues of this flow (id or name)' },
        id: { type: 'string', description: 'Show one issue in full' },
      },
      required: [],
    },
  },
  {
    name: 'automation_issue_update',
    description: 'Change an issue: status "fixed" when a developer fixed it (the next passing run closes it, a failing one reopens it), "wont_fix", "open", or "closed"; add a note or an assignee.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Issue id, e.g. ISS-0001' },
        status: { type: 'string', enum: ISSUE_STATUSES },
        note: { type: 'string', description: 'What was done or found' },
        assignee: { type: 'string', description: 'Who works on it' },
      },
      required: ['id'],
    },
  },
  {
    name: 'automation_flow_compile',
    description: 'Compile a recorded flow.json file into a clean, human-readable Playwright test file (.spec.ts) with expect() assertions and selector fallbacks.',
    parameters: {
      type: 'object',
      properties: {
        flow: { type: 'string', description: 'Path to flow.json' },
        out: { type: 'string', description: 'Optional target path for output .spec.ts' },
      },
      required: ['flow'],
    },
  },
  {
    name: 'automation_visual_diff',
    description: 'Perform pixel-level visual regression comparison between baseline and current screenshots using pixelmatch, reporting mismatch percentage and saving diff highlighting.',
    parameters: {
      type: 'object',
      properties: {
        baseline: { type: 'string', description: 'Path to baseline reference screenshot PNG' },
        current: { type: 'string', description: 'Path to current screenshot PNG' },
        outDiff: { type: 'string', description: 'Optional path where diff image with highlighted changes will be saved' },
        threshold: { type: 'number', description: 'Matching sensitivity threshold between 0.0 and 1.0 (default 0.1)' },
      },
      required: ['baseline', 'current'],
    },
  },
  {
    name: 'automation_audit',
    description: 'Run an in-page WCAG 2.1 accessibility compliance check with axe-core on the current browser page or specified URL. Reports score, violation impacts, and remediation advice.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Optional URL to navigate to and audit. Defaults to active page.' },
      },
      required: [],
    },
  },
  {
    name: 'automation_doctor',
    description: 'Diagnose the browser automation environment: checks Node.js runtime, Opscode DevToolsActivePort CDP connection, Chrome/Chromium installation, and test packages.',
    parameters: {
      type: 'object',
      properties: {},
      required: [],
    },
  },
  {
    name: 'automation_graph_get',
    description: 'Retrieve the project automation hierarchy, features, flows, and interactive canvas layout from automation/project.json.',
    parameters: {
      type: 'object',
      properties: {},
      required: [],
    },
  },
  {
    name: 'automation_graph_save',
    description: 'Save canvas viewport coordinates, node layout positions, and dependency edges to automation/project.json.',
    parameters: {
      type: 'object',
      properties: {
        canvasLayout: {
          type: 'object',
          description: 'Layout object containing viewport, node positions, and depends-on edges',
        },
      },
      required: ['canvasLayout'],
    },
  },
  {
    name: 'automation_feature_create',
    description: 'Add a new feature node to the project automation graph (e.g. "Authentication", "Catalog", "Checkout").',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Name of the feature' },
        description: { type: 'string', description: 'Optional descriptive summary of the feature' },
      },
      required: ['name'],
    },
  },
  {
    name: 'automation_flow_create',
    description: 'Create and link a new modular test flow under a feature, generating automation/features/<feature>/<flow>/flow.json and its Playwright spec.',
    parameters: {
      type: 'object',
      properties: {
        featureId: { type: 'string', description: 'ID or name of the parent feature' },
        name: { type: 'string', description: 'Name of the test flow' },
        description: { type: 'string', description: 'Optional description of the test flow' },
        url: { type: 'string', description: 'Starting URL for this flow' },
        steps: { type: 'array', description: 'Optional initial step definitions' },
      },
      required: ['featureId', 'name'],
    },
  },
  {
    name: 'automation_flow_match',
    description: 'Fuzzy and semantic matching of user intent against saved features and flows. Returns confidence score (0.0 to 1.0) and top matching flow for deterministic reuse.',
    parameters: {
      type: 'object',
      properties: {
        intent: { type: 'string', description: 'User prompt or intent describing what to test or automate' },
      },
      required: ['intent'],
    },
  },
  {
    name: 'automation_batch_run',
    description: 'Execute a batch of automation flows across features or following "depends-on" dependency edges, updating status and reporting step results.',
    parameters: {
      type: 'object',
      properties: {
        featureId: { type: 'string', description: 'Optional feature ID to run all flows under that feature' },
        flowIds: { type: 'array', items: { type: 'string' }, description: 'Optional array of specific flow IDs to execute' },
        followDependencies: { type: 'boolean', description: 'Whether to execute flows in topological dependency order (default: true)' },
        continueOnError: { type: 'boolean', description: 'Whether to continue running subsequent flows if one fails (default: false)' },
        headless: { type: 'boolean', description: 'Run headlessly (default: false)' },
        data: { type: 'string', enum: ['fresh', 'recorded'], description: 'Form data for the flows: fresh (default) or recorded' },
        env: { type: 'string', description: 'Environment to run on (automation_environments)' },
        role: { type: 'string', description: 'Run every flow as this role (default: each flow\'s own role, if any)' },
        healing: { type: 'string', enum: ['suggest', 'auto', 'off'], description: 'Self-healing mode (see automation_flow_run)' },
        visual: { type: 'string', enum: ['check', 'update', 'off'], description: 'Screenshot comparison (see automation_flow_run)' },
        a11y: { description: 'Accessibility check of every page (see automation_flow_run)' },
        device: { type: 'string', description: 'Phone / tablet (see automation_flow_run)' },
        browser: { type: 'string', enum: ['chromium', 'firefox', 'webkit'], description: 'Browser engine (see automation_flow_run)' },
        baseUrl: { type: 'string', description: 'Run on this address instead of an environment (e.g. the app started in CI, a preview deployment)' },
        security: { type: 'boolean', description: 'Security checks of every page (see automation_flow_run)' },
        record: { type: 'string', enum: ['failures', 'always', 'off'], description: 'Screencast of failed runs (see automation_flow_run)' },
        parallel: { type: 'number', description: 'Run up to this many flows at the same time (default 1, at most 8): flows whose prerequisites are done start together, each in a browser of its own (headless, own sign-in) besides Opscode\'s browser' },
        title: { type: 'string', description: 'Name of this run in the report and alerts (e.g. "Nightly regression")' },
        report: { type: 'boolean', description: 'Write a shareable HTML report of the batch (default true)' },
        alert: { type: 'boolean', description: 'Send the result to the alert channels (default true when channels are set up; see automation_alerts)' },
      },
      required: [],
    },
  },
  {
    name: 'automation_flow_accept_fix',
    description: 'Permanently apply an AI-healed or fallback selector to a step in flow.json and recompile the Playwright test spec (.spec.ts).',
    parameters: {
      type: 'object',
      properties: {
        flow: { type: 'string', description: 'Path to flow.json, flow ID or flow name' },
        stepIndex: { type: 'number', description: 'Step index to update (1-based)' },
        healedSelector: { type: 'string', description: 'The verified healed selector string' },
        strategy: { type: 'string', description: 'Healing strategy applied (e.g. AI_REASONING, DOM_SCAN)' },
        explanation: { type: 'string', description: 'Optional explanation of why the fix was applied' },
      },
      required: ['flow', 'stepIndex', 'healedSelector'],
    },
  },
  ...MORE_TOOL_DEFS,
  ...STUDIO_TOOL_DEFS,
  ...QA_TOOL_DEFS,
  ...OPS_TOOL_DEFS,
  ...EXTRA_TOOL_DEFS,
  ...QUALITY_TOOL_DEFS,
  ...RACE_TOOL_DEFS,
  ...SERVER_TOOL_DEFS,
  ...SCRAPE_TOOL_DEFS,
];

export function resolveFlowPath(cwd, input) {
  if (!input) return null;

  // Direct path
  let p = path.resolve(cwd, input);
  if (fs.existsSync(p)) {
    if (fs.statSync(p).isDirectory()) {
      const sub = path.join(p, 'flow.json');
      if (fs.existsSync(sub)) return sub;
    } else {
      return p;
    }
  }

  // Check project.json for registered flow
  try {
    const projPath = path.resolve(cwd, 'automation', 'project.json');
    if (fs.existsSync(projPath)) {
      const proj = JSON.parse(fs.readFileSync(projPath, 'utf8'));
      const inputNorm = String(input).toLowerCase();
      for (const feat of proj.features || []) {
        for (const fl of feat.flows || []) {
          if (fl.id === input || fl.name.toLowerCase() === inputNorm || fl.id.toLowerCase() === inputNorm) {
            const resolvedPath = path.resolve(cwd, fl.flowPath);
            if (fs.existsSync(resolvedPath)) return resolvedPath;
          }
        }
      }
    }
  } catch {}

  // Check candidates under automation
  const candidates = [
    path.resolve(cwd, 'automation', input, 'flow.json'),
    path.resolve(cwd, 'automation', `${input}.json`),
    path.resolve(cwd, `${input}.json`),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) {
      if (fs.statSync(c).isDirectory()) {
        const sub = path.join(c, 'flow.json');
        if (fs.existsSync(sub)) return sub;
      } else {
        return c;
      }
    }
  }

  // Search recursively in automation/features
  try {
    const featuresDir = path.resolve(cwd, 'automation', 'features');
    if (fs.existsSync(featuresDir)) {
      const feats = fs.readdirSync(featuresDir);
      for (const feat of feats) {
        const subDir = path.join(featuresDir, feat, input);
        if (fs.existsSync(subDir)) {
          const fj = path.join(subDir, 'flow.json');
          if (fs.existsSync(fj)) return fj;
        }
      }
    }
  } catch {}

  return null;
}

// Every tool takes an optional `workspace`: the project folder to work in, when the chat runs
// somewhere else (e.g. a scheduled routine runs in its own folder).
for (const t of TOOL_DEFS) {
  if (t.parameters?.properties && !t.parameters.properties.workspace) {
    t.parameters.properties.workspace = { type: 'string', description: 'Project folder that holds automation/ (only when it is not the current workspace, e.g. in a scheduled routine)' };
  }
}

export async function runTool(name, params = {}, context = {}) {
  const cwd = params.workspace ? path.resolve(String(params.workspace).replace(/^~(?=\/|$)/, process.env.HOME || '~')) : context.cwd || process.cwd();
  if (params.workspace) context = { ...context, cwd };
  // heavy runs on the server (0.12.0, src/remote/remote.mjs)
  const srv = serverFor(cwd, name, params);
  if (srv?.missing) return { ok: false, text: 'No server set for runs: automation_server { action: "set", host: "user@server" } first (or run it here).' };
  if (srv) return runOnServer(srv, cwd, name, params, context);
  if (params.where === 'here' || params.where === 'server') params = Object.fromEntries(Object.entries(params).filter(([k]) => k !== 'where'));
  if (RACE_TOOL_NAMES.has(name)) {
    return runRaceTool(name, params, cwd, { resolveFlowPath, onProgress: context.onProgress, runTool: (n, p) => runTool(n, p, context) });
  }
  if (SERVER_TOOL_NAMES.has(name)) {
    return runServerTool(name, params, cwd);
  }
  if (MORE_TOOL_NAMES.has(name)) {
    return runMoreTool(name, params, cwd, { resolveFlowPath, runTool: (n, p) => runTool(n, p, context) });
  }
  if (SCRAPE_TOOL_NAMES.has(name)) {
    return runScrapeTool(name, params, cwd, { resolveFlowPath, runTool: (n, p) => runTool(n, p, context) });
  }
  if (QUALITY_TOOL_NAMES.has(name)) {
    return runQualityTool(name, params, cwd, { resolveFlowPath, onProgress: context.onProgress, runTool: (n, p) => runTool(n, p, context) });
  }
  if (EXTRA_TOOL_NAMES.has(name)) {
    return runExtraTool(name, params, cwd, { resolveFlowPath, onProgress: context.onProgress, runTool: (n, p) => runTool(n, p, context) });
  }
  if (OPS_TOOL_NAMES.has(name)) {
    return runOpsTool(name, params, cwd, { resolveFlowPath, runTool: (n, p) => runTool(n, p, context) });
  }
  if (QA_TOOL_NAMES.has(name)) {
    return runQaTool(name, params, cwd, { resolveFlowPath, runTool: (n, p) => runTool(n, p, context) });
  }
  if (STUDIO_TOOL_NAMES.has(name)) {
    return runStudioTool(name, params, cwd, { resolveFlowPath, runTool: (n, p) => runTool(n, p, context) });
  }

  switch (name) {
    case 'automation_record_start': {
      let branchOf = null;
      let branchBaseCount = 0;
      if (params.branchOf && typeof params.branchOf === 'object') {
        const fp = resolveFlowPath(cwd, params.branchOf.flow);
        if (!fp) return { ok: false, text: `Flow to branch from not found: ${params.branchOf.flow}` };
        const flow = ensureFlowGraph(JSON.parse(fs.readFileSync(fp, 'utf8')));
        const nodeId = params.branchOf.node || params.branchOf.nodeId;
        if (!getNode(flow, nodeId)) return { ok: false, text: `Node "${nodeId}" is not in ${path.relative(cwd, fp)}. Nodes: ${flow.steps.map((n) => n.id).join(', ')}` };
        branchOf = { flowFile: fp, nodeId, when: params.branchOf.when || 'next', replace: !!params.branchOf.replace };
        branchBaseCount = flow.steps.length;
        if (branchOf.replace) {
          branchBaseCount = cutAfter(flow, nodeId, branchOf.when).flow.steps.length;
          // put the browser where that node left it, so the recording continues from there
          if (params.branchOf.prepare !== false) {
            const prep = await runTool('automation_flow_run', { flow: fp, untilNode: nodeId, data: params.branchOf.data || 'fresh', env: params.env, role: params.role, workspace: params.workspace }, context);
            if (!prep.ok) return { ok: false, text: `Could not replay "${flow.name}" up to ${nodeId} to record from there:\n${prep.text}` };
          }
        }
      } else if (!params.url) {
        return { ok: false, text: 'Missing required parameter "url" (or "branchOf" to record a branch of a saved flow).' };
      }

      // record as a role: sign the browser in first (its saved sign-in, or its sign-in flow)
      if (params.role && !branchOf) {
        let session;
        try {
          session = await getBrowserSession({ persistent: true });
          let origin = null;
          try { origin = new URL(/^https?:/i.test(params.url) ? params.url : `https://${params.url}`).origin; } catch {}
          const r = await prepareRole(session, cwd, { role: params.role, env: null, origin, fresh: !!params.freshSignIn, resolveFlowPath });
          if (!r.ok) return { ok: false, text: `Could not sign in as ${params.role} to record: ${r.error}` };
        } finally {
          if (session && !session.isCdp) await closeSession(session).catch(() => {});
        }
      }
      const res = await startRecordingDaemon({
        role: branchOf ? null : params.role || null,
        flowName: params.flowName || params.name || (branchOf ? path.basename(path.dirname(branchOf.flowFile)) : `flow-${Date.now()}`),
        startUrl: params.url,
        cwd,
        featureName: params.featureName || null,
        featureId: params.featureId || null,
        branchOf,
        branchBaseCount,
      });
      if (!res.ok) {
        return { ok: false, text: `Failed to start recording: ${res.error}` };
      }
      const where = res.browser === 'opscode-cdp' ? "Opscode's browser (Browser tab)" : 'a browser window';
      return {
        ok: true,
        text: branchOf
          ? branchOf.replace
            ? `🔴 Recording "${res.flowName}" again from ${branchOf.nodeId} in ${where} (the browser is where ${branchOf.nodeId} left it). The steps after ${branchOf.nodeId} are replaced by what you record now. Do the actions (or call automation_step), then automation_record_stop.`
            : `🔴 Recording the "${branchOf.when}" branch from ${branchOf.nodeId} of "${res.flowName}" in ${where}.\nDo the branch's actions (or call automation_step), then automation_record_stop (pass rejoin to join the main path again).`
          : `🔴 Recording started for flow "${res.flowName}" at ${res.currentUrl || res.startUrl} in ${where}.\n\nEvery click, typed value, choice and page change is recorded as a node. Do the feature's actions in the browser, or call automation_step for each action. Then call automation_record_stop.`,
        data: res,
      };
    }

    case 'automation_record_stop': {
      const res = await stopRecording({
        cwd,
        featureName: params.featureName || null,
        featureId: params.featureId || null,
        flowName: params.flowName || null,
        rejoin: params.rejoin || null,
      });
      if (!res.ok) {
        return { ok: false, text: `Stop recording failed: ${res.error}` };
      }
      return {
        ok: true,
        text: `⏹ Recording saved: "${res.flowName}"${res.featureName ? ` in feature "${res.featureName}"` : ''}.\n- Nodes: ${res.stepCount}${res.branchCount ? `, branch edges: ${res.branchCount}` : ''}\n- Flow: ${path.relative(cwd, res.flowFile)}\n- Playwright spec: ${path.relative(cwd, res.specFile)}${res.salvaged ? '\n(The recorder had stopped; saved what it had recorded.)' : ''}\n\nReplay it with automation_flow_run, or see it in the Graph tab.`,
        data: res,
      };
    }

    case 'automation_record_status': {
      const status = await getRecordingStatus();
      if (!status.isRecording) {
        return { ok: true, text: `No active recording session is currently in progress.${status.lastSaved ? ` Last saved: "${status.lastSaved.flowName}" (${status.lastSaved.stepCount} nodes).` : ''}`, data: status };
      }

      const recent = (status.lastSteps || []).map((s) => `${s.id}. [${s.action}] ${s.label || s.description || ''}`).join('\n');
      return {
        ok: true,
        text: `🔴 Recording in progress${status.alive ? '' : ' (recorder process is gone: stop to save what was recorded)'}:\n- Flow: ${status.flowName}\n- Page: ${status.currentUrl || status.startUrl}\n- Nodes: ${status.stepCount}\n- Status: ${status.isPaused ? 'Paused' : status.status}\n\nRecent nodes:\n${recent || '(none yet)'}`,
        data: status,
      };
    }

    case 'automation_step': {
      return performStep(params, { cwd });
    }

    case 'automation_flow_get': {
      const fp = resolveFlowPath(cwd, params.flow);
      if (!fp) return { ok: false, text: `Flow not found: ${params.flow}` };
      const flow = ensureFlowGraph(JSON.parse(fs.readFileSync(fp, 'utf8')));
      const graph = summarizeFlowGraph(flow);
      let lastRun = null;
      try {
        const runs = JSON.parse(fs.readFileSync(path.join(cwd, 'automation', 'runs', 'latest-run.json'), 'utf8'));
        if (runs && (runs.flowPath === fp || runs.flowId === flow.id)) {
          lastRun = { ok: runs.ok, at: runs.timestamp, path: runs.path, results: (runs.results || []).map((r) => ({ nodeId: r.nodeId, status: r.status, error: r.error, outcome: r.outcome })) };
        }
      } catch {}
      const lines = graph.nodes.map((n) => {
        const outs = graph.edges.filter((e) => e.source === n.id).map((e) => `${e.kind === 'next' ? '' : e.kind + ':'}${e.target}`).join(', ');
        return `${n.id} [${n.action}] ${n.label}${n.inputs?.value != null ? ` = "${n.inputs.value}"` : ''}${outs ? ` → ${outs}` : ''}`;
      });
      return {
        ok: true,
        text: `Flow "${flow.name}" (${graph.nodes.length} nodes, ${graph.edges.length} edges), file ${path.relative(cwd, fp)}:\n${lines.join('\n')}`,
        data: { id: flow.id, name: flow.name, feature: flow.feature, flowPath: path.relative(cwd, fp), startUrl: flow.startUrl, endUrl: flow.endUrl, ...graph, lastRun },
      };
    }

    case 'automation_module_plan': {
      if (!Array.isArray(params.features) || !params.features.length) {
        return { ok: false, text: 'Missing "features": a list of { name, flows: [...] }.' };
      }
      const created = [];
      const flowIdsByName = new Map();
      let project = loadProject(cwd);
      if (params.baseUrl && !project.baseUrl) {
        project.baseUrl = params.baseUrl;
        saveProject(cwd, project);
      }
      for (const f of params.features) {
        if (!f || !f.name) continue;
        project = loadProject(cwd);
        let feature = project.features.find((x) => x.name.toLowerCase() === String(f.name).toLowerCase());
        if (!feature) {
          feature = createFeature(cwd, { name: f.name, description: f.description || (params.module ? `${params.module} module` : '') }).feature;
        }
        for (const fl of f.flows || []) {
          const spec = typeof fl === 'string' ? { name: fl } : fl;
          if (!spec?.name) continue;
          project = loadProject(cwd);
          const existing = project.features.flatMap((x) => x.flows || []).find((x) => x.name.toLowerCase() === spec.name.toLowerCase());
          if (existing) {
            flowIdsByName.set(spec.name.toLowerCase(), existing.id);
            continue;
          }
          const res = createFlow(cwd, { featureId: feature.id, name: spec.name, description: spec.description || '', url: spec.url || '' });
          flowIdsByName.set(spec.name.toLowerCase(), res.flow.id);
          created.push(`${feature.name} / ${spec.name}`);
        }
      }
      let deps = 0;
      if (Array.isArray(params.dependsOn) && params.dependsOn.length) {
        project = loadProject(cwd);
        const all = project.features.flatMap((x) => x.flows || []);
        const idOf = (n) => flowIdsByName.get(String(n).toLowerCase()) || all.find((x) => x.name.toLowerCase() === String(n).toLowerCase() || x.id === n)?.id;
        const edges = (project.canvasLayout?.edges || []).filter((e) => e.type === 'depends-on');
        for (const pair of params.dependsOn) {
          const [a, b] = Array.isArray(pair) ? pair : [pair?.before, pair?.after];
          const ia = idOf(a), ib = idOf(b);
          if (!ia || !ib) continue;
          const id = `dep-flow:${ia}-flow:${ib}`;
          if (!edges.some((e) => e.id === id)) { edges.push({ id, source: `flow:${ia}`, target: `flow:${ib}`, type: 'depends-on' }); deps++; }
        }
        updateCanvasLayout(cwd, { edges });
      }
      const p2 = loadProject(cwd);
      const outline = p2.features.map((f) => `- ${f.name}: ${(f.flows || []).map((x) => `${x.name} (${x.stepCount || 0} nodes)`).join(', ') || '(no flows)'}`).join('\n');
      return {
        ok: true,
        text: `Module ${params.module ? `"${params.module}" ` : ''}laid out: ${created.length} new flows${deps ? `, ${deps} dependencies` : ''}.\n${outline}\n\nRecord each flow with automation_record_start (flowName and featureName as above).`,
        data: { created, dependencies: deps, features: p2.features.map((f) => ({ id: f.id, name: f.name, flows: (f.flows || []).map((x) => ({ id: x.id, name: x.name, stepCount: x.stepCount })) })) },
      };
    }

    case 'automation_flow_run': {
      if (!params.flow) {
        return { ok: false, text: 'Missing required parameter "flow" (path to flow.json, flow ID, or flow name).' };
      }

      const flowPath = resolveFlowPath(cwd, params.flow);
      if (!flowPath) {
        return { ok: false, text: `Flow file not found: ${params.flow}. Looked under ${cwd} and automation project graph.` };
      }

      const recNow = await getRecordingStatus();
      if (recNow.isRecording && recNow.alive) {
        return { ok: false, text: `A recording ("${recNow.flowName}") is running; replaying now would record the replay. Stop it first (automation_record_stop).` };
      }
      if (params.dataset) return runDataset(params, cwd, { resolveFlowPath });

      let startUrl;
      let flowData = null;
      try {
        flowData = JSON.parse(fs.readFileSync(flowPath, 'utf8'));
        startUrl = flowData.startUrl || (flowData.steps && flowData.steps[0] && (flowData.steps[0].url || flowData.steps[0].value));
        if (startUrl && !/^https?:\/\//i.test(startUrl) && startUrl !== 'about:blank' && !startUrl.startsWith('file://')) {
          startUrl = 'https://' + startUrl;
        }
      } catch {}
      let rc;
      try {
        rc = runContext(cwd, params, flowData, { resolveFlowPath });
      } catch (e) {
        return { ok: false, text: e.message };
      }
      startUrl = rc.startUrl(flowData) || startUrl;

      let session;
      try {
        session = await rc.open(params.fromNode ? undefined : startUrl, { headless: params.headless ?? false });
      } catch (err) {
        return { ok: false, text: /not installed for Playwright|Unknown (device|browser)/.test(err.message) ? err.message : `Failed to connect to browser session: ${err.message}` };
      }

      const times = Math.max(1, Math.min(20, Number(params.times) || 1));
      try {
        const runs = [];
        let signIn = null;
        if (rc.role) {
          signIn = await rc.prepare(session);
          if (!signIn.ok) return { ok: false, text: `Could not run as ${rc.role}: ${signIn.error}`, data: { signIn } };
        }
        const once = () => runFlow(session, flowPath, {
          cwd,
          continueOnError: !!params.continueOnError,
          onProgress: context.onProgress,
          inputs: params.inputs || {},
          untilNode: params.untilNode || null,
          fromNode: params.fromNode || null,
          dataMode: params.data === 'recorded' ? 'recorded' : 'fresh',
          replayRun: params.replayRun || null,
          ...cleanOpts(rc.runOpts),
        });
        // test data setup and reset (automation/hooks.json); not for partial runs
        const useHooks = params.hooks !== false && !params.untilNode && !params.fromNode;
        const hookCtx = { flow: flowData, envName: rc.env?.name, baseUrl: rc.env?.baseUrl };
        const hookNotes = [];
        if (useHooks) {
          const h = await runHooks(cwd, 'beforeAll', hookCtx);
          if (h.results.length) hookNotes.push(hooksText('Before all', h));
          if (!h.ok) return { ok: false, text: `Setup failed, the flow did not run. ${hooksText('Before all', h)}${h.results.find((x) => !x.ok)?.output ? `\n${h.results.find((x) => !x.ok).output}` : ''}`, data: { hooks: h } };
        }
        for (let t = 0; t < times; t++) {
          if (useHooks) {
            const h = await runHooks(cwd, 'beforeEach', hookCtx);
            if (h.results.length && t === 0) hookNotes.push(hooksText('Before each run', h));
            if (!h.ok) {
              await runHooks(cwd, 'afterAll', hookCtx);
              return { ok: false, text: `Setup failed, the flow did not run. ${hooksText('Before each run', h)}${h.results.find((x) => !x.ok)?.output ? `\n${h.results.find((x) => !x.ok).output}` : ''}`, data: { hooks: h } };
            }
          }
          if ((t > 0 || rc.role) && startUrl && session.page && !params.fromNode) {
            await session.page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
          }
          let r = await once();
          // a saved sign-in that has expired fails early: sign in again and run once more
          if (!r.ok && signIn?.how === 'saved' && (r.results.findIndex((x) => x.status === 'failed') <= 2)) {
            signIn = await rc.prepare(session, rc.role, { fresh: true });
            if (signIn.ok) {
              if (startUrl) await session.page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
              r = await once();
              r.signedInAgain = true;
            }
          }
          runs.push(r);
          if (useHooks) {
            const h = await runHooks(cwd, 'afterEach', { ...hookCtx, runId: r.runId });
            if (h.results.length && (t === 0 || !h.ok)) hookNotes.push(hooksText('After each run', h));
          }
        }
        if (useHooks) {
          const h = await runHooks(cwd, 'afterAll', hookCtx);
          if (h.results.length) hookNotes.push(hooksText('After all', h));
        }
        const res = runs[runs.length - 1];

        // Update project.json run status if registered
        try {
          const project = loadProject(cwd);
          const relPath = path.relative(cwd, flowPath);
          for (const feat of project.features) {
            for (const fl of feat.flows || []) {
              if (fl.flowPath === relPath || fl.id === params.flow || fl.name === params.flow) {
                fl.lastRunStatus = res.ok ? 'pass' : 'fail';
                fl.lastRunDurationMs = res.durationMs;
                fl.lastRunAt = new Date().toISOString();
                fl.lastRunId = res.runId;
                if (res.runDir) {
                  fl.lastRunSummaryPath = path.relative(cwd, path.join(res.runDir, 'run-summary.json'));
                }
              }
            }
          }
          saveProject(cwd, project);
        } catch {}

        const dataLine = (r) => (r.dataUsed || []).filter((d) => d.source !== 'recorded' && d.source !== 'secret').map((d) => `${d.field} = "${d.value}"`).join(', ');
        const issueText = (r) => {
          const i = r.issues || {};
          const parts = [];
          if (i.opened?.length) parts.push(`new issue ${i.opened.join(', ')}`);
          if (i.updated?.length) parts.push(`seen again ${i.updated.join(', ')}`);
          if (i.reopened?.length) parts.push(`REOPENED (regression) ${i.reopened.join(', ')}`);
          if (i.closed?.length) parts.push(`verified fixed and closed ${i.closed.join(', ')}`);
          return parts.length ? `Issues: ${parts.join('; ')}.` : '';
        };
        if (times > 1) {
          const lines = runs.map((r, i) => `  ${i + 1}. ${r.ok ? 'PASS' : 'FAIL'} ${r.runId}${r.ok ? '' : ` at ${(r.results.find((x) => x.status === 'failed') || {}).nodeId}: ${(r.results.find((x) => x.status === 'failed') || {}).error || ''}`}${dataLine(r) ? `\n     data: ${dataLine(r)}` : ''}${issueText(r) ? `\n     ${issueText(r)}` : ''}`);
          const passed = runs.filter((r) => r.ok).length;
          return {
            ok: passed === runs.length,
            text: `${passed}/${runs.length} runs passed with different data:\n${lines.join('\n')}`,
            data: { runs: runs.map((r) => ({ runId: r.runId, ok: r.ok, summary: r.summary, dataUsed: r.dataUsed, issues: r.issues, heals: r.heals, failed: r.results.filter((x) => x.status === 'failed').map(({ networkCalls, consoleErrors, ...x }) => x) })) },
          };
        }

        const healText = (r) => (r.heals || []).length
          ? `Self-healed ${r.heals.length} step(s): ${r.heals.map((h) => `${h.nodeId} "${h.label}": ${h.from} → ${h.to} (${h.id}${h.applied ? ', written into the flow' : ''})`).join('; ')}.${r.heals.some((h) => !h.applied) ? ' Check them: automation_heal_apply accept (or reject if it is the wrong element).' : ''}`
          : '';
        const checksText = (r) => {
          const parts = [];
          const vis = r.visual || [];
          if (vis.length) {
            const changed = vis.filter((v) => v.status === 'changed');
            const fresh = vis.filter((v) => v.status === 'new' || v.status === 'updated');
            parts.push(`Screenshots: ${vis.length} checked${changed.length ? `, ${changed.length} look different (${changed.map((v) => `${v.nodeId} ${v.diffPercent}%`).join(', ')}: approve with automation_visual_approve if intended)` : ''}${fresh.length ? `, ${fresh.length} new baseline(s)` : ''}.`);
          }
          const a = (r.a11y || []).filter((p) => p.problems?.length);
          if (r.a11y?.length) parts.push(`Accessibility: ${r.a11y.length} page(s) checked${a.length ? `; problems on ${a.map((p) => `${p.page} (${p.problems.map((x) => x.rule).join(', ')})`).join('; ')}` : ', no serious problems'}.`);
          if (r.speed?.length) parts.push(`Slow: ${r.speed.map((x) => `${x.page || x.nodeId} ${x.metric} ${x.value} ms (limit ${x.limit})`).join('; ')}.`);
          if (r.security) parts.push(`Security: ${r.security.pages} page(s) checked${r.security.findings.length ? `; ${r.security.findings.map((f) => `${f.rule} (${f.scope}): ${f.detail}`).join('; ')}` : ', no problems'}.`);
          if (r.recording || r.trace) parts.push(`Recording of the failure kept${r.trace ? ` with a Playwright trace (${r.trace})` : ''}: see the report.`);
          if (r.scrapes?.length) parts.push(`Scraped: ${r.scrapes.map((x) => `${x.scraper} ${x.count} item(s) (+${x.added} −${x.removed} ~${x.changed})${x.failedChecks.length ? `, failed checks: ${x.failedChecks.join('; ')}` : ''}`).join('; ')}.`);
          return parts.join('\n');
        };
        const stepSummary = res.results.map(r => `  - ${r.nodeId || 'Step ' + r.stepIndex} [${r.action}] ${r.label || ''}: ${r.status.toUpperCase()} (${r.durationMs}ms)${r.outcome !== undefined ? ` → ${r.outcome ? 'yes' : 'no'}` : ''}${r.healed ? ' [Self-Healed: ' + r.healedStrategy + ']' : ''}${r.error ? ' -> ' + r.error : ''}`).join('\n');
        // Keep the result line small (the app keeps 64 KB of output): drop per-step network logs.
        res.results = res.results.map(({ networkCalls, consoleErrors, ...r }) => ({ ...r, networkCallCount: (networkCalls || []).length, consoleErrorCount: (consoleErrors || []).length }));

        let alertLine = '';
        if (params.alert && readAlerts(cwd).channels.length) {
          const failed = res.results.find((x) => x.status === 'failed');
          const one = { totalFlows: 1, env: res.env, role: res.role, results: [{ flowName: res.flowName, status: res.ok ? 'pass' : 'fail', runId: res.runId, issues: res.issues, failedStep: failed ? { label: failed.label || failed.description, error: String(failed.error || '').split('\n')[0] } : undefined }] };
          try { alertLine = sentText(await sendAlert(cwd, runAlert(cwd, one, { title: res.flowName, on: readAlerts(cwd).on, report: res.report }))); } catch (e) { alertLine = `Alert not sent: ${e.message}`; }
        }
        return {
          ok: res.ok,
          text: `Test Run ${res.ok ? 'PASSED' : 'FAILED'}${rc.label ? ` (${rc.label})` : ''}: ${res.summary}${hookNotes.length ? `\nTest data: ${hookNotes.join(' · ')}` : ''}${res.report ? `\nReport: ${res.report}` : ''}${alertLine ? `\n${alertLine}` : ''}${signIn ? `\nSigned in as ${rc.role}: ${signIn.how === 'saved' ? 'saved sign-in' : signIn.how}${res.signedInAgain ? ' (signed in again: the saved one had expired)' : ''}.` : ''}${healText(res) ? `\n${healText(res)}` : ''}${checksText(res) ? `\n${checksText(res)}` : ''}${res.actors?.length ? `\nOther users: ${res.actors.join(', ')} (each in a browser of their own)` : ''}${(res.together || []).map((g) => `\nAt the same moment: ${g.users.join(' and ')} (${g.spreadMs} ms apart)${g.serverErrors?.length ? `; server error: ${g.serverErrors.slice(0, 3).map((e) => `${e.user} got ${e.status} on ${e.method} ${String(e.url).replace(/^https?:\/\/[^/]+/, '')}`).join(', ')}` : ''}`).join('')}${(res.downloads || []).map((d) => `\nDownloaded ${d.name} (${d.type}${d.pages ? `, ${d.pages} page(s)` : ''}${d.rows != null ? `, ${d.rows} row(s)` : ''}) → ${d.file}${d.checks.length ? `: ${d.checks.map((c) => `${c.ok ? '✓' : '✗'} ${c.detail}`).join('; ')}` : ''}`).join('')}\n\nStep breakdown:\n${stepSummary}${dataLine(res) ? `\n\nData used (${res.replayRun ? `same as ${res.replayRun}` : res.dataMode}): ${dataLine(res)}` : ''}${(res.results.find((x) => x.status === 'failed')?.pageMessages || []).length ? `\nPage said: ${res.results.find((x) => x.status === 'failed').pageMessages.map((m) => `"${m}"`).join(', ')}` : ''}${issueText(res) ? `\n${issueText(res)}` : ''}`,
          data: res,
        };
      } finally {
        await session.close();
      }
    }

    case 'automation_flow_compile': {
      if (!params.flow) {
        return { ok: false, text: 'Missing required parameter "flow" (path to flow.json).' };
      }

      const flowPath = resolveFlowPath(cwd, params.flow);
      if (!flowPath) {
        return { ok: false, text: `Flow file not found: ${params.flow}` };
      }

      const res = compileFlowFile(flowPath, params.out ? path.resolve(cwd, params.out) : undefined, { withFallbacks: true });
      return {
        ok: true,
        text: `Compiled ${res.stepCount} steps into Playwright spec: ${path.relative(cwd, res.specFile)}`,
        data: res,
      };
    }

    case 'automation_flow_accept_fix': {
      if (!params.flow || !params.stepIndex || !params.healedSelector) {
        return { ok: false, text: 'Missing required parameters: flow, stepIndex, and healedSelector.' };
      }
      const flowPath = resolveFlowPath(cwd, params.flow);
      if (!flowPath) {
        return { ok: false, text: `Flow file not found: ${params.flow}` };
      }
      const res = commitHealedFlow(flowPath, Number(params.stepIndex), {
        healedSelector: params.healedSelector,
        strategy: params.strategy || 'AI_REASONING',
        confidence: params.confidence || 0.95,
        explanation: params.explanation,
      });
      return {
        ok: true,
        text: `Applied AI fix to step ${params.stepIndex} and recompiled spec: ${path.relative(cwd, res.specFile || res.flowFilePath)}`,
        data: res,
      };
    }

    case 'automation_visual_diff': {
      if (!params.baseline || !params.current) {
        return { ok: false, text: 'Missing required parameters "baseline" and/or "current".' };
      }

      const baselinePath = path.resolve(cwd, params.baseline);
      const currentPath = path.resolve(cwd, params.current);

      if (!fs.existsSync(baselinePath)) {
        return { ok: false, text: `Baseline file not found: ${baselinePath}` };
      }
      if (!fs.existsSync(currentPath)) {
        return { ok: false, text: `Current file not found: ${currentPath}` };
      }

      const res = await compareImages(baselinePath, currentPath, {
        threshold: params.threshold ?? 0.1,
        outDiffPath: params.outDiff ? path.resolve(cwd, params.outDiff) : undefined,
      });

      return {
        ok: res.ok,
        text: res.message,
        data: res,
      };
    }

    case 'automation_audit': {
      const session = activeBrowserSession || await getBrowserSession({
        url: params.url,
        headless: false,
      });

      try {
        const res = await auditPage(session, { url: params.url });
        const violationDetails = res.violations.map(v => `  - [${v.impact.toUpperCase()}] ${v.rule}: ${v.description} (${v.nodesCount} elements affected)\n    Help: ${v.helpUrl}`).join('\n');

        return {
          ok: true,
          text: `Accessibility Audit Complete:\n${res.summary}\n\nWCAG Rating: ${res.wcagLevel}\nScore: ${res.score}/100\n\nViolations (${res.violationsCount}):\n${violationDetails || '  None! Page passed all checks.'}`,
          data: res,
        };
      } finally {
        if (!activeBrowserSession && !session.isCdp) {
          await closeSession(session);
        }
      }
    }

    case 'automation_doctor': {
      const res = await runDoctor();
      const checkLines = res.checks.map(c => `  ${c.ok ? '✔' : c.isWarning ? '⚠' : '❌'} ${c.name}: ${c.detail}${c.fix ? ` (Fix: ${c.fix})` : ''}`).join('\n');

      return {
        ok: res.ok,
        text: `Automation Studio Doctor Diagnostics:\n\n${checkLines}\n\n${res.summary}`,
        data: res,
      };
    }

    case 'automation_graph_get': {
      const project = loadProject(cwd);
      const totalFlows = project.features.reduce((acc, f) => acc + (f.flows?.length || 0), 0);
      return {
        ok: true,
        text: `Automation Graph loaded:\n- Project: "${project.name}" (ID: ${project.id})\n- Features: ${project.features.length}\n- Flows: ${totalFlows}\n- Canvas nodes: ${project.canvasLayout?.nodes?.length || 0}\n- Canvas edges: ${project.canvasLayout?.edges?.length || 0}`,
        data: project,
      };
    }

    case 'automation_graph_save': {
      if (!params.canvasLayout || typeof params.canvasLayout !== 'object') {
        return { ok: false, text: 'Missing required parameter "canvasLayout".' };
      }
      const project = updateCanvasLayout(cwd, params.canvasLayout);
      return {
        ok: true,
        text: `Canvas layout saved: ${project.canvasLayout?.nodes?.length || 0} nodes, ${project.canvasLayout?.edges?.length || 0} edges.`,
        data: project,
      };
    }

    case 'automation_feature_create': {
      if (!params.name) {
        return { ok: false, text: 'Missing required parameter "name".' };
      }
      const res = createFeature(cwd, { name: params.name, description: params.description });
      return {
        ok: true,
        text: `Feature "${res.feature.name}" (ID: ${res.feature.id}) added to automation graph.`,
        data: res,
      };
    }

    case 'automation_flow_create': {
      if (!params.name || !params.featureId) {
        return { ok: false, text: 'Missing required parameters "featureId" and/or "name".' };
      }
      const res = createFlow(cwd, {
        featureId: params.featureId,
        name: params.name,
        description: params.description,
        steps: params.steps,
        url: params.url,
      });
      return {
        ok: true,
        text: `Flow "${res.flow.name}" (ID: ${res.flow.id}) created under feature "${res.feature.name}".\n- Flow JSON: ${res.flow.flowPath}\n- Spec: ${res.flow.specPath}`,
        data: res,
      };
    }

    case 'automation_flow_match': {
      if (!params.intent) {
        return { ok: false, text: 'Missing required parameter "intent".' };
      }
      const res = matchFlow(cwd, params.intent);
      if (res.matched && res.flow) {
        return {
          ok: true,
          text: `Found existing saved automation "${res.flow.name}" (${res.flow.stepCount} steps, confidence ${res.confidence}). Parent feature: "${res.flow.featureName}".`,
          data: res,
        };
      }
      return {
        ok: true,
        text: `No confident match found (top confidence: ${res.confidence}). Suggested candidate: ${res.flow ? res.flow.name : 'none'}.`,
        data: res,
      };
    }

    case 'automation_flow_data': {
      const fp = resolveFlowPath(cwd, params.flow);
      if (!fp) return { ok: false, text: `Flow not found: ${params.flow}` };
      const flow = ensureFlowGraph(JSON.parse(fs.readFileSync(fp, 'utf8')));
      const fields = flow.steps.filter((s) => s.action === 'fill' || s.action === 'select');
      if (!fields.length) return { ok: true, text: `Flow "${flow.name}" has no form fields.`, data: { fields: [] } };
      let changed = false;
      if (params.reset) {
        for (const s of fields) delete s.data;
        changed = true;
      }
      const before = JSON.stringify(fields.map((s) => s.data || null));
      applyDataRules(flow);
      if (JSON.stringify(fields.map((s) => s.data || null)) !== before) changed = true;
      const errors = [];
      for (const [key, rule] of Object.entries(params.rules || {})) {
        const k = String(key).toLowerCase();
        const node = fields.find((s) => s.id.toLowerCase() === k) || fields.find((s) => String(s.fieldName || s.label || '').toLowerCase() === k)
          || fields.find((s) => String(s.fieldName || s.label || '').toLowerCase().includes(k));
        if (!node) { errors.push(`No field "${key}"`); continue; }
        try {
          node.data = normalizeRule(rule, typeof rule === 'object' ? node.data : {});
          changed = true;
        } catch (e) {
          errors.push(`${key}: ${e.message}`);
        }
      }
      for (const [key, name] of Object.entries(params.exports || {})) {
        const k = String(key).toLowerCase();
        const node = fields.find((s) => s.id.toLowerCase() === k) || fields.find((s) => String(s.fieldName || s.label || '').toLowerCase() === k);
        if (!node) { errors.push(`No field "${key}"`); continue; }
        if (name) node.exportAs = String(name); else delete node.exportAs;
        changed = true;
      }
      if (changed) {
        fs.writeFileSync(fp, JSON.stringify(flow, null, 2), 'utf8');
        // keep the Playwright spec next to the flow in step with the rules
        try {
          for (const f of fs.readdirSync(path.dirname(fp))) if (f.endsWith('.spec.ts')) fs.writeFileSync(path.join(path.dirname(fp), f), compileFlowToSpec(flow), 'utf8');
        } catch {}
      }
      const nSamples = Math.max(1, Math.min(5, Number(params.samples) || 2));
      const history = readHistory(cwd);
      const samples = Array.from({ length: nSamples }, (_, i) => planRunData(flow, { history, seed: (Date.now() + i * 7919) >>> 0 }));
      const rows = fields.map((s) => {
        const vals = samples.map((p) => p.values[s.id]?.value ?? (p.values[s.id]?.source === 'any' ? '(any option)' : null)).filter((v) => v != null);
        const shown = s.sensitive || s.data?.mode === 'secret' ? '••••' : s.value;
        return { nodeId: s.id, field: s.fieldName || s.label, action: s.action, recorded: shown, rule: s.data, ruleText: describeRule(s.data), why: s.data?.why || '', samples: vals, exportAs: s.exportAs || undefined };
      });
      const lines = rows.map((r) => `${r.nodeId} ${r.field}: ${r.ruleText}${r.why ? ` (${r.why})` : ''}; recorded "${r.recorded}"${r.samples.length ? ` → next runs e.g. ${r.samples.map((v) => `"${v}"`).join(', ')}` : ''}${r.exportAs ? ` · publishes {{var:${r.exportAs}}}` : ''}`);
      return {
        ok: errors.length === 0,
        text: `Test data of "${flow.name}"${changed ? ' (saved)' : ''}:\n${lines.join('\n')}${errors.length ? `\n\nProblems: ${errors.join('; ')}` : ''}\n\nModes: ${DATA_MODES.join(', ')}. Kinds: ${DATA_KINDS.join(', ')}.`,
        data: { flowId: flow.id, fields: rows, saved: changed },
      };
    }

    case 'automation_issues': {
      if (params.id) {
        const issue = listIssues(cwd, { status: 'all' }).find((i) => i.id.toLowerCase() === String(params.id).toLowerCase());
        if (!issue) return { ok: false, text: `Issue ${params.id} not found.` };
        const { fingerprint, runs, ...rest } = issue;
        return { ok: true, text: `${issueLine(issue)}\nError: ${issue.error}\nReproduce: ${issue.reproduce}`, data: { ...rest, runs: (runs || []).slice(-5) } };
      }
      const list = listIssues(cwd, { status: params.status, flow: params.flow });
      const all = listIssues(cwd, { status: 'all' });
      const count = (st) => all.filter((i) => i.status === st).length;
      return {
        ok: true,
        text: list.length
          ? `${list.length} issue(s) (open ${count('open')}, fixed ${count('fixed')}, closed ${count('closed')}). Details for developers: automation/issues/ISSUES.md\n${list.map(issueLine).join('\n')}`
          : `No ${params.status && params.status !== 'all' ? params.status + ' ' : 'open '}issues${params.flow ? ` for ${params.flow}` : ''}. (closed: ${count('closed')})`,
        data: { counts: { open: count('open'), fixed: count('fixed'), closed: count('closed'), wont_fix: count('wont_fix') }, issues: list.map(({ fingerprint, runs, ...i }) => i) },
      };
    }

    case 'automation_issue_update': {
      try {
        const issue = updateIssue(cwd, params.id, { status: params.status, note: params.note, assignee: params.assignee, by: context.by || 'agent' });
        const next = issue.status === 'fixed' ? ` Run the flow again to verify: ${issue.reproduce} (same data) or automation_flow_run { "flow": "${issue.flow.id}" } (fresh data).` : '';
        return { ok: true, text: `${issueLine(issue)}${next}`, data: { id: issue.id, status: issue.status, assignee: issue.assignee } };
      } catch (e) {
        return { ok: false, text: e.message };
      }
    }

    case 'automation_batch_run': {
      const res = await batchRunFlows(cwd, {
        featureId: params.featureId,
        flowIds: params.flowIds,
        followDependencies: params.followDependencies ?? true,
        continueOnError: params.continueOnError ?? false,
        headless: params.headless ?? false,
        onProgress: context.onProgress,
        dataMode: params.data === 'recorded' ? 'recorded' : 'fresh',
        envParams: { env: params.env, baseUrl: params.baseUrl, role: params.role, healing: params.healing, visual: params.visual, a11y: params.a11y, security: params.security, record: params.record, device: params.device, browser: params.browser },
        parallel: params.parallel,
        resolveFlowPath,
      });
      if (!res.batchId) return { ok: res.ok, text: res.summary, data: res };
      res.title = params.title || 'Test run';
      const extra = [];
      if (params.report !== false) {
        try {
          res.report = writeBatchReport(cwd, res, { share: true, title: res.title }).file;
          extra.push(`Report: ${res.report}`);
        } catch (e) { extra.push(`Report not written: ${e.message}`); }
      }
      if (params.alert !== false && readAlerts(cwd).channels.length) {
        try {
          const a = runAlert(cwd, res, { title: res.title, on: readAlerts(cwd).on, report: res.report });
          res.alerts = a ? await sendAlert(cwd, a) : [];
          if (res.alerts.length) extra.push(sentText(res.alerts));
        } catch (e) { extra.push(`Alert not sent: ${e.message}`); }
      }
      try { fs.writeFileSync(batchFile(cwd, res.batchId), JSON.stringify(res, null, 2), 'utf8'); } catch {}
      const failedLines = res.results.filter((r) => r.status === 'fail').map((r) => `  ✗ ${r.flowName}${r.failedStep ? `: "${r.failedStep.label}" ${r.failedStep.error}` : ''}`);
      return {
        ok: res.ok,
        text: [res.summary, res.poolError, ...failedLines, ...(res.hooks || []).map((h) => `Test data: ${h}`), ...extra].filter(Boolean).join('\n'),
        data: res,
      };
    }

    default:
      return { ok: false, text: `Unknown tool "${name}".` };
  }
}
