import type { JSX } from "react";
import clsx from "clsx";
import { Activity, FolderOpen, Moon, ShieldCheck, Sun } from "lucide-react";
import type { AppMeta, JobStatus } from "@shared/types";
import type { AppTheme } from "@renderer/lib/theme";

export type NavView = "workbench" | "entry" | "check" | "settings" | "backup";
export type ConnectionPillState = "idle" | "connected" | "partial" | "error";

const VIEW_TITLES: Record<NavView, string> = {
  workbench: "工作台",
  entry: "录入账号",
  check: "降智检测",
  settings: "连接与策略",
  backup: "配置与备份",
};

const CONN_LABELS: Record<ConnectionPillState, { label: string; toneClass: string }> = {
  idle: { label: "未测试连接", toneClass: "tone-neutral" },
  connected: { label: "已连接", toneClass: "tone-success" },
  partial: { label: "部分异常", toneClass: "tone-warning" },
  error: { label: "连接失败", toneClass: "tone-danger" },
};

export interface TitleBarProps {
  meta: AppMeta | null;
  activeView: NavView;
  connectionState: ConnectionPillState;
  job: JobStatus | null;
  theme: AppTheme;
  onNavigate: (view: NavView) => void;
  onToggleTheme: () => void;
  onRevealDataDir: () => void;
}

export function TitleBar({
  meta,
  activeView,
  connectionState,
  job,
  theme,
  onNavigate,
  onToggleTheme,
  onRevealDataDir,
}: TitleBarProps): JSX.Element {
  const isDarwin = meta
    ? meta.platform === "darwin"
    : typeof navigator !== "undefined" && /Mac/i.test(navigator.userAgent);
  const conn = CONN_LABELS[connectionState];
  const showJobJump = Boolean(job?.running && activeView !== "workbench");

  return (
    <header className={clsx("titlebar", isDarwin && "is-darwin")} data-testid="titlebar">
      <div className="titlebar-left">
        <span className="brand-mark" aria-hidden="true">
          <ShieldCheck size={14} strokeWidth={2.2} />
        </span>
        <span className="brand-title">Sub2API OAuth Helper</span>
        <span className="titlebar-sep" aria-hidden="true" />
        <span className="titlebar-context">{VIEW_TITLES[activeView]}</span>
      </div>

      <div className="titlebar-right titlebar-nodrag">
        {showJobJump && job && (
          <button
            type="button"
            className={clsx("job-jump-pill", job.step === "waiting_user" && "is-waiting")}
            onClick={() => onNavigate("workbench")}
            title="跳转到工作台控制台查看当前任务"
          >
            <Activity size={13} />
            <span className="mono">
              {job.step === "waiting_user"
                ? `等待人工操作 (${job.current_index}/${job.total_count})`
                : `运行中 ${job.current_index}/${job.total_count}`}
            </span>
          </button>
        )}

        <button
          type="button"
          className={clsx("conn-status-btn", conn.toneClass)}
          data-testid="conn-status-pill"
          onClick={() => onNavigate("settings")}
          title="查看或测试 Sub2API 连接"
        >
          <span
            className={clsx(
              "status-dot",
              connectionState === "partial" && "is-pulsing",
            )}
          />
          <span>{conn.label}</span>
        </button>

        <button
          type="button"
          className="icon-chrome-btn"
          onClick={onRevealDataDir}
          aria-label="打开数据目录"
          title={meta?.data_path ? `打开数据目录 (${meta.data_path})` : "打开本地数据目录"}
        >
          <FolderOpen size={15} />
        </button>

        <button
          type="button"
          className="icon-chrome-btn"
          onClick={onToggleTheme}
          aria-label={theme === "dark" ? "切换到浅色主题" : "切换到深色主题"}
          title={theme === "dark" ? "切换到浅色主题" : "切换到深色主题"}
        >
          {theme === "dark" ? <Sun size={15} /> : <Moon size={15} />}
        </button>
      </div>
    </header>
  );
}
