const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const { createContext, runInContext } = require("node:vm");

const script = readFileSync(join(__dirname, "../app/static/app.js"), "utf8");

function loadApp(fetch) {
  const elements = new Map();
  const timeouts = [];
  const intervals = [];
  const countdown = { textContent: "" };
  const classes = new Set();
  const button = {
    dataset: { id: "a" },
    querySelector: () => countdown,
    classList: { toggle: (name, active) => active ? classes.add(name) : classes.delete(name) },
  };
  const checkbox = { dataset: { id: "a" }, checked: false };
  const rows = {
    html: "",
    renders: 0,
    set innerHTML(html) { this.html = html; this.renders++; },
    querySelectorAll(selector) { return selector === ".totp-badge" ? [button] : [checkbox]; },
  };
  elements.set("accounts-tbody", rows);
  elements.set("job-stepper", null);
  const element = (id) => {
    if (!elements.has(id)) {
      elements.set(id, { textContent: "", style: {}, classList: { add() {}, remove() {}, toggle() {} } });
    }
    return elements.get(id);
  };
  const context = createContext({
    document: { getElementById: element },
    window: { addEventListener() {} },
    fetch,
    setTimeout: (callback) => timeouts.push(callback),
    setInterval: (callback) => intervals.push(callback),
  });
  runInContext(script, context);
  runInContext("showToast = () => {}", context);
  const app = runInContext(
    "({ state, renderJob, ensurePolling, refreshAccountsOnly, startLocalTotpTicker })", context,
  );
  return { ...app, rows, element, countdown, classes, checkbox, timeouts, intervals };
}

const runningJob = {
  running: true,
  current_entry_id: "a",
  current_index: 1,
  total_count: 2,
  completed_count: 0,
  failed_count: 0,
  pending_entry_ids: ["b"],
  step: "launching",
};

test("active and queued rows switch to results as the batch progresses", () => {
  const { state, renderJob, rows, element } = loadApp();
  const first = { id: "a", email: "first@example.com", last_status: "error", last_message: "上次失败" };
  const second = { id: "b", email: "second@example.com", last_status: "success", last_message: "旧结果" };
  state.accounts = [first, second];
  renderJob(runningJob);
  assert.match(rows.html, /row-running[\s\S]*申请授权中[\s\S]*row-queued[\s\S]*排队中/);
  assert.doesNotMatch(rows.html, /上次失败|旧结果/);

  renderJob({ ...runningJob, step: "waiting_user", waiting_reason: "请完成 <验证码>" });
  assert.match(rows.html, /等待人工操作[\s\S]*请完成 &lt;验证码&gt;/);
  assert.equal(element("job-step-pill").textContent, "等待人工操作");
  renderJob({ ...runningJob, step: "waiting_user", waiting_reason: "请确认工作区" });
  assert.match(rows.html, /请确认工作区/);

  Object.assign(first, {
    last_status: "success", last_message: "已回写", last_sub2api_account_id: 42,
    last_run_at: "2026-12-08 02:30:12",
  });
  const secondJob = {
    ...runningJob, current_entry_id: "b", current_index: 2, pending_entry_ids: [],
    completed_count: 1, step: "exchanging",
  };
  renderJob(secondJob);
  assert.match(rows.html, /中转 #42[\s\S]*成功[\s\S]*已回写[\s\S]*2026-12-08 02:30:12/);
  assert.match(rows.html, /row-running[\s\S]*回写 Sub2API 中/);
  assert.doesNotMatch(rows.html, /row-queued|旧结果/);
  assert.equal(element("stat-success").textContent, "2");
  assert.equal(element("stat-failed").textContent, "0");

  renderJob({ ...secondJob, running: false, step: "cancelled", pending_entry_ids: ["a"] });
  assert.doesNotMatch(rows.html, /row-running|row-queued/);
  assert.match(rows.html, /已回写[\s\S]*旧结果/);
});

test("polling is serial and countdown changes preserve account row nodes", async () => {
  const requests = [];
  const app = loadApp((url) => new Promise((resolve) => {
    requests.push({ url, reply: (snapshot) => resolve({ ok: true, json: async () => snapshot }) });
  }));
  const account = (remaining, code = "123456") => ({
    id: "a", email: "first@example.com", has_totp: true, totp_preview: { code, remaining },
  });
  const refresh = app.refreshAccountsOnly();
  await Promise.resolve();
  assert.equal(requests[0].url, "/api/state");
  requests.shift().reply({ job: runningJob, accounts: [account(7)] });
  await refresh;
  assert.equal(app.timeouts.length, 1);

  app.state.selectedIds.add("a");
  app.checkbox.checked = true;
  app.startLocalTotpTicker();
  const poll = app.timeouts.shift()();
  await Promise.resolve();
  app.ensurePolling(true);
  assert.equal(app.timeouts.length, 0);
  assert.equal(requests[0].url, "/api/jobs/status");
  await app.intervals[0]();
  assert.equal(app.countdown.textContent, "6s");
  assert.equal(requests.length, 1);
  requests.shift().reply({ job: runningJob, accounts: [account(5)] });
  await poll;
  assert.equal(app.rows.renders, 1);
  assert.equal(app.checkbox.checked, true);
  assert.equal(app.countdown.textContent, "5s");
  assert.equal(app.classes.has("expiring"), true);

  const rollover = app.timeouts.shift()();
  await Promise.resolve();
  requests.shift().reply({ job: runningJob, accounts: [account(30, "654321")] });
  await rollover;
  assert.equal(app.rows.renders, 2);
  assert.match(app.rows.html, /data-code="654321"/);
  assert.equal(app.classes.has("expiring"), false);

  const finished = app.timeouts.shift()();
  await Promise.resolve();
  requests.shift().reply({ job: { ...runningJob, running: false, step: "done" }, accounts: [account(29, "654321")] });
  await finished;
  assert.equal(app.timeouts.length, 0);
  assert.doesNotMatch(app.rows.html, /row-running/);
});
