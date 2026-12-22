import type {
  LocalAccountRemoteMatch, RemoteOnlyAccountItem, RemoteSyncCategory, RemoteSyncSummary,
} from "@shared/remoteSync";

export type RemoteStatusFilter = "all" | RemoteSyncCategory;

export interface RemoteSyncComputation {
  byEntryId: Map<string, LocalAccountRemoteMatch>;
  remoteOnly: RemoteOnlyAccountItem[];
  summary: RemoteSyncSummary;
}

export interface RemoteSyncSessionState {
  status: "idle" | "syncing" | "ready" | "error";
  baseUrl: string;
  syncedAt: string | null;
  computation: RemoteSyncComputation | null;
  error: string;
  stale: boolean;
}
