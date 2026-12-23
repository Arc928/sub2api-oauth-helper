import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getConnectionSignature } from "@shared/connection";
import type { OAuthHelperApi } from "@shared/ipc";
import type { ConfigResponse, SerializedAccount, SyncOpenAIAccountsResponse } from "@shared/types";
import { getErrorMessage } from "@renderer/api/client";
import type { RemoteStatusFilter, RemoteSyncSessionState } from "@renderer/lib/remoteSync";
import type { ShowToast } from "./useToasts";

const REMOTE_SYNC_INTERVAL_MS = 5000;
const idle: RemoteSyncSessionState = {
  status: "idle", baseUrl: "", syncedAt: null, manualSyncRevision: 0, computation: null, error: "", stale: false,
};

function presentation({ base_url, synced_at, accounts, report }: SyncOpenAIAccountsResponse) {
  const { matches, remoteOnly, summary } = report;
  return {
    baseUrl: base_url,
    syncedAt: synced_at,
    computation: { accounts, byEntryId: new Map(matches.map((match) => [match.entryId, match])), remoteOnly, summary },
  };
}

interface RemoteSyncOptions {
  api: OAuthHelperApi;
  active: boolean;
  storageBlocked: boolean;
  savedConfig: ConfigResponse | null;
  showToast: ShowToast;
  onSynced: (snapshot: SyncOpenAIAccountsResponse, signature: string) => void;
}

export function useRemoteSync({ api, active, storageBlocked, savedConfig, showToast, onSynced }: RemoteSyncOptions) {
  const [remoteSync, setRemoteSync] = useState(idle);
  const current = useRef(idle);
  const requestId = useRef(0);
  const queueRevision = useRef(0);
  const [autoSyncEnabled, setAutoSyncEnabled] = useState(true);
  const [remoteFilter, setRemoteFilter] = useState<RemoteStatusFilter>("all");
  const [remoteOnlyDialogOpen, setRemoteOnlyDialogOpen] = useState(false);
  const savedSig = useMemo(() => getConnectionSignature(savedConfig), [savedConfig]);
  const baseUrl = savedConfig?.base_url.trim() ?? "";
  const canSync = Boolean(baseUrl && savedConfig?.has_api_key && !storageBlocked);

  const update = useCallback((next: RemoteSyncSessionState) => {
    current.current = next;
    setRemoteSync(next);
  }, []);

  const clearRemoteSync = useCallback(() => {
    requestId.current++;
    queueRevision.current++;
    update(idle);
    setRemoteFilter("all");
    setRemoteOnlyDialogOpen(false);
  }, [update]);

  const markRemoteSyncStale = useCallback(() => {
    const state = current.current;
    if (state.syncedAt && !state.stale) update({ ...state, stale: true });
  }, [update]);

  const rematch = useCallback(async () => {
    const revision = ++queueRevision.current;
    const previous = current.current.computation;
    if (!previous) return;
    try {
      const snapshot = await api.getCachedRemoteSync();
      if (revision !== queueRevision.current || current.current.computation !== previous) return;
      if (snapshot) update({ ...current.current, ...presentation(snapshot) });
    } catch (err) {
      if (revision === queueRevision.current && current.current.computation === previous) {
        update({ ...current.current, stale: true, error: getErrorMessage(err) });
      }
    }
  }, [api, update]);

  // A new log event or TOTP countdown also replaces the accounts array. Neither changes identity.
  const onAccountsChanged = useCallback((before: SerializedAccount[], after: SerializedAccount[]) => {
    if (before.length !== after.length || after.some((entry, index) => {
      const prior = before[index];
      return prior.id !== entry.id || prior.email !== entry.email || prior.target_account_id !== entry.target_account_id ||
        prior.last_sub2api_account_id !== entry.last_sub2api_account_id;
    })) void rematch();
  }, [rematch]);

  const load = useCallback(async (trigger: "manual" | "auto" | "tested") => {
    if (trigger !== "tested") {
      if (current.current.status === "syncing" || storageBlocked) return;
      if (!canSync) {
        if (trigger === "auto") return;
        const error = "请先在「连接与策略」填写并保存 Sub2API 地址与管理员密钥 / Token";
        update({ ...idle, status: "error", error });
        showToast(error, "err");
        return;
      }
    }
    const id = ++requestId.current;
    const revision = queueRevision.current;
    if (trigger !== "tested") update({ ...current.current, baseUrl, status: "syncing" });
    try {
      const snapshot = trigger === "tested" ? await api.getCachedRemoteSync() : await api.syncRemoteOpenAIAccounts();
      if (id !== requestId.current) return;
      if (!snapshot) {
        clearRemoteSync();
        return;
      }
      update({
        ...presentation(snapshot), status: "ready", stale: false, error: "",
        manualSyncRevision: trigger === "manual" ? id : current.current.manualSyncRevision,
      });
      if (revision !== queueRevision.current) void rematch();
      if (trigger !== "tested") onSynced(snapshot, savedSig);
      if (trigger === "manual") showToast(`已同步中转站 ${snapshot.accounts.length} 个 OpenAI OAuth 账号`, "ok");
    } catch (err) {
      if (id !== requestId.current) return;
      const error = getErrorMessage(err);
      const state = current.current;
      update({ ...state, status: state.syncedAt ? "ready" : "error", error });
      if (trigger === "manual") showToast(error, "err");
    }
  }, [api, baseUrl, canSync, clearRemoteSync, onSynced, rematch, savedSig, showToast, storageBlocked, update]);

  useEffect(() => {
    if (!active || !autoSyncEnabled || !canSync) return;
    const sync = () => void load("auto");
    sync();
    const timer = setInterval(sync, REMOTE_SYNC_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [active, autoSyncEnabled, canSync, load]);

  useEffect(() => {
    if (remoteFilter === "conflict" && remoteSync.computation?.summary.conflictCount === 0) setRemoteFilter("all");
  }, [remoteFilter, remoteSync.computation]);

  return {
    remoteSync, remoteFilter, setRemoteFilter, remoteOnlyDialogOpen, setRemoteOnlyDialogOpen,
    canSync, autoSyncEnabled, setAutoSyncEnabled, load, clearRemoteSync, markRemoteSyncStale, onAccountsChanged,
  };
}
