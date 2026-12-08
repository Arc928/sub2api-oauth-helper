import { randomUUID } from "node:crypto";
import type {
  AccountEntry, BannedAccountDeletionItem, BatchItemStatus, BatchSnapshot,
  DeleteBannedResponse, JobSnapshot, JobStatus, PendingSaveEntry, RecoverAction,
  RemoteOpenAIAccount, ResolveAction, RunResult, Sub2APIConfig,
} from "../shared/types";
import { AsyncMutex, LoginCancelled, LoginSkipped, raceWithAbort } from "./abortUtils";
import { BrowserLogin, type LoginOptions } from "./browserLogin";
import { ConflictError, MissingEntryError, ValueError } from "./errors";
import { AccountBanned, parseProxySettings } from "./loginDetectors";
import { localTimestamp, serializeAccount, StateStore, StorageError } from "./storage";
import { OAUTH_OPERATION_KEY, Sub2APIClient, Sub2APIError, UncertainRemoteResult } from "./sub2apiClient";
import { emailKey } from "./totpUtils";

const uid = () => randomUUID().replace(/-/g, "");
const errorMessage = (error: unknown): string => error instanceof Error ? error.message || error.name : String(error);
const connected = (config: Sub2APIConfig) => Boolean(config.base_url && config.api_key);
const normalizedEmail = (email: string) => emailKey(email.trim());

type Client = Pick<Sub2APIClient,
  "listOpenAIAccounts" | "getOpenAIAccount" | "generateOpenAIAuthUrl" | "exchangeOpenAICode" |
  "applyOAuthCredentials" | "enableAccountScheduling" | "createOpenAIAccount" | "deleteOpenAIAccount"
> & { close?: () => Promise<void> };

interface RunnerOptions extends LoginOptions {
  clientFactory?: (config: Sub2APIConfig) => Client;
  onSnapshot?: (snapshot: JobSnapshot) => void;
}

function initialState(): JobStatus {
  return {
    running: false, step: "idle", waiting_reason: "", current_entry_id: "", current_email: "", current_index: 0,
    pending_entry_ids: [], total_count: 0, completed_count: 0, failed_count: 0, banned_count: 0, logs: [],
    events: [], log_cursor: 0, logs_reset: false, items: [], missing_ids: [], duplicate_ids: [], blocked_ids: [],
    can_skip: false, login_stage: "", browser_visible: false, can_show_browser: false, wait_remaining_seconds: null,
    can_extend_wait: false, helper: null, run_id: "", accepts_callback: false, cancelled_count: 0, skipped_count: 0,
    reconcile_count: 0, pending_saves: {},
  };
}

function runResult(status: RunResult["status"], message: string, fields: Partial<RunResult> = {}): RunResult {
  return {
    status, message, stage: "login", account_id: null, operation_id: "", base_url: "", email: "",
    run_id: "", scheduling: "not_requested", ...fields,
  };
}

function hasOperation(account: RemoteOpenAIAccount, operationId: string): boolean {
  return Boolean(operationId && account.extra?.[OAUTH_OPERATION_KEY] === operationId);
}

function verifyTargetEmail(account: RemoteOpenAIAccount, email: string): void {
  const emails = Sub2APIClient.accountEmails(account);
  if (emails.size && (emails.size !== 1 || !emails.has(normalizedEmail(email)))) {
    throw new Sub2APIError("目标账号 #" + account.id + " 的邮箱（" + [...emails].sort().join("、") + "）与 " + email + " 不符。");
  }
}

function confirmWritten(result: RunResult, account: RemoteOpenAIAccount, source: string): void {
  verifyTargetEmail(account, result.email);
  result.account_id = account.id;
  result.stage = "written";
  result.status = "success";
  if (result.scheduling === "pending" && account.schedulable === true) result.scheduling = "enabled";
  result.message = source + " Sub2API 账号 #" + account.id + " 的写入。";
  if (result.scheduling === "pending") result.message += "调度待开启。";
}

export class OAuthJobManager {
  private state = initialState();
  private readonly maintenance = new AsyncMutex();
  private readonly forcedShutdown = new AbortController();
  private readonly browserCleanups = new Set<Promise<void>>();
  private readonly pendingSaves = new Map<string, PendingSaveEntry>();
  private readonly now: () => number;
  private readonly clientFactory: NonNullable<RunnerOptions["clientFactory"]>;
  private task?: Promise<void>;
  private interruptible?: AbortController;
  private login?: BrowserLogin;
  private current?: AccountEntry;
  private catalog?: RemoteOpenAIAccount[];
  private logId = 0;
  private batchBaseUrl = "";
  private cancelled = false;
  private skipped = false;
  private closing = false;

  constructor(readonly store: StateStore, private readonly options: RunnerOptions = {}) {
    this.now = options.now ?? Date.now;
    this.clientFactory = options.clientFactory ?? ((config) => new Sub2APIClient(config));
    this.loadBatch(store.getBatch());
  }

  private publish(): void {
    if (!this.options.onSnapshot) return;
    try {
      this.options.onSnapshot(this.snapshot());
    } catch {
      // Closing or replacing the renderer does not interrupt job processing.
    }
  }

  private log(message: string): void {
    const time = localTimestamp(new Date(this.now())).slice(11, 19);
    this.state.events.push({ id: ++this.logId, time, message });
    if (this.state.events.length > 200) this.state.events.shift();
    this.publish();
  }

  private update(patch: Partial<JobStatus>): void {
    const changed = Object.entries(patch).some(([key, value]) => this.state[key as keyof JobStatus] !== value);
    Object.assign(this.state, patch);
    if (changed) this.publish();
  }

  getStatus(afterLogId?: number | null): JobStatus {
    const { events } = this.state;
    const logsReset = afterLogId != null && (afterLogId > this.logId || Boolean(events.length && afterLogId < events[0].id - 1));
    const visibleEvents = afterLogId == null || logsReset ? events : events.filter(({ id }) => id > afterLogId);
    const entry = this.state.running && this.current ? serializeAccount(this.current, this.now() / 1000) : null;
    const deadline = this.login?.deadline;
    const acceptsCallback = Boolean(this.login?.acceptsCallback && !this.cancelled && !this.skipped);
    return structuredClone({
      ...this.state, events: visibleEvents, logs: visibleEvents.map(({ time, message }) => "[" + time + "] " + message),
      logs_reset: logsReset, log_cursor: this.logId, accepts_callback: acceptsCallback,
      can_skip: Boolean(this.interruptible && !this.cancelled && !this.skipped),
      can_show_browser: Boolean(this.login?.canShowBrowser && !this.cancelled && !this.skipped),
      can_extend_wait: acceptsCallback && this.state.step === "waiting_user" && deadline != null,
      wait_remaining_seconds: deadline == null ? null : Math.max(0, Math.ceil((deadline - this.now()) / 1000)),
      pending_saves: Object.fromEntries(this.pendingSaves),
      helper: entry ? {
        entry_id: entry.id, email: entry.email, password: entry.password, has_totp: entry.has_totp,
        totp: entry.totp_preview, mode: entry.mode, target_account_id: entry.target_account_id,
      } : null,
    });
  }

  snapshot(afterLogId?: number | null): JobSnapshot {
    return {
      job: this.getStatus(afterLogId),
      accounts: this.store.snapshotAccounts().map((entry) => serializeAccount(entry, this.now() / 1000)),
    };
  }

  start(entryIds: string[], reportedDuplicates: string[] = []): Promise<void> {
    return this.maintenance.run(() => this.startBatch(entryIds, false, [], reportedDuplicates));
  }

  private async startBatch(entryIds: string[], retrying = false, excluded: string[] = [], reportedDuplicates: string[] = []): Promise<void> {
    this.requireOpen();
    if (this.state.running) throw new ConflictError("已有登录任务正在运行，请先等待完成或点击取消");
    const { config, accounts } = await this.store.run(() => {
      this.store.requireWritable();
      return { config: this.store.getConfig(), accounts: this.store.listAccounts() };
    });
    if (!connected(config)) throw new ValueError("请先填写并保存 Sub2API 地址与管理员密钥 / Token");
    const byId = new Map(accounts.map((entry) => [entry.id, entry]));
    const ids = [...new Set(entryIds)];
    const counts = new Map<string, number>();
    for (const id of entryIds) counts.set(id, (counts.get(id) ?? 0) + 1);
    const duplicate_ids = [...new Set([...reportedDuplicates, ...ids.filter((id) => counts.get(id)! > 1)])];
    const missing_ids = ids.filter((id) => !byId.has(id));
    const entries: AccountEntry[] = [];
    const blocked_ids: string[] = [];
    for (const id of ids) {
      const entry = byId.get(id);
      if (!entry) continue;
      if (this.pendingSaves.has(id) || entry.run_result?.status === "reconcile_required") {
        if (!retrying) throw new ConflictError(entry.email + " 有待保存或待核对的结果，请先在账号列表中处理。");
        blocked_ids.push(id);
      } else entries.push(entry);
    }
    if (!entries.length) {
      if (blocked_ids.length) throw new ConflictError("待执行条目有待保存或待核对结果，请先处理这些账号。");
      throw new ValueError("未找到可执行的账号条目。缺失 ID：" + (missing_ids.join("、") || "无"));
    }
    const batch: BatchSnapshot = {
      run_id: uid(), base_url: config.base_url, step: "launching",
      items: entries.map(({ id, email }) => ({ entry_id: id, email, status: "pending", message: "", account_id: null })),
      missing_ids, duplicate_ids, blocked_ids: [...blocked_ids, ...excluded],
    };
    await this.store.saveBatch(batch);
    if (this.closing) {
      this.loadBatch(batch);
      throw new ConflictError("服务正在关闭。批次已保存，可在重启后继续。");
    }
    this.cancelled = false;
    this.catalog = undefined;
    this.batchBaseUrl = batch.base_url;
    this.state = {
      ...initialState(), running: true, step: "launching", run_id: batch.run_id, total_count: entries.length,
      current_entry_id: entries[0].id, current_email: entries[0].email, current_index: 1,
      pending_entry_ids: entries.slice(1).map(({ id }) => id), items: batch.items,
      missing_ids, duplicate_ids, blocked_ids: batch.blocked_ids,
    };
    this.log("开始执行 OAuth 登录任务，共 " + entries.length + " 个账号");
    this.task = this.runQueue(entries, config).catch((error: unknown) => {
      this.update({ running: false, step: "error" });
      this.log("任务队列异常：" + errorMessage(error));
    });
  }

  retryBatch(pendingOnly: boolean): Promise<void> {
    return this.maintenance.run(async () => {
      this.requireIdle();
      const config = await this.store.run(() => this.store.getConfig());
      if (this.batchBaseUrl && config.base_url !== this.batchBaseUrl) {
        throw new ConflictError("请切回此批次使用的 Sub2API 地址再继续。");
      }
      const statuses: BatchItemStatus[] = pendingOnly ? ["pending"] : ["pending", "error", "cancelled", "skipped"];
      const ids = this.state.items.filter(({ status }) => statuses.includes(status)).map(({ entry_id }) => entry_id);
      const excluded = this.state.items.filter(({ status }) => status === "reconcile_required").map(({ entry_id }) => entry_id);
      if (!ids.length) {
        if (excluded.length) throw new ConflictError("此批次有待核对结果，请先在账号列表中处理。");
        if (!pendingOnly && this.state.items.some(({ status }) => status === "banned")) {
          throw new ValueError("此批次没有可继续的账号（已封禁账号已默认跳过）。");
        }
        throw new ValueError("此批次没有可继续的账号。");
      }
      await this.startBatch(ids, true, excluded);
    });
  }

  private loadBatch(batch: BatchSnapshot | null): void {
    this.cancelled = false;
    this.state = initialState();
    this.batchBaseUrl = batch?.base_url ?? "";
    if (!batch) return;
    const { run_id, items, missing_ids, duplicate_ids, blocked_ids } = batch;
    Object.assign(this.state, { run_id, items, missing_ids, duplicate_ids, blocked_ids, total_count: items.length });
    this.summarize();
    if (items.some(({ status }) => status === "pending")) this.state.step = "interrupted";
  }

  recoverStorage(action: RecoverAction): Promise<{ archived_file: string | null }> {
    return this.maintenance.run(async () => {
      this.requireIdle();
      const result = await this.store.recover(action);
      this.loadBatch(this.store.getBatch());
      this.publish();
      return result;
    });
  }

  skip(): void {
    if (!this.interruptible || this.cancelled || this.skipped) {
      throw new ConflictError("当前没有可跳过的等待，已发出的请求需要等待回执。");
    }
    this.skipped = true;
    this.interruptible.abort(new LoginSkipped());
    this.log("正在跳过当前账号。");
  }

  cancel(): void {
    if (!this.state.running || this.cancelled) return;
    this.cancelled = true;
    this.update({ step: "cancelling", waiting_reason: "" });
    if (!this.skipped) this.interruptible?.abort(new LoginCancelled());
    this.log("收到取消指令，正在停止登录或等待已发出请求的回执。");
  }

  async shutdown(timeoutMs = 10_000): Promise<void> {
    this.closing = true;
    this.cancel();
    const forceTimer = setTimeout(() => this.forcedShutdown.abort(
      new UncertainRemoteResult("应用退出前未收到远端回执，请核对结果。"),
    ), timeoutMs);
    const drain = async () => {
      await this.task;
      await this.maintenance.run(() => {});
      await Promise.all(this.browserCleanups);
    };
    let exitTimer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      // Allow the forced cancellation to persist receipts and finish browser cleanup.
      exitTimer = setTimeout(resolve, timeoutMs + 1500);
    });
    try {
      await Promise.race([drain(), deadline]);
    } finally {
      clearTimeout(forceTimer);
      clearTimeout(exitTimer);
    }
  }

  submitManualCallback(callbackUrl: string, runId?: string | null, itemId?: string | null): boolean {
    const login = this.login;
    if (!login?.acceptsCallback || this.cancelled || this.skipped ||
      (runId != null && runId !== login.session.runId) || (itemId != null && itemId !== login.session.entryId)) {
      throw new ConflictError("当前账号未在等待 OAuth 回调，或回调已经接收。");
    }
    const accepted = login.session.accept(callbackUrl.trim());
    this.log(accepted ? "已收到手动提交的回调 URL。" : "已收到本次授权的拒绝回调。");
    return accepted;
  }

  extendWait(): void {
    if (!this.getStatus().can_extend_wait || !this.login) throw new ConflictError("当前没有可延长的人工等待。");
    this.login.extendWait();
    this.log("当前人工等待已延长 180 秒。");
  }

  showBrowser(): void {
    if (!this.login?.canShowBrowser || this.cancelled || this.skipped) {
      throw new ConflictError("当前没有可显示的后台浏览器窗口。");
    }
    this.login.showBrowser();
  }

  private checkCancelled(): void {
    if (this.cancelled) throw new LoginCancelled();
    if (this.skipped) throw new LoginSkipped();
  }

  private async interrupt<T>(action: (signal: AbortSignal) => Promise<T>): Promise<T> {
    this.checkCancelled();
    const controller = new AbortController();
    this.interruptible = controller;
    this.publish();
    try {
      return await action(controller.signal);
    } finally {
      this.interruptible = undefined;
      this.publish();
    }
  }

  private async saveResult(entryId: string, result: RunResult): Promise<void> {
    const saved = await this.store.recordRunResult(entryId, result, result.stage === "written" ? result.account_id : null);
    if (!saved) throw new StorageError("找不到用于保存结果的本地账号条目。");
    this.pendingSaves.delete(entryId);
  }

  private async finishResult(entryId: string, result: RunResult): Promise<void> {
    try {
      await this.saveResult(entryId, result);
    } catch (error) {
      if (!(error instanceof StorageError)) throw error;
      this.pendingSaves.set(entryId, { result: structuredClone(result), error: error.message });
      this.log("本地结果保存失败，可从账号列表补存。" + error.message);
    }
    if (result.run_id && result.run_id === this.state.run_id) {
      const item = this.state.items.find((candidate) => candidate.entry_id === entryId);
      if (item) Object.assign(item, { status: result.status, message: result.message, account_id: result.account_id });
      this.countItems();
      if (!this.state.running) this.summarize();
    }
    this.publish();
  }

  private countItems(): Map<BatchItemStatus, number> {
    const counts = new Map<BatchItemStatus, number>();
    for (const { status } of this.state.items) counts.set(status, (counts.get(status) ?? 0) + 1);
    Object.assign(this.state, {
      completed_count: counts.get("success") ?? 0, failed_count: counts.get("error") ?? 0,
      banned_count: counts.get("banned") ?? 0, cancelled_count: counts.get("cancelled") ?? 0,
      skipped_count: counts.get("skipped") ?? 0, reconcile_count: counts.get("reconcile_required") ?? 0,
    });
    return counts;
  }

  private summarize(): void {
    const count = this.countItems();
    if (this.state.completed_count === this.state.total_count) this.state.step = "done";
    else if (this.closing && count.get("pending")) this.state.step = "interrupted";
    else if (this.state.reconcile_count) this.state.step = "reconcile_required";
    else if (this.state.completed_count || this.state.skipped_count) this.state.step = "partial";
    else if (this.state.cancelled_count || this.cancelled) this.state.step = "cancelled";
    else if (count.get("pending")) this.state.step = "interrupted";
    else this.state.step = "error";
  }

  private async persistBatch(): Promise<void> {
    const { run_id, step, items, missing_ids, duplicate_ids, blocked_ids } = this.state;
    try {
      await this.store.saveBatch({ run_id, step, items, missing_ids, duplicate_ids, blocked_ids, base_url: this.batchBaseUrl });
    } catch (error) {
      if (!(error instanceof StorageError)) throw error;
      this.log("批次进度无法保存：" + error.message);
    }
  }

  private async runQueue(entries: AccountEntry[], config: Sub2APIConfig): Promise<void> {
    const icons: Record<RunResult["status"], string> = {
      success: "✅", banned: "🚫", cancelled: "⏹", reconcile_required: "⏸", skipped: "⏭", error: "❌",
    };
    try {
      for (const [index, entry] of entries.entries()) {
        if (this.cancelled) break;
        this.current = entry;
        this.skipped = false;
        const item = this.state.items[index];
        item.status = "running";
        this.update({
          current_index: index + 1, current_entry_id: entry.id, current_email: entry.email,
          pending_entry_ids: entries.slice(index + 1).map(({ id }) => id),
          step: "launching", waiting_reason: "", login_stage: "",
        });
        let result: RunResult;
        try {
          result = await this.processEntry(entry, config);
        } catch (error) {
          if (error instanceof AccountBanned) result = runResult("banned", error.message);
          else if (error instanceof LoginSkipped) result = runResult("skipped", "已跳过当前账号。");
          else if (error instanceof LoginCancelled) {
            if (this.closing) { item.status = "pending"; break; }
            result = runResult("cancelled", "已取消登录。");
          } else result = runResult("error", errorMessage(error));
        }
        // Network diagnostics may include input echoed by the server.
        if (entry.password && result.message.includes(entry.password)) {
          result.message = result.message.replaceAll(entry.password, "[redacted]");
        }
        result.run_id = this.state.run_id;
        await this.finishResult(entry.id, result);
        this.log(icons[result.status] + " " + entry.email + ": " + result.message);
        await this.persistBatch();
      }
    } finally {
      this.current = undefined;
      this.login = undefined;
      Object.assign(this.state, { browser_visible: false, waiting_reason: "", login_stage: "", pending_entry_ids: [] });
      this.summarize();
      try {
        await this.persistBatch();
      } finally {
        this.state.running = false;
      }
      this.log("任务队列执行结束");
    }
  }

  private async withClient<T>(
    config: Sub2APIConfig, action: (client: Client) => Promise<T>, { invalidConfigAsValueError = false } = {},
  ): Promise<T> {
    let client: Client;
    try {
      client = this.clientFactory(config);
    } catch (error) {
      if (invalidConfigAsValueError && error instanceof Sub2APIError) {
        throw new ValueError(error.message, { cause: error });
      }
      throw error;
    }
    try {
      return await action(client);
    } finally {
      await client.close?.().catch(() => {});
    }
  }

  private async processEntry(entry: AccountEntry, config: Sub2APIConfig): Promise<RunResult> {
    this.log("[" + entry.email + "] 正在检查目标账号并申请授权链接。");
    const proxyId = entry.sub2api_proxy_id ?? config.default_proxy_id;
    parseProxySettings(entry.browser_proxy || config.local_browser_proxy);
    return this.withClient(config, async (client) => {
      const accountId = await this.interrupt((signal) => raceWithAbort(this.resolveTarget(client, entry, signal), signal));
      const auth = await this.interrupt((signal) => raceWithAbort(client.generateOpenAIAuthUrl(proxyId, "", signal), signal));
      const [code, state] = await this.interrupt(async (signal) => {
        this.login = new BrowserLogin(entry, config, auth, this.state.run_id, signal,
          (patch) => this.update(patch), (message) => this.log(message), this.options, (cleanup) => {
            this.browserCleanups.add(cleanup);
            void cleanup.then(() => this.browserCleanups.delete(cleanup));
          });
        try {
          return await this.login.run();
        } finally {
          this.login = undefined;
        }
      });
      return this.writeOAuthResult(client, entry, config, auth.session_id, code, state, accountId, proxyId);
    });
  }

  private async resolveTarget(client: Client, entry: AccountEntry, signal: AbortSignal): Promise<number | null> {
    if (entry.mode === "create") return null;
    let targetId = entry.target_account_id;
    if (targetId === null) {
      if (!this.catalog) {
        const catalog = await client.listOpenAIAccounts("", 200, signal);
        signal.throwIfAborted();
        this.catalog = catalog;
      }
      const match = Sub2APIClient.matchAccountEmail(this.catalog, entry.email);
      if (match) targetId = match.id;
      else if (entry.mode === "reauth") {
        throw new Sub2APIError("找不到邮箱 " + entry.email + " 对应的 OpenAI OAuth 账号，请指定目标账号 ID。");
      }
    }
    if (targetId !== null) verifyTargetEmail(await client.getOpenAIAccount(targetId, signal), entry.email);
    return targetId;
  }

  private receipt<T>(call: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const signal = this.forcedShutdown.signal;
    signal.throwIfAborted();
    return raceWithAbort(call(signal), signal);
  }

  private async writeOAuthResult(
    client: Client, entry: AccountEntry, config: Sub2APIConfig, sessionId: string, code: string, state: string,
    accountId: number | null, proxyId: number | null,
  ): Promise<RunResult> {
    this.checkCancelled();
    this.update({ step: "exchanging", waiting_reason: "" });
    const result = runResult("reconcile_required", "授权码兑换结果待核对。", {
      stage: "exchange", operation_id: uid(), run_id: this.state.run_id, email: entry.email,
      base_url: config.base_url, account_id: accountId,
      scheduling: accountId !== null && config.enable_schedulable_after_reauth ? "pending" : "not_requested",
    });
    try {
      await this.saveResult(entry.id, result);
      this.checkCancelled();
      this.log("[" + entry.email + "] 已捕获回调，正在兑换授权码。");
      const tokens = await this.receipt((signal) => client.exchangeOpenAICode({ sessionId, code, state, proxyId, signal }));
      result.stage = "exchanged";
      result.message = "授权码已兑换，账号写入尚未提交。";
      await this.saveResult(entry.id, result);
      this.log("[" + entry.email + "] 已兑换授权码。");
      this.checkCancelled();
      if (typeof tokens.email !== "string" || normalizedEmail(tokens.email) !== normalizedEmail(entry.email)) {
        throw new Sub2APIError("授权邮箱与本地账号 " + entry.email + " 不符或缺失，请在浏览器中使用该账号重新授权。");
      }
      if (accountId !== null) {
        const target = await this.interrupt((signal) => raceWithAbort(client.getOpenAIAccount(accountId, signal), signal));
        verifyTargetEmail(target, entry.email);
        for (const key of ["chatgpt_user_id", "chatgpt_account_id", "organization_id"]) {
          const expected = target.credentials?.[key];
          if (expected && tokens[key] && expected !== tokens[key]) {
            throw new Sub2APIError("授权身份与目标 #" + accountId + " 的 " + key + " 不符，请核对登录账号和工作区。");
          }
        }
      }
      result.stage = "write";
      result.message = "Sub2API 写入结果待核对。";
      await this.saveResult(entry.id, result);
      this.checkCancelled();
      if (accountId !== null) {
        await this.receipt((signal) => client.applyOAuthCredentials(accountId, tokens, {
          enableSchedulable: false, operationId: result.operation_id, signal,
        }));
      } else {
        result.account_id = await this.receipt((signal) => client.createOpenAIAccount(tokens, {
          operationId: result.operation_id, name: entry.display_name || entry.email, proxyId,
          concurrency: entry.concurrency ?? config.default_concurrency, priority: entry.priority ?? config.default_priority,
          groupIds: entry.group_ids.length ? entry.group_ids : config.default_group_ids, signal,
        }));
        this.catalog?.push({ id: result.account_id, email: entry.email, name: entry.display_name || entry.email });
      }
    } catch (error) {
      if (error instanceof UncertainRemoteResult) {
        if (result.stage === "write" && accountId === null) this.catalog = undefined;
        result.message += " " + error.message;
      } else if (error instanceof LoginCancelled) {
        result.status = error instanceof LoginSkipped ? "skipped" : "cancelled";
        if (result.stage === "write") result.stage = "exchanged";
        result.message = error instanceof LoginSkipped ? "已跳过当前账号，未发送账号写入请求。" : "已取消，未发送账号写入请求。";
      } else if (error instanceof StorageError || error instanceof Sub2APIError) {
        result.status = "error";
        result.message = error.message;
      } else throw error;
      return result;
    }

    result.stage = "written";
    result.status = "success";
    result.message = (accountId !== null ? "凭据已更新 #" : "已创建 Sub2API 账号 #") + result.account_id;
    if (result.scheduling === "pending") {
      // Record the credential receipt before attempting the independently retryable scheduling change.
      try {
        await this.saveResult(entry.id, result);
      } catch (error) {
        if (!(error instanceof StorageError)) throw error;
        result.message += "，调度待开启。";
        return result;
      }
      if (this.cancelled) result.message += "，调度待开启。";
      else {
        try {
          await this.receipt((signal) => client.enableAccountScheduling(result.account_id!, signal));
          result.scheduling = "enabled";
          result.message += "，调度已开启。";
        } catch (error) {
          if (!(error instanceof Sub2APIError)) throw error;
          result.message += "，调度待开启（" + error.message + "）。";
        }
      }
    }
    return result;
  }

  private requireOpen(): void {
    if (this.closing) throw new ConflictError("服务正在关闭，请重启后继续。");
  }

  private requireIdle(): void {
    if (this.state.running) throw new ConflictError("请等待当前登录批次结束。");
  }

  accountChange<T>(entryId: string, action: () => T | Promise<T>, deleting = false): Promise<T> {
    return this.maintenance.run(async () => {
      this.requireIdle();
      this.requireOpen();
      if (deleting) {
        const entry = await this.store.run(() => this.store.getAccount(entryId));
        if (this.pendingSaves.has(entryId) || entry?.run_result?.status === "reconcile_required") {
          throw new ConflictError("请先处理该账号待保存或待核对的结果。");
        }
      }
      return await action();
    });
  }

  private getSavedResult(entryId: string): RunResult {
    const entry = this.store.getAccount(entryId);
    if (!entry) throw new MissingEntryError();
    if (this.pendingSaves.has(entryId)) throw new ConflictError("请先补存当前账号的本地结果。");
    if (!entry.run_result) throw new ConflictError("当前账号没有待处理的运行结果。");
    return entry.run_result;
  }

  retryResultSave(entryId: string): Promise<RunResult> {
    return this.accountChange(entryId, async () => {
      if (!this.store.getAccount(entryId)) throw new MissingEntryError();
      const pending = this.pendingSaves.get(entryId);
      if (!pending) throw new ConflictError("当前账号没有待补存的结果。");
      try {
        await this.saveResult(entryId, pending.result);
      } catch (error) {
        if (error instanceof StorageError) pending.error = error.message;
        throw error;
      } finally {
        this.publish();
      }
      return structuredClone(pending.result);
    });
  }

  private maintenanceConfig(result: RunResult): Sub2APIConfig {
    this.store.requireWritable();
    const config = this.store.getConfig();
    if (config.base_url !== result.base_url) throw new ConflictError("请切回本次运行使用的 Sub2API 地址后重试。");
    return config;
  }

  reconcileResult(entryId: string): Promise<RunResult> {
    return this.accountChange(entryId, async () => {
      const result = this.getSavedResult(entryId);
      if (result.status !== "reconcile_required") throw new ConflictError("当前账号没有待核对的远端结果。");
      await this.withClient(this.maintenanceConfig(result), (client) => this.reconcileRemote(client, result));
      await this.finishResult(entryId, result);
      return result;
    });
  }

  private async reconcileRemote(client: Client, result: RunResult): Promise<void> {
    let candidates: RemoteOpenAIAccount[] = [];
    const confirmed: RemoteOpenAIAccount[] = [];
    const detailErrors: number[] = [];
    if (result.account_id !== null) {
      try {
        const account = await client.getOpenAIAccount(result.account_id, this.forcedShutdown.signal);
        candidates = [account];
        if (hasOperation(account, result.operation_id)) confirmed.push(account);
      } catch (error) {
        if (!(error instanceof Sub2APIError) || error.statusCode !== 404) throw error;
      }
    } else {
      const accounts = await client.listOpenAIAccounts("", 200, this.forcedShutdown.signal);
      candidates = accounts.filter((account) => hasOperation(account, result.operation_id) ||
        Sub2APIClient.accountEmails(account).has(normalizedEmail(result.email)));
      for (const item of candidates.slice(0, 20)) {
        try {
          const account = await client.getOpenAIAccount(item.id, this.forcedShutdown.signal);
          if (hasOperation(account, result.operation_id)) confirmed.push(account);
        } catch (error) {
          if (!(error instanceof Sub2APIError)) throw error;
          if (error.statusCode !== 404) detailErrors.push(item.id);
        }
      }
    }
    if (result.stage === "exchange" || result.stage === "exchanged") {
      result.status = "error";
      result.message = result.stage === "exchange" ?
        "已检查远端账号。兑换响应丢失时本工具尚未提交账号写入，请重新授权。" : "授权码已兑换但尚未提交账号写入，请重新授权。";
      return;
    }
    if (confirmed.length !== 1 || candidates.length > 20 || detailErrors.length) {
      let summary = candidates.slice(0, 20).map(({ id, name }) => "#" + id + " " + (name || "未命名")).join("、");
      if (candidates.length > 20) summary += "（共 " + candidates.length + " 个，已核查前 20 个）";
      let reason = confirmed.length > 1 ? "多个账号包含本次写入标识" : "无法自动确认本次写入";
      if (detailErrors.length) reason += "（读取详情失败：" + detailErrors.map((id) => "#" + id).join("、") + "）";
      throw new Sub2APIError(reason + "。远端候选：" + (summary || "无") + "。请在 Sub2API 核实后人工确认。", 409);
    }
    confirmWritten(result, confirmed[0], "已核对");
  }

  resolveResult(entryId: string, action: ResolveAction, accountId?: number | null): Promise<RunResult> {
    return this.accountChange(entryId, async () => {
      const result = this.getSavedResult(entryId);
      if (result.status !== "reconcile_required") throw new ConflictError("当前账号没有待核对的远端结果。");
      if (action === "mark_not_written") {
        result.status = "error";
        if (result.stage === "write") result.stage = "exchanged";
        result.scheduling = "not_requested";
        result.message = "已人工确认未写入，可重新授权。";
      } else {
        if (accountId == null) throw new ValueError("请填写在 Sub2API 中核实的账号 ID。");
        if (result.stage !== "write" || (result.account_id !== null && result.account_id !== accountId)) {
          throw new ValueError("请确认本次写入的目标账号 ID。");
        }
        const account = await this.withClient(this.maintenanceConfig(result),
          (client) => client.getOpenAIAccount(accountId, this.forcedShutdown.signal));
        confirmWritten(result, account, "已人工确认");
      }
      await this.finishResult(entryId, result);
      return result;
    });
  }

  retryScheduling(entryId: string): Promise<RunResult> {
    return this.accountChange(entryId, async () => {
      const result = this.getSavedResult(entryId);
      const id = result.account_id;
      if (result.stage !== "written" || id === null || result.scheduling !== "pending") {
        throw new ConflictError("当前账号没有待开启的调度。");
      }
      await this.withClient(this.maintenanceConfig(result), async (client) => {
        const account = await client.getOpenAIAccount(id, this.forcedShutdown.signal);
        verifyTargetEmail(account, result.email);
        if (!Sub2APIClient.accountEmails(account).size && !hasOperation(account, result.operation_id)) {
          throw new Sub2APIError("无法确认目标账号的邮箱或操作标识，请在 Sub2API 中核对。", 409);
        }
        if (account.schedulable !== true) await this.receipt((signal) => client.enableAccountScheduling(id, signal));
      });
      result.scheduling = "enabled";
      result.message = "凭据已更新 #" + id + "，调度已开启。";
      await this.finishResult(entryId, result);
      return result;
    });
  }

  deleteBannedAccounts(entryIds?: string[] | null, deleteRemote = true): Promise<DeleteBannedResponse> {
    return this.accountChange("", async () => {
      const { config, accounts } = await this.store.run(() => {
        this.store.requireWritable();
        return { config: this.store.getConfig(), accounts: this.store.listAccounts() };
      });
      const banned = new Map(accounts.filter((entry) => (entry.run_result?.status ?? entry.last_status) === "banned")
        .map((entry) => [entry.id, entry]));
      const requested = [...new Set(entryIds ?? banned.keys())];
      const skipped_ids = requested.filter((id) => !banned.has(id));
      const entries = requested.flatMap((id) => banned.get(id) ?? []);
      if (!entries.length) throw new ValueError("没有可删除的已封禁账号。");
      const items: BannedAccountDeletionItem[] = entries.map((entry) => ({
        entry_id: entry.id, email: entry.email, account_id: entry.target_account_id || entry.last_sub2api_account_id,
        local_deleted: false, remote_status: "", message: "",
      }));
      const targets = items.filter((item) => {
        if (!this.pendingSaves.has(item.entry_id)) return true;
        item.remote_status = "blocked";
        item.message = "该账号有待补存的本地结果，请先补存后再删除。";
        return false;
      });
      if (deleteRemote && targets.length && !connected(config)) {
        throw new ValueError("同步删除 Sub2API 账号前，请先填写并保存 Sub2API 地址与管理员密钥 / Token，或取消勾选同步删除仅清理本地。");
      }

      const toDelete: string[] = [];
      const remoteDeleted = new Map<number, string>();
      let deleted_ids: string[] = [];
      let storage_error = "";
      try {
        if (deleteRemote && targets.length) {
          await this.withClient(config, (client) => this.deleteRemote(client, banned, targets, remoteDeleted, toDelete),
            { invalidConfigAsValueError: true });
        } else if (!deleteRemote) {
          for (const item of targets) {
            item.remote_status = "skipped";
            item.message = "已仅删除本地记录。";
            toDelete.push(item.entry_id);
          }
        }
      } finally {
        if (remoteDeleted.size) this.catalog = undefined;
        if (toDelete.length) {
          try {
            deleted_ids = await this.store.deleteAccountsBatch(toDelete);
          } catch (error) {
            if (!(error instanceof StorageError)) throw error;
            storage_error = error.message;
          }
        }
      }
      const queued = new Set(toDelete);
      const removed = new Set(deleted_ids);
      for (const item of items) {
        item.local_deleted = removed.has(item.entry_id);
        if (!queued.has(item.entry_id) || item.local_deleted) continue;
        const remote = ["deleted", "already_deleted"].includes(item.remote_status) ? "Sub2API 账号 #" + item.account_id + " 已删除。" :
          item.remote_status === "not_found" ? "Sub2API 对应账号已不存在。" : "";
        item.message = remote + (storage_error ? "本地记录保存失败：" + storage_error : "未能删除本地记录。");
      }
      const failed_count = items.filter((item) => !item.local_deleted).length;
      this.publish();
      return {
        ...this.snapshot(), ok: failed_count === 0 && !storage_error, delete_remote: deleteRemote,
        requested_count: items.length, deleted_local_count: removed.size, deleted_remote_count: remoteDeleted.size,
        remote_not_found_count: items.filter((item) => item.remote_status === "not_found").length,
        failed_count, skipped_ids, deleted_ids, deleted_remote_ids: [...remoteDeleted.keys()], storage_error, items,
      };
    });
  }

  private async deleteRemote(
    client: Client, banned: Map<string, AccountEntry>, targets: BannedAccountDeletionItem[],
    remoteDeleted: Map<number, string>, toDelete: string[],
  ): Promise<void> {
    let catalog: RemoteOpenAIAccount[] | undefined;
    let catalogError: Sub2APIError | undefined;
    for (const item of targets) {
      if (this.closing) {
        item.remote_status = "blocked";
        item.message = "服务正在关闭，已保留本地记录。";
        continue;
      }
      const entry = banned.get(item.entry_id)!;
      try {
        if (item.account_id === null) {
          if (!catalog && !catalogError) {
            try {
              catalog = await client.listOpenAIAccounts("", 200, this.forcedShutdown.signal);
            } catch (error) {
              if (!(error instanceof Sub2APIError)) throw error;
              catalogError = error;
            }
          }
          if (catalogError) throw catalogError;
          item.account_id = Sub2APIClient.matchAccountEmail(catalog ?? [], entry.email)?.id ?? null;
        }
        if (item.account_id === null) {
          item.remote_status = "not_found";
          item.message = "Sub2API 未找到对应账号，已删除本地记录。";
        } else await this.deleteRemoteAccount(client, entry, item, remoteDeleted);
        toDelete.push(item.entry_id);
      } catch (error) {
        if (!(error instanceof Sub2APIError)) throw error;
        item.remote_status = "error";
        item.message = error instanceof UncertainRemoteResult ?
          "Sub2API 删除回执未确认（" + error.message + "），已保留本地记录，可重试以核实并清理。" : error.message;
      }
    }
  }

  private async deleteRemoteAccount(
    client: Client, entry: AccountEntry, item: BannedAccountDeletionItem, remoteDeleted: Map<number, string>,
  ): Promise<void> {
    const { target_account_id: targetId, last_sub2api_account_id: lastId } = entry;
    if (targetId && lastId && targetId !== lastId) {
      throw new Sub2APIError("目标账号 ID #" + targetId + " 与上次写入 ID #" + lastId + " 不一致，请核实后再删除。", 409);
    }
    const id = item.account_id!;
    const email = normalizedEmail(entry.email);
    if (remoteDeleted.has(id)) {
      if (remoteDeleted.get(id) !== email) {
        throw new Sub2APIError("目标账号 #" + id + " 的邮箱与 " + entry.email + " 不符，已跳过删除。", 409);
      }
      item.remote_status = "already_deleted";
      item.message = "Sub2API 账号 #" + id + " 已在本次操作中删除，已删除本地记录。";
      return;
    }
    let account: RemoteOpenAIAccount | undefined;
    try {
      account = await client.getOpenAIAccount(id, this.forcedShutdown.signal);
    } catch (error) {
      if (!(error instanceof Sub2APIError) || error.statusCode !== 404) throw error;
    }
    if (account) {
      if (Sub2APIClient.accountEmails(account).size) verifyTargetEmail(account, entry.email);
      else if (!hasOperation(account, entry.run_result?.operation_id ?? "")) {
        throw new Sub2APIError("无法确认远端账号 #" + id + " 的邮箱，已跳过删除。", 409);
      }
      if (this.closing) throw new Sub2APIError("服务正在关闭，已保留本地记录。");
      if (await this.receipt((signal) => client.deleteOpenAIAccount(id, signal))) {
        remoteDeleted.set(id, email);
        item.remote_status = "deleted";
        item.message = "已删除本地及 Sub2API 账号 #" + id + "。";
        return;
      }
    }
    item.remote_status = "not_found";
    item.message = "Sub2API 账号 #" + id + " 已不存在，已删除本地记录。";
  }
}
