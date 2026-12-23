import { useCallback, useEffect, useMemo, useState, type JSX } from "react";
import type { OAuthHelperApi } from "@shared/ipc";
import type { ExportScope, RecoverAction, SerializedAccount, StorageStatus } from "@shared/types";
import { copyToClipboard, getErrorMessage, getRuntimeApi } from "@renderer/api/client";
import { useAccountQueue } from "@renderer/hooks/useAccountQueue";
import { useConnection } from "@renderer/hooks/useConnection";
import { useDegradedTags } from "@renderer/hooks/useDegradedTags";
import { useJobActions } from "@renderer/hooks/useJobActions";
import { useJobState } from "@renderer/hooks/useJobState";
import { useToasts } from "@renderer/hooks/useToasts";
import { getAccountOutcome } from "@renderer/lib/format";
import { applyTheme, loadInitialTheme, type AppTheme } from "@renderer/lib/theme";
import { AccountEntryView } from "@renderer/components/AccountEntryView";
import { BackupView } from "@renderer/components/BackupView";
import { DeleteBannedDialog } from "@renderer/components/DeleteBannedDialog";
import { DesktopRuntimeNotice } from "@renderer/components/DesktopRuntimeNotice";
import { EditAccountModal } from "@renderer/components/EditAccountModal";
import { IntelligenceCheckView } from "@renderer/components/IntelligenceCheckView";
import { RemoteOnlyAccountsDialog } from "@renderer/components/RemoteOnlyAccountsDialog";
import { ResolveResultDialog } from "@renderer/components/ResolveResultDialog";
import { SettingsView } from "@renderer/components/SettingsView";
import { Sidebar } from "@renderer/components/Sidebar";
import { StorageRecoveryBanner } from "@renderer/components/StorageRecoveryBanner";
import { TitleBar, type NavView } from "@renderer/components/TitleBar";
import { ToastStack } from "@renderer/components/ToastStack";
import { WorkbenchView } from "@renderer/components/WorkbenchView";

const SUB2API_DATALIST_ID = "sub2api-accounts-datalist";

export interface AppProps {
  api?: OAuthHelperApi | null;
  initialView?: NavView;
}

export function App({ api, initialView = "workbench" }: AppProps): JSX.Element {
  const resolvedApi = api !== undefined ? api : getRuntimeApi();
  if (!resolvedApi) {
    return <DesktopRuntimeNotice />;
  }
  return <DesktopWorkbenchApp api={resolvedApi} initialView={initialView} />;
}

interface DesktopWorkbenchAppProps {
  api: OAuthHelperApi;
  initialView: NavView;
}

function DesktopWorkbenchApp({ api, initialView }: DesktopWorkbenchAppProps): JSX.Element {
  const [activeView, setActiveView] = useState<NavView>(initialView);
  const [theme, setTheme] = useState<AppTheme>(() => loadInitialTheme());

  const [storage, setStorage] = useState<StorageStatus | null>(null);
  const storageBlocked = Boolean(storage?.load_error);
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [storageBusy, setStorageBusy] = useState(false);
  const [storageMsg, setStorageMsg] = useState<{ text: string; isError: boolean } | null>(null);

  // Backup shortcut navigation state
  const [backupInitialScope, setBackupInitialScope] = useState<ExportScope>("config");
  const [backupScopeVersion, setBackupScopeVersion] = useState(0);

  // Modals
  const [editingAccount, setEditingAccount] = useState<SerializedAccount | null>(null);
  const [resolvingAccount, setResolvingAccount] = useState<SerializedAccount | null>(null);

  const { toasts, showToast } = useToasts();
  const {
    savedConfig, settings, sub2apiAccounts, connectionPill, hydrateConfig, setConfigMsg, resetConnectionCache, remote,
  } = useConnection({ api, active: activeView === "workbench", storageBlocked, showToast });
  const { proxies, hasUnsavedChanges } = settings;
  const {
    remoteSync, remoteFilter, setRemoteFilter, remoteOnlyDialogOpen, setRemoteOnlyDialogOpen,
    autoSyncEnabled, canSync, setAutoSyncEnabled, clearRemoteSync, markRemoteSyncStale, onAccountsChanged,
  } = remote;
  const degradedTags = useDegradedTags(remoteSync.baseUrl, showToast);
  const state = useJobState({
    api, showToast, markRemoteSyncStale, onAccountsChanged, hydrateConfig, setConfigMsg, setStorage, setSelectedIds,
  });
  const { meta, accounts, job, logEvents, logResetToken, elapsedSeconds, attentionCount, refreshState } = state;
  const { controls, setJobMsg, handleResolveResult } = useJobActions({
    api, state, selectedIds, markRemoteSyncStale, showToast,
  });
  const {
    queue, handleCreateAccount, handleBatchCreate, handleUpdateAccount,
    deleteBannedDialog, setDeleteBannedDialog, handleConfirmDeleteBanned,
  } = useAccountQueue({
    api, state, storageBlocked, showToast, markRemoteSyncStale, setJobMsg, selectedIds, setSelectedIds,
  });

  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  // Storage recovery
  const handleRecoverStorage = useCallback(
    async (action: RecoverAction) => {
      if (storageBusy) return;
      if (
        action === "reset" &&
        !window.confirm("重置将启用空配置和空账号列表，原状态文件将归档。继续吗？")
      ) {
        return;
      }
      setStorageBusy(true);
      setStorageMsg({ text: "正在恢复本地状态…", isError: false });
      try {
        const res = await api.recoverStorage({ action });
        clearRemoteSync();
        await refreshState(true);
        setStorageMsg(null);
        showToast(
          res.archived_file
            ? `已恢复，原文件已归档为 ${res.archived_file}`
            : "已恢复本地状态",
          "ok",
        );
      } catch (err) {
        setStorageMsg({ text: getErrorMessage(err), isError: true });
      } finally {
        setStorageBusy(false);
      }
    },
    [api, clearRemoteSync, refreshState, showToast, storageBusy],
  );

  // Clipboard & TOTP helpers
  const handleCopyText = useCallback(
    async (text: string, label: string) => {
      if (!text) return;
      try {
        await copyToClipboard(api, text);
        showToast(`已复制${label}`, "ok");
      } catch (err) {
        showToast(getErrorMessage(err, "复制失败，请检查剪贴板权限"), "err");
      }
    },
    [api, showToast],
  );

  const handleCopyTotp = useCallback(
    async (entryId: string) => {
      if (!entryId) return;
      try {
        const fresh = await api.getAccountTotp(entryId);
        await copyToClipboard(api, fresh.code);
        showToast("已复制 2FA 验证码", "ok");
      } catch (err) {
        showToast(getErrorMessage(err), "err");
      }
    },
    [api, showToast],
  );

  const handleCopyLogs = useCallback(() => {
    const text = logEvents
      .map((ev) => (ev.time ? `[${ev.time}] ${ev.message}` : ev.message))
      .join("\n");
    if (!text) {
      showToast("暂无运行日志", "warn");
      return;
    }
    void handleCopyText(text, "运行日志");
  }, [handleCopyText, logEvents, showToast]);

  const handleRevealDataDir = useCallback(async () => {
    try {
      await api.revealDataDir();
    } catch (err) {
      showToast(getErrorMessage(err), "err");
    }
  }, [api, showToast]);

  const handleOpenConfigBackup = useCallback(() => {
    setBackupInitialScope("config");
    setBackupScopeVersion((v) => v + 1);
    setActiveView("backup");
  }, []);

  const latestResolvingAccount = useMemo(
    () =>
      resolvingAccount
        ? (accounts.find((item) => item.id === resolvingAccount.id) ?? resolvingAccount)
        : null,
    [resolvingAccount, accounts],
  );

  const resolvingResult = useMemo(() => {
    if (!latestResolvingAccount) return null;
    return getAccountOutcome(latestResolvingAccount, job).result;
  }, [latestResolvingAccount, job]);

  return (
    <div className="app-shell">
      <TitleBar
        meta={meta}
        activeView={activeView}
        connectionState={connectionPill}
        job={job}
        theme={theme}
        onNavigate={setActiveView}
        onToggleTheme={() => setTheme((prev) => (prev === "dark" ? "light" : "dark"))}
        onRevealDataDir={() => void handleRevealDataDir()}
      />

      <div className="app-body">
        <Sidebar
          activeView={activeView}
          accountsCount={accounts.length}
          attentionCount={attentionCount}
          jobRunning={Boolean(job?.running)}
          hasUnsavedConfig={hasUnsavedChanges}
          meta={meta}
          onNavigate={setActiveView}
          onRevealDataDir={() => void handleRevealDataDir()}
        />

        <main className="main-stage">
          <StorageRecoveryBanner
            storage={storage}
            busy={storageBusy}
            message={storageMsg}
            onRecover={(action) => void handleRecoverStorage(action)}
          />

          {activeView === "workbench" && (
            <WorkbenchView
              accounts={accounts}
              job={job}
              logEvents={logEvents}
              logResetToken={logResetToken}
              storageBlocked={storageBlocked}
              elapsedSeconds={elapsedSeconds}
              searchQuery={searchQuery}
              remoteSync={remoteSync}
              degradedIds={degradedTags.ids}
              remoteFilter={remoteFilter}
              {...queue}
              {...controls}
              onSearchChange={setSearchQuery}
              onRemoteFilterChange={setRemoteFilter}
              autoSyncEnabled={canSync && autoSyncEnabled}
              onToggleAutoSync={canSync ? () => setAutoSyncEnabled((enabled) => !enabled) : undefined}
              onSyncRemoteAccounts={() => void remote.load("manual")}
              onOpenRemoteOnlyDialog={() => setRemoteOnlyDialogOpen(true)}
              onOpenSettings={() => setActiveView("settings")}
              onOpenEntry={() => setActiveView("entry")}
              onOpenEdit={setEditingAccount}
              onCopyTotp={(id) => void handleCopyTotp(id)}
              onOpenResolve={setResolvingAccount}
              onCopyText={(text, label) => void handleCopyText(text, label)}
              onCopyLogs={handleCopyLogs}
            />
          )}

          {activeView === "entry" && (
            <AccountEntryView
              proxies={proxies}
              datalistId={SUB2API_DATALIST_ID}
              storageBlocked={storageBlocked}
              onBackToWorkbench={() => setActiveView("workbench")}
              onCreateAccount={handleCreateAccount}
              onPreviewBatch={(payload) => api.previewBatchAccounts(payload)}
              onBatchCreate={handleBatchCreate}
            />
          )}

          {(activeView === "check" || remoteSync.computation) && (
            <IntelligenceCheckView
              key={remoteSync.baseUrl}
              active={activeView === "check"}
              remoteSync={remoteSync}
              tags={degradedTags}
              canSync={canSync}
              autoSyncEnabled={autoSyncEnabled}
              onSync={remote.load}
              onOpenSettings={() => setActiveView("settings")}
              onLoadModels={api.listCheckModels}
              onRun={api.runIntelligenceCheck}
              onCancel={api.cancelIntelligenceCheck}
              onCopyText={handleCopyText}
            />
          )}

          {activeView === "settings" && (
            <SettingsView
              {...settings}
              onOpenConfigBackup={handleOpenConfigBackup}
            />
          )}

          {activeView === "backup" && (
            <BackupView
              initialExportScope={backupInitialScope}
              exportScopeVersion={backupScopeVersion}
              hasUnsavedConfig={hasUnsavedChanges}
              storageBlocked={storageBlocked}
              jobRunning={Boolean(job?.running)}
              onExportDialog={(scope, includeSecrets) =>
                api.exportStorageDialog({ scope, include_secrets: includeSecrets })
              }
              onPickBackupFile={() => api.pickBackupFile()}
              onImportStorage={(payload) => api.importStorage(payload)}
              onResetConnectionCache={resetConnectionCache}
              onRefreshStateAfterImport={() => refreshState(true)}
              onShowToast={showToast}
            />
          )}
        </main>
      </div>

      {/* Shared Sub2API Accounts Datalist */}
      <datalist id={SUB2API_DATALIST_ID}>
        {sub2apiAccounts.map((acct) => {
          const label = `${acct.name || ""} ${acct.email || ""}`.trim();
          return (
            <option key={acct.id} value={String(acct.id)}>
              {label}
            </option>
          );
        })}
      </datalist>

      {/* Modals */}
      <EditAccountModal
        account={editingAccount}
        proxies={proxies}
        datalistId={SUB2API_DATALIST_ID}
        onClose={() => setEditingAccount(null)}
        onSave={handleUpdateAccount}
      />

      <ResolveResultDialog
        account={latestResolvingAccount}
        result={resolvingResult}
        initialMessage={
          latestResolvingAccount ? controls.reconcileMessages.get(latestResolvingAccount.id) ?? "" : ""
        }
        onClose={() => setResolvingAccount(null)}
        onResolve={handleResolveResult}
      />

      <DeleteBannedDialog
        dialog={deleteBannedDialog}
        savedConfig={savedConfig}
        onClose={() => setDeleteBannedDialog(null)}
        onConfirm={handleConfirmDeleteBanned}
      />

      <RemoteOnlyAccountsDialog
        open={remoteOnlyDialogOpen && Boolean(remoteSync.computation)}
        baseUrl={remoteSync.baseUrl}
        syncedAt={remoteSync.syncedAt}
        items={remoteSync.computation?.remoteOnly ?? []}
        degradedIds={degradedTags.ids}
        onClose={() => setRemoteOnlyDialogOpen(false)}
        onCopyText={(text, label) => void handleCopyText(text, label)}
      />

      <ToastStack toasts={toasts} />
    </div>
  );
}
