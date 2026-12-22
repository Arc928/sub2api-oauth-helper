import { normalizeBaseUrl } from "./backupInspect";
import type { Sub2APIConfig } from "./types";

// Internal comparison only: the signature contains the administrator key.
export function getConnectionSignature(
  cfg: Pick<Sub2APIConfig, "base_url" | "auth_mode" | "api_key"> | null | undefined,
): string {
  if (!cfg) return "";
  return JSON.stringify({
    base_url: normalizeBaseUrl(cfg.base_url),
    auth_mode: cfg.auth_mode === "bearer" ? "bearer" : "api_key",
    api_key: cfg.api_key.trim(),
  });
}
