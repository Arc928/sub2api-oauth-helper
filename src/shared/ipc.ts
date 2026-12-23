import type { IntelligenceCheckRequest, IntelligenceCheckResult, IntelligenceCheckTarget } from "./intelligenceCheck";
import type {
  AccountCreateRequest,
  AccountUpdateRequest,
  AppStateResponse,
  BatchCreateResponse,
  BatchImportRequest,
  BatchPreviewResponse,
  ConfigResponse,
  DeleteBannedAccountsRequest,
  DeleteBannedResponse,
  ExportDialogResponse,
  ExportStorageRequest,
  ExportedBackup,
  HealthResponse,
  ImportStorageReport,
  ImportStorageRequest,
  JobControlAction,
  JobControlResponse,
  JobSnapshot,
  ManualCallbackRequest,
  ManualCallbackResponse,
  PickBackupFileResponse,
  RecoverStorageRequest,
  RecoverStorageResponse,
  ResolveResultRequest,
  ResultAction,
  ResultActionResponse,
  SerializedAccount,
  StartJobRequest,
  Sub2APIConfig,
  SyncOpenAIAccountsResponse,
  TestConnectionRequest,
  TestConnectionResponse,
  TotpInfo,
} from "./types";

/**
 * Frozen IPC channel constants shared between main and preload.
 */
export const IPC_CHANNELS = {
  HEALTH: "health:get",
  STATE_GET: "state:get",
  STORAGE_RECOVER: "storage:recover",
  STORAGE_EXPORT_DATA: "storage:exportData",
  STORAGE_EXPORT_DIALOG: "storage:exportDialog",
  STORAGE_PICK_FILE: "storage:pickFile",
  STORAGE_IMPORT: "storage:import",
  CONFIG_UPDATE: "config:update",
  SUB2API_TEST: "sub2api:test",
  SUB2API_SYNC_OPENAI_ACCOUNTS: "sub2api:syncOpenAIAccounts",
  SUB2API_CACHED_SYNC: "sub2api:cachedSync",
  CHECK_MODELS: "intelligenceCheck:models",
  CHECK_RUN: "intelligenceCheck:run",
  CHECK_CANCEL: "intelligenceCheck:cancel",
  ACCOUNTS_CREATE: "accounts:create",
  ACCOUNTS_BATCH_PREVIEW: "accounts:batchPreview",
  ACCOUNTS_BATCH_CREATE: "accounts:batchCreate",
  ACCOUNTS_DELETE_BANNED: "accounts:deleteBanned",
  ACCOUNTS_GET: "accounts:get",
  ACCOUNTS_UPDATE: "accounts:update",
  ACCOUNTS_DELETE: "accounts:delete",
  ACCOUNTS_GET_TOTP: "accounts:getTotp",
  JOBS_START: "jobs:start",
  JOBS_MANUAL_CALLBACK: "jobs:manualCallback",
  JOBS_CANCEL: "jobs:cancel",
  JOBS_CONTROL: "jobs:control",
  JOBS_STATUS: "jobs:status",
  RESULTS_RESOLVE: "results:resolve",
  RESULTS_ACTION: "results:action",
  CLIPBOARD_WRITE_TEXT: "clipboard:writeText",
  APP_REVEAL_DATA_DIR: "app:revealDataDir",
  // Main -> Renderer push channels
  EVENT_JOB_SNAPSHOT: "event:jobSnapshot",
} as const;

export type IpcChannel = (typeof IPC_CHANNELS)[keyof typeof IPC_CHANNELS];

/**
 * Strongly typed API exposed to the renderer via contextBridge as window.oauthHelper.
 * Methods return unwrapped payloads and reject with an Error carrying `status` and `code`
 * when the main process returns `{ ok: false, error }`.
 */
export interface OAuthHelperApi {
  getHealth(): Promise<HealthResponse>;
  getState(): Promise<AppStateResponse>;

  recoverStorage(payload: RecoverStorageRequest): Promise<RecoverStorageResponse>;
  exportStorageData(payload?: ExportStorageRequest): Promise<ExportedBackup>;
  exportStorageDialog(payload?: ExportStorageRequest): Promise<ExportDialogResponse>;
  pickBackupFile(): Promise<PickBackupFileResponse>;
  importStorage(payload: ImportStorageRequest): Promise<ImportStorageReport>;

  updateConfig(payload: Sub2APIConfig): Promise<{ config: ConfigResponse }>;
  testSub2APIConnection(payload?: TestConnectionRequest): Promise<TestConnectionResponse>;
  syncRemoteOpenAIAccounts(): Promise<SyncOpenAIAccountsResponse>;
  getCachedRemoteSync(): Promise<SyncOpenAIAccountsResponse | null>;
  listCheckModels(target: IntelligenceCheckTarget): Promise<string[]>;
  runIntelligenceCheck(payload: IntelligenceCheckRequest): Promise<IntelligenceCheckResult | null>;
  cancelIntelligenceCheck(): Promise<{ ok: true }>;

  createAccount(payload: AccountCreateRequest): Promise<{ account: SerializedAccount }>;
  previewBatchAccounts(payload: BatchImportRequest): Promise<BatchPreviewResponse>;
  batchCreateAccounts(payload: BatchImportRequest): Promise<BatchCreateResponse>;
  deleteBannedAccounts(payload?: DeleteBannedAccountsRequest): Promise<DeleteBannedResponse>;
  getAccount(entryId: string): Promise<{ account: SerializedAccount }>;
  updateAccount(
    entryId: string,
    payload: AccountUpdateRequest,
  ): Promise<{ account: SerializedAccount }>;
  deleteAccount(entryId: string): Promise<{ ok: true }>;
  getAccountTotp(entryId: string): Promise<TotpInfo>;

  startJob(payload: StartJobRequest): Promise<JobSnapshot>;
  submitManualCallback(payload: ManualCallbackRequest): Promise<ManualCallbackResponse>;
  cancelJob(): Promise<JobControlResponse>;
  controlJob(action: JobControlAction): Promise<JobControlResponse>;
  getJobStatus(afterLogId?: number | null): Promise<JobSnapshot>;

  resolveResult(entryId: string, payload: ResolveResultRequest): Promise<ResultActionResponse>;
  handleResultAction(entryId: string, action: ResultAction): Promise<ResultActionResponse>;

  writeClipboardText(text: string): Promise<{ ok: true }>;
  revealDataDir(): Promise<{ ok: true }>;

  onJobSnapshot(listener: (snapshot: JobSnapshot) => void): () => void;
}
