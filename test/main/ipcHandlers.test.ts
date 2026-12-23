import * as fs from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { IPC_CHANNELS as channel, type OAuthHelperApi } from "../../src/shared/ipc";
import { MAX_CHECK_CONCURRENCY } from "../../src/shared/intelligenceCheck";
import type { IpcResult, RemoteOpenAIAccount } from "../../src/shared/types";
import { ConflictError, ValueError } from "../../src/main/errors";
import { createServiceHandlers, mapIpcError, registerIpcHandlers } from "../../src/main/ipcHandlers";
import { OAuthJobManager } from "../../src/main/oauthRunner";
import { StateStore, StorageError } from "../../src/main/storage";
import { Sub2APIClient, Sub2APIError } from "../../src/main/sub2apiClient";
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

it("reports app metadata and validates config and account requests", async () => {
  const { handlers, store } = await setup();
  expect(await handlers[channel.STATE_GET]()).toMatchObject(ok({
    storage: { load_error: "", backup_available: false }, meta: { data_path: store.filePath, platform: process.platform },
    config: { has_api_key: false, headless_login: true }, job: { step: "idle" }, accounts: [],
  }));
  expect(await handlers[channel.CONFIG_UPDATE]({ ...config, api_key: " test-admin " })).toEqual(ok({ config: { ...config, has_api_key: true } }));
  expect(await handlers[channel.CONFIG_UPDATE]({ default_priority: true })).toMatchObject(failure(400));
  expect(await handlers[channel.ACCOUNTS_CREATE]({ password: "pw" })).toMatchObject(failure(400));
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
  expect(await handlers[channel.ACCOUNTS_DELETE](id)).toMatchObject({ error: { status: 404, code: "NOT_FOUND" } });
});

it("keeps the local record after remote validation fails and allows an explicit local-only retry", async () => {
  const { store, handlers } = await setup();
  await store.updateConfig({ ...config, base_url: "invalid" });
  const entry = await store.addAccount({ email, password: "pw" });
  await store.recordRunResult(entry.id, result({ status: "banned", stage: "login" }));

  const deletion = await handlers[channel.ACCOUNTS_DELETE_BANNED]({ entry_ids: [entry.id] });
  expect(deletion).toMatchObject({
    ok: false, error: { status: 400, code: "VALIDATION_ERROR", message: expect.stringMatching(/地址无效/) },
  });
  expect(store.getAccount(entry.id)?.last_status).toBe("banned");
  const retry = unwrap(await handlers[channel.ACCOUNTS_DELETE_BANNED]({ entry_ids: [entry.id, entry.id], delete_remote: false }));
  expect(retry).toMatchObject({ requested_count: 1, deleted_ids: [entry.id], deleted_remote_count: 0 });
  expect(store.getAccount(entry.id)).toBeNull();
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
  const { handlers, store, dataPath } = await setup({ clientFactory });
  await store.updateConfig(config);
  const entry = await store.addAccount({ email, password: "pw" });
  await store.recordRunResult(entry.id, result({ status: "banned", stage: "login" }));
  const localAccounts = store.listAccounts();
  const savedFile = await fs.readFile(dataPath, "utf8");

  const snapshot = unwrap(await handlers[channel.SUB2API_SYNC_OPENAI_ACCOUNTS]());
  expect(snapshot).toMatchObject({
    base_url: config.base_url, synced_at: "2026-12-08 23:52:04",
    accounts: [{
      id: 73, email, status: "error", current_concurrency: 2, concurrency: 3, priority: 0,
      groupMemberships: [{ id: 2, label: "生产 #2" }, { id: 5, label: "#5" }], healthCategory: "error", planType: "plus",
    }],
    report: {
      matches: [{
        entryId: entry.id, category: "error", remoteAccountId: 73, detail: "token expired",
        remoteHealth: { groupLabel: "生产 #2 · #5", usageWindows: [{ percent: 34 }, { percent: 70 }] },
      }],
      remoteOnly: [], summary: { remoteTotal: 1, errorCount: 1, needsLoginCount: 1 },
    },
  });
  expect(JSON.stringify(snapshot)).not.toContain("remote-token");
  expect(clientFactory).toHaveBeenCalledExactlyOnceWith(config);
  expect(listOpenAIAccounts).toHaveBeenCalledExactlyOnceWith("", 200, expect.any(AbortSignal));
  expect(close).toHaveBeenCalledExactlyOnceWith();
  expect(listGroups).toHaveBeenCalledOnce();
  expect(listProxies).not.toHaveBeenCalled();
  expect(store.getConfig()).toEqual(config);
  expect(store.listAccounts()).toEqual(localAccounts);
  expect(await fs.readFile(dataPath, "utf8")).toBe(savedFile);
});

it("rematches the current queue offline and only adopts a tested relay after saving its exact connection", async () => {
  const listOpenAIAccounts = vi.fn()
    .mockResolvedValueOnce([{ id: 1, email, status: "active" }])
    .mockResolvedValueOnce([{ id: 2, credentials: { email, access_token: "private-token" }, status: "error" }]);
  const { handlers, store } = await setup({
    clientFactory: () => ({ listOpenAIAccounts, listGroups: async () => [], listProxies: async () => [] }),
  });
  const cached = async () => unwrap(await handlers[channel.SUB2API_CACHED_SYNC]());
  await store.updateConfig(config);
  expect(await cached()).toBeNull();
  const initial = unwrap(await handlers[channel.SUB2API_SYNC_OPENAI_ACCOUNTS]());
  expect(initial.report.remoteOnly[0].account.id).toBe(1);
  const entry = await store.addAccount({ email, password: "local-only" });
  expect((await cached())?.report).toMatchObject({
    matches: [{ entryId: entry.id, remoteAccountId: 1, category: "healthy" }], remoteOnly: [],
  });
  await store.updateAccount(entry.id, { target_account_id: 2 });
  expect((await cached())?.report.matches[0].matchKind).toBe("target_missing");

  const draft = { ...config, api_key: "second-operator" };
  const test = unwrap(await handlers[channel.SUB2API_TEST]({ api_key: draft.api_key, resources: ["openai_accounts"] }));
  expect(test.openai_accounts).toMatchObject([{ id: 2, email }]);
  expect(JSON.stringify(test)).not.toContain("private-token");
  expect((await cached())?.accounts[0].id).toBe(1);
  unwrap(await handlers[channel.CONFIG_UPDATE](draft));
  expect((await cached())?.report.matches[0]).toMatchObject({ remoteAccountId: 2, category: "error" });
  await store.deleteAccount(entry.id);
  expect((await cached())?.report.remoteOnly[0].account.id).toBe(2);
  unwrap(await handlers[channel.CONFIG_UPDATE]({ ...draft, auth_mode: "bearer" }));
  expect(await cached()).toBeNull();
  expect(listOpenAIAccounts).toHaveBeenCalledTimes(2);
});

it("limits intelligence checks to the saved relay and prevents prompt or account substitution", async () => {
  const { handlers, store } = await setup({
    clientFactory: () => ({
      listOpenAIAccounts: async () => [{ id: 73, email }], listGroups: async () => [], listProxies: async () => [],
    }),
  });
  await store.updateConfig(config);
  const check = handlers[channel.CHECK_RUN];
  const request = { account_id: 73, check_identity: "not-synced", model: "gpt-5.4", reasoning_effort: "high" };
  for (const override of [
    { account_id: -1 }, { check_identity: undefined }, { check_identity: "" }, { model: "" },
    { reasoning_effort: "other" }, { prompt: "override" },
  ]) {
    expect(await check({ ...request, ...override })).toMatchObject(failure(400));
  }
  unwrap(await handlers[channel.SUB2API_TEST]({ api_key: "draft", resources: ["openai_accounts"] }));
  expect(await check(request)).toMatchObject(failure(409));
  unwrap(await handlers[channel.SUB2API_SYNC_OPENAI_ACCOUNTS]());
  expect(await check({ ...request, account_id: 74 })).toMatchObject(failure(409));
  expect(await handlers[channel.CHECK_MODELS]({ account_id: 74, check_identity: "wrong" })).toMatchObject(failure(409));
  unwrap(await handlers[channel.CONFIG_UPDATE]({ ...config, base_url: "https://new.example" }));
  expect(await check(request)).toMatchObject(failure(409));
});

it("rejects stale queued checks and model lookups after account replacement or a tested relay switch", async () => {
  let current = { id: 73, email, name: "account" };
  const { handlers, store } = await setup({
    clientFactory: () => ({
      listOpenAIAccounts: async () => [current], listGroups: async () => [], listProxies: async () => [],
    }),
  });
  await store.updateConfig(config);
  const sync = async () => unwrap(await handlers[channel.SUB2API_SYNC_OPENAI_ACCOUNTS]()).accounts[0];
  const original = await sync();
  const target = { account_id: 73, check_identity: original.checkIdentity };
  const request = { ...target, model: "gpt-5.4", reasoning_effort: "high" };
  const session = vi.spyOn(Sub2APIClient.prototype, "getCheckSession").mockRejectedValue(new Error("unexpected export"));
  const models = vi.spyOn(Sub2APIClient.prototype, "listCheckModels").mockResolvedValue(["gpt-5.4"]);
  try {
    await sync();
    expect(unwrap(await handlers[channel.CHECK_MODELS](target))).toEqual(["gpt-5.4"]);
    current = { ...current, email: "new-owner@example.com" };
    await sync();
    expect(await handlers[channel.CHECK_RUN](request)).toMatchObject(failure(409));
    expect(await handlers[channel.CHECK_MODELS](target)).toMatchObject(failure(409));
    current = { ...current, email };
    const other = { ...config, base_url: "https://another.example" };
    unwrap(await handlers[channel.SUB2API_TEST]({ base_url: other.base_url, resources: ["openai_accounts"] }));
    unwrap(await handlers[channel.CONFIG_UPDATE](other));
    expect(await handlers[channel.CHECK_RUN](request)).toMatchObject(failure(409));
    expect(await handlers[channel.CHECK_MODELS](target)).toMatchObject(failure(409));
    expect(session).not.toHaveBeenCalled();
    expect(models).toHaveBeenCalledOnce();
  } finally {
    session.mockRestore();
    models.mockRestore();
  }
});

it("blocks credential shadows and contradictory identities before discovery or export", async () => {
  const { handlers, store } = await setup({
    clientFactory: () => ({
      listOpenAIAccounts: async () => [
        { id: 73, parent_account_id: 2, quota_dimension: "spark" },
        { id: 74, extra: { email }, credentials: { email: "other@example.com" } },
      ], listGroups: async () => [], listProxies: async () => [],
    }),
  });
  await store.updateConfig(config);
  const { accounts } = unwrap(await handlers[channel.SUB2API_SYNC_OPENAI_ACCOUNTS]());
  const models = vi.spyOn(Sub2APIClient.prototype, "listCheckModels").mockResolvedValue([]);
  const session = vi.spyOn(Sub2APIClient.prototype, "getCheckSession").mockRejectedValue(new Error("unexpected export"));
  try {
    for (const account of accounts) {
      expect(account.checkUnavailableReason).toBeTruthy();
      const target = { account_id: account.id, check_identity: account.checkIdentity ?? "ineligible" };
      expect(await handlers[channel.CHECK_MODELS](target)).toMatchObject(failure(409));
      expect(await handlers[channel.CHECK_RUN]({ ...target, model: "gpt-5.4", reasoning_effort: "high" })).toMatchObject(failure(409));
    }
    expect(session).not.toHaveBeenCalled();
    expect(models).not.toHaveBeenCalled();
  } finally {
    models.mockRestore();
    session.mockRestore();
  }
});

it("prevents duplicate detection and cancels the outstanding request without holding the store lock", async () => {
  const { store, handlers } = await setup({
    clientFactory: () => ({
      listOpenAIAccounts: async () => [{ id: 73, email }], listGroups: async () => [], listProxies: async () => [],
    }),
  });
  await store.updateConfig(config);
  const { accounts } = unwrap(await handlers[channel.SUB2API_SYNC_OPENAI_ACCOUNTS]());
  const started = deferred<void>();
  const session = vi.spyOn(Sub2APIClient.prototype, "getCheckSession").mockImplementation((_, signal) => {
    const { promise, reject } = deferred<never>();
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    started.resolve();
    return promise;
  });
  try {
    const request = { account_id: 73, check_identity: accounts[0].checkIdentity, model: "gpt-5.4", reasoning_effort: "high" };
    const pending = handlers[channel.CHECK_RUN](request);
    await started.promise;
    expect(await handlers[channel.CHECK_RUN](request)).toMatchObject(failure(409));
    expect(unwrap(await handlers[channel.STATE_GET]()).job.running).toBe(false);
    unwrap(await handlers[channel.CHECK_CANCEL]());
    expect(await pending).toEqual(ok(null));
    expect(session).toHaveBeenCalledOnce();
  } finally {
    session.mockRestore();
  }
});

it.each(["cancel", "change relay", "renderer lost", "restore config"])(
  "bounds parallel checks, reuses freed slots and aborts every active request on %s", async (action) => {
  const accounts = Array.from({ length: MAX_CHECK_CONCURRENCY + 1 }, (_, i) => ({ id: i + 1, email: `${i}@example.com` }));
  const owner = new AbortController();
  const { store, handlers } = await setup({
    rendererSignal: () => owner.signal,
    clientFactory: () => ({
      listOpenAIAccounts: async () => accounts, listGroups: async () => [], listProxies: async () => [],
    }),
  });
  await store.updateConfig(config);
  const snapshot = unwrap(await handlers[channel.SUB2API_SYNC_OPENAI_ACCOUNTS]());
  const gates = accounts.map(() => deferred<never>());
  const session = vi.spyOn(Sub2APIClient.prototype, "getCheckSession").mockImplementation(({ id }, signal) => {
    const gate = gates[id - 1];
    signal.addEventListener("abort", () => gate.reject(signal.reason), { once: true });
    return gate.promise;
  });
  const check = (account_id: number) => handlers[channel.CHECK_RUN]({
    account_id, check_identity: snapshot.accounts[account_id - 1].checkIdentity, model: "gpt-5.4", reasoning_effort: "high",
  });
  try {
    const requests = accounts.slice(0, MAX_CHECK_CONCURRENCY).map(({ id }) => check(id));
    await vi.waitFor(() => expect(session).toHaveBeenCalledTimes(MAX_CHECK_CONCURRENCY));
    expect(await check(accounts.length)).toMatchObject(failure(409));
    gates[0].reject(new Sub2APIError("账号授权失败", 401));
    expect(await requests[0]).toMatchObject(failure(401));
    requests[0] = check(accounts.length);
    await vi.waitFor(() => expect(session).toHaveBeenCalledTimes(accounts.length));
    if (action === "cancel") unwrap(await handlers[channel.CHECK_CANCEL]());
    else if (action === "renderer lost") owner.abort();
    else if (action === "restore config") {
      const backup = {
        config: { ...config, base_url: "https://new.example" },
        accounts: [{ id: "imported", email, password: "local-only" }],
      };
      unwrap(await handlers[channel.STORAGE_IMPORT]({ backup, preview: false, restore_config: false }));
      expect(store.getConfig()).toEqual(config);
      expect(store.listAccounts()[0].email).toBe(email);
      expect(unwrap(await handlers[channel.SUB2API_CACHED_SYNC]())?.accounts).toEqual(snapshot.accounts);
      expect(session.mock.calls.slice(1).every(([, signal]) => !signal.aborted)).toBe(true);
      unwrap(await handlers[channel.STORAGE_IMPORT]({ backup, preview: false, restore_config: true }));
      expect(unwrap(await handlers[channel.SUB2API_CACHED_SYNC]())).toBeNull();
    } else unwrap(await handlers[channel.CONFIG_UPDATE]({ ...config, base_url: "https://new.example" }));
    expect(await Promise.all(requests)).toEqual(Array(MAX_CHECK_CONCURRENCY).fill(ok(null)));
  } finally {
    unwrap(await handlers[channel.CHECK_CANCEL]());
    session.mockRestore();
  }
});

it("does not replace a newer tested catalog when an earlier sync finishes late", async () => {
  const started = deferred<void>();
  const pending = deferred<RemoteOpenAIAccount[]>();
  const listOpenAIAccounts = vi.fn()
    .mockImplementationOnce(() => { started.resolve(); return pending.promise; })
    .mockResolvedValueOnce([{ id: 2, email }]);
  const { handlers, store } = await setup({
    clientFactory: () => ({ listOpenAIAccounts, listGroups: async () => [], listProxies: async () => [] }),
  });
  await store.updateConfig(config);
  const older = handlers[channel.SUB2API_SYNC_OPENAI_ACCOUNTS]();
  await started.promise;
  unwrap(await handlers[channel.SUB2API_TEST]({ resources: ["openai_accounts"] }));
  pending.resolve([{ id: 1, email }]);
  await older;
  expect(unwrap(await handlers[channel.SUB2API_CACHED_SYNC]())?.accounts[0].id).toBe(2);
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
  const snapshot = unwrap(await handlers[channel.SUB2API_SYNC_OPENAI_ACCOUNTS]());
  expect(snapshot.report.remoteOnly).toMatchObject([{
    account: { id: 73, status: "active", current_concurrency: 0 }, health: { groupLabel: "#6" },
  }]);
});

it.each([{ base_url: "   " }, { api_key: "   " }])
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
  expect(await pending).toMatchObject(ok({
    base_url: config.base_url, synced_at: "2026-12-08 23:52:04", accounts: [],
    report: { matches: [], remoteOnly: [], summary: { remoteTotal: 0, localTotal: 0 } },
  }));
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
  const { handlers, runner, store } = await setup();
  const request = { backup: { base_url: "https://new.example", api_key: "secret" }, restore_config: true };
  vi.spyOn(runner, "accountChange").mockRejectedValueOnce(new ConflictError("请等待当前登录批次结束。"));
  expect(await handlers[channel.STORAGE_IMPORT](request)).toMatchObject({ error: { status: 409, code: "CONFLICT" } });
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
  const retry = vi.spyOn(runner, "retryBatch").mockResolvedValue();
  const resolve = vi.spyOn(runner, "resolveResult").mockResolvedValue(result());
  unwrap(await handlers[channel.JOBS_START]({ entry_ids: ["entry", "entry"] }));
  expect(start).toHaveBeenCalledExactlyOnceWith(["entry"], ["entry"]);
  expect(await handlers[channel.JOBS_MANUAL_CALLBACK]({ callback_url: "http://localhost/cb", run_id: "run", item_id: "entry" }))
    .toMatchObject(ok({ authorized: true }));
  expect(manual).toHaveBeenCalledExactlyOnceWith("http://localhost/cb", "run", "entry");
  for (const action of ["retry-failed", "resume"]) unwrap(await handlers[channel.JOBS_CONTROL](action));
  expect(retry.mock.calls).toEqual([[false], [true]]);
  expect(await handlers[channel.JOBS_CONTROL]("bad")).toMatchObject(failure(400));
  expect(await handlers[channel.JOBS_STATUS](99)).toMatchObject(ok({ job: { logs_reset: true } }));
  expect(await handlers[channel.RESULTS_RESOLVE]("entry", { action: "confirm_written", account_id: 73 }))
    .toMatchObject(ok({ result: result() }));
  expect(resolve).toHaveBeenCalledExactlyOnceWith("entry", "confirm_written", 73);
  for (const [action, method] of [
    ["reconcile", "reconcileResult"], ["retry-save", "retryResultSave"], ["retry-scheduling", "retryScheduling"],
  ] as const) {
    const operation = vi.spyOn(runner, method).mockResolvedValue(result());
    unwrap(await handlers[channel.RESULTS_ACTION]("entry", action));
    expect(operation).toHaveBeenCalledExactlyOnceWith("entry");
  }
});

it("distinguishes storage errors and hides unexpected exception details", () => {
  expect(mapIpcError(new StorageError("disk full"))).toEqual({ status: 503, code: "STORAGE_ERROR", message: "disk full" });
  expect(mapIpcError(new Sub2APIError("redirect", 307))).toMatchObject({ status: 502, code: "SUB2API_ERROR" });
  expect(mapIpcError(new Error("private"))).toMatchObject({
    status: 500, code: "INTERNAL_ERROR", message: expect.not.stringContaining("private"),
  });
});

it("blocks untrusted reads and propagates account changes and errors through the desktop bridge", async () => {
  const { handlers, store } = await setup();
  const entry = await store.addAccount({ email, password: "local" });
  const handle = vi.fn<Parameters<typeof registerIpcHandlers>[0]["handle"]>();
  let trusted = false;
  registerIpcHandlers({ handle }, handlers, () => trusted);
  const routes = new Map(handle.mock.calls);
  electron.invoke.mockImplementation(async (name: string, ...args: unknown[]) => {
    const route = routes.get(name)!;
    return route({} as Parameters<typeof route>[0], ...args);
  });
  // Loading preload installs the bridge after the test's Electron transport is ready.
  await import("../../src/preload/index");
  expect(electron.exposeInMainWorld).toHaveBeenCalledWith("oauthHelper", expect.any(Object));
  const api = electron.exposeInMainWorld.mock.calls[0][1] as OAuthHelperApi;
  await expect(api.getState()).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
  trusted = true;
  for (const [action, reason] of [
    ["skip", /跳过/], ["extend-wait", /延长/], ["show-browser", /浏览器窗口/],
  ] as const) {
    await expect(api.controlJob(action)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(reason) });
  }
  await api.updateAccount(entry.id, { display_name: " updated " });
  expect((await api.getState()).accounts).toMatchObject([{ id: entry.id, display_name: "updated" }]);
  await expect(api.updateAccount("missing", { display_name: "x" })).rejects.toMatchObject({ status: 404, code: "NOT_FOUND" });
  const listener = vi.fn();
  const unsubscribe = api.onJobSnapshot(listener);
  const [event, notify] = electron.on.mock.calls[0];
  const snapshot = { job: {}, accounts: [] };
  notify({ sender: {} }, snapshot);
  expect(event).toBe(channel.EVENT_JOB_SNAPSHOT);
  expect(listener).toHaveBeenCalledExactlyOnceWith(snapshot);
  unsubscribe();
  expect(electron.removeListener).toHaveBeenCalledExactlyOnceWith(event, notify);
  electron.invoke.mockResolvedValueOnce({ ok: false });
  await expect(api.getHealth()).rejects.toMatchObject({ status: 500, code: "INVALID_IPC_RESPONSE" });
});
