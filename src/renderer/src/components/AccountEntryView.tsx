import { useMemo, useRef, useState, type FormEvent, type JSX } from "react";
import clsx from "clsx";
import { ArrowLeft, Eye, EyeOff, FileText, Plus, Upload } from "lucide-react";
import type {
  AccountCreateRequest,
  AccountMode,
  BatchCreateResponse,
  BatchImportRequest,
  BatchPreviewResponse,
  RemoteProxy,
} from "@shared/types";
import { getErrorMessage } from "@renderer/api/client";
import { parseOptionalPositiveInt } from "@renderer/lib/config";
import { countNonEmptyBatchLines } from "@renderer/lib/format";

export interface AccountEntryViewProps {
  proxies: RemoteProxy[];
  datalistId: string;
  storageBlocked: boolean;
  onBackToWorkbench: () => void;
  onCreateAccount: (payload: AccountCreateRequest) => Promise<void>;
  onPreviewBatch: (payload: BatchImportRequest) => Promise<BatchPreviewResponse>;
  onBatchCreate: (payload: BatchImportRequest) => Promise<BatchCreateResponse>;
}

export function AccountEntryView({
  proxies,
  datalistId,
  storageBlocked,
  onBackToWorkbench,
  onCreateAccount,
  onPreviewBatch,
  onBatchCreate,
}: AccountEntryViewProps): JSX.Element {
  const [tab, setTab] = useState<"single" | "batch">("single");

  // Single add form state
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [totpSecret, setTotpSecret] = useState("");
  const [mode, setMode] = useState<AccountMode>("smart");
  const [targetId, setTargetId] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [browserProxy, setBrowserProxy] = useState("");
  const [sub2apiProxyId, setSub2apiProxyId] = useState("");
  const [singleBusy, setSingleBusy] = useState(false);
  const [singleMsg, setSingleMsg] = useState<{ text: string; isError: boolean } | null>(null);

  // Batch paste form state
  const [batchText, setBatchText] = useState("");
  const [batchMode, setBatchMode] = useState<AccountMode>("smart");
  const [batchProxyId, setBatchProxyId] = useState("");
  const [batchPreview, setBatchPreview] = useState<BatchPreviewResponse | null>(null);
  const [batchPreviewPayload, setBatchPreviewPayload] = useState<BatchImportRequest | null>(null);
  const [batchMsg, setBatchMsg] = useState<{ text: string; isError: boolean } | null>(null);
  const [batchPreviewBusy, setBatchPreviewBusy] = useState(false);
  const [batchImportBusy, setBatchImportBusy] = useState(false);

  const batchSnapshotRef = useRef<string>("");

  const currentBatchPayload = useMemo<BatchImportRequest>(() => {
    const parsedProxy = parseOptionalPositiveInt(batchProxyId);
    return {
      text: batchText,
      mode: batchMode,
      sub2api_proxy_id: parsedProxy.ok ? parsedProxy.value : null,
    };
  }, [batchText, batchMode, batchProxyId]);
  batchSnapshotRef.current = JSON.stringify(currentBatchPayload);

  const lineCount = useMemo(() => countNonEmptyBatchLines(batchText), [batchText]);

  const invalidateBatchPreview = (): void => {
    setBatchPreview(null);
    setBatchPreviewPayload(null);
  };

  const handleSingleSubmit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (singleBusy || storageBlocked) return;
    setSingleMsg(null);
    const parsedTarget = parseOptionalPositiveInt(targetId);
    if (!parsedTarget.ok) {
      setSingleMsg({ text: "目标 Sub2API 账号 ID 必须为正整数。", isError: true });
      return;
    }
    const parsedProxy = parseOptionalPositiveInt(sub2apiProxyId);
    setSingleBusy(true);
    try {
      await onCreateAccount({
        email: email.trim(),
        password,
        totp_secret: totpSecret.trim(),
        mode,
        target_account_id: parsedTarget.value,
        display_name: displayName.trim(),
        sub2api_proxy_id: parsedProxy.ok ? parsedProxy.value : null,
        browser_proxy: browserProxy.trim(),
      });
      setEmail("");
      setPassword("");
      setShowPassword(false);
      setTotpSecret("");
      setMode("smart");
      setTargetId("");
      setDisplayName("");
      setBrowserProxy("");
      setSub2apiProxyId("");
      setSingleMsg({ text: "已添加到本地队列", isError: false });
    } catch (err) {
      setSingleMsg({ text: getErrorMessage(err), isError: true });
    } finally {
      setSingleBusy(false);
    }
  };

  const handleBatchPreview = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (batchPreviewBusy || storageBlocked) return;
    const payload = currentBatchPayload;
    const signature = JSON.stringify(payload);
    setBatchMsg(null);
    setBatchPreviewBusy(true);
    try {
      const result = await onPreviewBatch(payload);
      if (batchSnapshotRef.current !== signature) return;
      setBatchPreview(result);
      setBatchPreviewPayload(payload);
      setBatchMsg({
        text: `有效 ${result.valid.length} 行 · 错误 ${result.errors.length} 行 · 略过 ${result.skipped.length} 行 · 重复 ${result.duplicates.length} 行`,
        isError: false,
      });
    } catch (err) {
      if (batchSnapshotRef.current !== signature) return;
      invalidateBatchPreview();
      setBatchMsg({ text: getErrorMessage(err), isError: true });
    } finally {
      setBatchPreviewBusy(false);
    }
  };

  const handleBatchImport = async (): Promise<void> => {
    if (
      batchImportBusy ||
      storageBlocked ||
      !batchPreviewPayload ||
      JSON.stringify(batchPreviewPayload) !== JSON.stringify(currentBatchPayload)
    ) {
      return;
    }
    setBatchImportBusy(true);
    try {
      const result = await onBatchCreate({ ...batchPreviewPayload, valid_only: true });
      setBatchText("");
      invalidateBatchPreview();
      setBatchMsg({ text: `已导入 ${result.count} 个账号`, isError: false });
    } catch (err) {
      setBatchMsg({ text: getErrorMessage(err), isError: true });
    } finally {
      setBatchImportBusy(false);
    }
  };

  return (
    <div className="page-scroll">
      <div className="page-container">
        <div className="page-header">
          <div>
            <h1 className="page-title">录入 OpenAI 账号</h1>
            <p className="page-subtitle">
              添加至本机队列，凭据仅保存在本地文件，不上传至任何第三方服务
            </p>
          </div>
          <div className="actions-row">
            <div className="segmented" role="tablist" aria-label="录入方式">
              <button
                type="button"
                role="tab"
                aria-selected={tab === "single"}
                className={clsx("segmented-btn", tab === "single" && "is-active")}
                onClick={() => setTab("single")}
              >
                单个添加
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === "batch"}
                className={clsx("segmented-btn", tab === "batch" && "is-active")}
                onClick={() => setTab("batch")}
              >
                批量粘贴
              </button>
            </div>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={onBackToWorkbench}
            >
              <ArrowLeft size={13} />
              返回工作台
            </button>
          </div>
        </div>

        {tab === "single" ? (
          <section className="panel-card" aria-label="单个添加账号">
            <div className="panel-card-head">
              <h2 className="panel-card-title">
                <Plus size={15} />
                单个添加
              </h2>
              <span className="hint-text">支持智能匹配已有中转账号或强制新建</span>
            </div>
            <form className="panel-card-body stack-md" onSubmit={handleSingleSubmit}>
              <div className="form-grid-2">
                <label className="field">
                  <span className="field-label">
                    OpenAI 邮箱 <em>*</em>
                  </span>
                  <input
                    type="email"
                    className="input mono"
                    required
                    placeholder="user@gmail.com"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                  />
                </label>

                <label className="field">
                  <span className="field-label">
                    登录密码 <em>*</em>
                  </span>
                  <div className="input-row">
                    <input
                      type={showPassword ? "text" : "password"}
                      className="input"
                      required
                      placeholder="账号密码"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => setShowPassword((prev) => !prev)}
                    >
                      {showPassword ? <EyeOff size={13} /> : <Eye size={13} />}
                      {showPassword ? "隐藏" : "显示"}
                    </button>
                  </div>
                </label>
              </div>

              <div className="form-grid-3">
                <label className="field">
                  <span className="field-label">2FA 密钥 (Base32 / otpauth://)</span>
                  <input
                    type="text"
                    className="input mono"
                    placeholder="JBSWY3DPEHPK3PXP"
                    value={totpSecret}
                    onChange={(e) => setTotpSecret(e.target.value)}
                  />
                </label>

                <label className="field">
                  <span className="field-label">写入模式</span>
                  <select
                    className="select"
                    value={mode}
                    onChange={(e) => setMode(e.target.value as AccountMode)}
                  >
                    <option value="smart">智能匹配（有则重登 / 无则新建）</option>
                    <option value="reauth">重登现有账号</option>
                    <option value="create">强制新建账号</option>
                  </select>
                </label>

                <label className="field">
                  <span className="field-label">目标 Sub2API 账号 ID</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    className="input mono"
                    placeholder="可选，如 73"
                    list={datalistId}
                    value={targetId}
                    onChange={(e) => setTargetId(e.target.value)}
                  />
                </label>
              </div>

              <details className="sub-collapse">
                <summary>更多可选参数（显示名称 / 单独代理）</summary>
                <div className="sub-collapse-body form-grid-3">
                  <label className="field">
                    <span className="field-label">显示名称 (新建时用)</span>
                    <input
                      type="text"
                      className="input"
                      placeholder="留空默认用邮箱"
                      value={displayName}
                      onChange={(e) => setDisplayName(e.target.value)}
                    />
                  </label>

                  <label className="field">
                    <span className="field-label">单独本地 Chrome 代理</span>
                    <input
                      type="text"
                      className="input mono"
                      placeholder="留空用全局代理"
                      value={browserProxy}
                      onChange={(e) => setBrowserProxy(e.target.value)}
                    />
                  </label>

                  <label className="field">
                    <span className="field-label">指定 Sub2API 出站代理</span>
                    <select
                      className="select"
                      value={sub2apiProxyId}
                      onChange={(e) => setSub2apiProxyId(e.target.value)}
                    >
                      <option value="">跟随默认设置</option>
                      {proxies.map((proxy) => (
                        <option key={proxy.id} value={String(proxy.id)}>
                          #{proxy.id} {proxy.name || proxy.host || ""}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              </details>

              <div className="actions-row mt-4">
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={storageBlocked || singleBusy}
                >
                  <Plus size={14} />
                  {singleBusy ? "添加中…" : "添加到本地队列"}
                </button>
                {singleMsg && (
                  <span
                    className={`inline-msg ${singleMsg.isError ? "err" : "ok"}`}
                    role="status"
                  >
                    {singleMsg.text}
                  </span>
                )}
              </div>
            </form>
          </section>
        ) : (
          <section className="panel-card" aria-label="批量粘贴导入">
            <div className="panel-card-head">
              <h2 className="panel-card-title">
                <FileText size={15} />
                批量粘贴导入
              </h2>
              <span className="pill pill-neutral mono" data-testid="batch-line-count">
                {lineCount} 行
              </span>
            </div>

            <form className="panel-card-body stack-md" onSubmit={handleBatchPreview}>
              <div className="field">
                <span className="field-label">
                  每行一个账号，支持 <code className="mono">邮箱----密码----2FA密钥</code>
                  （第 4 列可选填数字账号 ID 或代理地址）
                </span>
                <textarea
                  className="textarea mono"
                  rows={7}
                  aria-label="批量账号文本"
                  placeholder={
                    "user@example.com----MyPass123----JBSWY3DPEHPK3PXP----73\nanother@gmail.com----Pass456----ABCD EFGH IJKL MNOP"
                  }
                  value={batchText}
                  onChange={(e) => {
                    setBatchText(e.target.value);
                    invalidateBatchPreview();
                  }}
                />
              </div>

              <div className="form-grid-3">
                <label className="field">
                  <span className="field-label">批量写入模式</span>
                  <select
                    className="select"
                    value={batchMode}
                    onChange={(e) => {
                      setBatchMode(e.target.value as AccountMode);
                      invalidateBatchPreview();
                    }}
                  >
                    <option value="smart">智能匹配（有则重登 / 无则新建）</option>
                    <option value="reauth">重登现有账号</option>
                    <option value="create">强制新建账号</option>
                  </select>
                </label>

                <label className="field">
                  <span className="field-label">批量 Sub2API 出站代理</span>
                  <select
                    className="select"
                    value={batchProxyId}
                    onChange={(e) => {
                      setBatchProxyId(e.target.value);
                      invalidateBatchPreview();
                    }}
                  >
                    <option value="">跟随默认设置</option>
                    {proxies.map((proxy) => (
                      <option key={proxy.id} value={String(proxy.id)}>
                        #{proxy.id} {proxy.name || proxy.host || ""}
                      </option>
                    ))}
                  </select>
                </label>

                <div className="field" style={{ justifyContent: "flex-end" }}>
                  <button
                    type="submit"
                    className="btn btn-primary"
                    disabled={storageBlocked || batchPreviewBusy}
                  >
                    {batchPreviewBusy ? "解析中…" : "预览批量导入"}
                  </button>
                </div>
              </div>

              {batchMsg && (
                <div
                  className={`inline-msg ${batchMsg.isError ? "err" : "ok"}`}
                  role="status"
                  data-testid="batch-msg"
                >
                  {batchMsg.text}
                </div>
              )}

              {batchPreview && (
                <div className="batch-preview-box" data-testid="batch-preview" aria-live="polite">
                  <div className="backup-stats-row mono">
                    <span className="backup-stat-chip ok">有效 {batchPreview.valid.length}</span>
                    <span
                      className={clsx(
                        "backup-stat-chip",
                        batchPreview.errors.length > 0 && "warn",
                      )}
                    >
                      错误 {batchPreview.errors.length}
                    </span>
                    <span
                      className={clsx(
                        "backup-stat-chip",
                        batchPreview.duplicates.length > 0 && "warn",
                      )}
                    >
                      重复 {batchPreview.duplicates.length}
                    </span>
                    <span className="backup-stat-chip">略过 {batchPreview.skipped.length}</span>
                  </div>

                  {(batchPreview.errors.length > 0 ||
                    batchPreview.duplicates.length > 0 ||
                    batchPreview.skipped.length > 0) && (
                    <ul className="batch-preview-list">
                      {batchPreview.errors.map((item, idx) => (
                        <li key={`err-${item.line}-${idx}`} className="batch-preview-item">
                          <span>
                            <strong className="mono">第 {item.line} 行</strong>
                            {item.email ? ` (${item.email})` : ""}：{item.reason}
                          </span>
                          <span className="pill pill-danger">错误</span>
                        </li>
                      ))}

                      {batchPreview.duplicates.map((item, idx) => (
                        <li key={`dup-${item.line}-${idx}`} className="batch-preview-item">
                          <span>
                            <strong className="mono">第 {item.line} 行</strong> 重复邮箱{" "}
                            <span className="mono">{item.email}</span>
                          </span>
                          <span className="actions-row" style={{ gap: 4 }}>
                            {item.existing && <span className="pill pill-warning">已存在于本地</span>}
                            {item.in_batch && <span className="pill pill-info">批次内重复</span>}
                          </span>
                        </li>
                      ))}

                      {batchPreview.skipped.map((item, idx) => (
                        <li key={`skip-${item.line}-${idx}`} className="batch-preview-item">
                          <span>
                            <strong className="mono">第 {item.line} 行</strong>：{item.reason}
                          </span>
                          <span className="pill pill-neutral">略过</span>
                        </li>
                      ))}
                    </ul>
                  )}

                  {batchPreview.valid.length > 0 && (
                    <div className="actions-row">
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={storageBlocked || batchImportBusy}
                        onClick={() => void handleBatchImport()}
                      >
                        <Upload size={13} />
                        {batchImportBusy
                          ? "导入中…"
                          : `导入有效行 (${batchPreview.valid.length})`}
                      </button>
                    </div>
                  )}
                </div>
              )}
            </form>
          </section>
        )}
      </div>
    </div>
  );
}
