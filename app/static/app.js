const state = {
  config: null,
  accounts: [],
  groups: [],
  proxies: [],
  sub2apiAccounts: [],
  selectedIds: new Set(),
  searchQuery: "",
  statusFilter: "all",
  job: null,
  jobSync: Promise.resolve(),
  storage: null,
  pollTimer: null,
  tickTimer: null,
  accountRowsHtml: null,
  logCursor: 0,
  logEvents: [],
  connectionResults: {},
  testedConfig: "",
  backupFileInfo: null,
  backupLastFileInfo: null,
  backupPrevRestoreConfig: null,
  backupLoadedFile: null,
  backupPayload: null,
  backupBusy: false,
  backupReadSeq: 0,
  backupPreviewSeq: 0,
  backupExportPrevScope: "config",
  backupConfigIncludeSecrets: false,
  reconcileMessages: new Map(),
  deleteBannedIds: [],
};

const CONFIG_FIELDS = new Set([
  "base_url",
  "auth_mode",
  "api_key",
  "default_group_ids",
  "default_proxy_id",
  "default_concurrency",
  "default_priority",
  "enable_schedulable_after_reauth",
  "auto_fill_credentials",
  "auto_confirm_workspace_consent",
  "headless_login",
  "local_browser_proxy",
]);

const API_KEY_ACTION_INFO = {
  unchanged: { text: "保持不变", cls: "" },
  kept_existing: { text: "导入文件密钥为空，将保留本地现有密钥", cls: "is-ok" },
  set: { text: "将设置新的管理员密钥 / Token（已脱敏展示）", cls: "" },
  updated: { text: "将更新管理员密钥 / Token（已脱敏展示）", cls: "" },
  cleared: { text: "警告：导入文件密钥为空且未勾选保留，将清空本地现有管理员密钥 / Token", cls: "is-warn" },
};

const SAFE_REDACTED_VALUES = new Set(["已设置", "未设置", "已设置（将更新）", "未设置（将清空）"]);

const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function showToast(message, type = "ok") {
  const stack = $("toast-stack");
  if (!stack || !message) return;
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.innerHTML = `<span class="toast-dot"></span><span>${escapeHtml(message)}</span>`;
  stack.appendChild(el);
  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transform = "translateY(6px)";
    el.style.transition = "opacity 0.2s ease, transform 0.2s ease";
    setTimeout(() => el.remove(), 220);
  }, 2600);
}

function setMsg(elId, text, isError = false) {
  const el = $(elId);
  if (!el) return;
  el.textContent = text || "";
  el.className = "inline-msg" + (text ? (isError ? " err" : " ok") : "");
}

function setConnPill(text, cls) {
  const pill = $("conn-status-pill");
  if (!pill) return;
  pill.className = `pill ${cls} conn-pill`;
  const textEl = pill.querySelector(".conn-text");
  if (textEl) textEl.textContent = text;
}

async function apiFetch(url, options = {}) {
  const res = await fetch(url, {
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options,
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    const detail = (data && (data.detail || data.message)) || `HTTP ${res.status}`;
    const message = Array.isArray(detail) ? detail.map((item) => item.msg).join("；") : detail;
    const error = new Error(message);
    error.status = res.status;
    throw error;
  }
  return data;
}

async function copyText(text, label = "内容") {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    showToast(`已复制${label}`, "ok");
  } catch {
    showToast("复制失败，请检查剪贴板权限", "err");
  }
}

function formatTotpCode(code) {
  if (!code || code.length !== 6) return code || "------";
  return `${code.slice(0, 3)} ${code.slice(3)}`;
}

function parseGroupIdsRaw(raw) {
  return (raw || "")
    .split(/[,\s]+/)
    .map((s) => parseInt(s.trim(), 10))
    .filter((n) => Number.isFinite(n) && n > 0);
}

function getSelectedGroupIds() {
  const checked = Array.from(document.querySelectorAll?.(".cfg-group-cb:checked") || [])
    .map((cb) => parseInt(cb.value, 10))
    .filter((n) => Number.isFinite(n) && n > 0);
  const manual = parseGroupIdsRaw($("cfg-group-ids-raw")?.value);
  return Array.from(new Set([...checked, ...manual]));
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeBaseUrl(url) {
  return String(url ?? "").trim().replace(/\/+$/, "");
}

function uniquePositiveIds(ids) {
  return Array.from(
    new Set(
      (Array.isArray(ids) ? ids : [])
        .map((n) => Number(n))
        .filter((n) => Number.isSafeInteger(n) && n > 0),
    ),
  );
}

function inspectBackupPayload(raw) {
  if (!isPlainObject(raw)) {
    return { ok: false, error: "备份文件格式无效：根节点必须是 JSON 对象。" };
  }
  const hasOwn = (key) => Object.prototype.hasOwnProperty.call(raw, key);
  if (hasOwn("version") && (!Number.isInteger(raw.version) || raw.version !== 1)) {
    return { ok: false, error: "不支持此备份版本：仅支持 version 为 1 的备份文件。" };
  }
  if (hasOwn("scope") && raw.scope !== "all" && raw.scope !== "config") {
    return { ok: false, error: "不支持此备份范围：scope 仅支持 all 或 config。" };
  }

  if (hasOwn("config")) {
    const hasAccounts = raw.accounts !== undefined && raw.accounts !== null;
    if (hasAccounts && raw.scope === "config") {
      return { ok: false, error: "备份格式冲突：纯配置备份不应包含账号列表。" };
    }
    if (!hasAccounts && raw.scope === "all") {
      return { ok: false, error: "备份格式冲突：完整备份缺少账号列表。" };
    }
    if (!isPlainObject(raw.config)) {
      return { ok: false, error: "备份文件格式无效：config 字段必须是 JSON 对象。" };
    }
    if (hasAccounts && !Array.isArray(raw.accounts)) {
      return { ok: false, error: "备份文件格式无效：accounts 字段必须是数组。" };
    }
    const hasApiKey = typeof raw.config.api_key === "string" && raw.config.api_key.trim().length > 0;
    const secretsRedacted = Boolean(raw.secrets_redacted);
    if (hasAccounts) {
      const accountCount = raw.accounts.length;
      return {
        ok: true,
        scope: "all",
        label: `完整备份（含 ${accountCount} 个账号）`,
        accountCount,
        hasApiKey,
        secretsRedacted,
        isBare: false,
        error: "",
      };
    }
    const label = hasApiKey
      ? "纯配置（含密钥）"
      : secretsRedacted
        ? "纯配置（已脱敏）"
        : "纯配置（无密钥）";
    return {
      ok: true,
      scope: "config",
      label,
      accountCount: 0,
      hasApiKey,
      secretsRedacted,
      isBare: false,
      error: "",
    };
  }

  const keys = Object.keys(raw);
  if (!keys.length) {
    return { ok: false, error: "备份文件为空对象：需包含 config（可选 accounts）或有效的连接配置对象。" };
  }
  if (keys.every((key) => CONFIG_FIELDS.has(key))) {
    const hasApiKey = typeof raw.api_key === "string" && raw.api_key.trim().length > 0;
    return {
      ok: true,
      scope: "config",
      label: hasApiKey ? "纯配置对象（含密钥）" : "纯配置对象（无密钥）",
      accountCount: 0,
      hasApiKey,
      secretsRedacted: false,
      isBare: true,
      error: "",
    };
  }
  const unknown = keys.filter((key) => !CONFIG_FIELDS.has(key));
  const suffix = unknown.length > 4 ? " 等" : "";
  return {
    ok: false,
    error: `备份文件格式无效：包含未识别字段（${unknown.slice(0, 4).join("、")}${suffix}），需包含 config 或有效的连接配置对象。`,
  };
}

function hasUnsavedConfigChanges() {
  const cfg = state.config;
  if (!cfg) return false;
  const current = buildConfigPayload();
  const savedGroups = uniquePositiveIds(cfg.default_group_ids);
  const currentGroups = uniquePositiveIds(current.default_group_ids);
  const groupsChanged =
    savedGroups.length !== currentGroups.length ||
    savedGroups.some((id, idx) => id !== currentGroups[idx]);
  const savedProxy = cfg.default_proxy_id ? Number(cfg.default_proxy_id) : null;
  return (
    normalizeBaseUrl(current.base_url) !== normalizeBaseUrl(cfg.base_url) ||
    current.auth_mode !== (cfg.auth_mode || "api_key") ||
    current.api_key !== String(cfg.api_key ?? "").trim() ||
    groupsChanged ||
    current.default_proxy_id !== savedProxy ||
    current.default_concurrency !== (cfg.default_concurrency ?? 3) ||
    current.default_priority !== (cfg.default_priority ?? 50) ||
    current.enable_schedulable_after_reauth !== (cfg.enable_schedulable_after_reauth !== false) ||
    current.auto_fill_credentials !== (cfg.auto_fill_credentials !== false) ||
    current.auto_confirm_workspace_consent !== (cfg.auto_confirm_workspace_consent !== false) ||
    current.headless_login !== (cfg.headless_login !== false) ||
    current.local_browser_proxy !== String(cfg.local_browser_proxy ?? "").trim()
  );
}

function updateBackupUnsavedHint() {
  const hint = $("backup-unsaved-hint");
  if (!hint) return;
  const dirty = hasUnsavedConfigChanges();
  hint.classList.toggle("hidden", !dirty);
  hint.textContent = dirty
    ? "当前配置表单有未保存修改，导出将使用最近一次已保存的本地配置。"
    : "";
}

function syncBackupExportLink() {
  const scopeEl = $("backup-export-scope");
  const secretsEl = $("backup-export-include-secrets");
  const linkEl = $("backup-export");
  const hintEl = $("backup-export-hint");
  const scope = scopeEl?.value === "all" ? "all" : "config";

  let includeSecrets = false;
  if (scope === "all") {
    if (state.backupExportPrevScope === "config" && secretsEl) {
      state.backupConfigIncludeSecrets = Boolean(secretsEl.checked);
    }
    if (secretsEl) {
      secretsEl.checked = true;
      secretsEl.disabled = true;
    }
    state.backupExportPrevScope = "all";
    includeSecrets = true;
  } else {
    if (secretsEl) {
      if (state.backupExportPrevScope === "all") {
        secretsEl.checked = state.backupConfigIncludeSecrets;
      } else {
        state.backupConfigIncludeSecrets = Boolean(secretsEl.checked);
      }
      secretsEl.disabled = false;
      includeSecrets = Boolean(secretsEl.checked);
    }
    state.backupExportPrevScope = "config";
  }

  const url = `/api/storage/export?scope=${scope}&include_secrets=${includeSecrets ? "true" : "false"}`;
  if (linkEl) {
    linkEl.href = url;
    linkEl.textContent =
      scope === "all"
        ? "导出完整备份 JSON（含凭据）"
        : includeSecrets
          ? "导出配置 JSON（含明文密钥）"
          : "导出配置 JSON（脱敏）";
  }
  if (hintEl) {
    hintEl.textContent =
      scope === "all"
        ? "完整备份包含连接配置、明文管理员密钥及所有账号密码与 2FA 密钥，不支持脱敏导出，请妥善保管。"
        : includeSecrets
          ? "将包含明文管理员密钥 / Token（不含账号密码与 2FA），请勿上传或分享至公开位置。"
          : "仅导出中转站地址、鉴权方式与默认策略，管理员密钥 / Token 将置空脱敏，不含账号密码与 2FA。";
  }
}

function updateBackupFileBadge(text, pillClass = "pill-neutral", hidden = false) {
  const badge = $("backup-file-badge");
  if (!badge) return;
  const shouldHide = hidden || !text;
  badge.textContent = text || "";
  badge.className = `pill ${pillClass}` + (shouldHide ? " hidden" : "");
  badge.classList?.toggle("hidden", shouldHide);
}

function clearBackupPreviewState(clearMsg = true) {
  state.backupPreviewSeq++;
  state.backupPayload = null;
  const importBtn = $("backup-import");
  if (importBtn) importBtn.classList.add("hidden");
  const panel = $("backup-preview-panel");
  if (panel) {
    panel.classList.add("hidden");
    panel.innerHTML = "";
  }
  if (clearMsg) setMsg("backup-msg", "");
}

function syncBackupImportOptions({ applyFileDefaults = false } = {}) {
  const info = state.backupFileInfo;
  const prevInfo = state.backupLastFileInfo;
  const isNewInfo = info !== prevInfo;
  const isPureConfig = Boolean(info?.ok && info.scope === "config");
  const wasPureConfig = Boolean(prevInfo?.ok && prevInfo.scope === "config");
  const isFullBackup = Boolean(info?.ok && info.scope === "all");

  const configCb = $("backup-config");
  const keepKeyCb = $("backup-keep-api-key");
  const importAccountsCb = $("backup-import-accounts");
  const strategyEl = $("backup-strategy");

  if (isPureConfig && (applyFileDefaults || isNewInfo)) {
    if (!wasPureConfig && state.backupPrevRestoreConfig === null) {
      state.backupPrevRestoreConfig = Boolean(configCb?.checked);
    }
    if (configCb) configCb.checked = true;
    if (importAccountsCb) importAccountsCb.checked = false;
  } else if (!isPureConfig && isNewInfo && wasPureConfig) {
    if (state.backupPrevRestoreConfig !== null) {
      if (configCb) configCb.checked = state.backupPrevRestoreConfig;
      state.backupPrevRestoreConfig = null;
    }
    if (importAccountsCb) importAccountsCb.checked = true;
  } else if (isFullBackup && applyFileDefaults) {
    if (importAccountsCb) importAccountsCb.checked = true;
  }
  state.backupLastFileInfo = info;

  if (isPureConfig) {
    if (importAccountsCb) {
      importAccountsCb.checked = false;
      importAccountsCb.disabled = true;
    }
    if (strategyEl) strategyEl.disabled = true;
  } else {
    if (importAccountsCb) importAccountsCb.disabled = false;
    if (strategyEl) strategyEl.disabled = !importAccountsCb?.checked;
  }
  if (keepKeyCb) keepKeyCb.disabled = !configCb?.checked;

  const locked = Boolean(state.storage?.load_error || state.job?.running || state.backupBusy);
  if ($("backup-preview")) $("backup-preview").disabled = locked;
  if ($("backup-import")) $("backup-import").disabled = locked;
}

function formatConfigDiffValue(field, value, redacted = false) {
  if (field === "api_key" || redacted) {
    return SAFE_REDACTED_VALUES.has(value) ? value : value ? "已设置（已脱敏）" : "未设置";
  }
  if (field === "auth_mode") {
    if (value === "api_key") return "Admin API Key (x-api-key)";
    if (value === "bearer") return "管理员 JWT (Bearer Token)";
  }
  if (typeof value === "boolean") return value ? "开启" : "关闭";
  if (Array.isArray(value)) return value.length ? value.join(", ") : "空";
  if (value === null || value === undefined || value === "") return "未设置";
  return String(value);
}

function formatBackupSummaryMessage(result, isPreview) {
  const parts = [isPreview ? "预览完成" : "导入完成"];
  if (result.will_restore_config) {
    const changes = result.config_summary?.changes || [];
    parts.push(
      result.config_summary?.changed
        ? `${isPreview ? "将" : "已"}恢复配置（${changes.length} 项变更）`
        : "配置无变更",
    );
  }
  if (result.will_import_accounts) {
    parts.push(`新增 ${result.added ?? 0}`);
    parts.push(`覆盖 ${result.overwritten ?? 0}`);
    parts.push(`跳过 ${result.skipped ?? 0}`);
    if (result.blocked?.length) {
      parts.push(`待处理账号跳过 ${result.blocked.length}`);
    }
  } else if (result.has_accounts) {
    parts.push(`跳过账号导入（${result.incoming_account_count ?? 0} 个）`);
  }
  return parts.join(" · ");
}

function renderBackupPreview(result) {
  const panel = $("backup-preview-panel");
  if (!panel) return;
  if (!result) {
    panel.classList.add("hidden");
    panel.innerHTML = "";
    return;
  }

  const sections = [];
  const cfgSummary = result.config_summary || {};
  const changes = Array.isArray(cfgSummary.changes) ? cfgSummary.changes : [];
  const cfgBadge = !result.will_restore_config
    ? '<span class="pill pill-neutral">本次不恢复</span>'
    : cfgSummary.changed
      ? `<span class="pill pill-info">${changes.length} 项变更</span>`
      : '<span class="pill pill-success">无变更</span>';

  let cfgBody = "";
  if (result.will_restore_config) {
    const actionKey = cfgSummary.api_key_action || "unchanged";
    const actionInfo = API_KEY_ACTION_INFO[actionKey] || { text: "保持不变", cls: "" };
    const redactedTag = cfgSummary.secrets_redacted
      ? '<span class="pill pill-neutral">脱敏文件</span>'
      : "";
    cfgBody += `<div class="backup-key-note ${actionInfo.cls}"><span>密钥处理：${escapeHtml(actionInfo.text)}</span>${redactedTag}</div>`;
    if (cfgSummary.connection_changed) {
      cfgBody += '<p class="backup-preview-note">连接参数将变更，导入后会清空已加载的分组/代理缓存，请重新测试连接。</p>';
    }
    if (changes.length) {
      const itemsHtml = changes
        .map((change) => {
          const isRedacted = change.field === "api_key" || Boolean(change.redacted);
          const isCleared = change.field === "api_key" && actionKey === "cleared";
          const beforeText = formatConfigDiffValue(change.field, change.before, isRedacted);
          const afterText = formatConfigDiffValue(change.field, change.after, isRedacted);
          return `<li class="backup-diff-item${isCleared ? " is-warn" : ""}">
            <span class="backup-diff-label">${escapeHtml(change.label || change.field)}</span>
            <span class="backup-diff-values mono">
              <span class="diff-before">${escapeHtml(beforeText)}</span>
              <span class="diff-arrow" aria-hidden="true">→</span>
              <span class="diff-after">${escapeHtml(afterText)}</span>
            </span>
          </li>`;
        })
        .join("");
      cfgBody += `<ul class="backup-diff-list">${itemsHtml}</ul>`;
    } else {
      cfgBody += '<p class="backup-preview-empty">与当前已保存配置一致，无字段变更。</p>';
    }
  } else {
    cfgBody = '<p class="backup-preview-empty">未勾选「恢复连接与默认配置」，本地配置将保持不变。</p>';
  }

  sections.push(`<div class="backup-preview-section">
    <div class="backup-preview-head"><span>连接与默认配置</span>${cfgBadge}</div>
    ${cfgBody}
  </div>`);

  if (result.has_accounts) {
    const total = Number(result.incoming_account_count ?? 0);
    const duplicates = Array.isArray(result.duplicates) ? result.duplicates : [];
    const blocked = Array.isArray(result.blocked) ? result.blocked : [];
    const acctBadge = result.will_import_accounts
      ? `<span class="pill pill-info">共 ${total} 个</span>`
      : '<span class="pill pill-neutral">已跳过</span>';
    let acctBody = "";
    if (result.will_import_accounts) {
      acctBody += `<div class="backup-stats-row mono">
        <span class="backup-stat-chip">总计 ${total}</span>
        <span class="backup-stat-chip ok">新增 ${Number(result.added ?? 0)}</span>
        <span class="backup-stat-chip${result.overwritten ? " warn" : ""}">覆盖 ${Number(result.overwritten ?? 0)}</span>
        <span class="backup-stat-chip">跳过 ${Number(result.skipped ?? 0)}</span>
      </div>`;
      if (duplicates.length) {
        acctBody += `<div class="backup-preview-list"><strong>重复邮箱（${duplicates.length}）：</strong><span class="mono">${duplicates.map((email) => escapeHtml(email)).join("、")}</span></div>`;
      }
      if (blocked.length) {
        acctBody += `<div class="backup-preview-list is-warn"><strong>待处理受保护账号（已跳过 ${blocked.length}）：</strong><span class="mono">${blocked.map((email) => escapeHtml(email)).join("、")}</span></div>`;
      }
    } else {
      acctBody = `<p class="backup-preview-empty">本次跳过账号导入（文件内含 ${total} 个账号）</p>`;
    }
    sections.push(`<div class="backup-preview-section">
      <div class="backup-preview-head"><span>账号队列</span>${acctBadge}</div>
      ${acctBody}
    </div>`);
  }

  panel.innerHTML = sections.join("");
  panel.classList.remove("hidden");
}

function resetConnectionCache() {
  state.connectionResults = {};
  state.groups = [];
  state.proxies = [];
  state.sub2apiAccounts = [];
  state.testedConfig = "";
  const resultsEl = $("connection-results");
  if (resultsEl) resultsEl.innerHTML = "";
  renderSub2APIAccountDatalist();
  setConnPill("未测试连接", "pill-neutral");
}

function openConfigBackupPanel() {
  const details = $("backup-details");
  if (details) details.open = true;
  const scopeEl = $("backup-export-scope");
  if (scopeEl) scopeEl.value = "config";
  syncBackupExportLink();
  updateBackupUnsavedHint();
  details?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
}

async function readBackupJsonFile(file) {
  let text;
  try {
    text = await file.text();
  } catch {
    return { ok: false, error: "无法读取所选文件，请重新选择后重试。", badge: "读取失败" };
  }
  try {
    return { ok: true, data: JSON.parse(text) };
  } catch {
    return { ok: false, error: "无法解析 JSON 文件，请检查文件内容是否为有效的 JSON 格式。", badge: "JSON 无效" };
  }
}

async function handleBackupFileChange() {
  const seq = ++state.backupReadSeq;
  clearBackupPreviewState();
  const file = $("backup-file")?.files?.[0];
  if (!file) {
    state.backupFileInfo = null;
    state.backupLoadedFile = null;
    updateBackupFileBadge("", "pill-neutral", true);
    syncBackupImportOptions();
    return;
  }

  updateBackupFileBadge("识别中…", "pill-neutral", false);
  const parsed = await readBackupJsonFile(file);
  if (seq !== state.backupReadSeq) return;
  if (!parsed.ok) {
    state.backupFileInfo = null;
    state.backupLoadedFile = file;
    updateBackupFileBadge(parsed.badge, "pill-danger", false);
    setMsg("backup-msg", parsed.error, true);
    syncBackupImportOptions();
    return;
  }

  const info = inspectBackupPayload(parsed.data);
  state.backupFileInfo = info;
  state.backupLoadedFile = file;
  if (!info.ok) {
    updateBackupFileBadge("格式无效", "pill-danger", false);
    setMsg("backup-msg", info.error, true);
    syncBackupImportOptions();
    return;
  }
  updateBackupFileBadge(info.label, info.scope === "all" ? "pill-info" : "pill-success", false);
  setMsg("backup-msg", "");
  syncBackupImportOptions({ applyFileDefaults: true });
}

async function previewBackupImport() {
  if (state.backupBusy || state.storage?.load_error || state.job?.running) return;
  const file = $("backup-file")?.files?.[0];
  if (!file) {
    clearBackupPreviewState(false);
    setMsg("backup-msg", "请先选择一个 JSON 备份或配置文件。", true);
    return;
  }

  const readSeq = state.backupReadSeq;
  const previewSeq = ++state.backupPreviewSeq;
  state.backupBusy = true;
  syncBackupImportOptions();
  try {
    const parsed = await readBackupJsonFile(file);
    if (readSeq !== state.backupReadSeq || previewSeq !== state.backupPreviewSeq) return;
    if (!parsed.ok) {
      clearBackupPreviewState(false);
      state.backupFileInfo = null;
      state.backupLoadedFile = file;
      updateBackupFileBadge(parsed.badge, "pill-danger", false);
      setMsg("backup-msg", parsed.error, true);
      return;
    }

    const info = inspectBackupPayload(parsed.data);
    if (state.backupLoadedFile !== file) {
      state.backupFileInfo = info;
      state.backupLoadedFile = file;
      if (info.ok) {
        updateBackupFileBadge(info.label, info.scope === "all" ? "pill-info" : "pill-success", false);
      } else {
        updateBackupFileBadge("格式无效", "pill-danger", false);
      }
      syncBackupImportOptions();
    }
    if (!info.ok) {
      clearBackupPreviewState(false);
      setMsg("backup-msg", info.error, true);
      return;
    }

    const payload = {
      backup: parsed.data,
      strategy: $("backup-strategy")?.value || "skip",
      restore_config: Boolean($("backup-config")?.checked),
      import_accounts: Boolean($("backup-import-accounts")?.checked),
      keep_existing_api_key_if_empty: Boolean($("backup-keep-api-key")?.checked),
    };
    const result = await apiFetch("/api/storage/import", {
      method: "POST",
      body: JSON.stringify({ ...payload, preview: true }),
    });
    if (readSeq !== state.backupReadSeq || previewSeq !== state.backupPreviewSeq) return;
    state.backupPayload = payload;
    renderBackupPreview(result);
    $("backup-import")?.classList.remove("hidden");
    setMsg("backup-msg", formatBackupSummaryMessage(result, true));
  } catch (err) {
    if (readSeq !== state.backupReadSeq || previewSeq !== state.backupPreviewSeq) return;
    clearBackupPreviewState(false);
    setMsg("backup-msg", err.message, true);
  } finally {
    state.backupBusy = false;
    syncBackupImportOptions();
  }
}

async function confirmBackupImport() {
  if (!state.backupPayload || state.backupBusy || state.storage?.load_error || state.job?.running) return;
  const payload = state.backupPayload;
  state.backupBusy = true;
  syncBackupImportOptions();
  try {
    const result = await apiFetch("/api/storage/import", {
      method: "POST",
      body: JSON.stringify({ ...payload, preview: false }),
    });

    state.backupReadSeq++;
    state.backupFileInfo = null;
    state.backupLoadedFile = null;
    const fileInput = $("backup-file");
    if (fileInput) fileInput.value = "";
    updateBackupFileBadge("", "pill-neutral", true);
    clearBackupPreviewState(false);

    if (result.will_restore_config && result.config_summary?.connection_changed) {
      resetConnectionCache();
    }

    const summary = formatBackupSummaryMessage(result, false);
    try {
      await refreshState();
      const validIds = new Set(state.accounts.map((item) => item.id));
      for (const id of Array.from(state.selectedIds)) {
        if (!validIds.has(id)) state.selectedIds.delete(id);
      }
      updateSelectionControls();
      setMsg("backup-msg", summary);
      showToast(summary, "ok");
    } catch (refreshErr) {
      const warnMsg = `${summary}；但刷新页面状态失败：${refreshErr.message}，请手动刷新页面。`;
      setMsg("backup-msg", warnMsg, true);
      showToast(warnMsg, "warn");
    }
  } catch (err) {
    setMsg("backup-msg", err.message, true);
  } finally {
    state.backupBusy = false;
    syncBackupImportOptions();
  }
}

function accountOutcome(entry) {
  const pending = state.job?.pending_saves?.[entry.id];
  const result = pending?.result || entry.run_result;
  return { pending, result, status: result?.status || entry.last_status };
}

function updateStatsStrip() {
  const total = state.accounts.length;
  const withTotp = state.accounts.filter((a) => a.has_totp).length;
  const okCount = state.accounts.filter((a) => accountOutcome(a).status === "success").length;
  const errCount = state.accounts.filter((a) => accountOutcome(a).status === "error").length;
  const bannedCount = state.accounts.filter((a) => accountOutcome(a).status === "banned").length;

  $("stat-total").textContent = String(total);
  $("stat-totp").textContent = String(withTotp);
  $("stat-success").textContent = String(okCount);
  $("stat-failed").textContent = String(errCount);
  $("stat-banned").textContent = String(bannedCount);
}

function bannedAccountSelection() {
  const allBanned = state.accounts.filter((account) => accountOutcome(account).status === "banned");
  const selectedBanned = allBanned.filter((account) => state.selectedIds.has(account.id));
  return { allBanned, selectedBanned, targets: selectedBanned.length ? selectedBanned : allBanned };
}

function updateSelectionControls() {
  const count = state.selectedIds.size;
  const btn = $("btn-batch-run");
  const label = $("batch-run-label");
  const hint = $("selected-hint");
  if (btn) btn.disabled = count === 0 || state.job?.running || !!state.storage?.load_error;
  if (label) label.textContent = count > 0 ? `批量登入选中 (${count})` : "批量登入选中";
  if (hint) hint.textContent = count > 0 ? `已勾选 ${count} 个账号` : "未勾选账号";

  const { allBanned, selectedBanned, targets } = bannedAccountSelection();
  const deleteBanned = $("btn-delete-banned");
  deleteBanned.classList.toggle("hidden", allBanned.length === 0 && state.statusFilter !== "banned");
  deleteBanned.disabled = targets.length === 0 || !!state.job?.running || !!state.storage?.load_error;
  $("delete-banned-label").textContent = selectedBanned.length
    ? `删除选中已封禁 (${selectedBanned.length})`
    : `批量删除已封禁 (${allBanned.length})`;

  const visible = getFilteredAccounts();
  const selectAll = $("select-all");
  if (selectAll) {
    selectAll.checked = visible.length > 0 && visible.every((a) => state.selectedIds.has(a.id));
    selectAll.indeterminate =
      !selectAll.checked && visible.some((a) => state.selectedIds.has(a.id));
  }
}

function renderConfig(cfg) {
  if (!cfg) return;
  state.config = cfg;
  $("cfg-base-url").value = cfg.base_url || "";
  $("cfg-auth-mode").value = cfg.auth_mode || "api_key";
  $("cfg-api-key").value = cfg.api_key || "";
  $("cfg-concurrency").value = cfg.default_concurrency ?? 3;
  $("cfg-priority").value = cfg.default_priority ?? 50;
  $("cfg-browser-proxy").value = cfg.local_browser_proxy || "";
  $("cfg-auto-fill").checked = cfg.auto_fill_credentials !== false;
  $("cfg-auto-confirm-consent").checked = cfg.auto_confirm_workspace_consent !== false;
  $("cfg-enable-sched").checked = cfg.enable_schedulable_after_reauth !== false;
  const headlessEl = $("cfg-headless-login");
  if (headlessEl) headlessEl.checked = cfg.headless_login !== false;
  $("cfg-group-ids-raw").value = (cfg.default_group_ids || []).join(",");

  const preview = $("cfg-summary-preview");
  if (preview) {
    preview.textContent = cfg.base_url ? cfg.base_url : "未配置地址";
  }

  renderGroupChips();
  renderProxySelects(cfg.default_proxy_id ?? "");
  updateBackupUnsavedHint();
}

function renderGroupChips(activeIds = new Set(state.config?.default_group_ids || [])) {
  const container = $("cfg-group-chips");
  if (!state.groups.length) {
    container.innerHTML = '<span class="muted">尚未加载分组，也可直接在右侧填分组 ID</span>';
    return;
  }
  container.innerHTML = state.groups
    .map((g) => {
      const checked = activeIds.has(Number(g.id)) ? "checked" : "";
      const platform = g.platform ? ` (${escapeHtml(g.platform)})` : "";
      return `<label class="group-chip">
        <input type="checkbox" class="cfg-group-cb styled-cb" value="${Number(g.id)}" ${checked} />
        <span>#${Number(g.id)} ${escapeHtml(g.name || "未命名")}${platform}</span>
      </label>`;
    })
    .join("");
}

function renderProxySelects(defaultValue = $("cfg-default-proxy").value) {
  const selects = [
    { el: $("cfg-default-proxy"), emptyLabel: "不使用 / 保持原样", val: defaultValue },
    { el: $("add-sub2api-proxy"), emptyLabel: "跟随默认设置", val: $("add-sub2api-proxy").value },
    { el: $("batch-sub2api-proxy"), emptyLabel: "跟随默认设置", val: $("batch-sub2api-proxy").value },
    { el: $("edit-sub2api-proxy"), emptyLabel: "跟随默认设置", val: $("edit-sub2api-proxy").value },
  ];
  for (const item of selects) {
    const opts = [`<option value="">${item.emptyLabel}</option>`];
    for (const p of state.proxies) {
      const label = `#${Number(p.id)} ${escapeHtml(p.name || p.host || "")}`;
      opts.push(`<option value="${Number(p.id)}">${label}</option>`);
    }
    if (item.val && !state.proxies.some((proxy) => Number(proxy.id) === Number(item.val))) {
      opts.push(`<option value="${escapeHtml(item.val)}">#${escapeHtml(item.val)}（列表未加载）</option>`);
    }
    item.el.innerHTML = opts.join("");
    item.el.value =
      item.val !== null && item.val !== undefined && item.val !== ""
        ? String(item.val)
        : "";
  }
}

function renderSub2APIAccountDatalist() {
  const dl = $("sub2api-accounts-datalist");
  if (!dl) return;
  dl.innerHTML = state.sub2apiAccounts
    .map((a) => {
      const email = a?.extra?.email || a?.credentials?.email || a?.email || "";
      const label = `${a.name || ""} ${email}`.trim();
      return `<option value="${Number(a.id)}">${escapeHtml(label)}</option>`;
    })
    .join("");
}

function modeBadge(entry) {
  if (entry.mode === "create") {
    return '<span class="pill pill-info">新建账号</span>';
  }
  if (entry.mode === "reauth") {
    const idLabel = entry.target_account_id ? ` #${entry.target_account_id}` : "";
    return `<span class="pill pill-warning">重登${idLabel}</span>`;
  }
  const idLabel = entry.target_account_id ? ` → #${entry.target_account_id}` : "";
  return `<span class="pill pill-neutral">智能匹配${idLabel}</span>`;
}

function statusPill(status) {
  if (status === "success") {
    return '<span class="pill pill-success">成功</span>';
  }
  if (status === "error") {
    return '<span class="pill pill-danger">失败</span>';
  }
  if (status === "banned") return '<span class="pill pill-banned">已封禁</span>';
  if (status === "cancelled") {
    return '<span class="pill pill-warning">已取消</span>';
  }
  if (status === "reconcile_required") {
    return '<span class="pill pill-warning">结果待核对</span>';
  }
  if (status === "skipped") return '<span class="pill pill-warning">已跳过</span>';
  return '<span class="pill pill-neutral">未运行</span>';
}

function getFilteredAccounts() {
  const q = state.searchQuery.trim().toLowerCase();
  return state.accounts.filter((entry) => {
    const { pending, result, status } = accountOutcome(entry);
    if (state.statusFilter === "attention" && !pending && status !== "reconcile_required" &&
        !(result?.stage === "written" && result.scheduling === "pending")) return false;
    if (state.statusFilter === "idle" && status) return false;
    if (state.statusFilter === "success" && status !== "success") return false;
    if (state.statusFilter === "error" && status !== "error") return false;
    if (state.statusFilter === "banned" && status !== "banned") return false;
    if (!q) return true;
    const hay = [
      entry.email,
      entry.display_name,
      entry.target_account_id ? `#${entry.target_account_id}` : "",
      entry.last_sub2api_account_id ? `#${entry.last_sub2api_account_id}` : "",
    ]
      .join(" ")
      .toLowerCase();
    return hay.includes(q);
  });
}

function renderAccounts() {
  updateStatsStrip();
  $("accounts-count").textContent = String(state.accounts.length);

  const visible = getFilteredAccounts();
  const tbody = $("accounts-tbody");
  const job = state.job?.running ? state.job : null;
  const pendingIds = new Set(
    Array.isArray(job?.pending_entry_ids)
      ? job.pending_entry_ids
      : (job?.items || []).filter((item) => item.status === "pending").map((item) => item.entry_id),
  );

  let rowsHtml;
  if (!visible.length) {
    const isFiltering = state.accounts.length > 0;
    rowsHtml = `<tr>
      <td colspan="5" class="empty-cell">
        <div class="empty-state">
          <svg viewBox="0 0 48 48" width="38" height="38" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
            <rect x="8" y="10" width="32" height="28" rx="6"/>
            <path d="M16 20h16M16 27h10"/>
          </svg>
          <p>${isFiltering ? "没有匹配的账号" : "暂无本地账号"}</p>
          <small>${isFiltering ? "试试清空搜索关键词或切换状态筛选" : "在上方单个添加或批量粘贴导入，即可一键拉起隔离窗口登入中转站"}</small>
        </div>
      </td>
    </tr>`;
  } else {
    rowsHtml = visible
      .map((entry) => {
        const isRunning = entry.id === job?.current_entry_id;
        const isQueued = !isRunning && pendingIds.has(entry.id);
        const rowCls = isRunning ? "row-running" : isQueued ? "row-queued" : "";
        const initial = (entry.email || "?").trim().charAt(0).toUpperCase();
        const totp = entry.totp_preview;
        const totpHtml = totp
          ? `<button type="button" class="totp-badge mono" data-action="copy-totp" data-id="${escapeHtml(entry.id)}" title="点击复制验证码">
               <span>${escapeHtml(formatTotpCode(totp.code))}</span>
               <span class="totp-sec"></span>
             </button>`
          : '<span class="muted">未配置</span>';

        const subParts = [modeBadge(entry)];
        if (entry.display_name) {
          subParts.push(`<span class="meta-chip">${escapeHtml(entry.display_name)}</span>`);
        }
        if (entry.last_sub2api_account_id) {
          subParts.push(`<span class="meta-chip mono">中转 #${entry.last_sub2api_account_id}</span>`);
        }

        const { pending, result, status } = accountOutcome(entry);
        const locked = state.job?.running || !!state.storage?.load_error;
        let statusHtml;
        let message;
        let runAt = "";
        let extraStatusHtml = "";
        if (isRunning) {
          const step = jobStepInfo(job.step);
          statusHtml = `<span class="pill ${step.cls}">${escapeHtml(step.label)}</span>`;
          if (job.step === "waiting_user" && job.waiting_reason) {
            message = job.waiting_reason;
          } else if (job.step === "logging_in" && job.login_stage === "switching_to_visible") {
            message = "正在将 Chrome 切到前台";
          } else if (job.step === "logging_in" && job.browser_visible === false) {
            message = "正在后台隐藏运行 Chrome，需人工确认时会自动切到前台";
          } else {
            message = step.hint;
          }
        } else if (isQueued) {
          statusHtml = '<span class="pill pill-queued">排队中</span>';
          message = "等待前面账号完成";
        } else {
          statusHtml = statusPill(status);
          message = result?.message || entry.last_message;
          if (entry.last_run_at) {
            const dateTime = entry.last_run_at.replace(" ", "T");
            const label = entry.last_run_at.replace("T", " ");
            runAt = `<time class="status-time mono" datetime="${escapeHtml(dateTime)}" title="上次执行时间">${escapeHtml(label)}</time>`;
          }
          const action = pending ? ["retry-save", "补存本地结果"]
            : status === "reconcile_required" ? ["reconcile", "核对远端结果"]
            : result?.stage === "written" && result.scheduling === "pending"
              ? ["retry-scheduling", "重试开启调度"]
              : null;
          const resultAction = action
            ? `<div class="result-actions"><button type="button" class="btn btn-secondary btn-xs"
                 data-action="${action[0]}" data-id="${escapeHtml(entry.id)}" ${locked ? "disabled" : ""}>${action[1]}</button>
                 ${!pending && status === "reconcile_required" ? `<button type="button" class="btn btn-ghost btn-xs"
                 data-action="resolve" data-id="${escapeHtml(entry.id)}" ${locked ? "disabled" : ""}>人工确认</button>` : ""}
                 </div>`
            : "";
          extraStatusHtml =
            `${pending ? `<div class="status-msg inline-msg err">${escapeHtml(pending.error)}</div>` : ""}` +
            `${status === "reconcile_required" && state.reconcileMessages.has(entry.id)
              ? `<div class="status-msg inline-msg err">${escapeHtml(state.reconcileMessages.get(entry.id))}</div>`
              : ""}` +
            resultAction;
        }

        return `<tr class="${rowCls}">
          <td class="col-check">
            <input type="checkbox" class="row-check styled-cb" data-id="${escapeHtml(entry.id)}" />
          </td>
          <td>
            <div class="acct-main">
              <div class="acct-avatar" aria-hidden="true">${escapeHtml(initial)}</div>
              <div>
                <div class="acct-email">${escapeHtml(entry.email)}</div>
                <div class="acct-sub">${subParts.join("")}</div>
              </div>
            </div>
          </td>
          <td>${totpHtml}</td>
          <td>
            ${statusHtml}
            ${message ? `<div class="status-msg">${escapeHtml(message)}</div>` : ""}
            ${runAt}
            ${extraStatusHtml}
          </td>
          <td class="col-actions">
            <div class="action-group">
              <button type="button" class="btn btn-primary btn-xs" data-action="run-one" data-id="${escapeHtml(entry.id)}" ${locked || pending || status === "reconcile_required" ? "disabled" : ""}>登入</button>
              <button type="button" class="btn btn-ghost icon-btn" data-action="edit" data-id="${escapeHtml(entry.id)}" title="编辑账号" ${locked ? "disabled" : ""}>
                <svg viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 3.5l3 3L7 16H4v-3l9.5-9.5z"/></svg>
              </button>
              <button type="button" class="btn btn-danger icon-btn" data-action="del" data-id="${escapeHtml(entry.id)}" title="删除账号" ${locked || pending || status === "reconcile_required" ? "disabled" : ""}>
                <svg viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6h12M8 6V4h4v2M6 6l1 10h6l1-10"/></svg>
              </button>
            </div>
          </td>
        </tr>`;
      })
      .join("");
  }

  if (rowsHtml !== state.accountRowsHtml) {
    tbody.innerHTML = rowsHtml;
    state.accountRowsHtml = rowsHtml;
  }
  tbody.querySelectorAll(".row-check").forEach((input) => {
    input.checked = state.selectedIds.has(input.dataset.id);
  });
  renderAccountTotpCountdowns();
  updateSelectionControls();
}

function renderAccountTotpCountdowns() {
  const previews = new Map(state.accounts.map((entry) => [entry.id, entry.totp_preview]));
  $("accounts-tbody").querySelectorAll(".totp-badge").forEach((button) => {
    const remaining = previews.get(button.dataset.id)?.remaining;
    if (typeof remaining !== "number") return;
    const secEl = button.querySelector(".totp-sec");
    if (secEl) secEl.textContent = `${remaining}s`;
    button.classList.toggle("expiring", remaining <= 5);
  });
}

const STEP_MAP = {
  idle: { label: "空闲", cls: "pill-neutral" },
  launching: { label: "申请授权中", cls: "pill-info", hint: "正在检查目标账号并申请授权链接" },
  logging_in: { label: "浏览器登录中", cls: "pill-info", hint: "正在等待浏览器返回授权结果" },
  waiting_user: { label: "等待人工操作", cls: "pill-warning", hint: "请在浏览器中完成登录" },
  exchanging: { label: "回写 Sub2API 中", cls: "pill-info", hint: "正在保存授权结果" },
  cancelling: { label: "正在取消", cls: "pill-warning", hint: "正在停止登录或等待已发出请求的回执" },
  reconcile_required: { label: "有结果待核对", cls: "pill-warning" },
  interrupted: { label: "可续跑", cls: "pill-warning" },
  partial: { label: "部分完成", cls: "pill-warning" },
  done: { label: "已完成", cls: "pill-success" },
  error: { label: "执行失败", cls: "pill-danger" },
  cancelled: { label: "已取消", cls: "pill-warning" },
};

function jobStepInfo(step) {
  return STEP_MAP[step] || { label: step, cls: "pill-neutral" };
}

function renderStepper(step) {
  const stepper = $("job-stepper");
  if (!stepper) return;
  const nodes = Array.from(stepper.querySelectorAll(".step-node"));
  const lines = Array.from(stepper.querySelectorAll(".step-line"));

  nodes.forEach((n) => n.classList.remove("active", "done", "waiting", "error"));
  lines.forEach((l) => l.classList.remove("done"));

  if (step === "launching") {
    nodes[0].classList.add("active");
  } else if (step === "logging_in") {
    nodes[0].classList.add("done");
    lines[0].classList.add("done");
    nodes[1].classList.add("active");
  } else if (step === "waiting_user") {
    nodes[0].classList.add("done");
    lines[0].classList.add("done");
    nodes[1].classList.add("waiting");
  } else if (step === "exchanging") {
    nodes[0].classList.add("done");
    nodes[1].classList.add("done");
    lines[0].classList.add("done");
    lines[1].classList.add("done");
    nodes[2].classList.add("active");
  } else if (step === "done") {
    nodes.forEach((n) => n.classList.add("done"));
    lines.forEach((l) => l.classList.add("done"));
  } else if (step === "error") {
    nodes[0].classList.add("done");
    lines[0].classList.add("done");
    nodes[3].classList.add("error");
  } else if (step === "cancelled" || step === "cancelling") {
    nodes[1].classList.add("waiting");
  } else if (step === "reconcile_required" || step === "partial") {
    nodes[3].classList.add("waiting");
  }
}

function renderLogs(job, previousRun) {
  const container = $("job-logs");
  const events = job.events || [];
  const reset = previousRun !== job.run_id || job.logs_reset;
  const added = reset ? events : events.filter((event) => event.id > state.logCursor);
  if (!reset && !added.length) return;
  const wasAtEnd = container.scrollHeight - container.scrollTop - container.clientHeight < 20;
  if (reset) {
    container.replaceChildren();
    state.logEvents = [];
  }
  container.querySelector(".log-empty")?.remove();
  for (const event of added) {
    const row = document.createElement("div");
    row.className = "log-line";
    if (event.message.includes("✅")) row.classList.add("ok");
    if (event.message.includes("❌")) row.classList.add("err");
    if (event.message.includes("🚫")) row.classList.add("banned");
    if (/[⏸⏹⏭]/u.test(event.message)) row.classList.add("warn");
    const timestamp = document.createElement("span");
    timestamp.className = "log-ts";
    timestamp.textContent = "[" + event.time + "] ";
    row.append(timestamp, document.createTextNode(event.message));
    container.append(row);
    state.logEvents.push(event);
  }
  if (state.logEvents.length > 1000) {
    state.logEvents.splice(0, state.logEvents.length - 1000);
    while (container.children.length > 1000) container.firstChild.remove();
  }
  if (!container.children.length) {
    const empty = document.createElement("div");
    empty.className = "log-empty";
    empty.textContent = "尚无当前批次日志。";
    container.append(empty);
  }
  state.logCursor = job.log_cursor || 0;
  if (wasAtEnd || reset) container.scrollTop = container.scrollHeight;
}

const STAGE_LABELS = {
  launching_browser: "启动浏览器", loading_page: "加载授权页面", human_verification: "人机验证",
  email_otp: "邮箱验证码", totp: "认证器验证码", workspace_consent: "工作区授权",
  switching_to_visible: "正在将 Chrome 切到前台",
  unknown_page: "等待浏览器操作", waiting_callback: "等待回调", manual_login: "手动登录",
  email: "输入邮箱", password: "输入密码", account_banned: "账号已封禁",
};

function renderBatchDetails(job) {
  const items = job.items || [];
  const pending = items.some((item) => item.status === "pending");
  const retryable = items.some((item) => ["error", "cancelled", "skipped"].includes(item.status));
  $("btn-show-browser")?.classList.toggle("hidden", !job.can_show_browser);
  $("btn-skip-job").classList.toggle("hidden", !job.can_skip);
  $("btn-extend-wait").classList.toggle("hidden", !job.can_extend_wait);
  $("btn-resume-job").classList.toggle("hidden", job.running || !pending);
  $("btn-retry-failed").classList.toggle("hidden", job.running || !retryable);
  const inBrowserPhase = Boolean(job.running) && (job.step === "logging_in" || job.step === "waiting_user");
  const browserModeLabel = !inBrowserPhase || job.login_stage === "switching_to_visible"
    ? ""
    : job.browser_visible === true
      ? "Chrome 窗口已显示"
      : job.browser_visible === false
        ? "后台隐藏"
        : "";
  $("job-login-stage").textContent = [
    STAGE_LABELS[job.login_stage],
    browserModeLabel,
    job.wait_remaining_seconds == null ? "" : "剩余 " + job.wait_remaining_seconds + " 秒",
  ].filter(Boolean).join(" · ");
  const notes = [
    job.missing_ids?.length ? "缺失 ID " + job.missing_ids.join("、") : "",
    job.duplicate_ids?.length ? "重复 ID 已合并 " + job.duplicate_ids.join("、") : "",
    job.blocked_ids?.length ? "待处理账号未加入队列 " + job.blocked_ids.join("、") : "",
    !job.running && job.reconcile_count ? "待核对账号可在账号列表处理。" : "",
    !job.running && job.banned_count ? "已封禁账号重试时默认跳过。" : "",
  ];
  $("job-input-notes").textContent = notes.filter(Boolean).join(" · ");
  $("job-items").classList.toggle("hidden", !items.length);
  $("job-items-list").innerHTML = items.map((item) =>
    "<li>" + escapeHtml(item.email) + " " + (item.status === "pending" ? "待运行" :
      item.status === "running" ? "运行中" : statusPill(item.status)) +
    (item.account_id ? " #" + escapeHtml(item.account_id) : "") +
    (item.message ? " " + escapeHtml(item.message) : "") + "</li>"
  ).join("");
}

function renderJob(job) {
  const previousRun = state.job?.run_id;
  state.job = job;
  renderAccounts();
  syncBackupImportOptions();
  if (!job) return;

  const stepInfo = jobStepInfo(job.step);
  const pill = $("job-step-pill");
  pill.textContent = stepInfo.label;
  pill.className = `pill ${stepInfo.cls}`;

  renderStepper(job.step);

  const progressBar = $("job-progress-bar");
  if (job.total_count > 0) {
    $("job-progress-text").textContent = job.running
      ? `进度 ${job.current_index} / ${job.total_count} · ${job.current_email}`
      : `最近队列：共 ${job.total_count} 个`;
    const finished = (job.items || []).filter((item) => !["pending", "running"].includes(item.status)).length;
    const remaining = job.total_count - finished;
    $("job-stats-text").textContent =
      `成功 ${job.completed_count} · 失败 ${job.failed_count} · 已取消 ${job.cancelled_count} · 待核对 ${job.reconcile_count}` +
      (job.skipped_count ? ` · 已跳过 ${job.skipped_count}` : "") +
      (job.banned_count ? ` · 已封禁 ${job.banned_count}` : "") +
      (!job.running && remaining ? ` · 未开始 ${remaining}` : "");
    const doneRatio = (finished / job.total_count) * 100;
    const pct = job.running ? Math.max(doneRatio, ((job.current_index - 0.5) / job.total_count) * 100) : doneRatio;
    progressBar.style.width = `${Math.max(0, Math.min(100, pct))}%`;
  } else {
    $("job-progress-text").textContent = "等待启动任务";
    $("job-stats-text").textContent = "";
    progressBar.style.width = "0%";
  }

  const waitingBanner = $("waiting-banner");
  if (job.running && job.step === "waiting_user" && job.waiting_reason) {
    waitingBanner.classList.remove("hidden");
    const waitingTitle = $("waiting-title");
    if (waitingTitle) {
      waitingTitle.textContent =
        job.login_stage === "switching_to_visible" || job.browser_visible === false
          ? "正在将 Chrome 切到前台"
          : "需要你在 Chrome 窗口中手动完成";
    }
    $("waiting-reason").textContent = job.waiting_reason;
  } else {
    waitingBanner.classList.add("hidden");
  }

  const helperBox = $("helper-box");
  if (job.running && job.helper) {
    helperBox.classList.remove("hidden");
    $("helper-email").textContent = job.helper.email || "";
    const totpSpot = $("helper-totp-spotlight");
    if (job.helper.totp) {
      totpSpot.classList.remove("hidden");
      const codeEl = $("helper-totp-code");
      const barEl = $("helper-totp-bar");
      const isExpiring = job.helper.totp.remaining <= 5;
      codeEl.textContent = formatTotpCode(job.helper.totp.code);
      codeEl.classList.toggle("expiring", isExpiring);
      barEl.classList.toggle("expiring", isExpiring);
      $("helper-totp-remain").textContent = `${job.helper.totp.remaining}s`;
      const pct = Math.max(0, Math.min(100, (job.helper.totp.remaining / 30) * 100));
      barEl.style.width = `${pct}%`;
    } else {
      totpSpot.classList.add("hidden");
    }
  } else {
    helperBox.classList.add("hidden");
  }

  const cancelBtn = $("btn-cancel-job");
  cancelBtn.classList.toggle("hidden", !job.running);
  cancelBtn.disabled = job.step === "cancelling";

  $("manual-callback-details").classList.toggle("hidden", !job.accepts_callback);
  $("btn-submit-callback").disabled = !job.accepts_callback;

  renderLogs(job, previousRun);
  renderBatchDetails(job);
}

function renderStorage(storage) {
  state.storage = storage;
  const blocked = !!storage?.load_error;
  $("storage-recovery").classList.toggle("hidden", !blocked);
  $("storage-error").textContent = storage?.load_error || "";
  $("storage-recovery").querySelector('[data-storage-action="restore_backup"]').hidden = !storage?.backup_available;
  $("btn-save-config").disabled = blocked;
  $("backup-export").classList.toggle("hidden", blocked);
  syncBackupImportOptions();
  $("batch-import").disabled = blocked;
  $("single-form").querySelector('button[type="submit"]').disabled = blocked;
  $("batch-form").querySelector('button[type="submit"]').disabled = blocked;
}

function syncJobState(url, options) {
  // Apply local snapshots in request order, including manual job actions.
  const request = state.jobSync.then(async () => {
    const resolvedUrl = typeof url === "function" ? url() : url;
    const data = await apiFetch(resolvedUrl, options);
    if (data.storage !== undefined) renderStorage(data.storage);
    if (Array.isArray(data.accounts)) state.accounts = data.accounts;
    renderJob(data.job);
    ensurePolling(Boolean(data.job?.running));
    return data;
  });
  state.jobSync = request.catch(() => {});
  return request;
}

async function refreshState() {
  const data = await syncJobState("/api/state");
  renderConfig(data.config);
}

function refreshAccountsOnly() {
  return syncJobState("/api/state");
}

function ensurePolling(active) {
  if (!active) {
    if (state.pollTimer !== null) {
      clearTimeout(state.pollTimer);
      state.pollTimer = null;
    }
    return;
  }
  if (state.pollTimer !== null) return;
  let failures = 0;
  const poll = async () => {
    const activeTimer = state.pollTimer;
    let res = null;
    try {
      res = await syncJobState(
        () => "/api/jobs/status?after_log_id=" + state.logCursor,
        { signal: AbortSignal.timeout(8000) },
      );
      if (!res.job?.running && !Array.isArray(res.accounts)) {
        await refreshAccountsOnly();
      }
      failures = 0;
      $("job-poll-status").textContent = "";
    } catch {
      failures++;
      $("job-poll-status").textContent = "连接中断，状态可能延迟。正在重试。";
    }
    if (state.pollTimer === activeTimer) {
      state.pollTimer = null;
    }
    if (!state.job?.running) {
      if (res?.job) {
        const toastType = res.job.step === "done" ? "ok" : res.job.step === "error" ? "err" : "warn";
        showToast(STEP_MAP[res.job.step]?.label || "批次结束", toastType);
      }
      return;
    }
    if (state.pollTimer === null) {
      state.pollTimer = setTimeout(poll, failures ? Math.min(15000, 1000 * 2 ** failures) : 1000);
    }
  };
  state.pollTimer = setTimeout(poll, 1000);
}

function buildConfigPayload() {
  const proxyRaw = $("cfg-default-proxy")?.value ?? "";
  const concRaw = parseInt($("cfg-concurrency")?.value ?? "", 10);
  const prioRaw = parseInt($("cfg-priority")?.value ?? "", 10);
  return {
    base_url: String($("cfg-base-url")?.value ?? "").trim(),
    auth_mode: $("cfg-auth-mode")?.value || "api_key",
    api_key: String($("cfg-api-key")?.value ?? "").trim(),
    default_group_ids: getSelectedGroupIds(),
    default_proxy_id: proxyRaw ? parseInt(proxyRaw, 10) : null,
    default_concurrency: Number.isFinite(concRaw) ? concRaw : 0,
    default_priority: Number.isFinite(prioRaw) ? prioRaw : 0,
    enable_schedulable_after_reauth: Boolean($("cfg-enable-sched")?.checked),
    auto_fill_credentials: Boolean($("cfg-auto-fill")?.checked),
    auto_confirm_workspace_consent: Boolean($("cfg-auto-confirm-consent")?.checked),
    headless_login: Boolean($("cfg-headless-login")?.checked),
    local_browser_proxy: String($("cfg-browser-proxy")?.value ?? "").trim(),
  };
}

function openEditModal(entry) {
  setMsg("edit-msg", "");
  $("edit-id").value = entry.id;
  $("edit-email").value = entry.email;
  $("edit-password").value = entry.password;
  $("edit-password").type = "password";
  $("edit-totp").value = entry.totp_secret || "";
  $("edit-mode").value = entry.mode || "smart";
  $("edit-target-id").value = entry.target_account_id ?? "";
  $("edit-display-name").value = entry.display_name || "";
  $("edit-browser-proxy").value = entry.browser_proxy || "";
  const proxy = $("edit-sub2api-proxy");
  const proxyId = String(entry.sub2api_proxy_id ?? "");
  if (proxyId && !Array.from(proxy.options).some((item) => item.value === proxyId)) {
    proxy.add(new Option("#" + proxyId + "（列表未加载）", proxyId));
  }
  proxy.value = proxyId;
  $("edit-modal").classList.remove("hidden");
}

function closeEditModal() {
  $("edit-modal").classList.add("hidden");
}

function updateBatchLineCount() {
  const raw = $("batch-text").value || "";
  const lines = raw
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#") && /^[^@\s]+@[^@\s]+\.[^@\s]+/.test(l.split(/----|[\t,| ]/)[0] || ""))
    .length;
  $("batch-line-count").textContent = `识别 ${lines} 个账号`;
}

async function copyCurrentTotp(id) {
  if (!id) return;
  try {
    const current = await apiFetch("/api/accounts/" + encodeURIComponent(id) + "/totp");
    await copyText(current.code, " 2FA 验证码");
  } catch (err) {
    showToast(err.message, "err");
  }
}

function renderDeleteBannedHint() {
  $("delete-banned-hint").textContent = $("delete-banned-remote").checked
    ? "同步删除前会核实远端邮箱。若远端匹配多个账号、无法确认身份或删除失败，将保留本地记录。"
    : "仅清理本地记录，Sub2API 中转站的账号会保留。";
}

function openDeleteBannedDialog() {
  const { selectedBanned, targets } = bannedAccountSelection();
  if (!targets.length || state.job?.running || state.storage?.load_error) return;
  state.deleteBannedIds = targets.map((account) => account.id);
  $("delete-banned-title").textContent = `确认删除 ${targets.length} 个已封禁账号？`;
  $("delete-banned-scope").textContent = selectedBanned.length
    ? "本次仅处理勾选的已封禁账号。" : "本次处理本地列表中的全部已封禁账号。";
  const targetList = $("delete-banned-targets");
  targetList.innerHTML = targets.map((account) => {
    const target = account.target_account_id;
    const last = account.last_sub2api_account_id;
    const id = target || last;
    const hint = target && last && target !== last
      ? `目标 ID #${target} 与上次写入 ID #${last} 冲突`
      : id ? `Sub2API #${id}` : "按邮箱匹配 Sub2API";
    return `<li>${escapeHtml(account.email)} <span class="muted">· ${escapeHtml(hint)}</span></li>`;
  }).join("");
  targetList.classList.remove("hidden");
  $("delete-banned-remote").checked = true;
  $("delete-banned-remote").disabled = false;
  renderDeleteBannedHint();
  setMsg("delete-banned-msg", "");
  $("delete-banned-results").classList.add("hidden");
  $("delete-banned-results").innerHTML = "";
  $("delete-banned-confirm").classList.remove("hidden");
  $("delete-banned-confirm").disabled = false;
  $("delete-banned-cancel").textContent = "取消";
  $("delete-banned-dialog").showModal();
}

async function confirmDeleteBannedAccounts() {
  const confirm = $("delete-banned-confirm");
  if (confirm.disabled || !state.deleteBannedIds.length) return;
  const remote = $("delete-banned-remote");
  const cancel = $("delete-banned-cancel");
  confirm.disabled = remote.disabled = cancel.disabled = true;
  setMsg("delete-banned-msg", "正在删除中，请稍候…");
  try {
    const res = await syncJobState("/api/accounts/banned/delete", {
      method: "POST",
      body: JSON.stringify({ entry_ids: state.deleteBannedIds, delete_remote: remote.checked }),
    });
    for (const id of res.deleted_ids) state.selectedIds.delete(id);
    renderAccounts();
    let summary = `已删除本地 ${res.deleted_local_count} 个，Sub2API 已删除 ${res.deleted_remote_count} 个，` +
      `远端未找到 ${res.remote_not_found_count} 个，失败 ${res.failed_count} 个。`;
    if (res.skipped_ids.length) summary += `另有 ${res.skipped_ids.length} 个账号已跳过。`;
    if (res.storage_error) summary += `本地保存失败：${res.storage_error}`;
    const success = res.ok && res.failed_count === 0;
    setMsg("job-msg", summary, !success);
    if (success) {
      $("delete-banned-dialog").close();
      showToast(summary, "ok");
    } else {
      const results = $("delete-banned-results");
      results.innerHTML = res.items.filter((item) => !item.local_deleted).map((item) =>
        `<li>${escapeHtml(item.email)}<br/><span class="muted">${escapeHtml(item.message)}</span></li>`
      ).join("");
      results.classList.remove("hidden");
      $("delete-banned-title").textContent = "删除结果";
      $("delete-banned-scope").textContent = "";
      $("delete-banned-targets").classList.add("hidden");
      confirm.classList.add("hidden");
      cancel.textContent = "关闭";
      setMsg("delete-banned-msg", summary, true);
      showToast(summary, res.deleted_local_count || res.deleted_remote_count ? "warn" : "err");
    }
    state.deleteBannedIds = [];
  } catch (err) {
    setMsg("delete-banned-msg", err.message, true);
  } finally {
    confirm.disabled = !state.deleteBannedIds.length;
    remote.disabled = !state.deleteBannedIds.length;
    cancel.disabled = false;
  }
}

function bindEvents() {
  const deleteBannedDialog = $("delete-banned-dialog");
  $("btn-delete-banned").addEventListener("click", openDeleteBannedDialog);
  $("delete-banned-remote").addEventListener("change", renderDeleteBannedHint);
  $("delete-banned-confirm").addEventListener("click", confirmDeleteBannedAccounts);
  $("delete-banned-cancel").addEventListener("click", () => deleteBannedDialog.close());
  deleteBannedDialog.addEventListener("cancel", (event) => {
    if ($("delete-banned-cancel").disabled) event.preventDefault();
  });

  $("storage-recovery").addEventListener("click", async (e) => {
    const button = e.target.closest("[data-storage-action]");
    if (!button) return;
    const action = button.dataset.storageAction;
    if (action === "reset" && !window.confirm("重置将启用空配置和空账号列表，原状态文件将归档。继续吗？")) return;
    const buttons = $("storage-recovery").querySelectorAll("[data-storage-action]");
    buttons.forEach((item) => { item.disabled = true; });
    setMsg("storage-msg", "正在恢复本地状态…");
    try {
      const res = await apiFetch("/api/storage/recover", { method: "POST", body: JSON.stringify({ action }) });
      await refreshState();
      showToast(res.archived_file ? `已恢复，原文件已归档为 ${res.archived_file}` : "已恢复本地状态");
    } catch (err) {
      setMsg("storage-msg", err.message, true);
    } finally {
      buttons.forEach((item) => { item.disabled = false; });
    }
  });

  $("btn-open-config-backup")?.addEventListener("click", openConfigBackupPanel);
  $("config-details")?.addEventListener("input", updateBackupUnsavedHint);
  $("config-details")?.addEventListener("change", updateBackupUnsavedHint);

  $("backup-export-scope").addEventListener("change", syncBackupExportLink);
  $("backup-export-include-secrets").addEventListener("change", syncBackupExportLink);
  $("backup-file").addEventListener("change", handleBackupFileChange);
  for (const id of ["backup-strategy", "backup-config", "backup-import-accounts", "backup-keep-api-key"]) {
    $(id).addEventListener("change", () => {
      clearBackupPreviewState();
      syncBackupImportOptions();
    });
  }
  $("backup-preview").addEventListener("click", previewBackupImport);
  $("backup-import").addEventListener("click", confirmBackupImport);
  syncBackupExportLink();
  syncBackupImportOptions();

  const dialog = $("resolve-dialog");
  $("resolve-cancel").addEventListener("click", () => dialog.close());
  async function resolveResult(action) {
    const id = dialog.dataset.entryId;
    const accountId = Number($("resolve-account-id").value);
    if (action === "confirm_written" && (!Number.isSafeInteger(accountId) || accountId < 1)) {
      $("resolve-msg").textContent = "请填写正整数账号 ID。";
      return;
    }
    $("resolve-written").disabled = true;
    $("resolve-not-written").disabled = true;
    try {
      const data = await apiFetch("/api/accounts/" + encodeURIComponent(id) + "/result/resolve", {
        method: "POST", body: JSON.stringify({ action, account_id: action === "confirm_written" ? accountId : null }),
      });
      state.reconcileMessages.delete(id);
      dialog.close();
      await refreshAccountsOnly();
      setMsg("job-msg", data.job?.pending_saves?.[id]?.error || data.result.message,
        !!data.job?.pending_saves?.[id]);
    } catch (err) {
      $("resolve-msg").textContent = err.message;
    } finally {
      $("resolve-written").disabled = false;
      $("resolve-not-written").disabled = false;
    }
  }
  $("resolve-not-written").addEventListener("click", () => resolveResult("mark_not_written"));
  $("resolve-form").addEventListener("submit", (event) => {
    event.preventDefault();
    resolveResult("confirm_written");
  });

  for (const [id, action, successToast] of [
    ["btn-show-browser", "show-browser", "正在将 Chrome 切到前台..."],
    ["btn-skip-job", "skip"], ["btn-extend-wait", "extend-wait"],
    ["btn-resume-job", "resume"], ["btn-retry-failed", "retry-failed"],
  ]) {
    $(id)?.addEventListener("click", async () => {
      const button = $(id);
      if (button.disabled) return;
      button.disabled = true;
      try {
        await syncJobState("/api/jobs/" + action, { method: "POST" });
        setMsg("job-msg", "");
        if (successToast) showToast(successToast, "ok");
      } catch (err) {
        setMsg("job-msg", err.message, true);
      } finally {
        button.disabled = false;
      }
    });
  }

  $("toggle-key-vis").addEventListener("click", () => {
    const inp = $("cfg-api-key");
    const isPwd = inp.type === "password";
    inp.type = isPwd ? "text" : "password";
    $("toggle-key-vis").textContent = isPwd ? "隐藏" : "显示";
  });

  document.querySelectorAll(".toggle-pwd-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const inp = $(btn.dataset.target);
      if (!inp) return;
      const isPwd = inp.type === "password";
      inp.type = isPwd ? "text" : "password";
      btn.textContent = isPwd ? "隐藏" : "显示";
    });
  });

  $("btn-save-config").addEventListener("click", async () => {
    setMsg("cfg-msg", "");
    try {
      const res = await apiFetch("/api/config", {
        method: "PUT",
        body: JSON.stringify(buildConfigPayload()),
      });
      renderConfig(res.config);
      setMsg("cfg-msg", "配置已保存");
      showToast("中转站配置已保存", "ok");
    } catch (err) {
      setMsg("cfg-msg", err.message, true);
      showToast(err.message, "err");
    }
  });

  async function testConnection(resources) {
    const button = $("btn-test-conn");
    if (button.disabled) return;
    button.disabled = true;
    const payload = buildConfigPayload();
    const config = { base_url: payload.base_url, auth_mode: payload.auth_mode, api_key: payload.api_key };
    const signature = JSON.stringify(config);
    if (signature !== state.testedConfig) {
      state.connectionResults = {};
      state.groups = [];
      state.proxies = [];
      state.sub2apiAccounts = [];
      state.testedConfig = signature;
    }
    setMsg("cfg-msg", "正在测试连接…");
    try {
      const res = await apiFetch("/api/sub2api/test", {
        method: "POST", body: JSON.stringify({ ...config, ...(resources ? { resources } : {}) }),
      });
      const labels = { groups: "分组", proxies: "代理", openai_accounts: "OpenAI 账号" };
      Object.assign(state.connectionResults, res.resources);
      if (res.resources.groups?.ok) state.groups = res.groups;
      if (res.resources.proxies?.ok) state.proxies = res.proxies;
      if (res.resources.openai_accounts?.ok) state.sub2apiAccounts = res.openai_accounts;
      renderGroupChips(new Set(payload.default_group_ids));
      renderProxySelects(payload.default_proxy_id ?? "");
      renderSub2APIAccountDatalist();
      $("connection-results").innerHTML = Object.entries(state.connectionResults).map(([resource, result]) =>
        "<div class=\"resource-result\">" + labels[resource] + (result.ok ? " " + result.count + " 项 · 已完整加载" :
          " · " + escapeHtml(result.error) + " <button type=\"button\" class=\"btn btn-ghost btn-xs\" data-resource=\"" +
          resource + "\">重试" + labels[resource] + "</button>") + "</div>"
      ).join("");
      const results = Object.values(state.connectionResults);
      const loaded = results.filter((result) => result.ok).length;
      setConnPill(loaded === results.length ? "连接成功" : loaded ? "部分资源已加载" : "连接失败",
        loaded === results.length ? "pill-success" : loaded ? "pill-warning" : "pill-danger");
      setMsg("cfg-msg", "测试使用当前表单。可点击保存应用配置。");
    } catch (err) {
      setConnPill("连接失败", "pill-danger");
      setMsg("cfg-msg", err.message, true);
    } finally {
      button.disabled = false;
    }
  }

  $("btn-test-conn").addEventListener("click", () => testConnection());
  $("connection-results").addEventListener("click", (event) => {
    const resource = event.target.closest("[data-resource]")?.dataset.resource;
    if (resource) testConnection([resource]);
  });

  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      const target = btn.dataset.tab;
      $("single-form").classList.toggle("active", target === "single");
      $("batch-form").classList.toggle("active", target === "batch");
    });
  });

  $("batch-text").addEventListener("input", updateBatchLineCount);

  $("single-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    setMsg("add-msg", "");
    const targetRaw = $("add-target-id").value.trim();
    const proxyRaw = $("add-sub2api-proxy").value;
    try {
      await apiFetch("/api/accounts", {
        method: "POST",
        body: JSON.stringify({
          email: $("add-email").value.trim(),
          password: $("add-password").value,
          totp_secret: $("add-totp").value.trim(),
          mode: $("add-mode").value,
          target_account_id: targetRaw ? parseInt(targetRaw, 10) : null,
          display_name: $("add-display-name").value.trim(),
          sub2api_proxy_id: proxyRaw ? parseInt(proxyRaw, 10) : null,
          browser_proxy: $("add-browser-proxy").value.trim(),
        }),
      });
      $("single-form").reset();
      setMsg("add-msg", "已添加到本地队列");
      showToast("已添加账号到本地队列", "ok");
      await refreshAccountsOnly();
    } catch (err) {
      setMsg("add-msg", err.message, true);
      showToast(err.message, "err");
    }
  });

  let batchPreviewPayload = null;
  function batchPayload() {
    return {
      text: $("batch-text").value, mode: $("batch-mode").value,
      sub2api_proxy_id: Number($("batch-sub2api-proxy").value) || null,
    };
  }
  $("batch-form").addEventListener("input", () => {
    batchPreviewPayload = null;
    $("batch-import").classList.add("hidden");
    $("batch-preview").replaceChildren();
  });
  $("batch-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const payload = batchPayload();
    try {
      const result = await apiFetch("/api/accounts/batch/preview", {
        method: "POST", body: JSON.stringify(payload),
      });
      if (JSON.stringify(payload) !== JSON.stringify(batchPayload())) return;
      batchPreviewPayload = payload;
      setMsg("batch-msg", "有效 " + result.valid.length + " 行 · 错误 " + result.errors.length +
        " 行 · 略过 " + result.skipped.length + " 行 · 重复 " + result.duplicates.length + " 行");
      const rows = [...result.errors, ...result.skipped].map((item) => "第 " + item.line + " 行 " + item.reason);
      rows.push(...result.duplicates.map((item) => "第 " + item.line + " 行重复邮箱 " + item.email));
      $("batch-preview").textContent = rows.join("\n");
      $("batch-import").classList.toggle("hidden", !result.valid.length);
    } catch (err) {
      setMsg("batch-msg", err.message, true);
    }
  });
  $("batch-import").addEventListener("click", async () => {
    if (!batchPreviewPayload || JSON.stringify(batchPayload()) !== JSON.stringify(batchPreviewPayload)) return;
    const button = $("batch-import");
    button.disabled = true;
    try {
      const result = await apiFetch("/api/accounts/batch", {
        method: "POST", body: JSON.stringify({ ...batchPreviewPayload, valid_only: true }),
      });
      $("batch-text").value = "";
      updateBatchLineCount();
      $("batch-preview").replaceChildren();
      setMsg("batch-msg", "已导入 " + result.count + " 个账号");
      batchPreviewPayload = null;
      button.classList.add("hidden");
      await refreshAccountsOnly();
    } catch (err) {
      setMsg("batch-msg", err.message, true);
    } finally {
      button.disabled = !!state.storage?.load_error;
    }
  });

  $("queue-search").addEventListener("input", (e) => {
    state.searchQuery = e.target.value || "";
    renderAccounts();
  });

  $("status-filter-pills").addEventListener("click", (e) => {
    const btn = e.target.closest(".filter-pill");
    if (!btn) return;
    document.querySelectorAll(".filter-pill").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    state.statusFilter = btn.dataset.filter || "all";
    renderAccounts();
  });

  $("select-all").addEventListener("change", (e) => {
    const visible = getFilteredAccounts();
    if (e.target.checked) {
      visible.forEach((a) => state.selectedIds.add(a.id));
    } else {
      visible.forEach((a) => state.selectedIds.delete(a.id));
    }
    renderAccounts();
  });

  $("accounts-tbody").addEventListener("change", (e) => {
    const cb = e.target.closest(".row-check");
    if (!cb) return;
    const id = cb.dataset.id;
    if (cb.checked) state.selectedIds.add(id);
    else state.selectedIds.delete(id);
    updateSelectionControls();
  });

  $("accounts-tbody").addEventListener("click", async (e) => {
    const btn = e.target.closest("button");
    if (!btn) return;
    const action = btn.dataset.action;
    const id = btn.dataset.id;

    if (action === "resolve") {
      const entry = state.accounts.find((item) => item.id === id);
      const result = entry ? accountOutcome(entry).result : null;
      dialog.dataset.entryId = id;
      $("resolve-account-id").value = result?.account_id || "";
      $("resolve-hint").textContent = "请先在 Sub2API 核实 " + (entry?.email || "此账号") + " 的写入结果。";
      $("resolve-account-id").parentElement.hidden = result?.stage !== "write";
      $("resolve-written").hidden = result?.stage !== "write";
      $("resolve-msg").textContent = state.reconcileMessages.get(id) || "";
      dialog.showModal();
      return;
    }

    if (["retry-save", "reconcile", "retry-scheduling"].includes(action)) {
      btn.disabled = true;
      setMsg("job-msg", "");
      try {
        const res = await apiFetch(`/api/accounts/${encodeURIComponent(id)}/result/${action}`, { method: "POST" });
        if (action === "reconcile") state.reconcileMessages.delete(id);
        await refreshAccountsOnly();
        const pending = res.job?.pending_saves?.[id];
        const message = pending ? `${res.result.message} ${pending.error}` : res.result.message;
        setMsg("job-msg", message, !!pending);
        showToast(message, pending ? "warn" : "ok");
      } catch (err) {
        if (action === "reconcile" && err.status === 409) {
          state.reconcileMessages.set(id, err.message);
          renderAccounts();
        }
        setMsg("job-msg", err.message, true);
        showToast(err.message, "err");
      } finally {
        btn.disabled = false;
      }
      return;
    }

    if (action === "copy-totp") {
      await copyCurrentTotp(id);
      return;
    }

    if (action === "run-one") {
      setMsg("job-msg", "");
      try {
        await syncJobState("/api/jobs/start", {
          method: "POST",
          body: JSON.stringify({ entry_ids: [id] }),
        });
        showToast("已启动登录任务", "ok");
      } catch (err) {
        setMsg("job-msg", err.message, true);
        showToast(err.message, "err");
      }
      return;
    }

    if (action === "edit") {
      const entry = state.accounts.find((a) => a.id === id);
      if (entry) openEditModal(entry);
      return;
    }

    if (action === "del") {
      try {
        await apiFetch(`/api/accounts/${encodeURIComponent(id)}`, { method: "DELETE" });
        state.selectedIds.delete(id);
        showToast("已删除账号", "warn");
        await refreshAccountsOnly();
      } catch (err) {
        setMsg("job-msg", err.message, true);
        showToast(err.message, "err");
      }
    }
  });

  $("btn-batch-run").addEventListener("click", async () => {
    setMsg("job-msg", "");
    const ids = Array.from(state.selectedIds);
    if (!ids.length) {
      showToast("请先勾选至少一个账号", "warn");
      return;
    }
    try {
      await syncJobState("/api/jobs/start", {
        method: "POST",
        body: JSON.stringify({ entry_ids: ids }),
      });
      showToast(`已启动批量队列（共 ${ids.length} 个账号）`, "ok");
    } catch (err) {
      setMsg("job-msg", err.message, true);
      showToast(err.message, "err");
    }
  });

  $("btn-cancel-job").addEventListener("click", async () => {
    try {
      await syncJobState("/api/jobs/cancel", { method: "POST" });
      showToast("正在取消当前任务...", "warn");
    } catch (err) {
      setMsg("job-msg", err.message, true);
    }
  });

  $("btn-submit-callback").addEventListener("click", async () => {
    setMsg("job-msg", "");
    const url = $("manual-callback-url").value.trim();
    const job = state.job;
    if (!url) {
      showToast("请先粘贴回调 URL", "warn");
      return;
    }
    try {
      const res = await syncJobState("/api/jobs/manual-callback", {
        method: "POST",
        body: JSON.stringify({ callback_url: url, run_id: job?.run_id, item_id: job?.current_entry_id }),
      });
      $("manual-callback-url").value = "";
      if (res.authorized) {
        showToast("已接收当前授权回调", "ok");
      } else {
        showToast("当前授权已被拒绝，请查看运行日志", "warn");
      }
    } catch (err) {
      setMsg("job-msg", err.message, true);
      showToast(err.message, "err");
    }
  });

  $("btn-copy-email").addEventListener("click", () => {
    copyText(state.job?.helper?.email || "", "邮箱");
  });
  $("btn-copy-password").addEventListener("click", () => {
    copyText(state.job?.helper?.password || "", "密码");
  });
  $("btn-copy-totp").addEventListener("click", () => {
    copyCurrentTotp(state.job?.helper?.entry_id);
  });
  $("btn-copy-logs").addEventListener("click", () => {
    const text = state.logEvents.map((event) => "[" + event.time + "] " + event.message).join("\n");
    if (!text) {
      showToast("暂无运行日志", "warn");
      return;
    }
    copyText(text, "运行日志");
  });

  $("edit-close").addEventListener("click", closeEditModal);
  $("edit-cancel").addEventListener("click", closeEditModal);
  $("edit-modal").addEventListener("click", (e) => {
    if (e.target === $("edit-modal")) closeEditModal();
  });
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("edit-modal").classList.contains("hidden")) {
      closeEditModal();
    }
  });

  $("edit-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const id = $("edit-id").value;
    const targetRaw = $("edit-target-id").value.trim();
    const proxyRaw = $("edit-sub2api-proxy").value;
    try {
      await apiFetch(`/api/accounts/${encodeURIComponent(id)}`, {
        method: "PUT",
        body: JSON.stringify({
          email: $("edit-email").value.trim(),
          password: $("edit-password").value,
          totp_secret: $("edit-totp").value.trim(),
          mode: $("edit-mode").value,
          target_account_id: targetRaw ? parseInt(targetRaw, 10) : null,
          display_name: $("edit-display-name").value.trim(),
          browser_proxy: $("edit-browser-proxy").value.trim(),
          sub2api_proxy_id: proxyRaw ? parseInt(proxyRaw, 10) : null,
        }),
      });
      closeEditModal();
      showToast("账号修改已保存", "ok");
      await refreshAccountsOnly();
    } catch (err) {
      setMsg("edit-msg", err.message, true);
    }
  });
}

// Local-only TOTP countdown refresh (contacts only 127.0.0.1, never Sub2API)
function startLocalTotpTicker() {
  if (state.tickTimer) return;
  let refreshing = false;
  state.tickTimer = setInterval(async () => {
    let needsFetch = false;
    for (const acct of state.accounts) {
      if (acct.totp_preview && typeof acct.totp_preview.remaining === "number") {
        acct.totp_preview.remaining = Math.max(0, acct.totp_preview.remaining - 1);
        if (acct.totp_preview.remaining === 0) {
          needsFetch = true;
        }
      }
    }
    renderAccountTotpCountdowns();
    // While a job runs, the status response also refreshes TOTP codes.
    if (needsFetch && !state.job?.running && !refreshing) {
      refreshing = true;
      try {
        await refreshAccountsOnly();
      } catch {
        // Ignore
      } finally {
        refreshing = false;
      }
    }
  }, 1000);
}

window.addEventListener("DOMContentLoaded", async () => {
  bindEvents();
  try {
    await refreshState();
  } catch (err) {
    setMsg("cfg-msg", `初始化加载失败: ${err.message}`, true);
  }
  startLocalTotpTicker();
});
