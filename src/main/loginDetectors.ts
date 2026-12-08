import type { Page } from "playwright-core";
import { ValueError } from "./errors";

const bannedCodes = [
    "account_deactivated", "user_deactivated", "account_deleted", "account_suspended",
    "account_banned", "user_suspended", "user_banned",
];
const bannedPhrases = [
    "该账户已被删除或停用", "此账户已被删除或停用", "该账号已被删除或停用", "此账号已被删除或停用",
    "您的账户已被停用", "你的账户已被停用", "该账户已被停用", "此账户已被停用",
    "您的账号已被停用", "你的账号已被停用", "该账号已被停用", "此账号已被停用",
    "您的账户已被封禁", "你的账户已被封禁", "该账户已被封禁", "此账户已被封禁",
    "您的账号已被封禁", "你的账号已被封禁", "该账号已被封禁", "此账号已被封禁",
    "该账户已被永久封禁", "您的账户已被暂停", "你的账户已被暂停", "您的账号已被暂停", "你的账号已被暂停",
    "該帳戶已被刪除或停用", "此帳戶已被刪除或停用", "該帳號已被刪除或停用", "此帳號已被刪除或停用",
    "您的帳戶已被停用", "你的帳戶已被停用", "該帳戶已被停用", "此帳戶已被停用",
    "您的帳號已被停用", "你的帳號已被停用", "您的帳戶已被封鎖", "你的帳戶已被封鎖", "該帳戶已被封鎖",
    "您的帳戶已被暫停", "你的帳戶已被暫停",
    "because it has been deleted or deactivated",
    "account has been deleted or deactivated",
    "account has been deactivated", "account is deactivated", "account was deactivated",
    "user has been deactivated", "account has been suspended", "account is suspended",
    "account has been disabled", "account has been terminated", "account has been banned",
    "account is banned", "your account was deleted", "this account has been deleted",
];
const challengeFrames = [
    "challenges.cloudflare.com",
    "turnstile",
    "hcaptcha",
    "recaptcha",
    "arkoselabs",
    "funcaptcha",
];
const challengeText = [
    "verify you are human",
    "verify that you are human",
    "performing security verification",
    "checking your browser",
    "just a moment",
    "human verification",
    "complete the security check",
    "请完成人机验证",
    "确认您是真人",
    "正在验证您是否是真人",
    "验证您是真人",
    "确认您不是机器人",
    "正在检查您的浏览器",
];
const challengeTitles = ["just a moment", "attention required! | cloudflare", "checking your browser"];
export const emailOtpMarkers = [
    "check your email",
    "sent a code",
    "verify your email",
    "enter the code we sent",
    "emailed a code",
    "检查您的邮箱",
    "邮箱验证码",
    "已向您的邮箱发送",
];
export const totpTextMarkers = [
    "authenticator",
    "two-factor",
    "2fa",
    "one-time code",
    "verification code",
    "身份验证器",
    "两步验证",
    "动态验证码",
];
const consentRoutes = [
    "/consent",
    "/workspace",
    "select-workspace",
    "choose-workspace",
];
const nonConsentRoutes = [
    "/log-in",
    "/login",
    "/sign-up",
    "/signup",
    "/create-account",
    "/reset-password",
    "/email-verification",
    "/mfa",
    "/challenge",
    "/about-you",
    "/error",
];
const loginFormGuards = [
    "log in or sign up",
    "create an account",
    "don't have an account",
    "forgot password",
    "enter your password",
    "登录或注册",
    "创建账户",
    "没有账户",
    "忘记密码",
    "输入密码",
];
export const consentErrorMarkers = [
    "something went wrong",
    "an error occurred",
    "access denied",
    "policy_denied",
    "try again",
    "出了点问题",
    "发生错误",
    "请重试",
    "拒绝访问",
    "无权访问",
];
const consentText = [
    "choose a workspace",
    "choose workspace",
    "select a workspace",
    "select workspace",
    "which workspace",
    "pick a workspace",
    "would like to access",
    "grant access",
    "allow access",
    "authorize",
    "sign in to codex",
    "continue to codex",
    "use chatgpt to sign in",
    "sign in with chatgpt",
    "使用 chatgpt 登录",
    "使用 chatgpt 登入",
    "通过 chatgpt 登录",
    "登录到 codex",
    "登录 codex",
    "选择工作区",
    "选择一个工作区",
    "选择要使用的工作区",
    "選擇工作區",
    "選擇一個工作區",
    "工作空间",
    "工作空間",
    "默认工作区",
    "授权访问",
    "授權存取",
    "授予权限",
    "授予權限",
    "允许访问",
    "请求访问",
];

export const CALLBACK_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>已捕获 OAuth 回调</title>
  <style>
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      background: #141210;
      color: #f3ede6;
      font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif;
    }
    .card {
      max-width: 460px;
      padding: 28px 32px;
      border-radius: 14px;
      background: #1f1c18;
      border: 1px solid #3a332b;
      text-align: center;
    }
    h1 { margin: 0 0 10px; font-size: 20px; color: #4ade80; }
    p { margin: 0; font-size: 14px; color: #c7beb4; line-height: 1.6; }
  </style>
</head>
<body>
  <div class="card">
    <h1>已成功捕获 OpenAI OAuth 授权回调</h1>
    <p>正在自动交换令牌并写入你的 Sub2API 中转站，此窗口将在完成后自动关闭。</p>
  </div>
</body>
</html>
`;

export const DEFAULT_CALLBACK = "http://localhost:1455/auth/callback";
const challengePath = "/cdn-cgi/challenge-platform";
const cjkWordBreak = /(?<=[\u3400-\u9fff]) (?=[\u3400-\u9fff])/g;
const bannedCodePattern = new RegExp("\\berror_code\\s*[:=]\\s*(" + bannedCodes.join("|") + ")\\b", "i");
const requestIdPattern = /\brequest_id\s*[:=]\s*([a-z0-9-]+)\b/i;
const compact = (text: string) => text.trim().replace(/\s+/g, " ");

interface BannedAccountInfo {
  message: string;
  error_code: string;
  request_id: string;
}

export class AccountBanned extends Error {
  override name = "AccountBanned";
  readonly error_code: string;
  readonly request_id: string;

  constructor({ message, error_code, request_id }: BannedAccountInfo) {
    super(message);
    this.error_code = error_code;
    this.request_id = request_id;
  }
}

function queryParams(raw: string): URLSearchParams {
  const query = raw.split("#", 1)[0];
  return new URLSearchParams(query.slice(query.includes("?") ? query.indexOf("?") + 1 : query.length));
}

export function detectBannedAccountError(url: string, bodyText: string): BannedAccountInfo | null {
  const body = compact(bodyText);
  const params = queryParams(url);
  const candidates = ["error", "error_code", "error_description"].flatMap((key) => params.getAll(key));
  const error_code = bannedCodePattern.exec(body)?.[1].toLowerCase() ??
    candidates.map((code) => code.trim().toLowerCase()).find((code) => bannedCodes.includes(code)) ?? "";
  if (!error_code) {
    const texts = [body, ...params.getAll("error_description")];
    if (!texts.some((text) => {
      const normalized = compact(text).toLowerCase().replace(cjkWordBreak, "");
      return bannedPhrases.some((phrase) => normalized.includes(phrase));
    })) return null;
  }
  const request_id = requestIdPattern.exec(body)?.[1] ??
    params.getAll("request_id").find((value) => /^[a-z0-9-]+$/i.test(value)) ?? "";
  const diagnostics = [error_code, request_id ? "request_id: " + request_id : ""].filter(Boolean).join("，");
  return { message: "OpenAI 账号已被删除或停用" + (diagnostics ? "（" + diagnostics + "）" : ""), error_code, request_id };
}

export type CallbackValue = [code: string, state: string];

function routePath(url: string): string {
  return url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, "").split(/[?#]/, 1)[0];
}

export function callbackDestination(raw: string): [scheme: string, hostname: string, port: number, path: string] {
  try {
    const authority = /^https?:\/\/([^/?#]+)/i.exec(raw)?.[1];
    const url = new URL(raw);
    if (!authority || authority.includes("@") || !url.hostname || raw.includes("\\") || url.hash) throw new Error();
    const scheme = url.protocol.slice(0, -1);
    return [scheme, url.hostname, Number(url.port || (scheme === "https" ? 443 : 80)), routePath(raw)];
  } catch {
    throw new ValueError("请粘贴浏览器地址栏中的完整 OAuth 回调 URL。");
  }
}

export function parseCallbackUrl(raw: string): CallbackValue {
  const text = raw.trim();
  if (!text) throw new ValueError("回调 URL 不能为空");
  const params = /^https?:\/\//i.test(text) ? queryParams(text) :
    new URLSearchParams(text.includes("?") ? text.slice(text.indexOf("?") + 1) : text);
  const first = (key: string) => params.getAll(key).find((value) => value !== "") ?? "";
  const error = first("error");
  if (error) {
    const detail = (error + ": " + first("error_description")).replace(/^[ :]+|[ :]+$/g, "");
    throw new ValueError("OpenAI 授权返回错误: " + detail);
  }
  const code = first("code").trim();
  const state = first("state").trim();
  if (!code || !state) throw new ValueError("回调 URL 中缺少 code 或 state 参数");
  return [code, state];
}

export class CallbackSession {
  readonly future: Promise<CallbackValue>;
  readonly destination: ReturnType<typeof callbackDestination>;
  private resolve!: (value: CallbackValue) => void;
  private reject!: (error: unknown) => void;
  done = false;

  constructor(readonly runId: string, readonly entryId: string, readonly state: string, readonly redirectUri: string) {
    this.destination = callbackDestination(redirectUri);
    this.future = new Promise((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
    // A callback can arrive before the browser polling loop starts.
    void this.future.catch(() => {});
  }

  matches(url: string): boolean {
    try {
      return callbackDestination(url).every((part, index) => part === this.destination[index]);
    } catch {
      return false;
    }
  }

  accept(url: string): boolean {
    if (this.done) throw new ValueError("此授权会话已结束或已接收回调。");
    if (!this.matches(url)) throw new ValueError("回调地址与当前授权会话的回调地址不一致。");
    const params = queryParams(url);
    const states = params.getAll("state");
    if (states.length !== 1 || states[0] !== this.state) {
      throw new ValueError("回调 state 与当前账号的授权会话不一致，请使用当前浏览器窗口的回调。");
    }
    if (params.getAll("error").some((value) => value.trim())) {
      const banned = detectBannedAccountError(url, "");
      try {
        if (banned) throw new AccountBanned(banned);
        parseCallbackUrl(url);
      } catch (error) {
        this.done = true;
        this.reject(error);
        return false;
      }
    }
    if (params.getAll("code").length !== 1) throw new ValueError("回调 URL 必须包含一个有效的 code 参数。");
    const result = parseCallbackUrl(url);
    this.done = true;
    this.resolve(result);
    return true;
  }
}

export function parseProxySettings(proxyUrl: string): { server: string; username?: string; password?: string } | null {
  const raw = proxyUrl.trim();
  if (!raw) return null;
  try {
    const input = /^(https?|socks4|socks5h?):\/\/([^/?#]+)/i.exec(raw);
    if (!input) throw new Error();
    const url = new URL(raw);
    if (!url.hostname) throw new Error();
    const authority = input[2];
    const port = /:(\d+)$/.exec(authority.split("@").at(-1) ?? "")?.[1];
    const settings: { server: string; username?: string; password?: string } = {
      server: url.protocol + "//" + url.hostname.toLowerCase() + (port && Number(port) ? ":" + Number(port) : ""),
    };
    if (authority.includes("@")) {
      settings.username = url.username;
      if (authority.slice(0, authority.lastIndexOf("@")).includes(":")) settings.password = url.password;
    }
    return settings;
  } catch {
    throw new ValueError("本地浏览器代理格式无效，请填写 http:// 或 socks5:// 地址。");
  }
}

export async function detectHumanVerification(page: Page, bodyText: string): Promise<string | null> {
  if (page.url().toLowerCase().includes(challengePath)) return "url:" + challengePath;
  for (const frame of page.frames()) {
    const url = frame.url().toLowerCase();
    if (url.includes(challengePath)) return "iframe:" + challengePath;
    const marker = challengeFrames.find((candidate) => url.includes(candidate));
    if (marker) return "iframe:" + marker;
  }
  const text = compact(bodyText).toLowerCase().replace(cjkWordBreak, "");
  const marker = challengeText.find((candidate) => text.includes(candidate));
  if (marker) return "text:" + marker;
  const title = (await page.title().catch(() => "")).toLowerCase();
  const titleMarker = challengeTitles.find((candidate) => title.includes(candidate));
  return titleMarker ? "title:" + titleMarker : null;
}

const confirmLabel = /^(?:continue|continue to .+|authorize|allow|allow access|grant access|confirm|继续|繼續|继续授权|繼續授權|授权并继续|授權並繼續|继续前往.+|授权|授權|允许|允許|确认|確認)$/i;

const openAIFirstPartyHost = /(?:^|\.)(?:openai\.com|chatgpt\.com)$/;

export function isTrustedAutofillUrl(authUrl: string, currentUrl: string): boolean {
  const auth = URL.parse(authUrl);
  const current = URL.parse(currentUrl);
  if (!auth || !current || !["http:", "https:"].includes(auth.protocol) ||
    !["http:", "https:"].includes(current.protocol)) return false;
  if (auth.origin === current.origin) return true;
  return [auth, current].every((url) =>
    url.protocol === "https:" && url.port === "" && openAIFirstPartyHost.test(url.hostname));
}

export function isConfirmButtonText(text: string): boolean {
  return confirmLabel.test(compact(text));
}

export function isWorkspaceOrConsentPage(url: string, bodyText: string): boolean {
  const path = routePath(url).toLowerCase();
  const text = bodyText.toLowerCase();
  return !nonConsentRoutes.some((marker) => path.includes(marker)) &&
    !loginFormGuards.some((marker) => text.includes(marker)) &&
    (consentRoutes.some((marker) => path.includes(marker)) || consentText.some((marker) => text.includes(marker)));
}

export type ConfirmFingerprint = [route: string, text: string];

export function pageConfirmFingerprint(url: string, bodyText: string): ConfirmFingerprint {
  const authority = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(url)?.[1] ?? "";
  return [(authority + routePath(url)).toLowerCase(), compact(bodyText).toLowerCase().slice(0, 400)];
}

export function isSameConfirmScreen(previous: ConfirmFingerprint, current: ConfirmFingerprint): boolean {
  return previous[0] === current[0] && (previous[1] === current[1] ||
    (previous[1].length >= 12 && current[1].startsWith(previous[1].slice(0, 120))));
}

export function formatNavigationError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const name = error instanceof Error ? error.name : "Error";
  const first = raw.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "";
  const detail = first
    .replace(/https?:\/\/[^\s"'<>]+/gi, (url) => url.split(/[?#]/, 1)[0])
    .replace(/\b(code|state|code_challenge)=[^\s"'<>;&]+/gi, "$1=[redacted]")
    .slice(0, 160);
  return "打开授权页面失败（加载页面）：" + name + (detail ? "（" + detail + "）" : "") + "。";
}
