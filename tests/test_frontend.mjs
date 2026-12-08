import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createContext, runInContext } from "node:vm";

const script = readFileSync(new URL("../app/static/app.js", import.meta.url), "utf8");

function loadApp(globals = {}) {
  const nodes = new Map();
  function element() {
    const classes = new Set();
    return {
      classes,
      children: [],
      style: {},
      classList: {
        add: (name) => classes.add(name),
        remove: (name) => classes.delete(name),
        toggle(name, enabled) {
          if (enabled) classes.add(name);
          else classes.delete(name);
        },
      },
      append(child) { this.children.push(child); },
      replaceChildren() { this.children = []; },
      querySelector() { return null; },
      querySelectorAll() { return []; },
    };
  }
  function node(id) {
    if (!nodes.has(id)) nodes.set(id, element());
    return nodes.get(id);
  }
  const context = createContext({
    AbortSignal,
    clearTimeout() {},
    window: { addEventListener() {} },
    document: {
      getElementById: node,
      createTextNode: (text) => text,
      createElement: element,
    },
    ...globals,
  });
  runInContext(script, context);
  return { node, nodes, run: (code) => runInContext(code, context) };
}

test("connection results follow the controls inside the configuration card", () => {
  const html = readFileSync(new URL("../app/static/index.html", import.meta.url), "utf8");
  const card = html.match(/<details\b[^>]*id="config-details"[^>]*>[\s\S]*?<\/details>/)?.[0];
  assert.match(card, /id="cfg-msg"><\/span>\s*<\/div>\s*<div\b[^>]*id="connection-results"/);
  assert.equal(html.match(/id="connection-results"/g)?.length, 1);
});

test("blocked storage hides export until recovery", () => {
  const { node, run } = loadApp();
  for (const id of ["storage-recovery", "single-form", "batch-form"]) {
    node(id).querySelector = () => ({});
  }
  run('renderStorage({ load_error: "状态文件损坏" })');
  assert(node("backup-export").classes.has("hidden"));
  run("renderStorage({})");
  assert(!node("backup-export").classes.has("hidden"));
});

test("a completed batch shows skipped count and styles skipped and stopped logs", () => {
  const { node, run } = loadApp();
  run(`
    renderStepper = renderBatchDetails = renderAccounts = () => {};
    renderJob({
      run_id: "test", step: "partial", total_count: 2,
      completed_count: 0, failed_count: 0, cancelled_count: 1, skipped_count: 1, reconcile_count: 0,
      items: [{ status: "cancelled" }, { status: "skipped" }],
      events: [{ id: 1, message: "⏹ 已取消" }, { id: 2, message: "⏭ 已跳过" }],
    });
  `);
  assert.match(node("job-stats-text").textContent, /已取消 1.*已跳过 1/);
  assert.equal(node("job-logs").children.length, 2);
  assert(node("job-logs").children.every((row) => row.classes.has("warn")));
});

test("first poll refreshes accounts even if the job is already complete", async () => {
  const timers = [];
  const calls = [];
  const completed = { running: false, step: "done", items: [{ entry_id: "a", status: "success" }] };
  const { run } = loadApp({
    completed,
    setTimeout: (callback) => timers.push(callback),
    fetch: async (url) => {
      calls.push(url);
      return { ok: true, json: async () => ({ job: completed, accounts: [{ id: "a", last_status: "success" }] }) };
    },
  });
  run(`
    renderJob = (job) => { state.job = job; };
    renderAccounts = renderStorage = showToast = () => {};
    state.job = completed;
    ensurePolling(true);
  `);
  await timers.shift()();
  assert.deepEqual(calls, ["/api/jobs/status?after_log_id=0"]);
  assert.equal(run("state.accounts[0].last_status"), "success");
  assert.equal(timers.length, 0);
});

test("first poll falls back to /api/state when status omits accounts", async () => {
  const timers = [];
  const calls = [];
  const completed = { running: false, step: "done", items: [{ entry_id: "a", status: "success" }] };
  const { run } = loadApp({
    completed,
    setTimeout: (callback) => timers.push(callback),
    fetch: async (url) => {
      calls.push(url);
      const body = url === "/api/state"
        ? { job: completed, accounts: [{ id: "a", last_status: "success" }] }
        : { job: completed };
      return { ok: true, json: async () => body };
    },
  });
  run(`
    renderJob = (job) => { state.job = job; };
    renderAccounts = renderStorage = showToast = () => {};
    state.job = completed;
    ensurePolling(true);
  `);
  await timers.shift()();
  assert.deepEqual(calls, ["/api/jobs/status?after_log_id=0", "/api/state"]);
  assert.equal(run("state.accounts[0].last_status"), "success");
  assert.equal(timers.length, 0);
});

const runningJob = {
  running: true,
  run_id: "run-1",
  current_entry_id: "a",
  current_email: "first@example.com",
  current_index: 1,
  total_count: 2,
  completed_count: 0,
  failed_count: 0,
  cancelled_count: 0,
  reconcile_count: 0,
  skipped_count: 0,
  pending_entry_ids: ["b"],
  items: [
    { entry_id: "a", email: "first@example.com", status: "running" },
    { entry_id: "b", email: "second@example.com", status: "pending" },
  ],
  events: [],
  log_cursor: 0,
  step: "launching",
};

test("active and queued rows switch to results as the batch progresses", () => {
  const { node, nodes, run } = loadApp();
  nodes.set("job-stepper", null);
  const rows = node("accounts-tbody");
  const { state, renderJob } = run("showToast = () => {}; ({ state, renderJob })");
  const first = { id: "a", email: "first@example.com", last_status: "error", last_message: "上次失败" };
  const second = { id: "b", email: "second@example.com", last_status: "success", last_message: "旧结果" };
  state.accounts = [first, second];

  renderJob(runningJob);
  assert.match(rows.innerHTML, /row-running[\s\S]*申请授权中[\s\S]*row-queued[\s\S]*排队中/);
  assert.doesNotMatch(rows.innerHTML, /上次失败|旧结果/);

  renderJob({ ...runningJob, step: "waiting_user", waiting_reason: "请完成 <验证码>" });
  assert.match(rows.innerHTML, /等待人工操作[\s\S]*请完成 &lt;验证码&gt;/);
  assert.equal(node("job-step-pill").textContent, "等待人工操作");
  renderJob({ ...runningJob, step: "waiting_user", waiting_reason: "请确认工作区" });
  assert.match(rows.innerHTML, /请确认工作区/);

  Object.assign(first, {
    last_status: "success", last_message: "已回写", last_sub2api_account_id: 42,
    last_run_at: "2026-12-08 02:30:12",
  });
  const secondJob = {
    ...runningJob, current_entry_id: "b", current_email: "second@example.com",
    current_index: 2, pending_entry_ids: [], completed_count: 1, step: "exchanging",
    items: [
      { entry_id: "a", email: "first@example.com", status: "success", account_id: 42 },
      { entry_id: "b", email: "second@example.com", status: "running" },
    ],
  };
  renderJob(secondJob);
  assert.match(rows.innerHTML, /中转 #42[\s\S]*成功[\s\S]*已回写[\s\S]*2026-12-08 02:30:12/);
  assert.match(rows.innerHTML, /row-running[\s\S]*回写 Sub2API 中/);
  assert.doesNotMatch(rows.innerHTML, /row-queued|旧结果/);
  assert.equal(node("stat-success").textContent, "2");
  assert.equal(node("stat-failed").textContent, "0");

  renderJob({ ...secondJob, running: false, step: "cancelled", pending_entry_ids: ["a"] });
  assert.doesNotMatch(rows.innerHTML, /row-running|row-queued/);
  assert.match(rows.innerHTML, /已回写[\s\S]*旧结果/);
});

test("polling is serial and countdown changes preserve account row nodes", async () => {
  const requests = [];
  const timeouts = [];
  const intervals = [];
  const countdown = { textContent: "" };
  const classes = new Set();
  const button = {
    dataset: { id: "a" },
    querySelector: () => countdown,
    classList: { toggle: (name, active) => (active ? classes.add(name) : classes.delete(name)) },
  };
  const checkbox = { dataset: { id: "a" }, checked: false };
  const rows = {
    html: "",
    renders: 0,
    set innerHTML(html) { this.html = html; this.renders++; },
    get innerHTML() { return this.html; },
    querySelectorAll(selector) { return selector === ".totp-badge" ? [button] : [checkbox]; },
  };
  const { nodes, run } = loadApp({
    fetch: (url) => new Promise((resolve) => {
      requests.push({ url, reply: (snapshot) => resolve({ ok: true, json: async () => snapshot }) });
    }),
    setTimeout: (callback) => timeouts.push(callback),
    setInterval: (callback) => intervals.push(callback),
  });
  nodes.set("accounts-tbody", rows);
  nodes.set("job-stepper", null);
  const app = run(
    "showToast = () => {}; ({ state, ensurePolling, refreshAccountsOnly, startLocalTotpTicker })",
  );
  const account = (remaining, code = "123456") => ({
    id: "a", email: "first@example.com", has_totp: true, totp_preview: { code, remaining },
  });

  const refresh = app.refreshAccountsOnly();
  await Promise.resolve();
  assert.equal(requests[0].url, "/api/state");
  requests.shift().reply({ job: runningJob, accounts: [account(7)] });
  await refresh;
  assert.equal(timeouts.length, 1);

  app.state.selectedIds.add("a");
  checkbox.checked = true;
  app.startLocalTotpTicker();
  const poll = timeouts.shift()();
  await Promise.resolve();
  app.ensurePolling(true);
  assert.equal(timeouts.length, 0);
  assert.equal(requests[0].url, "/api/jobs/status?after_log_id=0");
  await intervals[0]();
  assert.equal(countdown.textContent, "6s");
  assert.equal(requests.length, 1);
  requests.shift().reply({
    job: { ...runningJob, events: [{ id: 1, time: "12:00:00", message: "step" }], log_cursor: 1 },
    accounts: [account(5)],
  });
  await poll;
  assert.equal(rows.renders, 1);
  assert.equal(checkbox.checked, true);
  assert.equal(countdown.textContent, "5s");
  assert.equal(classes.has("expiring"), true);

  const rollover = timeouts.shift()();
  await Promise.resolve();
  assert.equal(requests[0].url, "/api/jobs/status?after_log_id=1");
  requests.shift().reply({ job: { ...runningJob, log_cursor: 1 }, accounts: [account(30, "654321")] });
  await rollover;
  assert.equal(rows.renders, 2);
  assert.match(rows.html, /654 321/);
  assert.equal(classes.has("expiring"), false);

  const finished = timeouts.shift()();
  await Promise.resolve();
  requests.shift().reply({
    job: { ...runningJob, running: false, step: "done", log_cursor: 1 },
    accounts: [account(29, "654321")],
  });
  await finished;
  assert.equal(timeouts.length, 0);
  assert.doesNotMatch(rows.html, /row-running/);
});
