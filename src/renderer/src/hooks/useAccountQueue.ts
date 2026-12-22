import { useCallback, useState, type Dispatch, type SetStateAction } from "react";
import type { OAuthHelperApi } from "@shared/ipc";
import type {
  AccountCreateRequest, AccountUpdateRequest, BatchCreateResponse, BatchImportRequest, DeleteBannedResponse,
} from "@shared/types";
import { getErrorMessage } from "@renderer/api/client";
import { buildDeleteBannedSummary, type DeleteBannedDialogState } from "@renderer/components/DeleteBannedDialog";
import { getAccountOutcome } from "@renderer/lib/format";
import type { useJobState } from "./useJobState";
import type { ShowToast } from "./useToasts";

interface AccountQueueOptions {
  api: OAuthHelperApi;
  state: ReturnType<typeof useJobState>;
  storageBlocked: boolean;
  showToast: ShowToast;
  markRemoteSyncStale: () => void;
  setJobMsg: (message: { text: string; isError: boolean }) => void;
  selectedIds: Set<string>;
  setSelectedIds: Dispatch<SetStateAction<Set<string>>>;
}

export function useAccountQueue({
  api, state, storageBlocked, showToast, markRemoteSyncStale, setJobMsg, selectedIds, setSelectedIds,
}: AccountQueueOptions) {
  const { accounts, job, jobRef, refreshState, applyJobAndAccounts, runSerialized } = state;
  const [deleteBannedDialog, setDeleteBannedDialog] = useState<DeleteBannedDialogState | null>(
    null,
  );

  // Account operations
  const handleCreateAccount = useCallback(
    async (payload: AccountCreateRequest) => {
      await api.createAccount(payload);
      showToast("已添加账号到本地队列", "ok");
      await refreshState(false);
    },
    [api, refreshState, showToast],
  );

  const handleBatchCreate = useCallback(
    async (payload: BatchImportRequest): Promise<BatchCreateResponse> => {
      const res = await api.batchCreateAccounts(payload);
      showToast(`已导入 ${res.count} 个账号`, "ok");
      await refreshState(false);
      return res;
    },
    [api, refreshState, showToast],
  );

  const handleUpdateAccount = useCallback(
    async (entryId: string, payload: AccountUpdateRequest) => {
      await api.updateAccount(entryId, payload);
      showToast("账号修改已保存", "ok");
      await refreshState(false);
    },
    [api, refreshState, showToast],
  );

  const handleDeleteAccount = useCallback(
    async (id: string) => {
      try {
        await api.deleteAccount(id);
        setSelectedIds((prev) => {
          if (!prev.has(id)) return prev;
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
        showToast("已删除账号", "warn");
        await refreshState(false);
      } catch (err) {
        const msg = getErrorMessage(err);
        setJobMsg({ text: msg, isError: true });
        showToast(msg, "err");
      }
    },
    [api, refreshState, setJobMsg, setSelectedIds, showToast],
  );

  const handleOpenDeleteBanned = useCallback(() => {
    if (jobRef.current?.running || storageBlocked) return;
    const allBanned = accounts.filter(
      (entry) => getAccountOutcome(entry, job).status === "banned",
    );
    const selectedBanned = allBanned.filter((entry) => selectedIds.has(entry.id));
    const targets = selectedBanned.length > 0 ? selectedBanned : allBanned;
    if (!targets.length) return;
    setDeleteBannedDialog({
      targets,
      scopedToSelection: selectedBanned.length > 0,
    });
  }, [accounts, job, jobRef, selectedIds, storageBlocked]);

  const handleConfirmDeleteBanned = useCallback(
    async (entryIds: string[], deleteRemote: boolean): Promise<DeleteBannedResponse> => {
      const res = await runSerialized(() =>
        api.deleteBannedAccounts({ entry_ids: entryIds, delete_remote: deleteRemote }),
      );
      applyJobAndAccounts(res);
      if (res.deleted_remote_count > 0) {
        markRemoteSyncStale();
      }
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const id of res.deleted_ids) {
          next.delete(id);
        }
        return next;
      });
      const summary = buildDeleteBannedSummary(res);
      const success = res.ok && res.failed_count === 0;
      setJobMsg({ text: summary, isError: !success });
      showToast(
        summary,
        success ? "ok" : res.deleted_local_count || res.deleted_remote_count ? "warn" : "err",
      );
      return res;
    },
    [api, applyJobAndAccounts, markRemoteSyncStale, runSerialized, setJobMsg, setSelectedIds, showToast],
  );

  const handleSelectNeedsLogin = useCallback(
    (entryIds: string[]) => {
      if (!entryIds.length) return;
      setSelectedIds(new Set(entryIds));
      showToast(`已勾选 ${entryIds.length} 个未入库或异常账号`, "ok");
    },
    [setSelectedIds, showToast],
  );

  // Selection toggles
  const handleToggleSelect = useCallback((id: string, checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }, [setSelectedIds]);

  const handleToggleSelectAll = useCallback((visibleIds: string[], checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const id of visibleIds) {
        if (checked) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  }, [setSelectedIds]);

  return {
    handleCreateAccount, handleBatchCreate, handleUpdateAccount,
    deleteBannedDialog, setDeleteBannedDialog, handleConfirmDeleteBanned,
    queue: {
      selectedIds, onToggleSelect: handleToggleSelect, onToggleSelectAll: handleToggleSelectAll,
      onSelectNeedsLogin: handleSelectNeedsLogin, onOpenDeleteBanned: handleOpenDeleteBanned,
      onDeleteAccount: handleDeleteAccount,
    },
  };
}
