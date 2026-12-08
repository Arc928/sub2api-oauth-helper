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
        toggle(name, enabled) {
          if (enabled) classes.add(name);
          else classes.delete(name);
        },
      },
      append(child) { this.children.push(child); },
      replaceChildren() { this.children = []; },
      querySelector() { return null; },
    };
  }
  function node(id) {
    if (!nodes.has(id)) nodes.set(id, element());
    return nodes.get(id);
  }
  const context = createContext({
    window: { addEventListener() {} },
    document: {
      getElementById: node,
      createTextNode: (text) => text,
      createElement: element,
    },
    ...globals,
  });
  runInContext(script, context);
  return { node, run: (code) => runInContext(code, context) };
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
    AbortSignal,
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
  assert.deepEqual(calls, ["/api/jobs/status?after_log_id=0", "/api/state"]);
  assert.equal(run("state.accounts[0].last_status"), "success");
  assert.equal(timers.length, 0);
});
