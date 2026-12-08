import { uniquePositiveIds } from "@shared/backupInspect";
import { DEFAULT_CONFIG, type ConfigResponse, type Sub2APIConfig } from "@shared/types";

const STRICT_DIGITS_RE = /^\d+$/;
const STRICT_POSITIVE_INT_RE = /^[1-9]\d*$/;

export function parseGroupIdsRaw(raw: string): number[] {
  const parsed: number[] = [];
  for (const segment of raw.split(/[,\s]+/)) {
    const trimmed = segment.trim();
    if (!trimmed || !STRICT_DIGITS_RE.test(trimmed)) continue;
    const num = Number(trimmed);
    if (Number.isSafeInteger(num) && num > 0) {
      parsed.push(num);
    }
  }
  return uniquePositiveIds(parsed);
}

export function parseOptionalPositiveInt(
  raw: string,
): { ok: true; value: number | null } | { ok: false } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  if (!STRICT_POSITIVE_INT_RE.test(trimmed)) return { ok: false };
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num < 1) return { ok: false };
  return { ok: true, value: num };
}

export function parseNonNegativeSafeInt(
  raw: string,
  max?: number,
): { ok: true; value: number } | { ok: false } {
  const trimmed = raw.trim();
  if (!trimmed || !STRICT_DIGITS_RE.test(trimmed)) return { ok: false };
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num < 0) return { ok: false };
  if (max !== undefined && num > max) return { ok: false };
  return { ok: true, value: num };
}

export function normalizeSub2APIConfig(
  cfg: Partial<Sub2APIConfig> | null | undefined,
): Sub2APIConfig {
  const source = cfg ?? {};
  const proxyRaw = source.default_proxy_id;
  const proxyId =
    typeof proxyRaw === "number" && Number.isSafeInteger(proxyRaw) && proxyRaw > 0
      ? proxyRaw
      : null;

  return {
    base_url: String(source.base_url ?? DEFAULT_CONFIG.base_url).trim(),
    auth_mode: source.auth_mode === "bearer" ? "bearer" : "api_key",
    api_key: String(source.api_key ?? DEFAULT_CONFIG.api_key).trim(),
    default_group_ids: uniquePositiveIds(source.default_group_ids ?? DEFAULT_CONFIG.default_group_ids),
    default_proxy_id: proxyId,
    default_concurrency:
      typeof source.default_concurrency === "number" && Number.isFinite(source.default_concurrency)
        ? source.default_concurrency
        : DEFAULT_CONFIG.default_concurrency,
    default_priority:
      typeof source.default_priority === "number" && Number.isFinite(source.default_priority)
        ? source.default_priority
        : DEFAULT_CONFIG.default_priority,
    enable_schedulable_after_reauth: source.enable_schedulable_after_reauth !== false,
    auto_fill_credentials: source.auto_fill_credentials !== false,
    auto_confirm_workspace_consent: source.auto_confirm_workspace_consent !== false,
    headless_login: source.headless_login !== false,
    local_browser_proxy: String(source.local_browser_proxy ?? DEFAULT_CONFIG.local_browser_proxy).trim(),
  };
}

export function normalizeConfigResponse(
  cfg: Partial<ConfigResponse> | null | undefined,
): ConfigResponse {
  const base = normalizeSub2APIConfig(cfg);
  return {
    ...base,
    has_api_key: Boolean(cfg?.has_api_key || base.api_key.length > 0),
  };
}

export function toConfigPayload(draft: Sub2APIConfig): Sub2APIConfig {
  return {
    base_url: draft.base_url.trim(),
    auth_mode: draft.auth_mode === "bearer" ? "bearer" : "api_key",
    api_key: draft.api_key.trim(),
    default_group_ids: uniquePositiveIds(draft.default_group_ids),
    default_proxy_id:
      draft.default_proxy_id && Number.isSafeInteger(draft.default_proxy_id) && draft.default_proxy_id > 0
        ? draft.default_proxy_id
        : null,
    default_concurrency: Number.isFinite(draft.default_concurrency) ? draft.default_concurrency : 0,
    default_priority: Number.isFinite(draft.default_priority) ? draft.default_priority : 0,
    enable_schedulable_after_reauth: Boolean(draft.enable_schedulable_after_reauth),
    auto_fill_credentials: Boolean(draft.auto_fill_credentials),
    auto_confirm_workspace_consent: Boolean(draft.auto_confirm_workspace_consent),
    headless_login: Boolean(draft.headless_login),
    local_browser_proxy: draft.local_browser_proxy.trim(),
  };
}
