import { memo, type JSX } from "react";
import type { RemoteOpenAIAccount } from "@shared/types";
import type { RemoteAccountHealth } from "@renderer/lib/remoteSync";

const STATUS_LABELS: Record<string, string> = {
  active: "启用",
  inactive: "停用",
  disabled: "停用",
  error: "异常",
  expired: "过期",
};

interface RemoteAccountMetricsProps {
  account: RemoteOpenAIAccount;
  health: RemoteAccountHealth;
}

export const RemoteAccountMetrics = memo(function RemoteAccountMetrics({
  account,
  health,
}: RemoteAccountMetricsProps): JSX.Element {
  const status = typeof account.status === "string" ? account.status.trim().toLowerCase() : "";
  const { current_concurrency: current, concurrency: limit, schedulable, priority } = account;
  const { groupLabel, usageWindows, usageUpdatedAt, sessionWindow } = health;

  return (
    <div className="remote-metrics">
      <span className="remote-groups">
        分组 <strong title={groupLabel}>{groupLabel}</strong>
      </span>
      <span className="remote-account-status" title={`账号状态：${status || "未知"}`}>
        状态 <strong>{Object.hasOwn(STATUS_LABELS, status) ? STATUS_LABELS[status] : status || "未知"}</strong>
      </span>
      <span title="并发容量：当前占用 / 上限">
        容量 <strong className="mono">
          {Number.isSafeInteger(current) ? current : "—"}/{Number.isSafeInteger(limit) ? limit : "—"}
        </strong>
      </span>
      <span className="remote-usage">
        用量窗口
        {usageWindows.length === 0 && <strong title={sessionWindow}>{sessionWindow || "暂无数据"}</strong>}
        {usageWindows.map(({ label, percent, resetAt }) => {
          const detail = [
            `${label} 已用 ${percent}%`,
            resetAt && `重置时间：${resetAt}`,
            usageUpdatedAt && `采样时间：${usageUpdatedAt}`,
            sessionWindow,
          ].filter(Boolean).join("\n");
          return (
            <span key={label} className="usage-window mono" title={detail}>
              {label}
              <span className="usage-track" aria-hidden="true">
                <span style={{
                  width: `${Math.min(100, percent)}%`,
                  background: percent >= 100 ? "var(--danger)" : percent >= 80 ? "var(--warning)" : "var(--info)",
                }} />
              </span>
              <strong>{Math.round(percent * 10) / 10}%</strong>
            </span>
          );
        })}
      </span>
      <span className="remote-schedule">
        调度 <strong data-enabled={schedulable}>
          {schedulable === true ? "开启" : schedulable === false ? "关闭" : "未知"}
        </strong>
        {Number.isSafeInteger(priority) && <span className="mono" title={`调度优先级：${priority}`}>P{priority}</span>}
      </span>
    </div>
  );
});
