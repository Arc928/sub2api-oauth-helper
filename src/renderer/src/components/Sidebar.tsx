import type { JSX } from "react";
import clsx from "clsx";
import {
  DatabaseBackup,
  FolderOpen,
  LayoutDashboard,
  Lock,
  ScanEye,
  SlidersHorizontal,
  UserPlus,
} from "lucide-react";
import type { AppMeta } from "@shared/types";
import type { NavView } from "./TitleBar";

export interface SidebarProps {
  activeView: NavView;
  accountsCount: number;
  attentionCount: number;
  jobRunning: boolean;
  hasUnsavedConfig: boolean;
  meta: AppMeta | null;
  onNavigate: (view: NavView) => void;
  onRevealDataDir: () => void;
}

export function Sidebar({
  activeView,
  accountsCount,
  attentionCount,
  jobRunning,
  hasUnsavedConfig,
  meta,
  onNavigate,
  onRevealDataDir,
}: SidebarProps): JSX.Element {
  return (
    <aside className="sidebar" aria-label="主导航">
      <nav className="sidebar-nav">
        <div className="sidebar-section-label">导航</div>

        <button
          type="button"
          className={clsx("nav-item", activeView === "workbench" && "is-active")}
          aria-current={activeView === "workbench" ? "page" : undefined}
          onClick={() => onNavigate("workbench")}
        >
          <span className="nav-item-main">
            <LayoutDashboard size={15} className="nav-icon" />
            <span>工作台</span>
          </span>
          <span className="nav-meta">
            {jobRunning ? (
              <span className="nav-dot is-running" title="登录任务运行中" />
            ) : attentionCount > 0 ? (
              <span className="nav-dot" title={`${attentionCount} 个账号待处理`} />
            ) : null}
            <span className="nav-badge mono">{accountsCount}</span>
          </span>
        </button>

        <button
          type="button"
          className={clsx("nav-item", activeView === "entry" && "is-active")}
          aria-current={activeView === "entry" ? "page" : undefined}
          onClick={() => onNavigate("entry")}
        >
          <span className="nav-item-main">
            <UserPlus size={15} className="nav-icon" />
            <span>录入账号</span>
          </span>
        </button>

        <button
          type="button"
          className={clsx("nav-item", activeView === "check" && "is-active")}
          aria-current={activeView === "check" ? "page" : undefined}
          onClick={() => onNavigate("check")}
        >
          <span className="nav-item-main">
            <ScanEye size={15} className="nav-icon" />
            <span>降智检测</span>
          </span>
        </button>

        <button
          type="button"
          className={clsx("nav-item", activeView === "settings" && "is-active")}
          aria-current={activeView === "settings" ? "page" : undefined}
          onClick={() => onNavigate("settings")}
        >
          <span className="nav-item-main">
            <SlidersHorizontal size={15} className="nav-icon" />
            <span>连接与策略</span>
          </span>
          {hasUnsavedConfig && (
            <span
              className="nav-dot"
              data-testid="nav-settings-unsaved-dot"
              title="有未保存的配置修改"
            />
          )}
        </button>

        <button
          type="button"
          className={clsx("nav-item", activeView === "backup" && "is-active")}
          aria-current={activeView === "backup" ? "page" : undefined}
          onClick={() => onNavigate("backup")}
        >
          <span className="nav-item-main">
            <DatabaseBackup size={15} className="nav-icon" />
            <span>配置与备份</span>
          </span>
        </button>
      </nav>

      <div className="sidebar-footer">
        <button
          type="button"
          className="sidebar-data-btn"
          onClick={onRevealDataDir}
          title={meta?.data_path || "打开 state.json 所在目录"}
        >
          <FolderOpen size={14} />
          <span>打开数据目录</span>
        </button>

        <div className="sidebar-security">
          <Lock size={12} />
          <span>仅本机存储 · 零端口暴露</span>
        </div>

        <div className="sidebar-version mono">
          <span>Desktop</span>
          <span>v{meta?.version || "0.1.0"}</span>
        </div>
      </div>
    </aside>
  );
}
