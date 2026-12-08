import { CONFIG_FIELDS_SET, type ExportScope, type Sub2APIConfig } from "./types";

export interface BackupInspectionValid {
  ok: true;
  scope: ExportScope;
  label: string;
  accountCount: number;
  hasApiKey: boolean;
  secretsRedacted: boolean;
  isBare: boolean;
  error: "";
}

export interface BackupInspectionInvalid {
  ok: false;
  error: string;
}

export type BackupInspectionResult = BackupInspectionValid | BackupInspectionInvalid;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function normalizeBaseUrl(url: unknown): string {
  return String(url ?? "").trim().replace(/\/+$/, "");
}

export function uniquePositiveIds(ids: unknown): number[] {
  if (!Array.isArray(ids)) return [];
  const seen = new Set<number>();
  const out: number[] = [];
  for (const item of ids) {
    if (typeof item === "boolean") continue;
    const n = Number(item);
    if (Number.isSafeInteger(n) && n > 0 && !seen.has(n)) {
      seen.add(n);
      out.push(n);
    }
  }
  return out;
}

export function inspectBackupPayload(raw: unknown): BackupInspectionResult {
  if (!isPlainObject(raw)) {
    return { ok: false, error: "备份文件格式无效：根节点必须是 JSON 对象。" };
  }
  const hasOwn = (key: string): boolean => Object.prototype.hasOwnProperty.call(raw, key);
  if (hasOwn("version") && (typeof raw.version !== "number" || !Number.isInteger(raw.version) || raw.version !== 1)) {
    return { ok: false, error: "不支持此备份版本：仅支持 version 为 1 的备份文件。" };
  }
  if (hasOwn("scope") && raw.scope !== "all" && raw.scope !== "config") {
    return { ok: false, error: "不支持此备份范围：scope 仅支持 all 或 config。" };
  }

  if (hasOwn("config")) {
    const hasAccounts = raw.accounts !== undefined && raw.accounts !== null;
    if (hasAccounts && raw.scope === "config") {
      return { ok: false, error: "备份格式冲突：纯配置备份不应包含账号列表。" };
    }
    if (!hasAccounts && raw.scope === "all") {
      return { ok: false, error: "备份格式冲突：完整备份缺少账号列表。" };
    }
    if (!isPlainObject(raw.config)) {
      return { ok: false, error: "备份文件格式无效：config 字段必须是 JSON 对象。" };
    }
    if (hasAccounts && !Array.isArray(raw.accounts)) {
      return { ok: false, error: "备份文件格式无效：accounts 字段必须是数组。" };
    }
    const hasApiKey = typeof raw.config.api_key === "string" && raw.config.api_key.trim().length > 0;
    const secretsRedacted = Boolean(raw.secrets_redacted);
    if (hasAccounts) {
      const accountCount = (raw.accounts as unknown[]).length;
      return {
        ok: true,
        scope: "all",
        label: `完整备份（含 ${accountCount} 个账号）`,
        accountCount,
        hasApiKey,
        secretsRedacted,
        isBare: false,
        error: "",
      };
    }
    const label = hasApiKey
      ? "纯配置（含密钥）"
      : secretsRedacted
        ? "纯配置（已脱敏）"
        : "纯配置（无密钥）";
    return {
      ok: true,
      scope: "config",
      label,
      accountCount: 0,
      hasApiKey,
      secretsRedacted,
      isBare: false,
      error: "",
    };
  }

  const keys = Object.keys(raw);
  if (!keys.length) {
    return {
      ok: false,
      error: "备份文件为空对象：需包含 config（可选 accounts）或有效的连接配置对象。",
    };
  }
  if (keys.every((key) => CONFIG_FIELDS_SET.has(key))) {
    const hasApiKey = typeof raw.api_key === "string" && raw.api_key.trim().length > 0;
    return {
      ok: true,
      scope: "config",
      label: hasApiKey ? "纯配置对象（含密钥）" : "纯配置对象（无密钥）",
      accountCount: 0,
      hasApiKey,
      secretsRedacted: false,
      isBare: true,
      error: "",
    };
  }
  const unknown = keys.filter((key) => !CONFIG_FIELDS_SET.has(key));
  const suffix = unknown.length > 4 ? " 等" : "";
  return {
    ok: false,
    error: `备份文件格式无效：包含未识别字段（${unknown.slice(0, 4).join("、")}${suffix}），需包含 config 或有效的连接配置对象。`,
  };
}

export function hasUnsavedConfigChanges(
  saved: Sub2APIConfig | null | undefined,
  draft: Sub2APIConfig,
): boolean {
  if (!saved) return false;
  const savedGroups = uniquePositiveIds(saved.default_group_ids);
  const draftGroups = uniquePositiveIds(draft.default_group_ids);
  if (
    savedGroups.length !== draftGroups.length ||
    savedGroups.some((id, idx) => id !== draftGroups[idx])
  ) {
    return true;
  }
  return (
    normalizeBaseUrl(saved.base_url) !== normalizeBaseUrl(draft.base_url) ||
    saved.auth_mode !== draft.auth_mode ||
    saved.api_key.trim() !== draft.api_key.trim() ||
    (saved.default_proxy_id ?? null) !== (draft.default_proxy_id ?? null) ||
    saved.default_concurrency !== draft.default_concurrency ||
    saved.default_priority !== draft.default_priority ||
    Boolean(saved.enable_schedulable_after_reauth) !==
      Boolean(draft.enable_schedulable_after_reauth) ||
    Boolean(saved.auto_fill_credentials) !== Boolean(draft.auto_fill_credentials) ||
    Boolean(saved.auto_confirm_workspace_consent) !==
      Boolean(draft.auto_confirm_workspace_consent) ||
    Boolean(saved.headless_login) !== Boolean(draft.headless_login) ||
    saved.local_browser_proxy.trim() !== draft.local_browser_proxy.trim()
  );
}
