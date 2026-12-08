import { useState, type JSX } from "react";
import clsx from "clsx";
import {
  AlertCircle,
  CheckCircle2,
  DatabaseBackup,
  Eye,
  EyeOff,
  RefreshCw,
  Save,
  Zap,
} from "lucide-react";
import type {
  AuthMode,
  RemoteGroup,
  RemoteOpenAIAccount,
  RemoteProxy,
  ResourceTestResult,
  Sub2APIConfig,
  Sub2APIResource,
} from "@shared/types";
import { RESOURCE_LABELS } from "@renderer/lib/format";

export type ConnectionResultsMap = Partial<{
  groups: ResourceTestResult<RemoteGroup>;
  proxies: ResourceTestResult<RemoteProxy>;
  openai_accounts: ResourceTestResult<RemoteOpenAIAccount>;
}>;

export interface SettingsViewProps {
  draftConfig: Sub2APIConfig;
  groupIdsRaw: string;
  hasUnsavedChanges: boolean;
  storageBlocked: boolean;
  groups: RemoteGroup[];
  proxies: RemoteProxy[];
  connectionResults: ConnectionResultsMap;
  savingConfig: boolean;
  testingConnection: boolean;
  configMsg: { text: string; isError: boolean } | null;
  onDraftChange: (patch: Partial<Sub2APIConfig>) => void;
  onGroupIdsRawChange: (raw: string) => void;
  onToggleGroupChip: (groupId: number) => void;
  onSaveConfig: () => void;
  onTestConnection: (resources?: Sub2APIResource[]) => void;
  onOpenConfigBackup: () => void;
}

const RESOURCE_ORDER: Sub2APIResource[] = ["groups", "proxies", "openai_accounts"];

export function SettingsView({
  draftConfig,
  groupIdsRaw,
  hasUnsavedChanges,
  storageBlocked,
  groups,
  proxies,
  connectionResults,
  savingConfig,
  testingConnection,
  configMsg,
  onDraftChange,
  onGroupIdsRawChange,
  onToggleGroupChip,
  onSaveConfig,
  onTestConnection,
  onOpenConfigBackup,
}: SettingsViewProps): JSX.Element {
  const [showKey, setShowKey] = useState(false);

  const selectedGroupSet = new Set(draftConfig.default_group_ids);
  const proxyValue =
    draftConfig.default_proxy_id != null ? String(draftConfig.default_proxy_id) : "";
  const missingProxyInList =
    proxyValue !== "" && !proxies.some((proxy) => String(proxy.id) === proxyValue);

  const visibleResourceEntries = RESOURCE_ORDER.filter(
    (resource) => connectionResults[resource] !== undefined,
  );

  return (
    <div className="page-scroll">
      <div className="page-container">
        <div className="page-header">
          <div>
            <h1 className="page-title">连接与策略</h1>
            <p className="page-subtitle">
              配置 Sub2API 中转站连接、默认入库策略与浏览器登录行为（仅保存在本机 state.json）
            </p>
          </div>
          <span className="pill pill-neutral mono">
            {draftConfig.base_url.trim() || "未配置地址"}
          </span>
        </div>

        {hasUnsavedChanges && (
          <div className="unsaved-banner" data-testid="settings-unsaved-banner" role="status">
            <span>当前配置有未保存修改，点击下方「保存配置」以应用到本地状态文件。</span>
            <button
              type="button"
              className="btn btn-primary btn-xs"
              disabled={storageBlocked || savingConfig}
              onClick={onSaveConfig}
            >
              立即保存
            </button>
          </div>
        )}

        {/* Base Connection Card */}
        <section className="panel-card" aria-label="基础连接">
          <div className="panel-card-head">
            <h2 className="panel-card-title">基础连接</h2>
            <span className="hint-text">测试连接时使用当前表单，不会自动覆盖本地配置</span>
          </div>
          <div className="panel-card-body">
            <div className="form-grid-3">
              <label className="field">
                <span className="field-label">Sub2API 地址</span>
                <input
                  type="url"
                  className="input mono"
                  placeholder="例如 https://sub2api.example.com"
                  value={draftConfig.base_url}
                  onChange={(e) => onDraftChange({ base_url: e.target.value })}
                />
              </label>

              <label className="field">
                <span className="field-label">鉴权方式</span>
                <select
                  className="select"
                  value={draftConfig.auth_mode}
                  onChange={(e) => onDraftChange({ auth_mode: e.target.value as AuthMode })}
                >
                  <option value="api_key">Admin API Key (x-api-key)</option>
                  <option value="bearer">管理员 JWT (Bearer Token)</option>
                </select>
              </label>

              <label className="field">
                <span className="field-label">管理员密钥 / Token</span>
                <div className="input-row">
                  <input
                    type={showKey ? "text" : "password"}
                    className="input mono"
                    placeholder="粘贴管理员 API Key 或 JWT"
                    value={draftConfig.api_key}
                    onChange={(e) => onDraftChange({ api_key: e.target.value })}
                  />
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => setShowKey((prev) => !prev)}
                  >
                    {showKey ? <EyeOff size={13} /> : <Eye size={13} />}
                    {showKey ? "隐藏" : "显示"}
                  </button>
                </div>
              </label>
            </div>
          </div>
        </section>

        {/* Default Strategy & Group Picker */}
        <section className="panel-card" aria-label="默认入库与代理策略">
          <div className="panel-card-head">
            <h2 className="panel-card-title">默认入库与代理策略</h2>
            <span className="hint-text">新建或重登账号时的默认参数</span>
          </div>
          <div className="panel-card-body">
            <div className="form-grid-4">
              <label className="field">
                <span className="field-label">默认并发 (新建账号)</span>
                <input
                  type="number"
                  className="input mono"
                  min={0}
                  max={1000}
                  value={draftConfig.default_concurrency}
                  onChange={(e) => {
                    const parsed = Number.parseInt(e.target.value, 10);
                    onDraftChange({
                      default_concurrency: Number.isFinite(parsed) ? parsed : 0,
                    });
                  }}
                />
              </label>

              <label className="field">
                <span className="field-label">默认优先级 (新建账号)</span>
                <input
                  type="number"
                  className="input mono"
                  min={0}
                  max={10000}
                  value={draftConfig.default_priority}
                  onChange={(e) => {
                    const parsed = Number.parseInt(e.target.value, 10);
                    onDraftChange({
                      default_priority: Number.isFinite(parsed) ? parsed : 0,
                    });
                  }}
                />
              </label>

              <label className="field">
                <span className="field-label">默认出站代理 (Sub2API Proxy)</span>
                <select
                  className="select"
                  value={proxyValue}
                  onChange={(e) => {
                    const raw = e.target.value;
                    const parsed = raw ? Number.parseInt(raw, 10) : null;
                    onDraftChange({
                      default_proxy_id: parsed && Number.isSafeInteger(parsed) ? parsed : null,
                    });
                  }}
                >
                  <option value="">不使用 / 保持原样</option>
                  {proxies.map((proxy) => (
                    <option key={proxy.id} value={String(proxy.id)}>
                      #{proxy.id} {proxy.name || proxy.host || ""}
                    </option>
                  ))}
                  {missingProxyInList && (
                    <option value={proxyValue}>#{proxyValue}（列表未加载）</option>
                  )}
                </select>
              </label>

              <label className="field">
                <span className="field-label">本地浏览器代理 (可选)</span>
                <input
                  type="text"
                  className="input mono"
                  placeholder="http://127.0.0.1:7890"
                  value={draftConfig.local_browser_proxy}
                  onChange={(e) => onDraftChange({ local_browser_proxy: e.target.value })}
                />
              </label>
            </div>

            <div className="group-picker-layout">
              <div>
                <span className="field-label">默认分组（点击下方「测试连接」自动拉取）</span>
                <div className="group-chips" data-testid="cfg-group-chips">
                  {groups.length === 0 ? (
                    <span className="hint-text">尚未加载分组，也可直接在右侧填分组 ID</span>
                  ) : (
                    groups.map((group) => {
                      const selected = selectedGroupSet.has(group.id);
                      return (
                        <label
                          key={group.id}
                          className={clsx("group-chip", selected && "is-selected")}
                        >
                          <input
                            type="checkbox"
                            className="checkbox-input"
                            checked={selected}
                            onChange={() => onToggleGroupChip(group.id)}
                          />
                          <span>
                            #{group.id} {group.name || "未命名"}
                            {group.platform ? ` (${group.platform})` : ""}
                          </span>
                        </label>
                      );
                    })
                  )}
                </div>
              </div>

              <label className="field">
                <span className="field-label">手动填分组 ID（逗号分隔）</span>
                <input
                  type="text"
                  className="input mono"
                  placeholder="如 1,2"
                  value={groupIdsRaw}
                  onChange={(e) => onGroupIdsRawChange(e.target.value)}
                />
              </label>
            </div>
          </div>
        </section>

        {/* Balanced 2x2 Behavior Switches */}
        <section className="panel-card" aria-label="自动化与浏览器行为">
          <div className="panel-card-head">
            <h2 className="panel-card-title">自动化与浏览器行为</h2>
            <span className="hint-text">无后台自动扫描 · 按需切到前台</span>
          </div>
          <div className="panel-card-body">
            <div className="switches-grid" data-testid="switches-grid">
              <label className="switch-card">
                <input
                  type="checkbox"
                  checked={draftConfig.auto_fill_credentials}
                  onChange={(e) => onDraftChange({ auto_fill_credentials: e.target.checked })}
                />
                <span className="switch-track" aria-hidden="true" />
                <span className="switch-text">
                  <strong>自动填写邮箱 / 密码 / 2FA</strong>
                  <small>遇到人机验证或邮箱验证码时自动暂停由你手动处理</small>
                </span>
              </label>

              <label className="switch-card">
                <input
                  type="checkbox"
                  checked={draftConfig.auto_confirm_workspace_consent}
                  onChange={(e) =>
                    onDraftChange({ auto_confirm_workspace_consent: e.target.checked })
                  }
                />
                <span className="switch-track" aria-hidden="true" />
                <span className="switch-text">
                  <strong>自动确认默认工作区与授权</strong>
                  <small>保持默认选中的工作区（如 Business），自动点击「继续 / Continue」</small>
                </span>
              </label>

              <label className="switch-card">
                <input
                  type="checkbox"
                  checked={draftConfig.enable_schedulable_after_reauth}
                  onChange={(e) =>
                    onDraftChange({ enable_schedulable_after_reauth: e.target.checked })
                  }
                />
                <span className="switch-track" aria-hidden="true" />
                <span className="switch-text">
                  <strong>重登后自动开启调度</strong>
                  <small>回写新 OAuth 凭据后自动调用 schedulable = true 恢复分发</small>
                </span>
              </label>

              <label className="switch-card">
                <input
                  type="checkbox"
                  data-testid="cfg-headless-login"
                  checked={draftConfig.headless_login}
                  onChange={(e) => onDraftChange({ headless_login: e.target.checked })}
                />
                <span className="switch-track" aria-hidden="true" />
                <span className="switch-text">
                  <strong>后台静默登录（按需切到前台）</strong>
                  <small>
                    使用常规 Chrome 在后台隐藏运行；遇到 Cloudflare、邮箱验证码或其他需人工确认步骤时保留当前页面直接切到前台（macOS Dock 仍会显示图标）
                  </small>
                </span>
              </label>
            </div>

            <div className="actions-row mt-16" data-testid="config-actions-row">
              <button
                type="button"
                className="btn btn-secondary"
                disabled={storageBlocked || savingConfig}
                onClick={onSaveConfig}
              >
                <Save size={14} />
                {savingConfig ? "保存中…" : "保存配置"}
              </button>

              <button
                type="button"
                className="btn btn-primary"
                disabled={testingConnection}
                onClick={() => onTestConnection()}
              >
                <Zap size={14} />
                {testingConnection ? "测试中…" : "测试连接并加载分组/代理"}
              </button>

              <button
                type="button"
                className="btn btn-ghost"
                onClick={onOpenConfigBackup}
              >
                <DatabaseBackup size={14} />
                导入 / 导出配置
              </button>

              {configMsg?.text && (
                <span
                  className={`inline-msg ${configMsg.isError ? "err" : "ok"}`}
                  role="status"
                  data-testid="cfg-msg"
                >
                  {configMsg.text}
                </span>
              )}
            </div>

            {/* Per-resource Connection Results directly below controls */}
            {visibleResourceEntries.length > 0 && (
              <div
                className="connection-results"
                data-testid="connection-results"
                aria-live="polite"
              >
                {visibleResourceEntries.map((resource) => {
                  const res = connectionResults[resource];
                  if (!res) return null;
                  const label = RESOURCE_LABELS[resource];
                  return (
                    <div
                      key={resource}
                      className={clsx(
                        "resource-result-row",
                        res.ok ? "is-ok" : "is-err",
                      )}
                    >
                      <div className="resource-result-main">
                        {res.ok ? (
                          <CheckCircle2 size={14} style={{ color: "var(--success)" }} />
                        ) : (
                          <AlertCircle size={14} style={{ color: "var(--danger)" }} />
                        )}
                        <strong>{label}</strong>
                        {res.ok ? (
                          <span className="hint-text mono">{res.count} 项 · 已完整加载</span>
                        ) : (
                          <span className="inline-msg err">{res.error}</span>
                        )}
                      </div>

                      {!res.ok && (
                        <button
                          type="button"
                          className="btn btn-ghost btn-xs"
                          disabled={testingConnection}
                          onClick={() => onTestConnection([resource])}
                        >
                          <RefreshCw size={11} />
                          重试{label}
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
