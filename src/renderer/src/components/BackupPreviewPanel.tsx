import type { JSX } from "react";
import clsx from "clsx";
import type { ImportStorageReport } from "@shared/types";
import { API_KEY_ACTION_INFO, formatConfigDiffValue } from "@renderer/lib/format";

export interface BackupPreviewPanelProps {
  report: ImportStorageReport;
}

export function BackupPreviewPanel({ report }: BackupPreviewPanelProps): JSX.Element {
  const cfgSummary = report.config_summary;
  const changes = Array.isArray(cfgSummary?.changes) ? cfgSummary.changes : [];
  const actionKey = cfgSummary?.api_key_action ?? "unchanged";
  const actionInfo = API_KEY_ACTION_INFO[actionKey] ?? {
    text: "保持不变",
    tone: "neutral" as const,
  };

  const duplicates = Array.isArray(report.duplicates) ? report.duplicates : [];
  const blocked = Array.isArray(report.blocked) ? report.blocked : [];
  const totalAccounts = Number(report.incoming_account_count ?? 0);

  return (
    <div
      className="backup-preview-panel"
      data-testid="backup-preview-panel"
      aria-live="polite"
    >
      {/* Config section */}
      <div className="backup-preview-section">
        <div className="backup-preview-head">
          <span>连接与默认配置</span>
          {!report.will_restore_config ? (
            <span className="pill pill-neutral">本次不恢复</span>
          ) : cfgSummary?.changed ? (
            <span className="pill pill-info">{changes.length} 项变更</span>
          ) : (
            <span className="pill pill-success">无变更</span>
          )}
        </div>

        {report.will_restore_config ? (
          <>
            <div
              className={clsx(
                "backup-key-note",
                actionInfo.tone === "ok" && "is-ok",
                actionInfo.tone === "warn" && "is-warn",
              )}
              data-testid="backup-key-note"
            >
              <span>密钥处理：{actionInfo.text}</span>
              {cfgSummary?.secrets_redacted && (
                <span className="pill pill-neutral">脱敏文件</span>
              )}
            </div>

            {cfgSummary?.connection_changed && (
              <p className="hint-text">
                连接参数将变更，导入后会清空已加载的分组/代理缓存，请重新测试连接。
              </p>
            )}

            {changes.length > 0 ? (
              <ul className="backup-diff-list">
                {changes.map((change) => {
                  const isRedacted = change.field === "api_key" || Boolean(change.redacted);
                  const isCleared = change.field === "api_key" && actionKey === "cleared";
                  const beforeText = formatConfigDiffValue(change.field, change.before, isRedacted);
                  const afterText = formatConfigDiffValue(change.field, change.after, isRedacted);
                  return (
                    <li
                      key={change.field}
                      className={clsx("backup-diff-item", isCleared && "is-warn")}
                    >
                      <span>{change.label || change.field}</span>
                      <span className="backup-diff-values mono">
                        <span className="diff-before">{beforeText}</span>
                        <span aria-hidden="true">→</span>
                        <span className="diff-after">{afterText}</span>
                      </span>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="hint-text">与当前已保存配置一致，无字段变更。</p>
            )}
          </>
        ) : (
          <p className="hint-text">
            未勾选「恢复连接与默认配置」，本地配置将保持不变。
          </p>
        )}
      </div>

      {/* Accounts section */}
      {report.has_accounts && (
        <div className="backup-preview-section">
          <div className="backup-preview-head">
            <span>账号队列</span>
            {report.will_import_accounts ? (
              <span className="pill pill-info">共 {totalAccounts} 个</span>
            ) : (
              <span className="pill pill-neutral">已跳过</span>
            )}
          </div>

          {report.will_import_accounts ? (
            <>
              <div className="backup-stats-row mono">
                <span className="backup-stat-chip">总计 {totalAccounts}</span>
                <span className="backup-stat-chip ok">新增 {Number(report.added ?? 0)}</span>
                <span
                  className={clsx(
                    "backup-stat-chip",
                    Number(report.overwritten ?? 0) > 0 && "warn",
                  )}
                >
                  覆盖 {Number(report.overwritten ?? 0)}
                </span>
                <span className="backup-stat-chip">跳过 {Number(report.skipped ?? 0)}</span>
              </div>

              {duplicates.length > 0 && (
                <div className="backup-preview-list">
                  <strong>重复邮箱（{duplicates.length}）：</strong>
                  <span className="mono">{duplicates.join("、")}</span>
                </div>
              )}

              {blocked.length > 0 && (
                <div className="backup-preview-list is-warn">
                  <strong>待处理受保护账号（已跳过 {blocked.length}）：</strong>
                  <span className="mono">{blocked.join("、")}</span>
                </div>
              )}
            </>
          ) : (
            <p className="hint-text">本次跳过账号导入（文件内含 {totalAccounts} 个账号）</p>
          )}
        </div>
      )}
    </div>
  );
}
