import { useEffect, useLayoutEffect, useRef, useState, type JSX } from "react";
import clsx from "clsx";
import {
  AlertTriangle,
  Clock,
  Copy,
  Monitor,
  Play,
  RefreshCw,
  SkipForward,
  Square,
  Terminal,
} from "lucide-react";
import type { JobControlAction, JobLogEvent, JobStatus, JobStep } from "@shared/types";
import {
  classifyLogTone,
  formatBatchInputNotes,
  formatLoginStageLine,
  formatTotpCode,
  getJobStepInfo,
  getStatusPillInfo,
} from "@renderer/lib/format";

export interface LoginConsoleProps {
  job: JobStatus | null;
  logEvents: JobLogEvent[];
  logResetToken: number;
  elapsedSeconds: number;
  jobMsg: { text: string; isError: boolean } | null;
  busyControl: string | null;
  onCancelJob: () => void;
  onControlJob: (action: JobControlAction) => void;
  onSubmitManualCallback: (callbackUrl: string) => Promise<boolean>;
  onCopyText: (text: string, label: string) => void;
  onCopyTotp: (entryId: string) => void;
  onCopyLogs: () => void;
}

type StepState = "idle" | "active" | "done" | "waiting" | "error";

function getStepperStates(step: JobStep | string | undefined): {
  nodes: [StepState, StepState, StepState, StepState];
  lines: [boolean, boolean, boolean];
} {
  const nodes: [StepState, StepState, StepState, StepState] = ["idle", "idle", "idle", "idle"];
  const lines: [boolean, boolean, boolean] = [false, false, false];

  if (step === "launching") {
    nodes[0] = "active";
  } else if (step === "logging_in") {
    nodes[0] = "done";
    lines[0] = true;
    nodes[1] = "active";
  } else if (step === "waiting_user") {
    nodes[0] = "done";
    lines[0] = true;
    nodes[1] = "waiting";
  } else if (step === "exchanging") {
    nodes[0] = "done";
    nodes[1] = "done";
    lines[0] = true;
    lines[1] = true;
    nodes[2] = "active";
  } else if (step === "done") {
    nodes[0] = "done";
    nodes[1] = "done";
    nodes[2] = "done";
    nodes[3] = "done";
    lines[0] = true;
    lines[1] = true;
    lines[2] = true;
  } else if (step === "error") {
    nodes[0] = "done";
    lines[0] = true;
    nodes[3] = "error";
  } else if (step === "cancelled" || step === "cancelling") {
    nodes[1] = "waiting";
  } else if (step === "reconcile_required" || step === "partial" || step === "interrupted") {
    nodes[3] = "waiting";
  }

  return { nodes, lines };
}

const STEP_LABELS = ["申请授权", "浏览器登录", "回写中转", "完成"] as const;

export function LoginConsole({
  job,
  logEvents,
  logResetToken,
  elapsedSeconds,
  jobMsg,
  busyControl,
  onCancelJob,
  onControlJob,
  onSubmitManualCallback,
  onCopyText,
  onCopyTotp,
  onCopyLogs,
}: LoginConsoleProps): JSX.Element {
  const [callbackUrl, setCallbackUrl] = useState("");
  const [submittingCallback, setSubmittingCallback] = useState(false);

  const logBoxRef = useRef<HTMLDivElement | null>(null);
  const wasAtBottomRef = useRef(true);
  const prevResetTokenRef = useRef(logResetToken);

  const handleLogScroll = (): void => {
    const el = logBoxRef.current;
    if (!el) return;
    wasAtBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 20;
  };

  useLayoutEffect(() => {
    const el = logBoxRef.current;
    if (!el) return;
    const isReset = prevResetTokenRef.current !== logResetToken;
    prevResetTokenRef.current = logResetToken;
    if (isReset || wasAtBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [logEvents, logResetToken]);

  useEffect(() => {
    if (!job?.accepts_callback) {
      setCallbackUrl("");
    }
  }, [job?.accepts_callback]);

  const stepInfo = getJobStepInfo(job?.step);
  const { nodes: stepNodes, lines: stepLines } = getStepperStates(job?.step);

  const items = job?.items ?? [];
  const totalCount = job?.total_count ?? 0;
  const finishedCount = items.filter((item) => !["pending", "running"].includes(item.status)).length;
  const remainingCount = Math.max(0, totalCount - finishedCount);

  const progressPct =
    totalCount > 0
      ? Math.max(
          0,
          Math.min(
            100,
            job?.running
              ? Math.max(
                  (finishedCount / totalCount) * 100,
                  (((job.current_index ?? 1) - 0.5) / totalCount) * 100,
                )
              : (finishedCount / totalCount) * 100,
          ),
        )
      : 0;

  const statsSummary =
    totalCount > 0 && job
      ? `成功 ${job.completed_count ?? 0} · 失败 ${job.failed_count ?? 0} · 已取消 ${job.cancelled_count ?? 0} · 待核对 ${job.reconcile_count ?? 0}` +
        (job.skipped_count ? ` · 已跳过 ${job.skipped_count}` : "") +
        (job.banned_count ? ` · 已封禁 ${job.banned_count}` : "") +
        (!job.running && remainingCount ? ` · 未开始 ${remainingCount}` : "")
      : "";

  const showWaitingBanner = Boolean(
    job?.running && job.step === "waiting_user" && job.waiting_reason,
  );
  const waitingTitle =
    job?.login_stage === "switching_to_visible" || job?.browser_visible === false
      ? "正在将 Chrome 切到前台"
      : "需要你在 Chrome 窗口中手动完成";

  const helper = job?.running ? job.helper : null;
  const helperTotp = helper?.totp ?? null;
  const helperTotpPeriod = helperTotp?.period && helperTotp.period > 0 ? helperTotp.period : 30;
  const helperTotpRemaining = helperTotp
    ? Math.max(0, helperTotp.remaining - elapsedSeconds)
    : null;
  const helperTotpExpiring = helperTotpRemaining !== null && helperTotpRemaining <= 5;
  const helperTotpPct =
    helperTotpRemaining !== null
      ? Math.max(0, Math.min(100, (helperTotpRemaining / helperTotpPeriod) * 100))
      : 0;

  const hasPendingItems = items.some((item) => item.status === "pending");
  const hasRetryableItems = items.some((item) =>
    ["error", "cancelled", "skipped"].includes(item.status),
  );

  const effectiveWaitRemaining =
    job && job.wait_remaining_seconds != null
      ? Math.max(0, job.wait_remaining_seconds - (job.running ? elapsedSeconds : 0))
      : null;

  const loginStageLine = job ? formatLoginStageLine(job, effectiveWaitRemaining) : "";
  const inputNotesLine = job ? formatBatchInputNotes(job) : "";

  const handleSubmitCallback = async (): Promise<void> => {
    if (submittingCallback || !job?.accepts_callback) return;
    setSubmittingCallback(true);
    try {
      const ok = await onSubmitManualCallback(callbackUrl.trim());
      if (ok) {
        setCallbackUrl("");
      }
    } finally {
      setSubmittingCallback(false);
    }
  };

  return (
    <aside className="console-pane" aria-label="实时登入控制台">
      <div className="console-head">
        <div className="console-head-title">
          <Terminal size={15} className="console-head-icon" />
          <span>实时登入控制台</span>
        </div>
        <span className={`pill pill-${stepInfo.tone}`} data-testid="job-step-pill">
          {stepInfo.label}
        </span>
      </div>

      <div className="console-body">
        {/* 4-Step Horizontal Stepper */}
        <div className="stepper" data-testid="job-stepper">
          {STEP_LABELS.map((label, idx) => (
            <div key={label} style={{ display: "contents" }}>
              <div className={clsx("step-node", stepNodes[idx] !== "idle" && stepNodes[idx])}>
                <span className="step-dot mono">{idx + 1}</span>
                <span className="step-label">{label}</span>
              </div>
              {idx < 3 && <div className={clsx("step-line", stepLines[idx] && "done")} />}
            </div>
          ))}
        </div>

        {/* Progress Panel */}
        <div className="progress-panel">
          <div className="progress-top">
            <span className="progress-email" data-testid="job-progress-text">
              {totalCount > 0 && job
                ? job.running
                  ? `进度 ${job.current_index} / ${totalCount} · ${job.current_email}`
                  : `最近队列：共 ${totalCount} 个`
                : "等待启动任务"}
            </span>
          </div>
          {statsSummary && (
            <div className="progress-stats mono" data-testid="job-stats-text">
              {statsSummary}
            </div>
          )}
          <div className="progress-meter">
            <div
              className="progress-meter-fill"
              style={{ width: `${progressPct}%` }}
            />
          </div>
        </div>

        {/* Waiting-for-user Alert Banner */}
        {showWaitingBanner && job && (
          <div className="waiting-banner" data-testid="waiting-banner" role="alert">
            <AlertTriangle size={16} className="waiting-banner-icon" />
            <div>
              <div className="waiting-title" data-testid="waiting-title">
                {waitingTitle}
              </div>
              <div className="waiting-reason" data-testid="waiting-reason">
                {job.waiting_reason}
              </div>
            </div>
          </div>
        )}

        {/* Current Account Helper Box */}
        {helper && (
          <div className="helper-box" data-testid="helper-box">
            <div className="helper-title">当前正在处理的凭据</div>
            <div className="helper-row">
              <span className="helper-key">登录邮箱</span>
              <div className="helper-val">
                <code className="mono">{helper.email}</code>
                <button
                  type="button"
                  className="btn btn-ghost btn-xs"
                  onClick={() => onCopyText(helper.email, "邮箱")}
                >
                  <Copy size={11} />
                  复制
                </button>
              </div>
            </div>

            <div className="helper-row">
              <span className="helper-key">登录密码</span>
              <div className="helper-val">
                <code className="mono" data-testid="helper-password-mask">
                  ••••••••••
                </code>
                <button
                  type="button"
                  className="btn btn-ghost btn-xs"
                  onClick={() => onCopyText(helper.password, "密码")}
                >
                  <Copy size={11} />
                  复制密码
                </button>
              </div>
            </div>

            {helperTotp && helperTotpRemaining !== null && (
              <div
                className={clsx("totp-spotlight", helperTotpExpiring && "is-expiring")}
                data-testid="helper-totp-spotlight"
              >
                <div className="totp-spotlight-top">
                  <span>实时 2FA 动态验证码</span>
                  <span className="mono">{helperTotpRemaining}s</span>
                </div>
                <div className="totp-spotlight-row">
                  <span
                    className={clsx("totp-big-code mono", helperTotpExpiring && "is-expiring")}
                  >
                    {formatTotpCode(helperTotp.code)}
                  </span>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => onCopyTotp(helper.entry_id)}
                  >
                    <Copy size={12} />
                    复制验证码
                  </button>
                </div>
                <div className="totp-bar-track">
                  <div
                    className={clsx("totp-bar-fill", helperTotpExpiring && "is-expiring")}
                    style={{ width: `${helperTotpPct}%` }}
                  />
                </div>
              </div>
            )}
          </div>
        )}

        {/* Control Actions */}
        <div className="actions-row">
          {job?.running && (
            <button
              type="button"
              className="btn btn-danger btn-sm"
              disabled={job.step === "cancelling" || busyControl === "cancel"}
              onClick={onCancelJob}
            >
              <Square size={12} />
              取消当前任务
            </button>
          )}

          {job?.can_show_browser && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              data-testid="btn-show-browser"
              disabled={busyControl === "show-browser"}
              onClick={() => onControlJob("show-browser")}
            >
              <Monitor size={13} />
              显示 Chrome 窗口
            </button>
          )}

          {job?.can_skip && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={busyControl === "skip"}
              onClick={() => onControlJob("skip")}
            >
              <SkipForward size={13} />
              跳过当前账号
            </button>
          )}

          {job?.can_extend_wait && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={busyControl === "extend-wait"}
              onClick={() => onControlJob("extend-wait")}
            >
              <Clock size={13} />
              延长等待 180 秒
            </button>
          )}

          {!job?.running && hasPendingItems && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={busyControl === "resume"}
              onClick={() => onControlJob("resume")}
            >
              <Play size={12} />
              续跑未执行项
            </button>
          )}

          {!job?.running && hasRetryableItems && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={busyControl === "retry-failed"}
              onClick={() => onControlJob("retry-failed")}
            >
              <RefreshCw size={12} />
              重试失败／未完成项
            </button>
          )}
        </div>

        {jobMsg?.text && (
          <div
            className={`inline-msg ${jobMsg.isError ? "err" : "ok"}`}
            role="status"
            data-testid="job-msg"
          >
            {jobMsg.text}
          </div>
        )}

        {/* Stage & Batch Notes */}
        {loginStageLine && (
          <p className="console-meta-line" data-testid="job-login-stage">
            {loginStageLine}
          </p>
        )}

        {inputNotesLine && (
          <p className="console-notes-line" data-testid="job-input-notes">
            {inputNotesLine}
          </p>
        )}

        {/* Manual Callback URL Fallback */}
        {job?.accepts_callback && (
          <details className="sub-collapse" data-testid="manual-callback-details">
            <summary>手动回调 URL 兜底（自动拦截异常时展开）</summary>
            <div className="sub-collapse-body">
              <div className="input-row">
                <input
                  type="text"
                  className="input mono"
                  aria-label="手动回调 URL"
                  placeholder="http://localhost:1455/auth/callback?code=...&state=..."
                  value={callbackUrl}
                  onChange={(e) => setCallbackUrl(e.target.value)}
                />
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={!job.accepts_callback || submittingCallback}
                  onClick={() => void handleSubmitCallback()}
                >
                  提交回调
                </button>
              </div>
            </div>
          </details>
        )}

        {/* Collapsible Batch Items List */}
        {items.length > 0 && (
          <details className="sub-collapse" data-testid="job-items">
            <summary>批次条目（{items.length}）</summary>
            <div className="sub-collapse-body">
              <ul className="batch-items-list" data-testid="job-items-list">
                {items.map((item) => {
                  const pill =
                    item.status === "pending"
                      ? { label: "待运行", tone: "neutral" }
                      : item.status === "running"
                        ? { label: "运行中", tone: "info" }
                        : getStatusPillInfo(item.status);
                  return (
                    <li key={item.entry_id || item.email} className="batch-item-row">
                      <div className="batch-item-main">
                        <span className="mono">{item.email}</span>
                        <span className={`pill pill-${pill.tone}`}>{pill.label}</span>
                        {item.account_id ? (
                          <span className="meta-chip mono">#{item.account_id}</span>
                        ) : null}
                        {item.message ? (
                          <span className="hint-text">{item.message}</span>
                        ) : null}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </div>
          </details>
        )}

        {/* Real-time Logs */}
        <div className="log-section">
          <div className="log-head">
            <span className="field-label">运行日志</span>
            <button
              type="button"
              className="btn btn-ghost btn-xs"
              onClick={onCopyLogs}
            >
              <Copy size={11} />
              复制日志
            </button>
          </div>
          <div
            ref={logBoxRef}
            className="log-box mono"
            data-testid="job-logs"
            onScroll={handleLogScroll}
          >
            {logEvents.length === 0 ? (
              <div className="log-empty">尚未运行任务。点击左侧任意账号的「登入」开始。</div>
            ) : (
              logEvents.map((event) => {
                const tone = classifyLogTone(event.message);
                return (
                  <div
                    key={event.id}
                    className={clsx("log-line", tone !== "plain" && tone)}
                  >
                    {event.time && <span className="log-ts">[{event.time}]</span>}
                    <span>{event.message}</span>
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>
    </aside>
  );
}
