import { vi, type Mock } from "vitest";
import type { OAuthHelperApi } from "@shared/ipc";
import {
  DEFAULT_CONFIG,
  type AppStateResponse,
  type ConfigResponse,
  type JobSnapshot,
  type JobStatus,
  type SerializedAccount,
  type SyncOpenAIAccountsResponse,
} from "@shared/types";

export function makeConfig(overrides: Partial<ConfigResponse> = {}): ConfigResponse {
  const merged = {
    ...DEFAULT_CONFIG,
    base_url: "https://sub2api.example.com",
    api_key: "sk-live-secret",
    default_group_ids: [1],
    ...overrides,
  };
  return {
    ...merged,
    has_api_key: overrides.has_api_key ?? merged.api_key.trim().length > 0,
  };
}

export function makeAccount(
  overrides: Partial<SerializedAccount> = {},
): SerializedAccount {
  return {
    id: overrides.id ?? "acct-1",
    email: overrides.email ?? "user@example.com",
    password: overrides.password ?? "Pass1234!",
    totp_secret: overrides.totp_secret ?? "",
    mode: overrides.mode ?? "smart",
    target_account_id: overrides.target_account_id ?? null,
    display_name: overrides.display_name ?? "",
    sub2api_proxy_id: overrides.sub2api_proxy_id ?? null,
    group_ids: overrides.group_ids ?? [],
    concurrency: overrides.concurrency ?? null,
    priority: overrides.priority ?? null,
    browser_proxy: overrides.browser_proxy ?? "",
    last_status: overrides.last_status ?? "",
    last_message: overrides.last_message ?? "",
    last_sub2api_account_id: overrides.last_sub2api_account_id ?? null,
    last_run_at: overrides.last_run_at ?? null,
    run_result: overrides.run_result ?? null,
    has_totp: overrides.has_totp ?? Boolean(overrides.totp_secret || overrides.totp_preview),
    totp_preview: overrides.totp_preview ?? null,
  };
}

export function makeJob(overrides: Partial<JobStatus> = {}): JobStatus {
  return {
    running: false,
    step: "idle",
    waiting_reason: "",
    current_entry_id: "",
    current_email: "",
    current_index: 0,
    pending_entry_ids: [],
    total_count: 0,
    completed_count: 0,
    failed_count: 0,
    banned_count: 0,
    logs: [],
    events: [],
    log_cursor: 0,
    logs_reset: false,
    items: [],
    missing_ids: [],
    duplicate_ids: [],
    blocked_ids: [],
    can_skip: false,
    login_stage: "",
    browser_visible: false,
    can_show_browser: false,
    wait_remaining_seconds: null,
    can_extend_wait: false,
    helper: null,
    run_id: "",
    accepts_callback: false,
    cancelled_count: 0,
    skipped_count: 0,
    reconcile_count: 0,
    pending_saves: {},
    ...overrides,
  };
}

export function makeState(overrides: Partial<AppStateResponse> = {}): AppStateResponse {
  return {
    config: overrides.config ?? makeConfig(),
    accounts: overrides.accounts ?? [],
    job: overrides.job ?? makeJob(),
    storage: overrides.storage ?? { load_error: "", backup_available: false },
    meta: overrides.meta ?? {
      service: "sub2api-oauth-helper",
      version: "0.1.0",
      platform: "darwin",
      data_path: "/tmp/sub2api-oauth-helper/state.json",
    },
  };
}

export function makeSyncSnapshot(
  overrides: Partial<Omit<SyncOpenAIAccountsResponse, "report">> & Partial<Pick<SyncOpenAIAccountsResponse["report"], "matches" | "remoteOnly">> = {},
): SyncOpenAIAccountsResponse {
  const { matches = [], remoteOnly = [], ...snapshot } = overrides;
  const summary = {
    remoteTotal: snapshot.accounts?.length ?? 0, localTotal: matches.length, remoteOnlyCount: remoteOnly.length,
    healthyCount: 0, errorCount: 0, pausedCount: 0, limitedCount: 0, missingCount: 0,
    conflictCount: 0, needsLoginCount: 0,
  };
  for (const match of matches) {
    summary[`${match.category}Count`]++;
    if (match.needsLogin) summary.needsLoginCount++;
  }
  return {
    base_url: "https://sub2api.example.com", synced_at: "2026-12-10 20:00:00", ...snapshot,
    accounts: (snapshot.accounts ?? []).map((account) => ({ checkIdentity: `test-${account.id}`, ...account })),
    report: { matches, remoteOnly, summary },
  };
}

export interface MockApiBundle {
  api: { [K in keyof OAuthHelperApi]: Mock<OAuthHelperApi[K]> };
  emitJobSnapshot: (snapshot: JobSnapshot) => void;
}

export function createMockApi(initialState?: Partial<AppStateResponse>): MockApiBundle {
  const listeners = new Set<(snapshot: JobSnapshot) => void>();
  const state = makeState(initialState);

  const api: { [K in keyof OAuthHelperApi]: Mock<OAuthHelperApi[K]> } = {
    getHealth: vi.fn(async () => ({
      ok: true as const,
      service: "sub2api-oauth-helper",
      version: "0.1.0",
    })),
    getState: vi.fn(async () => state),
    recoverStorage: vi.fn(async () => ({ ok: true as const, archived_file: null })),
    exportStorageData: vi.fn(async () => ({
      version: 1 as const,
      scope: "config" as const,
      exported_at: "2026-12-08T00:00:00Z",
      secrets_redacted: true,
      config: state.config,
    })),
    exportStorageDialog: vi.fn(async (payload) => ({
      canceled: false,
      file_path: "/tmp/backup.json",
      file_name: "backup.json",
      scope: payload?.scope ?? "config",
      secrets_redacted: !(payload?.include_secrets ?? false),
    })),
    pickBackupFile: vi.fn(async () => ({
      canceled: true,
      file_name: null,
      file_path: null,
      content: null,
    })),
    importStorage: vi.fn(async (payload) => ({
      preview: Boolean(payload.preview),
      added: 0,
      overwritten: 0,
      skipped: 0,
      duplicates: [],
      blocked: [],
      scope: "config" as const,
      has_config: true as const,
      has_accounts: false,
      incoming_account_count: 0,
      will_restore_config: Boolean(payload.restore_config),
      will_import_accounts: Boolean(payload.import_accounts),
      config_summary: {
        will_restore: Boolean(payload.restore_config),
        changed: false,
        connection_changed: false,
        incoming_base_url: "",
        incoming_has_api_key: false,
        secrets_redacted: false,
        api_key_action: "unchanged" as const,
        changes: [],
      },
    })),
    updateConfig: vi.fn(async (payload) => ({
      config: makeConfig(payload),
    })),
    testSub2APIConnection: vi.fn(async () => ({
      ok: true,
      resources: {
        groups: { ok: true as const, items: [], count: 0, complete: true as const },
        proxies: { ok: true as const, items: [], count: 0, complete: true as const },
        openai_accounts: { ok: true as const, items: [], count: 0, complete: true as const },
      },
      groups: [],
      proxies: [],
      openai_accounts: [],
    })),
    syncRemoteOpenAIAccounts: vi.fn(async () => makeSyncSnapshot({ base_url: state.config.base_url })),
    getCachedRemoteSync: vi.fn(async () => null),
    listCheckModels: vi.fn<OAuthHelperApi["listCheckModels"]>(),
    runIntelligenceCheck: vi.fn<OAuthHelperApi["runIntelligenceCheck"]>(),
    cancelIntelligenceCheck: vi.fn(async () => ({ ok: true as const })),
    createAccount: vi.fn(async (payload) => ({
      account: makeAccount({
        id: "new-1",
        email: payload.email,
        password: payload.password,
        totp_secret: payload.totp_secret ?? "",
        mode: payload.mode ?? "smart",
        target_account_id: payload.target_account_id ?? null,
        display_name: payload.display_name ?? "",
        sub2api_proxy_id: payload.sub2api_proxy_id ?? null,
        browser_proxy: payload.browser_proxy ?? "",
      }),
    })),
    previewBatchAccounts: vi.fn(async () => ({
      valid: [],
      errors: [],
      skipped: [],
      duplicates: [],
    })),
    batchCreateAccounts: vi.fn(async () => ({ count: 0, accounts: [] })),
    deleteBannedAccounts: vi.fn(async () => ({
      ok: true,
      delete_remote: true,
      requested_count: 0,
      deleted_local_count: 0,
      deleted_remote_count: 0,
      remote_not_found_count: 0,
      failed_count: 0,
      skipped_ids: [],
      deleted_ids: [],
      deleted_remote_ids: [],
      storage_error: "",
      items: [],
      job: state.job,
      accounts: state.accounts,
    })),
    getAccount: vi.fn(async (entryId) => ({
      account: state.accounts.find((a) => a.id === entryId) ?? makeAccount({ id: entryId }),
    })),
    updateAccount: vi.fn(async (entryId) => ({
      account: state.accounts.find((a) => a.id === entryId) ?? makeAccount({ id: entryId }),
    })),
    deleteAccount: vi.fn(async () => ({ ok: true as const })),
    getAccountTotp: vi.fn(async () => ({ code: "123456", remaining: 24, period: 30 })),
    startJob: vi.fn(async () => ({ job: state.job, accounts: state.accounts })),
    submitManualCallback: vi.fn(async () => ({
      ok: true as const,
      authorized: true,
      job: state.job,
      accounts: state.accounts,
    })),
    cancelJob: vi.fn(async () => ({
      ok: true as const,
      job: state.job,
      accounts: state.accounts,
    })),
    controlJob: vi.fn(async () => ({
      ok: true as const,
      job: state.job,
      accounts: state.accounts,
    })),
    getJobStatus: vi.fn(async () => ({ job: state.job, accounts: state.accounts })),
    resolveResult: vi.fn(async () => ({
      result: {
        status: "success" as const,
        message: "已确认",
        stage: "written" as const,
        account_id: 1,
        operation_id: "op-1",
        base_url: "https://sub2api.example.com",
        email: "user@example.com",
        run_id: "run-1",
        scheduling: "enabled" as const,
      },
      job: state.job,
      accounts: state.accounts,
    })),
    handleResultAction: vi.fn(async () => ({
      result: {
        status: "success" as const,
        message: "已处理",
        stage: "written" as const,
        account_id: 1,
        operation_id: "op-1",
        base_url: "https://sub2api.example.com",
        email: "user@example.com",
        run_id: "run-1",
        scheduling: "enabled" as const,
      },
      job: state.job,
      accounts: state.accounts,
    })),
    writeClipboardText: vi.fn(async () => ({ ok: true as const })),
    revealDataDir: vi.fn(async () => ({ ok: true as const })),
    onJobSnapshot: vi.fn((listener: (snapshot: JobSnapshot) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }),
  };

  return {
    api,
    emitJobSnapshot: (snapshot: JobSnapshot) => {
      for (const listener of listeners) {
        listener(snapshot);
      }
    },
  };
}
