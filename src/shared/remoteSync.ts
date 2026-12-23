// Only these account fields may cross the desktop bridge. No raw credentials or extra data.
export interface RemoteAccountView {
  id: number;
  name?: string;
  email?: string;
  status?: string;
  error_message?: string;
  schedulable?: boolean;
  concurrency?: number;
  current_concurrency?: number;
  priority?: number;
  groupMemberships?: { id: number; label: string }[];
  healthCategory?: RemoteHealthCategory;
  planType?: string;
  // Main-issued binding for this relay and account, never a credential.
  checkIdentity?: string;
  checkUnavailableReason?: string;
}

type RemoteTone = "neutral" | "success" | "warning" | "danger";
export type RemoteHealthCategory = "healthy" | "error" | "paused" | "limited";
export type RemoteSyncCategory = RemoteHealthCategory | "missing" | "conflict";
export type RemoteMatchKind =
  | "target_id"
  | "email"
  | "last_id"
  | "not_found"
  | "target_missing"
  | "ambiguous"
  | "email_mismatch";

export interface RemoteUsageWindow {
  label: "5h" | "7d";
  percent: number;
  resetAt: string;
}

export interface RemoteAccountHealth {
  category: RemoteHealthCategory;
  groupLabel: string;
  usageWindows: RemoteUsageWindow[];
  usageUpdatedAt: string;
  sessionWindow: string;
  label: string;
  tone: RemoteTone;
  detail: string;
  displayEmail: string;
  planType: string;
  tokenExpiresAt: string;
  lastUsedAt: string;
  tokenExpiredHint: boolean;
}

export interface LocalAccountRemoteMatch {
  entryId: string;
  category: RemoteSyncCategory;
  matchKind: RemoteMatchKind;
  label: string;
  tone: RemoteTone;
  detail: string;
  remoteAccount: RemoteAccountView | null;
  remoteAccountId: number | null;
  remoteHealth: RemoteAccountHealth | null;
  conflictAccounts: RemoteAccountView[];
  needsLogin: boolean;
}

export interface RemoteOnlyAccountItem {
  account: RemoteAccountView;
  health: RemoteAccountHealth;
}

export interface RemoteSyncSummary {
  remoteTotal: number;
  localTotal: number;
  healthyCount: number;
  errorCount: number;
  pausedCount: number;
  limitedCount: number;
  missingCount: number;
  conflictCount: number;
  needsLoginCount: number;
  remoteOnlyCount: number;
}


export interface RemoteSyncReport {
  matches: LocalAccountRemoteMatch[];
  remoteOnly: RemoteOnlyAccountItem[];
  summary: RemoteSyncSummary;
}
