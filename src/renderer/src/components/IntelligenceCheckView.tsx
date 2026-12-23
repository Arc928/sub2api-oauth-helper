import { useEffect, useLayoutEffect, useMemo, useRef, useState, type JSX } from "react";
import clsx from "clsx";
import { Play, RefreshCw, Square } from "lucide-react";
import {
  INTELLIGENCE_CHECK_PROMPT, MAX_CHECK_CONCURRENCY, MODEL_ID, REASONING_EFFORTS,
  type ReasoningEffort,
} from "@shared/intelligenceCheck";
import type { OAuthHelperApi } from "@shared/ipc";
import type { RemoteAccountView } from "@shared/remoteSync";
import { getErrorMessage } from "@renderer/api/client";
import type { RemoteSyncSessionState } from "@renderer/lib/remoteSync";
import type { DegradedTags } from "@renderer/hooks/useDegradedTags";
import { CheckAccountPicker } from "./CheckAccountPicker";
import { CheckResults, type CheckBatch, type Outcome, type RunState } from "./CheckResults";

interface CheckProps {
  active: boolean;
  remoteSync: RemoteSyncSessionState;
  tags: DegradedTags;
  canSync: boolean;
  autoSyncEnabled: boolean;
  onSync: (trigger: "manual" | "auto") => Promise<void>;
  onOpenSettings: () => void;
  onLoadModels: OAuthHelperApi["listCheckModels"];
  onRun: OAuthHelperApi["runIntelligenceCheck"];
  onCancel: OAuthHelperApi["cancelIntelligenceCheck"];
  onCopyText: (text: string, label: string) => void;
}

const EFFORT_LABELS: Record<ReasoningEffort, string> = {
  none: "关闭", minimal: "极低", low: "低", medium: "中", high: "高", xhigh: "极高", max: "最高",
};

const NO_ACCOUNTS: RemoteAccountView[] = [];
type CheckAccount = RemoteAccountView & { checkIdentity: string };

function isCheckable(account: RemoteAccountView): account is CheckAccount {
  return Boolean(account.checkIdentity && !account.checkUnavailableReason);
}

export function IntelligenceCheckView({
  active, remoteSync, tags, canSync, autoSyncEnabled, onSync, onOpenSettings, onLoadModels, onRun, onCancel, onCopyText,
}: CheckProps): JSX.Element | null {
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<number>>(() => new Set());
  const [pickerOpen, setPickerOpen] = useState(false);
  const [models, setModels] = useState<string[] | null>(null);
  // null follows discovery; an explicit empty value keeps manual entry across refreshes.
  const [model, setModel] = useState<string | null>(null);
  const [customModel, setCustomModel] = useState("");
  const [modelError, setModelError] = useState("");
  const [effort, setEffort] = useState<ReasoningEffort>("high");
  const [concurrency, setConcurrency] = useState(3);
  const [runState, setRunState] = useState<RunState>("idle");
  const stopRequested = useRef(false);
  const [error, setError] = useState("");
  const [batch, setBatch] = useState<CheckBatch | null>(null);
  const [reviewIndex, setReviewIndex] = useState<number | null>(null);
  const accounts = active || selectedIds.size ? remoteSync.computation?.accounts ?? NO_ACCOUNTS : NO_ACCOUNTS;
  const available = useMemo(() => {
    const byId = new Map<number, CheckAccount>();
    for (const account of accounts) {
      if (isCheckable(account)) byId.set(account.id, account);
    }
    return byId;
  }, [accounts]);
  const selected = useMemo(() => {
    const items: CheckAccount[] = [];
    for (const id of selectedIds) {
      const account = available.get(id);
      if (account) items.push(account);
    }
    return items;
  }, [available, selectedIds]);
  const primary = selected[0];
  const selectedId = primary?.id;
  const identity = primary?.checkIdentity;
  const syncing = remoteSync.status === "syncing";
  const running = runState !== "idle";

  useEffect(() => {
    if (selected.length !== selectedIds.size) setSelectedIds(new Set(selected.map((account) => account.id)));
  }, [selected, selectedIds]);

  useEffect(() => () => { stopRequested.current = true; }, []);

  useEffect(() => {
    if (active && canSync && autoSyncEnabled && remoteSync.status === "idle") void onSync("auto");
  }, [active, canSync, autoSyncEnabled, remoteSync.status, onSync]);

  useLayoutEffect(() => {
    setModels(null);
    setModelError("");
    if (!selectedId || !identity) {
      setModel(null);
      setCustomModel("");
      return;
    }
    if (!canSync) return;
    let current = true;
    function showModels(list: string[], error = "") {
      if (!current) return;
      setModels(list);
      setModelError(error);
      setModel((previous) => previous === "" || (previous && list.includes(previous)) ? previous : list[0] ?? null);
    }
    void onLoadModels({ account_id: selectedId, check_identity: identity }).then(
      (list) => showModels(list),
      (err) => showModels([], getErrorMessage(err)),
    );
    return () => { current = false; };
  }, [
    selectedId, identity, primary?.email, primary?.planType, primary?.status, primary?.healthCategory,
    primary?.error_message, canSync, remoteSync.manualSyncRevision, onLoadModels,
  ]);

  // Keep the in-flight request and last review when switching sidebar views.
  if (!active) return null;
  const modelId = model || customModel.trim();
  const validModel = MODEL_ID.test(modelId);
  const ready = canSync && selectedId && models && validModel && !syncing && !running && !pickerOpen;

  const maxConcurrency = Math.min(MAX_CHECK_CONCURRENCY, selected.length);
  const parallelism = Math.min(concurrency, maxConcurrency);

  async function run() {
    if (!ready) return;
    stopRequested.current = false;
    setRunState("running");
    setReviewIndex(null);
    const first = selected.slice(0, parallelism);
    setBatch({ accounts: selected, inFlight: new Set(first.map((account) => account.id)), outcomes: new Map(), failed: 0 });
    setError("");

    // Claim the replacement synchronously before yielding. A slow account never
    // blocks a free slot, and completion order never determines the review order.
    let cursor = first.length;
    async function worker(initial: CheckAccount) {
      let account: CheckAccount | undefined = initial;
      while (account) {
        const request = { account_id: account.id, check_identity: account.checkIdentity, model: modelId, reasoning_effort: effort };
        const started = performance.now();
        let item: Outcome | undefined;
        try {
          const result = await onRun(request);
          if (result) item = { request, result, seconds: ((performance.now() - started) / 1000).toFixed(1) };
          else stopRequested.current = true;
        } catch (err) {
          if (!stopRequested.current) item = { error: getErrorMessage(err) };
        }

        const next = stopRequested.current ? undefined : selected[cursor++];
        setBatch((previous) => {
          if (!previous) return previous;
          const inFlight = new Set(previous.inFlight);
          inFlight.delete(request.account_id);
          if (next) inFlight.add(next.id);
          return {
            accounts: previous.accounts, inFlight,
            outcomes: item ? new Map(previous.outcomes).set(request.account_id, item) : previous.outcomes,
            failed: previous.failed + (item && "error" in item ? 1 : 0),
          };
        });
        account = next;
      }
    }

    try {
      await Promise.all(first.map(worker));
    } finally {
      setRunState("idle");
    }
  }

  async function cancel() {
    stopRequested.current = true;
    setRunState("stopping");
    try {
      await onCancel();
    } catch (err) {
      setError(getErrorMessage(err));
    }
  }

  return (
    <div className="page-scroll">
      <div className={clsx("page-container check-page", batch && batch.accounts.length > 1 && "has-batch")}>
        <div className="page-header">
          <div>
            <h1 className="page-title">降智检测</h1>
            <p className="page-subtitle">用相同的提示词生成动画，人工检查骑行动作、画面细节和循环衔接。</p>
          </div>
          <button type="button" className="btn btn-secondary btn-sm" disabled={!canSync || syncing || running}
            onClick={() => void onSync("manual")}>
            <RefreshCw size={13} className={clsx(syncing && "spin-icon")} />{syncing ? "正在同步" : "同步账号"}
          </button>
        </div>
        <div className="check-columns">
          <section className="panel-card" aria-label="检测设置">
            <div className="panel-card-head">
              <h2 className="panel-card-title">检测设置</h2>
              <span className="hint-text">OpenAI OAuth · {available.size} 个可选账号</span>
            </div>
            <div className="panel-card-body check-fields">
              {!canSync ? (
                <div className="stack-sm">
                  <span className="inline-msg warn">请先保存可用的中转站连接。</span>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={onOpenSettings}>打开连接与策略</button>
                </div>
              ) : remoteSync.error ? <div className="inline-msg err" role="alert">{remoteSync.error}</div>
                : !syncing && !accounts.length && <div className="hint-text">
                  {remoteSync.syncedAt ? "中转站暂无 OpenAI OAuth 账号。" : "点击「同步账号」加载可选账号。"}
                </div>}
              <CheckAccountPicker accounts={accounts} available={available} selected={selected} tags={tags} onChange={setSelectedIds}
                open={pickerOpen} onOpenChange={setPickerOpen} disabled={!canSync || running || syncing || !accounts.length} />
              <label className="field">
                <span className="field-label">模型</span>
                <select className="select mono" disabled={running || !selectedId || !models?.length}
                  value={models ? model ?? "" : ""} onChange={(e) => setModel(e.target.value)}>
                  {models?.map((id) => <option key={id} value={id}>{id}</option>)}
                  <option value="">{!selectedId ? "请先选择账号" : !models ? "正在获取模型…" : "手动输入模型 ID"}</option>
                </select>
              </label>
              {selectedId && models && !model && (
                <div className="stack-sm">
                  {!models.length && <span className="inline-msg warn">{modelError || "模型列表为空。"} 可手动输入模型 ID。</span>}
                  <input className="input mono" aria-label="模型 ID" placeholder="输入 OpenAI 模型 ID" value={customModel}
                    disabled={running} maxLength={128} onChange={(e) => { setModel(""); setCustomModel(e.target.value); }} />
                  {modelId && !validModel && <span className="inline-msg err">请输入有效的模型 ID。</span>}
                </div>
              )}
              <div className={selected.length > 1 ? "form-grid-2" : undefined}>
                <label className="field">
                  <span className="field-label">思考程度</span>
                  <select className="select" disabled={running} value={effort}
                    onChange={(e) => setEffort(e.target.value as ReasoningEffort)}>
                    {REASONING_EFFORTS.map((level) => (
                      <option key={level} value={level}>{EFFORT_LABELS[level]} · {level}</option>
                    ))}
                  </select>
                </label>
                {selected.length > 1 && (
                  <label className="field">
                    <span className="field-label">并发数</span>
                    <select className="select" disabled={running} value={parallelism}
                      onChange={(e) => setConcurrency(Number(e.target.value))}>
                      {Array.from({ length: maxConcurrency }, (_, i) => (
                        <option key={i + 1} value={i + 1}>{i === 0 ? "1（串行）" : i + 1}</option>
                      ))}
                    </select>
                  </label>
                )}
              </div>
              {selected.length > 1 && <p className="hint-text">
                模型列表来自首个账号 #{selectedId}。所有账号使用相同模型和思考程度，最多同时检测 {parallelism} 个账号。
              </p>}
              <div className="field">
                <span className="field-label">固定提示词</span>
                <p className="check-prompt">{INTELLIGENCE_CHECK_PROMPT}</p>
              </div>
              <p className="hint-text">开始后将从中转站临时读取所选账号的 OAuth 凭据，由本机直连 OpenAI，消耗各账号额度。凭据与结果不落盘。</p>
              {running ? (
                <button type="button" className="btn btn-secondary" disabled={runState === "stopping"} onClick={() => void cancel()}>
                  <Square size={13} />{runState === "stopping" ? "正在取消…" : "取消检测"}
                </button>
              ) : (
                <button type="button" className="btn btn-primary" disabled={!ready} onClick={() => void run()}>
                  <Play size={14} />{selected.length > 1 ? `开始批量检测 (${selected.length})` : "开始检测"}
                </button>
              )}
              {error && <div className="inline-msg err" role="alert">{error}</div>}
            </div>
          </section>
          <div className="stack-md check-results">
            <CheckResults batch={batch} index={reviewIndex} runState={runState} tags={tags}
              onChange={setReviewIndex} onCopyText={onCopyText} />
          </div>
        </div>
      </div>
    </div>
  );
}
