import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import { constants } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isPlainObject } from "../shared/backupInspect";
import {
  CONFIG_FIELD_KEYS, CONFIG_FIELDS_SET, CONFIG_LABELS, DEFAULT_CONFIG,
  type AccountCreateRequest, type AccountEntry, type AccountIdentity, type AccountUpdateRequest, type ApiKeyAction,
  type BatchSnapshot, type ConfigImportSummary, type DuplicateStrategy, type ExportedBackup,
  type ExportScope, type ImportStorageReport, type RecoverAction, type RunResult,
  type SerializedAccount, type StorageStatus, type Sub2APIConfig,
} from "../shared/types";
import { sleepAbortable } from "./abortUtils";
import { ValueError } from "./errors";
import {
  accountCreateSchema, accountUpdateSchema, backupAccountSchema, batchSnapshotSchema,
  configSchema, storedAccountSchema, validate,
} from "./schemas";
import { emailKey } from "../shared/accountIdentity";
import { generateTotp, normalizeTotpSecret } from "./totpUtils";

const clone = structuredClone;
const invalidBackupFormat = "备份文件格式无效：需包含 config（可选 accounts）或有效的连接配置对象。";
const invalidBackupFields = "备份包含无效的配置、账号字段或 2FA 密钥。";
const newId = () => randomUUID().replace(/-/g, "");

export class StorageError extends Error {
  override name = "StorageError";
}
export class StorageLoadError extends StorageError {
  override name = "StorageLoadError";
}

export function errorCode(error: unknown): string {
  return typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
}

export function localTimestamp(date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  const offset = -date.getTimezoneOffset();
  return [
    date.getFullYear(), "-", pad(date.getMonth() + 1), "-", pad(date.getDate()),
    "T", pad(date.getHours()), ":", pad(date.getMinutes()), ":", pad(date.getSeconds()),
    offset < 0 ? "-" : "+", pad(Math.floor(Math.abs(offset) / 60)), ":", pad(Math.abs(offset) % 60),
  ].join("");
}

export async function atomicWrite(
  target: string,
  content: string,
  filesystem = fs,
  platform = process.platform,
): Promise<void> {
  const temp = join(dirname(target), "." + basename(target) + "." + newId());
  const handle = await filesystem.open(temp, "wx", 0o600);
  try {
    try {
      await handle.writeFile(content, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    for (let attempt = 0; ; attempt++) {
      try {
        await filesystem.rename(temp, target);
        break;
      } catch (error) {
        if (platform !== "win32" || attempt >= 4 || !["EPERM", "EBUSY"].includes(errorCode(error))) throw error;
        await sleepAbortable(25 * (attempt + 1));
      }
    }
  } catch (error) {
    await filesystem.unlink(temp).catch(() => {});
    throw error;
  }
}

function configFromDisk(value: unknown): Sub2APIConfig {
  if (isPlainObject(value) && value.default_proxy_id === 0) {
    return validate(configSchema, { ...value, default_proxy_id: null });
  }
  return validate(configSchema, value);
}

function compareBackupConfig(
  current: Sub2APIConfig, incoming: Sub2APIConfig, keepKey: boolean, willRestore: boolean, redacted: boolean,
): [Sub2APIConfig, ConfigImportSummary] {
  const effective = { ...incoming };
  let api_key_action: ApiKeyAction = "unchanged";
  if (keepKey && !incoming.api_key && current.api_key) {
    effective.api_key = current.api_key;
    api_key_action = "kept_existing";
  } else if (incoming.api_key !== current.api_key) {
    api_key_action = !current.api_key ? "set" : incoming.api_key ? "updated" : "cleared";
  }
  const changes: ConfigImportSummary["changes"] = [];
  for (const field of CONFIG_FIELD_KEYS) {
    const before = current[field];
    const after = effective[field];
    if (JSON.stringify(before) === JSON.stringify(after)) continue;
    const label = CONFIG_LABELS[field];
    if (field === "api_key") {
      const keyStatus = { updated: "已设置（将更新）", set: "已设置", cleared: "未设置（将清空）" };
      changes.push({
        field, label, before: before ? "已设置" : "未设置",
        after: keyStatus[api_key_action as keyof typeof keyStatus], redacted: true,
      });
    } else {
      changes.push({ field, label, before: clone(before), after: clone(after) });
    }
  }
  return [effective, {
    will_restore: willRestore, changed: changes.length > 0,
    connection_changed: effective.base_url !== current.base_url || effective.auth_mode !== current.auth_mode ||
      effective.api_key !== current.api_key,
    incoming_base_url: incoming.base_url, incoming_has_api_key: Boolean(incoming.api_key),
    secrets_redacted: redacted, api_key_action, changes,
  }];
}

interface State {
  config: Sub2APIConfig;
  accounts: AccountEntry[];
  batch?: BatchSnapshot;
}

interface StorageOptions {
  filesystem?: typeof fs;
  platform?: NodeJS.Platform;
  now?: () => Date;
}

export function serializeAccount(entry: AccountEntry, atTime?: number): SerializedAccount {
  let totp_preview = null;
  if (entry.totp_secret) {
    try {
      totp_preview = generateTotp(entry.totp_secret, atTime);
    } catch {
      // A legacy state file may contain an invalid secret.
    }
  }
  return { ...clone(entry), has_totp: Boolean(entry.totp_secret), totp_preview };
}

export class StateStore {
  readonly backupPath: string;
  private state: State = { config: clone(DEFAULT_CONFIG), accounts: [] };
  private tail = Promise.resolve();
  private ready: Promise<void>;
  private backupAvailable = false;
  private loadError = "";
  private readonly filesystem: typeof fs;
  private readonly platform: NodeJS.Platform;
  private readonly now: () => Date;

  constructor(readonly filePath: string, options: StorageOptions = {}) {
    this.backupPath = filePath + ".bak";
    this.filesystem = options.filesystem ?? fs;
    this.platform = options.platform ?? process.platform;
    this.now = options.now ?? (() => new Date());
    this.ready = this.loadFromDisk();
  }

  load(): Promise<void> {
    return this.ready;
  }

  run<T>(fn: () => T | Promise<T>): Promise<T> {
    const work = this.tail.then(() => this.ready).then(fn);
    this.tail = work.then(() => {}, () => {});
    return work;
  }

  private async read(path: string): Promise<State> {
    const bytes = await this.filesystem.readFile(path);
    const raw: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
    if (!isPlainObject(raw) || !Array.isArray(raw.accounts)) throw new ValueError("状态文件缺少账号列表");
    return {
      config: configFromDisk(raw.config),
      accounts: raw.accounts.map((item) => validate(storedAccountSchema, item)),
      batch: raw.batch == null ? undefined : validate(batchSnapshotSchema, raw.batch),
    };
  }

  private async loadFromDisk(): Promise<void> {
    try {
      await this.read(this.backupPath);
      this.backupAvailable = true;
    } catch {
      this.backupAvailable = false;
    }
    try {
      this.state = await this.read(this.filePath);
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        if (this.backupAvailable) this.loadError = "找不到状态文件，可从备份恢复或重置。";
      } else {
        const reason = error instanceof Error ? error.name : "Error";
        this.loadError = "无法加载状态文件（" + reason + "），请恢复备份或重置。";
      }
    }
  }

  getStorageStatus(): StorageStatus {
    return { load_error: this.loadError, backup_available: this.backupAvailable };
  }

  requireWritable(): void {
    if (this.loadError) throw new StorageLoadError(this.loadError);
  }

  private async ensureDir(): Promise<void> {
    const parent = dirname(this.filePath);
    await this.filesystem.mkdir(parent, { recursive: true, mode: 0o700 });
    // Some mounted filesystems do not support changing POSIX modes.
    await this.filesystem.chmod(parent, 0o700).catch(() => {});
  }

  private async commit(state: State, backup = true): Promise<void> {
    const content = JSON.stringify(state, null, 2);
    await this.ensureDir();
    await atomicWrite(this.filePath, content, this.filesystem, this.platform);
    this.state = state;
    if (backup) {
      try {
        await atomicWrite(this.backupPath, content, this.filesystem, this.platform);
        this.backupAvailable = true;
      } catch {
        // The primary write already committed.
      }
    }
  }

  private async save(next: Partial<State>): Promise<void> {
    this.requireWritable();
    try {
      await this.commit({ ...this.state, ...next });
    } catch (error) {
      const reason = errorCode(error) || (error instanceof Error ? error.name : "Error");
      throw new StorageError("保存本地状态失败（" + reason + "）", { cause: error });
    }
  }

  recover(action: RecoverAction): Promise<{ archived_file: string | null }> {
    return this.run(async () => {
      if (!this.loadError) throw new StorageLoadError("当前状态正常，无需恢复或重置。");
      if (action !== "reset" && action !== "restore_backup") throw new ValueError("不支持的恢复操作");
      const archive = this.filePath + ".unreadable." + newId();
      let archived_file: string | null = basename(archive);
      try {
        const state = action === "restore_backup" ? await this.read(this.backupPath) :
          { config: clone(DEFAULT_CONFIG), accounts: [] };
        try {
          try {
            await this.filesystem.link(this.filePath, archive);
          } catch (error) {
            if (this.platform !== "win32" || !["EPERM", "EXDEV", "ENOTSUP"].includes(errorCode(error))) throw error;
            await this.filesystem.copyFile(this.filePath, archive, constants.COPYFILE_EXCL);
          }
        } catch (error) {
          if (errorCode(error) !== "ENOENT") throw error;
          archived_file = null;
        }
        await this.commit(state, false);
      } catch (error) {
        const reason = errorCode(error) || (error instanceof Error ? error.name : "Error");
        throw new StorageError("恢复本地状态失败（" + reason + "），请检查状态文件和备份。", { cause: error });
      }
      this.loadError = "";
      return { archived_file };
    });
  }

  getBatch(): BatchSnapshot | null {
    const batch = clone(this.state.batch);
    if (!batch) return null;
    const results = new Map(this.state.accounts.map((entry) => [entry.id, entry.run_result]));
    for (const item of batch.items) {
      const result = results.get(item.entry_id);
      if (result && result.run_id === batch.run_id) {
        item.status = result.status;
        item.message = result.message;
        item.account_id = result.account_id;
      } else if (item.status === "running") item.status = "pending";
    }
    return batch;
  }

  saveBatch(batch: BatchSnapshot): Promise<void> {
    const candidate = clone(batch);
    return this.run(() => this.save({ batch: candidate }));
  }

  exportState(scope: ExportScope = "all", includeSecrets = true): ExportedBackup {
    this.requireWritable();
    if (scope !== "all" && scope !== "config") throw new ValueError("不支持的导出范围。");
    if (scope === "all" && !includeSecrets) {
      throw new ValueError("完整备份包含账号登录凭据，不支持脱敏导出；如需脱敏请仅导出连接配置。");
    }
    const config = this.getConfig();
    if (!includeSecrets) config.api_key = "";
    const backup: ExportedBackup = {
      version: 1, scope, exported_at: localTimestamp(this.now()), secrets_redacted: !includeSecrets, config,
    };
    if (scope === "all") backup.accounts = this.snapshotAccounts();
    return backup;
  }

  importState(
    backup: unknown, strategy: DuplicateStrategy, preview: boolean, restoreConfig: boolean,
    pendingIds: ReadonlySet<string>, importAccounts = true, keepKey = true,
  ): Promise<ImportStorageReport> {
    return this.run(async () => {
      this.requireWritable();
      if (!isPlainObject(backup)) throw new ValueError(invalidBackupFormat);
      if (Object.hasOwn(backup, "version") && backup.version !== 1) throw new ValueError("不支持此备份版本。");
      const scope = backup.scope;
      if (Object.hasOwn(backup, "scope") && scope !== "all" && scope !== "config") {
        throw new ValueError("不支持此备份范围。");
      }
      let incomingData: unknown;
      let rawAccounts: unknown[] = [];
      let hasAccounts = false;
      if (Object.hasOwn(backup, "config")) {
        incomingData = backup.config;
        hasAccounts = backup.accounts != null;
        if (hasAccounts && scope === "config") throw new ValueError("纯配置备份不应包含账号列表。");
        if (!hasAccounts && scope === "all") throw new ValueError("完整备份缺少账号列表。");
        const accounts = hasAccounts ? backup.accounts : [];
        if (!isPlainObject(incomingData) || !Array.isArray(accounts)) throw new ValueError(invalidBackupFormat);
        rawAccounts = accounts;
      } else {
        const keys = Object.keys(backup);
        if (!keys.length || !keys.every((key) => CONFIG_FIELDS_SET.has(key))) throw new ValueError(invalidBackupFormat);
        incomingData = backup;
      }
      let config: Sub2APIConfig;
      try {
        config = configFromDisk(incomingData);
      } catch (error) {
        throw new ValueError(invalidBackupFields, { cause: error });
      }
      const willImport = hasAccounts && importAccounts;
      if (!restoreConfig && !willImport) throw new ValueError("请至少选择一项要导入的内容（恢复连接配置或导入账号）。");
      const [effective, config_summary] = compareBackupConfig(
        this.state.config, config, keepKey, restoreConfig, Boolean(backup.secrets_redacted),
      );
      const report: ImportStorageReport = {
        preview, added: 0, overwritten: 0, skipped: 0, duplicates: [], blocked: [],
        scope: hasAccounts ? "all" : "config", has_config: true, has_accounts: hasAccounts,
        incoming_account_count: rawAccounts.length, will_restore_config: restoreConfig,
        will_import_accounts: willImport, config_summary,
      };
      const accounts = [...this.state.accounts];
      const ids = new Set(accounts.map((account) => account.id));
      const firstByEmail = new Map<string, number>();
      for (const [index, account] of accounts.entries()) {
        const email = emailKey(account.email);
        if (!firstByEmail.has(email)) firstByEmail.set(email, index);
      }
      for (const raw of willImport ? rawAccounts : []) {
        let item: AccountEntry;
        try {
          item = validate(backupAccountSchema, raw);
          item.totp_secret = normalizeTotpSecret(item.totp_secret);
        } catch (error) {
          throw new ValueError(invalidBackupFields, { cause: error });
        }
        const email = emailKey(item.email);
        const index = firstByEmail.get(email);
        if (index !== undefined) {
          report.duplicates.push(item.email);
          if (strategy === "skip") {
            report.skipped++;
            continue;
          }
          if (strategy === "overwrite") {
            const previous = accounts[index];
            if (pendingIds.has(previous.id) || previous.run_result?.status === "reconcile_required") {
              report.blocked.push(previous.email);
              report.skipped++;
              continue;
            }
            accounts[index] = { ...item, id: previous.id };
            report.overwritten++;
            continue;
          }
        }
        if (!item.id || ids.has(item.id)) item.id = newId();
        ids.add(item.id);
        if (index === undefined) firstByEmail.set(email, accounts.length);
        accounts.push(item);
        report.added++;
      }
      if (!preview) await this.save({ config: restoreConfig ? effective : this.state.config, accounts });
      return report;
    });
  }

  getConfig(): Sub2APIConfig {
    return clone(this.state.config);
  }

  updateConfig(config: Sub2APIConfig): Promise<Sub2APIConfig> {
    const candidate = validate(configSchema, config);
    return this.run(async () => {
      await this.save({ config: candidate });
      return this.getConfig();
    });
  }

  listAccounts(): AccountEntry[] {
    return this.snapshotAccounts();
  }

  // Read-only matching input. Avoid cloning passwords, TOTP secrets and run history on each poll.
  get accountIdentities(): readonly AccountIdentity[] {
    return this.state.accounts;
  }

  snapshotAccounts(): AccountEntry[] {
    return clone(this.state.accounts);
  }

  getAccount(id: string): AccountEntry | null {
    return clone(this.state.accounts.find((entry) => entry.id === id) ?? null);
  }

  async addAccount(request: AccountCreateRequest): Promise<AccountEntry> {
    const [entry] = await this.addAccountsBatch([request]);
    return entry;
  }

  addAccountsBatch(requests: AccountCreateRequest[]): Promise<AccountEntry[]> {
    return this.run(async () => {
      this.requireWritable();
      const entries = requests.map((request) => {
        const fields = validate(accountCreateSchema, request);
        return validate(storedAccountSchema, {
          ...fields, id: newId(), totp_secret: normalizeTotpSecret(fields.totp_secret),
        });
      });
      await this.save({ accounts: [...this.state.accounts, ...entries] });
      return clone(entries);
    });
  }

  updateAccount(id: string, request: AccountUpdateRequest): Promise<AccountEntry | null> {
    return this.changeAccount(id, (entry) => {
      const updates = validate(accountUpdateSchema, request);
      for (const field of ["email", "password", "mode"] as const) {
        if (updates[field] === null) throw new ValueError(field + " 不能为空。");
      }
      if (updates.display_name === null) updates.display_name = "";
      if (updates.browser_proxy === null) updates.browser_proxy = "";
      if (updates.group_ids === null) updates.group_ids = [];
      if (updates.totp_secret !== undefined) updates.totp_secret = normalizeTotpSecret(updates.totp_secret ?? "");
      const definedUpdates = Object.fromEntries(Object.entries(updates).filter(([, value]) => value !== undefined));
      return validate(storedAccountSchema, { ...entry, ...definedUpdates });
    });
  }

  async deleteAccount(id: string): Promise<boolean> {
    return (await this.deleteAccountsBatch([id])).length > 0;
  }

  deleteAccountsBatch(ids: Iterable<string>): Promise<string[]> {
    const targets = new Set(ids);
    return this.run(async () => {
      this.requireWritable();
      const deleted = this.state.accounts.filter((entry) => targets.has(entry.id)).map((entry) => entry.id);
      if (deleted.length) await this.save({ accounts: this.state.accounts.filter((entry) => !targets.has(entry.id)) });
      return deleted;
    });
  }

  recordRunResult(
    id: string,
    result: RunResult,
    sub2apiAccountId: number | null = result.account_id,
  ): Promise<AccountEntry | null> {
    const committed = clone(result);
    return this.changeAccount(id, (entry) => ({
      ...entry, last_status: committed.status, last_message: committed.message,
      last_run_at: localTimestamp(this.now()).slice(0, 19).replace("T", " "),
      last_sub2api_account_id: sub2apiAccountId ?? entry.last_sub2api_account_id, run_result: committed,
    }));
  }

  private changeAccount(id: string, change: (entry: AccountEntry) => AccountEntry): Promise<AccountEntry | null> {
    return this.run(async () => {
      this.requireWritable();
      const index = this.state.accounts.findIndex((entry) => entry.id === id);
      if (index === -1) return null;
      const accounts = [...this.state.accounts];
      const updated = change(accounts[index]);
      accounts[index] = updated;
      await this.save({ accounts });
      return clone(updated);
    });
  }
}
