import * as fs from "node:fs/promises";
import { basename, dirname } from "node:path";
import type { IpcMain, IpcMainInvokeEvent, OpenDialogOptions, SaveDialogOptions } from "electron";
import { IPC_CHANNELS, type IpcChannel } from "../shared/ipc";
import type {
  IpcErrorPayload, IpcResult, RemoteGroup, RemoteOpenAIAccount, Sub2APIConfig, Sub2APIResource,
  SyncOpenAIAccountsResponse, TestConnectionResponse,
} from "../shared/types";
import { getConnectionSignature } from "../shared/connection";
import { MAX_CHECK_CONCURRENCY, type IntelligenceCheckTarget } from "../shared/intelligenceCheck";
import { runIntelligenceCheck } from "./intelligenceCheck";
import { RemoteCatalog, type CheckAccount } from "./remoteSync";
import { raceWithAbort } from "./abortUtils";
import { ConflictError, MissingEntryError, ValueError } from "./errors";
import type { OAuthJobManager } from "./oauthRunner";
import * as schemas from "./schemas";
import { atomicWrite, errorCode, localTimestamp, serializeAccount, StorageError, StorageLoadError, type StateStore } from "./storage";
import { Sub2APIClient, Sub2APIError } from "./sub2apiClient";
import { generateTotp, parseBatchAccounts, previewBatchAccounts } from "./totpUtils";

const { validate } = schemas;
type RequestChannel = Exclude<IpcChannel, typeof IPC_CHANNELS.EVENT_JOB_SNAPSHOT>;
type ServiceHandler = (...args: unknown[]) => Promise<IpcResult<unknown>>;
type ConnectionClient = Pick<Sub2APIClient, "listGroups" | "listProxies" | "listOpenAIAccounts"> &
  { close?: () => Promise<void> };

interface ServiceDependencies {
  store: StateStore;
  runner: OAuthJobManager;
  dataPath?: string;
  version?: string;
  platform?: NodeJS.Platform;
  now?: () => Date;
  connectionTimeoutMs?: number;
  syncTimeoutMs?: number;
  rendererSignal?: () => AbortSignal;
  clientFactory?: (config: Sub2APIConfig) => ConnectionClient;
  dialog: {
    showSaveDialog(options: SaveDialogOptions): Promise<{ canceled: boolean; filePath?: string }>;
    showOpenDialog(options: OpenDialogOptions): Promise<{ canceled: boolean; filePaths: string[] }>;
  };
  clipboard: { writeText(text: string): void };
  shell: { showItemInFolder(path: string): void; openPath(path: string): Promise<string> };
}

const service = "sub2api-oauth-helper";
const maxBackupBytes = 20 * 1024 * 1024;
const jsonFilter = [{ name: "JSON", extensions: ["json"] }];

export function mapIpcError(error: unknown): IpcErrorPayload {
  const message = error instanceof Error ? error.message : "操作失败。";
  if (error instanceof ValueError) return { status: 400, code: "VALIDATION_ERROR", message };
  if (error instanceof MissingEntryError) return { status: 404, code: "NOT_FOUND", message };
  if (error instanceof StorageLoadError) return { status: 409, code: "STORAGE_LOAD_ERROR", message };
  if (error instanceof ConflictError) return { status: 409, code: "CONFLICT", message };
  if (error instanceof Sub2APIError) {
    const status = error.statusCode >= 400 && error.statusCode < 600 ? error.statusCode : 502;
    return { status, code: "SUB2API_ERROR", message };
  }
  if (error instanceof StorageError) return { status: 503, code: "STORAGE_ERROR", message };
  return { status: 500, code: "INTERNAL_ERROR", message: "主进程操作失败，请重试。" };
}

function wrap<T>(handler: (...args: unknown[]) => T | Promise<T>): (...args: unknown[]) => Promise<IpcResult<T>> {
  return async (...args) => {
    try {
      return { ok: true, data: await handler(...args) };
    } catch (error) {
      return { ok: false, error: mapIpcError(error) };
    }
  };
}

function configResponse(config: Sub2APIConfig) {
  return { ...config, has_api_key: Boolean(config.api_key) };
}

export function createServiceHandlers(deps: ServiceDependencies) {
  const { store, runner, dialog, clipboard, shell } = deps;
  const dataPath = deps.dataPath ?? store.filePath;
  const now = deps.now ?? (() => new Date());
  const version = deps.version ?? "0.1.0";
  const platform = deps.platform ?? process.platform;
  const clientFactory = deps.clientFactory ?? ((config: Sub2APIConfig) => new Sub2APIClient(config));

  const serialize = (entry: NonNullable<ReturnType<StateStore["getAccount"]>>) => serializeAccount(entry, now().getTime() / 1000);
  const getAccount = (id: unknown) => {
    const entry = store.getAccount(validate(schemas.entryIdSchema, id));
    if (!entry) throw new MissingEntryError();
    return entry;
  };
  const exportData = (payload: unknown) => {
    const { scope, include_secrets } = validate(schemas.exportStorageSchema, payload === undefined ? {} : payload);
    return store.run(() => store.exportState(scope, include_secrets));
  };

  // A draft connection test must never replace the workbench's saved relay.
  type Snapshot = { key: string; syncedAt: string; catalog: RemoteCatalog };
  let active: Snapshot | undefined;
  let tested: Snapshot | undefined;
  let testedGroups: { key: string; groups: RemoteGroup[] } | undefined;
  let generation = 0;
  const activeChecks = new Map<number, AbortController>();

  function cancelChecks() {
    for (const controller of activeChecks.values()) controller.abort();
  }

  function snapshot(config: Sub2APIConfig, items: RemoteOpenAIAccount[], groups?: RemoteGroup[]): Snapshot {
    const time = now();
    const key = getConnectionSignature(config);
    return {
      key,
      syncedAt: localTimestamp(time).slice(0, 19).replace("T", " "),
      catalog: new RemoteCatalog(items, time.getTime(), groups, key),
    };
  }

  function report(baseUrl: string, source: Snapshot): SyncOpenAIAccountsResponse {
    return {
      base_url: baseUrl,
      synced_at: source.syncedAt,
      accounts: source.catalog.accounts,
      report: source.catalog.report(store.accountIdentities),
    };
  }

  function resetCatalogs() {
    cancelChecks();
    generation++;
    active = undefined;
    tested = undefined;
    testedGroups = undefined;
  }

  async function withCheckAccount<T>(
    target: IntelligenceCheckTarget, signal: AbortSignal,
    run: (client: Sub2APIClient, account: CheckAccount) => Promise<T>,
  ): Promise<T> {
    const { config, account } = await store.run(() => {
      signal.throwIfAborted();
      store.requireWritable();
      const config = store.getConfig();
      const account = active?.key === getConnectionSignature(config)
        ? active.catalog.getAccount(target.account_id) : undefined;
      if (!account) throw new ConflictError("请先同步当前中转站账号，再选择检测账号。");
      if (account.checkUnavailableReason) throw new ConflictError(account.checkUnavailableReason);
      if (account.checkIdentity !== target.check_identity) {
        throw new ConflictError("中转站或账号身份已变化，请重新同步并选择检测账号。");
      }
      return { config, account };
    });
    signal.throwIfAborted();
    const client = new Sub2APIClient(config);
    try {
      return await run(client, account);
    } finally {
      await client.close();
    }
  }

  async function listCheckModels(payload: unknown) {
    const target = validate(schemas.checkTargetSchema, payload);
    const deadline = AbortSignal.timeout(20_000);
    const owner = deps.rendererSignal?.();
    const signal = owner ? AbortSignal.any([owner, deadline]) : deadline;
    try {
      return await withCheckAccount(target, signal, (client, account) => client.listCheckModels(account, signal));
    } catch (error) {
      if (deadline.aborted) throw new Sub2APIError("获取账号模型列表超时，请重新同步后再试。", 504);
      throw error;
    }
  }

  async function checkAccount(payload: unknown) {
    const request = validate(schemas.intelligenceCheckSchema, payload);
    if (activeChecks.has(request.account_id)) throw new ConflictError("该账号正在检测，请勿重复提交。");
    if (activeChecks.size >= MAX_CHECK_CONCURRENCY) {
      throw new ConflictError(`最多同时检测 ${MAX_CHECK_CONCURRENCY} 个账号。`);
    }
    const controller = new AbortController();
    activeChecks.set(request.account_id, controller);
    const owner = deps.rendererSignal?.();
    const deadline = AbortSignal.timeout(10 * 60_000);
    const signal = AbortSignal.any(owner ? [controller.signal, owner, deadline] : [controller.signal, deadline]);
    try {
      return await withCheckAccount(request, signal, (client, account) =>
        runIntelligenceCheck(client, account, request, signal));
    } catch (error) {
      if (controller.signal.aborted || owner?.aborted) return null;
      if (signal.aborted) throw new Sub2APIError("检测超时，请稍后重试。", 504);
      throw error;
    } finally {
      activeChecks.delete(request.account_id);
    }
  }

  async function testConnection(payload: unknown): Promise<TestConnectionResponse> {
    const { resources, ...override } = validate(schemas.testConnectionSchema, payload === undefined ? {} : payload);
    const saved = await store.run(() => store.getConfig());
    const config = {
      ...saved, base_url: override.base_url ?? saved.base_url, auth_mode: override.auth_mode ?? saved.auth_mode,
      api_key: override.api_key ?? saved.api_key,
    };
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), deps.connectionTimeoutMs ?? 20_000);
    const result: TestConnectionResponse = { ok: true, resources: {} };
    const key = getConnectionSignature(config);
    const epoch = generation;
    let remote: RemoteOpenAIAccount[] | undefined;
    async function fetch(resource: Sub2APIResource) {
      let client: ConnectionClient | undefined;
      try {
        client = clientFactory(config);
        const { signal } = deadline;
        if (resource === "groups") {
          const items = await raceWithAbort(client.listGroups(signal), signal);
          result.groups = items;
          result.resources.groups = { ok: true, complete: true, count: items.length, items };
        } else if (resource === "proxies") {
          const items = await raceWithAbort(client.listProxies(signal), signal);
          result.proxies = items;
          result.resources.proxies = { ok: true, complete: true, count: items.length, items };
        } else {
          remote = await raceWithAbort(client.listOpenAIAccounts("", 200, signal), signal);
        }
      } catch (error) {
        result.ok = false;
        result[resource] = [];
        result.resources[resource] = {
          ok: false, complete: false, count: 0,
          error: deadline.signal.aborted ? "连接测试超时，请单独重试。" :
            error instanceof Sub2APIError || error instanceof ValueError ? error.message : "连接测试失败，请重试。",
        };
      } finally {
        if (client?.close) await raceWithAbort(client.close().catch(() => {}), deadline.signal).catch(() => {});
      }
    }
    try {
      await Promise.all(resources.map(fetch));
      const groups = result.groups ?? (testedGroups?.key === key ? testedGroups.groups : undefined);
      const next = remote && snapshot(config, remote, groups);
      if (next) {
        const items = next.catalog.accounts;
        result.openai_accounts = items;
        result.resources.openai_accounts = { ok: true, complete: true, count: items.length, items };
      }
      if (generation === epoch) {
        testedGroups = groups && { key, groups };
        if (tested?.key !== key || resources.includes("openai_accounts")) tested = next;
        if (next && key === getConnectionSignature(store.getConfig())) {
          active = next;
          generation++;
        }
      }
      return result;
    } finally {
      clearTimeout(timer);
    }
  }

  async function syncOpenAIAccounts(): Promise<SyncOpenAIAccountsResponse> {
    const saved = await store.run(() => {
      store.requireWritable();
      return store.getConfig();
    });
    if (!saved.base_url.trim() || !saved.api_key.trim()) {
      throw new ValueError("请先在「连接与策略」填写并保存 Sub2API 地址与管理员密钥 / Token");
    }
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), deps.syncTimeoutMs ?? deps.connectionTimeoutMs ?? 30_000);
    const epoch = generation;
    let client: ConnectionClient | undefined;
    try {
      try {
        client = clientFactory(saved);
      } catch (error) {
        if (error instanceof Sub2APIError) throw new ValueError(error.message, { cause: error });
        throw error;
      }
      const items = await raceWithAbort(client.listOpenAIAccounts("", 200, deadline.signal), deadline.signal);
      // The lite catalog only carries group IDs. A slow or forbidden name lookup
      // must not discard the account snapshot or stall the next refresh.
      let groups: RemoteGroup[] | undefined;
      if (items.some((item) => item.group_ids?.length)) {
        const signal = AbortSignal.any([deadline.signal, AbortSignal.timeout(2500)]);
        try {
          const list = await raceWithAbort(client.listGroups(signal), signal);
          groups = list.map(({ id, name }) => ({ id, name }));
        } catch (error) {
          if (!signal.aborted && !(error instanceof Sub2APIError)) throw error;
        }
      }
      const next = snapshot(saved, items, groups);
      if (generation === epoch && next.key === getConnectionSignature(store.getConfig())) active = next;
      return report(saved.base_url, next);
    } catch (error) {
      if (deadline.signal.aborted) throw new Sub2APIError("同步中转站账号超时，请重试。", 504);
      if (error instanceof Sub2APIError || error instanceof ValueError) throw error;
      throw new Sub2APIError("同步中转站账号失败，请重试。");
    } finally {
      clearTimeout(timer);
      if (client?.close) await client.close().catch(() => {});
    }
  }

  return {
    [IPC_CHANNELS.HEALTH]: wrap(() => ({ ok: true as const, service, version })),
    [IPC_CHANNELS.STATE_GET]: wrap(() => store.run(() => ({
      config: configResponse(store.getConfig()), accounts: store.listAccounts().map(serialize),
      job: runner.getStatus(), storage: store.getStorageStatus(), meta: { service, version, platform, data_path: dataPath },
    }))),
    [IPC_CHANNELS.STORAGE_RECOVER]: wrap(async (payload) => {
      const { action } = validate(schemas.recoverSchema, payload);
      const recovery = await runner.recoverStorage(action);
      resetCatalogs();
      return { ok: true as const, ...recovery };
    }),
    [IPC_CHANNELS.STORAGE_EXPORT_DATA]: wrap(exportData),
    [IPC_CHANNELS.STORAGE_EXPORT_DIALOG]: wrap(async (payload) => {
      const backup = await exportData(payload);
      const { scope, secrets_redacted } = backup;
      const dateTime = localTimestamp(now()).slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
      const name = "sub2api-helper-" + (scope === "config" ? "config" : "backup") + "-" + dateTime + ".json";
      const { canceled, filePath } = await dialog.showSaveDialog({ defaultPath: name, filters: jsonFilter });
      if (canceled || !filePath) return { canceled: true, file_path: null, file_name: null, scope, secrets_redacted };
      try {
        await atomicWrite(filePath, JSON.stringify(backup, null, 2), fs, platform);
      } catch (error) {
        throw new StorageError("无法保存备份文件，请检查目标目录权限。", { cause: error });
      }
      return { canceled: false, file_path: filePath, file_name: basename(filePath), scope, secrets_redacted };
    }),
    [IPC_CHANNELS.STORAGE_PICK_FILE]: wrap(async () => {
      const { canceled, filePaths } = await dialog.showOpenDialog({ filters: jsonFilter, properties: ["openFile"] });
      const path = filePaths[0];
      if (canceled || !path) return { canceled: true, file_path: null, file_name: null, content: null };
      let content: string;
      try {
        const file = await fs.open(path, "r");
        try {
          const info = await file.stat();
          if (!info.isFile()) throw new ValueError("请选择 JSON 文件。");
          if (info.size > maxBackupBytes) throw new ValueError("备份文件超过 20 MB，无法导入。");
          const chunks: Buffer[] = [];
          let total = 0;
          for await (const chunk of file.createReadStream({ autoClose: false })) {
            total += chunk.length;
            if (total > maxBackupBytes) throw new ValueError("备份文件超过 20 MB，无法导入。");
            chunks.push(chunk);
          }
          content = Buffer.concat(chunks, total).toString("utf8");
        } finally {
          await file.close();
        }
      } catch (error) {
        if (error instanceof ValueError) throw error;
        throw new StorageError("无法读取备份文件，请检查文件权限。", { cause: error });
      }
      return { canceled: false, file_name: basename(path), file_path: path, content };
    }),
    [IPC_CHANNELS.STORAGE_IMPORT]: wrap(async (payload) => {
      const request = validate(schemas.importStorageSchema, payload);
      const result = await runner.accountChange("", () => store.importState(
        request.backup, request.strategy, request.preview, request.restore_config,
        new Set(Object.keys(runner.getStatus().pending_saves)), request.import_accounts, request.keep_existing_api_key_if_empty,
      ));
      if (!result.preview && result.will_restore_config && result.config_summary.connection_changed) resetCatalogs();
      return result;
    }),
    [IPC_CHANNELS.CONFIG_UPDATE]: wrap(async (payload) => {
      const previous = getConnectionSignature(store.getConfig());
      const config = await store.updateConfig(validate(schemas.configSchema, payload));
      const key = getConnectionSignature(config);
      if (previous !== key) {
        cancelChecks();
        generation++;
        active = tested?.key === key ? tested : undefined;
      }
      return { config: configResponse(config) };
    }),
    [IPC_CHANNELS.SUB2API_TEST]: wrap(testConnection),
    [IPC_CHANNELS.SUB2API_SYNC_OPENAI_ACCOUNTS]: wrap(syncOpenAIAccounts),
    [IPC_CHANNELS.SUB2API_CACHED_SYNC]: wrap(() => store.run(() => {
      const saved = store.getConfig();
      return active && active.key === getConnectionSignature(saved) ? report(saved.base_url, active) : null;
    })),
    [IPC_CHANNELS.CHECK_MODELS]: wrap(listCheckModels),
    [IPC_CHANNELS.CHECK_RUN]: wrap(checkAccount),
    [IPC_CHANNELS.CHECK_CANCEL]: wrap(() => {
      cancelChecks();
      return { ok: true as const };
    }),
    [IPC_CHANNELS.ACCOUNTS_CREATE]: wrap(async (payload) => ({
      account: serialize(await store.addAccount(validate(schemas.accountCreateSchema, payload))),
    })),
    [IPC_CHANNELS.ACCOUNTS_BATCH_PREVIEW]: wrap((payload) => {
      const { text } = validate(schemas.batchImportSchema, payload);
      return store.run(() => {
        const { valid, ...report } = previewBatchAccounts(text, store.listAccounts().map((entry) => entry.email));
        return { ...report, valid: valid.map(({ line, email }) => ({ line, email })) };
      });
    }),
    [IPC_CHANNELS.ACCOUNTS_BATCH_CREATE]: wrap(async (payload) => {
      const { text, valid_only, ...defaults } = validate(schemas.batchImportSchema, payload);
      const parsed = valid_only ? previewBatchAccounts(text).valid : parseBatchAccounts(text);
      if (!parsed.length) throw new ValueError("未解析到有效账号行");
      const created = await store.addAccountsBatch(parsed.map((account) => ({
        ...defaults, ...account, browser_proxy: account.browser_proxy || defaults.browser_proxy,
      })));
      return { count: created.length, accounts: created.map(serialize) };
    }),
    [IPC_CHANNELS.ACCOUNTS_DELETE_BANNED]: wrap((payload) => {
      const { entry_ids, delete_remote } = validate(schemas.deleteBannedSchema, payload === undefined ? {} : payload);
      return runner.deleteBannedAccounts(entry_ids, delete_remote);
    }),
    [IPC_CHANNELS.ACCOUNTS_GET]: wrap((id) => store.run(() => ({ account: serialize(getAccount(id)) }))),
    [IPC_CHANNELS.ACCOUNTS_UPDATE]: wrap(async (id, payload) => {
      const entryId = validate(schemas.entryIdSchema, id);
      const request = validate(schemas.accountUpdateSchema, payload);
      const entry = await runner.accountChange(entryId, () => store.updateAccount(entryId, request));
      if (!entry) throw new MissingEntryError();
      return { account: serialize(entry) };
    }),
    [IPC_CHANNELS.ACCOUNTS_DELETE]: wrap(async (id) => {
      const entryId = validate(schemas.entryIdSchema, id);
      if (!await runner.accountChange(entryId, () => store.deleteAccount(entryId), true)) throw new MissingEntryError();
      return { ok: true as const };
    }),
    [IPC_CHANNELS.ACCOUNTS_GET_TOTP]: wrap((id) => store.run(() => generateTotp(getAccount(id).totp_secret, now().getTime() / 1000))),
    [IPC_CHANNELS.JOBS_START]: wrap(async (payload) => {
      const { entry_ids, duplicate_ids } = validate(schemas.startJobSchema, payload);
      await runner.start(entry_ids, duplicate_ids);
      return runner.snapshot();
    }),
    [IPC_CHANNELS.JOBS_MANUAL_CALLBACK]: wrap((payload) => {
      const { callback_url, run_id, item_id } = validate(schemas.manualCallbackSchema, payload);
      const authorized = runner.submitManualCallback(callback_url, run_id, item_id);
      return { ok: true as const, authorized, ...runner.snapshot() };
    }),
    [IPC_CHANNELS.JOBS_CANCEL]: wrap(() => {
      runner.cancel();
      return { ok: true as const, ...runner.snapshot() };
    }),
    [IPC_CHANNELS.JOBS_CONTROL]: wrap(async (payload) => {
      const action = validate(schemas.controlSchema, payload);
      if (action === "skip") runner.skip();
      else if (action === "extend-wait") runner.extendWait();
      else if (action === "show-browser") runner.showBrowser();
      else await runner.retryBatch(action === "resume");
      return { ok: true as const, ...runner.snapshot() };
    }),
    [IPC_CHANNELS.JOBS_STATUS]: wrap((cursor) => runner.snapshot(validate(schemas.logCursorSchema, cursor))),
    [IPC_CHANNELS.RESULTS_RESOLVE]: wrap(async (id, payload) => {
      const entryId = validate(schemas.entryIdSchema, id);
      const { action, account_id } = validate(schemas.resolveResultSchema, payload);
      const result = await runner.resolveResult(entryId, action, account_id);
      return { ...runner.snapshot(), result };
    }),
    [IPC_CHANNELS.RESULTS_ACTION]: wrap(async (id, payload) => {
      const entryId = validate(schemas.entryIdSchema, id);
      const action = validate(schemas.resultActionSchema, payload);
      const actions = {
        "retry-save": () => runner.retryResultSave(entryId),
        reconcile: () => runner.reconcileResult(entryId),
        "retry-scheduling": () => runner.retryScheduling(entryId),
      };
      const result = await actions[action]();
      return { ...runner.snapshot(), result };
    }),
    [IPC_CHANNELS.CLIPBOARD_WRITE_TEXT]: wrap((payload) => {
      clipboard.writeText(validate(schemas.clipboardSchema, payload));
      return { ok: true as const };
    }),
    [IPC_CHANNELS.APP_REVEAL_DATA_DIR]: wrap(async () => {
      try {
        try {
          await fs.access(dataPath);
          shell.showItemInFolder(dataPath);
        } catch (error) {
          if (errorCode(error) !== "ENOENT") throw error;
          const dir = dirname(dataPath);
          await fs.mkdir(dir, { recursive: true, mode: 0o700 });
          if (await shell.openPath(dir)) throw new Error("目录打开失败");
        }
      } catch (error) {
        throw new StorageError("无法打开本地数据目录。", { cause: error });
      }
      return { ok: true as const };
    }),
  } satisfies Record<RequestChannel, ServiceHandler>;
}

export function registerIpcHandlers(
  ipc: Pick<IpcMain, "handle">, handlers: ReturnType<typeof createServiceHandlers>,
  isTrusted: (event: IpcMainInvokeEvent) => boolean,
): void {
  for (const [channel, handler] of Object.entries(handlers)) {
    ipc.handle(channel, (event, ...args: unknown[]) => {
      if (!isTrusted(event)) {
        return { ok: false, error: { status: 403, code: "FORBIDDEN", message: "请求来自未知窗口。" } };
      }
      return (handler as ServiceHandler)(...args);
    });
  }
}
