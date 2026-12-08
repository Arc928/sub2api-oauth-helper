import type { JSX } from "react";
import clsx from "clsx";

export type ToastTone = "ok" | "warn" | "err";

export interface ToastItem {
  id: number;
  message: string;
  tone: ToastTone;
}

export interface ToastStackProps {
  toasts: ToastItem[];
}

export function ToastStack({ toasts }: ToastStackProps): JSX.Element {
  return (
    <div className="toast-stack" aria-live="polite" data-testid="toast-stack">
      {toasts.map((toast) => (
        <div key={toast.id} className={clsx("toast-item", toast.tone)} role="status">
          <span className="toast-dot" aria-hidden="true" />
          <span>{toast.message}</span>
        </div>
      ))}
    </div>
  );
}
