import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from "react";
import {
  hasUnsavedConfigChanges,
  normalizeBaseUrl,
  uniquePositiveIds,
} from "@shared/backupInspect";
import type { OAuthHelperApi } from "@shared/ipc";
import {
  DEFAULT_CONFIG,
  type AccountCreateRequest,
  type AccountUpdateRequest,
  type AppMeta,
  type BatchCreateResponse,
  type BatchImportRequest,
  type BatchPreviewResponse,
  type ConfigResponse,
  type DeleteBannedResponse,
  type ExportScope,
  type JobControlAction,
  type JobLogEvent,
  type JobStatus,
  type RecoverAction,
  type RemoteGroup,
  type RemoteOpenAIAccount,
  type RemoteProxy,
  type ResolveAction,
  type ResultAction,
  type SerializedAccount,
  type StorageStatus,
  type Sub2APIConfig,
  type Sub2APIResource,
} from "@shared/types";
import {
  copyToClipboard,
  getErrorMessage,
  getErrorStatus,
  getRuntimeApi,
} from "@renderer/api/client";
import {
  normalizeConfigResponse,
  parseGroupIdsRaw,
  parseNonNegativeSafeInt,
  toConfigPayload,
} from "@renderer/lib/config";
import { getAccountOutcome, getJobStepInfo } from "@renderer/lib/format";
import {
  computeRemoteAccountSync,
  createInitialRemoteSyncState,
  formatLocalNow,
  type RemoteStatusFilter,
  type RemoteSyncSessionState,
} from "@renderer/lib/remoteSync";
import { applyTheme, loadInitialTheme, type AppTheme } from "@renderer/lib/theme";
import { AccountEntryView } from "@renderer/components/AccountEntryView";
import type { AccountStatusFilter } from "@renderer/components/AccountQueue";
import { BackupView } from "@renderer/components/BackupView";
import {
  buildDeleteBannedSummary,
  DeleteBannedDialog,
  type DeleteBannedDialogState,
} from "@renderer/components/DeleteBannedDialog";
import { DesktopRuntimeNotice } from "@renderer/components/DesktopRuntimeNotice";
import { EditAccountModal } from "@renderer/components/EditAccountModal";
import { RemoteOnlyAccountsDialog } from "@renderer/components/RemoteOnlyAccountsDialog";
import { ResolveResultDialog } from "@renderer/components/ResolveResultDialog";
import { SettingsView, type ConnectionResultsMap } from "@renderer/components/SettingsView";
import { Sidebar } from "@renderer/components/Sidebar";
import { StorageRecoveryBanner } from "@renderer/components/StorageRecoveryBanner";
import { TitleBar, type ConnectionPillState, type NavView } from "@renderer/components/TitleBar";
import { ToastStack, type ToastItem, type ToastTone } from "@renderer/components/ToastStack";
import { WorkbenchView } from "@renderer/components/WorkbenchView";

const SUB2API_DATALIST_ID = "sub2api-accounts-datalist";
const MAX_LOG_EVENTS = 1000;

function getConnectionSignature(
  cfg: Pick<Sub2APIConfig, "base_url" | "auth_mode" | "api_key"> | null | undefined,
): string {
  if (!cfg) return "";
  return JSON.stringify({
    base_url: normalizeBaseUrl(cfg.base_url),
    auth_mode: cfg.auth_mode === "bearer" ? "bearer" : "api_key",
    api_key: cfg.api_key.trim(),
  });
}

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

  // Persistent app data from main process
  const [meta, setMeta] = useState<AppMeta | null>(null);
  const [storage, setStorage] = useState<StorageStatus | null>(null);
  const [savedConfig, setSavedConfig] = useState<ConfigResponse | null>(null);
  const savedConfigRef = useRef<ConfigResponse | null>(null);
  const [draftConfig, setDraftConfig] = useState<Sub2APIConfig>(DEFAULT_CONFIG);
  const draftConfigRef = useRef<Sub2APIConfig>(DEFAULT_CONFIG);
  draftConfigRef.current = draftConfig;
  const [concurrencyRaw, setConcurrencyRaw] = useState(
    String(DEFAULT_CONFIG.default_concurrency),
  );
  const [priorityRaw, setPriorityRaw] = useState(String(DEFAULT_CONFIG.default_priority));
  const [groupIdsRaw, setGroupIdsRaw] = useState("");
  const [accounts, setAccounts] = useState<SerializedAccount[]>([]);
  const [job, setJob] = useState<JobStatus | null>(null);

  // Real-time log accumulation
  const [logEvents, setLogEvents] = useState<JobLogEvent[]>([]);
  const [logResetToken, setLogResetToken] = useState(0);
  const lastRunIdRef = useRef<string | undefined>(undefined);
  const droppedLogBeforeIdRef = useRef(0);
  const seenLogIdsRef = useRef<Set<number>>(new Set());
  const logEventsRef = useRef<JobLogEvent[]>([]);

  // 1-second local countdown offset
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const elapsedSecondsRef = useRef(0);
  elapsedSecondsRef.current = elapsedSeconds;

  // Refs for async serialization, monotonic snapshot epoch, & ticker checks
  const accountsRef = useRef<SerializedAccount[]>(accounts);
  accountsRef.current = accounts;
  const jobRef = useRef<JobStatus | null>(job);
  jobRef.current = job;
  const jobSyncRef = useRef<Promise<unknown>>(Promise.resolve());
  const snapshotEpochRef = useRef(0);
  const totpRefreshingRef = useRef(false);

  // Sub2API connection cache
  const [groups, setGroups] = useState<RemoteGroup[]>([]);
  const [proxies, setProxies] = useState<RemoteProxy[]>([]);
  const [sub2apiAccounts, setSub2apiAccounts] = useState<RemoteOpenAIAccount[]>([]);
  const [connectionResults, setConnectionResults] = useState<ConnectionResultsMap>({});
  const [connectionPill, setConnectionPill] = useState<ConnectionPillState>("idle");
  const testedConfigSigRef = useRef("");
  const connectionResultsRef = useRef<ConnectionResultsMap>({});

  // Session-only remote OpenAI OAuth status sync state
  const [remoteSync, setRemoteSync] = useState<RemoteSyncSessionState>(() =>
    createInitialRemoteSyncState(),
  );
  const remoteSyncRef = useRef<RemoteSyncSessionState>(remoteSync);
  const remoteSyncRequestIdRef = useRef(0);
  const [remoteFilter, setRemoteFilter] = useState<RemoteStatusFilter>("all");
  const [remoteOnlyDialogOpen, setRemoteOnlyDialogOpen] = useState(false);

  // Queue state
  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<AccountStatusFilter>("all");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [reconcileMessages, setReconcileMessages] = useState<Map<string, string>>(
    () => new Map(),
  );
  const [busyResultIds, setBusyResultIds] = useState<Set<string>>(() => new Set());

  // Inline messages & busy flags
  const [jobMsg, setJobMsg] = useState<{ text: string; isError: boolean } | null>(null);
  const [busyControl, setBusyControl] = useState<string | null>(null);
  const busyControlRef = useRef<string | null>(null);
  const [savingConfig, setSavingConfig] = useState(false);
  const [testingConnection, setTestingConnection] = useState(false);
  const testingConnectionRef = useRef(false);
  const [configMsg, setConfigMsg] = useState<{ text: string; isError: boolean } | null>(null);
  const [storageBusy, setStorageBusy] = useState(false);
  const [storageMsg, setStorageMsg] = useState<{ text: string; isError: boolean } | null>(null);

  // Backup shortcut navigation state
  const [backupInitialScope, setBackupInitialScope] = useState<ExportScope>("config");
  const [backupScopeVersion, setBackupScopeVersion] = useState(0);

  // Modals
  const [editingAccount, setEditingAccount] = useState<SerializedAccount | null>(null);
  const [resolvingAccount, setResolvingAccount] = useState<SerializedAccount | null>(null);
  const [deleteBannedDialog, setDeleteBannedDialog] = useState<DeleteBannedDialogState | null>(
    null,
  );

  // Toasts
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastIdRef = useRef(0);
  const toastTimersRef = useRef<Map<number, ReturnType<typeof setTimeout>>>(new Map());

  const showToast = useCallback((message: string, tone: ToastTone = "ok") => {
    if (!message) return;
    const id = ++toastIdRef.current;
    setToasts((prev) => [...prev.slice(-4), { id, message, tone }]);
    const timer = setTimeout(() => {
      toastTimersRef.current.delete(id);
      setToasts((prev) => prev.filter((item) => item.id !== id));
    }, 2800);
    toastTimersRef.current.set(id, timer);
  }, []);

  useEffect(() => {
    const timers = toastTimersRef.current;
    return () => {
      for (const timer of timers.values()) {
        clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  const updateRemoteSync = useCallback((next: RemoteSyncSessionState) => {
    remoteSyncRef.current = next;
    setRemoteSync(next);
  }, []);

  const clearRemoteSync = useCallback(() => {
    remoteSyncRequestIdRef.current += 1;
    updateRemoteSync(createInitialRemoteSyncState());
    setRemoteFilter("all");
    setRemoteOnlyDialogOpen(false);
  }, [updateRemoteSync]);

  const markRemoteSyncStale = useCallback(() => {
    const current = remoteSyncRef.current;
    if (current.status === "ready" && !current.stale) {
      updateRemoteSync({ ...current, stale: true });
    }
  }, [updateRemoteSync]);

  const applyJobAndAccounts = useCallback(
    (payload: {
      job?: JobStatus | null;
      accounts?: SerializedAccount[];
      storage?: StorageStatus;
    }) => {
      if (payload.storage !== undefined) {
        setStorage(payload.storage);
      }
      if (Array.isArray(payload.accounts) || payload.job !== undefined) {
        snapshotEpochRef.current += 1;
      }
      if (Array.isArray(payload.accounts)) {
        setAccounts(payload.accounts);
        accountsRef.current = payload.accounts;
      }
      setElapsedSeconds(0);
      elapsedSecondsRef.current = 0;

      if (payload.job === undefined) return;

      const prevJob = jobRef.current;
      const nextJob = payload.job;
      jobRef.current = nextJob;
      setJob(nextJob);

      if (prevJob?.running && nextJob && !nextJob.running) {
        markRemoteSyncStale();
        const tone: ToastTone =
          nextJob.step === "done" ? "ok" : nextJob.step === "error" ? "err" : "warn";
        showToast(getJobStepInfo(nextJob.step).label || "批次结束", tone);
      }

      if (!nextJob) return;

      const incomingEvents = Array.isArray(nextJob.events) ? nextJob.events : [];
      const isReset =
        lastRunIdRef.current !== nextJob.run_id || Boolean(nextJob.logs_reset);

      if (isReset) {
        const seen = new Set<number>();
        const deduped: JobLogEvent[] = [];
        for (const ev of incomingEvents) {
          if (!seen.has(ev.id)) {
            seen.add(ev.id);
            deduped.push(ev);
          }
        }
        const droppedCount = Math.max(0, deduped.length - MAX_LOG_EVENTS);
        droppedLogBeforeIdRef.current =
          droppedCount > 0 ? deduped[droppedCount - 1].id : 0;
        const trimmed = deduped.slice(-MAX_LOG_EVENTS);
        seenLogIdsRef.current = new Set(trimmed.map((ev) => ev.id));
        logEventsRef.current = trimmed;
        setLogEvents(trimmed);
        setLogResetToken((v) => v + 1);
        lastRunIdRef.current = nextJob.run_id;
      } else if (incomingEvents.length > 0) {
        const added = incomingEvents.filter(
          (ev) => !seenLogIdsRef.current.has(ev.id) && ev.id > droppedLogBeforeIdRef.current,
        );
        if (added.length > 0) {
          const combined = [...logEventsRef.current, ...added];
          const droppedCount = Math.max(0, combined.length - MAX_LOG_EVENTS);
          if (droppedCount > 0) {
            droppedLogBeforeIdRef.current = Math.max(
              droppedLogBeforeIdRef.current,
              combined[droppedCount - 1].id,
            );
          }
          const merged = combined.slice(-MAX_LOG_EVENTS);
          seenLogIdsRef.current = new Set(merged.map((ev) => ev.id));
          logEventsRef.current = merged;
          setLogEvents(merged);
        }
      }
    },
    [markRemoteSyncStale, showToast],
  );

  const runSerialized = useCallback(<T,>(operation: () => Promise<T>): Promise<T> => {
    const request = jobSyncRef.current.then(operation);
    jobSyncRef.current = request.catch(() => {});
    return request;
  }, []);

  const hydrateConfig = useCallback(
    (cfg: ConfigResponse | null | undefined) => {
      if (!cfg) return;
      const normalized = normalizeConfigResponse(cfg);
      const prevSavedSig = getConnectionSignature(savedConfigRef.current);
      const nextSig = getConnectionSignature(normalized);
      savedConfigRef.current = normalized;
      if (
        (remoteSyncRef.current.connSig && remoteSyncRef.current.connSig !== nextSig) ||
        (prevSavedSig && prevSavedSig !== nextSig && remoteSyncRef.current.status !== "idle")
      ) {
        clearRemoteSync();
      }
      if (prevSavedSig && prevSavedSig !== nextSig && testedConfigSigRef.current !== nextSig) {
        setSub2apiAccounts([]);
      }
      setSavedConfig(normalized);
      const nextDraft: Sub2APIConfig = {
        base_url: normalized.base_url,
        auth_mode: normalized.auth_mode,
        api_key: normalized.api_key,
        default_group_ids: normalized.default_group_ids,
        default_proxy_id: normalized.default_proxy_id,
        default_concurrency: normalized.default_concurrency,
        default_priority: normalized.default_priority,
        enable_schedulable_after_reauth: normalized.enable_schedulable_after_reauth,
        auto_fill_credentials: normalized.auto_fill_credentials,
        auto_confirm_workspace_consent: normalized.auto_confirm_workspace_consent,
        headless_login: normalized.headless_login,
        local_browser_proxy: normalized.local_browser_proxy,
      };
      draftConfigRef.current = nextDraft;
      setDraftConfig(nextDraft);
      setConcurrencyRaw(String(normalized.default_concurrency));
      setPriorityRaw(String(normalized.default_priority));
      setGroupIdsRaw(normalized.default_group_ids.join(","));
    },
    [clearRemoteSync],
  );

  const refreshState = useCallback(
    async (updateConfigDraft: boolean): Promise<void> => {
      await runSerialized(async () => {
        const epoch = snapshotEpochRef.current;
        const data = await api.getState();
        setMeta(data.meta ?? null);
        const isStale = snapshotEpochRef.current !== epoch;
        if (isStale) {
          if (data.storage !== undefined) {
            setStorage(data.storage);
          }
        } else {
          applyJobAndAccounts({
            storage: data.storage,
            accounts: data.accounts,
            job: data.job,
          });
        }
        if (updateConfigDraft) {
          hydrateConfig(data.config);
          const sourceAccounts = isStale ? accountsRef.current : (data.accounts || []);
          const validIds = new Set(sourceAccounts.map((item) => item.id));
          setSelectedIds((prev) => {
            let changed = false;
            const next = new Set<string>();
            for (const id of prev) {
              if (validIds.has(id)) next.add(id);
              else changed = true;
            }
            return changed ? next : prev;
          });
        }
      });
    },
    [api, runSerialized, applyJobAndAccounts, hydrateConfig],
  );

  const refreshRunningJobSnapshot = useCallback(async (): Promise<void> => {
    await runSerialized(async () => {
      const epoch = snapshotEpochRef.current;
      const snap = await api.getJobStatus();
      if (snapshotEpochRef.current !== epoch) return;
      applyJobAndAccounts({
        job: snap.job,
        accounts: snap.accounts,
      });
    });
  }, [api, runSerialized, applyJobAndAccounts]);

  // Initial mount fetch + IPC job snapshot subscription
  useEffect(() => {
    let active = true;
    const unsubscribe = api.onJobSnapshot((snapshot) => {
      if (!active) return;
      applyJobAndAccounts({
        job: snapshot.job,
        accounts: snapshot.accounts,
      });
    });

    void refreshState(true).catch((err) => {
      if (!active) return;
      setConfigMsg({ text: `初始化加载失败: ${getErrorMessage(err)}`, isError: true });
    });

    return () => {
      active = false;
      unsubscribe();
    };
  }, [api, applyJobAndAccounts, refreshState]);

  // Local 1-second ticker for TOTP & wait countdowns without touching form inputs
  useEffect(() => {
    const timer = setInterval(() => {
      const currentAccounts = accountsRef.current;
      const currentJob = jobRef.current;
      const hasAnyTotp =
        currentAccounts.some((a) => Boolean(a.totp_preview)) ||
        Boolean(currentJob?.helper?.totp);
      const needsTick = hasAnyTotp || Boolean(currentJob?.running);
      if (!needsTick) return;

      const nextElapsed = elapsedSecondsRef.current + 1;
      elapsedSecondsRef.current = nextElapsed;
      setElapsedSeconds(nextElapsed);

      const accountsNeedRefresh = currentAccounts.some(
        (a) => a.totp_preview && a.totp_preview.remaining - nextElapsed <= 0,
      );
      const helperNeedsRefresh = Boolean(
        currentJob?.helper?.totp && currentJob.helper.totp.remaining - nextElapsed <= 0,
      );
      if ((accountsNeedRefresh || helperNeedsRefresh) && !totpRefreshingRef.current) {
        totpRefreshingRef.current = true;
        const refreshPromise = currentJob?.running
          ? refreshRunningJobSnapshot()
          : refreshState(false);
        void refreshPromise
          .catch(() => {})
          .finally(() => {
            totpRefreshingRef.current = false;
          });
      }
    }, 1000);

    return () => clearInterval(timer);
  }, [refreshRunningJobSnapshot, refreshState]);

  const hasUnsavedChanges = useMemo(() => {
    if (!savedConfig) return false;
    const parsedConc = parseNonNegativeSafeInt(concurrencyRaw, 1000);
    const parsedPrio = parseNonNegativeSafeInt(priorityRaw, 10000);
    if (!parsedConc.ok || !parsedPrio.ok) return true;
    return hasUnsavedConfigChanges(savedConfig, toConfigPayload(draftConfig));
  }, [savedConfig, draftConfig, concurrencyRaw, priorityRaw]);

  const savedConnSig = useMemo(
    () => getConnectionSignature(savedConfig),
    [savedConfig],
  );

  const remoteSyncComputation = useMemo(() => {
    const hasReadySnapshot =
      remoteSync.status === "ready" ||
      (remoteSync.status === "syncing" &&
        remoteSync.syncedAt !== null &&
        Boolean(savedConnSig) &&
        remoteSync.connSig === savedConnSig);
    if (!hasReadySnapshot) return null;
    return computeRemoteAccountSync(accounts, remoteSync.accounts);
  }, [accounts, remoteSync, savedConnSig]);

  useEffect(() => {
    if (
      remoteFilter === "conflict" &&
      remoteSyncComputation &&
      remoteSyncComputation.summary.conflictCount === 0
    ) {
      setRemoteFilter("all");
    }
  }, [remoteFilter, remoteSyncComputation]);

  const storageBlocked = Boolean(storage?.load_error);

  const attentionCount = useMemo(() => {
    let count = 0;
    for (const entry of accounts) {
      const { pending, result, status } = getAccountOutcome(entry, job);
      if (
        Boolean(pending) ||
        status === "reconcile_required" ||
        (result?.stage === "written" && result.scheduling === "pending")
      ) {
        count++;
      }
    }
    return count;
  }, [accounts, job]);

  // Config draft handlers
  const handleDraftChange = useCallback((patch: Partial<Sub2APIConfig>) => {
    const nextDraft = { ...draftConfigRef.current, ...patch };
    draftConfigRef.current = nextDraft;
    setDraftConfig(nextDraft);
  }, []);

  const handleConcurrencyRawChange = useCallback((raw: string) => {
    setConcurrencyRaw(raw);
    const parsed = parseNonNegativeSafeInt(raw, 1000);
    if (parsed.ok) {
      const nextDraft = { ...draftConfigRef.current, default_concurrency: parsed.value };
      draftConfigRef.current = nextDraft;
      setDraftConfig(nextDraft);
    }
  }, []);

  const handlePriorityRawChange = useCallback((raw: string) => {
    setPriorityRaw(raw);
    const parsed = parseNonNegativeSafeInt(raw, 10000);
    if (parsed.ok) {
      const nextDraft = { ...draftConfigRef.current, default_priority: parsed.value };
      draftConfigRef.current = nextDraft;
      setDraftConfig(nextDraft);
    }
  }, []);

  const handleGroupIdsRawChange = useCallback((raw: string) => {
    setGroupIdsRaw(raw);
    const parsed = parseGroupIdsRaw(raw);
    const nextDraft = { ...draftConfigRef.current, default_group_ids: parsed };
    draftConfigRef.current = nextDraft;
    setDraftConfig(nextDraft);
  }, []);

  const handleToggleGroupChip = useCallback((groupId: number) => {
    const currentIds = draftConfigRef.current.default_group_ids;
    const exists = currentIds.includes(groupId);
    const nextIds = exists
      ? currentIds.filter((id) => id !== groupId)
      : uniquePositiveIds([...currentIds, groupId]);
    const nextDraft = { ...draftConfigRef.current, default_group_ids: nextIds };
    draftConfigRef.current = nextDraft;
    setDraftConfig(nextDraft);
    setGroupIdsRaw(nextIds.join(","));
  }, []);

  const handleSaveConfig = useCallback(async () => {
    if (savingConfig || storageBlocked) return;
    setConfigMsg(null);
    const parsedConc = parseNonNegativeSafeInt(concurrencyRaw, 1000);
    if (!parsedConc.ok) {
      setConfigMsg({ text: "默认并发必须为 0 到 1000 之间的整数。", isError: true });
      return;
    }
    const parsedPrio = parseNonNegativeSafeInt(priorityRaw, 10000);
    if (!parsedPrio.ok) {
      setConfigMsg({ text: "默认优先级必须为 0 到 10000 之间的整数。", isError: true });
      return;
    }
    setSavingConfig(true);
    try {
      const prevSavedSig = getConnectionSignature(savedConfigRef.current);
      const payload = toConfigPayload({
        ...draftConfig,
        default_concurrency: parsedConc.value,
        default_priority: parsedPrio.value,
      });
      const res = await api.updateConfig(payload);
      hydrateConfig(res.config);
      const nextSaved = savedConfigRef.current;
      const nextSavedSig = getConnectionSignature(nextSaved);
      if (
        nextSavedSig !== prevSavedSig &&
        testedConfigSigRef.current === nextSavedSig &&
        connectionResultsRef.current.openai_accounts?.ok &&
        nextSaved?.base_url?.trim() &&
        nextSaved.has_api_key
      ) {
        remoteSyncRequestIdRef.current += 1;
        updateRemoteSync({
          status: "ready",
          baseUrl: normalizeBaseUrl(nextSaved.base_url) || nextSaved.base_url.trim(),
          connSig: nextSavedSig,
          syncedAt: formatLocalNow(),
          accounts: connectionResultsRef.current.openai_accounts.items,
          error: "",
          stale: false,
        });
      }
      setConfigMsg({ text: "配置已保存", isError: false });
      showToast("中转站配置已保存", "ok");
    } catch (err) {
      const msg = getErrorMessage(err);
      setConfigMsg({ text: msg, isError: true });
      showToast(msg, "err");
    } finally {
      setSavingConfig(false);
    }
  }, [
    api,
    concurrencyRaw,
    draftConfig,
    hydrateConfig,
    priorityRaw,
    savingConfig,
    showToast,
    storageBlocked,
    updateRemoteSync,
  ]);

  const resetConnectionCache = useCallback(() => {
    connectionResultsRef.current = {};
    testedConfigSigRef.current = "";
    setConnectionResults({});
    setGroups([]);
    setProxies([]);
    setSub2apiAccounts([]);
    setConnectionPill("idle");
    clearRemoteSync();
  }, [clearRemoteSync]);

  const handleSyncRemoteAccounts = useCallback(async () => {
    if (remoteSyncRef.current.status === "syncing" || storageBlocked) return;
    const currentSaved = savedConfigRef.current;
    if (!currentSaved?.base_url?.trim() || !currentSaved.has_api_key) {
      const msg = "请先在「连接与策略」填写并保存 Sub2API 地址与管理员密钥 / Token";
      updateRemoteSync({
        status: "error",
        baseUrl: "",
        connSig: "",
        syncedAt: null,
        accounts: [],
        error: msg,
        stale: false,
      });
      showToast(msg, "err");
      return;
    }

    const connSig = getConnectionSignature(currentSaved);
    const reqId = ++remoteSyncRequestIdRef.current;
    const prev = remoteSyncRef.current;
    const canPreservePrev = prev.status === "ready" && prev.connSig === connSig;

    updateRemoteSync({
      status: "syncing",
      baseUrl: canPreservePrev ? prev.baseUrl : normalizeBaseUrl(currentSaved.base_url),
      connSig,
      syncedAt: canPreservePrev ? prev.syncedAt : null,
      accounts: canPreservePrev ? prev.accounts : [],
      error: "",
      stale: canPreservePrev ? prev.stale : false,
    });

    try {
      const res = await api.syncRemoteOpenAIAccounts();
      if (
        remoteSyncRequestIdRef.current !== reqId ||
        getConnectionSignature(savedConfigRef.current) !== connSig
      ) {
        return;
      }
      updateRemoteSync({
        status: "ready",
        baseUrl: res.base_url || normalizeBaseUrl(currentSaved.base_url),
        connSig,
        syncedAt: res.synced_at,
        accounts: res.accounts,
        error: "",
        stale: false,
      });
      if (getConnectionSignature(draftConfigRef.current) === connSig) {
        setSub2apiAccounts(res.accounts);
      }
      const comp = computeRemoteAccountSync(accountsRef.current, res.accounts);
      const extra =
        comp.summary.needsLoginCount > 0
          ? `（待登入/异常 ${comp.summary.needsLoginCount} 个）`
          : "";
      showToast(`已同步中转站 ${res.accounts.length} 个 OpenAI OAuth 账号${extra}`, "ok");
    } catch (err) {
      if (remoteSyncRequestIdRef.current !== reqId) return;
      const msg = getErrorMessage(err);
      if (prev.status === "ready" && prev.connSig === connSig) {
        updateRemoteSync({
          ...prev,
          status: "ready",
          error: msg,
        });
      } else {
        updateRemoteSync({
          status: "error",
          baseUrl: normalizeBaseUrl(currentSaved.base_url),
          connSig,
          syncedAt: null,
          accounts: [],
          error: msg,
          stale: false,
        });
      }
      showToast(msg, "err");
    }
  }, [api, showToast, storageBlocked, updateRemoteSync]);

  const handleTestConnection = useCallback(
    async (resources?: Sub2APIResource[]) => {
      if (testingConnectionRef.current) return;
      testingConnectionRef.current = true;
      setTestingConnection(true);

      const payload = toConfigPayload(draftConfig);
      const connReq = {
        base_url: payload.base_url,
        auth_mode: payload.auth_mode,
        api_key: payload.api_key,
      };
      const signature = getConnectionSignature(payload);
      if (signature !== testedConfigSigRef.current) {
        testedConfigSigRef.current = signature;
        connectionResultsRef.current = {};
        setConnectionResults({});
        setGroups([]);
        setProxies([]);
        setSub2apiAccounts([]);
      }

      setConfigMsg({ text: "正在测试连接…", isError: false });
      try {
        const res = await api.testSub2APIConnection({
          ...connReq,
          ...(resources ? { resources } : {}),
        });
        const nextResources: ConnectionResultsMap = { ...res.resources };
        let syncedOpenAIItems: RemoteOpenAIAccount[] | null = null;
        if (res.resources.openai_accounts?.ok) {
          syncedOpenAIItems = res.openai_accounts ?? res.resources.openai_accounts.items;
          nextResources.openai_accounts = {
            ...res.resources.openai_accounts,
            items: syncedOpenAIItems,
          };
        }
        const merged: ConnectionResultsMap = {
          ...connectionResultsRef.current,
          ...nextResources,
        };
        connectionResultsRef.current = merged;
        setConnectionResults(merged);

        if (res.resources.groups?.ok) {
          setGroups(res.groups ?? res.resources.groups.items);
        }
        if (res.resources.proxies?.ok) {
          setProxies(res.proxies ?? res.resources.proxies.items);
        }
        if (syncedOpenAIItems !== null) {
          setSub2apiAccounts(syncedOpenAIItems);
          const currentSaved = savedConfigRef.current;
          if (
            signature === getConnectionSignature(currentSaved) &&
            currentSaved?.base_url?.trim() &&
            currentSaved.has_api_key
          ) {
            remoteSyncRequestIdRef.current += 1;
            updateRemoteSync({
              status: "ready",
              baseUrl: normalizeBaseUrl(payload.base_url) || payload.base_url,
              connSig: signature,
              syncedAt: formatLocalNow(),
              accounts: syncedOpenAIItems,
              error: "",
              stale: false,
            });
          }
        }

        const results = Object.values(merged).filter((item) => item !== undefined);
        const loaded = results.filter((item) => item.ok).length;
        if (results.length > 0 && loaded === results.length) {
          setConnectionPill("connected");
        } else if (loaded > 0) {
          setConnectionPill("partial");
        } else {
          setConnectionPill("error");
        }
        setConfigMsg({ text: "测试使用当前表单。可点击保存应用配置。", isError: false });
      } catch (err) {
        setConnectionPill("error");
        setConfigMsg({ text: getErrorMessage(err), isError: true });
      } finally {
        testingConnectionRef.current = false;
        setTestingConnection(false);
      }
    },
    [api, draftConfig, updateRemoteSync],
  );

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

  // Account operations
  const handleCreateAccount = useCallback(
    async (payload: AccountCreateRequest) => {
      await api.createAccount(payload);
      showToast("已添加账号到本地队列", "ok");
      await refreshState(false);
    },
    [api, refreshState, showToast],
  );

  const handlePreviewBatch = useCallback(
    (payload: BatchImportRequest): Promise<BatchPreviewResponse> =>
      api.previewBatchAccounts(payload),
    [api],
  );

  const handleBatchCreate = useCallback(
    async (payload: BatchImportRequest): Promise<BatchCreateResponse> => {
      const res = await api.batchCreateAccounts(payload);
      showToast(`已导入 ${res.count} 个账号`, "ok");
      await refreshState(false);
      return res;
    },
    [api, refreshState, showToast],
  );

  const handleUpdateAccount = useCallback(
    async (entryId: string, payload: AccountUpdateRequest) => {
      await api.updateAccount(entryId, payload);
      showToast("账号修改已保存", "ok");
      await refreshState(false);
    },
    [api, refreshState, showToast],
  );

  const handleDeleteAccount = useCallback(
    async (id: string) => {
      try {
        await api.deleteAccount(id);
        setSelectedIds((prev) => {
          if (!prev.has(id)) return prev;
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
        showToast("已删除账号", "warn");
        await refreshState(false);
      } catch (err) {
        const msg = getErrorMessage(err);
        setJobMsg({ text: msg, isError: true });
        showToast(msg, "err");
      }
    },
    [api, refreshState, showToast],
  );

  const handleOpenDeleteBanned = useCallback(() => {
    if (jobRef.current?.running || storageBlocked) return;
    const allBanned = accounts.filter(
      (entry) => getAccountOutcome(entry, job).status === "banned",
    );
    const selectedBanned = allBanned.filter((entry) => selectedIds.has(entry.id));
    const targets = selectedBanned.length > 0 ? selectedBanned : allBanned;
    if (!targets.length) return;
    setDeleteBannedDialog({
      targets,
      scopedToSelection: selectedBanned.length > 0,
    });
  }, [accounts, job, selectedIds, storageBlocked]);

  const handleConfirmDeleteBanned = useCallback(
    async (entryIds: string[], deleteRemote: boolean): Promise<DeleteBannedResponse> => {
      const res = await runSerialized(() =>
        api.deleteBannedAccounts({ entry_ids: entryIds, delete_remote: deleteRemote }),
      );
      applyJobAndAccounts({
        accounts: res.accounts,
        job: res.job,
      });
      if (res.deleted_remote_count > 0) {
        markRemoteSyncStale();
      }
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const id of res.deleted_ids) {
          next.delete(id);
        }
        return next;
      });
      const summary = buildDeleteBannedSummary(res);
      const success = res.ok && res.failed_count === 0;
      setJobMsg({ text: summary, isError: !success });
      showToast(
        summary,
        success ? "ok" : res.deleted_local_count || res.deleted_remote_count ? "warn" : "err",
      );
      return res;
    },
    [api, applyJobAndAccounts, markRemoteSyncStale, runSerialized, showToast],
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
    const text = logEventsRef.current
      .map((ev) => (ev.time ? `[${ev.time}] ${ev.message}` : ev.message))
      .join("\n");
    if (!text) {
      showToast("暂无运行日志", "warn");
      return;
    }
    void handleCopyText(text, "运行日志");
  }, [handleCopyText, showToast]);

  // Job controls & results
  const handleStartJob = useCallback(
    async (entryIds: string[], toastLabel: string) => {
      setJobMsg(null);
      try {
        const snap = await runSerialized(() => api.startJob({ entry_ids: entryIds }));
        applyJobAndAccounts({ accounts: snap.accounts, job: snap.job });
        showToast(toastLabel, "ok");
      } catch (err) {
        const msg = getErrorMessage(err);
        setJobMsg({ text: msg, isError: true });
        showToast(msg, "err");
      }
    },
    [api, applyJobAndAccounts, runSerialized, showToast],
  );

  const handleStartSingle = useCallback(
    (id: string) => {
      void handleStartJob([id], "已启动登录任务");
    },
    [handleStartJob],
  );

  const handleStartBatchSelected = useCallback(() => {
    const ids = Array.from(selectedIds);
    if (!ids.length) {
      showToast("请先勾选至少一个账号", "warn");
      return;
    }
    void handleStartJob(ids, `已启动批量队列（共 ${ids.length} 个账号）`);
  }, [handleStartJob, selectedIds, showToast]);

  const handleCancelJob = useCallback(async () => {
    if (busyControlRef.current) return;
    busyControlRef.current = "cancel";
    setBusyControl("cancel");
    try {
      const snap = await runSerialized(() => api.cancelJob());
      applyJobAndAccounts({ accounts: snap.accounts, job: snap.job });
      showToast("正在取消当前任务...", "warn");
    } catch (err) {
      setJobMsg({ text: getErrorMessage(err), isError: true });
    } finally {
      busyControlRef.current = null;
      setBusyControl(null);
    }
  }, [api, applyJobAndAccounts, runSerialized, showToast]);

  const handleControlJob = useCallback(
    async (action: JobControlAction) => {
      if (busyControlRef.current) return;
      busyControlRef.current = action;
      setBusyControl(action);
      try {
        const snap = await runSerialized(() => api.controlJob(action));
        applyJobAndAccounts({ accounts: snap.accounts, job: snap.job });
        setJobMsg(null);
        if (action === "show-browser") {
          showToast("正在将 Chrome 切到前台...", "ok");
        }
      } catch (err) {
        setJobMsg({ text: getErrorMessage(err), isError: true });
      } finally {
        busyControlRef.current = null;
        setBusyControl(null);
      }
    },
    [api, applyJobAndAccounts, runSerialized, showToast],
  );

  const handleSubmitManualCallback = useCallback(
    async (callbackUrl: string): Promise<boolean> => {
      setJobMsg(null);
      if (!callbackUrl) {
        showToast("请先粘贴回调 URL", "warn");
        return false;
      }
      try {
        const currentJob = jobRef.current;
        const res = await runSerialized(() =>
          api.submitManualCallback({
            callback_url: callbackUrl,
            run_id: currentJob?.run_id ?? null,
            item_id: currentJob?.current_entry_id ?? null,
          }),
        );
        applyJobAndAccounts({ accounts: res.accounts, job: res.job });
        if (res.authorized) {
          showToast("已接收当前授权回调", "ok");
        } else {
          showToast("当前授权已被拒绝，请查看运行日志", "warn");
        }
        return true;
      } catch (err) {
        const msg = getErrorMessage(err);
        setJobMsg({ text: msg, isError: true });
        showToast(msg, "err");
        return false;
      }
    },
    [api, applyJobAndAccounts, runSerialized, showToast],
  );

  const handleResultAction = useCallback(
    async (entryId: string, action: ResultAction) => {
      setBusyResultIds((prev) => {
        const next = new Set(prev);
        next.add(entryId);
        return next;
      });
      setJobMsg(null);
      try {
        const res = await runSerialized(() => api.handleResultAction(entryId, action));
        if (action === "reconcile") {
          setReconcileMessages((prev) => {
            if (!prev.has(entryId)) return prev;
            const next = new Map(prev);
            next.delete(entryId);
            return next;
          });
        }
        applyJobAndAccounts({ accounts: res.accounts, job: res.job });
        if (action === "reconcile" || action === "retry-scheduling") {
          markRemoteSyncStale();
        }
        const pending = res.job?.pending_saves?.[entryId];
        const msg = pending ? `${res.result.message} ${pending.error}` : res.result.message;
        setJobMsg({ text: msg, isError: Boolean(pending) });
        showToast(msg, pending ? "warn" : "ok");
      } catch (err) {
        const msg = getErrorMessage(err);
        if (action === "reconcile" && getErrorStatus(err) === 409) {
          setReconcileMessages((prev) => {
            const next = new Map(prev);
            next.set(entryId, msg);
            return next;
          });
        }
        setJobMsg({ text: msg, isError: true });
        showToast(msg, "err");
      } finally {
        setBusyResultIds((prev) => {
          const next = new Set(prev);
          next.delete(entryId);
          return next;
        });
      }
    },
    [api, applyJobAndAccounts, markRemoteSyncStale, runSerialized, showToast],
  );

  const handleResolveResult = useCallback(
    async (entryId: string, action: ResolveAction, accountId: number | null) => {
      const data = await runSerialized(() =>
        api.resolveResult(entryId, { action, account_id: accountId }),
      );
      setReconcileMessages((prev) => {
        if (!prev.has(entryId)) return prev;
        const next = new Map(prev);
        next.delete(entryId);
        return next;
      });
      applyJobAndAccounts({ accounts: data.accounts, job: data.job });
      markRemoteSyncStale();
      const pending = data.job?.pending_saves?.[entryId];
      setJobMsg({
        text: pending?.error || data.result.message,
        isError: Boolean(pending),
      });
    },
    [api, applyJobAndAccounts, markRemoteSyncStale, runSerialized],
  );

  const handleSelectNeedsLogin = useCallback(
    (entryIds: string[]) => {
      if (!entryIds.length) return;
      setSelectedIds(new Set(entryIds));
      showToast(`已勾选 ${entryIds.length} 个未入库或异常账号`, "ok");
    },
    [showToast],
  );

  // Selection toggles
  const handleToggleSelect = useCallback((id: string, checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  const handleToggleSelectAll = useCallback((visibleIds: string[], checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const id of visibleIds) {
        if (checked) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  }, []);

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
              statusFilter={statusFilter}
              remoteSync={remoteSync}
              remoteSyncComputation={remoteSyncComputation}
              remoteFilter={remoteFilter}
              selectedIds={selectedIds}
              reconcileMessages={reconcileMessages}
              busyResultIds={busyResultIds}
              jobMsg={jobMsg}
              busyControl={busyControl}
              onSearchChange={setSearchQuery}
              onStatusFilterChange={setStatusFilter}
              onRemoteFilterChange={setRemoteFilter}
              onSyncRemoteAccounts={() => void handleSyncRemoteAccounts()}
              onSelectNeedsLogin={handleSelectNeedsLogin}
              onOpenRemoteOnlyDialog={() => setRemoteOnlyDialogOpen(true)}
              onOpenSettings={() => setActiveView("settings")}
              onToggleSelect={handleToggleSelect}
              onToggleSelectAll={handleToggleSelectAll}
              onOpenEntry={() => setActiveView("entry")}
              onStartSingle={handleStartSingle}
              onStartBatchSelected={handleStartBatchSelected}
              onOpenDeleteBanned={handleOpenDeleteBanned}
              onOpenEdit={setEditingAccount}
              onDeleteAccount={(id) => void handleDeleteAccount(id)}
              onCopyTotp={(id) => void handleCopyTotp(id)}
              onResultAction={(id, action) => void handleResultAction(id, action)}
              onOpenResolve={setResolvingAccount}
              onCancelJob={() => void handleCancelJob()}
              onControlJob={(action) => void handleControlJob(action)}
              onSubmitManualCallback={handleSubmitManualCallback}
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
              onPreviewBatch={handlePreviewBatch}
              onBatchCreate={handleBatchCreate}
            />
          )}

          {activeView === "settings" && (
            <SettingsView
              draftConfig={draftConfig}
              concurrencyRaw={concurrencyRaw}
              priorityRaw={priorityRaw}
              groupIdsRaw={groupIdsRaw}
              hasUnsavedChanges={hasUnsavedChanges}
              storageBlocked={storageBlocked}
              groups={groups}
              proxies={proxies}
              connectionResults={connectionResults}
              savingConfig={savingConfig}
              testingConnection={testingConnection}
              configMsg={configMsg}
              onDraftChange={handleDraftChange}
              onConcurrencyRawChange={handleConcurrencyRawChange}
              onPriorityRawChange={handlePriorityRawChange}
              onGroupIdsRawChange={handleGroupIdsRawChange}
              onToggleGroupChip={handleToggleGroupChip}
              onSaveConfig={() => void handleSaveConfig()}
              onTestConnection={(resources) => void handleTestConnection(resources)}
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
          const extraEmail =
            typeof acct.extra?.email === "string" ? acct.extra.email : "";
          const credEmail =
            typeof acct.credentials?.email === "string" ? acct.credentials.email : "";
          const email = extraEmail || credEmail || acct.email || "";
          const label = `${acct.name || ""} ${email}`.trim();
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
          latestResolvingAccount ? reconcileMessages.get(latestResolvingAccount.id) ?? "" : ""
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
        open={remoteOnlyDialogOpen && Boolean(remoteSyncComputation)}
        baseUrl={remoteSync.baseUrl}
        syncedAt={remoteSync.syncedAt}
        items={remoteSyncComputation?.remoteOnly ?? []}
        onClose={() => setRemoteOnlyDialogOpen(false)}
        onCopyText={(text, label) => void handleCopyText(text, label)}
      />

      <ToastStack toasts={toasts} />
    </div>
  );
}
