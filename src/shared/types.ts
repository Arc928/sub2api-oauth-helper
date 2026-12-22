/**
 * Frozen shared data contracts for Sub2API OAuth Helper (Electron + TypeScript).
 *
 * Field names intentionally stay in snake_case so state.json and backup JSON files
 * remain 100% compatible with the legacy Python implementation (app/models.py).
 */

import type { RemoteAccountView, RemoteSyncReport } from "./remoteSync";

export type AuthMode = "api_key" | "bearer";
export type AccountMode = "smart" | "reauth" | "create";
export type ExportScope = "all" | "config";
export type DuplicateStrategy = "skip" | "overwrite" | "keep_both";
export type RecoverAction = "restore_backup" | "reset";
export type ResolveAction = "mark_not_written" | "confirm_written";
export type ResultAction = "retry-save" | "reconcile" | "retry-scheduling";
export type JobControlAction =
  | "skip"
  | "retry-failed"
  | "resume"
  | "extend-wait"
  | "show-browser";
export type Sub2APIResource = "groups" | "proxies" | "openai_accounts";

export type RunResultStatus =
  | "success"
  | "error"
  | "banned"
  | "cancelled"
  | "reconcile_required"
  | "skipped";

export type RunResultStage = "login" | "exchange" | "exchanged" | "write" | "written";
export type SchedulingState = "not_requested" | "pending" | "enabled";
export type BatchItemStatus = "pending" | "running" | RunResultStatus;

export type JobStep =
  | "idle"
  | "launching"
  | "logging_in"
  | "waiting_user"
  | "exchanging"
  | "cancelling"
  | "done"
  | "partial"
  | "cancelled"
  | "interrupted"
  | "reconcile_required"
  | "error";

export const CONFIG_FIELD_KEYS = [
  "base_url",
  "auth_mode",
  "api_key",
  "default_group_ids",
  "default_proxy_id",
  "default_concurrency",
  "default_priority",
  "enable_schedulable_after_reauth",
  "auto_fill_credentials",
  "auto_confirm_workspace_consent",
  "headless_login",
  "local_browser_proxy",
] as const;

export type ConfigFieldKey = (typeof CONFIG_FIELD_KEYS)[number];

export const CONFIG_FIELDS_SET: ReadonlySet<string> = new Set<string>(CONFIG_FIELD_KEYS);

export const CONFIG_LABELS: Record<ConfigFieldKey, string> = {
  base_url: "Sub2API 地址",
  auth_mode: "鉴权方式",
  api_key: "管理员密钥 / Token",
  default_group_ids: "默认分组 ID",
  default_proxy_id: "默认出站代理 ID",
  default_concurrency: "默认并发",
  default_priority: "默认优先级",
  enable_schedulable_after_reauth: "重登后自动开启调度",
  auto_fill_credentials: "自动填写凭据",
  auto_confirm_workspace_consent: "自动确认默认工作区与授权",
  headless_login: "后台静默登录",
  local_browser_proxy: "本地浏览器代理",
};

export interface Sub2APIConfig {
  base_url: string;
  auth_mode: AuthMode;
  api_key: string;
  default_group_ids: number[];
  default_proxy_id: number | null;
  default_concurrency: number;
  default_priority: number;
  enable_schedulable_after_reauth: boolean;
  auto_fill_credentials: boolean;
  auto_confirm_workspace_consent: boolean;
  headless_login: boolean;
  local_browser_proxy: string;
}

export const DEFAULT_CONFIG: Sub2APIConfig = {
  base_url: "",
  auth_mode: "api_key",
  api_key: "",
  default_group_ids: [],
  default_proxy_id: null,
  default_concurrency: 3,
  default_priority: 50,
  enable_schedulable_after_reauth: true,
  auto_fill_credentials: true,
  auto_confirm_workspace_consent: true,
  headless_login: true,
  local_browser_proxy: "",
};

export interface ConfigResponse extends Sub2APIConfig {
  has_api_key: boolean;
}

export interface TotpInfo {
  code: string;
  remaining: number;
  period: number;
}

export interface RunResult {
  status: RunResultStatus;
  message: string;
  stage: RunResultStage;
  account_id: number | null;
  operation_id: string;
  base_url: string;
  email: string;
  run_id: string;
  scheduling: SchedulingState;
}

export interface BatchItem {
  entry_id: string;
  email: string;
  status: BatchItemStatus;
  message: string;
  account_id: number | null;
}

export interface BatchSnapshot {
  run_id: string;
  base_url: string;
  step: string;
  items: BatchItem[];
  missing_ids: string[];
  duplicate_ids: string[];
  blocked_ids: string[];
}

export interface AccountEntry {
  id: string;
  email: string;
  password: string;
  totp_secret: string;
  mode: AccountMode;
  target_account_id: number | null;
  display_name: string;
  sub2api_proxy_id: number | null;
  group_ids: number[];
  concurrency: number | null;
  priority: number | null;
  browser_proxy: string;
  last_status: string;
  last_message: string;
  last_sub2api_account_id: number | null;
  last_run_at: string | null;
  run_result: RunResult | null;
}

export type AccountIdentity = Readonly<Pick<AccountEntry, "id" | "email" | "target_account_id" | "last_sub2api_account_id">>;

export interface SerializedAccount extends AccountEntry {
  has_totp: boolean;
  totp_preview: TotpInfo | null;
}

export interface StorageStatus {
  load_error: string;
  backup_available: boolean;
}

export interface JobLogEvent {
  id: number;
  time: string;
  message: string;
}

export interface JobHelper {
  entry_id: string;
  email: string;
  password: string;
  has_totp: boolean;
  totp: TotpInfo | null;
  mode: AccountMode;
  target_account_id: number | null;
}

export interface PendingSaveEntry {
  result: RunResult;
  error: string;
}

export interface JobStatus {
  running: boolean;
  step: JobStep;
  waiting_reason: string;
  current_entry_id: string;
  current_email: string;
  current_index: number;
  pending_entry_ids: string[];
  total_count: number;
  completed_count: number;
  failed_count: number;
  banned_count: number;
  logs: string[];
  events: JobLogEvent[];
  log_cursor: number;
  logs_reset: boolean;
  items: BatchItem[];
  missing_ids: string[];
  duplicate_ids: string[];
  blocked_ids: string[];
  can_skip: boolean;
  login_stage: string;
  browser_visible: boolean;
  can_show_browser: boolean;
  wait_remaining_seconds: number | null;
  can_extend_wait: boolean;
  helper: JobHelper | null;
  run_id: string;
  accepts_callback: boolean;
  cancelled_count: number;
  skipped_count: number;
  reconcile_count: number;
  pending_saves: Record<string, PendingSaveEntry>;
}

export interface JobSnapshot {
  job: JobStatus;
  accounts: SerializedAccount[];
}

export interface AppMeta {
  service: string;
  version: string;
  platform: string;
  data_path: string;
}

export interface AppStateResponse {
  config: ConfigResponse;
  accounts: SerializedAccount[];
  job: JobStatus;
  storage: StorageStatus;
  meta: AppMeta;
}

export interface HealthResponse {
  ok: true;
  service: string;
  version: string;
}

export interface AccountCreateRequest {
  email: string;
  password: string;
  totp_secret?: string;
  mode?: AccountMode;
  target_account_id?: number | null;
  display_name?: string;
  sub2api_proxy_id?: number | null;
  group_ids?: number[];
  concurrency?: number | null;
  priority?: number | null;
  browser_proxy?: string;
}

export interface AccountUpdateRequest {
  email?: string | null;
  password?: string | null;
  totp_secret?: string | null;
  mode?: AccountMode | null;
  target_account_id?: number | null;
  display_name?: string | null;
  sub2api_proxy_id?: number | null;
  group_ids?: number[] | null;
  concurrency?: number | null;
  priority?: number | null;
  browser_proxy?: string | null;
}

export interface BatchImportRequest {
  text: string;
  mode?: AccountMode;
  sub2api_proxy_id?: number | null;
  group_ids?: number[];
  concurrency?: number | null;
  priority?: number | null;
  browser_proxy?: string;
  valid_only?: boolean;
}

export interface BatchPreviewValidItem {
  line: number;
  email: string;
}

export interface BatchPreviewErrorItem {
  line: number;
  email?: string;
  reason: string;
}

export interface BatchPreviewSkippedItem {
  line: number;
  reason: string;
}

export interface BatchPreviewDuplicateItem {
  line: number;
  email: string;
  existing: boolean;
  in_batch: boolean;
}

export interface BatchPreviewResponse {
  valid: BatchPreviewValidItem[];
  errors: BatchPreviewErrorItem[];
  skipped: BatchPreviewSkippedItem[];
  duplicates: BatchPreviewDuplicateItem[];
}

export interface BatchCreateResponse {
  count: number;
  accounts: SerializedAccount[];
}

export interface RemoteGroup {
  id: number;
  name?: string;
  platform?: string;
  [key: string]: unknown;
}

export interface RemoteProxy {
  id: number;
  name?: string;
  protocol?: string;
  host?: string;
  port?: number;
  status?: string;
  [key: string]: unknown;
}

export interface RemoteOpenAIAccount extends RemoteAccountView {
  platform?: string;
  type?: string;
  expires_at?: number | null;
  auto_pause_on_expired?: boolean;
  last_used_at?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  rate_limited_at?: string | null;
  rate_limit_reset_at?: string | null;
  overload_until?: string | null;
  temp_unschedulable_until?: string | null;
  temp_unschedulable_reason?: string;
  session_window_start?: string | null;
  session_window_end?: string | null;
  session_window_status?: string;
  proxy_id?: number | null;
  group_ids?: number[];
  groups?: RemoteGroup[];
  credentials_status?: Record<string, boolean> | null;
  extra?: Record<string, unknown> | null;
  credentials?: Record<string, unknown> | null;
  [key: string]: unknown;
}

export interface SyncOpenAIAccountsResponse {
  base_url: string;
  synced_at: string;
  accounts: RemoteAccountView[];
  report: RemoteSyncReport;
}

export interface ResourceTestSuccess<T> {
  ok: true;
  items: T[];
  count: number;
  complete: true;
}

export interface ResourceTestFailure {
  ok: false;
  error: string;
  complete: false;
  count: 0;
}

export type ResourceTestResult<T> = ResourceTestSuccess<T> | ResourceTestFailure;

export interface TestConnectionRequest {
  base_url?: string | null;
  auth_mode?: AuthMode | null;
  api_key?: string | null;
  resources?: Sub2APIResource[];
}

export interface TestConnectionResponse {
  ok: boolean;
  resources: Partial<{
    groups: ResourceTestResult<RemoteGroup>;
    proxies: ResourceTestResult<RemoteProxy>;
    openai_accounts: ResourceTestResult<RemoteAccountView>;
  }>;
  groups?: RemoteGroup[];
  proxies?: RemoteProxy[];
  openai_accounts?: RemoteAccountView[];
}

export interface ExportStorageRequest {
  scope?: ExportScope;
  include_secrets?: boolean;
}

export interface ExportedBackup {
  version: 1;
  scope: ExportScope;
  exported_at: string;
  secrets_redacted: boolean;
  config: Sub2APIConfig;
  accounts?: AccountEntry[];
}

export interface ExportDialogResponse {
  canceled: boolean;
  file_path: string | null;
  file_name: string | null;
  scope: ExportScope;
  secrets_redacted: boolean;
}

export interface PickBackupFileResponse {
  canceled: boolean;
  file_name: string | null;
  file_path: string | null;
  content: string | null;
}

export type ApiKeyAction = "unchanged" | "kept_existing" | "set" | "updated" | "cleared";

export interface ConfigChangeItem {
  field: ConfigFieldKey;
  label: string;
  before: unknown;
  after: unknown;
  redacted?: boolean;
}

export interface ConfigImportSummary {
  will_restore: boolean;
  changed: boolean;
  connection_changed: boolean;
  incoming_base_url: string;
  incoming_has_api_key: boolean;
  secrets_redacted: boolean;
  api_key_action: ApiKeyAction;
  changes: ConfigChangeItem[];
}

export interface ImportStorageRequest {
  backup: Record<string, unknown>;
  strategy?: DuplicateStrategy;
  preview?: boolean;
  restore_config?: boolean;
  import_accounts?: boolean;
  keep_existing_api_key_if_empty?: boolean;
}

export interface ImportStorageReport {
  preview: boolean;
  added: number;
  overwritten: number;
  skipped: number;
  duplicates: string[];
  blocked: string[];
  scope: ExportScope;
  has_config: true;
  has_accounts: boolean;
  incoming_account_count: number;
  will_restore_config: boolean;
  will_import_accounts: boolean;
  config_summary: ConfigImportSummary;
}

export interface RecoverStorageRequest {
  action: RecoverAction;
}

export interface RecoverStorageResponse {
  ok: true;
  archived_file: string | null;
}

export interface DeleteBannedAccountsRequest {
  entry_ids?: string[] | null;
  delete_remote?: boolean;
}

export interface BannedAccountDeletionItem {
  entry_id: string;
  email: string;
  account_id: number | null;
  local_deleted: boolean;
  remote_status: "" | "blocked" | "skipped" | "deleted" | "already_deleted" | "not_found" | "error";
  message: string;
}

export interface DeleteBannedResponse extends JobSnapshot {
  ok: boolean;
  delete_remote: boolean;
  requested_count: number;
  deleted_local_count: number;
  deleted_remote_count: number;
  remote_not_found_count: number;
  failed_count: number;
  skipped_ids: string[];
  deleted_ids: string[];
  deleted_remote_ids: number[];
  storage_error: string;
  items: BannedAccountDeletionItem[];
}

export interface StartJobRequest {
  entry_ids: string[];
}

export interface ManualCallbackRequest {
  callback_url: string;
  run_id?: string | null;
  item_id?: string | null;
}

export interface ManualCallbackResponse extends JobSnapshot {
  ok: true;
  authorized: boolean;
}

export interface JobControlResponse extends JobSnapshot {
  ok: true;
}

export interface ResolveResultRequest {
  action: ResolveAction;
  account_id?: number | null;
}

export interface ResultActionResponse extends JobSnapshot {
  result: RunResult;
}

export interface IpcErrorPayload {
  status: number;
  code: string;
  message: string;
}

export type IpcResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: IpcErrorPayload };
