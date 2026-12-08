import type { JSX } from "react";
import { AlertTriangle, RotateCcw, Trash2 } from "lucide-react";
import type { RecoverAction, StorageStatus } from "@shared/types";

export interface StorageRecoveryBannerProps {
  storage: StorageStatus | null;
  busy: boolean;
  message: { text: string; isError: boolean } | null;
  onRecover: (action: RecoverAction) => void;
}

export function StorageRecoveryBanner({
  storage,
  busy,
  message,
  onRecover,
}: StorageRecoveryBannerProps): JSX.Element | null {
  if (!storage?.load_error) return null;

  return (
    <section
      className="recovery-banner"
      aria-label="本地状态恢复"
      data-testid="storage-recovery-banner"
    >
      <div className="recovery-banner-left">
        <AlertTriangle size={18} className="recovery-banner-icon" />
        <div>
          <div className="recovery-banner-title">本地状态文件异常，写操作已锁定</div>
          <p className="recovery-banner-error" role="alert">
            {storage.load_error}
          </p>
        </div>
      </div>

      <div className="recovery-banner-actions">
        {storage.backup_available && (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={busy}
            onClick={() => onRecover("restore_backup")}
          >
            <RotateCcw size={13} />
            从备份恢复
          </button>
        )}
        <button
          type="button"
          className="btn btn-danger btn-sm"
          disabled={busy}
          onClick={() => onRecover("reset")}
        >
          <Trash2 size={13} />
          重置本地状态
        </button>
        {message?.text && (
          <span className={`inline-msg ${message.isError ? "err" : "ok"}`} role="status">
            {message.text}
          </span>
        )}
      </div>
    </section>
  );
}
