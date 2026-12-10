import { useMemo, type JSX } from "react";
import clsx from "clsx";
import { Ban, CheckCircle2, KeyRound, Users, XCircle } from "lucide-react";
import type {
  JobControlAction,
  JobLogEvent,
  JobStatus,
  ResultAction,
  SerializedAccount,
} from "@shared/types";
import { getAccountOutcome } from "@renderer/lib/format";
import type {
  RemoteStatusFilter,
  RemoteSyncComputation,
  RemoteSyncSessionState,
} from "@renderer/lib/remoteSync";
import { AccountQueue, type AccountStatusFilter } from "./AccountQueue";
import { LoginConsole } from "./LoginConsole";

export interface WorkbenchViewProps {
  accounts: SerializedAccount[];
  job: JobStatus | null;
  logEvents: JobLogEvent[];
  logResetToken: number;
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
  jobMsg: { text: string; isError: boolean } | null;
  busyControl: string | null;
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
  onCancelJob: () => void;
  onControlJob: (action: JobControlAction) => void;
  onSubmitManualCallback: (callbackUrl: string) => Promise<boolean>;
  onCopyText: (text: string, label: string) => void;
  onCopyLogs: () => void;
}

export function WorkbenchView(props: WorkbenchViewProps): JSX.Element {
  const { accounts, job, statusFilter, onStatusFilterChange } = props;

  const stats = useMemo(() => {
    let withTotp = 0;
    let success = 0;
    let failed = 0;
    let banned = 0;
    for (const entry of accounts) {
      if (entry.has_totp) withTotp++;
      const { status } = getAccountOutcome(entry, job);
      if (status === "success") success++;
      else if (status === "error") failed++;
      else if (status === "banned") banned++;
    }
    return { total: accounts.length, withTotp, success, failed, banned };
  }, [accounts, job]);

  return (
    <div className="workbench-view">
      {/* Compact 5-Tile KPI Strip */}
      <section className="kpi-strip" aria-label="账号概览">
        <button
          type="button"
          className={clsx("kpi-tile", statusFilter === "all" && "is-active")}
          onClick={() => onStatusFilterChange("all")}
        >
          <span className="kpi-meta">
            <span className="kpi-label">本地账号</span>
            <span className="kpi-value mono" data-testid="stat-total">
              {stats.total}
            </span>
          </span>
          <span className="kpi-icon" aria-hidden="true">
            <Users size={15} />
          </span>
        </button>

        <button
          type="button"
          className="kpi-tile"
          onClick={() => onStatusFilterChange("all")}
        >
          <span className="kpi-meta">
            <span className="kpi-label">已配 2FA</span>
            <span className="kpi-value mono tone-accent" data-testid="stat-totp">
              {stats.withTotp}
            </span>
          </span>
          <span className="kpi-icon" aria-hidden="true">
            <KeyRound size={15} />
          </span>
        </button>

        <button
          type="button"
          className={clsx("kpi-tile", statusFilter === "success" && "is-active")}
          onClick={() => onStatusFilterChange("success")}
        >
          <span className="kpi-meta">
            <span className="kpi-label">最近成功</span>
            <span className="kpi-value mono tone-success" data-testid="stat-success">
              {stats.success}
            </span>
          </span>
          <span className="kpi-icon" aria-hidden="true">
            <CheckCircle2 size={15} />
          </span>
        </button>

        <button
          type="button"
          className={clsx("kpi-tile", statusFilter === "error" && "is-active")}
          onClick={() => onStatusFilterChange("error")}
        >
          <span className="kpi-meta">
            <span className="kpi-label">最近失败</span>
            <span className="kpi-value mono tone-danger" data-testid="stat-failed">
              {stats.failed}
            </span>
          </span>
          <span className="kpi-icon" aria-hidden="true">
            <XCircle size={15} />
          </span>
        </button>

        <button
          type="button"
          className={clsx("kpi-tile", statusFilter === "banned" && "is-active")}
          onClick={() => onStatusFilterChange("banned")}
        >
          <span className="kpi-meta">
            <span className="kpi-label">已封禁</span>
            <span className="kpi-value mono tone-banned" data-testid="stat-banned">
              {stats.banned}
            </span>
          </span>
          <span className="kpi-icon" aria-hidden="true">
            <Ban size={15} />
          </span>
        </button>
      </section>

      {/* Split Workspace: Account Queue + Docked Login Console */}
      <div className="workbench-split">
        <AccountQueue
          accounts={props.accounts}
          job={props.job}
          storageBlocked={props.storageBlocked}
          elapsedSeconds={props.elapsedSeconds}
          searchQuery={props.searchQuery}
          statusFilter={props.statusFilter}
          remoteSync={props.remoteSync}
          remoteSyncComputation={props.remoteSyncComputation}
          remoteFilter={props.remoteFilter}
          selectedIds={props.selectedIds}
          reconcileMessages={props.reconcileMessages}
          busyResultIds={props.busyResultIds}
          onSearchChange={props.onSearchChange}
          onStatusFilterChange={props.onStatusFilterChange}
          onRemoteFilterChange={props.onRemoteFilterChange}
          onSyncRemoteAccounts={props.onSyncRemoteAccounts}
          onSelectNeedsLogin={props.onSelectNeedsLogin}
          onOpenRemoteOnlyDialog={props.onOpenRemoteOnlyDialog}
          onOpenSettings={props.onOpenSettings}
          onToggleSelect={props.onToggleSelect}
          onToggleSelectAll={props.onToggleSelectAll}
          onOpenEntry={props.onOpenEntry}
          onStartSingle={props.onStartSingle}
          onStartBatchSelected={props.onStartBatchSelected}
          onOpenDeleteBanned={props.onOpenDeleteBanned}
          onOpenEdit={props.onOpenEdit}
          onDeleteAccount={props.onDeleteAccount}
          onCopyTotp={props.onCopyTotp}
          onResultAction={props.onResultAction}
          onOpenResolve={props.onOpenResolve}
        />

        <LoginConsole
          job={props.job}
          logEvents={props.logEvents}
          logResetToken={props.logResetToken}
          elapsedSeconds={props.elapsedSeconds}
          jobMsg={props.jobMsg}
          busyControl={props.busyControl}
          onCancelJob={props.onCancelJob}
          onControlJob={props.onControlJob}
          onSubmitManualCallback={props.onSubmitManualCallback}
          onCopyText={props.onCopyText}
          onCopyTotp={props.onCopyTotp}
          onCopyLogs={props.onCopyLogs}
        />
      </div>
    </div>
  );
}
