import { z } from "zod";
import { normalizeBaseUrl } from "../shared/backupInspect";
import { MODEL_ID, REASONING_EFFORTS } from "../shared/intelligenceCheck";
import { DEFAULT_CONFIG } from "../shared/types";
import { ValueError } from "./errors";

const text = z.string({ error: "必须为文本" });
const trimmed = text.trim();
const nonempty = text.min(1, "不能为空");
const trimmedNonempty = trimmed.min(1, "不能为空");
const bool = z.boolean({ error: "必须为布尔值" });
const integer = z.number({ error: "必须为整数" }).int("必须为整数");
const positiveId = integer.min(1, "ID 必须为正整数");
const concurrency = integer.min(0, "并发不能小于 0").max(1000, "并发不能超过 1000");
const priority = integer.min(0, "优先级不能小于 0").max(10000, "优先级不能超过 10000");
const unique = <T>(values: T[]): T[] => [...new Set(values)];
const mode = z.enum(["smart", "reauth", "create"], { error: "不支持的账号模式" });
const authMode = z.enum(["api_key", "bearer"], { error: "不支持的鉴权方式" });
export const exportScope = z.enum(["all", "config"], { error: "不支持的导出范围" });

export const configSchema = z.object({
  base_url: text.transform(normalizeBaseUrl).default(DEFAULT_CONFIG.base_url),
  auth_mode: authMode.default(DEFAULT_CONFIG.auth_mode),
  api_key: trimmed.default(DEFAULT_CONFIG.api_key),
  default_group_ids: z.array(positiveId).transform(unique).default([]),
  default_proxy_id: positiveId.nullable().default(null),
  default_concurrency: concurrency.default(DEFAULT_CONFIG.default_concurrency),
  default_priority: priority.default(DEFAULT_CONFIG.default_priority),
  enable_schedulable_after_reauth: bool.default(true),
  auto_fill_credentials: bool.default(true),
  auto_confirm_workspace_consent: bool.default(true),
  headless_login: bool.default(true),
  local_browser_proxy: trimmed.default(""),
});

const strategyFields = {
  mode: mode.default("smart"),
  sub2api_proxy_id: positiveId.nullable().default(null),
  group_ids: z.array(positiveId).default([]),
  concurrency: concurrency.nullable().default(null),
  priority: priority.nullable().default(null),
  browser_proxy: trimmed.default(""),
};

export const accountCreateSchema = z.object({
  ...strategyFields,
  email: trimmedNonempty,
  password: nonempty,
  totp_secret: trimmed.default(""),
  display_name: trimmed.default(""),
  target_account_id: positiveId.nullable().default(null),
});

export const accountUpdateSchema = z.object({
  email: trimmedNonempty.nullish(),
  password: nonempty.nullish(),
  totp_secret: trimmed.nullish(),
  mode: mode.nullish(),
  target_account_id: positiveId.nullish(),
  display_name: trimmed.nullish(),
  sub2api_proxy_id: positiveId.nullish(),
  group_ids: z.array(positiveId).nullish(),
  concurrency: concurrency.nullish(),
  priority: priority.nullish(),
  browser_proxy: trimmed.nullish(),
});

export const batchImportSchema = z.object({
  ...strategyFields,
  text: nonempty,
  valid_only: bool.default(false),
});

export const entryIdSchema = nonempty;
const entryIds = z.array(entryIdSchema).min(1, "请至少选择一个账号").transform(unique);
export const startJobSchema = z.object({
  entry_ids: z.array(entryIdSchema).min(1, "请至少选择一个账号"),
}).transform(({ entry_ids }) => {
  const ids = unique(entry_ids);
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const id of entry_ids) {
    if (seen.has(id)) repeated.add(id);
    seen.add(id);
  }
  return { entry_ids: ids, duplicate_ids: ids.filter((id) => repeated.has(id)) };
});
export const deleteBannedSchema = z.object({
  entry_ids: entryIds.nullish(),
  delete_remote: bool.default(true),
});

export const manualCallbackSchema = z.object({
  callback_url: nonempty,
  run_id: text.nullish(),
  item_id: text.nullish(),
});

export const recoverSchema = z.object({
  action: z.enum(["restore_backup", "reset"], { error: "不支持的恢复操作" }),
});

export const resolveResultSchema = z.object({
  action: z.enum(["mark_not_written", "confirm_written"], { error: "不支持的确认操作" }),
  account_id: positiveId.nullish(),
});

export const importStorageSchema = z.object({
  backup: z.record(z.string(), z.unknown(), { error: "备份必须为 JSON 对象" }),
  strategy: z.enum(["skip", "overwrite", "keep_both"], { error: "不支持的重复账号处理方式" }).default("skip"),
  preview: bool.default(true),
  restore_config: bool.default(false),
  import_accounts: bool.default(true),
  keep_existing_api_key_if_empty: bool.default(true),
});

export const exportStorageSchema = z.object({
  scope: exportScope.default("all"),
  include_secrets: bool.default(true),
});

const resource = z.enum(["groups", "proxies", "openai_accounts"], { error: "不支持的资源类型" });
export const testConnectionSchema = z.object({
  base_url: trimmed.nullish(),
  auth_mode: authMode.nullish(),
  api_key: trimmed.nullish(),
  resources: z.array(resource).min(1, "请至少选择一种资源").transform(unique)
    .default(["groups", "proxies", "openai_accounts"]),
});

export const checkTargetSchema = z.strictObject({
  account_id: positiveId,
  check_identity: nonempty.max(128, "检测账号标识无效"),
});
export const intelligenceCheckSchema = checkTargetSchema.extend({
  model: trimmed.regex(MODEL_ID, "请输入有效的模型 ID"),
  reasoning_effort: z.enum(REASONING_EFFORTS, { error: "不支持的思考程度" }),
});

export const controlSchema = z.enum(["skip", "retry-failed", "resume", "extend-wait", "show-browser"], {
  error: "不支持的任务操作",
});
export const resultActionSchema = z.enum(["retry-save", "reconcile", "retry-scheduling"], {
  error: "不支持的结果操作",
});
export const logCursorSchema = integer.nullish();
export const clipboardSchema = text;

const resultStatus = z.enum(["success", "error", "banned", "cancelled", "reconcile_required", "skipped"]);
export const runResultSchema = z.object({
  status: resultStatus,
  message: text,
  stage: z.enum(["login", "exchange", "exchanged", "write", "written"]).default("login"),
  account_id: integer.nullable().default(null),
  operation_id: text.default(""),
  base_url: text.default(""),
  email: text.default(""),
  run_id: text.default(""),
  scheduling: z.enum(["not_requested", "pending", "enabled"]).default("not_requested"),
});

const batchItemSchema = z.object({
  entry_id: text,
  email: text,
  status: z.union([z.enum(["pending", "running"]), resultStatus]).default("pending"),
  message: text.default(""),
  account_id: integer.nullable().default(null),
});

export const batchSnapshotSchema = z.object({
  run_id: text,
  base_url: text,
  step: text.default("launching"),
  items: z.array(batchItemSchema),
  missing_ids: z.array(text).default([]),
  duplicate_ids: z.array(text).default([]),
  blocked_ids: z.array(text).default([]),
});

// Older state files used Pydantic's coercing int fields without the request bounds.
const legacyInteger = z.preprocess((value) => {
  if (typeof value === "boolean") return Number(value);
  if (typeof value === "string" && /^[+-]?\d+(?:\.0+)?$/.test(value.trim())) return Number(value);
  return value;
}, integer);

export const storedAccountSchema = z.object({
  id: text,
  email: text,
  password: text,
  totp_secret: text.default(""),
  mode: mode.default("smart"),
  target_account_id: legacyInteger.nullable().default(null),
  display_name: text.default(""),
  sub2api_proxy_id: legacyInteger.nullable().default(null),
  group_ids: z.array(legacyInteger).default([]),
  concurrency: legacyInteger.nullable().default(null),
  priority: legacyInteger.nullable().default(null),
  browser_proxy: text.default(""),
  last_status: text.default(""),
  last_message: text.default(""),
  last_sub2api_account_id: legacyInteger.nullable().default(null),
  last_run_at: text.nullable().default(null),
  run_result: runResultSchema.nullable().default(null),
});

export const backupAccountSchema = storedAccountSchema.extend({
  target_account_id: strategyFields.sub2api_proxy_id,
  sub2api_proxy_id: strategyFields.sub2api_proxy_id,
  group_ids: strategyFields.group_ids,
  concurrency: strategyFields.concurrency,
  priority: strategyFields.priority,
  email: trimmedNonempty,
  password: nonempty,
});

export function validate<T>(schema: z.ZodType<T>, payload: unknown): T {
  const result = schema.safeParse(payload);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  const field = issue.path.map(String).join(".");
  throw new ValueError((field ? field + "：" : "") + (
    /[一-鿿]/.test(issue.message) ? issue.message : "请求参数格式无效。"
  ));
}
