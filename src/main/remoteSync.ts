import { createHmac, randomBytes } from "node:crypto";
import { isPlainObject } from "../shared/backupInspect";
import { emailKey, extractRemoteAccountEmails, getRemoteAccountDisplayEmail, hasEmailMismatch } from "../shared/accountIdentity";
import { MODEL_ID } from "../shared/intelligenceCheck";
import type { AccountIdentity, RemoteGroup, RemoteOpenAIAccount } from "../shared/types";
import type {
  LocalAccountRemoteMatch, RemoteAccountHealth, RemoteAccountView, RemoteHealthCategory,
  RemoteOnlyAccountItem, RemoteSyncReport, RemoteUsageWindow,
} from "../shared/remoteSync";

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function formatLocalDateTime(ms: number): string {
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) return "";
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ` +
    `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

const NUMERIC_TIMESTAMP_RE = /^\d+(?:\.\d+)?$/;

function parseTimestampMs(value: unknown): number | null {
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

function remoteGroups(account: RemoteOpenAIAccount, names?: ReadonlyMap<number, string>) {
  const inline = Array.isArray(account.groups) ? account.groups : [];
  const ids = Array.isArray(account.group_ids) && account.group_ids.length
    ? account.group_ids : inline.map((group) => group.id);
  const groups: { id: number; label: string }[] = [];
  for (const id of new Set(ids)) {
    if (!Number.isSafeInteger(id) || id <= 0) continue;
    const name = names?.get(id) || inline.find((group) => group.id === id)?.name;
    groups.push({ id, label: name ? `${name} #${id}` : `#${id}` });
  }
  return groups;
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
  groups = remoteGroups(account),
): RemoteAccountHealth {
  const status = typeof account.status === "string" ? account.status.trim().toLowerCase() : "";
  const errorMessage =
    typeof account.error_message === "string" ? account.error_message.trim() : "";
  const displayEmail = getRemoteAccountDisplayEmail(account);
  const credentials = isPlainObject(account.credentials) ? account.credentials : null;
  const planType = (typeof credentials?.plan_type === "string" && credentials.plan_type.trim()) ||
    (typeof account.extra?.plan_type === "string" ? account.extra.plan_type.trim() : "");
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
    groupLabel: groups.map((group) => group.label).join(" · ") || "未分组",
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

// A check is valid only in this process, for this relay and this account owner.
const checkBindingKey = randomBytes(32);
export const CHECK_SHADOW_REASON = "Spark 影子账号没有独立的检测凭据，请选择对应的主账号。";

// Main-only fields. Neither a sync report nor the account picker receives them.
export interface CheckAccount extends RemoteAccountView {
  workspace?: Readonly<Record<string, string>>;
  modelMapping?: ReadonlyMap<string, string>;
}

export function inspectCheckIdentity(account: RemoteOpenAIAccount, emails: ReadonlySet<string>) {
  const shadow = account.parent_account_id != null ||
    (typeof account.quota_dimension === "string" && account.quota_dimension.trim().toLowerCase() === "spark");
  let checkUnavailableReason = shadow ? CHECK_SHADOW_REASON
    : emails.size > 1 ? "账号的邮箱信息冲突，请核对后重新同步。" : undefined;
  const workspace: Record<string, string> = {};
  const sources = [account.credentials, account.extra, account];
  for (const key of ["chatgpt_account_id", "chatgpt_user_id", "organization_id"]) {
    for (const source of sources) {
      const value = source?.[key];
      const id = typeof value === "string" ? value.trim() : "";
      if (!id) continue;
      if (workspace[key] && workspace[key] !== id) {
        checkUnavailableReason ??= "账号的用户或工作区身份冲突，请核对后重新同步。";
      } else workspace[key] = id;
    }
  }
  return { workspace, checkUnavailableReason };
}

function checkModelMapping(account: RemoteOpenAIAccount): CheckAccount["modelMapping"] {
  const raw = account.credentials?.model_mapping;
  if (!isPlainObject(raw)) return;
  // Sub2API's passthrough picker keeps native names even when filtering is on.
  const extra = account.extra;
  const passthrough = typeof extra?.openai_passthrough === "boolean"
    ? extra.openai_passthrough : extra?.openai_oauth_passthrough === true;
  if (passthrough) return;
  const entries = Object.entries(raw);
  if (!entries.length) return;
  const mapping = new Map<string, string>();
  for (const [alias, target] of entries) {
    if (alias.includes("*") || typeof target !== "string") continue;
    const id = target.trim();
    if (MODEL_ID.test(id)) mapping.set(alias, id);
  }
  // An active but wildcard-only mapping is not the same as no mapping.
  return mapping;
}

interface CatalogItem {
  account: RemoteAccountView;
  emails: ReadonlySet<string>;
  health: RemoteAccountHealth;
  workspace: Readonly<Record<string, string>>;
  modelMapping?: CheckAccount["modelMapping"];
}

// Cache only the read model and matching keys, never the raw API payload.
export class RemoteCatalog {
  readonly accounts: RemoteAccountView[] = [];
  private readonly byId = new Map<number, CatalogItem>();
  private readonly byEmail = new Map<string, CatalogItem[]>();

  constructor(remote: readonly RemoteOpenAIAccount[], nowMs: number, groups?: readonly RemoteGroup[], connectionKey = "") {
    const relayKey = createHmac("sha256", checkBindingKey).update(connectionKey).digest();
    const names = new Map<number, string>();
    for (const group of groups ?? []) {
      if (typeof group.name === "string" && group.name.trim()) names.set(group.id, group.name.trim());
    }
    for (const raw of remote) {
      const groupMemberships = remoteGroups(raw, names);
      const health = classifyRemoteAccount(raw, nowMs, groupMemberships);
      const { id, name, status, error_message, schedulable, concurrency, current_concurrency, priority } = raw;
      const emails = extractRemoteAccountEmails(raw);
      const { workspace, checkUnavailableReason } = inspectCheckIdentity(raw, emails);
      const checkIdentity = createHmac("sha256", relayKey).update(JSON.stringify([
        id, name, raw.platform, raw.type, raw.created_at, [...emails].sort(), workspace,
        raw.parent_account_id, raw.parent_chatgpt_account_id, checkUnavailableReason,
      ])).digest("base64url");
      const account: RemoteAccountView = {
        id, name, email: health.displayEmail, status, error_message, schedulable, concurrency, current_concurrency, priority,
        groupMemberships, healthCategory: health.category, planType: health.planType, checkIdentity, checkUnavailableReason,
      };
      const item = { account, health, emails, workspace, modelMapping: checkModelMapping(raw) };
      this.accounts.push(account);
      this.byId.set(id, item);
      for (const key of item.emails) {
        const list = this.byEmail.get(key);
        if (list) list.push(item);
        else this.byEmail.set(key, [item]);
      }
    }
  }

  getAccount(id: number): CheckAccount | undefined {
    const item = this.byId.get(id);
    return item && { ...item.account, workspace: item.workspace, modelMapping: item.modelMapping };
  }

  private match(entry: AccountIdentity, referenced: Set<number>): LocalAccountRemoteMatch {
    const localKey = emailKey(entry.email);
    const { id: entryId, target_account_id: target, last_sub2api_account_id: last } = entry;
    let item: CatalogItem | undefined;
    let matchKind: "target_id" | "email" | "last_id";
    if (target !== null) {
      item = this.byId.get(target);
      if (!item) {
        return {
          entryId, category: "missing", matchKind: "target_missing", label: "目标缺失", tone: "danger",
          detail: `目标账号 #${target} 在当前中转站未找到`, needsLogin: true,
          remoteAccount: null, remoteAccountId: null, remoteHealth: null, conflictAccounts: [],
        };
      }
      if (hasEmailMismatch(item.emails, localKey)) {
        referenced.add(target);
        return {
          entryId, category: "conflict", matchKind: "email_mismatch", label: "邮箱不符", tone: "warning",
          detail: `目标 #${target} 邮箱（${[...item.emails].sort().join("、")}）与本地不符`,
          remoteAccount: item.account, remoteAccountId: target, remoteHealth: null,
          conflictAccounts: [item.account], needsLogin: false,
        };
      }
      matchKind = "target_id";
    } else {
      const candidates = this.byEmail.get(localKey);
      if (candidates && candidates.length > 1) {
        const conflicts = candidates.map(({ account }) => account);
        for (const candidate of conflicts) referenced.add(candidate.id);
        const labels = conflicts.map((m) => `#${m.id} ${m.name || "未命名"}`).join("、");
        return {
          entryId, category: "conflict", matchKind: "ambiguous", label: "多账号冲突", tone: "warning",
          detail: `匹配多个中转账号：${labels}，请指定目标 ID`, conflictAccounts: conflicts, needsLogin: false,
          remoteAccount: null, remoteAccountId: null, remoteHealth: null,
        };
      }
      if (candidates) {
        item = candidates[0];
        matchKind = "email";
      } else {
        const previous = last === null ? undefined : this.byId.get(last);
        if (!previous || previous.emails.size) {
          return {
            entryId, category: "missing", matchKind: "not_found", label: "未入库", tone: "neutral",
            detail: "当前中转站未找到此邮箱", needsLogin: true,
            remoteAccount: null, remoteAccountId: null, remoteHealth: null, conflictAccounts: [],
          };
        }
        item = previous;
        matchKind = "last_id";
      }
    }
    const { account, health } = item;
    referenced.add(account.id);
    return {
      entryId, matchKind, category: health.category, label: health.label, tone: health.tone, detail: health.detail,
      remoteAccount: account, remoteAccountId: account.id, remoteHealth: health,
      conflictAccounts: [], needsLogin: health.category === "error",
    };
  }

  report(local: readonly AccountIdentity[]): RemoteSyncReport {
    const referenced = new Set<number>();
    const matches = local.map((entry) => this.match(entry, referenced));
    const remoteOnly: RemoteOnlyAccountItem[] = [];
    for (const { account, health } of this.byId.values()) {
      if (!referenced.has(account.id)) remoteOnly.push({ account, health });
    }
    remoteOnly.sort((a, b) => REMOTE_ONLY_SEVERITY_ORDER[a.health.category] -
      REMOTE_ONLY_SEVERITY_ORDER[b.health.category] || a.account.id - b.account.id);
    const summary = {
      remoteTotal: this.accounts.length, localTotal: local.length,
      healthyCount: 0, errorCount: 0, pausedCount: 0, limitedCount: 0, missingCount: 0,
      conflictCount: 0, needsLoginCount: 0, remoteOnlyCount: remoteOnly.length,
    };
    for (const match of matches) {
      summary[`${match.category}Count`]++;
      if (match.needsLogin) summary.needsLoginCount++;
    }
    return { matches, remoteOnly, summary };
  }
}
