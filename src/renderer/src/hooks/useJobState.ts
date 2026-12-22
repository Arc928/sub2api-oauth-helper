import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { OAuthHelperApi } from "@shared/ipc";
import type { AppMeta, ConfigResponse, JobLogEvent, JobStatus, SerializedAccount, StorageStatus } from "@shared/types";
import { getErrorMessage } from "@renderer/api/client";
import type { ToastTone } from "@renderer/components/ToastStack";
import { getAccountOutcome, getJobStepInfo } from "@renderer/lib/format";
import type { ShowToast } from "./useToasts";

const MAX_LOG_EVENTS = 1000;

interface JobStateOptions {
  api: OAuthHelperApi;
  showToast: ShowToast;
  markRemoteSyncStale: () => void;
  onAccountsChanged: (before: SerializedAccount[], after: SerializedAccount[]) => void;
  hydrateConfig: (config: ConfigResponse) => void;
  setConfigMsg: (message: { text: string; isError: boolean }) => void;
  setStorage: (storage: StorageStatus) => void;
  setSelectedIds: Dispatch<SetStateAction<Set<string>>>;
}

export function useJobState({
  api, showToast, markRemoteSyncStale, onAccountsChanged, hydrateConfig, setConfigMsg, setStorage, setSelectedIds,
}: JobStateOptions) {
  const [meta, setMeta] = useState<AppMeta | null>(null);
  const [accounts, setAccounts] = useState<SerializedAccount[]>([]);
  const [job, setJob] = useState<JobStatus | null>(null);

  // Real-time log accumulation
  const [logEvents, setLogEvents] = useState<JobLogEvent[]>([]);
  const [logResetToken, setLogResetToken] = useState(0);
  const lastRunIdRef = useRef<string | undefined>(undefined);
  const droppedLogBeforeIdRef = useRef(0);
  const seenLogIdsRef = useRef<Set<number>>(new Set());
  const logEventsRef = useRef<JobLogEvent[]>([]);

  // 1-second local countdown offset
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const elapsedSecondsRef = useRef(0);
  elapsedSecondsRef.current = elapsedSeconds;

  // Refs for async serialization, monotonic snapshot epoch, & ticker checks
  const accountsRef = useRef<SerializedAccount[]>(accounts);
  accountsRef.current = accounts;
  const jobRef = useRef<JobStatus | null>(job);
  jobRef.current = job;
  const jobSyncRef = useRef<Promise<unknown>>(Promise.resolve());
  const snapshotEpochRef = useRef(0);
  const totpRefreshingRef = useRef(false);

  const applyJobAndAccounts = useCallback(
    (payload: {
      job?: JobStatus | null;
      accounts?: SerializedAccount[];
      storage?: StorageStatus;
    }) => {
      if (payload.storage !== undefined) {
        setStorage(payload.storage);
      }
      if (Array.isArray(payload.accounts) || payload.job !== undefined) {
        snapshotEpochRef.current += 1;
      }
      if (Array.isArray(payload.accounts)) {
        onAccountsChanged(accountsRef.current, payload.accounts);
        setAccounts(payload.accounts);
        accountsRef.current = payload.accounts;
      }
      setElapsedSeconds(0);
      elapsedSecondsRef.current = 0;

      if (payload.job === undefined) return;

      const prevJob = jobRef.current;
      const nextJob = payload.job;
      jobRef.current = nextJob;
      setJob(nextJob);

      if (prevJob?.running && nextJob && !nextJob.running) {
        markRemoteSyncStale();
        const tone: ToastTone =
          nextJob.step === "done" ? "ok" : nextJob.step === "error" ? "err" : "warn";
        showToast(getJobStepInfo(nextJob.step).label || "批次结束", tone);
      }

      if (!nextJob) return;

      const incomingEvents = Array.isArray(nextJob.events) ? nextJob.events : [];
      const isReset =
        lastRunIdRef.current !== nextJob.run_id || Boolean(nextJob.logs_reset);

      if (isReset) {
        const seen = new Set<number>();
        const deduped: JobLogEvent[] = [];
        for (const ev of incomingEvents) {
          if (!seen.has(ev.id)) {
            seen.add(ev.id);
            deduped.push(ev);
          }
        }
        const droppedCount = Math.max(0, deduped.length - MAX_LOG_EVENTS);
        droppedLogBeforeIdRef.current =
          droppedCount > 0 ? deduped[droppedCount - 1].id : 0;
        const trimmed = deduped.slice(-MAX_LOG_EVENTS);
        seenLogIdsRef.current = new Set(trimmed.map((ev) => ev.id));
        logEventsRef.current = trimmed;
        setLogEvents(trimmed);
        setLogResetToken((v) => v + 1);
        lastRunIdRef.current = nextJob.run_id;
      } else if (incomingEvents.length > 0) {
        const added = incomingEvents.filter(
          (ev) => !seenLogIdsRef.current.has(ev.id) && ev.id > droppedLogBeforeIdRef.current,
        );
        if (added.length > 0) {
          const combined = [...logEventsRef.current, ...added];
          const droppedCount = Math.max(0, combined.length - MAX_LOG_EVENTS);
          if (droppedCount > 0) {
            droppedLogBeforeIdRef.current = Math.max(
              droppedLogBeforeIdRef.current,
              combined[droppedCount - 1].id,
            );
          }
          const merged = combined.slice(-MAX_LOG_EVENTS);
          seenLogIdsRef.current = new Set(merged.map((ev) => ev.id));
          logEventsRef.current = merged;
          setLogEvents(merged);
        }
      }
    },
    [markRemoteSyncStale, onAccountsChanged, setStorage, showToast],
  );

  const runSerialized = useCallback(<T,>(operation: () => Promise<T>): Promise<T> => {
    const request = jobSyncRef.current.then(operation);
    jobSyncRef.current = request.catch(() => {});
    return request;
  }, []);

  const refreshState = useCallback(
    async (updateConfigDraft: boolean): Promise<void> => {
      await runSerialized(async () => {
        const epoch = snapshotEpochRef.current;
        const data = await api.getState();
        setMeta(data.meta ?? null);
        const isStale = snapshotEpochRef.current !== epoch;
        if (isStale) {
          if (data.storage !== undefined) {
            setStorage(data.storage);
          }
        } else {
          applyJobAndAccounts({
            storage: data.storage,
            accounts: data.accounts,
            job: data.job,
          });
        }
        if (updateConfigDraft) {
          hydrateConfig(data.config);
          const sourceAccounts = isStale ? accountsRef.current : (data.accounts || []);
          const validIds = new Set(sourceAccounts.map((item) => item.id));
          setSelectedIds((prev) => {
            let changed = false;
            const next = new Set<string>();
            for (const id of prev) {
              if (validIds.has(id)) next.add(id);
              else changed = true;
            }
            return changed ? next : prev;
          });
        }
      });
    },
    [api, runSerialized, applyJobAndAccounts, hydrateConfig, setSelectedIds, setStorage],
  );

  const refreshRunningJobSnapshot = useCallback(async (): Promise<void> => {
    await runSerialized(async () => {
      const epoch = snapshotEpochRef.current;
      const snap = await api.getJobStatus();
      if (snapshotEpochRef.current !== epoch) return;
      applyJobAndAccounts({
        job: snap.job,
        accounts: snap.accounts,
      });
    });
  }, [api, runSerialized, applyJobAndAccounts]);

  // Initial mount fetch + IPC job snapshot subscription
  useEffect(() => {
    let active = true;
    const unsubscribe = api.onJobSnapshot((snapshot) => {
      if (!active) return;
      applyJobAndAccounts({
        job: snapshot.job,
        accounts: snapshot.accounts,
      });
    });

    void refreshState(true).catch((err) => {
      if (!active) return;
      setConfigMsg({ text: `初始化加载失败: ${getErrorMessage(err)}`, isError: true });
    });

    return () => {
      active = false;
      unsubscribe();
    };
  }, [api, applyJobAndAccounts, refreshState, setConfigMsg]);

  // Local 1-second ticker for TOTP & wait countdowns without touching form inputs
  useEffect(() => {
    const timer = setInterval(() => {
      const currentAccounts = accountsRef.current;
      const currentJob = jobRef.current;
      const hasAnyTotp =
        currentAccounts.some((a) => Boolean(a.totp_preview)) ||
        Boolean(currentJob?.helper?.totp);
      const needsTick = hasAnyTotp || Boolean(currentJob?.running);
      if (!needsTick) return;

      const nextElapsed = elapsedSecondsRef.current + 1;
      elapsedSecondsRef.current = nextElapsed;
      setElapsedSeconds(nextElapsed);

      const accountsNeedRefresh = currentAccounts.some(
        (a) => a.totp_preview && a.totp_preview.remaining - nextElapsed <= 0,
      );
      const helperNeedsRefresh = Boolean(
        currentJob?.helper?.totp && currentJob.helper.totp.remaining - nextElapsed <= 0,
      );
      if ((accountsNeedRefresh || helperNeedsRefresh) && !totpRefreshingRef.current) {
        totpRefreshingRef.current = true;
        const refreshPromise = currentJob?.running
          ? refreshRunningJobSnapshot()
          : refreshState(false);
        void refreshPromise
          .catch(() => {})
          .finally(() => {
            totpRefreshingRef.current = false;
          });
      }
    }, 1000);

    return () => clearInterval(timer);
  }, [refreshRunningJobSnapshot, refreshState]);

  const attentionCount = useMemo(() => {
    let count = 0;
    for (const entry of accounts) {
      const { pending, result, status } = getAccountOutcome(entry, job);
      if (
        Boolean(pending) ||
        status === "reconcile_required" ||
        (result?.stage === "written" && result.scheduling === "pending")
      ) {
        count++;
      }
    }
    return count;
  }, [accounts, job]);

  return {
    meta, accounts, job, jobRef, logEvents, logResetToken, elapsedSeconds, attentionCount,
    refreshState, applyJobAndAccounts, runSerialized,
  };
}
