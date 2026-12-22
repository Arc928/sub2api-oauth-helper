import { useCallback, useRef, useState } from "react";
import type { OAuthHelperApi } from "@shared/ipc";
import type { JobControlAction, ResolveAction, ResultAction } from "@shared/types";
import { getErrorMessage, getErrorStatus } from "@renderer/api/client";
import type { useJobState } from "./useJobState";
import type { ShowToast } from "./useToasts";

interface JobActionOptions {
  api: OAuthHelperApi;
  state: ReturnType<typeof useJobState>;
  selectedIds: ReadonlySet<string>;
  markRemoteSyncStale: () => void;
  showToast: ShowToast;
}

export function useJobActions({ api, state, selectedIds, markRemoteSyncStale, showToast }: JobActionOptions) {
  const { jobRef, applyJobAndAccounts, runSerialized } = state;
  const [reconcileMessages, setReconcileMessages] = useState<Map<string, string>>(
    () => new Map(),
  );
  const [busyResultIds, setBusyResultIds] = useState<Set<string>>(() => new Set());

  const [jobMsg, setJobMsg] = useState<{ text: string; isError: boolean } | null>(null);
  const [busyControl, setBusyControl] = useState<string | null>(null);
  const busyControlRef = useRef<string | null>(null);

  // Job controls & results
  const handleStartJob = useCallback(
    async (entryIds: string[], toastLabel: string) => {
      setJobMsg(null);
      try {
        const snap = await runSerialized(() => api.startJob({ entry_ids: entryIds }));
        applyJobAndAccounts(snap);
        showToast(toastLabel, "ok");
      } catch (err) {
        const msg = getErrorMessage(err);
        setJobMsg({ text: msg, isError: true });
        showToast(msg, "err");
      }
    },
    [api, applyJobAndAccounts, runSerialized, showToast],
  );

  const handleStartSingle = useCallback(
    (id: string) => {
      void handleStartJob([id], "已启动登录任务");
    },
    [handleStartJob],
  );

  const handleStartBatchSelected = useCallback(() => {
    const ids = Array.from(selectedIds);
    if (!ids.length) {
      showToast("请先勾选至少一个账号", "warn");
      return;
    }
    void handleStartJob(ids, `已启动批量队列（共 ${ids.length} 个账号）`);
  }, [handleStartJob, selectedIds, showToast]);

  const handleCancelJob = useCallback(async () => {
    if (busyControlRef.current) return;
    busyControlRef.current = "cancel";
    setBusyControl("cancel");
    try {
      const snap = await runSerialized(() => api.cancelJob());
      applyJobAndAccounts(snap);
      showToast("正在取消当前任务...", "warn");
    } catch (err) {
      setJobMsg({ text: getErrorMessage(err), isError: true });
    } finally {
      busyControlRef.current = null;
      setBusyControl(null);
    }
  }, [api, applyJobAndAccounts, runSerialized, showToast]);

  const handleControlJob = useCallback(
    async (action: JobControlAction) => {
      if (busyControlRef.current) return;
      busyControlRef.current = action;
      setBusyControl(action);
      try {
        const snap = await runSerialized(() => api.controlJob(action));
        applyJobAndAccounts(snap);
        setJobMsg(null);
        if (action === "show-browser") {
          showToast("正在将 Chrome 切到前台...", "ok");
        }
      } catch (err) {
        setJobMsg({ text: getErrorMessage(err), isError: true });
      } finally {
        busyControlRef.current = null;
        setBusyControl(null);
      }
    },
    [api, applyJobAndAccounts, runSerialized, showToast],
  );

  const handleSubmitManualCallback = useCallback(
    async (callbackUrl: string): Promise<boolean> => {
      setJobMsg(null);
      if (!callbackUrl) {
        showToast("请先粘贴回调 URL", "warn");
        return false;
      }
      try {
        const currentJob = jobRef.current;
        const res = await runSerialized(() =>
          api.submitManualCallback({
            callback_url: callbackUrl,
            run_id: currentJob?.run_id ?? null,
            item_id: currentJob?.current_entry_id ?? null,
          }),
        );
        applyJobAndAccounts(res);
        if (res.authorized) {
          showToast("已接收当前授权回调", "ok");
        } else {
          showToast("当前授权已被拒绝，请查看运行日志", "warn");
        }
        return true;
      } catch (err) {
        const msg = getErrorMessage(err);
        setJobMsg({ text: msg, isError: true });
        showToast(msg, "err");
        return false;
      }
    },
    [api, applyJobAndAccounts, runSerialized, showToast],
  );

  const handleResultAction = useCallback(
    async (entryId: string, action: ResultAction) => {
      setBusyResultIds((prev) => {
        const next = new Set(prev);
        next.add(entryId);
        return next;
      });
      setJobMsg(null);
      try {
        const res = await runSerialized(() => api.handleResultAction(entryId, action));
        if (action === "reconcile") {
          setReconcileMessages((prev) => {
            if (!prev.has(entryId)) return prev;
            const next = new Map(prev);
            next.delete(entryId);
            return next;
          });
        }
        applyJobAndAccounts(res);
        if (action === "reconcile" || action === "retry-scheduling") {
          markRemoteSyncStale();
        }
        const pending = res.job?.pending_saves?.[entryId];
        const msg = pending ? `${res.result.message} ${pending.error}` : res.result.message;
        setJobMsg({ text: msg, isError: Boolean(pending) });
        showToast(msg, pending ? "warn" : "ok");
      } catch (err) {
        const msg = getErrorMessage(err);
        if (action === "reconcile" && getErrorStatus(err) === 409) {
          setReconcileMessages((prev) => {
            const next = new Map(prev);
            next.set(entryId, msg);
            return next;
          });
        }
        setJobMsg({ text: msg, isError: true });
        showToast(msg, "err");
      } finally {
        setBusyResultIds((prev) => {
          const next = new Set(prev);
          next.delete(entryId);
          return next;
        });
      }
    },
    [api, applyJobAndAccounts, markRemoteSyncStale, runSerialized, showToast],
  );

  const handleResolveResult = useCallback(
    async (entryId: string, action: ResolveAction, accountId: number | null) => {
      const data = await runSerialized(() =>
        api.resolveResult(entryId, { action, account_id: accountId }),
      );
      setReconcileMessages((prev) => {
        if (!prev.has(entryId)) return prev;
        const next = new Map(prev);
        next.delete(entryId);
        return next;
      });
      applyJobAndAccounts(data);
      markRemoteSyncStale();
      const pending = data.job?.pending_saves?.[entryId];
      setJobMsg({
        text: pending?.error || data.result.message,
        isError: Boolean(pending),
      });
    },
    [api, applyJobAndAccounts, markRemoteSyncStale, runSerialized],
  );

  return {
    setJobMsg, handleResolveResult,
    controls: {
      jobMsg, busyControl, busyResultIds, reconcileMessages,
      onStartSingle: handleStartSingle, onStartBatchSelected: handleStartBatchSelected,
      onCancelJob: handleCancelJob, onControlJob: handleControlJob,
      onResultAction: handleResultAction, onSubmitManualCallback: handleSubmitManualCallback,
    },
  };
}
