import { useEffect, useMemo, useRef, type JSX } from "react";
import clsx from "clsx";
import {
  CheckSquare,
  Cloud,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Inbox,
} from "lucide-react";
import type {
  JobStatus,
  ResultAction,
  SerializedAccount,
} from "@shared/types";
import {
  formatTotpCode,
  getAccountOutcome,
  getJobStepInfo,
  getModeBadgeInfo,
  getStatusPillInfo,
} from "@renderer/lib/format";
import type {
  RemoteStatusFilter,
  RemoteSyncComputation,
  RemoteSyncSessionState,
  RemoteSyncSummary,
} from "@renderer/lib/remoteSync";

export type AccountStatusFilter =
  | "all"
  | "idle"
  | "success"
  | "error"
  | "banned"
  | "attention";

const FILTER_DEFS: Array<{ key: AccountStatusFilter; label: string }> = [
  { key: "all", label: "全部" },
  { key: "idle", label: "未运行" },
  { key: "success", label: "成功" },
  { key: "error", label: "失败" },
  { key: "banned", label: "已封禁" },
  { key: "attention", label: "待处理" },
];

const REMOTE_FILTER_DEFS: Array<{
  key: RemoteStatusFilter;
  label: string;
  getCount: (summary: RemoteSyncSummary) => number;
  onlyWhenPositive?: boolean;
}> = [
  { key: "all", label: "全部", getCount: (s) => s.localTotal },
  { key: "healthy", label: "已登录", getCount: (s) => s.healthyCount },
  { key: "error", label: "异常/过期", getCount: (s) => s.errorCount },
  { key: "paused", label: "暂停/停用", getCount: (s) => s.pausedCount },
  { key: "limited", label: "限流/冷却", getCount: (s) => s.limitedCount },
  { key: "missing", label: "未入库", getCount: (s) => s.missingCount },
  { key: "conflict", label: "冲突", getCount: (s) => s.conflictCount, onlyWhenPositive: true },
];

export interface AccountQueueProps {
  accounts: SerializedAccount[];
  job: JobStatus | null;
  storageBlocked: boolean;
  elapsedSeconds: number;
  searchQuery: string;
  statusFilter: AccountStatusFilter;
  remoteSync: RemoteSyncSessionState;
  remoteSyncComputation: RemoteSyncComputation | null;
  remoteFilter: RemoteStatusFilter;
  selectedIds: ReadonlySet<string>;
  reconcileMessages: ReadonlyMap<string, string>;
  busyResultIds: ReadonlySet<string>;
  onSearchChange: (value: string) => void;
  onStatusFilterChange: (filter: AccountStatusFilter) => void;
  onRemoteFilterChange: (filter: RemoteStatusFilter) => void;
  onSyncRemoteAccounts: () => void;
  onSelectNeedsLogin: (entryIds: string[]) => void;
  onOpenRemoteOnlyDialog: () => void;
  onOpenSettings: () => void;
  onToggleSelect: (id: string, checked: boolean) => void;
  onToggleSelectAll: (visibleIds: string[], checked: boolean) => void;
  onOpenEntry: () => void;
  onStartSingle: (id: string) => void;
  onStartBatchSelected: () => void;
  onOpenDeleteBanned: () => void;
  onOpenEdit: (entry: SerializedAccount) => void;
  onDeleteAccount: (id: string) => void;
  onCopyTotp: (id: string) => void;
  onResultAction: (id: string, action: ResultAction) => void;
  onOpenResolve: (entry: SerializedAccount) => void;
}

function matchesStatusFilter(
  entry: SerializedAccount,
  job: JobStatus | null,
  filter: AccountStatusFilter,
): boolean {
  if (filter === "all") return true;
  const { pending, result, status } = getAccountOutcome(entry, job);
  if (filter === "attention") {
    return (
      Boolean(pending) ||
      status === "reconcile_required" ||
      (result?.stage === "written" && result.scheduling === "pending")
    );
  }
  if (filter === "idle") return !status;
  return status === filter;
}

export function AccountQueue({
  accounts,
  job,
  storageBlocked,
  elapsedSeconds,
  searchQuery,
  statusFilter,
  remoteSync,
  remoteSyncComputation,
  remoteFilter,
  selectedIds,
  reconcileMessages,
  busyResultIds,
  onSearchChange,
  onStatusFilterChange,
  onRemoteFilterChange,
  onSyncRemoteAccounts,
  onSelectNeedsLogin,
  onOpenRemoteOnlyDialog,
  onOpenSettings,
  onToggleSelect,
  onToggleSelectAll,
  onOpenEntry,
  onStartSingle,
  onStartBatchSelected,
  onOpenDeleteBanned,
  onOpenEdit,
  onDeleteAccount,
  onCopyTotp,
  onResultAction,
  onOpenResolve,
}: AccountQueueProps): JSX.Element {
  const selectAllRef = useRef<HTMLInputElement | null>(null);

  const filterCounts = useMemo(() => {
    const counts: Record<AccountStatusFilter, number> = {
      all: accounts.length,
      idle: 0,
      success: 0,
      error: 0,
      banned: 0,
      attention: 0,
    };
    for (const entry of accounts) {
      const { pending, result, status } = getAccountOutcome(entry, job);
      if (!status) counts.idle++;
      if (status === "success") counts.success++;
      if (status === "error") counts.error++;
      if (status === "banned") counts.banned++;
      if (
        Boolean(pending) ||
        status === "reconcile_required" ||
        (result?.stage === "written" && result.scheduling === "pending")
      ) {
        counts.attention++;
      }
    }
    return counts;
  }, [accounts, job]);

  const visibleAccounts = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return accounts.filter((entry) => {
      if (!matchesStatusFilter(entry, job, statusFilter)) return false;
      const remoteMatch = remoteSyncComputation?.byEntryId.get(entry.id) ?? null;
      if (remoteSyncComputation && remoteFilter !== "all") {
        if (remoteMatch?.category !== remoteFilter) return false;
      }
      if (!q) return true;
      const conflictTokens = remoteMatch
        ? remoteMatch.conflictAccounts.map((acc) => `#${acc.id} ${acc.name ?? ""}`)
        : [];
      const hay = [
        entry.email,
        entry.display_name,
        entry.target_account_id ? `#${entry.target_account_id}` : "",
        entry.last_sub2api_account_id ? `#${entry.last_sub2api_account_id}` : "",
        remoteMatch?.remoteAccountId !== null && remoteMatch?.remoteAccountId !== undefined
          ? `#${remoteMatch.remoteAccountId}`
          : "",
        remoteMatch?.remoteAccount?.name ?? "",
        ...conflictTokens,
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
  }, [accounts, job, statusFilter, remoteSyncComputation, remoteFilter, searchQuery]);

  const selectableNeedsLoginIds = useMemo(() => {
    if (!remoteSyncComputation) return [];
    const ids: string[] = [];
    for (const entry of accounts) {
      const match = remoteSyncComputation.byEntryId.get(entry.id);
      if (!match?.needsLogin) continue;
      const { pending, status } = getAccountOutcome(entry, job);
      if (
        pending ||
        status === "banned" ||
        status === "reconcile_required" ||
        status === "pending_save"
      ) {
        continue;
      }
      ids.push(entry.id);
    }
    return ids;
  }, [accounts, job, remoteSyncComputation]);

  const allBanned = useMemo(
    () => accounts.filter((entry) => getAccountOutcome(entry, job).status === "banned"),
    [accounts, job],
  );
  const selectedBanned = useMemo(
    () => allBanned.filter((entry) => selectedIds.has(entry.id)),
    [allBanned, selectedIds],
  );
  const bannedTargets = selectedBanned.length > 0 ? selectedBanned : allBanned;
  const showDeleteBannedBtn = allBanned.length > 0 || statusFilter === "banned";

  const activeJob = job?.running ? job : null;
  const pendingIds = useMemo(() => {
    if (!activeJob) return new Set<string>();
    if (Array.isArray(activeJob.pending_entry_ids)) {
      return new Set(activeJob.pending_entry_ids);
    }
    return new Set(
      (activeJob.items || [])
        .filter((item) => item.status === "pending")
        .map((item) => item.entry_id),
    );
  }, [activeJob]);

  const visibleIds = useMemo(() => visibleAccounts.map((a) => a.id), [visibleAccounts]);
  const allVisibleChecked =
    visibleAccounts.length > 0 && visibleAccounts.every((a) => selectedIds.has(a.id));
  const someVisibleChecked =
    !allVisibleChecked && visibleAccounts.some((a) => selectedIds.has(a.id));

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = someVisibleChecked;
    }
  }, [someVisibleChecked]);

  const locked = Boolean(job?.running || storageBlocked);
  const isSyncing = remoteSync.status === "syncing";
  const showRemoteColumn = remoteSyncComputation !== null;
  const deleteBannedDisabled = bannedTargets.length === 0 || locked;
  const batchRunDisabled = selectedIds.size === 0 || locked;

  const remoteStatusLabel = isSyncing
    ? "正在同步中转站…"
    : remoteSync.status === "error"
      ? "中转站同步失败"
      : "中转站已同步";
  const remoteDotTone = isSyncing
    ? "tone-info"
    : remoteSync.status === "error" || Boolean(remoteSync.error)
      ? "tone-danger"
      : remoteSync.stale
        ? "tone-warning"
        : "tone-success";

  return (
    <section className="queue-pane" aria-label="本地账号队列">
      <div className="queue-toolbar">
        <div className="queue-toolbar-left">
          <div className="search-field">
            <Search size={13} className="search-field-icon" aria-hidden="true" />
            <input
              type="text"
              className="search-input"
              aria-label="筛选账号"
              placeholder="筛选邮箱 / 名称 / #ID..."
              value={searchQuery}
              onChange={(e) => onSearchChange(e.target.value)}
            />
          </div>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={onOpenEntry}
          >
            <Plus size={13} />
            录入账号
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            data-testid="btn-sync-remote"
            disabled={isSyncing || storageBlocked}
            onClick={onSyncRemoteAccounts}
          >
            <RefreshCw size={13} className={clsx(isSyncing && "spin-icon")} />
            <span>{isSyncing ? "同步中…" : "同步中转站状态"}</span>
          </button>
        </div>

        <div className="queue-toolbar-right">
          {showDeleteBannedBtn && (
            <button
              type="button"
              className="btn btn-danger btn-sm"
              data-testid="btn-delete-banned"
              disabled={deleteBannedDisabled}
              onClick={onOpenDeleteBanned}
            >
              <Trash2 size={13} />
              <span>
                {selectedBanned.length > 0
                  ? `删除选中已封禁 (${selectedBanned.length})`
                  : `批量删除已封禁 (${allBanned.length})`}
              </span>
            </button>
          )}

          <button
            type="button"
            className="btn btn-primary btn-sm"
            data-testid="btn-batch-run"
            disabled={batchRunDisabled}
            onClick={onStartBatchSelected}
          >
            <Play size={12} fill="currentColor" />
            <span>
              {selectedIds.size > 0 ? `批量登入选中 (${selectedIds.size})` : "批量登入选中"}
            </span>
          </button>
        </div>
      </div>

      {remoteSync.status !== "idle" && (
        <div className="remote-sync-bar" data-testid="remote-sync-bar">
          <div className="remote-sync-head">
            <div className="remote-sync-meta">
              <span
                className={clsx("status-dot", remoteDotTone, isSyncing && "is-pulsing")}
                aria-hidden="true"
              />
              <strong className="remote-sync-title">{remoteStatusLabel}</strong>
              {remoteSync.baseUrl && (
                <span className="meta-chip mono remote-sync-url" title={remoteSync.baseUrl}>
                  {remoteSync.baseUrl}
                </span>
              )}
              {remoteSync.syncedAt && (
                <span
                  className="meta-chip mono"
                  title={`最近同步时间：${remoteSync.syncedAt}`}
                >
                  {remoteSync.syncedAt}
                </span>
              )}
              {remoteSyncComputation && (
                <span className="remote-sync-total">
                  中转站共{" "}
                  <strong className="mono">{remoteSyncComputation.summary.remoteTotal}</strong> 个
                </span>
              )}
              {remoteSync.stale && (
                <span className="pill pill-warning" data-testid="remote-sync-stale">
                  队列已变更，建议重新同步
                </span>
              )}
            </div>

            <div className="remote-sync-actions">
              {selectableNeedsLoginIds.length > 0 && (
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  data-testid="btn-select-needs-login"
                  disabled={locked}
                  onClick={() => onSelectNeedsLogin(selectableNeedsLoginIds)}
                >
                  <CheckSquare size={12} />
                  <span>勾选未入库/异常 ({selectableNeedsLoginIds.length})</span>
                </button>
              )}

              {remoteSyncComputation && remoteSyncComputation.remoteOnly.length > 0 && (
                <button
                  type="button"
                  className="btn btn-ghost btn-xs"
                  data-testid="btn-view-remote-only"
                  onClick={onOpenRemoteOnlyDialog}
                >
                  <Cloud size={12} />
                  <span>仅中转站 ({remoteSyncComputation.remoteOnly.length})</span>
                </button>
              )}
            </div>
          </div>

          {remoteSync.error && (
            <div className="remote-sync-error" role="alert" data-testid="remote-sync-error">
              <span className="remote-sync-error-text">{remoteSync.error}</span>
              <div className="remote-sync-error-actions">
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  disabled={isSyncing || storageBlocked}
                  onClick={onSyncRemoteAccounts}
                >
                  重试
                </button>
                {remoteSync.error.includes("连接与策略") && (
                  <button
                    type="button"
                    className="btn btn-primary btn-xs"
                    onClick={onOpenSettings}
                  >
                    前往配置
                  </button>
                )}
              </div>
            </div>
          )}

          {remoteSyncComputation && (
            <div className="remote-sync-filters" role="tablist" aria-label="中转站状态筛选">
              {REMOTE_FILTER_DEFS.map((item) => {
                const count = item.getCount(remoteSyncComputation.summary);
                if (item.onlyWhenPositive && count === 0) return null;
                return (
                  <button
                    key={item.key}
                    type="button"
                    role="tab"
                    aria-selected={remoteFilter === item.key}
                    className={clsx("filter-pill", remoteFilter === item.key && "is-active")}
                    data-remote-filter={item.key}
                    onClick={() => onRemoteFilterChange(item.key)}
                  >
                    <span>{item.label}</span>
                    <span className="filter-pill-count mono">{count}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      <div className="filter-strip">
        <div className="filter-pills" role="tablist" aria-label="账号状态筛选">
          {FILTER_DEFS.map((item) => (
            <button
              key={item.key}
              type="button"
              role="tab"
              aria-selected={statusFilter === item.key}
              className={clsx("filter-pill", statusFilter === item.key && "is-active")}
              data-filter={item.key}
              onClick={() => onStatusFilterChange(item.key)}
            >
              <span>{item.label}</span>
              <span className="filter-pill-count mono">{filterCounts[item.key]}</span>
            </button>
          ))}
        </div>

        <span className="selection-hint" data-testid="selected-hint">
          {selectedIds.size > 0 ? `已勾选 ${selectedIds.size} 个账号` : "未勾选账号"}
        </span>
      </div>

      <div className="table-scroll">
        <table className="account-table">
          <thead>
            <tr>
              <th className="col-check">
                <input
                  ref={selectAllRef}
                  type="checkbox"
                  className="checkbox-input"
                  aria-label="全选当前筛选账号"
                  checked={allVisibleChecked}
                  onChange={(e) => onToggleSelectAll(visibleIds, e.target.checked)}
                />
              </th>
              <th>账号与策略</th>
              <th className="col-totp">实时 2FA</th>
              {showRemoteColumn && <th className="col-remote">中转站状态</th>}
              <th>执行结果</th>
              <th className="col-actions">操作</th>
            </tr>
          </thead>
          <tbody>
            {visibleAccounts.length === 0 ? (
              <tr>
                <td colSpan={showRemoteColumn ? 6 : 5}>
                  <div className="empty-state">
                    <Inbox size={32} strokeWidth={1.5} />
                    <p className="empty-state-title">
                      {accounts.length > 0 ? "没有匹配的账号" : "暂无本地账号"}
                    </p>
                    <p className="empty-state-desc">
                      {accounts.length > 0
                        ? "试试清空搜索关键词或切换状态筛选标签"
                        : "点击「+ 录入账号」单个添加或批量粘贴导入，即可启动自动化登入并回写 Sub2API"}
                    </p>
                  </div>
                </td>
              </tr>
            ) : (
              visibleAccounts.map((entry) => {
                const isRunning = Boolean(activeJob && entry.id === activeJob.current_entry_id);
                const isQueued = Boolean(activeJob && !isRunning && pendingIds.has(entry.id));
                const { pending, result, status } = getAccountOutcome(entry, job);
                const modeInfo = getModeBadgeInfo(entry);

                const totp = entry.totp_preview;
                const totpPeriod = totp?.period && totp.period > 0 ? totp.period : 30;
                const totpRemaining = totp
                  ? Math.max(0, totp.remaining - elapsedSeconds)
                  : null;
                const totpExpiring = totpRemaining !== null && totpRemaining <= 5;
                const totpPct =
                  totpRemaining !== null
                    ? Math.max(0, Math.min(100, (totpRemaining / totpPeriod) * 100))
                    : 0;

                let statusLabel: string;
                let statusTone: string;
                let displayMessage = "";
                let runAtText = "";

                if (isRunning && activeJob) {
                  const stepInfo = getJobStepInfo(activeJob.step);
                  statusLabel = stepInfo.label;
                  statusTone = stepInfo.tone;
                  if (activeJob.step === "waiting_user" && activeJob.waiting_reason) {
                    displayMessage = activeJob.waiting_reason;
                  } else if (
                    activeJob.step === "logging_in" &&
                    activeJob.login_stage === "switching_to_visible"
                  ) {
                    displayMessage = "正在将 Chrome 切到前台";
                  } else if (
                    activeJob.step === "logging_in" &&
                    activeJob.browser_visible === false
                  ) {
                    displayMessage = "正在后台隐藏运行 Chrome，需人工确认时会自动切到前台";
                  } else {
                    displayMessage = stepInfo.hint || "";
                  }
                } else if (isQueued) {
                  statusLabel = "排队中";
                  statusTone = "info";
                  displayMessage = "等待前面账号完成";
                } else {
                  const pillInfo = getStatusPillInfo(status);
                  statusLabel = pillInfo.label;
                  statusTone = pillInfo.tone;
                  displayMessage = result?.message || entry.last_message || "";
                  if (entry.last_run_at) {
                    runAtText = entry.last_run_at.replace("T", " ");
                  }
                }

                const reconcileErr =
                  status === "reconcile_required" ? reconcileMessages.get(entry.id) : undefined;
                const resultBusy = busyResultIds.has(entry.id);
                const needsRetryScheduling =
                  !pending && result?.stage === "written" && result.scheduling === "pending";
                const rowActionDisabled = locked || Boolean(pending) || status === "reconcile_required";
                const remoteMatch = remoteSyncComputation?.byEntryId.get(entry.id) ?? null;

                return (
                  <tr
                    key={entry.id}
                    data-entry-id={entry.id}
                    className={clsx(
                      isRunning && "row-running",
                      isQueued && "row-queued",
                      !isRunning && !isQueued && status === "banned" && "row-banned",
                    )}
                  >
                    <td className="col-check">
                      <input
                        type="checkbox"
                        className="checkbox-input"
                        aria-label={`选择 ${entry.email}`}
                        checked={selectedIds.has(entry.id)}
                        onChange={(e) => onToggleSelect(entry.id, e.target.checked)}
                      />
                    </td>

                    <td>
                      <div className="acct-cell">
                        <div className="acct-email-row">
                          <span className="acct-email mono" title={entry.email}>
                            {entry.email}
                          </span>
                        </div>
                        <div className="acct-meta-row">
                          <span className={`pill pill-${modeInfo.tone}`}>{modeInfo.label}</span>
                          {entry.display_name && (
                            <span className="meta-chip">{entry.display_name}</span>
                          )}
                          {entry.last_sub2api_account_id && (
                            <span className="meta-chip mono">
                              中转 #{entry.last_sub2api_account_id}
                            </span>
                          )}
                          {entry.sub2api_proxy_id && (
                            <span className="meta-chip mono">
                              出站代理 #{entry.sub2api_proxy_id}
                            </span>
                          )}
                          {entry.browser_proxy && (
                            <span className="meta-chip mono" title={entry.browser_proxy}>
                              独立浏览器代理
                            </span>
                          )}
                        </div>
                      </div>
                    </td>

                    <td className="col-totp">
                      {totp && totpRemaining !== null ? (
                        <button
                          type="button"
                          className={clsx("totp-cell-btn", totpExpiring && "is-expiring")}
                          data-testid={`totp-btn-${entry.id}`}
                          title="点击获取最新 2FA 验证码并复制"
                          onClick={() => onCopyTotp(entry.id)}
                        >
                          <span className="totp-cell-top">
                            <span className="totp-cell-code mono">
                              {formatTotpCode(totp.code)}
                            </span>
                            <span className="totp-cell-sec mono">{totpRemaining}s</span>
                          </span>
                          <span className="totp-bar-track" aria-hidden="true">
                            <span
                              className="totp-bar-fill"
                              style={{ width: `${totpPct}%` }}
                            />
                          </span>
                        </button>
                      ) : (
                        <span className="hint-text">未配置</span>
                      )}
                    </td>

                    {showRemoteColumn && (
                      <td className="col-remote">
                        {remoteMatch ? (
                          <div className="remote-cell">
                            <div className="result-badges">
                              <span className={`pill pill-${remoteMatch.tone}`}>
                                {remoteMatch.label}
                              </span>
                              {remoteMatch.remoteAccountId !== null && (
                                <span className="meta-chip mono">
                                  #{remoteMatch.remoteAccountId}
                                </span>
                              )}
                              {remoteMatch.remoteHealth?.planType && (
                                <span className="meta-chip">
                                  {remoteMatch.remoteHealth.planType}
                                </span>
                              )}
                            </div>
                            {remoteMatch.detail && (
                              <div className="remote-detail" title={remoteMatch.detail}>
                                {remoteMatch.detail}
                              </div>
                            )}
                          </div>
                        ) : (
                          <span className="hint-text">—</span>
                        )}
                      </td>
                    )}

                    <td>
                      <div className="result-cell">
                        <div className="result-badges">
                          <span className={`pill pill-${statusTone}`}>{statusLabel}</span>
                          {!isRunning && !isQueued && pending && (
                            <span className="pill pill-warning" title={pending.error}>
                              待补存
                            </span>
                          )}
                        </div>

                        {displayMessage && (
                          <div className="result-message" title={displayMessage}>
                            {displayMessage}
                          </div>
                        )}

                        {runAtText && (
                          <time
                            className="result-time mono"
                            dateTime={entry.last_run_at?.replace(" ", "T")}
                            title="上次执行时间"
                          >
                            {runAtText}
                          </time>
                        )}

                        {!isRunning && !isQueued && pending?.error && (
                          <div className="inline-msg err">{pending.error}</div>
                        )}

                        {!isRunning && !isQueued && reconcileErr && (
                          <div className="inline-msg err">{reconcileErr}</div>
                        )}

                        {!isRunning && !isQueued && (pending || status === "reconcile_required" || needsRetryScheduling) && (
                          <div className="result-actions">
                            {pending ? (
                              <button
                                type="button"
                                className="btn btn-secondary btn-xs"
                                title={pending.error}
                                disabled={locked || resultBusy}
                                onClick={() => onResultAction(entry.id, "retry-save")}
                              >
                                补存结果
                              </button>
                            ) : status === "reconcile_required" ? (
                              <>
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-xs"
                                  disabled={locked || resultBusy}
                                  onClick={() => onResultAction(entry.id, "reconcile")}
                                >
                                  自动核对
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-ghost btn-xs"
                                  disabled={locked || resultBusy}
                                  onClick={() => onOpenResolve(entry)}
                                >
                                  人工确认
                                </button>
                              </>
                            ) : needsRetryScheduling ? (
                              <button
                                type="button"
                                className="btn btn-secondary btn-xs"
                                disabled={locked || resultBusy}
                                onClick={() => onResultAction(entry.id, "retry-scheduling")}
                              >
                                重试开启调度
                              </button>
                            ) : null}
                          </div>
                        )}
                      </div>
                    </td>

                    <td className="col-actions">
                      <div className="row-actions">
                        <button
                          type="button"
                          className="btn btn-primary btn-xs"
                          disabled={rowActionDisabled}
                          onClick={() => onStartSingle(entry.id)}
                        >
                          登入
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-icon"
                          aria-label={`编辑 ${entry.email}`}
                          title="编辑账号"
                          disabled={locked}
                          onClick={() => onOpenEdit(entry)}
                        >
                          <Pencil size={13} />
                        </button>
                        <button
                          type="button"
                          className="btn btn-danger btn-icon"
                          aria-label={`删除 ${entry.email}`}
                          title="删除本地账号"
                          disabled={rowActionDisabled}
                          onClick={() => onDeleteAccount(entry.id)}
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
