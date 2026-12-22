import * as fs from "node:fs/promises";
import { dirname, join } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { IPC_CHANNELS as channel, type OAuthHelperApi } from "../../src/shared/ipc";
import type { IpcResult, RemoteOpenAIAccount } from "../../src/shared/types";
import { ConflictError, MissingEntryError, ValueError } from "../../src/main/errors";
import { createServiceHandlers, mapIpcError, registerIpcHandlers } from "../../src/main/ipcHandlers";
import { OAuthJobManager } from "../../src/main/oauthRunner";
import { StateStore, StorageError, StorageLoadError } from "../../src/main/storage";
import { Sub2APIError } from "../../src/main/sub2apiClient";
import { config, deferred, email, result, secret, useTempFiles } from "./fixtures";

const electron = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn(),
  invoke: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn(),
}));

vi.mock("electron", () => ({
  contextBridge: { exposeInMainWorld: electron.exposeInMainWorld },
  ipcRenderer: { invoke: electron.invoke, on: electron.on, removeListener: electron.removeListener },
}));

const temp = useTempFiles();
const now = () => new Date(2026, 11, 8, 23, 52, 4);
const ok = <T>(data: T) => ({ ok: true, data });
const failure = (status: number) => ({ ok: false, error: { status } });

function unwrap<T>(value: IpcResult<T>): T {
  if (!value.ok) throw new Error(value.error.message);
  return value.data;
}

async function setup(
  options: Partial<Parameters<typeof createServiceHandlers>[0]> = {},
  corrupt = false,
) {
  const dir = await temp();
  const dataPath = join(dir, "data", "state.json");
  if (corrupt) {
    await fs.mkdir(dirname(dataPath));
    await fs.writeFile(dataPath, "corrupt");
  }
  const store = new StateStore(dataPath);
  await store.load();
  const runner = new OAuthJobManager(store);
  const dialog = {
    showSaveDialog: vi.fn<Parameters<typeof createServiceHandlers>[0]["dialog"]["showSaveDialog"]>()
      .mockResolvedValue({ canceled: true }),
    showOpenDialog: vi.fn<Parameters<typeof createServiceHandlers>[0]["dialog"]["showOpenDialog"]>()
      .mockResolvedValue({ canceled: true, filePaths: [] }),
  };
  const clipboard = { writeText: vi.fn() };
  const shell = { showItemInFolder: vi.fn(), openPath: vi.fn(async () => "") };
  const handlers = createServiceHandlers({ store, runner, dialog, clipboard, shell, platform: process.platform, now, ...options });
  return { dir, dataPath, store, runner, handlers, dialog, clipboard, shell };
}

it("registers every invoke channel and keeps snapshot push separate", async () => {
  const { handlers } = await setup();
  const expected = Object.values(channel).filter((value) => value !== channel.EVENT_JOB_SNAPSHOT).sort();
  expect(Object.keys(handlers).sort()).toEqual(expected);
  const handle = vi.fn<Parameters<typeof registerIpcHandlers>[0]["handle"]>();
  registerIpcHandlers({ handle }, handlers, () => false);
  expect(handle.mock.calls.map(([name]) => name).sort()).toEqual(expected);
  const health = handle.mock.calls.find(([name]) => name === channel.HEALTH)![1];
  expect(await health({} as Parameters<typeof health>[0])).toMatchObject(failure(403));
});

it("reports health, app metadata, config updates, and rejects invalid payloads", async () => {
  const { handlers, store } = await setup();
  expect(await handlers[channel.HEALTH]()).toEqual(ok({ ok: true, service: "sub2api-oauth-helper", version: "0.1.0" }));
  expect(await handlers[channel.STATE_GET]()).toMatchObject(ok({
    storage: { load_error: "", backup_available: false }, meta: { data_path: store.filePath, platform: process.platform },
    config: { has_api_key: false, headless_login: true }, job: { step: "idle" }, accounts: [],
  }));
  expect(await handlers[channel.CONFIG_UPDATE]({ ...config, api_key: " test-admin " })).toEqual(ok({ config: { ...config, has_api_key: true } }));
  expect(await handlers[channel.CONFIG_UPDATE]({ default_priority: true })).toMatchObject(failure(400));
  expect(await handlers[channel.ACCOUNTS_CREATE]({ password: "pw" })).toMatchObject(failure(400));
  expect(await handlers[channel.ACCOUNTS_GET]("missing")).toMatchObject(failure(404));
});

it("validates and runs account CRUD, TOTP, and bulk preview/import", async () => {
  const { handlers } = await setup();
  const created = unwrap(await handlers[channel.ACCOUNTS_CREATE]({ email, password: "  pw  ", totp_secret: secret }));
  const id = created.account.id;
  expect(created.account).toMatchObject({ email, password: "  pw  ", has_totp: true });
  expect(await handlers[channel.ACCOUNTS_GET](id)).toEqual(ok(created));
  expect(await handlers[channel.ACCOUNTS_GET_TOTP](id)).toMatchObject(ok({ code: expect.stringMatching(/^\d{6}$/), remaining: expect.any(Number) }));
  const update = unwrap(await handlers[channel.ACCOUNTS_UPDATE](id, { display_name: "  changed ", priority: 0 }));
  expect(update.account).toMatchObject({ password: "  pw  ", display_name: "changed", priority: 0 });
  expect(await handlers[channel.ACCOUNTS_UPDATE](id, { password: null })).toMatchObject(failure(400));
  const payload = { text: email + "---- raw pw ----" + secret + "----73\nbad@invalid|pw", concurrency: 0, valid_only: true };
  expect(await handlers[channel.ACCOUNTS_BATCH_PREVIEW](payload)).toMatchObject(ok({
    valid: [{ line: 1, email }], errors: [{ line: 2, reason: "邮箱格式无效" }],
    duplicates: [{ line: 1, email, existing: true, in_batch: false }],
  }));
  const imported = unwrap(await handlers[channel.ACCOUNTS_BATCH_CREATE](payload));
  expect(imported.accounts[0]).toMatchObject({ email, password: " raw pw ", target_account_id: 73, concurrency: 0 });
  expect(await handlers[channel.ACCOUNTS_BATCH_CREATE]({ ...payload, valid_only: false })).toMatchObject(failure(400));
  expect(await handlers[channel.ACCOUNTS_DELETE](id)).toEqual(ok({ ok: true }));
  expect(await handlers[channel.ACCOUNTS_DELETE](id)).toMatchObject(failure(404));
});

it("reports an invalid Sub2API configuration as a bad request for remote deletion", async () => {
  const { store, handlers } = await setup();
  await store.updateConfig({ ...config, base_url: "invalid" });
  const entry = await store.addAccount({ email, password: "pw" });
  await store.recordRunResult(entry.id, result({ status: "banned", stage: "login" }));

  const deletion = await handlers[channel.ACCOUNTS_DELETE_BANNED]({ entry_ids: [entry.id] });
  expect(deletion).toMatchObject({
    ok: false, error: { status: 400, code: "VALIDATION_ERROR", message: expect.stringMatching(/地址无效/) },
  });
  expect(store.getAccount(entry.id)?.last_status).toBe("banned");
});

it("tests selected resources in parallel under one deadline and keeps the stored configuration", async () => {
  const listGroups = vi.fn(async () => [{ id: 1 }]);
  const listProxies = vi.fn(async () => new Promise<never>(() => {}));
  const failureClient = vi.fn(async () => { throw new Sub2APIError("broken catalog", 503); });
  const clientFactory = vi.fn((_config: typeof config) => ({ listGroups, listProxies, listOpenAIAccounts: failureClient }));
  const { store, handlers } = await setup({ clientFactory, connectionTimeoutMs: 30 });
  await store.updateConfig(config);
  expect(await handlers[channel.SUB2API_TEST]({
    base_url: "https://override.example", api_key: "override", resources: ["groups", "proxies", "openai_accounts", "groups"],
  })).toEqual(ok({
    ok: false, groups: [{ id: 1 }], proxies: [], openai_accounts: [],
    resources: {
      groups: { ok: true, complete: true, count: 1, items: [{ id: 1 }] },
      proxies: { ok: false, complete: false, count: 0, error: "连接测试超时，请单独重试。" },
      openai_accounts: { ok: false, complete: false, count: 0, error: "broken catalog" },
    },
  }));
  expect(listGroups).toHaveBeenCalledOnce();
  expect(listProxies).toHaveBeenCalledOnce();
  expect(clientFactory).toHaveBeenCalledTimes(3);
  expect(clientFactory.mock.calls.every(([configuration]) =>
    configuration.base_url === "https://override.example" && configuration.api_key === "override")).toBe(true);
  expect(store.getConfig()).toEqual(config);
});

it("syncs complete remote OpenAI OAuth account status using saved config without changing local state", async () => {
  const accounts: RemoteOpenAIAccount[] = [{
    id: 73, name: "Remote OAuth", email, platform: "openai", type: "oauth",
    status: "error", error_message: "token expired", schedulable: false, expires_at: 1_797_000_000,
    auto_pause_on_expired: true, last_used_at: "2026-12-08T15:00:00Z",
    created_at: "2026-12-01T08:00:00Z", updated_at: "2026-12-08T15:40:00Z",
    rate_limited_at: "2026-12-08T15:30:00Z", rate_limit_reset_at: "2026-12-08T16:30:00Z",
    overload_until: "2026-12-08T15:55:00Z", temp_unschedulable_until: "2026-12-08T16:00:00Z",
    temp_unschedulable_reason: "upstream overload", proxy_id: 31, group_ids: [2, 5], concurrency: 3, priority: 0,
    current_concurrency: 2, credentials_status: { access_token: true, refresh_token: false },
    extra: { email, plan_type: "plus", codex_5h_used_percent: 34, codex_7d_used_percent: 70 },
    credentials: { email, access_token: "remote-token", expires_at: "2026-12-08T16:00:00Z" },
  }];
  const listOpenAIAccounts = vi.fn(async () => accounts);
  const close = vi.fn(async () => {});
  const listGroups = vi.fn(async () => [{ id: 2, name: "生产", platform: "openai" }]);
  const listProxies = vi.fn(async () => []);
  const clientFactory = vi.fn((_saved: typeof config) => ({ listGroups, listProxies, listOpenAIAccounts, close }));
  const { handlers, store, runner, dataPath } = await setup({ clientFactory });
  await store.updateConfig(config);
  const entry = await store.addAccount({ email, password: "pw" });
  await store.recordRunResult(entry.id, result({ status: "banned", stage: "login" }));
  const localAccounts = store.listAccounts();
  const savedFile = await fs.readFile(dataPath, "utf8");
  const requireWritable = vi.spyOn(store, "requireWritable");
  const updateConfig = vi.spyOn(store, "updateConfig");
  const recordRunResult = vi.spyOn(store, "recordRunResult");
  const accountChange = vi.spyOn(runner, "accountChange");

  expect(await handlers[channel.SUB2API_SYNC_OPENAI_ACCOUNTS]()).toEqual(ok({
    base_url: config.base_url, synced_at: "2026-12-08 23:52:04", accounts, groups: [{ id: 2, name: "生产" }],
  }));
  expect(requireWritable).toHaveBeenCalledOnce();
  expect(clientFactory).toHaveBeenCalledExactlyOnceWith(config);
  expect(listOpenAIAccounts).toHaveBeenCalledExactlyOnceWith("", 200, expect.any(AbortSignal));
  expect(close).toHaveBeenCalledExactlyOnceWith();
  expect(listGroups).toHaveBeenCalledOnce();
  expect(listProxies).not.toHaveBeenCalled();
  expect(updateConfig).not.toHaveBeenCalled();
  expect(recordRunResult).not.toHaveBeenCalled();
  expect(accountChange).not.toHaveBeenCalled();
  expect(store.getConfig()).toEqual(config);
  expect(store.listAccounts()).toEqual(localAccounts);
  expect(await fs.readFile(dataPath, "utf8")).toBe(savedFile);
});

it("keeps group IDs and account status if the operator cannot read group names", async () => {
  const accounts = [{ id: 73, status: "active", group_ids: [6], current_concurrency: 0 }];
  const { handlers, store } = await setup({
    clientFactory: () => ({
      listOpenAIAccounts: async () => accounts,
      listGroups: async () => { throw new Sub2APIError("forbidden", 403); },
      listProxies: async () => [],
    }),
  });
  await store.updateConfig(config);
  expect(unwrap(await handlers[channel.SUB2API_SYNC_OPENAI_ACCOUNTS]()).accounts).toEqual(accounts);
});

it.each([{ base_url: "" }, { base_url: "   " }, { api_key: "" }, { api_key: "   " }])
  ("rejects syncing with missing saved credentials %j before constructing a client", async (missing) => {
    const clientFactory = vi.fn(() => { throw new Error("client must not be constructed"); });
    const { handlers, store } = await setup({ clientFactory });
    await store.updateConfig({ ...config, ...missing });

    expect(await handlers[channel.SUB2API_SYNC_OPENAI_ACCOUNTS]()).toEqual({
      ok: false, error: {
        status: 400, code: "VALIDATION_ERROR",
        message: "请先在「连接与策略」填写并保存 Sub2API 地址与管理员密钥 / Token",
      },
    });
    expect(clientFactory).not.toHaveBeenCalled();
  });

it("reports an invalid saved Sub2API URL as a validation error during sync", async () => {
  const { handlers, store } = await setup();
  await store.updateConfig({ ...config, base_url: "invalid" });

  expect(await handlers[channel.SUB2API_SYNC_OPENAI_ACCOUNTS]()).toEqual({
    ok: false, error: {
      status: 400, code: "VALIDATION_ERROR", message: "Sub2API 地址无效，请填写完整的 HTTP 或 HTTPS 地址。",
    },
  });
});

it("rejects syncing when local storage is corrupt", async () => {
  const clientFactory = vi.fn(() => { throw new Error("client must not be constructed"); });
  const { handlers, store, dataPath } = await setup({ clientFactory }, true);

  expect(await handlers[channel.SUB2API_SYNC_OPENAI_ACCOUNTS]()).toEqual({
    ok: false, error: { status: 409, code: "STORAGE_LOAD_ERROR", message: store.getStorageStatus().load_error },
  });
  expect(clientFactory).not.toHaveBeenCalled();
  expect(await fs.readFile(dataPath, "utf8")).toBe("corrupt");
});

it.each([
  { syncTimeoutMs: 30, connectionTimeoutMs: 1 },
  { connectionTimeoutMs: 30 },
])("times out an unresponsive sync and waits for client cleanup with deadlines %j", async (timeouts) => {
  const listOpenAIAccounts = vi.fn(async (_search: string, _pageSize: number, _signal?: AbortSignal) =>
    new Promise<never>(() => {}));
  const cleanup = deferred<void>();
  const closing = deferred<void>();
  const close = vi.fn(async () => { closing.resolve(); await cleanup.promise; });
  const clientFactory = () => ({ listGroups: async () => [], listProxies: async () => [], listOpenAIAccounts, close });
  const { handlers, store } = await setup({ clientFactory, ...timeouts });
  await store.updateConfig(config);

  let settled = false;
  const pending = handlers[channel.SUB2API_SYNC_OPENAI_ACCOUNTS]().then((response) => { settled = true; return response; });
  await closing.promise;
  expect(listOpenAIAccounts.mock.calls[0][2]?.aborted).toBe(true);
  expect(close).toHaveBeenCalledExactlyOnceWith();
  expect(settled).toBe(false);
  cleanup.resolve();
  expect(await pending).toEqual({
    ok: false, error: { status: 504, code: "SUB2API_ERROR", message: "同步中转站账号超时，请重试。" },
  });
});

it.each([
  [new Sub2APIError("admin token rejected", 401), 401, "SUB2API_ERROR", "admin token rejected"],
  [new Sub2APIError("upstream unavailable", 503), 503, "SUB2API_ERROR", "upstream unavailable"],
  [new ValueError("invalid remote account response"), 400, "VALIDATION_ERROR", "invalid remote account response"],
  [new Error("internal details"), 502, "SUB2API_ERROR", "同步中转站账号失败，请重试。"],
])("handles sync failure %s and closes the client", async (error, status, code, message) => {
  const listOpenAIAccounts = vi.fn(async () => { throw error; });
  const close = vi.fn(async () => { throw new Error("cleanup failed"); });
  const clientFactory = () => ({ listGroups: async () => [], listProxies: async () => [], listOpenAIAccounts, close });
  const { handlers, store } = await setup({ clientFactory });
  await store.updateConfig(config);

  expect(await handlers[channel.SUB2API_SYNC_OPENAI_ACCOUNTS]()).toEqual({ ok: false, error: { status, code, message } });
  expect(close).toHaveBeenCalledExactlyOnceWith();
});

it("keeps runner maintenance available while syncing and supports empty catalogs without client cleanup", async () => {
  const started = deferred<void>();
  const catalog = deferred<RemoteOpenAIAccount[]>();
  const listOpenAIAccounts = vi.fn(async () => { started.resolve(); return catalog.promise; });
  const clientFactory = () => ({ listGroups: async () => [], listProxies: async () => [], listOpenAIAccounts });
  const { handlers, store, runner } = await setup({ clientFactory });
  await store.updateConfig(config);

  const pending = handlers[channel.SUB2API_SYNC_OPENAI_ACCOUNTS]();
  await started.promise;
  await expect(runner.accountChange("", () => "available")).resolves.toBe("available");
  catalog.resolve([]);
  expect(await pending).toEqual(ok({ base_url: config.base_url, synced_at: "2026-12-08 23:52:04", accounts: [] }));
});

it("exports, opens, and saves backups through dialogs with secret and size controls", async () => {
  const { handlers, dir, dialog, store } = await setup();
  await store.updateConfig(config);
  const safe = { scope: "config", include_secrets: false } as const;
  expect(await handlers[channel.STORAGE_EXPORT_DATA](safe)).toMatchObject(ok({ secrets_redacted: true, config: { api_key: "" } }));
  expect(await handlers[channel.STORAGE_EXPORT_DATA]({ scope: "all", include_secrets: false })).toMatchObject(failure(400));
  expect(await handlers[channel.STORAGE_EXPORT_DIALOG](safe)).toEqual(ok({
    canceled: true, file_path: null, file_name: null, scope: "config", secrets_redacted: true,
  }));
  const path = join(dir, "backup.json");
  dialog.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: path });
  expect(await handlers[channel.STORAGE_EXPORT_DIALOG](safe)).toMatchObject(ok({ canceled: false, file_path: path, file_name: "backup.json" }));
  expect(dialog.showSaveDialog).toHaveBeenLastCalledWith(expect.objectContaining({
    defaultPath: "sub2api-helper-config-20261208-235204.json", filters: [{ name: "JSON", extensions: ["json"] }],
  }));
  const content = await fs.readFile(path, "utf8");
  expect(JSON.parse(content)).toMatchObject({ scope: "config", config: { api_key: "" } });
  expect(await handlers[channel.STORAGE_PICK_FILE]()).toEqual(ok({ canceled: true, file_path: null, file_name: null, content: null }));
  dialog.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [path] });
  expect(await handlers[channel.STORAGE_PICK_FILE]()).toEqual(ok({ canceled: false, file_path: path, file_name: "backup.json", content }));
  await fs.truncate(path, 20 * 1024 * 1024 + 1);
  dialog.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [path] });
  expect(await handlers[channel.STORAGE_PICK_FILE]()).toMatchObject({ ok: false, error: { status: 400, message: expect.stringContaining("20 MB") } });
});

it("opens a missing data directory, reveals the committed state, and writes clipboard text", async () => {
  const { handlers, shell, clipboard, dataPath, store } = await setup();
  expect(await handlers[channel.APP_REVEAL_DATA_DIR]()).toEqual(ok({ ok: true }));
  expect(shell.openPath).toHaveBeenCalledExactlyOnceWith(dirname(dataPath));
  await store.updateConfig(config);
  expect(await handlers[channel.APP_REVEAL_DATA_DIR]()).toEqual(ok({ ok: true }));
  expect(shell.showItemInFolder).toHaveBeenCalledExactlyOnceWith(dataPath);
  expect(await handlers[channel.CLIPBOARD_WRITE_TEXT]("文本")).toEqual(ok({ ok: true }));
  expect(clipboard.writeText).toHaveBeenCalledExactlyOnceWith("文本");
  expect(await handlers[channel.CLIPBOARD_WRITE_TEXT](42)).toMatchObject(failure(400));
});

it("locks imports during jobs or corrupt storage and supports recovery and preview", async () => {
  const setupReady = await setup();
  const { handlers, runner, store } = setupReady;
  const request = { backup: { base_url: "https://new.example", api_key: "secret" }, restore_config: true };
  vi.spyOn(runner, "getStatus").mockReturnValueOnce({ ...runner.getStatus(), running: true });
  const accountChange = vi.spyOn(runner, "accountChange");
  accountChange.mockRejectedValueOnce(new ConflictError("请等待当前登录批次结束。"));
  expect(await handlers[channel.STORAGE_IMPORT](request)).toMatchObject(failure(409));
  expect(await handlers[channel.STORAGE_IMPORT](request)).toMatchObject(ok({ preview: true, will_restore_config: true }));
  expect(store.getConfig().api_key).toBe("");
  expect(await handlers[channel.STORAGE_IMPORT]({ ...request, preview: false })).toMatchObject(ok({ preview: false }));
  expect(store.getConfig().api_key).toBe("secret");
  const corrupt = await setup({}, true);
  expect(await corrupt.handlers[channel.STORAGE_IMPORT](request)).toMatchObject(failure(409));
  expect(await corrupt.handlers[channel.STORAGE_RECOVER]({ action: "reset" })).toMatchObject(ok({ ok: true, archived_file: expect.any(String) }));
  expect(await corrupt.handlers[channel.STORAGE_IMPORT](request)).toMatchObject(ok({ preview: true }));
});

it("sends job controls and result actions to the runner", async () => {
  const { handlers, runner } = await setup();
  const start = vi.spyOn(runner, "start").mockResolvedValue();
  const manual = vi.spyOn(runner, "submitManualCallback").mockReturnValue(true);
  const cancel = vi.spyOn(runner, "cancel").mockImplementation(() => {});
  const skip = vi.spyOn(runner, "skip").mockImplementation(() => {});
  const extend = vi.spyOn(runner, "extendWait").mockImplementation(() => {});
  const show = vi.spyOn(runner, "showBrowser").mockImplementation(() => {});
  const retry = vi.spyOn(runner, "retryBatch").mockResolvedValue();
  const resolve = vi.spyOn(runner, "resolveResult").mockResolvedValue(result());
  const reconcile = vi.spyOn(runner, "reconcileResult").mockResolvedValue(result());
  const save = vi.spyOn(runner, "retryResultSave").mockResolvedValue(result());
  const schedule = vi.spyOn(runner, "retryScheduling").mockResolvedValue(result());
  const banned = vi.spyOn(runner, "deleteBannedAccounts").mockRejectedValueOnce(new ValueError("没有可删除的已封禁账号。"));
  expect(await handlers[channel.JOBS_START]({ entry_ids: ["entry", "entry"] })).toMatchObject(ok({ job: { step: "idle" } }));
  expect(start).toHaveBeenCalledExactlyOnceWith(["entry"], ["entry"]);
  expect(await handlers[channel.JOBS_MANUAL_CALLBACK]({ callback_url: "http://localhost/cb", run_id: "run", item_id: "entry" }))
    .toMatchObject(ok({ authorized: true }));
  expect(manual).toHaveBeenCalledExactlyOnceWith("http://localhost/cb", "run", "entry");
  expect(await handlers[channel.JOBS_CANCEL]()).toMatchObject(ok({ ok: true }));
  expect(cancel).toHaveBeenCalledOnce();
  for (const action of ["skip", "extend-wait", "show-browser", "retry-failed", "resume"]) {
    expect(await handlers[channel.JOBS_CONTROL](action)).toMatchObject(ok({ ok: true }));
  }
  expect(skip).toHaveBeenCalledOnce();
  expect(extend).toHaveBeenCalledOnce();
  expect(show).toHaveBeenCalledOnce();
  expect(retry.mock.calls).toEqual([[false], [true]]);
  expect(await handlers[channel.JOBS_CONTROL]("bad")).toMatchObject(failure(400));
  expect(await handlers[channel.JOBS_STATUS](99)).toMatchObject(ok({ job: { logs_reset: true } }));
  expect(await handlers[channel.RESULTS_RESOLVE]("entry", { action: "confirm_written", account_id: 73 }))
    .toMatchObject(ok({ result: result() }));
  expect(resolve).toHaveBeenCalledExactlyOnceWith("entry", "confirm_written", 73);
  for (const action of ["reconcile", "retry-save", "retry-scheduling"]) {
    expect(await handlers[channel.RESULTS_ACTION]("entry", action)).toMatchObject(ok({ result: result() }));
  }
  for (const spy of [reconcile, save, schedule]) expect(spy).toHaveBeenCalledExactlyOnceWith("entry");
  expect(await handlers[channel.ACCOUNTS_DELETE_BANNED]({ entry_ids: ["entry", "entry"], delete_remote: false })).toMatchObject(failure(400));
  expect(banned).toHaveBeenCalledExactlyOnceWith(["entry"], false);
});

it.each([
  [new ValueError("bad"), 400, "VALIDATION_ERROR"], [new MissingEntryError(), 404, "NOT_FOUND"],
  [new ConflictError("busy"), 409, "CONFLICT"], [new StorageLoadError("corrupt"), 409, "STORAGE_LOAD_ERROR"],
  [new Sub2APIError("remote", 429), 429, "SUB2API_ERROR"], [new Sub2APIError("remote", 307), 502, "SUB2API_ERROR"],
  [new Sub2APIError("network"), 502, "SUB2API_ERROR"], [new StorageError("write"), 503, "STORAGE_ERROR"],
])("maps service error %s to HTTP-equivalent %i", (error, status, code) => {
  expect(mapIpcError(error)).toEqual({ status, code, message: error.message });
});

beforeEach(() => {
  electron.invoke.mockReset().mockResolvedValue(ok("response"));
  electron.on.mockClear();
  electron.removeListener.mockClear();
});

it("exposes all preload methods with their frozen channels and argument order", async () => {
  await import("../../src/preload/index");
  expect(electron.exposeInMainWorld).toHaveBeenCalledExactlyOnceWith("oauthHelper", expect.any(Object));
  const api = electron.exposeInMainWorld.mock.calls[0][1] as OAuthHelperApi;
  const batch = { text: "batch" };
  const account = { email, password: "pw" };
  const backup = { backup: config };
  const callback = { callback_url: "http://localhost/auth/callback" };
  const resolution = { action: "mark_not_written" } as const;
  const recovery = { action: "reset" } as const;
  const testCases: [Promise<unknown>, string, ...unknown[]][] = [
    [api.getHealth(), channel.HEALTH], [api.getState(), channel.STATE_GET],
    [api.recoverStorage(recovery), channel.STORAGE_RECOVER, recovery],
    [api.exportStorageData(), channel.STORAGE_EXPORT_DATA, {}],
    [api.exportStorageDialog(), channel.STORAGE_EXPORT_DIALOG, {}],
    [api.pickBackupFile(), channel.STORAGE_PICK_FILE], [api.importStorage(backup), channel.STORAGE_IMPORT, backup],
    [api.updateConfig(config), channel.CONFIG_UPDATE, config], [api.testSub2APIConnection(), channel.SUB2API_TEST, {}],
    [api.syncRemoteOpenAIAccounts(), channel.SUB2API_SYNC_OPENAI_ACCOUNTS],
    [api.createAccount(account), channel.ACCOUNTS_CREATE, account],
    [api.previewBatchAccounts(batch), channel.ACCOUNTS_BATCH_PREVIEW, batch],
    [api.batchCreateAccounts(batch), channel.ACCOUNTS_BATCH_CREATE, batch],
    [api.deleteBannedAccounts(), channel.ACCOUNTS_DELETE_BANNED, {}],
    [api.getAccount("entry"), channel.ACCOUNTS_GET, "entry"],
    [api.updateAccount("entry", account), channel.ACCOUNTS_UPDATE, "entry", account],
    [api.deleteAccount("entry"), channel.ACCOUNTS_DELETE, "entry"],
    [api.getAccountTotp("entry"), channel.ACCOUNTS_GET_TOTP, "entry"],
    [api.startJob({ entry_ids: ["entry"] }), channel.JOBS_START, { entry_ids: ["entry"] }],
    [api.submitManualCallback(callback), channel.JOBS_MANUAL_CALLBACK, callback],
    [api.cancelJob(), channel.JOBS_CANCEL], [api.controlJob("skip"), channel.JOBS_CONTROL, "skip"],
    [api.getJobStatus(), channel.JOBS_STATUS, null],
    [api.resolveResult("entry", resolution), channel.RESULTS_RESOLVE, "entry", resolution],
    [api.handleResultAction("entry", "reconcile"), channel.RESULTS_ACTION, "entry", "reconcile"],
    [api.writeClipboardText("text"), channel.CLIPBOARD_WRITE_TEXT, "text"], [api.revealDataDir(), channel.APP_REVEAL_DATA_DIR],
  ];
  expect(await Promise.all(testCases.map(([promise]) => promise))).toEqual(testCases.map(() => "response"));
  expect(electron.invoke.mock.calls).toEqual(testCases.map(([, ...invocation]) => invocation));
  const listener = vi.fn();
  const unsubscribe = api.onJobSnapshot(listener);
  const [event, notify] = electron.on.mock.calls[0];
  const snapshot = { job: {}, accounts: [] };
  notify({ sender: {} }, snapshot);
  expect(event).toBe(channel.EVENT_JOB_SNAPSHOT);
  expect(listener).toHaveBeenCalledExactlyOnceWith(snapshot);
  unsubscribe();
  expect(electron.removeListener).toHaveBeenCalledExactlyOnceWith(event, notify);
  electron.invoke.mockResolvedValueOnce({ ok: false, error: { status: 409, code: "CONFLICT", message: "busy" } });
  await expect(api.getHealth()).rejects.toMatchObject({ status: 409, code: "CONFLICT", message: "busy" });
  electron.invoke.mockResolvedValueOnce({ ok: false });
  await expect(api.getHealth()).rejects.toMatchObject({ status: 500, code: "INVALID_IPC_RESPONSE" });
});
