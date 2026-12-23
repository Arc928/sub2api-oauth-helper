import type {
  LocalAccountRemoteMatch, RemoteAccountView, RemoteHealthCategory, RemoteOnlyAccountItem, RemoteSyncCategory, RemoteSyncSummary,
} from "@shared/remoteSync";

export type RemoteStatusFilter = "all" | RemoteSyncCategory;

export const HEALTH_FILTERS: Array<{ key: "all" | RemoteHealthCategory; label: string }> = [
  { key: "all", label: "全部" },
  { key: "healthy", label: "已登录" },
  { key: "error", label: "异常/过期" },
  { key: "paused", label: "暂停/停用" },
  { key: "limited", label: "限流/冷却" },
];

export interface RemoteSyncComputation {
  accounts: RemoteAccountView[];
  byEntryId: Map<string, LocalAccountRemoteMatch>;
  remoteOnly: RemoteOnlyAccountItem[];
  summary: RemoteSyncSummary;
}

export interface RemoteSyncSessionState {
  status: "idle" | "syncing" | "ready" | "error";
  baseUrl: string;
  syncedAt: string | null;
  manualSyncRevision: number;
  computation: RemoteSyncComputation | null;
  error: string;
  stale: boolean;
}
