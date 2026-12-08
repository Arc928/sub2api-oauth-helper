import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type JSX,
} from "react";
import clsx from "clsx";
import { Download, FileJson, FolderOpen, Upload, X } from "lucide-react";
import {
  inspectBackupPayload,
  isPlainObject,
  type BackupInspectionResult,
} from "@shared/backupInspect";
import type {
  DuplicateStrategy,
  ExportDialogResponse,
  ExportScope,
  ImportStorageReport,
  ImportStorageRequest,
  PickBackupFileResponse,
} from "@shared/types";
import { getErrorMessage } from "@renderer/api/client";
import { formatBackupSummaryMessage } from "@renderer/lib/format";
import { BackupPreviewPanel } from "./BackupPreviewPanel";
import type { ToastTone } from "./ToastStack";

interface BackupFileSource {
  name: string;
  readText: () => Promise<string>;
  parsedData?: Record<string, unknown>;
}

interface ParsedFileResult {
  ok: true;
  data: unknown;
}

interface ParsedFileError {
  ok: false;
  error: string;
  badge: string;
}

async function readAndParseSource(
  source: BackupFileSource,
): Promise<ParsedFileResult | ParsedFileError> {
  let text: string;
  try {
    text = await source.readText();
  } catch {
    return {
      ok: false,
      error: "无法读取所选文件，请重新选择后重试。",
      badge: "读取失败",
    };
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return { ok: true, data: parsed };
  } catch {
    return {
      ok: false,
      error: "无法解析 JSON 文件，请检查文件内容是否为有效的 JSON 格式。",
      badge: "JSON 无效",
    };
  }
}

export interface BackupViewProps {
  initialExportScope?: ExportScope;
  exportScopeVersion?: number;
  hasUnsavedConfig: boolean;
  storageBlocked: boolean;
  jobRunning: boolean;
  onExportDialog: (scope: ExportScope, includeSecrets: boolean) => Promise<ExportDialogResponse>;
  onPickBackupFile: () => Promise<PickBackupFileResponse>;
  onImportStorage: (payload: ImportStorageRequest) => Promise<ImportStorageReport>;
  onResetConnectionCache: () => void;
  onRefreshStateAfterImport: () => Promise<void>;
  onShowToast: (message: string, tone?: ToastTone) => void;
}

export function BackupView({
  initialExportScope = "config",
  exportScopeVersion = 0,
  hasUnsavedConfig,
  storageBlocked,
  jobRunning,
  onExportDialog,
  onPickBackupFile,
  onImportStorage,
  onResetConnectionCache,
  onRefreshStateAfterImport,
  onShowToast,
}: BackupViewProps): JSX.Element {
  // Export state: remembers config secret preference across switching to "all" and back
  const [exportScope, setExportScope] = useState<ExportScope>(initialExportScope);
  const [configIncludeSecrets, setConfigIncludeSecrets] = useState(false);
  const [exportBusy, setExportBusy] = useState(false);
  const [exportMsg, setExportMsg] = useState<{ text: string; isError: boolean } | null>(null);

  useEffect(() => {
    if (exportScopeVersion > 0) {
      setExportScope(initialExportScope);
    }
  }, [initialExportScope, exportScopeVersion]);

  const effectiveIncludeSecrets = exportScope === "all" ? true : configIncludeSecrets;

  const exportButtonLabel =
    exportScope === "all"
      ? "导出完整备份 JSON（含凭据）"
      : effectiveIncludeSecrets
        ? "导出配置 JSON（含明文密钥）"
        : "导出配置 JSON（脱敏）";

  const exportHintText =
    exportScope === "all"
      ? "完整备份包含连接配置、明文管理员密钥及所有账号密码与 2FA 密钥，不支持脱敏导出，请妥善保管。"
      : effectiveIncludeSecrets
        ? "将包含明文管理员密钥 / Token（不含账号密码与 2FA），请勿上传或分享至公开位置。"
        : "仅导出中转站地址、鉴权方式与默认策略，管理员密钥 / Token 将置空脱敏，不含账号密码与 2FA。";

  // Import state
  const [selectedSource, setSelectedSource] = useState<BackupFileSource | null>(null);
  const [fileBadge, setFileBadge] = useState<{
    text: string;
    tone: "neutral" | "info" | "success" | "danger";
  } | null>(null);
  const [fileInfo, setFileInfo] = useState<BackupInspectionResult | null>(null);
  const [dragOver, setDragOver] = useState(false);

  const [restoreConfig, setRestoreConfig] = useState(false);
  const [keepApiKey, setKeepApiKey] = useState(true);
  const [importAccounts, setImportAccounts] = useState(true);
  const [strategy, setStrategy] = useState<DuplicateStrategy>("skip");

  const [preparedPayload, setPreparedPayload] = useState<ImportStorageRequest | null>(null);
  const [previewReport, setPreviewReport] = useState<ImportStorageReport | null>(null);
  const [importMsg, setImportMsg] = useState<{ text: string; isError: boolean } | null>(null);
  const [backupBusy, setBackupBusy] = useState(false);

  // Refs for race-safety and remembering prior restoreConfig when entering/leaving pure config files
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const readSeqRef = useRef(0);
  const previewSeqRef = useRef(0);
  const lastFileInfoRef = useRef<BackupInspectionResult | null>(null);
  const prevRestoreConfigRef = useRef<boolean | null>(null);
  const restoreConfigRef = useRef(restoreConfig);
  restoreConfigRef.current = restoreConfig;
  const backupBusyRef = useRef(false);

  const isPureConfig = Boolean(fileInfo?.ok && fileInfo.scope === "config");
  const effectiveImportAccounts = isPureConfig ? false : importAccounts;
  const keepApiKeyDisabled = !restoreConfig;
  const importAccountsDisabled = isPureConfig;
  const strategyDisabled = isPureConfig || !effectiveImportAccounts;
  const actionsLocked = storageBlocked || jobRunning || backupBusy;

  const clearPreviewState = (clearMsg = true): void => {
    previewSeqRef.current++;
    setPreparedPayload(null);
    setPreviewReport(null);
    if (clearMsg) setImportMsg(null);
  };

  const applyFileInfoTransition = (
    nextInfo: BackupInspectionResult | null,
    applyFileDefaults = false,
  ): void => {
    const prevInfo = lastFileInfoRef.current;
    const isNewInfo = nextInfo !== prevInfo;
    const nextIsPureConfig = Boolean(nextInfo?.ok && nextInfo.scope === "config");
    const wasPureConfig = Boolean(prevInfo?.ok && prevInfo.scope === "config");
    const nextIsFullBackup = Boolean(nextInfo?.ok && nextInfo.scope === "all");

    if (nextIsPureConfig && (applyFileDefaults || isNewInfo)) {
      if (!wasPureConfig && prevRestoreConfigRef.current === null) {
        prevRestoreConfigRef.current = restoreConfigRef.current;
      }
      setRestoreConfig(true);
      restoreConfigRef.current = true;
      setImportAccounts(false);
    } else if (!nextIsPureConfig && isNewInfo && wasPureConfig) {
      if (prevRestoreConfigRef.current !== null) {
        setRestoreConfig(prevRestoreConfigRef.current);
        restoreConfigRef.current = prevRestoreConfigRef.current;
        prevRestoreConfigRef.current = null;
      }
      setImportAccounts(true);
    } else if (nextIsFullBackup && applyFileDefaults) {
      setImportAccounts(true);
    }

    lastFileInfoRef.current = nextInfo;
    setFileInfo(nextInfo);
  };

  const handleSelectSource = async (source: BackupFileSource | null): Promise<void> => {
    if (backupBusyRef.current) return;
    const seq = ++readSeqRef.current;
    clearPreviewState(true);
    setSelectedSource(source);

    if (!source) {
      setFileBadge(null);
      if (fileInputRef.current) fileInputRef.current.value = "";
      applyFileInfoTransition(null);
      return;
    }

    setFileBadge({ text: "识别中…", tone: "neutral" });
    const parsed = await readAndParseSource(source);
    if (seq !== readSeqRef.current) return;

    if (!parsed.ok) {
      setFileBadge({ text: parsed.badge, tone: "danger" });
      setImportMsg({ text: parsed.error, isError: true });
      applyFileInfoTransition(null);
      return;
    }

    const info = inspectBackupPayload(parsed.data);
    if (!info.ok || !isPlainObject(parsed.data)) {
      setFileBadge({ text: "格式无效", tone: "danger" });
      setImportMsg({
        text: info.ok ? "备份文件格式无效：根节点必须是 JSON 对象。" : info.error,
        isError: true,
      });
      applyFileInfoTransition(info.ok ? null : info);
      return;
    }

    setFileBadge({
      text: info.label,
      tone: info.scope === "all" ? "info" : "success",
    });
    source.parsedData = parsed.data;
    setImportMsg(null);
    applyFileInfoTransition(info, true);
  };

  const handleFileInputChange = (event: ChangeEvent<HTMLInputElement>): void => {
    if (backupBusyRef.current) return;
    const file = event.target.files?.[0];
    if (!file) {
      void handleSelectSource(null);
      return;
    }
    void handleSelectSource({
      name: file.name,
      readText: () => file.text(),
    });
  };

  const handleNativePick = async (): Promise<void> => {
    if (backupBusyRef.current) return;
    try {
      const picked = await onPickBackupFile();
      if (backupBusyRef.current || picked.canceled || picked.content == null) return;
      if (fileInputRef.current) fileInputRef.current.value = "";
      await handleSelectSource({
        name: picked.file_name || picked.file_path || "backup.json",
        readText: async () => picked.content ?? "",
      });
    } catch (err) {
      setImportMsg({ text: getErrorMessage(err), isError: true });
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>): void => {
    event.preventDefault();
    setDragOver(false);
    if (backupBusyRef.current) return;
    const file = event.dataTransfer.files?.[0];
    if (!file) return;
    void handleSelectSource({
      name: file.name,
      readText: () => file.text(),
    });
  };

  const handleExport = async (): Promise<void> => {
    if (exportBusy || storageBlocked) return;
    setExportBusy(true);
    setExportMsg(null);
    try {
      const res = await onExportDialog(exportScope, effectiveIncludeSecrets);
      if (res.canceled) return;
      const target = res.file_name || res.file_path || "备份文件";
      const text = `已导出至 ${target}`;
      setExportMsg({ text, isError: false });
      onShowToast(text, "ok");
    } catch (err) {
      const msg = getErrorMessage(err);
      setExportMsg({ text: msg, isError: true });
      onShowToast(msg, "err");
    } finally {
      setExportBusy(false);
    }
  };

  const handlePreview = async (): Promise<void> => {
    if (actionsLocked || backupBusyRef.current) return;
    if (!selectedSource) {
      clearPreviewState(false);
      setImportMsg({ text: "请先选择一个 JSON 备份或配置文件。", isError: true });
      return;
    }

    let readSeq = readSeqRef.current;
    const previewSeq = ++previewSeqRef.current;
    backupBusyRef.current = true;
    setBackupBusy(true);
    try {
      const hadParsedData = Boolean(selectedSource.parsedData);
      const parsed: ParsedFileResult | ParsedFileError = selectedSource.parsedData
        ? { ok: true, data: selectedSource.parsedData }
        : await readAndParseSource(selectedSource);
      if (readSeq !== readSeqRef.current || previewSeq !== previewSeqRef.current) return;
      if (!parsed.ok) {
        clearPreviewState(false);
        setFileBadge({ text: parsed.badge, tone: "danger" });
        setImportMsg({ text: parsed.error, isError: true });
        applyFileInfoTransition(null);
        return;
      }

      const info = inspectBackupPayload(parsed.data);
      if (!info.ok || !isPlainObject(parsed.data)) {
        clearPreviewState(false);
        setFileBadge({ text: "格式无效", tone: "danger" });
        setImportMsg({
          text: info.ok ? "备份文件格式无效：根节点必须是 JSON 对象。" : info.error,
          isError: true,
        });
        applyFileInfoTransition(info.ok ? null : info);
        return;
      }

      if (!hadParsedData) {
        readSeq = ++readSeqRef.current;
        selectedSource.parsedData = parsed.data;
        setFileBadge({
          text: info.label,
          tone: info.scope === "all" ? "info" : "success",
        });
        applyFileInfoTransition(info, true);
      }

      const pureCfg = info.scope === "config";
      const payload: ImportStorageRequest = {
        backup: parsed.data,
        strategy,
        restore_config: restoreConfigRef.current,
        import_accounts: pureCfg ? false : importAccounts,
        keep_existing_api_key_if_empty: keepApiKey,
      };
      const report = await onImportStorage({ ...payload, preview: true });
      if (readSeq !== readSeqRef.current || previewSeq !== previewSeqRef.current) return;
      setPreparedPayload(payload);
      setPreviewReport(report);
      setImportMsg({ text: formatBackupSummaryMessage(report, true), isError: false });
    } catch (err) {
      if (readSeq !== readSeqRef.current || previewSeq !== previewSeqRef.current) return;
      clearPreviewState(false);
      setImportMsg({ text: getErrorMessage(err), isError: true });
    } finally {
      backupBusyRef.current = false;
      setBackupBusy(false);
    }
  };

  const handleConfirmImport = async (): Promise<void> => {
    if (!preparedPayload || actionsLocked || backupBusyRef.current) return;
    const payload = preparedPayload;
    backupBusyRef.current = true;
    setBackupBusy(true);
    try {
      const result = await onImportStorage({ ...payload, preview: false });

      // Clear prepared payload & file immediately after write succeeds to prevent duplicate import
      readSeqRef.current++;
      previewSeqRef.current++;
      setPreparedPayload(null);
      setPreviewReport(null);
      setSelectedSource(null);
      setFileBadge(null);
      if (fileInputRef.current) fileInputRef.current.value = "";
      applyFileInfoTransition(null);

      if (result.will_restore_config && result.config_summary?.connection_changed) {
        onResetConnectionCache();
      }

      const summary = formatBackupSummaryMessage(result, false);
      try {
        await onRefreshStateAfterImport();
        setImportMsg({ text: summary, isError: false });
        onShowToast(summary, "ok");
      } catch (refreshErr) {
        const warnMsg = `${summary}；但刷新页面状态失败：${getErrorMessage(refreshErr)}，请手动刷新页面。`;
        setImportMsg({ text: warnMsg, isError: true });
        onShowToast(warnMsg, "warn");
      }
    } catch (err) {
      setImportMsg({ text: getErrorMessage(err), isError: true });
    } finally {
      backupBusyRef.current = false;
      setBackupBusy(false);
    }
  };

  return (
    <div className="page-scroll">
      <div className="page-container">
        <div className="page-header">
          <div>
            <h1 className="page-title">配置与备份</h1>
            <p className="page-subtitle">
              按范围导出本地配置或完整备份，并在导入前进行脱敏差异预览
            </p>
          </div>
          <span className="pill pill-neutral">仅配置 / 完整备份</span>
        </div>

        <div className="backup-columns">
          {/* Left Pane: Scoped Export */}
          <section className="panel-card" aria-label="导出 JSON">
            <div className="panel-card-head">
              <h2 className="panel-card-title">
                <Download size={15} />
                导出 JSON
              </h2>
              <span className="hint-text">请妥善保管敏感凭据</span>
            </div>

            <div className="panel-card-body stack-md">
              <label className="field">
                <span className="field-label">导出范围</span>
                <select
                  className="select"
                  aria-label="导出范围"
                  value={exportScope}
                  onChange={(e) => {
                    const nextScope: ExportScope = e.target.value === "all" ? "all" : "config";
                    setExportScope(nextScope);
                  }}
                >
                  <option value="config">仅连接与默认配置</option>
                  <option value="all">完整备份（配置 + 账号）</option>
                </select>
              </label>

              <label
                className={clsx("check-row", exportScope === "all" && "is-disabled")}
              >
                <input
                  type="checkbox"
                  className="checkbox-input"
                  checked={effectiveIncludeSecrets}
                  disabled={exportScope === "all"}
                  onChange={(e) => {
                    if (exportScope === "config") {
                      setConfigIncludeSecrets(e.target.checked);
                    }
                  }}
                />
                <span>包含管理员密钥 / Token（明文）</span>
              </label>

              <p className="hint-text" data-testid="backup-export-hint">
                {exportHintText}
              </p>

              {hasUnsavedConfig && (
                <div
                  className="unsaved-banner"
                  data-testid="backup-unsaved-hint"
                  role="status"
                >
                  当前配置表单有未保存修改，导出将使用最近一次已保存的本地配置。
                </div>
              )}

              {!storageBlocked && (
                <div className="actions-row">
                  <button
                    type="button"
                    className="btn btn-primary"
                    data-testid="backup-export-btn"
                    disabled={exportBusy}
                    onClick={() => void handleExport()}
                  >
                    <Download size={14} />
                    {exportBusy ? "导出中…" : exportButtonLabel}
                  </button>
                </div>
              )}

              {exportMsg && (
                <p
                  className={`inline-msg ${exportMsg.isError ? "err" : "ok"}`}
                  role="status"
                  style={{ margin: 0 }}
                >
                  {exportMsg.text}
                </p>
              )}
            </div>
          </section>

          {/* Right Pane: Previewable Import */}
          <section className="panel-card" aria-label="导入 JSON">
            <div className="panel-card-head">
              <h2 className="panel-card-title">
                <Upload size={15} />
                导入 JSON
              </h2>
              <span className="hint-text">支持拖拽、原生选择或文件输入</span>
            </div>

            <div className="panel-card-body">
              <div
                className={clsx("backup-dropzone", dragOver && "is-dragover")}
                onDragOver={(e) => {
                  e.preventDefault();
                  if (!backupBusyRef.current) setDragOver(true);
                }}
                onDragLeave={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                    setDragOver(false);
                  }
                }}
                onDrop={handleDrop}
              >
                <div className="backup-file-controls">
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={backupBusy}
                    onClick={() => void handleNativePick()}
                  >
                    <FolderOpen size={13} />
                    选择备份文件
                  </button>

                  <label
                    className={clsx("btn btn-ghost btn-sm", backupBusy && "is-disabled")}
                    style={{ cursor: backupBusy ? "not-allowed" : "pointer" }}
                  >
                    <FileJson size={13} />
                    <span>浏览本地 JSON</span>
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept=".json,application/json"
                      aria-label="备份或配置文件"
                      className="backup-file-hidden"
                      disabled={backupBusy}
                      onChange={handleFileInputChange}
                    />
                  </label>

                  {selectedSource && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-xs"
                      aria-label="清除已选文件"
                      disabled={backupBusy}
                      onClick={() => void handleSelectSource(null)}
                    >
                      <X size={12} />
                      清除
                    </button>
                  )}
                </div>

                <div className="backup-file-meta">
                  <span className="backup-file-name mono">
                    {selectedSource
                      ? selectedSource.name
                      : "拖放 .json 文件到此处，或点击上方按钮选择"}
                  </span>
                  {fileBadge && (
                    <span
                      className={`pill pill-${fileBadge.tone}`}
                      data-testid="backup-file-badge"
                    >
                      {fileBadge.text}
                    </span>
                  )}
                </div>
              </div>

              <div className="backup-options-stack">
                <label className="check-row">
                  <input
                    type="checkbox"
                    className="checkbox-input"
                    checked={restoreConfig}
                    onChange={(e) => {
                      setRestoreConfig(e.target.checked);
                      restoreConfigRef.current = e.target.checked;
                      clearPreviewState(true);
                    }}
                  />
                  <span>恢复连接与默认配置</span>
                </label>

                <label className={clsx("check-row is-sub", keepApiKeyDisabled && "is-disabled")}>
                  <input
                    type="checkbox"
                    className="checkbox-input"
                    checked={keepApiKey}
                    disabled={keepApiKeyDisabled}
                    onChange={(e) => {
                      setKeepApiKey(e.target.checked);
                      clearPreviewState(true);
                    }}
                  />
                  <span>导入文件密钥为空时保留本地现有密钥</span>
                </label>

                <label className={clsx("check-row", importAccountsDisabled && "is-disabled")}>
                  <input
                    type="checkbox"
                    className="checkbox-input"
                    checked={effectiveImportAccounts}
                    disabled={importAccountsDisabled}
                    onChange={(e) => {
                      setImportAccounts(e.target.checked);
                      clearPreviewState(true);
                    }}
                  />
                  <span>导入账号队列</span>
                </label>

                <label className="field">
                  <span className="field-label">重复邮箱策略</span>
                  <select
                    className="select"
                    aria-label="重复邮箱策略"
                    value={strategy}
                    disabled={strategyDisabled}
                    onChange={(e) => {
                      setStrategy(e.target.value as DuplicateStrategy);
                      clearPreviewState(true);
                    }}
                  >
                    <option value="skip">跳过重复邮箱</option>
                    <option value="overwrite">覆盖首个同邮箱条目</option>
                    <option value="keep_both">保留两份</option>
                  </select>
                </label>
              </div>

              <div className="actions-row mt-12">
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  data-testid="backup-preview-btn"
                  disabled={actionsLocked}
                  onClick={() => void handlePreview()}
                >
                  预览导入
                </button>

                {preparedPayload && previewReport && (
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    data-testid="backup-confirm-btn"
                    disabled={actionsLocked}
                    onClick={() => void handleConfirmImport()}
                  >
                    确认导入
                  </button>
                )}

                {importMsg && (
                  <span
                    className={`inline-msg ${importMsg.isError ? "err" : "ok"}`}
                    role="status"
                    data-testid="backup-msg"
                  >
                    {importMsg.text}
                  </span>
                )}
              </div>

              {previewReport && <BackupPreviewPanel report={previewReport} />}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
