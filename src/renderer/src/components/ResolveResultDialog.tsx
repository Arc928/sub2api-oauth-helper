import { useEffect, useState, type FormEvent, type JSX } from "react";
import { X } from "lucide-react";
import type { ResolveAction, RunResult, SerializedAccount } from "@shared/types";
import { getErrorMessage } from "@renderer/api/client";

export interface ResolveResultDialogProps {
  account: SerializedAccount | null;
  result: RunResult | null;
  initialMessage?: string;
  onClose: () => void;
  onResolve: (entryId: string, action: ResolveAction, accountId: number | null) => Promise<void>;
}

export function ResolveResultDialog({
  account,
  result,
  initialMessage = "",
  onClose,
  onResolve,
}: ResolveResultDialogProps): JSX.Element | null {
  const [accountIdRaw, setAccountIdRaw] = useState("");
  const [message, setMessage] = useState("");
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!account) return;
    setAccountIdRaw(result?.account_id != null ? String(result.account_id) : "");
    setMessage(initialMessage);
    setSubmitting(false);
  }, [account, result, initialMessage]);

  useEffect(() => {
    if (!account) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape" && !submitting) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [account, submitting, onClose]);

  if (!account) return null;

  const isWriteStage = result?.stage === "write";

  const submitAction = async (action: ResolveAction): Promise<void> => {
    if (submitting) return;
    const parsedId = Number(accountIdRaw);
    if (action === "confirm_written" && (!Number.isSafeInteger(parsedId) || parsedId < 1)) {
      setMessage("请填写正整数账号 ID。");
      return;
    }
    setSubmitting(true);
    setMessage("");
    try {
      await onResolve(account.id, action, action === "confirm_written" ? parsedId : null);
      onClose();
    } catch (err) {
      setMessage(getErrorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmit = (event: FormEvent): void => {
    event.preventDefault();
    void submitAction("confirm_written");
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
        aria-labelledby="resolve-dialog-title"
      >
        <div className="modal-head">
          <h3 className="modal-title" id="resolve-dialog-title">
            人工确认写入结果
          </h3>
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            aria-label="关闭"
            disabled={submitting}
            onClick={onClose}
          >
            <X size={15} />
          </button>
        </div>

        <form onSubmit={handleSubmit}>
          <div className="modal-body">
            <p className="hint-text">
              请先在 Sub2API 核实 <strong className="mono">{account.email || "此账号"}</strong> 的写入结果。
              {result?.stage ? `（当前阶段：${result.stage}）` : ""}
            </p>

            {isWriteStage && (
              <label className="field">
                <span className="field-label">在 Sub2API 中核实的账号 ID</span>
                <input
                  type="number"
                  className="input mono"
                  min={1}
                  step={1}
                  placeholder="请输入正整数账号 ID"
                  value={accountIdRaw}
                  onChange={(e) => setAccountIdRaw(e.target.value)}
                />
              </label>
            )}

            {message && (
              <p className="inline-msg err" role="status" style={{ margin: 0 }}>
                {message}
              </p>
            )}
          </div>

          <div className="modal-footer">
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={submitting}
              onClick={onClose}
            >
              返回
            </button>
            <button
              type="button"
              className="btn btn-danger btn-sm"
              disabled={submitting}
              onClick={() => void submitAction("mark_not_written")}
            >
              确认未写入
            </button>
            {isWriteStage && (
              <button type="submit" className="btn btn-primary btn-sm" disabled={submitting}>
                确认已写入
              </button>
            )}
          </div>
        </form>
      </div>
    </div>
  );
}
