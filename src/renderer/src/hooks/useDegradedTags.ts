import { useCallback, useMemo, useState } from "react";
import { normalizeBaseUrl, uniquePositiveIds } from "@shared/backupInspect";
import type { ShowToast } from "./useToasts";

export interface DegradedTags {
  ids: ReadonlySet<number>;
  toggle: (id: number) => void;
}

const EMPTY: ReadonlySet<number> = new Set();

export function useDegradedTags(baseUrl: string, showToast: ShowToast): DegradedTags {
  const key = useMemo(() => {
    if (!URL.canParse(baseUrl)) return "";
    // Never use the connection signature: it contains the administrator token.
    const { origin, pathname } = new URL(baseUrl);
    return `sub2api-oauth-helper.degraded:${normalizeBaseUrl(origin + pathname)}`;
  }, [baseUrl]);
  const [saved, setSaved] = useState({ key: "", ids: EMPTY });
  const ids = useMemo(() => {
    if (!key) return EMPTY;
    if (saved.key === key) return saved.ids;
    try {
      const raw = window.localStorage.getItem(key);
      return raw ? new Set(uniquePositiveIds(JSON.parse(raw))) : EMPTY;
    } catch {
      return EMPTY;
    }
  }, [key, saved]);

  const toggle = useCallback((id: number) => {
    if (!key) return;
    const next = new Set(ids);
    if (!next.delete(id)) next.add(id);
    try {
      if (next.size) window.localStorage.setItem(key, JSON.stringify([...next]));
      else window.localStorage.removeItem(key);
    } catch {
      showToast("无法在本机保存降智标签，请检查存储权限或剩余空间。", "err");
      return;
    }
    setSaved({ key, ids: next });
  }, [ids, key, showToast]);

  return { ids, toggle };
}
