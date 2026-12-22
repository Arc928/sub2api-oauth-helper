import { useCallback, useMemo, useRef, useState } from "react";
import { hasUnsavedConfigChanges, uniquePositiveIds } from "@shared/backupInspect";
import { getConnectionSignature } from "@shared/connection";
import type { OAuthHelperApi } from "@shared/ipc";
import type { RemoteAccountView } from "@shared/remoteSync";
import {
  DEFAULT_CONFIG, type ConfigResponse, type RemoteGroup, type RemoteProxy,
  type Sub2APIConfig, type Sub2APIResource, type SyncOpenAIAccountsResponse, type TestConnectionResponse,
} from "@shared/types";
import { getErrorMessage } from "@renderer/api/client";
import type { ConnectionPillState } from "@renderer/components/TitleBar";
import { normalizeConfigResponse, parseGroupIdsRaw, parseNonNegativeSafeInt, toConfigPayload } from "@renderer/lib/config";
import { useRemoteSync } from "./useRemoteSync";
import type { ShowToast } from "./useToasts";

type ConnectionResultsMap = TestConnectionResponse["resources"];

interface ConnectionOptions {
  api: OAuthHelperApi;
  active: boolean;
  storageBlocked: boolean;
  showToast: ShowToast;
}

export function useConnection({ api, active, storageBlocked, showToast }: ConnectionOptions) {
  const [savedConfig, setSavedConfig] = useState<ConfigResponse | null>(null);
  const savedConfigRef = useRef<ConfigResponse | null>(null);
  const [draftConfig, setDraftConfig] = useState<Sub2APIConfig>(DEFAULT_CONFIG);
  const draftConfigRef = useRef<Sub2APIConfig>(DEFAULT_CONFIG);
  draftConfigRef.current = draftConfig;
  const [concurrencyRaw, setConcurrencyRaw] = useState(
    String(DEFAULT_CONFIG.default_concurrency),
  );
  const [priorityRaw, setPriorityRaw] = useState(String(DEFAULT_CONFIG.default_priority));
  const [groupIdsRaw, setGroupIdsRaw] = useState("");
  // Sub2API connection cache
  const [groups, setGroups] = useState<RemoteGroup[]>([]);
  const [proxies, setProxies] = useState<RemoteProxy[]>([]);
  const [sub2apiAccounts, setSub2apiAccounts] = useState<RemoteAccountView[]>([]);
  const [connectionResults, setConnectionResults] = useState<ConnectionResultsMap>({});
  const [connectionPill, setConnectionPill] = useState<ConnectionPillState>("idle");
  const testedConfigSigRef = useRef("");
  const connectionResultsRef = useRef<ConnectionResultsMap>({});

  const [savingConfig, setSavingConfig] = useState(false);
  const [testingConnection, setTestingConnection] = useState(false);
  const testingConnectionRef = useRef(false);
  const [configMsg, setConfigMsg] = useState<{ text: string; isError: boolean } | null>(null);

  const onSynced = useCallback((snapshot: SyncOpenAIAccountsResponse, signature: string) => {
    if (getConnectionSignature(draftConfigRef.current) === signature) setSub2apiAccounts(snapshot.accounts);
  }, []);
  const remote = useRemoteSync({ api, active, storageBlocked, savedConfig, showToast, onSynced });
  const { clearRemoteSync, load } = remote;

  const hydrateConfig = useCallback(
    (cfg: ConfigResponse | null | undefined) => {
      if (!cfg) return;
      const normalized = normalizeConfigResponse(cfg);
      const prevSavedSig = getConnectionSignature(savedConfigRef.current);
      const nextSig = getConnectionSignature(normalized);
      savedConfigRef.current = normalized;
      if (prevSavedSig && prevSavedSig !== nextSig) clearRemoteSync();
      if (prevSavedSig && prevSavedSig !== nextSig && testedConfigSigRef.current !== nextSig) {
        setSub2apiAccounts([]);
      }
      setSavedConfig(normalized);
      const { has_api_key, ...nextDraft } = normalized;
      draftConfigRef.current = nextDraft;
      setDraftConfig(nextDraft);
      setConcurrencyRaw(String(normalized.default_concurrency));
      setPriorityRaw(String(normalized.default_priority));
      setGroupIdsRaw(normalized.default_group_ids.join(","));
    },
    [clearRemoteSync],
  );

  const hasUnsavedChanges = useMemo(() => {
    if (!savedConfig) return false;
    const parsedConc = parseNonNegativeSafeInt(concurrencyRaw, 1000);
    const parsedPrio = parseNonNegativeSafeInt(priorityRaw, 10000);
    if (!parsedConc.ok || !parsedPrio.ok) return true;
    return hasUnsavedConfigChanges(savedConfig, toConfigPayload(draftConfig));
  }, [savedConfig, draftConfig, concurrencyRaw, priorityRaw]);

  // Config draft handlers
  const handleDraftChange = useCallback((patch: Partial<Sub2APIConfig>) => {
    const nextDraft = { ...draftConfigRef.current, ...patch };
    draftConfigRef.current = nextDraft;
    setDraftConfig(nextDraft);
  }, []);

  const handleConcurrencyRawChange = useCallback((raw: string) => {
    setConcurrencyRaw(raw);
    const parsed = parseNonNegativeSafeInt(raw, 1000);
    if (parsed.ok) {
      handleDraftChange({ default_concurrency: parsed.value });
    }
  }, [handleDraftChange]);

  const handlePriorityRawChange = useCallback((raw: string) => {
    setPriorityRaw(raw);
    const parsed = parseNonNegativeSafeInt(raw, 10000);
    if (parsed.ok) {
      handleDraftChange({ default_priority: parsed.value });
    }
  }, [handleDraftChange]);

  const handleGroupIdsRawChange = useCallback((raw: string) => {
    setGroupIdsRaw(raw);
    const parsed = parseGroupIdsRaw(raw);
    handleDraftChange({ default_group_ids: parsed });
  }, [handleDraftChange]);

  const handleToggleGroupChip = useCallback((groupId: number) => {
    const currentIds = draftConfigRef.current.default_group_ids;
    const exists = currentIds.includes(groupId);
    const nextIds = exists
      ? currentIds.filter((id) => id !== groupId)
      : uniquePositiveIds([...currentIds, groupId]);
    handleDraftChange({ default_group_ids: nextIds });
    setGroupIdsRaw(nextIds.join(","));
  }, [handleDraftChange]);

  const handleSaveConfig = useCallback(async () => {
    if (savingConfig || storageBlocked) return;
    setConfigMsg(null);
    const parsedConc = parseNonNegativeSafeInt(concurrencyRaw, 1000);
    if (!parsedConc.ok) {
      setConfigMsg({ text: "默认并发必须为 0 到 1000 之间的整数。", isError: true });
      return;
    }
    const parsedPrio = parseNonNegativeSafeInt(priorityRaw, 10000);
    if (!parsedPrio.ok) {
      setConfigMsg({ text: "默认优先级必须为 0 到 10000 之间的整数。", isError: true });
      return;
    }
    setSavingConfig(true);
    try {
      const prevSavedSig = getConnectionSignature(savedConfigRef.current);
      const payload = toConfigPayload({
        ...draftConfig,
        default_concurrency: parsedConc.value,
        default_priority: parsedPrio.value,
      });
      const res = await api.updateConfig(payload);
      hydrateConfig(res.config);
      const nextSaved = savedConfigRef.current;
      const nextSavedSig = getConnectionSignature(nextSaved);
      if (
        nextSavedSig !== prevSavedSig &&
        testedConfigSigRef.current === nextSavedSig &&
        connectionResultsRef.current.openai_accounts?.ok &&
        nextSaved?.base_url?.trim() &&
        nextSaved.has_api_key
      ) {
        await load("tested");
      }
      setConfigMsg({ text: "配置已保存", isError: false });
      showToast("中转站配置已保存", "ok");
    } catch (err) {
      const msg = getErrorMessage(err);
      setConfigMsg({ text: msg, isError: true });
      showToast(msg, "err");
    } finally {
      setSavingConfig(false);
    }
  }, [
    api,
    concurrencyRaw,
    draftConfig,
    hydrateConfig,
    priorityRaw,
    savingConfig,
    showToast,
    storageBlocked,
    load,
  ]);

  const resetConnectionCache = useCallback(() => {
    connectionResultsRef.current = {};
    testedConfigSigRef.current = "";
    setConnectionResults({});
    setGroups([]);
    setProxies([]);
    setSub2apiAccounts([]);
    setConnectionPill("idle");
    clearRemoteSync();
  }, [clearRemoteSync]);

  const handleTestConnection = useCallback(
    async (resources?: Sub2APIResource[]) => {
      if (testingConnectionRef.current) return;
      testingConnectionRef.current = true;
      setTestingConnection(true);

      const payload = toConfigPayload(draftConfig);
      const connReq = {
        base_url: payload.base_url,
        auth_mode: payload.auth_mode,
        api_key: payload.api_key,
      };
      const signature = getConnectionSignature(payload);
      if (signature !== testedConfigSigRef.current) {
        testedConfigSigRef.current = signature;
        connectionResultsRef.current = {};
        setConnectionResults({});
        setGroups([]);
        setProxies([]);
        setSub2apiAccounts([]);
      }

      setConfigMsg({ text: "正在测试连接…", isError: false });
      try {
        const res = await api.testSub2APIConnection({
          ...connReq,
          ...(resources ? { resources } : {}),
        });
        const nextResources: ConnectionResultsMap = { ...res.resources };
        let syncedOpenAIItems: RemoteAccountView[] | null = null;
        if (res.resources.openai_accounts?.ok) {
          syncedOpenAIItems = res.openai_accounts ?? res.resources.openai_accounts.items;
          nextResources.openai_accounts = {
            ...res.resources.openai_accounts,
            items: syncedOpenAIItems,
          };
        }
        const merged: ConnectionResultsMap = {
          ...connectionResultsRef.current,
          ...nextResources,
        };
        connectionResultsRef.current = merged;
        setConnectionResults(merged);

        if (res.resources.groups?.ok) {
          setGroups(res.groups ?? res.resources.groups.items);
        }
        if (res.resources.proxies?.ok) {
          setProxies(res.proxies ?? res.resources.proxies.items);
        }
        if (syncedOpenAIItems !== null) {
          setSub2apiAccounts(syncedOpenAIItems);
          const currentSaved = savedConfigRef.current;
          if (
            signature === getConnectionSignature(currentSaved) &&
            currentSaved?.base_url?.trim() &&
            currentSaved.has_api_key
          ) {
            await load("tested");
          }
        }

        const results = Object.values(merged).filter((item) => item !== undefined);
        const loaded = results.filter((item) => item.ok).length;
        if (results.length > 0 && loaded === results.length) {
          setConnectionPill("connected");
        } else if (loaded > 0) {
          setConnectionPill("partial");
        } else {
          setConnectionPill("error");
        }
        setConfigMsg({ text: "测试使用当前表单。可点击保存应用配置。", isError: false });
      } catch (err) {
        setConnectionPill("error");
        setConfigMsg({ text: getErrorMessage(err), isError: true });
      } finally {
        testingConnectionRef.current = false;
        setTestingConnection(false);
      }
    },
    [api, draftConfig, load],
  );

  return {
    remote, savedConfig, hydrateConfig, setConfigMsg, resetConnectionCache, sub2apiAccounts, connectionPill,
    settings: {
      draftConfig, concurrencyRaw, priorityRaw, groupIdsRaw, hasUnsavedChanges, storageBlocked,
      groups, proxies, connectionResults, savingConfig, testingConnection, configMsg,
      onDraftChange: handleDraftChange, onConcurrencyRawChange: handleConcurrencyRawChange,
      onPriorityRawChange: handlePriorityRawChange, onGroupIdsRawChange: handleGroupIdsRawChange,
      onToggleGroupChip: handleToggleGroupChip, onSaveConfig: handleSaveConfig, onTestConnection: handleTestConnection,
    },
  };
}
