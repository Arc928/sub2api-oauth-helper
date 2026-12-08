import type {
  ApiKeyAction,
  ImportStorageReport,
  JobStatus,
  JobStep,
  PendingSaveEntry,
  RunResult,
  SerializedAccount,
} from "@shared/types";

export type SemanticTone = "neutral" | "info" | "success" | "warning" | "danger" | "banned";

export interface StepDisplayInfo {
  label: string;
  tone: SemanticTone;
  hint?: string;
}

export const STEP_MAP: Record<string, StepDisplayInfo> = {
  idle: { label: "空闲", tone: "neutral" },
  launching: { label: "申请授权", tone: "info", hint: "正在检查目标账号并申请授权链接" },
  logging_in: { label: "浏览器登录", tone: "info", hint: "正在等待浏览器返回授权结果" },
  waiting_user: { label: "等待人工操作", tone: "warning", hint: "请在浏览器中完成登录" },
  exchanging: { label: "回写中转", tone: "info", hint: "正在保存授权结果" },
  cancelling: { label: "正在取消", tone: "warning", hint: "正在停止登录或等待已发出请求的回执" },
  reconcile_required: { label: "待核对", tone: "warning" },
  interrupted: { label: "已中断", tone: "warning" },
  partial: { label: "部分完成", tone: "warning" },
  done: { label: "全部完成", tone: "success" },
  error: { label: "执行失败", tone: "danger" },
  cancelled: { label: "已取消", tone: "warning" },
};

export function getJobStepInfo(step: JobStep | string | undefined): StepDisplayInfo {
  if (!step) return STEP_MAP.idle;
  return STEP_MAP[step] ?? { label: step, tone: "neutral" };
}

export const STAGE_LABELS: Record<string, string> = {
  launching_browser: "启动浏览器",
  loading_page: "加载授权页面",
  human_verification: "人机验证",
  email_otp: "邮箱验证码",
  totp: "认证器验证码",
  workspace_consent: "工作区授权",
  switching_to_visible: "正在将 Chrome 切到前台",
  unknown_page: "等待浏览器操作",
  waiting_callback: "等待回调",
  manual_login: "手动登录",
  email: "输入邮箱",
  password: "输入密码",
  account_banned: "账号已封禁",
};

export const RESOURCE_LABELS = {
  groups: "分组",
  proxies: "代理",
  openai_accounts: "OpenAI 账号",
} as const;

export const API_KEY_ACTION_INFO: Record<ApiKeyAction, { text: string; tone: "neutral" | "ok" | "warn" }> = {
  unchanged: { text: "保持不变", tone: "neutral" },
  kept_existing: { text: "导入文件密钥为空，将保留本地现有密钥", tone: "ok" },
  set: { text: "将设置新的管理员密钥 / Token（已脱敏展示）", tone: "neutral" },
  updated: { text: "将更新管理员密钥 / Token（已脱敏展示）", tone: "neutral" },
  cleared: {
    text: "警告：导入文件密钥为空且未勾选保留，将清空本地现有管理员密钥 / Token",
    tone: "warn",
  },
};

const SAFE_REDACTED_VALUES = new Set<string>([
  "已设置",
  "未设置",
  "已设置（将更新）",
  "未设置（将清空）",
]);

export function formatTotpCode(code: string | null | undefined): string {
  if (!code || code.length !== 6) return code || "------";
  return `${code.slice(0, 3)} ${code.slice(3)}`;
}

export function formatConfigDiffValue(field: string, value: unknown, redacted = false): string {
  if (field === "api_key" || redacted) {
    if (typeof value === "string" && SAFE_REDACTED_VALUES.has(value)) {
      return value;
    }
    return value ? "已设置（已脱敏）" : "未设置";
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

export function formatBackupSummaryMessage(result: ImportStorageReport, isPreview: boolean): string {
  const parts = [isPreview ? "预览完成" : "导入完成"];
  if (result.will_restore_config) {
    const changes = result.config_summary?.changes ?? [];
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

export interface AccountOutcome {
  pending: PendingSaveEntry | undefined;
  result: RunResult | null;
  status: string;
}

export function getAccountOutcome(
  entry: SerializedAccount,
  job: JobStatus | null,
): AccountOutcome {
  const pending = job?.pending_saves?.[entry.id];
  const result = pending?.result ?? entry.run_result ?? null;
  const status = result?.status || entry.last_status || "";
  return { pending, result, status };
}

export function getStatusPillInfo(status: string): { label: string; tone: SemanticTone } {
  switch (status) {
    case "success":
      return { label: "成功", tone: "success" };
    case "error":
      return { label: "失败", tone: "danger" };
    case "banned":
      return { label: "已封禁", tone: "banned" };
    case "cancelled":
      return { label: "已取消", tone: "warning" };
    case "reconcile_required":
      return { label: "待核对", tone: "warning" };
    case "skipped":
      return { label: "已跳过", tone: "warning" };
    case "pending_save":
      return { label: "待补存", tone: "warning" };
    case "running":
      return { label: "运行中", tone: "info" };
    case "queued":
      return { label: "排队中", tone: "info" };
    default:
      return { label: "未运行", tone: "neutral" };
  }
}

export function getModeBadgeInfo(entry: SerializedAccount): { label: string; tone: SemanticTone } {
  if (entry.mode === "create") {
    return { label: "新建", tone: "info" };
  }
  if (entry.mode === "reauth") {
    const idLabel = entry.target_account_id ? ` #${entry.target_account_id}` : "";
    return { label: `重登${idLabel}`, tone: "warning" };
  }
  const idLabel = entry.target_account_id ? ` → #${entry.target_account_id}` : "";
  return { label: `智能${idLabel}`, tone: "neutral" };
}

export function classifyLogTone(message: string): "ok" | "err" | "banned" | "warn" | "plain" {
  if (message.includes("🚫")) return "banned";
  if (message.includes("❌")) return "err";
  if (message.includes("✅")) return "ok";
  if (/[⏸⏹⏭]/u.test(message)) return "warn";
  return "plain";
}

export function formatLoginStageLine(
  job: JobStatus,
  waitRemainingSeconds: number | null,
): string {
  const inBrowserPhase =
    Boolean(job.running) && (job.step === "logging_in" || job.step === "waiting_user");
  const browserModeLabel =
    !inBrowserPhase || job.login_stage === "switching_to_visible"
      ? ""
      : job.browser_visible === true
        ? "Chrome 窗口已显示"
        : job.browser_visible === false
          ? "后台隐藏"
          : "";

  return [
    STAGE_LABELS[job.login_stage] ?? "",
    browserModeLabel,
    waitRemainingSeconds == null ? "" : `剩余 ${waitRemainingSeconds} 秒`,
  ]
    .filter(Boolean)
    .join(" · ");
}

export function formatBatchInputNotes(job: JobStatus): string {
  const notes = [
    job.missing_ids?.length ? `缺失 ID ${job.missing_ids.join("、")}` : "",
    job.duplicate_ids?.length ? `重复 ID 已合并 ${job.duplicate_ids.join("、")}` : "",
    job.blocked_ids?.length ? `待处理账号未加入队列 ${job.blocked_ids.join("、")}` : "",
    !job.running && job.reconcile_count ? "待核对账号可在账号列表处理。" : "",
    !job.running && job.banned_count ? "已封禁账号重试时默认跳过。" : "",
  ];
  return notes.filter(Boolean).join(" · ");
}

export function countNonEmptyBatchLines(text: string): number {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#")).length;
}
