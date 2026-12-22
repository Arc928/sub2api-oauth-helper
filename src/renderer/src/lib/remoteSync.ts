import { isPlainObject } from "@shared/backupInspect";
import type { RemoteGroup, RemoteOpenAIAccount, SerializedAccount } from "@shared/types";
import type { SemanticTone } from "@renderer/lib/format";

export type RemoteHealthCategory = "healthy" | "error" | "paused" | "limited";
export type RemoteSyncCategory = RemoteHealthCategory | "missing" | "conflict";
export type RemoteStatusFilter = "all" | RemoteSyncCategory;
export type RemoteMatchKind =
  | "target_id"
  | "email"
  | "last_id"
  | "not_found"
  | "target_missing"
  | "ambiguous"
  | "email_mismatch";

export interface RemoteUsageWindow {
  label: "5h" | "7d";
  percent: number;
  resetAt: string;
}

export interface RemoteAccountHealth {
  category: RemoteHealthCategory;
  groupLabel: string;
  usageWindows: RemoteUsageWindow[];
  usageUpdatedAt: string;
  sessionWindow: string;
  label: string;
  tone: SemanticTone;
  detail: string;
  displayEmail: string;
  planType: string;
  tokenExpiresAt: string;
  lastUsedAt: string;
  tokenExpiredHint: boolean;
}

export interface LocalAccountRemoteMatch {
  entryId: string;
  category: RemoteSyncCategory;
  matchKind: RemoteMatchKind;
  label: string;
  tone: SemanticTone;
  detail: string;
  remoteAccount: RemoteOpenAIAccount | null;
  remoteAccountId: number | null;
  remoteHealth: RemoteAccountHealth | null;
  conflictAccounts: RemoteOpenAIAccount[];
  needsLogin: boolean;
}

export interface RemoteOnlyAccountItem {
  account: RemoteOpenAIAccount;
  health: RemoteAccountHealth;
}

export interface RemoteSyncSummary {
  remoteTotal: number;
  localTotal: number;
  healthyCount: number;
  errorCount: number;
  pausedCount: number;
  limitedCount: number;
  missingCount: number;
  conflictCount: number;
  needsLoginCount: number;
  remoteOnlyCount: number;
}

export interface RemoteSyncComputation {
  byEntryId: Map<string, LocalAccountRemoteMatch>;
  remoteOnly: RemoteOnlyAccountItem[];
  summary: RemoteSyncSummary;
}

export interface RemoteSyncSessionState {
  status: "idle" | "syncing" | "ready" | "error";
  baseUrl: string;
  connSig: string;
  syncedAt: string | null;
  accounts: RemoteOpenAIAccount[];
  groups?: RemoteGroup[];
  error: string;
  stale: boolean;
}

export function createInitialRemoteSyncState(): RemoteSyncSessionState {
  return {
    status: "idle",
    baseUrl: "",
    connSig: "",
    syncedAt: null,
    accounts: [],
    error: "",
    stale: false,
  };
}

export function emailKey(email: string): string {
  return email.toLowerCase().replace(/ß/g, "ss").replace(/ς/g, "σ");
}

export function extractRemoteAccountEmails(account: RemoteOpenAIAccount): Set<string> {
  const emails = new Set<string>();
  for (const entry of [account, account.extra, account.credentials]) {
    if (isPlainObject(entry) && typeof entry.email === "string" && entry.email.trim()) {
      emails.add(emailKey(entry.email.trim()));
    }
  }
  return emails;
}

export function getRemoteAccountDisplayEmail(account: RemoteOpenAIAccount): string {
  for (const entry of [account.extra, account.credentials, account]) {
    if (isPlainObject(entry) && typeof entry.email === "string" && entry.email.trim()) {
      return entry.email.trim();
    }
  }
  return "";
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

export function formatLocalDateTime(ms: number, includeSeconds = false): string {
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) return "";
  const base =
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ` +
    `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  return includeSeconds ? `${base}:${pad2(date.getSeconds())}` : base;
}

export function formatLocalNow(nowMs = Date.now()): string {
  return formatLocalDateTime(nowMs, true);
}

const NUMERIC_TIMESTAMP_RE = /^\d+(?:\.\d+)?$/;

export function parseTimestampMs(value: unknown): number | null {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return null;
    return value >= 1e12 ? value : value * 1000;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (NUMERIC_TIMESTAMP_RE.test(trimmed)) {
      const numeric = Number(trimmed);
      if (!Number.isFinite(numeric) || numeric <= 0) return null;
      return numeric >= 1e12 ? numeric : numeric * 1000;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function remoteGroupLabel(account: RemoteOpenAIAccount, names?: ReadonlyMap<number, string>): string {
  const inline = Array.isArray(account.groups) ? account.groups : [];
  const ids = account.group_ids?.length ? account.group_ids : inline.map((group) => group.id);
  if (!Array.isArray(ids) || !ids.length) return "未分组";
  return ids.map((id) => {
    const name = names?.get(id) || inline.find((group) => group.id === id)?.name;
    return name ? `${name} #${id}` : `#${id}`;
  }).join(" · ");
}

function timestampLabel(value: unknown): string {
  const ms = parseTimestampMs(value);
  return ms === null ? "" : formatLocalDateTime(ms);
}

// Read relay observations only. Fetching /usage can initiate upstream model probes.
function remoteUsage(account: RemoteOpenAIAccount, nowMs: number) {
  const extra = account.extra;
  const observed = parseTimestampMs(extra?.codex_usage_updated_at);
  const usageWindows: RemoteUsageWindow[] = [];
  for (const label of ["5h", "7d"] as const) {
    const raw = extra?.[`codex_${label}_used_percent`];
    const percent = typeof raw === "string" && raw.trim() ? Number(raw) : raw;
    if (typeof percent !== "number" || !Number.isFinite(percent) || percent < 0) continue;
    let reset = parseTimestampMs(extra?.[`codex_${label}_reset_at`]);
    if (reset === null && observed !== null) {
      const seconds = Number(extra?.[`codex_${label}_reset_after_seconds`]);
      if (Number.isFinite(seconds) && seconds > 0) reset = observed + seconds * 1000;
    }
    usageWindows.push({
      label,
      percent: reset !== null && reset <= nowMs ? 0 : percent,
      resetAt: reset === null ? "" : formatLocalDateTime(reset),
    });
  }
  const sessionWindow = [
    account.session_window_status,
    [timestampLabel(account.session_window_start), timestampLabel(account.session_window_end)]
      .filter(Boolean).join(" → "),
  ].filter(Boolean).join(" · ");
  return {
    usageWindows,
    usageUpdatedAt: observed === null ? "" : formatLocalDateTime(observed),
    sessionWindow,
  };
}

export function classifyRemoteAccount(
  account: RemoteOpenAIAccount,
  nowMs = Date.now(),
  groupNames?: ReadonlyMap<number, string>,
): RemoteAccountHealth {
  const status = typeof account.status === "string" ? account.status.trim().toLowerCase() : "";
  const errorMessage =
    typeof account.error_message === "string" ? account.error_message.trim() : "";
  const displayEmail = getRemoteAccountDisplayEmail(account);
  const credentials = isPlainObject(account.credentials) ? account.credentials : null;
  const planType =
    credentials && typeof credentials.plan_type === "string"
      ? credentials.plan_type.trim()
      : "";
  const tokenExpiresMs = credentials ? parseTimestampMs(credentials.expires_at) : null;
  const tokenExpiresAt = tokenExpiresMs !== null ? formatLocalDateTime(tokenExpiresMs) : "";
  const lastUsedMs = parseTimestampMs(account.last_used_at);
  const lastUsedAt = lastUsedMs !== null ? formatLocalDateTime(lastUsedMs) : "";

  const accountExpiresMs =
    typeof account.expires_at === "number" &&
    Number.isFinite(account.expires_at) &&
    account.expires_at > 0
      ? account.expires_at * 1000
      : null;
  const formattedExpiry = accountExpiresMs !== null ? formatLocalDateTime(accountExpiresMs) : "";

  const base = {
    groupLabel: remoteGroupLabel(account, groupNames),
    ...remoteUsage(account, nowMs),
    displayEmail,
    planType,
    tokenExpiresAt,
    lastUsedAt,
    tokenExpiredHint: false,
  };

  if (status === "error" || (!status && errorMessage.length > 0)) {
    return {
      ...base,
      category: "error",
      label: "中转异常",
      tone: "danger",
      detail: errorMessage || "中转站标记为异常状态，建议重新登录",
    };
  }

  if (
    status === "expired" ||
    (account.auto_pause_on_expired === true &&
      accountExpiresMs !== null &&
      accountExpiresMs <= nowMs)
  ) {
    return {
      ...base,
      category: "error",
      label: "已过期",
      tone: "danger",
      detail:
        errorMessage || (formattedExpiry ? `账号已于 ${formattedExpiry} 过期` : "账号已过期"),
    };
  }

  if (status === "disabled" || status === "inactive") {
    return {
      ...base,
      category: "paused",
      label: "已停用",
      tone: "warning",
      detail: errorMessage || "中转站账号已停用",
    };
  }

  if (account.schedulable === false) {
    return {
      ...base,
      category: "paused",
      label: "已暂停调度",
      tone: "warning",
      detail: errorMessage || "调度已关闭",
    };
  }

  const tempUntilMs = parseTimestampMs(account.temp_unschedulable_until);
  if (tempUntilMs !== null && tempUntilMs > nowMs) {
    const reason =
      typeof account.temp_unschedulable_reason === "string"
        ? account.temp_unschedulable_reason.trim()
        : "";
    const recovery = `恢复于 ${formatLocalDateTime(tempUntilMs)}`;
    return {
      ...base,
      category: "limited",
      label: "临时停用",
      tone: "warning",
      detail: reason ? `${reason}（${recovery}）` : recovery,
    };
  }

  const overloadMs = parseTimestampMs(account.overload_until);
  if (overloadMs !== null && overloadMs > nowMs) {
    return {
      ...base,
      category: "limited",
      label: "过载冷却",
      tone: "warning",
      detail: `过载冷却至 ${formatLocalDateTime(overloadMs)}`,
    };
  }

  const rateLimitMs = parseTimestampMs(account.rate_limit_reset_at);
  if (rateLimitMs !== null && rateLimitMs > nowMs) {
    return {
      ...base,
      category: "limited",
      label: "限流中",
      tone: "warning",
      detail: `限流恢复 ${formatLocalDateTime(rateLimitMs)}`,
    };
  }

  if (status && status !== "active") {
    return {
      ...base,
      category: "paused",
      label: status,
      tone: "warning",
      detail: errorMessage || "",
    };
  }

  const tokenExpiredHint = tokenExpiresMs !== null && tokenExpiresMs <= nowMs;
  const detail = tokenExpiredHint
    ? "Token 已过期（待中转自动刷新）"
    : tokenExpiresAt
      ? `Token 有效至 ${tokenExpiresAt}`
      : lastUsedAt
        ? `最近使用 ${lastUsedAt}`
        : "";

  return {
    ...base,
    category: "healthy",
    label: "已登录",
    tone: "success",
    detail,
    tokenExpiredHint,
  };
}

const REMOTE_ONLY_SEVERITY_ORDER: Record<RemoteHealthCategory, number> = {
  error: 0,
  paused: 1,
  limited: 2,
  healthy: 3,
};

export function computeRemoteAccountSync(
  localAccounts: readonly SerializedAccount[],
  remoteAccounts: readonly RemoteOpenAIAccount[],
  nowMs = Date.now(),
  groups?: readonly RemoteGroup[],
): RemoteSyncComputation {
  const groupNames = new Map<number, string>();
  for (const group of groups ?? []) {
    if (typeof group.name === "string" && group.name.trim()) groupNames.set(group.id, group.name.trim());
  }
  const remoteById = new Map<number, RemoteOpenAIAccount>();
  const remoteByEmail = new Map<string, RemoteOpenAIAccount[]>();

  for (const remote of remoteAccounts) {
    remoteById.set(remote.id, remote);
    for (const key of extractRemoteAccountEmails(remote)) {
      const list = remoteByEmail.get(key);
      if (list) list.push(remote);
      else remoteByEmail.set(key, [remote]);
    }
  }

  const healthCache = new Map<number, RemoteAccountHealth>();
  const getHealth = (remote: RemoteOpenAIAccount): RemoteAccountHealth => {
    const cached = healthCache.get(remote.id);
    if (cached) return cached;
    const computed = classifyRemoteAccount(remote, nowMs, groupNames);
    healthCache.set(remote.id, computed);
    return computed;
  };

  const referencedRemoteIds = new Set<number>();
  const byEntryId = new Map<string, LocalAccountRemoteMatch>();

  for (const entry of localAccounts) {
    const localKey = emailKey(entry.email.trim());

    if (entry.target_account_id !== null) {
      const remote = remoteById.get(entry.target_account_id);
      if (!remote) {
        byEntryId.set(entry.id, {
          entryId: entry.id,
          category: "missing",
          matchKind: "target_missing",
          label: "目标缺失",
          tone: "danger",
          detail: `目标账号 #${entry.target_account_id} 在当前中转站未找到`,
          remoteAccount: null,
          remoteAccountId: null,
          remoteHealth: null,
          conflictAccounts: [],
          needsLogin: true,
        });
        continue;
      }

      referencedRemoteIds.add(remote.id);
      const emails = extractRemoteAccountEmails(remote);
      if (emails.size > 0 && (emails.size !== 1 || !emails.has(localKey))) {
        byEntryId.set(entry.id, {
          entryId: entry.id,
          category: "conflict",
          matchKind: "email_mismatch",
          label: "邮箱不符",
          tone: "warning",
          detail: `目标 #${remote.id} 邮箱（${[...emails].sort().join("、")}）与本地不符`,
          remoteAccount: remote,
          remoteAccountId: remote.id,
          remoteHealth: null,
          conflictAccounts: [remote],
          needsLogin: false,
        });
        continue;
      }

      const health = getHealth(remote);
      byEntryId.set(entry.id, {
        entryId: entry.id,
        category: health.category,
        matchKind: "target_id",
        label: health.label,
        tone: health.tone,
        detail: health.detail,
        remoteAccount: remote,
        remoteAccountId: remote.id,
        remoteHealth: health,
        conflictAccounts: [],
        needsLogin: health.category === "error",
      });
      continue;
    }

    const matches = localKey ? (remoteByEmail.get(localKey) ?? []) : [];
    if (matches.length > 1) {
      for (const item of matches) {
        referencedRemoteIds.add(item.id);
      }
      byEntryId.set(entry.id, {
        entryId: entry.id,
        category: "conflict",
        matchKind: "ambiguous",
        label: "多账号冲突",
        tone: "warning",
        detail: `匹配多个中转账号：${matches.map((m) => `#${m.id} ${m.name || "未命名"}`).join("、")}，请指定目标 ID`,
        remoteAccount: null,
        remoteAccountId: null,
        remoteHealth: null,
        conflictAccounts: matches,
        needsLogin: false,
      });
      continue;
    }

    if (matches.length === 1) {
      const remote = matches[0];
      referencedRemoteIds.add(remote.id);
      const health = getHealth(remote);
      byEntryId.set(entry.id, {
        entryId: entry.id,
        category: health.category,
        matchKind: "email",
        label: health.label,
        tone: health.tone,
        detail: health.detail,
        remoteAccount: remote,
        remoteAccountId: remote.id,
        remoteHealth: health,
        conflictAccounts: [],
        needsLogin: health.category === "error",
      });
      continue;
    }

    if (entry.last_sub2api_account_id !== null) {
      const candidate = remoteById.get(entry.last_sub2api_account_id);
      if (candidate && extractRemoteAccountEmails(candidate).size === 0) {
        referencedRemoteIds.add(candidate.id);
        const health = getHealth(candidate);
        byEntryId.set(entry.id, {
          entryId: entry.id,
          category: health.category,
          matchKind: "last_id",
          label: health.label,
          tone: health.tone,
          detail: health.detail,
          remoteAccount: candidate,
          remoteAccountId: candidate.id,
          remoteHealth: health,
          conflictAccounts: [],
          needsLogin: health.category === "error",
        });
        continue;
      }
    }

    byEntryId.set(entry.id, {
      entryId: entry.id,
      category: "missing",
      matchKind: "not_found",
      label: "未入库",
      tone: "neutral",
      detail: "当前中转站未找到此邮箱",
      remoteAccount: null,
      remoteAccountId: null,
      remoteHealth: null,
      conflictAccounts: [],
      needsLogin: true,
    });
  }

  const remoteOnly: RemoteOnlyAccountItem[] = remoteAccounts
    .filter((account) => !referencedRemoteIds.has(account.id))
    .map((account) => ({
      account,
      health: getHealth(account),
    }))
    .sort((a, b) => {
      const severityDiff =
        REMOTE_ONLY_SEVERITY_ORDER[a.health.category] -
        REMOTE_ONLY_SEVERITY_ORDER[b.health.category];
      if (severityDiff !== 0) return severityDiff;
      return a.account.id - b.account.id;
    });

  let healthyCount = 0;
  let errorCount = 0;
  let pausedCount = 0;
  let limitedCount = 0;
  let missingCount = 0;
  let conflictCount = 0;
  let needsLoginCount = 0;

  for (const match of byEntryId.values()) {
    switch (match.category) {
      case "healthy":
        healthyCount++;
        break;
      case "error":
        errorCount++;
        break;
      case "paused":
        pausedCount++;
        break;
      case "limited":
        limitedCount++;
        break;
      case "missing":
        missingCount++;
        break;
      case "conflict":
        conflictCount++;
        break;
    }
    if (match.needsLogin) {
      needsLoginCount++;
    }
  }

  return {
    byEntryId,
    remoteOnly,
    summary: {
      remoteTotal: remoteAccounts.length,
      localTotal: localAccounts.length,
      healthyCount,
      errorCount,
      pausedCount,
      limitedCount,
      missingCount,
      conflictCount,
      needsLoginCount,
      remoteOnlyCount: remoteOnly.length,
    },
  };
}
