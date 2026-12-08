import type { OAuthHelperApi } from "@shared/ipc";

export interface ApiErrorShape {
  message: string;
  status?: number;
  code?: string;
}

export function getRuntimeApi(): OAuthHelperApi | null {
  if (typeof window === "undefined") return null;
  return window.oauthHelper ?? null;
}

export function getErrorMessage(err: unknown, fallback = "操作失败，请稍后重试。"): string {
  if (err instanceof Error && err.message) {
    return err.message;
  }
  if (typeof err === "object" && err !== null && "message" in err) {
    const msg = (err as { message?: unknown }).message;
    if (typeof msg === "string" && msg.trim()) return msg;
  }
  if (typeof err === "string" && err.trim()) {
    return err;
  }
  return fallback;
}

export function getErrorStatus(err: unknown): number | undefined {
  if (typeof err === "object" && err !== null && "status" in err) {
    const status = (err as { status?: unknown }).status;
    if (typeof status === "number") return status;
  }
  return undefined;
}

export async function copyToClipboard(api: OAuthHelperApi, text: string): Promise<void> {
  if (!text) return;
  try {
    await api.writeClipboardText(text);
    return;
  } catch {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return;
    }
    throw new Error("复制失败，请检查剪贴板权限");
  }
}
