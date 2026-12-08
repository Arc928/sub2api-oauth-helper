import { useEffect, useState, type FormEvent, type JSX } from "react";
import { Eye, EyeOff, X } from "lucide-react";
import type {
  AccountMode,
  AccountUpdateRequest,
  RemoteProxy,
  SerializedAccount,
} from "@shared/types";
import { getErrorMessage } from "@renderer/api/client";
import { parseOptionalPositiveInt } from "@renderer/lib/config";

export interface EditAccountModalProps {
  account: SerializedAccount | null;
  proxies: RemoteProxy[];
  datalistId: string;
  onClose: () => void;
  onSave: (entryId: string, payload: AccountUpdateRequest) => Promise<void>;
}

export function EditAccountModal({
  account,
  proxies,
  datalistId,
  onClose,
  onSave,
}: EditAccountModalProps): JSX.Element | null {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [totpSecret, setTotpSecret] = useState("");
  const [mode, setMode] = useState<AccountMode>("smart");
  const [targetId, setTargetId] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [browserProxy, setBrowserProxy] = useState("");
  const [sub2apiProxyId, setSub2apiProxyId] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");

  useEffect(() => {
    if (!account) return;
    setEmail(account.email || "");
    setPassword(account.password || "");
    setShowPassword(false);
    setTotpSecret(account.totp_secret || "");
    setMode(account.mode || "smart");
    setTargetId(account.target_account_id != null ? String(account.target_account_id) : "");
    setDisplayName(account.display_name || "");
    setBrowserProxy(account.browser_proxy || "");
    setSub2apiProxyId(account.sub2api_proxy_id != null ? String(account.sub2api_proxy_id) : "");
    setErrorMsg("");
    setSubmitting(false);
  }, [account]);

  useEffect(() => {
    if (!account) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape" && !submitting) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [account, submitting, onClose]);

  if (!account) return null;

  const hasMissingProxyOption =
    sub2apiProxyId !== "" &&
    !proxies.some((proxy) => String(proxy.id) === sub2apiProxyId);

  const handleSubmit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (submitting) return;
    setErrorMsg("");
    const parsedTarget = parseOptionalPositiveInt(targetId);
    if (!parsedTarget.ok) {
      setErrorMsg("目标 Sub2API 账号 ID 必须为正整数。");
      return;
    }
    const parsedProxy = parseOptionalPositiveInt(sub2apiProxyId);
    setSubmitting(true);
    try {
      await onSave(account.id, {
        email: email.trim(),
        password,
        totp_secret: totpSecret.trim(),
        mode,
        target_account_id: parsedTarget.value,
        display_name: displayName.trim(),
        browser_proxy: browserProxy.trim(),
        sub2api_proxy_id: parsedProxy.ok ? parsedProxy.value : null,
      });
      onClose();
    } catch (err) {
      setErrorMsg(getErrorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <div
        className="modal-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="edit-modal-title"
      >
        <div className="modal-head">
          <h3 className="modal-title" id="edit-modal-title">
            编辑账号信息
          </h3>
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            aria-label="关闭"
            disabled={submitting}
            onClick={onClose}
          >
            <X size={15} />
          </button>
        </div>

        <form onSubmit={handleSubmit}>
          <div className="modal-body">
            <label className="field">
              <span className="field-label">
                OpenAI 邮箱 <em>*</em>
              </span>
              <input
                type="email"
                className="input"
                required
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

            <label className="field">
              <span className="field-label">2FA 密钥</span>
              <input
                type="text"
                className="input mono"
                placeholder="留空表示无 2FA"
                value={totpSecret}
                onChange={(e) => setTotpSecret(e.target.value)}
              />
            </label>

            <div className="form-grid-2">
              <label className="field">
                <span className="field-label">写入模式</span>
                <select
                  className="select"
                  value={mode}
                  onChange={(e) => setMode(e.target.value as AccountMode)}
                >
                  <option value="smart">智能匹配</option>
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

            <div className="form-grid-2">
              <label className="field">
                <span className="field-label">显示名称</span>
                <input
                  type="text"
                  className="input"
                  placeholder="可选"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                />
              </label>

              <label className="field">
                <span className="field-label">本地 Chrome 代理</span>
                <input
                  type="text"
                  className="input mono"
                  placeholder="可选"
                  value={browserProxy}
                  onChange={(e) => setBrowserProxy(e.target.value)}
                />
              </label>
            </div>

            <label className="field">
              <span className="field-label">Sub2API 出站代理</span>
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
                {hasMissingProxyOption && (
                  <option value={sub2apiProxyId}>#{sub2apiProxyId}（列表未加载）</option>
                )}
              </select>
            </label>

            {errorMsg && (
              <div className="inline-msg err" role="alert">
                {errorMsg}
              </div>
            )}
          </div>

          <div className="modal-footer">
            <button
              type="button"
              className="btn btn-ghost"
              disabled={submitting}
              onClick={onClose}
            >
              取消
            </button>
            <button type="submit" className="btn btn-primary" disabled={submitting}>
              {submitting ? "保存中…" : "保存修改"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
