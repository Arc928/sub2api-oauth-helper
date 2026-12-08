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
  pollTimer: null,
  tickTimer: null,
  accountRowsHtml: null,
};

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
    throw new Error(detail);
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
  const checked = Array.from(document.querySelectorAll(".cfg-group-cb:checked"))
    .map((cb) => parseInt(cb.value, 10))
    .filter((n) => Number.isFinite(n) && n > 0);
  const manual = parseGroupIdsRaw($("cfg-group-ids-raw").value);
  return Array.from(new Set([...checked, ...manual]));
}

function updateStatsStrip() {
  const total = state.accounts.length;
  const withTotp = state.accounts.filter((a) => a.has_totp).length;
  const okCount = state.accounts.filter((a) => a.last_status === "success").length;
  const errCount = state.accounts.filter((a) => a.last_status === "error").length;

  $("stat-total").textContent = String(total);
  $("stat-totp").textContent = String(withTotp);
  $("stat-success").textContent = String(okCount);
  $("stat-failed").textContent = String(errCount);
}

function updateSelectionControls() {
  const count = state.selectedIds.size;
  const btn = $("btn-batch-run");
  const label = $("batch-run-label");
  const hint = $("selected-hint");
  if (btn) btn.disabled = count === 0;
  if (label) label.textContent = count > 0 ? `批量登入选中 (${count})` : "批量登入选中";
  if (hint) hint.textContent = count > 0 ? `已勾选 ${count} 个账号` : "未勾选账号";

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
  $("cfg-group-ids-raw").value = (cfg.default_group_ids || []).join(",");

  const preview = $("cfg-summary-preview");
  if (preview) {
    preview.textContent = cfg.base_url ? cfg.base_url : "未配置地址";
  }

  renderGroupChips();
  renderProxySelects();
}

function renderGroupChips() {
  const container = $("cfg-group-chips");
  const activeIds = new Set((state.config && state.config.default_group_ids) || []);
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

function renderProxySelects() {
  const selects = [
    { el: $("cfg-default-proxy"), emptyLabel: "不使用 / 保持原样", val: state.config?.default_proxy_id ?? "" },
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
    item.el.innerHTML = opts.join("");
    if (item.val !== null && item.val !== undefined && item.val !== "") {
      item.el.value = String(item.val);
    }
  }
}

function renderSub2APIAccountDatalist() {
  const dl = $("sub2api-accounts-datalist");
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

function statusPill(entry) {
  if (entry.last_status === "success") {
    return '<span class="pill pill-success">成功</span>';
  }
  if (entry.last_status === "error") {
    return '<span class="pill pill-danger">失败</span>';
  }
  if (entry.last_status === "cancelled") {
    return '<span class="pill pill-warning">已取消</span>';
  }
  return '<span class="pill pill-neutral">未运行</span>';
}

function getFilteredAccounts() {
  const q = state.searchQuery.trim().toLowerCase();
  return state.accounts.filter((entry) => {
    if (state.statusFilter === "idle" && entry.last_status) return false;
    if (state.statusFilter === "success" && entry.last_status !== "success") return false;
    if (state.statusFilter === "error" && entry.last_status !== "error") return false;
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
  const pendingIds = new Set(job?.pending_entry_ids);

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
          ? `<button type="button" class="totp-badge mono" data-action="copy-totp" data-id="${escapeHtml(entry.id)}" data-code="${escapeHtml(totp.code)}" title="点击复制验证码">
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

        let status;
        let message;
        let runAt = "";
        if (isRunning) {
          const step = jobStepInfo(job.step);
          status = `<span class="pill ${step.cls}">${escapeHtml(step.label)}</span>`;
          message = (job.step === "waiting_user" && job.waiting_reason) || step.hint;
        } else if (isQueued) {
          status = '<span class="pill pill-queued">排队中</span>';
          message = "等待前面账号完成";
        } else {
          status = statusPill(entry);
          message = entry.last_message;
          if (entry.last_run_at) {
            const dateTime = entry.last_run_at.replace(" ", "T");
            const label = entry.last_run_at.replace("T", " ");
            runAt = `<time class="status-time mono" datetime="${escapeHtml(dateTime)}" title="上次执行时间">${escapeHtml(label)}</time>`;
          }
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
            ${status}
            ${message ? `<div class="status-msg">${escapeHtml(message)}</div>` : ""}
            ${runAt}
          </td>
          <td class="col-actions">
            <div class="action-group">
              <button type="button" class="btn btn-primary btn-xs" data-action="run-one" data-id="${escapeHtml(entry.id)}">登入</button>
              <button type="button" class="btn btn-ghost icon-btn" data-action="edit" data-id="${escapeHtml(entry.id)}" title="编辑账号">
                <svg viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 3.5l3 3L7 16H4v-3l9.5-9.5z"/></svg>
              </button>
              <button type="button" class="btn btn-danger icon-btn" data-action="del" data-id="${escapeHtml(entry.id)}" title="删除账号">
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
    button.querySelector(".totp-sec").textContent = `${remaining}s`;
    button.classList.toggle("expiring", remaining <= 5);
  });
}

const STEP_MAP = {
  idle: { label: "空闲", cls: "pill-neutral" },
  launching: { label: "申请授权中", cls: "pill-info", hint: "正在检查目标账号并申请授权链接" },
  logging_in: { label: "浏览器登录中", cls: "pill-info", hint: "正在等待浏览器返回授权结果" },
  waiting_user: { label: "等待人工操作", cls: "pill-warning", hint: "请在浏览器中完成登录" },
  exchanging: { label: "回写 Sub2API 中", cls: "pill-info", hint: "正在保存授权结果" },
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
  } else if (step === "cancelled") {
    nodes[1].classList.add("waiting");
  }
}

function renderLogs(logs) {
  const logsEl = $("job-logs");
  if (!logs || !logs.length) {
    logsEl.innerHTML = '<div class="log-empty">尚未运行任务。点击左侧任意账号的「登入」开始。</div>';
    return;
  }
  logsEl.innerHTML = logs
    .map((line) => {
      let cls = "log-line";
      if (line.includes("✅")) cls += " ok";
      else if (line.includes("❌")) cls += " err";
      else if (line.includes("⏸") || line.includes("⏹")) cls += " warn";

      const m = line.match(/^(\[\d{2}:\d{2}:\d{2}\])\s?(.*)$/);
      if (m) {
        return `<div class="${cls}"><span class="log-ts">${escapeHtml(m[1])}</span>${escapeHtml(m[2])}</div>`;
      }
      return `<div class="${cls}">${escapeHtml(line)}</div>`;
    })
    .join("");
  logsEl.scrollTop = logsEl.scrollHeight;
}

function renderJob(job) {
  state.job = job;
  renderAccounts();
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
    $("job-stats-text").textContent = `成功 ${job.completed_count} · 失败 ${job.failed_count}`;
    const doneRatio = ((job.completed_count + job.failed_count) / job.total_count) * 100;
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

  renderLogs(job.logs);
}

function syncJobState(url, options) {
  // Apply local snapshots in request order, including manual job actions.
  const request = state.jobSync.then(async () => {
    const data = await apiFetch(url, options);
    if (Array.isArray(data.accounts)) state.accounts = data.accounts;
    renderJob(data.job);
    ensurePolling(data.job?.running);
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
  if (!active || state.pollTimer) return;
  state.pollTimer = setTimeout(async () => {
    try {
      if (!state.job?.running) return;
      const { job } = await syncJobState("/api/jobs/status");
      if (!job?.running) {
        if (job?.step === "done") {
          showToast(`任务完成：成功 ${job.completed_count}，失败 ${job.failed_count}`, "ok");
        } else if (job?.step === "error") {
          showToast("任务执行失败，请查看运行日志", "err");
        } else if (job?.step === "cancelled") {
          showToast("任务已取消", "warn");
        }
      }
    } catch {
      // Ignore transient poll errors
    } finally {
      state.pollTimer = null;
      ensurePolling(state.job?.running);
    }
  }, 1000);
}

function buildConfigPayload() {
  const proxyRaw = $("cfg-default-proxy").value;
  return {
    base_url: $("cfg-base-url").value.trim(),
    auth_mode: $("cfg-auth-mode").value,
    api_key: $("cfg-api-key").value.trim(),
    default_group_ids: getSelectedGroupIds(),
    default_proxy_id: proxyRaw ? parseInt(proxyRaw, 10) : null,
    default_concurrency: parseInt($("cfg-concurrency").value, 10) || 0,
    default_priority: parseInt($("cfg-priority").value, 10) || 0,
    enable_schedulable_after_reauth: $("cfg-enable-sched").checked,
    auto_fill_credentials: $("cfg-auto-fill").checked,
    auto_confirm_workspace_consent: $("cfg-auto-confirm-consent").checked,
    local_browser_proxy: $("cfg-browser-proxy").value.trim(),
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
  $("edit-sub2api-proxy").value = entry.sub2api_proxy_id ?? "";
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

function bindEvents() {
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

  $("btn-test-conn").addEventListener("click", async () => {
    const btn = $("btn-test-conn");
    btn.disabled = true;
    setMsg("cfg-msg", "正在测试连接...");
    try {
      const payload = buildConfigPayload();
      await apiFetch("/api/config", { method: "PUT", body: JSON.stringify(payload) });
      const res = await apiFetch("/api/sub2api/test", {
        method: "POST",
        body: JSON.stringify({
          base_url: payload.base_url,
          auth_mode: payload.auth_mode,
          api_key: payload.api_key,
        }),
      });
      state.groups = res.groups || [];
      state.proxies = res.proxies || [];
      state.sub2apiAccounts = res.openai_accounts || [];
      renderConfig(payload);
      renderSub2APIAccountDatalist();
      setConnPill(
        `已连接 · ${state.groups.length} 分组 · ${state.proxies.length} 代理 · ${state.sub2apiAccounts.length} 账号`,
        "pill-success"
      );
      setMsg("cfg-msg", "连接成功，已加载分组、代理与现有 OpenAI 账号");
      showToast("Sub2API 连接成功", "ok");
    } catch (err) {
      setConnPill("连接失败", "pill-danger");
      setMsg("cfg-msg", err.message, true);
      showToast(`连接失败: ${err.message}`, "err");
    } finally {
      btn.disabled = false;
    }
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

  $("batch-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    setMsg("batch-msg", "");
    const proxyRaw = $("batch-sub2api-proxy").value;
    try {
      const res = await apiFetch("/api/accounts/batch", {
        method: "POST",
        body: JSON.stringify({
          text: $("batch-text").value,
          mode: $("batch-mode").value,
          sub2api_proxy_id: proxyRaw ? parseInt(proxyRaw, 10) : null,
        }),
      });
      $("batch-text").value = "";
      updateBatchLineCount();
      setMsg("batch-msg", `成功导入 ${res.count} 个账号`);
      showToast(`已批量导入 ${res.count} 个账号`, "ok");
      await refreshAccountsOnly();
    } catch (err) {
      setMsg("batch-msg", err.message, true);
      showToast(err.message, "err");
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

    if (action === "copy-totp") {
      await copyText(btn.dataset.code || "", " 2FA 验证码");
      return;
    }

    if (action === "run-one") {
      setMsg("job-msg", "");
      try {
        await syncJobState("/api/jobs/start", {
          method: "POST",
          body: JSON.stringify({ entry_ids: [id] }),
        });
        showToast("已启动独立 Chrome 窗口", "ok");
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
    if (!url) {
      showToast("请先粘贴回调 URL", "warn");
      return;
    }
    try {
      await syncJobState("/api/jobs/manual-callback", {
        method: "POST",
        body: JSON.stringify({ callback_url: url }),
      });
      $("manual-callback-url").value = "";
      showToast("已提交回调 URL，正在回写中转", "ok");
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
    copyText(state.job?.helper?.totp?.code || "", " 2FA 验证码");
  });
  $("btn-copy-logs").addEventListener("click", () => {
    const text = (state.job?.logs || []).join("\n");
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
