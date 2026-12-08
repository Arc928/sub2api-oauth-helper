import { describe, expect, it } from "vitest";
import {
  AccountBanned, CallbackSession, DEFAULT_CALLBACK, callbackDestination, detectBannedAccountError,
  formatNavigationError, isConfirmButtonText, isSameConfirmScreen, isTrustedAutofillUrl, isWorkspaceOrConsentPage, pageConfirmFingerprint,
  parseCallbackUrl, parseProxySettings,
} from "../../src/main/loginDetectors";
import { ValueError } from "../../src/main/errors";

const url = "https://auth.openai.com/error";
const callback = DEFAULT_CALLBACK;
const session = () => new CallbackSession("run", "entry", "state", callback);

it.each([
  ["http://localhost:8787/authorize", "http://localhost:8787/log-in", true],
  ["https://OPENAI.COM:443/authorize", "https://accounts.chatgpt.com/log-in", true],
  ["https://auth.openai.com:444/authorize", "https://auth0.openai.com/log-in", false],
  ["http://auth.openai.com/authorize", "https://auth0.openai.com/log-in", false],
  ["https://different.example/authorize", "https://auth0.openai.com/log-in", false],
  ["https://auth.openai.com/authorize", "https://notopenai.com/log-in", false],
  ["https://auth.openai.com/authorize", "blob:https://auth.openai.com/id", false],
  ["https://auth.openai.com/authorize", "malformed", false],
] as const)("checks autofill trust for %s and %s", (authUrl, currentUrl, expected) => {
  expect(isTrustedAutofillUrl(authUrl, currentUrl)).toBe(expected);
});

describe("banned account detection", () => {
  it.each([
    "because it has been\nDELETED or DEACTIVATED", "該帳戶已被\n刪除或停用。", "你的帳戶已被封鎖。", "该账户已被永久封禁。",
  ])("matches %s", (body) => {
    expect(detectBannedAccountError(url, body)?.message).toBe("OpenAI 账号已被删除或停用");
  });

  it.each(["account_deactivated", "user_deactivated", "account_deleted", "account_suspended", "account_banned", "user_suspended", "user_banned"])
    ("extracts diagnostic %s", (code) => {
      expect(detectBannedAccountError(url, "ERROR_CODE =\n" + code.toUpperCase() + " Request_ID = AbC-123"))
        .toMatchObject({ error_code: code, request_id: "AbC-123" });
    });

  it.each(["error", "error_code", "error_description"])("extracts %s from the URL", (key) => {
    expect(detectBannedAccountError(url + "?" + key + "=ACCOUNT_BANNED&request_id=AbC-123", "")?.message)
      .toBe("OpenAI 账号已被删除或停用（account_banned，request_id: AbC-123）");
  });

  it.each([
    "还没有账户？注册", "Don't have an account? Sign up", "身份验证错误。重试", "Authentication error. Try again",
    "Access denied: policy_denied", "Use your authenticator app to enter a code", "Enter your password",
    "Choose a workspace to continue", "error_code: account_banned_example",
  ])("ignores ordinary page text %s", (body) => {
    expect(detectBannedAccountError(url + "?error=access_denied&error_code=account_banned_example", body)).toBeNull();
  });
});

describe("callback sessions", () => {
  it.each([
    "http://127.0.0.1:1455/auth/callback", "https://localhost:1455/auth/callback", "http://localhost:8000/auth/callback",
    "http://localhost:1455/other", "http://user@localhost:1455/auth/callback",
  ])("rejects wrong callback destination %s", (destination) => {
    expect(() => session().accept(destination + "?state=state&code=abc")).toThrow(/回调/);
  });

  it("rejects stale, duplicated, and fragment callbacks without consuming the session", async () => {
    const active = session();
    expect(() => active.accept(callback + "?state=old&code=code")).toThrow(/state/);
    expect(() => active.accept(callback + "?state=state&state=state&code=code")).toThrow(/state/);
    expect(() => active.accept(callback + "?state=state&code=a&code=b")).toThrow(/code/);
    expect(() => active.accept(callback + "?state=state&code=code#fragment")).toThrow(/回调/);
    expect(active.done).toBe(false);
    expect(active.accept(callback + "?state=state&code=code")).toBe(true);
    await expect(active.future).resolves.toEqual(["code", "state"]);
    expect(() => active.accept(callback + "?state=state&code=code")).toThrow(/已接收/);
  });

  it("allows a later valid callback after an empty error", async () => {
    const active = session();
    expect(() => active.accept(callback + "?state=state&error=")).toThrow(/code/);
    expect(active.done).toBe(false);
    expect(active.accept(callback + "?state=state&error=&code=abc")).toBe(true);
    await expect(active.future).resolves.toEqual(["abc", "state"]);
  });

  it.each([
    ["error=account_deactivated", AccountBanned],
    ["error=access_denied&error_description=Your+account+has+been+deactivated", AccountBanned],
    ["error=access_denied", ValueError],
  ])("consumes a matched denial %s", async (query, type) => {
    const active = session();
    expect(active.accept(callback + "?state=state&" + query)).toBe(false);
    await expect(active.future).rejects.toBeInstanceOf(type);
  });

  it("parses callback query and uses default ports", () => {
    expect(parseCallbackUrl("code=%20code%20&state=s2")).toEqual(["code", "s2"]);
    expect(parseCallbackUrl(callback + "?code=c&state=s")).toEqual(["c", "s"]);
    expect(() => parseCallbackUrl(callback + "?code=c")).toThrow(/缺少/);
    expect(() => parseCallbackUrl("?error=access_denied&error_description=User+cancelled")).toThrow(/access_denied: User cancelled/);
    expect(callbackDestination("https://localhost/callback")).toEqual(["https", "localhost", 443, "/callback"]);
  });
});

it("accepts only HTTP and SOCKS proxy formats and retains credentials", () => {
  expect(parseProxySettings("")).toBeNull();
  expect(parseProxySettings("http://user:pw@127.0.0.1:7890")).toEqual({ server: "http://127.0.0.1:7890", username: "user", password: "pw" });
  expect(parseProxySettings("socks5://127.0.0.1:1080")).toEqual({ server: "socks5://127.0.0.1:1080" });
  expect(parseProxySettings("https://example.com:443")).toEqual({ server: "https://example.com:443" });
  expect(() => parseProxySettings("ftp://example.com")).toThrow(/代理格式/);
  expect(() => parseProxySettings("http://example.com:65536")).toThrow(/代理格式/);
});

it("guards consent actions on login, challenge, and error pages", () => {
  expect(isWorkspaceOrConsentPage("https://example.com/consent", "")).toBe(true);
  expect(isWorkspaceOrConsentPage("https://example.com/", "เลือก | 选择工作区")).toBe(true);
  expect(isWorkspaceOrConsentPage("https://example.com/log-in", "Authorize")).toBe(false);
  expect(isWorkspaceOrConsentPage("https://example.com/mfa", "Authorize")).toBe(false);
  expect(isWorkspaceOrConsentPage("https://example.com/consent", "Enter your password")).toBe(false);
  expect(isConfirmButtonText(" Continue \n to Codex ")).toBe(true);
  expect(isConfirmButtonText("Do not authorize")).toBe(false);
  const before = pageConfirmFingerprint("https://example.com/CONSENT?private=1", "Choose a workspace");
  const after = pageConfirmFingerprint("https://example.com/consent?private=2", "Choose a workspace, please.");
  expect(isSameConfirmScreen(before, after)).toBe(true);
  expect(isSameConfirmScreen(before, ["/another", after[1]])).toBe(false);
});

it("sanitizes navigation diagnostics", () => {
  const error = new Error("Waiting at https://auth.example/authorize?state=secret#fragment code=tok state=tx code_challenge=hidden\nfull log");
  const message = formatNavigationError(error);
  expect(message).toBe("打开授权页面失败（加载页面）：Error（Waiting at https://auth.example/authorize code=[redacted] state=[redacted] code_challenge=[redacted]）。");
  expect(formatNavigationError(new Error("x".repeat(400)))).toContain("x".repeat(160) + "）");
});
