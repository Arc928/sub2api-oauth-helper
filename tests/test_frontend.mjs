import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createContext, runInContext } from "node:vm";

const script = readFileSync(new URL("../app/static/app.js", import.meta.url), "utf8");

function loadApp(globals = {}) {
  const nodes = new Map();
  function element() {
    const classes = new Set();
    const listeners = new Map();
    return {
      classes,
      listeners,
      children: [],
      style: {},
      classList: {
        add: (name) => classes.add(name),
        remove: (name) => classes.delete(name),
        contains: (name) => classes.has(name),
        toggle(name, enabled) {
          if (enabled) classes.add(name);
          else classes.delete(name);
        },
      },
      addEventListener(type, handler) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(handler);
      },
      async trigger(type, event = {}) {
        for (const handler of listeners.get(type) || []) {
          await handler(event);
        }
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
      querySelectorAll() { return []; },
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

test("backup panel and config shortcut controls exist without breaking config card structure", () => {
  const html = readFileSync(new URL("../app/static/index.html", import.meta.url), "utf8");
  const backupCard = html.match(/<details\b[^>]*id="backup-details"[^>]*>[\s\S]*?<\/details>/)?.[0];
  assert(backupCard, "missing #backup-details");
  assert.match(backupCard, /class="chevron-icon"/);
  assert.match(backupCard, /本地配置与备份/);
  assert.match(backupCard, /仅配置 \/ 完整备份/);
  for (const id of [
    "backup-export-scope",
    "backup-export-include-secrets",
    "backup-export-hint",
    "backup-unsaved-hint",
    "backup-export",
    "backup-file",
    "backup-file-badge",
    "backup-config",
    "backup-keep-api-key",
    "backup-import-accounts",
    "backup-strategy",
    "backup-preview",
    "backup-import",
    "backup-msg",
    "backup-preview-panel",
  ]) {
    assert.match(backupCard, new RegExp(`id="${id}"`), `missing #${id} in #backup-details`);
  }
  assert.match(
    backupCard,
    /id="backup-export"[^>]*href="\/api\/storage\/export\?scope=config&include_secrets=false"/,
  );

  const configCard = html.match(/<details\b[^>]*id="config-details"[^>]*>[\s\S]*?<\/details>/)?.[0];
  assert(configCard, "missing #config-details");
  assert.equal((configCard.match(/<details\b/g) || []).length, 1, "must not nest <details> in #config-details");
  assert.match(
    configCard,
    /id="btn-open-config-backup"[\s\S]*id="cfg-msg"><\/span>\s*<\/div>\s*<div\b[^>]*id="connection-results"/,
  );

  const { node, run } = loadApp();
  const { openConfigBackupPanel } = run("({ openConfigBackupPanel })");
  let scrolled = null;
  node("backup-details").open = false;
  node("backup-details").scrollIntoView = (opts) => { scrolled = opts; };
  node("backup-export-scope").value = "all";
  node("backup-export-include-secrets").checked = false;
  openConfigBackupPanel();
  assert.equal(node("backup-details").open, true);
  assert.equal(node("backup-export-scope").value, "config");
  assert.equal(node("backup-export").href, "/api/storage/export?scope=config&include_secrets=false");
  assert.deepEqual({ ...scrolled }, { behavior: "smooth", block: "nearest" });
});

test("syncBackupExportLink tracks redacted/plain config options and forces secrets for full backup", () => {
  const { node, run } = loadApp();
  const { syncBackupExportLink } = run("({ syncBackupExportLink })");
  const scope = node("backup-export-scope");
  const secrets = node("backup-export-include-secrets");
  const link = node("backup-export");
  const hint = node("backup-export-hint");

  scope.value = "config";
  secrets.checked = false;
  syncBackupExportLink();
  assert.equal(link.href, "/api/storage/export?scope=config&include_secrets=false");
  assert.match(link.textContent, /脱敏/);
  assert.equal(secrets.disabled, false);
  assert.match(hint.textContent, /脱敏/);

  // Switching to all from unchecked config forces checked & disabled, then restores false
  scope.value = "all";
  syncBackupExportLink();
  assert.equal(secrets.checked, true);
  assert.equal(secrets.disabled, true);
  assert.equal(link.href, "/api/storage/export?scope=all&include_secrets=true");
  assert.match(link.textContent, /完整备份/);

  scope.value = "config";
  syncBackupExportLink();
  assert.equal(secrets.checked, false);
  assert.equal(secrets.disabled, false);
  assert.equal(link.href, "/api/storage/export?scope=config&include_secrets=false");

  // Checking secrets under config is remembered across switching to all and back
  secrets.checked = true;
  syncBackupExportLink();
  assert.equal(link.href, "/api/storage/export?scope=config&include_secrets=true");
  assert.match(link.textContent, /明文密钥/);

  scope.value = "all";
  syncBackupExportLink();
  assert.equal(secrets.checked, true);
  assert.equal(secrets.disabled, true);
  // Repeated sync while still in all must not forget saved config choice
  syncBackupExportLink();

  scope.value = "config";
  syncBackupExportLink();
  assert.equal(secrets.checked, true);
  assert.equal(secrets.disabled, false);
  assert.equal(link.href, "/api/storage/export?scope=config&include_secrets=true");
});

test("inspectBackupPayload classifies valid formats and reports Chinese errors for invalid payloads", () => {
  const { run } = loadApp();
  const { inspectBackupPayload } = run("({ inspectBackupPayload })");

  const full = inspectBackupPayload({
    version: 1,
    scope: "all",
    config: { base_url: "https://sub.example.com", api_key: "sk-123" },
    accounts: [{ email: "a@example.com" }, { email: "b@example.com" }],
  });
  assert.equal(full.ok, true);
  assert.equal(full.scope, "all");
  assert.equal(full.accountCount, 2);
  assert.equal(full.hasApiKey, true);
  assert.match(full.label, /完整备份.*2/);

  // Legacy state.json without version or scope
  const legacy = inspectBackupPayload({ config: { base_url: "" }, accounts: [] });
  assert.equal(legacy.ok, true);
  assert.equal(legacy.scope, "all");
  assert.equal(legacy.accountCount, 0);
  assert.equal(legacy.hasApiKey, false);

  // Wrapped pure config (redacted & with secrets & accounts: null)
  const cfgRedacted = inspectBackupPayload({
    version: 1,
    scope: "config",
    secrets_redacted: true,
    config: { base_url: "https://sub.example.com", api_key: "" },
  });
  assert.equal(cfgRedacted.ok, true);
  assert.equal(cfgRedacted.scope, "config");
  assert.equal(cfgRedacted.hasApiKey, false);
  assert.equal(cfgRedacted.secretsRedacted, true);

  const cfgPlain = inspectBackupPayload({
    version: 1,
    scope: "config",
    secrets_redacted: false,
    config: { base_url: "https://sub.example.com", api_key: "secret" },
    accounts: null,
  });
  assert.equal(cfgPlain.ok, true);
  assert.equal(cfgPlain.scope, "config");
  assert.equal(cfgPlain.hasApiKey, true);
  assert.equal(cfgPlain.secretsRedacted, false);

  // Bare Sub2APIConfig object
  const bare = inspectBackupPayload({ base_url: "https://sub.example.com", default_concurrency: 5 });
  assert.equal(bare.ok, true);
  assert.equal(bare.scope, "config");
  assert.equal(bare.isBare, true);
  assert.equal(bare.hasApiKey, false);

  // Invalid roots
  for (const invalid of [null, [], "str", 123, true]) {
    const res = inspectBackupPayload(invalid);
    assert.equal(res.ok, false);
    assert.equal(res.error, "备份文件格式无效：根节点必须是 JSON 对象。");
  }

  // Empty object & unknown fields
  assert.match(inspectBackupPayload({}).error, /为空对象/);
  assert.match(inspectBackupPayload({ base_url: "https://x.com", extra_key: 1 }).error, /未识别字段.*extra_key/);
  assert.match(inspectBackupPayload({ version: 1, base_url: "https://x.com" }).error, /未识别字段.*version/);

  // Bad version & scope & conflicts
  for (const badVersion of [0, 2, "1", true, null, 1.5]) {
    assert.match(inspectBackupPayload({ version: badVersion, config: {} }).error, /不支持此备份版本/);
  }
  assert.match(inspectBackupPayload({ scope: "partial", config: {} }).error, /不支持此备份范围/);
  assert.match(inspectBackupPayload({ scope: "config", config: {}, accounts: [] }).error, /不应包含账号列表/);
  assert.match(inspectBackupPayload({ scope: "all", config: {} }).error, /缺少账号列表/);
  assert.match(inspectBackupPayload({ scope: "all", config: {}, accounts: null }).error, /缺少账号列表/);
  assert.match(inspectBackupPayload({ config: "bad" }).error, /config 字段必须是 JSON 对象/);
  assert.match(inspectBackupPayload({ config: {}, accounts: "bad" }).error, /accounts 字段必须是数组/);
});

test("hasUnsavedConfigChanges compares form values with deduped ordered default_group_ids", () => {
  const { node, run } = loadApp();
  const { renderConfig, hasUnsavedConfigChanges, updateBackupUnsavedHint } = run(
    "({ renderConfig, hasUnsavedConfigChanges, updateBackupUnsavedHint })",
  );
  const baseCfg = {
    base_url: "https://sub2api.example.com",
    auth_mode: "api_key",
    api_key: "sk-live",
    default_group_ids: [1, 2],
    default_proxy_id: 5,
    default_concurrency: 3,
    default_priority: 50,
    enable_schedulable_after_reauth: true,
    auto_fill_credentials: true,
    auto_confirm_workspace_consent: true,
    local_browser_proxy: "http://127.0.0.1:7890",
  };

  renderConfig(baseCfg);
  assert.equal(hasUnsavedConfigChanges(), false);
  assert(node("backup-unsaved-hint").classes.has("hidden"));

  // Duplicate group IDs preserving order and trailing slash on base_url do not trigger dirty hint
  node("cfg-group-ids-raw").value = "1, 2, 1";
  node("cfg-base-url").value = "https://sub2api.example.com/";
  updateBackupUnsavedHint();
  assert.equal(hasUnsavedConfigChanges(), false);
  assert(node("backup-unsaved-hint").classes.has("hidden"));

  // Changing group order marks config as unsaved
  node("cfg-group-ids-raw").value = "2, 1";
  updateBackupUnsavedHint();
  assert.equal(hasUnsavedConfigChanges(), true);
  assert(!node("backup-unsaved-hint").classes.has("hidden"));
  assert.match(node("backup-unsaved-hint").textContent, /未保存/);

  // Re-rendering saved config (including resetting default_proxy_id to null) clears hint
  renderConfig({ ...baseCfg, default_group_ids: [2, 1], default_proxy_id: null });
  assert.equal(node("cfg-default-proxy").value, "");
  assert.equal(hasUnsavedConfigChanges(), false);
  assert(node("backup-unsaved-hint").classes.has("hidden"));

  // Modifying a single field triggers unsaved hint
  node("cfg-auto-fill").checked = false;
  updateBackupUnsavedHint();
  assert.equal(hasUnsavedConfigChanges(), true);
  assert(!node("backup-unsaved-hint").classes.has("hidden"));
});

test("renderBackupPreview escapes HTML, formats diffs, redacts api_key, and shows account stats", () => {
  const { node, run } = loadApp();
  const { renderBackupPreview } = run("({ renderBackupPreview })");
  const panel = node("backup-preview-panel");

  renderBackupPreview({
    preview: true,
    has_config: true,
    has_accounts: true,
    incoming_account_count: 3,
    will_restore_config: true,
    will_import_accounts: true,
    added: 1,
    overwritten: 1,
    skipped: 1,
    duplicates: ["dup<img src=x>@example.com"],
    blocked: ["lock<script>@example.com"],
    config_summary: {
      will_restore: true,
      changed: true,
      connection_changed: true,
      secrets_redacted: true,
      api_key_action: "cleared",
      changes: [
        { field: "base_url", label: "Sub2API <地址>", before: "https://old.example", after: "https://<new>.example" },
        { field: "auth_mode", label: "鉴权方式", before: "api_key", after: "bearer" },
        { field: "default_group_ids", label: "默认分组 ID", before: [], after: [1, 4] },
        { field: "auto_fill_credentials", label: "自动填写凭据", before: true, after: false },
        { field: "default_proxy_id", label: "默认出站代理 ID", before: null, after: 0 },
        { field: "api_key", label: "管理员密钥 / Token", before: "raw-secret-never-show", after: "未设置（将清空）", redacted: true },
      ],
    },
  });

  assert(!panel.classes.has("hidden"));
  assert.doesNotMatch(panel.innerHTML, /<script>|<img|raw-secret-never-show/);
  assert.match(panel.innerHTML, /Sub2API &lt;地址&gt;/);
  assert.match(panel.innerHTML, /https:\/\/&lt;new&gt;\.example/);
  assert.match(panel.innerHTML, /Admin API Key \(x-api-key\)[\s\S]*管理员 JWT \(Bearer Token\)/);
  assert.match(panel.innerHTML, /空[\s\S]*1, 4/);
  assert.match(panel.innerHTML, /开启[\s\S]*关闭/);
  assert.match(panel.innerHTML, /未设置[\s\S]*0/);
  assert.match(panel.innerHTML, /backup-key-note is-warn[\s\S]*将清空本地现有管理员密钥/);
  assert.match(panel.innerHTML, /已设置（已脱敏）[\s\S]*未设置（将清空）/);
  assert.match(panel.innerHTML, /总计 3[\s\S]*新增 1[\s\S]*覆盖 1[\s\S]*跳过 1/);
  assert.match(panel.innerHTML, /dup&lt;img src=x&gt;@example\.com/);
  assert.match(panel.innerHTML, /lock&lt;script&gt;@example\.com/);

  // kept_existing + no diff + skipped accounts wording
  renderBackupPreview({
    preview: true,
    has_config: true,
    has_accounts: true,
    incoming_account_count: 4,
    will_restore_config: true,
    will_import_accounts: false,
    added: 0,
    overwritten: 0,
    skipped: 0,
    duplicates: [],
    blocked: [],
    config_summary: {
      will_restore: true,
      changed: false,
      connection_changed: false,
      secrets_redacted: true,
      api_key_action: "kept_existing",
      changes: [],
    },
  });
  assert.match(panel.innerHTML, /将保留本地现有密钥/);
  assert.match(panel.innerHTML, /无字段变更/);
  assert.match(panel.innerHTML, /本次跳过账号导入（文件内含 4 个账号）/);

  // updated action
  renderBackupPreview({
    preview: true,
    has_config: true,
    has_accounts: false,
    incoming_account_count: 0,
    will_restore_config: true,
    will_import_accounts: false,
    config_summary: {
      will_restore: true,
      changed: true,
      connection_changed: true,
      secrets_redacted: false,
      api_key_action: "updated",
      changes: [
        { field: "api_key", label: "管理员密钥 / Token", before: "已设置", after: "已设置（将更新）", redacted: true },
      ],
    },
  });
  assert.match(panel.innerHTML, /将更新管理员密钥/);
  assert.match(panel.innerHTML, /已设置（将更新）/);
  assert.doesNotMatch(panel.innerHTML, /账号队列/);
});

test("handleBackupFileChange links options by file scope, handles bad JSON in Chinese, and drops stale reads", async () => {
  const { node, run } = loadApp();
  const { handleBackupFileChange, syncBackupImportOptions } = run(
    "({ handleBackupFileChange, syncBackupImportOptions })",
  );
  node("backup-config").checked = false;
  node("backup-keep-api-key").checked = true;
  node("backup-import-accounts").checked = true;
  node("backup-strategy").value = "skip";

  // Concurrent reads: first resolves after second, must be ignored
  let resolveSlow;
  const slowFile = { text: () => new Promise((resolve) => { resolveSlow = resolve; }) };
  const pureConfigFile = {
    text: async () => JSON.stringify({ version: 1, scope: "config", secrets_redacted: true, config: { base_url: "https://a.example" } }),
  };
  node("backup-file").files = [slowFile];
  const firstRead = handleBackupFileChange();
  node("backup-file").files = [pureConfigFile];
  await handleBackupFileChange();
  resolveSlow(JSON.stringify({ config: {}, accounts: [{ email: "stale@example.com" }] }));
  await firstRead;

  assert.equal(node("backup-config").checked, true);
  assert.equal(node("backup-keep-api-key").disabled, false);
  assert.equal(node("backup-import-accounts").checked, false);
  assert.equal(node("backup-import-accounts").disabled, true);
  assert.equal(node("backup-strategy").disabled, true);
  assert.match(node("backup-file-badge").textContent, /纯配置/);

  // Switching to full backup re-enables and defaults import accounts to checked
  node("backup-file").files = [{
    text: async () => JSON.stringify({ config: {}, accounts: [{ email: "ok@example.com" }] }),
  }];
  await handleBackupFileChange();
  assert.equal(node("backup-import-accounts").checked, true);
  assert.equal(node("backup-import-accounts").disabled, false);
  assert.equal(node("backup-strategy").disabled, false);

  node("backup-import-accounts").checked = false;
  node("backup-config").checked = false;
  syncBackupImportOptions();
  assert.equal(node("backup-strategy").disabled, true);
  assert.equal(node("backup-keep-api-key").disabled, true);

  // Malformed JSON gives friendly Chinese message without raw SyntaxError
  node("backup-file").files = [{ text: async () => "{broken json" }];
  await handleBackupFileChange();
  assert.equal(node("backup-msg").textContent, "无法解析 JSON 文件，请检查文件内容是否为有效的 JSON 格式。");
  assert.doesNotMatch(node("backup-msg").textContent, /SyntaxError/i);
});

for (const connectionChanged of [true, false]) {
  test(`confirmBackupImport ${connectionChanged ? "resets" : "preserves"} connection cache when connection_changed=${connectionChanged}`, async () => {
    const requests = [];
    const nextConfig = {
      base_url: connectionChanged ? "https://new.example.com" : "https://old.example.com",
      auth_mode: "api_key",
      api_key: "sk-key",
      default_group_ids: [1],
      default_proxy_id: null,
      default_concurrency: 5,
      default_priority: 50,
      enable_schedulable_after_reauth: true,
      auto_fill_credentials: true,
      auto_confirm_workspace_consent: true,
      local_browser_proxy: "",
    };
    const importResponse = (preview) => ({
      preview,
      added: 1,
      overwritten: 0,
      skipped: 0,
      duplicates: [],
      blocked: [],
      scope: "all",
      has_config: true,
      has_accounts: true,
      incoming_account_count: 1,
      will_restore_config: true,
      will_import_accounts: true,
      config_summary: {
        will_restore: true,
        changed: true,
        connection_changed: connectionChanged,
        secrets_redacted: false,
        api_key_action: "unchanged",
        changes: [{ field: "default_concurrency", label: "默认并发", before: 3, after: 5 }],
      },
    });
    const { node, run } = loadApp({
      fetch: async (url, options = {}) => {
        if (url === "/api/storage/import") {
          const body = JSON.parse(options.body);
          requests.push(body);
          return { ok: true, json: async () => importResponse(body.preview) };
        }
        if (url === "/api/state") {
          return {
            ok: true,
            json: async () => ({
              config: nextConfig,
              accounts: [{ id: "keep", email: "keep@example.com" }],
              job: null,
              storage: {},
            }),
          };
        }
        throw new Error("unexpected url: " + url);
      },
    });
    for (const id of ["storage-recovery", "single-form", "batch-form"]) {
      node(id).querySelector = () => ({});
    }
    const connText = { textContent: "连接成功" };
    node("conn-status-pill").querySelector = () => connText;
    node("connection-results").innerHTML = "<div>cached</div>";

    const { state, previewBackupImport, confirmBackupImport, toasts } = run(`
      const toasts = [];
      showToast = (text, type) => toasts.push({ text, type });
      ({ state, previewBackupImport, confirmBackupImport, toasts });
    `);
    state.groups = [{ id: 1, name: "g1" }];
    state.proxies = [{ id: 2, name: "p1" }];
    state.sub2apiAccounts = [{ id: 9, name: "acct" }];
    state.connectionResults = { groups: { ok: true, count: 1 } };
    state.testedConfig = "sig-old";
    state.selectedIds = new Set(["keep", "removed"]);

    // Missing file error
    node("backup-file").files = [];
    await previewBackupImport();
    assert.equal(node("backup-msg").textContent, "请先选择一个 JSON 备份或配置文件。");

    // Valid preview & import
    const backup = { version: 1, scope: "all", config: nextConfig, accounts: [{ id: "keep", email: "keep@example.com" }] };
    node("backup-file").files = [{ text: async () => JSON.stringify(backup) }];
    node("backup-file").value = "backup.json";
    node("backup-config").checked = true;
    node("backup-keep-api-key").checked = true;
    node("backup-import-accounts").checked = true;
    node("backup-strategy").value = "overwrite";

    await previewBackupImport();
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0], {
      backup,
      strategy: "overwrite",
      restore_config: true,
      import_accounts: true,
      keep_existing_api_key_if_empty: true,
      preview: true,
    });
    assert(!node("backup-import").classes.has("hidden"));
    assert(!node("backup-preview-panel").classes.has("hidden"));
    assert.match(node("backup-msg").className, /\bok\b/);

    await confirmBackupImport();
    assert.equal(requests.length, 2);
    assert.equal(requests[1].preview, false);
    assert.deepEqual([...state.selectedIds], ["keep"]);
    assert.equal(node("backup-file").value, "");
    assert(node("backup-file-badge").classes.has("hidden"));
    assert(node("backup-import").classes.has("hidden"));
    assert(node("backup-preview-panel").classes.has("hidden"));
    assert.equal(toasts[0].type, "ok");

    if (connectionChanged) {
      assert.deepEqual([...state.groups], []);
      assert.deepEqual([...state.proxies], []);
      assert.deepEqual([...state.sub2apiAccounts], []);
      assert.deepEqual({ ...state.connectionResults }, {});
      assert.equal(state.testedConfig, "");
      assert.equal(node("connection-results").innerHTML, "");
      assert.equal(connText.textContent, "未测试连接");
      assert.match(node("conn-status-pill").className, /pill-neutral/);
    } else {
      assert.equal(state.groups.length, 1);
      assert.equal(state.proxies.length, 1);
      assert.equal(state.sub2apiAccounts.length, 1);
      assert.equal(state.connectionResults.groups.ok, true);
      assert.equal(state.testedConfig, "sig-old");
      assert.equal(node("connection-results").innerHTML, "<div>cached</div>");
      assert.equal(connText.textContent, "连接成功");
    }
  });
}

test("backup import buttons are disabled while job runs or storage has load_error", () => {
  const { node, nodes, run } = loadApp();
  nodes.set("job-stepper", null);
  for (const id of ["storage-recovery", "single-form", "batch-form"]) {
    node(id).querySelector = () => ({});
  }
  const { renderJob, renderStorage } = run("({ renderJob, renderStorage })");

  renderStorage({});
  renderJob({ running: false, step: "idle", total_count: 0, items: [], events: [] });
  assert.equal(node("backup-preview").disabled, false);
  assert.equal(node("backup-import").disabled, false);
  assert(!node("backup-export").classes.has("hidden"));

  // Running job disables preview/import while leaving export visible
  renderJob({ running: true, step: "launching", total_count: 1, current_index: 1, current_email: "a@example.com", items: [], events: [] });
  assert.equal(node("backup-preview").disabled, true);
  assert.equal(node("backup-import").disabled, true);
  assert(!node("backup-export").classes.has("hidden"));

  // Job stops -> re-enabled
  renderJob({ running: false, step: "done", total_count: 1, completed_count: 1, failed_count: 0, cancelled_count: 0, reconcile_count: 0, items: [], events: [] });
  assert.equal(node("backup-preview").disabled, false);
  assert.equal(node("backup-import").disabled, false);

  // Storage load_error hides export and disables preview/import
  renderStorage({ load_error: "状态文件损坏" });
  assert(node("backup-export").classes.has("hidden"));
  assert.equal(node("backup-preview").disabled, true);
  assert.equal(node("backup-import").disabled, true);

  // Recovery while job still running keeps buttons disabled
  renderJob({ running: true, step: "launching", total_count: 1, current_index: 1, current_email: "a@example.com", items: [], events: [] });
  renderStorage({});
  assert(!node("backup-export").classes.has("hidden"));
  assert.equal(node("backup-preview").disabled, true);
  assert.equal(node("backup-import").disabled, true);
});

test("leaving a pure config file restores the prior #backup-config preference", async () => {
  const { node, run } = loadApp();
  const { state, handleBackupFileChange, syncBackupImportOptions } = run(
    "({ state, handleBackupFileChange, syncBackupImportOptions })",
  );
  const pureFile = (url) => ({
    text: async () => JSON.stringify({ version: 1, scope: "config", secrets_redacted: true, config: { base_url: url } }),
  });
  const fullFile = () => ({
    text: async () => JSON.stringify({ config: { base_url: "https://full.example" }, accounts: [{ email: "a@example.com" }] }),
  });

  // Case 1: initial false -> pure config -> full backup restores false
  node("backup-config").checked = false;
  node("backup-keep-api-key").checked = true;
  node("backup-import-accounts").checked = true;
  node("backup-file").files = [pureFile("https://one.example")];
  await handleBackupFileChange();
  assert.equal(node("backup-config").checked, true);
  assert.equal(state.backupPrevRestoreConfig, false);
  assert.equal(node("backup-import-accounts").checked, false);

  node("backup-file").files = [fullFile()];
  await handleBackupFileChange();
  assert.equal(node("backup-config").checked, false);
  assert.equal(node("backup-keep-api-key").disabled, true);
  assert.equal(node("backup-import-accounts").checked, true);
  assert.equal(state.backupPrevRestoreConfig, null);

  // Case 2: initial false -> pure config -> clear file restores false
  node("backup-file").files = [pureFile("https://two.example")];
  await handleBackupFileChange();
  assert.equal(node("backup-config").checked, true);
  node("backup-file").files = [];
  await handleBackupFileChange();
  assert.equal(node("backup-config").checked, false);
  assert.equal(node("backup-import-accounts").checked, true);
  assert.equal(state.backupPrevRestoreConfig, null);

  // Case 3: initial true -> pure config -> manual uncheck -> second pure config -> full backup restores original true
  node("backup-config").checked = true;
  node("backup-file").files = [pureFile("https://three.example")];
  await handleBackupFileChange();
  assert.equal(node("backup-config").checked, true);
  assert.equal(state.backupPrevRestoreConfig, true);

  node("backup-config").checked = false;
  syncBackupImportOptions();
  assert.equal(state.backupPrevRestoreConfig, true);

  node("backup-file").files = [pureFile("https://four.example")];
  await handleBackupFileChange();
  assert.equal(node("backup-config").checked, true);
  assert.equal(state.backupPrevRestoreConfig, true);

  node("backup-file").files = [fullFile()];
  await handleBackupFileChange();
  assert.equal(node("backup-config").checked, true);
  assert.equal(node("backup-keep-api-key").disabled, false);
  assert.equal(node("backup-import-accounts").checked, true);
  assert.equal(state.backupPrevRestoreConfig, null);

  // Case 4: initial false -> two consecutive pure configs -> invalid file restores original false
  node("backup-config").checked = false;
  node("backup-file").files = [pureFile("https://five.example")];
  await handleBackupFileChange();
  node("backup-file").files = [pureFile("https://six.example")];
  await handleBackupFileChange();
  assert.equal(state.backupPrevRestoreConfig, false);
  node("backup-file").files = [{ text: async () => "{bad json" }];
  await handleBackupFileChange();
  assert.equal(node("backup-config").checked, false);
  assert.equal(node("backup-import-accounts").checked, true);
  assert.equal(state.backupPrevRestoreConfig, null);
});

test("confirmBackupImport clears payload immediately and warns when refreshState fails after write", async () => {
  let importCalls = 0;
  const { node, run } = loadApp({
    fetch: async (url) => {
      if (url === "/api/storage/import") {
        importCalls++;
        return {
          ok: true,
          json: async () => ({
            preview: false,
            added: 2,
            overwritten: 0,
            skipped: 0,
            duplicates: [],
            blocked: [],
            scope: "all",
            has_config: true,
            has_accounts: true,
            incoming_account_count: 2,
            will_restore_config: true,
            will_import_accounts: true,
            config_summary: {
              will_restore: true,
              changed: true,
              connection_changed: true,
              secrets_redacted: false,
              api_key_action: "unchanged",
              changes: [{ field: "base_url", label: "Sub2API 地址", before: "https://a.example", after: "https://b.example" }],
            },
          }),
        };
      }
      if (url === "/api/state") {
        throw new Error("网络超时");
      }
      throw new Error("unexpected url: " + url);
    },
  });
  const connText = { textContent: "连接成功" };
  node("conn-status-pill").querySelector = () => connText;
  node("connection-results").innerHTML = "<div>old</div>";

  const { state, confirmBackupImport, toasts } = run(`
    const toasts = [];
    showToast = (text, type) => toasts.push({ text, type });
    ({ state, confirmBackupImport, toasts });
  `);
  state.groups = [{ id: 1, name: "g1" }];
  state.backupPayload = {
    backup: { version: 1, scope: "all", config: {}, accounts: [] },
    strategy: "keep_both",
    restore_config: true,
    import_accounts: true,
    keep_existing_api_key_if_empty: true,
  };
  state.backupFileInfo = { ok: true, scope: "config" };
  state.backupLastFileInfo = state.backupFileInfo;
  state.backupPrevRestoreConfig = false;
  node("backup-config").checked = true;
  node("backup-file").value = "backup.json";
  node("backup-import").classList.remove("hidden");
  node("backup-preview-panel").classList.remove("hidden");

  await confirmBackupImport();
  assert.equal(importCalls, 1);
  assert.equal(state.backupPayload, null);
  assert.equal(state.backupFileInfo, null);
  assert.equal(state.backupLoadedFile, null);
  assert.equal(node("backup-file").value, "");
  assert(node("backup-file-badge").classes.has("hidden"));
  assert(node("backup-import").classes.has("hidden"));
  assert(node("backup-preview-panel").classes.has("hidden"));
  assert.deepEqual([...state.groups], []);
  assert.equal(connText.textContent, "未测试连接");
  assert.equal(node("backup-config").checked, false);
  assert.equal(state.backupPrevRestoreConfig, null);

  assert.match(node("backup-msg").textContent, /导入完成.*但刷新页面状态失败：网络超时，请手动刷新页面。/);
  assert.match(node("backup-msg").className, /\berr\b/);
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].type, "warn");
  assert.match(toasts[0].text, /导入完成.*刷新页面状态失败：网络超时/);

  // Calling confirmBackupImport again must not re-send POST /api/storage/import
  await confirmBackupImport();
  assert.equal(importCalls, 1);
});

test(".backup-hint does not override top spacing utility classes like .mt-6 and .mt-8", () => {
  const css = readFileSync(new URL("../app/static/styles.css", import.meta.url), "utf8");
  const rule = css.match(/\.backup-hint\s*\{([^}]*)\}/)?.[1];
  assert(rule, "missing .backup-hint rule in styles.css");
  assert.doesNotMatch(rule, /(^|;)\s*margin\s*:/);
  assert.doesNotMatch(rule, /(^|;)\s*margin-top\s*:/);
});

test("headless login controls exist in index.html with balanced 2x2 switches grid", () => {
  const html = readFileSync(new URL("../app/static/index.html", import.meta.url), "utf8");
  const css = readFileSync(new URL("../app/static/styles.css", import.meta.url), "utf8");

  assert.match(
    html,
    /<p class="subtitle">无后台自动扫描 · 默认后台隐藏 Chrome · 需验证时自动切到前台 · 回调自动回写中转站<\/p>/,
  );

  const configCard = html.match(/<details\b[^>]*id="config-details"[^>]*>[\s\S]*?<\/details>/)?.[0];
  assert(configCard, "missing #config-details");
  assert.match(configCard, /<input\b[^>]*type="checkbox"[^>]*id="cfg-headless-login"[^>]*checked/);
  assert.match(configCard, /后台静默登录（按需切到前台）/);
  assert.match(
    configCard,
    /使用常规 Chrome 在后台隐藏运行；遇到 Cloudflare、邮箱验证码或其他需人工确认步骤时保留当前页面直接切到前台（macOS Dock 仍会显示图标）/,
  );
  assert.match(configCard, /id="cfg-msg"><\/span>\s*<\/div>\s*<div\b[^>]*id="connection-results"/);
  assert.equal((configCard.match(/class="switch-card"/g) || []).length, 4);

  assert.match(html, /class="waiting-title"[^>]*id="waiting-title"[^>]*>需要你在 Chrome 窗口中手动完成</);
  assert.match(html, /class="btn btn-secondary btn-sm hidden"[^>]*id="btn-show-browser"[^>]*>显示 Chrome 窗口</);
  assert.match(html, /id="btn-show-browser"[\s\S]*id="btn-skip-job"[\s\S]*id="btn-extend-wait"/);

  const switchesRule = css.match(/\.switches-grid\s*\{([^}]*)\}/)?.[1];
  assert(switchesRule, "missing .switches-grid rule");
  assert.match(switchesRule, /grid-template-columns\s*:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
});

test("CONFIG_FIELDS recognizes headless_login in raw config JSON without unknown field errors", () => {
  const { run } = loadApp();
  const { inspectBackupPayload } = run("({ inspectBackupPayload })");

  const bare = inspectBackupPayload({
    base_url: "https://sub.example.com",
    headless_login: false,
    auto_fill_credentials: true,
  });
  assert.equal(bare.ok, true);
  assert.equal(bare.scope, "config");
  assert.equal(bare.isBare, true);
  assert.equal(bare.error, "");
});

test("headless_login defaults to true in renderConfig, emits in buildConfigPayload, and marks unsaved changes", () => {
  const { node, run } = loadApp();
  const { renderConfig, buildConfigPayload, hasUnsavedConfigChanges } = run(
    "({ renderConfig, buildConfigPayload, hasUnsavedConfigChanges })",
  );
  const legacyCfg = {
    base_url: "https://sub2api.example.com",
    auth_mode: "api_key",
    api_key: "sk-live",
    default_group_ids: [1],
    default_proxy_id: null,
    default_concurrency: 3,
    default_priority: 50,
    enable_schedulable_after_reauth: true,
    auto_fill_credentials: true,
    auto_confirm_workspace_consent: true,
    local_browser_proxy: "",
  };

  // Legacy config missing headless_login defaults to true
  renderConfig(legacyCfg);
  assert.equal(node("cfg-headless-login").checked, true);
  assert.equal(buildConfigPayload().headless_login, true);
  assert.equal(hasUnsavedConfigChanges(), false);

  // Toggling off marks config dirty
  node("cfg-headless-login").checked = false;
  assert.equal(buildConfigPayload().headless_login, false);
  assert.equal(hasUnsavedConfigChanges(), true);

  // Explicit false is respected and clean
  renderConfig({ ...legacyCfg, headless_login: false });
  assert.equal(node("cfg-headless-login").checked, false);
  assert.equal(buildConfigPayload().headless_login, false);
  assert.equal(hasUnsavedConfigChanges(), false);

  // Toggling back on marks config dirty
  node("cfg-headless-login").checked = true;
  assert.equal(hasUnsavedConfigChanges(), true);
});

test("renderJob and renderBatchDetails handle headless, switching_to_visible, and visible browser states", () => {
  const { node, nodes, run } = loadApp();
  nodes.set("job-stepper", null);
  const rows = node("accounts-tbody");
  const { state, renderJob } = run("showToast = () => {}; ({ state, renderJob })");
  state.accounts = [{ id: "a", email: "first@example.com" }];

  // 1. Hidden background Chrome logging_in with show-browser available
  renderJob({
    ...runningJob,
    step: "logging_in",
    login_stage: "email",
    browser_visible: false,
    can_show_browser: true,
  });
  assert(!node("btn-show-browser").classes.has("hidden"));
  assert.equal(node("job-login-stage").textContent, "输入邮箱 · 后台隐藏");
  assert.match(rows.innerHTML, /正在后台隐藏运行 Chrome，需人工确认时会自动切到前台/);
  assert(node("waiting-banner").classes.has("hidden"));

  // 2. Switching to visible during logging_in hides button, shows switching stage without 后台隐藏
  renderJob({
    ...runningJob,
    step: "logging_in",
    login_stage: "switching_to_visible",
    browser_visible: false,
    can_show_browser: false,
  });
  assert(node("btn-show-browser").classes.has("hidden"));
  assert.equal(node("job-login-stage").textContent, "正在将 Chrome 切到前台");
  assert.match(rows.innerHTML, /正在将 Chrome 切到前台/);

  // 3. Waiting user while switching_to_visible / browser_visible: false updates waiting-title
  renderJob({
    ...runningJob,
    step: "waiting_user",
    login_stage: "switching_to_visible",
    browser_visible: false,
    can_show_browser: false,
    waiting_reason: "检测到 Cloudflare 验证，正在切到前台",
    wait_remaining_seconds: 120,
  });
  assert(!node("waiting-banner").classes.has("hidden"));
  assert.equal(node("waiting-title").textContent, "正在将 Chrome 切到前台");
  assert.equal(node("waiting-reason").textContent, "检测到 Cloudflare 验证，正在切到前台");
  assert.equal(node("job-login-stage").textContent, "正在将 Chrome 切到前台 · 剩余 120 秒");

  // 3b. While Chrome is being brought to foreground during switching_to_visible, do not append "Chrome 窗口已显示"
  renderJob({
    ...runningJob,
    step: "waiting_user",
    login_stage: "switching_to_visible",
    browser_visible: true,
    can_show_browser: false,
    waiting_reason: "检测到 Cloudflare 验证，正在切到前台",
    wait_remaining_seconds: 119,
  });
  assert.equal(node("waiting-title").textContent, "正在将 Chrome 切到前台");
  assert.equal(node("job-login-stage").textContent, "正在将 Chrome 切到前台 · 剩余 119 秒");

  // 4. Waiting user while browser_visible: false (even before stage flips) still updates waiting-title
  renderJob({
    ...runningJob,
    step: "waiting_user",
    login_stage: "human_verification",
    browser_visible: false,
    can_show_browser: false,
    waiting_reason: "检测到人机验证",
  });
  assert.equal(node("waiting-title").textContent, "正在将 Chrome 切到前台");
  assert.equal(node("job-login-stage").textContent, "人机验证 · 后台隐藏");

  // 5. Visible Chrome window in waiting_user restores normal waiting-title and shows visible label
  renderJob({
    ...runningJob,
    step: "waiting_user",
    login_stage: "human_verification",
    browser_visible: true,
    can_show_browser: false,
    waiting_reason: "请完成人机验证",
    wait_remaining_seconds: 95,
  });
  assert(node("btn-show-browser").classes.has("hidden"));
  assert.equal(node("waiting-title").textContent, "需要你在 Chrome 窗口中手动完成");
  assert.equal(node("job-login-stage").textContent, "人机验证 · Chrome 窗口已显示 · 剩余 95 秒");

  // 6. Visible Chrome window in logging_in uses default step hint
  renderJob({
    ...runningJob,
    step: "logging_in",
    login_stage: "password",
    browser_visible: true,
    can_show_browser: false,
  });
  assert.equal(node("job-login-stage").textContent, "输入密码 · Chrome 窗口已显示");
  assert.match(rows.innerHTML, /正在等待浏览器返回授权结果/);
  assert.doesNotMatch(rows.innerHTML, /正在后台隐藏运行 Chrome/);

  // 7. Legacy snapshot omitting browser_visible does not emit browser mode suffix
  renderJob({
    ...runningJob,
    step: "logging_in",
    login_stage: "loading_page",
  });
  assert(node("btn-show-browser").classes.has("hidden"));
  assert.equal(node("job-login-stage").textContent, "加载授权页面");
  assert.match(rows.innerHTML, /正在等待浏览器返回授权结果/);

  // 8. Non-browser phase (exchanging) does not emit browser mode suffix
  renderJob({
    ...runningJob,
    step: "exchanging",
    login_stage: "waiting_callback",
    browser_visible: false,
    can_show_browser: false,
  });
  assert.equal(node("job-login-stage").textContent, "等待回调");
});

test("clicking #btn-show-browser posts /api/jobs/show-browser, updates state, and handles 409 errors", async () => {
  const calls = [];
  let respond;
  const { node, nodes, run } = loadApp({
    setTimeout: () => 1,
    fetch: (url, options = {}) => new Promise((resolve) => {
      calls.push({ url, method: options.method });
      respond = resolve;
    }),
  });
  nodes.set("job-stepper", null);
  const { bindEvents, toasts } = run(`
    const toasts = [];
    showToast = (text, type) => toasts.push({ text, type });
    ({ bindEvents, toasts });
  `);
  bindEvents();

  const btn = node("btn-show-browser");
  const clickPromise = btn.trigger("click");
  assert.equal(btn.disabled, true);
  await Promise.resolve();
  assert.deepEqual(calls, [{ url: "/api/jobs/show-browser", method: "POST" }]);

  // Re-clicking while in-flight is ignored
  await btn.trigger("click");
  assert.equal(calls.length, 1);

  respond({
    ok: true,
    json: async () => ({
      ok: true,
      job: {
        ...runningJob,
        step: "logging_in",
        login_stage: "switching_to_visible",
        browser_visible: false,
        can_show_browser: false,
      },
      accounts: [{ id: "a", email: "first@example.com" }],
    }),
  });
  await clickPromise;

  assert.equal(btn.disabled, false);
  assert(btn.classes.has("hidden"));
  assert.equal(node("job-msg").textContent, "");
  assert.equal(node("job-login-stage").textContent, "正在将 Chrome 切到前台");
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].text, "正在将 Chrome 切到前台...");
  assert.equal(toasts[0].type, "ok");

  // 409 conflict reports detail in #job-msg without adding a success toast
  const errPromise = btn.trigger("click");
  assert.equal(btn.disabled, true);
  await Promise.resolve();
  assert.equal(calls.length, 2);
  respond({
    ok: false,
    status: 409,
    json: async () => ({ detail: "当前没有可显示的后台浏览器窗口。" }),
  });
  await errPromise;

  assert.equal(btn.disabled, false);
  assert.equal(node("job-msg").textContent, "当前没有可显示的后台浏览器窗口。");
  assert.match(node("job-msg").className, /\berr\b/);
  assert.equal(toasts.length, 1);
});
