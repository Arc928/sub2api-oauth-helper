import { useEffect, useRef, useState, type JSX } from "react";
import { AlertTriangle, Trash2, X } from "lucide-react";
import type {
  BannedAccountDeletionItem,
  ConfigResponse,
  DeleteBannedResponse,
  SerializedAccount,
} from "@shared/types";
import { getErrorMessage } from "@renderer/api/client";

export interface DeleteBannedDialogState {
  targets: SerializedAccount[];
  scopedToSelection: boolean;
}

export interface DeleteBannedDialogProps {
  dialog: DeleteBannedDialogState | null;
  savedConfig: ConfigResponse | null;
  onClose: () => void;
  onConfirm: (entryIds: string[], deleteRemote: boolean) => Promise<DeleteBannedResponse>;
}

function buildTargetHint(account: SerializedAccount): string {
  const target = account.target_account_id;
  const last = account.last_sub2api_account_id;
  const id = target || last;
  if (target && last && target !== last) {
    return `目标 ID #${target} 与上次写入 ID #${last} 冲突`;
  }
  if (id) {
    return `Sub2API #${id}`;
  }
  return "按邮箱匹配 Sub2API";
}

export function buildDeleteBannedSummary(res: DeleteBannedResponse): string {
  let summary =
    `已删除本地 ${res.deleted_local_count} 个，Sub2API 已删除 ${res.deleted_remote_count} 个，` +
    `远端未找到 ${res.remote_not_found_count} 个，失败 ${res.failed_count} 个。`;
  if (res.skipped_ids.length) {
    summary += `另有 ${res.skipped_ids.length} 个账号已跳过。`;
  }
  if (res.storage_error) {
    summary += `本地保存失败：${res.storage_error}`;
  }
  return summary;
}

export function DeleteBannedDialog({
  dialog,
  savedConfig,
  onClose,
  onConfirm,
}: DeleteBannedDialogProps): JSX.Element | null {
  const [deleteRemote, setDeleteRemote] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ text: string; isError: boolean } | null>(null);
  const [retainedItems, setRetainedItems] = useState<BannedAccountDeletionItem[] | null>(null);
  const inFlightRef = useRef(false);

  useEffect(() => {
    if (!dialog) return;
    setDeleteRemote(true);
    setSubmitting(false);
    setStatusMsg(null);
    setRetainedItems(null);
    inFlightRef.current = false;
  }, [dialog]);

  useEffect(() => {
    if (!dialog) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape" && !submitting) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [dialog, submitting, onClose]);

  if (!dialog) return null;

  const isPartialResult = retainedItems !== null;
  const missingSub2ApiConfig = !savedConfig?.base_url?.trim() || !savedConfig?.has_api_key;

  const handleConfirm = async (): Promise<void> => {
    if (inFlightRef.current || submitting || isPartialResult || !dialog.targets.length) return;
    inFlightRef.current = true;
    setSubmitting(true);
    setStatusMsg({ text: "正在删除中，请稍候…", isError: false });
    try {
      const res = await onConfirm(
        dialog.targets.map((item) => item.id),
        deleteRemote,
      );
      const summary = buildDeleteBannedSummary(res);
      const success = res.ok && res.failed_count === 0;
      if (success) {
        onClose();
      } else {
        setRetainedItems(res.items.filter((item) => !item.local_deleted));
        setStatusMsg({ text: summary, isError: true });
      }
    } catch (err) {
      // Keep dialog open so the user can uncheck remote sync and retry local-only
      setStatusMsg({ text: getErrorMessage(err), isError: true });
    } finally {
      inFlightRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <div
        className="modal-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="delete-banned-title"
        aria-describedby="delete-banned-scope"
      >
        <div className="modal-head">
          <h3 className="modal-title" id="delete-banned-title">
            {isPartialResult
              ? "删除结果"
              : `确认删除 ${dialog.targets.length} 个已封禁账号？`}
          </h3>
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            aria-label="关闭弹窗"
            disabled={submitting}
            onClick={onClose}
          >
            <X size={15} />
          </button>
        </div>

        <div className="modal-body">
          {!isPartialResult && (
            <>
              <p className="hint-text" id="delete-banned-scope">
                {dialog.scopedToSelection
                  ? "本次仅处理勾选的已封禁账号。"
                  : "本次处理本地列表中的全部已封禁账号。"}
              </p>

              <ul className="dialog-list" aria-label="待删除账号">
                {dialog.targets.map((account) => (
                  <li key={account.id}>
                    <span className="mono">{account.email}</span>
                    <span className="hint-text">· {buildTargetHint(account)}</span>
                  </li>
                ))}
              </ul>

              <label className="check-row">
                <input
                  type="checkbox"
                  className="checkbox-input"
                  checked={deleteRemote}
                  disabled={submitting}
                  onChange={(e) => setDeleteRemote(e.target.checked)}
                />
                <span>同时从 Sub2API 中转站删除对应账号（物理删除，不可恢复）</span>
              </label>

              <p className="hint-text" data-testid="delete-banned-hint">
                {deleteRemote
                  ? "同步删除前会核实远端邮箱。若远端匹配多个账号、无法确认身份或删除失败，将保留本地记录。"
                  : "仅清理本地记录，Sub2API 中转站的账号会保留。"}
              </p>

              {deleteRemote && missingSub2ApiConfig && (
                <div className="unsaved-banner" style={{ padding: "8px 10px" }}>
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <AlertTriangle size={14} />
                    当前尚未配置完整的 Sub2API 连接信息，同步删除远端账号将会失败；可取消勾选仅清理本地。
                  </span>
                </div>
              )}
            </>
          )}

          {statusMsg && (
            <p
              className={`inline-msg ${statusMsg.isError ? "err" : "ok"}`}
              role="status"
              data-testid="delete-banned-msg"
              style={{ margin: 0 }}
            >
              {statusMsg.text}
            </p>
          )}

          {isPartialResult && (
            <ul className="dialog-list" aria-label="保留的账号">
              {retainedItems.map((item) => (
                <li key={item.entry_id || item.email}>
                  <span className="mono">{item.email}</span>
                  <span className="hint-text">{item.message}</span>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="modal-footer">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={submitting}
            onClick={onClose}
          >
            {isPartialResult ? "关闭" : "取消"}
          </button>
          {!isPartialResult && (
            <button
              type="button"
              className="btn btn-danger-solid btn-sm"
              disabled={submitting}
              onClick={() => void handleConfirm()}
            >
              <Trash2 size={13} />
              确认删除
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
