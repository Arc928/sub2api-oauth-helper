import { useEffect, useMemo, useState, type JSX } from "react";
import clsx from "clsx";
import { Copy, Inbox, Search, X } from "lucide-react";
import type {
  RemoteHealthCategory,
  RemoteOnlyAccountItem,
} from "@shared/remoteSync";
import { HEALTH_FILTERS } from "@renderer/lib/remoteSync";
import { RemoteAccountMetrics } from "./RemoteAccountMetrics";

export interface RemoteOnlyAccountsDialogProps {
  open: boolean;
  baseUrl: string;
  syncedAt: string | null;
  items: RemoteOnlyAccountItem[];
  degradedIds: ReadonlySet<number>;
  onClose: () => void;
  onCopyText: (text: string, label: string) => void;
}

type RemoteOnlyCategoryFilter = "all" | RemoteHealthCategory;

export function RemoteOnlyAccountsDialog({
  open,
  baseUrl,
  syncedAt,
  items,
  degradedIds,
  onClose,
  onCopyText,
}: RemoteOnlyAccountsDialogProps): JSX.Element | null {
  const [query, setQuery] = useState("");
  const [categoryFilter, setCategoryFilter] = useState<RemoteOnlyCategoryFilter>("all");

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setCategoryFilter("all");
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  const counts = useMemo(() => {
    const map: Record<RemoteOnlyCategoryFilter, number> = {
      all: items.length,
      healthy: 0,
      error: 0,
      paused: 0,
      limited: 0,
    };
    for (const item of items) {
      map[item.health.category]++;
    }
    return map;
  }, [items]);

  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((item) => {
      if (categoryFilter !== "all" && item.health.category !== categoryFilter) {
        return false;
      }
      if (!q) return true;
      const errMsg =
        typeof item.account.error_message === "string" ? item.account.error_message : "";
      const hay = [
        `#${item.account.id}`,
        String(item.account.id),
        item.account.name ?? "",
        item.health.displayEmail,
        item.health.label,
        item.health.detail,
        item.health.planType,
        item.health.groupLabel,
        degradedIds.has(item.account.id) ? "降智" : "",
        errMsg,
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
  }, [items, categoryFilter, query, degradedIds]);

  if (!open) return null;

  return (
    <div
      className="modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="modal-panel is-wide"
        role="dialog"
        aria-modal="true"
        aria-labelledby="remote-only-title"
        aria-describedby="remote-only-desc"
      >
        <div className="modal-head">
          <h3 className="modal-title" id="remote-only-title">
            仅在中转站存在的 OpenAI OAuth 账号 ({items.length})
          </h3>
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            aria-label="关闭弹窗"
            onClick={onClose}
          >
            <X size={15} />
          </button>
        </div>

        <div className="modal-body">
          <div className="remote-only-meta" id="remote-only-desc">
            {baseUrl && (
              <span className="meta-chip mono" title={baseUrl}>
                {baseUrl}
              </span>
            )}
            {syncedAt && (
              <span className="meta-chip mono" title={`同步时间：${syncedAt}`}>
                {syncedAt}
              </span>
            )}
            <span className="hint-text">
              这些账号存在于当前 Sub2API 中转站，但尚未录入本地账号队列（只读展示）
            </span>
          </div>

          <div className="remote-only-controls">
            <div className="search-field remote-only-search">
              <Search size={13} className="search-field-icon" aria-hidden="true" />
              <input
                type="text"
                className="search-input"
                aria-label="筛选仅中转站账号"
                placeholder="筛选邮箱 / 名称 / 分组 / #ID / 错误信息..."
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>

            <div className="filter-pills" role="tablist" aria-label="仅中转站账号状态筛选">
              {HEALTH_FILTERS.map((tab) => (
                <button
                  key={tab.key}
                  type="button"
                  role="tab"
                  aria-selected={categoryFilter === tab.key}
                  className={clsx("filter-pill", categoryFilter === tab.key && "is-active")}
                  data-remote-only-filter={tab.key}
                  onClick={() => setCategoryFilter(tab.key)}
                >
                  <span>{tab.label}</span>
                  <span className="filter-pill-count mono">{counts[tab.key]}</span>
                </button>
              ))}
            </div>
          </div>

          {filteredItems.length === 0 ? (
            <div className="empty-state">
              <Inbox size={26} strokeWidth={1.5} />
              <p className="empty-state-title">没有匹配的仅中转站账号</p>
              <p className="empty-state-desc">试试清空搜索关键词或切换状态筛选标签</p>
            </div>
          ) : (
            <ul className="remote-only-list" aria-label="仅中转站账号列表">
              {filteredItems.map(({ account, health }) => (
                <li key={account.id} className="remote-only-item">
                  <div className="remote-only-item-main">
                    <div className="remote-only-item-head">
                      <span className="meta-chip mono">#{account.id}</span>
                      {account.name && (
                        <strong className="remote-only-item-name">{account.name}</strong>
                      )}
                      <span className={`pill pill-${health.tone}`}>{health.label}</span>
                      {degradedIds.has(account.id) && <span className="pill pill-warning" title="本机手动标签">降智</span>}
                      {health.planType && <span className="meta-chip">{health.planType}</span>}
                    </div>

                    <div className="remote-only-item-email">
                      <span className="mono">{health.displayEmail || "未记录邮箱"}</span>
                      {health.lastUsedAt && (
                        <span className="hint-text mono">最近使用 {health.lastUsedAt}</span>
                      )}
                    </div>

                    {health.detail && (
                      <div className="remote-detail" title={health.detail}>
                        {health.detail}
                      </div>
                    )}
                  </div>

                  <div className="remote-only-item-actions">
                    <button
                      type="button"
                      className="btn btn-ghost btn-xs"
                      aria-label={`复制账号 ID #${account.id}`}
                      onClick={() => onCopyText(String(account.id), "账号 ID")}
                    >
                      <Copy size={11} />
                      <span>#{account.id}</span>
                    </button>
                    {health.displayEmail && (
                      <button
                        type="button"
                        className="btn btn-ghost btn-xs"
                        aria-label={`复制邮箱 ${health.displayEmail}`}
                        onClick={() => onCopyText(health.displayEmail, "邮箱")}
                      >
                        <Copy size={11} />
                        <span>复制邮箱</span>
                      </button>
                    )}
                  </div>
                  <RemoteAccountMetrics account={account} health={health} />
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="modal-footer">
          <span className="hint-text mono" style={{ marginRight: "auto" }}>
            显示 {filteredItems.length} / {items.length} 项
          </span>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
    </div>
  );
}
