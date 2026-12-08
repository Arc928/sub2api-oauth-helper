import { useEffect, useMemo, useRef, type JSX } from "react";
import clsx from "clsx";
import {
  Pencil,
  Play,
  Plus,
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

export interface AccountQueueProps {
  accounts: SerializedAccount[];
  job: JobStatus | null;
  storageBlocked: boolean;
  elapsedSeconds: number;
  searchQuery: string;
  statusFilter: AccountStatusFilter;
  selectedIds: ReadonlySet<string>;
  reconcileMessages: ReadonlyMap<string, string>;
  busyResultIds: ReadonlySet<string>;
  onSearchChange: (value: string) => void;
  onStatusFilterChange: (filter: AccountStatusFilter) => void;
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
  selectedIds,
  reconcileMessages,
  busyResultIds,
  onSearchChange,
  onStatusFilterChange,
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
      if (!q) return true;
      const hay = [
        entry.email,
        entry.display_name,
        entry.target_account_id ? `#${entry.target_account_id}` : "",
        entry.last_sub2api_account_id ? `#${entry.last_sub2api_account_id}` : "",
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
  }, [accounts, job, statusFilter, searchQuery]);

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
  const deleteBannedDisabled = bannedTargets.length === 0 || locked;
  const batchRunDisabled = selectedIds.size === 0 || locked;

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
              <th>执行结果</th>
              <th className="col-actions">操作</th>
            </tr>
          </thead>
          <tbody>
            {visibleAccounts.length === 0 ? (
              <tr>
                <td colSpan={5}>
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
