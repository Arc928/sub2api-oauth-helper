import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import { IPC_CHANNELS, type OAuthHelperApi } from "../shared/ipc";
import type { IpcErrorPayload, IpcResult, JobSnapshot } from "../shared/types";

export class IpcClientError extends Error {
  status: number;
  code: string;

  constructor(payload: IpcErrorPayload) {
    super(payload.message);
    this.name = "IpcClientError";
    this.status = payload.status;
    this.code = payload.code;
  }
}

async function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  const res = (await ipcRenderer.invoke(channel, ...args)) as IpcResult<T>;
  if (!res || typeof res !== "object" || typeof res.ok !== "boolean" ||
    (res.ok ? !Object.hasOwn(res, "data") :
      !res.error || typeof res.error.status !== "number" ||
      typeof res.error.code !== "string" || typeof res.error.message !== "string")) {
    throw new IpcClientError({
      status: 500,
      code: "INVALID_IPC_RESPONSE",
      message: "主进程返回了无效的 IPC 响应。",
    });
  }
  if (!res.ok) {
    throw new IpcClientError(res.error);
  }
  return res.data;
}

const api: OAuthHelperApi = {
  getHealth: () => invoke(IPC_CHANNELS.HEALTH),
  getState: () => invoke(IPC_CHANNELS.STATE_GET),

  recoverStorage: (payload) => invoke(IPC_CHANNELS.STORAGE_RECOVER, payload),
  exportStorageData: (payload) => invoke(IPC_CHANNELS.STORAGE_EXPORT_DATA, payload ?? {}),
  exportStorageDialog: (payload) => invoke(IPC_CHANNELS.STORAGE_EXPORT_DIALOG, payload ?? {}),
  pickBackupFile: () => invoke(IPC_CHANNELS.STORAGE_PICK_FILE),
  importStorage: (payload) => invoke(IPC_CHANNELS.STORAGE_IMPORT, payload),

  updateConfig: (payload) => invoke(IPC_CHANNELS.CONFIG_UPDATE, payload),
  testSub2APIConnection: (payload) => invoke(IPC_CHANNELS.SUB2API_TEST, payload ?? {}),
  syncRemoteOpenAIAccounts: () => invoke(IPC_CHANNELS.SUB2API_SYNC_OPENAI_ACCOUNTS),
  getCachedRemoteSync: () => invoke(IPC_CHANNELS.SUB2API_CACHED_SYNC),
  listCheckModels: (target) => invoke(IPC_CHANNELS.CHECK_MODELS, target),
  runIntelligenceCheck: (payload) => invoke(IPC_CHANNELS.CHECK_RUN, payload),
  cancelIntelligenceCheck: () => invoke(IPC_CHANNELS.CHECK_CANCEL),

  createAccount: (payload) => invoke(IPC_CHANNELS.ACCOUNTS_CREATE, payload),
  previewBatchAccounts: (payload) => invoke(IPC_CHANNELS.ACCOUNTS_BATCH_PREVIEW, payload),
  batchCreateAccounts: (payload) => invoke(IPC_CHANNELS.ACCOUNTS_BATCH_CREATE, payload),
  deleteBannedAccounts: (payload) => invoke(IPC_CHANNELS.ACCOUNTS_DELETE_BANNED, payload ?? {}),
  getAccount: (entryId) => invoke(IPC_CHANNELS.ACCOUNTS_GET, entryId),
  updateAccount: (entryId, payload) => invoke(IPC_CHANNELS.ACCOUNTS_UPDATE, entryId, payload),
  deleteAccount: (entryId) => invoke(IPC_CHANNELS.ACCOUNTS_DELETE, entryId),
  getAccountTotp: (entryId) => invoke(IPC_CHANNELS.ACCOUNTS_GET_TOTP, entryId),

  startJob: (payload) => invoke(IPC_CHANNELS.JOBS_START, payload),
  submitManualCallback: (payload) => invoke(IPC_CHANNELS.JOBS_MANUAL_CALLBACK, payload),
  cancelJob: () => invoke(IPC_CHANNELS.JOBS_CANCEL),
  controlJob: (action) => invoke(IPC_CHANNELS.JOBS_CONTROL, action),
  getJobStatus: (afterLogId) => invoke(IPC_CHANNELS.JOBS_STATUS, afterLogId ?? null),

  resolveResult: (entryId, payload) => invoke(IPC_CHANNELS.RESULTS_RESOLVE, entryId, payload),
  handleResultAction: (entryId, action) => invoke(IPC_CHANNELS.RESULTS_ACTION, entryId, action),

  writeClipboardText: (text) => invoke(IPC_CHANNELS.CLIPBOARD_WRITE_TEXT, text),
  revealDataDir: () => invoke(IPC_CHANNELS.APP_REVEAL_DATA_DIR),

  onJobSnapshot: (listener) => {
    const handler = (_event: IpcRendererEvent, snapshot: JobSnapshot): void => {
      listener(snapshot);
    };
    ipcRenderer.on(IPC_CHANNELS.EVENT_JOB_SNAPSHOT, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.EVENT_JOB_SNAPSHOT, handler);
    };
  },
};

contextBridge.exposeInMainWorld("oauthHelper", api);
