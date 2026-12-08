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

test("banned accounts have a separate stat, filter, and pill and can be managed while idle", () => {
  const html = readFileSync(new URL("../app/static/index.html", import.meta.url), "utf8");
  assert.match(html, /id="stat-banned"/);
  assert.match(html, /data-filter="error">失败<\/button>\s*<button[^>]*data-filter="banned">已封禁<\/button>/);

  const { node, run } = loadApp();
  run(`
    state.accounts = [
      { id: "blocked", email: "banned@example.com", run_result: { status: "banned" } },
      { id: "failed", email: "failed@example.com", last_status: "error" },
    ];
    state.statusFilter = "banned";
    renderAccounts();
  `);
  assert.equal(run('statusPill("banned")'), '<span class="pill pill-banned">已封禁</span>');
  assert.equal(node("stat-banned").textContent, "1");
  assert.equal(node("stat-failed").textContent, "1");
  const rows = node("accounts-tbody");
  assert.match(rows.innerHTML, /banned@example\.com[\s\S]*pill-banned/);
  assert.doesNotMatch(rows.innerHTML, /failed@example\.com/);
  for (const action of ["run-one", "edit", "del"]) {
    const button = rows.innerHTML.match(new RegExp('<button[^>]*data-action="' + action + '"[^>]*>'))?.[0];
    assert.match(button, /data-id="blocked"/);
    assert.doesNotMatch(button, /disabled/);
  }
  run('state.statusFilter = "error"; renderAccounts();');
  assert.match(rows.innerHTML, /failed@example\.com[\s\S]*pill-danger/);
  assert.doesNotMatch(rows.innerHTML, /banned@example\.com/);
});

test("batch summary shows banned outcomes and only offers retry when another item qualifies", () => {
  const { node, nodes, run } = loadApp();
  nodes.set("job-stepper", null);
  const { renderJob } = run("({ renderJob })");
  const job = {
    running: false, run_id: "banned-batch", step: "partial", total_count: 2,
    completed_count: 1, failed_count: 0, banned_count: 1, cancelled_count: 0, reconcile_count: 0,
    login_stage: "account_banned", log_cursor: 1,
    items: [{ email: "banned@example.com", status: "banned" }, { email: "ok@example.com", status: "success" }],
    events: [{ id: 1, message: "🚫 banned@example.com: OpenAI 账号已被删除或停用" }],
  };
  renderJob(job);
  assert.match(node("job-stats-text").textContent, /失败 0.*已封禁 1/);
  assert.equal(node("job-login-stage").textContent, "账号已封禁");
  assert.match(node("job-input-notes").textContent, /已封禁账号重试时默认跳过/);
  assert.match(node("job-items-list").innerHTML, /pill-banned/);
  assert(node("job-logs").children[0].classes.has("banned"));
  assert(node("btn-retry-failed").classes.has("hidden"));

  const withError = {
    ...job, total_count: 3, failed_count: 1,
    items: [...job.items, { email: "failed@example.com", status: "error" }],
  };
  renderJob(withError);
  assert(!node("btn-retry-failed").classes.has("hidden"));
  renderJob({ ...withError, running: true });
  assert(node("btn-retry-failed").classes.has("hidden"));
  assert.equal(node("job-input-notes").textContent, "");
});

test("bulk deletion controls show current scope and are disabled while blocked", () => {
  const html = readFileSync(new URL("../app/static/index.html", import.meta.url), "utf8");
  assert.match(html, /id="btn-delete-banned"[\s\S]*id="btn-batch-run"/);
  assert.match(html, /<dialog id="delete-banned-dialog"/);
  assert.match(html, /type="checkbox" id="delete-banned-remote" checked/);

  const { node, run } = loadApp();
  const { state, updateSelectionControls } = run("({ state, updateSelectionControls })");
  const button = node("btn-delete-banned");
  updateSelectionControls();
  assert(button.classes.has("hidden"));
  state.statusFilter = "banned";
  updateSelectionControls();
  assert(!button.classes.has("hidden"));
  assert(button.disabled);

  state.accounts = [
    { id: "a", last_status: "banned" },
    { id: "b", run_result: { status: "banned" } },
    { id: "error", last_status: "error" },
  ];
  state.selectedIds.add("error");
  updateSelectionControls();
  assert.equal(node("delete-banned-label").textContent, "批量删除已封禁 (2)");
  assert(!button.disabled);
  state.selectedIds.add("b");
  updateSelectionControls();
  assert.equal(node("delete-banned-label").textContent, "删除选中已封禁 (1)");
  state.job = { running: true };
  updateSelectionControls();
  assert(button.disabled);
  state.job.running = false;
  state.storage = { load_error: "本地状态损坏" };
  updateSelectionControls();
  assert(button.disabled);
});

for (const partial of [false, true]) {
  test(`bulk deletion reports ${partial ? "partial failure" : "success"} and clears only deleted selections`, async () => {
    const first = { id: "a", email: "a@example.com", last_status: "banned", target_account_id: 17 };
    const second = { id: "b", email: "b<script>@example.com", last_status: "banned", target_account_id: 18,
      last_sub2api_account_id: 19 };
    const other = { id: "c", email: "c@example.com", last_status: "success" };
    const result = {
      ok: !partial, deleted_ids: partial ? ["a"] : ["a", "b"], skipped_ids: [],
      deleted_local_count: partial ? 1 : 2, deleted_remote_count: 1, remote_not_found_count: partial ? 0 : 1,
      failed_count: partial ? 1 : 0, storage_error: partial ? "磁盘写入失败" : "", job: null,
      accounts: partial ? [second, other] : [other],
      items: [
        { email: first.email, local_deleted: true },
        { email: second.email, local_deleted: !partial, message: "<未能删除>" },
      ],
    };
    const calls = [];
    let reply;
    const { node, run } = loadApp({
      fetch: (url, options) => new Promise((resolve) => {
        calls.push({ url, method: options.method, body: JSON.parse(options.body) });
        reply = () => resolve({ ok: true, json: async () => result });
      }),
    });
    const { state, openDeleteBannedDialog, confirmDeleteBannedAccounts, toasts } = run(`
      const toasts = [];
      showToast = (text, kind) => toasts.push({ text, kind });
      ({ state, openDeleteBannedDialog, confirmDeleteBannedAccounts, toasts });
    `);
    state.accounts = [first, second, other];
    state.selectedIds = new Set(["a", "b", "c"]);
    const dialog = node("delete-banned-dialog");
    dialog.showModal = () => { dialog.open = true; };
    dialog.close = () => { dialog.open = false; };

    openDeleteBannedDialog();
    assert(dialog.open);
    assert(node("delete-banned-remote").checked);
    assert.match(node("delete-banned-targets").innerHTML, /Sub2API #17/);
    assert.match(node("delete-banned-targets").innerHTML, /b&lt;script&gt;@example\.com.*#18.*#19.*冲突/);
    const request = confirmDeleteBannedAccounts();
    await confirmDeleteBannedAccounts();
    for (const control of ["confirm", "cancel", "remote"]) assert(node("delete-banned-" + control).disabled);
    assert.match(node("delete-banned-msg").textContent, /正在删除中/);
    assert.deepEqual(calls, [{
      url: "/api/accounts/banned/delete", method: "POST", body: { entry_ids: ["a", "b"], delete_remote: true },
    }]);
    reply();
    await request;

    assert.deepEqual([...state.selectedIds], partial ? ["b", "c"] : ["c"]);
    const summary = partial
      ? "已删除本地 1 个，Sub2API 已删除 1 个，远端未找到 0 个，失败 1 个。本地保存失败：磁盘写入失败"
      : "已删除本地 2 个，Sub2API 已删除 1 个，远端未找到 1 个，失败 0 个。";
    assert.equal(node("job-msg").textContent, summary);
    assert.equal(toasts[0].text, summary);
    assert.equal(toasts[0].kind, partial ? "warn" : "ok");
    assert.equal(dialog.open, partial);
    if (partial) {
      assert.equal(node("delete-banned-msg").textContent, summary);
      assert.match(node("delete-banned-results").innerHTML, /b&lt;script&gt;@example\.com.*&lt;未能删除&gt;/);
      assert.doesNotMatch(node("delete-banned-results").innerHTML, /a@example\.com/);
      assert(node("delete-banned-confirm").classes.has("hidden"));
      assert.equal(node("delete-banned-cancel").textContent, "关闭");
    }
  });
}

test("bulk delete HTTP errors leave the dialog available for local-only retry", async () => {
  const posted = [];
  const { node, run } = loadApp({
    fetch: async (_url, options) => {
      posted.push(JSON.parse(options.body));
      return { ok: false, status: 400, json: async () => ({ detail: "缺少 Sub2API 连接配置" }) };
    },
  });
  const { state, openDeleteBannedDialog, confirmDeleteBannedAccounts, renderDeleteBannedHint } = run(
    "({ state, openDeleteBannedDialog, confirmDeleteBannedAccounts, renderDeleteBannedHint })",
  );
  state.accounts = [{ id: "a", email: "a@example.com", last_status: "banned" }];
  const dialog = node("delete-banned-dialog");
  dialog.showModal = () => { dialog.open = true; };
  openDeleteBannedDialog();
  await confirmDeleteBannedAccounts();
  assert(dialog.open);
  assert.equal(node("delete-banned-msg").textContent, "缺少 Sub2API 连接配置");
  assert(!node("delete-banned-remote").disabled);
  node("delete-banned-remote").checked = false;
  renderDeleteBannedHint();
  assert.match(node("delete-banned-hint").textContent, /仅清理本地/);
  await confirmDeleteBannedAccounts();
  assert.deepEqual(posted, [
    { entry_ids: ["a"], delete_remote: true },
    { entry_ids: ["a"], delete_remote: false },
  ]);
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
