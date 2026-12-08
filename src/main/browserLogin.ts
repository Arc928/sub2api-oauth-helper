import { chromium, type Browser, type BrowserContext, type Locator, type Page } from "playwright-core";
import type { AccountEntry, JobStep, Sub2APIConfig } from "../shared/types";
import { LoginCancelled, raceWithAbort } from "./abortUtils";
import { ValueError } from "./errors";
import {
  AccountBanned, CALLBACK_HTML, CallbackSession, DEFAULT_CALLBACK, consentErrorMarkers,
  detectBannedAccountError, detectHumanVerification, emailOtpMarkers, formatNavigationError,
  isConfirmButtonText, isSameConfirmScreen, isTrustedAutofillUrl, isWorkspaceOrConsentPage, pageConfirmFingerprint,
  parseProxySettings, totpTextMarkers, type CallbackValue, type ConfirmFingerprint,
} from "./loginDetectors";
import { generateTotp } from "./totpUtils";
import * as windowControl from "./windowControl";

export interface LoginOptions {
  playwrightProvider?: () => Pick<typeof import("playwright-core"), "chromium"> |
    Promise<Pick<typeof import("playwright-core"), "chromium">>;
  windowControl?: Partial<Pick<typeof windowControl,
    "launchVisibleBrowser" | "captureFrontmostPid" | "hideBrowserWindow" | "revealBrowserWindow">>;
  platform?: NodeJS.Platform;
  now?: () => number;
  pollIntervalMs?: number;
  submitGraceSeconds?: number;
  unknownGraceSeconds?: number;
  confirmGraceSeconds?: number;
}

interface LoginState {
  step: JobStep;
  login_stage: string;
  waiting_reason: string;
  browser_visible: boolean;
}

const showBrowserReason = "收到手动显示请求，正在将 Chrome 窗口切到前台。";
const maxConfirmClicks = 3;
const maxConfirmErrors = 3;
const controlRoles = new Set(["radio", "option", "tab", "menuitem", "checkbox", "switch"]);

const fields = [
  { name: "password", label: "密码", selector: 'input[type="password"], input[name="password"], input[autocomplete="current-password"]' },
  { name: "email", label: "邮箱", selector: 'input[type="email"], input[name="email"], input[name="username"], input[autocomplete="username"]' },
  { name: "totp", label: "认证器验证码", selector: 'input[autocomplete="one-time-code"], input[name="code"], input[inputmode="numeric"]' },
] as const;

async function firstVisible(page: Page, selector: string): Promise<Locator | null> {
  const locator = page.locator(selector);
  const count = await locator.count().catch(() => 0);
  for (let index = 0; index < Math.min(count, 5); index++) {
    const candidate = locator.nth(index);
    if (await candidate.isVisible().catch(() => false)) return candidate;
  }
  return null;
}

interface ConfirmButton {
  locator: Locator;
  label: string;
}

async function confirmButton(page: Page, generic = false): Promise<ConfirmButton | null> {
  let fallback: ConfirmButton | null = null;
  for (const [group, selector] of [
    'button[type="submit"], input[type="submit"]', 'button, [role="button"]',
  ].entries()) {
    const items = page.locator(selector);
    const count = await items.count().catch(() => 0);
    for (let index = 0; index < Math.min(count, 30); index++) {
      const button = items.nth(index);
      try {
        if (!await button.isVisible() || !await button.isEnabled() ||
          (await button.getAttribute("aria-disabled", { timeout: 500 }))?.toLowerCase() === "true" ||
          controlRoles.has((await button.getAttribute("role", { timeout: 500 }) ?? "").trim().toLowerCase())) continue;
        const text = (await button.innerText({ timeout: 500 }).catch(() => "")).trim() ||
          await button.getAttribute("value", { timeout: 500 }) || "";
        const label = text.trim().replace(/\s+/g, " ");
        if (isConfirmButtonText(label)) return { locator: button, label };
        if (group === 0 && generic && !fallback) fallback = { locator: button, label };
      } catch {
        // The page can change while examining a candidate.
      }
    }
  }
  return fallback;
}

export class BrowserLogin {
  readonly session: CallbackSession;
  visible = false;
  deadline: number | null = null;
  private handle: windowControl.WindowHandle | null = null;
  private revealRequested = false;
  private revealing = false;
  private accepting = false;
  private wake?: () => void;
  private readonly now: () => number;
  private readonly control: typeof windowControl;
  private readonly platform: NodeJS.Platform;
  private readonly polling: number;

  constructor(
    private readonly entry: AccountEntry,
    private readonly config: Sub2APIConfig,
    private readonly auth: { auth_url: string; state: string },
    runId: string,
    private readonly signal: AbortSignal,
    private readonly setState: (state: Partial<LoginState>) => void,
    private readonly log: (message: string) => void,
    private readonly options: LoginOptions,
    private readonly trackCleanup: (cleanup: Promise<void>) => void,
  ) {
    const redirect = new URL(auth.auth_url).searchParams.get("redirect_uri") || DEFAULT_CALLBACK;
    this.session = new CallbackSession(runId, entry.id, auth.state, redirect);
    const wake = () => this.wake?.();
    void this.session.future.then(wake, wake);
    this.now = options.now ?? Date.now;
    this.control = { ...windowControl, ...options.windowControl };
    this.platform = options.platform ?? process.platform;
    this.polling = options.pollIntervalMs ?? 1000;
  }

  get acceptsCallback(): boolean {
    return this.accepting && !this.session.done && !this.signal.aborted;
  }

  get canShowBrowser(): boolean {
    return this.acceptsCallback && Boolean(this.handle) && !this.visible && !this.revealRequested && !this.revealing;
  }

  showBrowser(): void {
    this.revealRequested = true;
    this.wake?.();
    this.log(showBrowserReason);
  }

  extendWait(): void {
    if (this.deadline !== null) this.deadline += 180_000;
  }

  private async waitForProgress(ms?: number, navigation?: Promise<void>): Promise<void> {
    if (this.session.done || this.revealRequested) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const wake = new Promise<void>((resolve) => {
      this.wake = resolve;
      if (ms !== undefined) timer = setTimeout(resolve, ms);
    });
    try {
      await raceWithAbort(navigation ? Promise.race([wake, navigation]) : wake, this.signal);
    } finally {
      this.wake = undefined;
      clearTimeout(timer);
    }
  }

  private async reveal(page: Page, reason: string, waiting: boolean): Promise<void> {
    this.revealRequested = false;
    if (!this.handle || this.visible || this.session.done || this.revealing) return;
    this.signal.throwIfAborted();
    this.revealing = true;
    this.setState({
      login_stage: "switching_to_visible",
      ...(waiting ? { step: "waiting_user", waiting_reason: reason } : {}),
    });
    try {
      if (this.session.done) return;
      await this.control.revealBrowserWindow(page, this.handle, { platform: this.platform, signal: this.signal });
      this.signal.throwIfAborted();
      this.visible = true;
      this.setState({ browser_visible: true });
      this.log("[" + this.entry.email + "] 已将 Chrome 窗口切到前台。");
    } finally {
      this.revealing = false;
    }
  }

  private async acquire<T>(operation: Promise<T>, close: (resource: T) => Promise<void>): Promise<T> {
    try {
      return await raceWithAbort(operation, this.signal);
    } catch (error) {
      if (this.signal.aborted) {
        // Playwright's launch and context creation can finish after the caller cancels.
        this.trackCleanup(operation.then(close).catch(() => {}));
      }
      throw error;
    }
  }

  async run(): Promise<CallbackValue> {
    let browser: Browser | undefined;
    let context: BrowserContext | undefined;
    const startHidden = this.config.headless_login && this.config.auto_fill_credentials;
    const proxy = parseProxySettings(this.entry.browser_proxy || this.config.local_browser_proxy);
    try {
      this.setState({ login_stage: "launching_browser" });
      const provider = await raceWithAbort(Promise.resolve(this.options.playwrightProvider?.() ?? { chromium }), this.signal);
      this.signal.throwIfAborted();
      browser = await this.acquire(this.control.launchVisibleBrowser(provider.chromium, this.log, this.signal), (opened) => opened.close());
      this.signal.throwIfAborted();
      context = await this.acquire(browser.newContext(proxy ? { proxy } : {}), (opened) => opened.close());
      this.signal.throwIfAborted();
      await raceWithAbort(context.route((url) => this.session.matches(url.href), async (route) => {
        let status = 409;
        let body = "此授权会话已结束或已接收回调。";
        if (this.acceptsCallback) {
          try {
            const accepted = this.session.accept(route.request().url());
            status = accepted ? 200 : 400;
            body = accepted ? CALLBACK_HTML : "当前授权已被拒绝，请返回控制台查看原因。";
          } catch (error) {
            if (!(error instanceof ValueError)) throw error;
            status = 400;
            body = "该回调与当前授权会话不匹配，请使用当前会话的回调。";
          }
        }
        await route.fulfill({ status, contentType: "text/html; charset=utf-8", body }).catch(() => {});
      }), this.signal);
      const prevPid = startHidden ? await this.control.captureFrontmostPid(this.platform, undefined, this.signal) : null;
      this.signal.throwIfAborted();
      const page = await raceWithAbort(context.newPage(), this.signal);
      this.signal.throwIfAborted();
      if (startHidden) {
        this.handle = await this.control.hideBrowserWindow(browser, context, page, {
          prevPid, platform: this.platform, signal: this.signal, shouldAbort: () => this.signal.aborted,
        });
      }
      this.signal.throwIfAborted();
      this.visible = !this.handle;
      this.accepting = true;
      this.setState({ browser_visible: this.visible, step: "logging_in", login_stage: "loading_page", waiting_reason: "" });
      const mode = this.handle ? "已在后台启动独立 Chrome 窗口（已隐藏）。" :
        startHidden ? "已打开独立 Chrome 窗口（未能隐藏窗口，已保持可见）。" : "已打开独立 Chrome 窗口。";
      this.log("[" + this.entry.email + "] " + mode);
      await this.navigate(page);
      this.signal.throwIfAborted();
      if (this.session.done) return await this.session.future;
      return await this.assist(page);
    } finally {
      this.accepting = false;
      this.visible = false;
      this.deadline = null;
      this.setState({ browser_visible: false });
      // Cancellation does not interrupt resource cleanup or a JXA subprocess still being reaped.
      await this.handle?.cdpSession?.detach().catch(() => {});
      await context?.close().catch(() => { this.log("关闭浏览器上下文失败。"); });
      await browser?.close().catch(() => { this.log("关闭浏览器失败。"); });
    }
  }

  private async navigate(page: Page): Promise<void> {
    let done = false;
    let failed = false;
    let failure: unknown;
    const navigation = page.goto(this.auth.auth_url, { waitUntil: "domcontentloaded", timeout: 60_000 }).then(
      () => { done = true; },
      (error: unknown) => { done = true; failed = true; failure = error; },
    );
    while (!done && !this.session.done) {
      await this.waitForProgress(undefined, navigation);
      this.signal.throwIfAborted();
      if (this.revealRequested && !this.session.done && !failed) {
        await this.reveal(page, showBrowserReason, false);
        this.setState({ login_stage: "loading_page", step: "logging_in" });
      }
    }
    if (!this.session.done && failed) throw new Error(formatNavigationError(failure));
  }

  private async clickSubmit(page: Page): Promise<boolean> {
    for (let attempt = 0; attempt < 3; attempt++) {
      this.signal.throwIfAborted();
      if (this.session.done) return false;
      const button = await raceWithAbort(confirmButton(page, true), this.signal);
      if (this.session.done) return false;
      if (button) {
        await raceWithAbort(button.locator.click({ timeout: 5000 }), this.signal);
        return true;
      }
      if (attempt < 2) await this.waitForProgress(Math.min(250, this.polling));
    }
    return false;
  }

  private async assist(page: Page): Promise<CallbackValue> {
    const read = <T>(work: Promise<T>) => raceWithAbort(work, this.signal);
    const submitted = new Map<string, number>();
    const attempted = new Map<string, string>();
    const clicked: ConfirmFingerprint[] = [];
    let lastClickAt = 0;
    let confirmErrors = 0;
    let missingConfirm: ConfirmFingerprint | undefined;
    let missingTicks = 0;
    let unknownSince: number | undefined;
    let previousHint = "";
    let currentStage = "waiting_callback";
    const password = this.entry.password.trim().replace(/\s+/g, " ");
    const logSecrets = new Set(password ? [password] : []);
    const postClick = Math.max(this.polling, Math.min(1200, this.polling * 1.2));
    const submitGrace = (this.options.submitGraceSeconds ?? 8) * 1000;
    const unknownGrace = (this.options.unknownGraceSeconds ?? 6) * 1000;
    const confirmGrace = (this.options.confirmGraceSeconds ?? 3.5) * 1000;
    this.deadline = this.now() + 300_000;

    const stage = async (name: string, reason = "", signal?: string) => {
      if (name !== "unknown_page") unknownSince = undefined;
      if (name !== "workspace_consent") {
        missingConfirm = undefined;
        missingTicks = 0;
      }
      if (reason && reason !== previousHint) {
        this.log("[" + this.entry.email + "] ⏸ " + reason + (signal ? "（命中：" + signal + "）" : ""));
      }
      if (reason && !this.visible && !this.session.done) await this.reveal(page, reason, true);
      currentStage = name;
      this.setState({ login_stage: name, waiting_reason: reason, step: reason ? "waiting_user" : "logging_in" });
      previousHint = reason;
    };

    await stage(currentStage);
    while (!this.session.done) {
      this.signal.throwIfAborted();
      if (this.now() >= this.deadline!) throw new Error("等待 OAuth 回调超时。当前阶段：" + (previousHint || currentStage));
      if (page.isClosed()) throw new Error("浏览器窗口已被关闭，登录中止。");
      const body = await read(page.locator("body").innerText({ timeout: 1000 }).catch(() => ""));
      if (this.session.done) break;
      const url = page.url();
      const banned = detectBannedAccountError(url, body);
      if (banned) {
        await stage("account_banned");
        throw new AccountBanned(banned);
      }
      let nextWait = this.polling;
      const challenge = await read(detectHumanVerification(page, body));
      if (this.session.done) break;
      if (challenge) {
        await stage("human_verification", "请在浏览器中手动完成人机验证。", challenge);
      } else if (this.revealRequested && !this.visible) {
        await this.reveal(page, showBrowserReason, false);
        await stage(currentStage);
        continue;
      } else if (!this.config.auto_fill_credentials && !this.config.auto_confirm_workspace_consent) {
        await stage("manual_login", "已关闭自动填写与自动授权，请在浏览器中完成登录。");
      } else {
        const text = body.toLowerCase();
        if (emailOtpMarkers.some((marker) => text.includes(marker))) {
          await stage("email_otp", "请在浏览器中输入邮件验证码。");
          await this.waitForProgress(nextWait);
          continue;
        }
        let picked: { field: typeof fields[number]; element: Locator } | undefined;
        for (const field of fields) {
          if (field.name === "totp" && !totpTextMarkers.some((marker) => text.includes(marker))) continue;
          const element = await read(firstVisible(page, field.selector));
          if (element) { picked = { field, element }; break; }
        }
        if (this.session.done) break;
        if (picked) {
          const { field: { name, label }, element } = picked;
          const hint = attempted.get(name);
          const submittedAt = submitted.get(name);
          if (!this.config.auto_fill_credentials || !isTrustedAutofillUrl(this.auth.auth_url, url)) {
            await stage("manual_login", this.config.auto_fill_credentials ?
              "请在浏览器中核对页面地址并继续。" : "已关闭自动填写，请在浏览器中完成登录。");
          } else if (hint) {
            await stage(name, !this.visible && submittedAt !== undefined && this.now() - submittedAt < submitGrace ? "" : hint);
          } else if (name === "totp" && !this.entry.totp_secret) {
            await stage(name, "请在浏览器中手动输入认证器验证码。");
          } else {
            let nextHint: string;
            try {
              const current = await read(element.inputValue({ timeout: 2000 }));
              if (this.session.done) break;
              if (current) {
                nextHint = "浏览器中的" + label + "已有内容，请确认后继续。";
              } else {
                let value: string;
                if (name === "totp") {
                  const info = generateTotp(this.entry.totp_secret, this.now() / 1000);
                  if (info.remaining <= 3) {
                    await stage(name);
                    await this.waitForProgress(info.remaining * 1000 + 500);
                    continue;
                  }
                  value = info.code;
                  logSecrets.add(value);
                } else value = this.entry[name];
                await read(element.fill(value, { timeout: 5000 }));
                if (this.session.done) break;
                if (await this.clickSubmit(page)) {
                  submitted.set(name, this.now());
                  nextWait = postClick;
                  nextHint = "已填写并提交" + label + "，请检查浏览器是否已继续。";
                } else nextHint = "已填写" + label + "，请在浏览器中手动继续。";
              }
            } catch (error) {
              if (error instanceof LoginCancelled || this.signal.aborted) throw error;
              nextHint = "请在浏览器中核对" + label + "并继续。";
            }
            attempted.set(name, nextHint);
            await stage(name, !this.visible && submitted.has(name) ? "" : nextHint);
          }
        } else {
          const freeText = await read(firstVisible(page, 'input[type="text"], input[type="tel"], input[type="number"], input[inputmode="numeric"], input:not([type]), textarea'));
          if (this.session.done) break;
          if (!freeText && isWorkspaceOrConsentPage(url, text)) {
            if (!this.visible) await stage("workspace_consent");
            const fingerprint = pageConfirmFingerprint(url, text);
            if (!this.config.auto_confirm_workspace_consent) {
              await stage("workspace_consent", "请在浏览器中选择对应工作区（如 Business）并点击继续授权。");
            } else if (consentErrorMarkers.some((marker) => text.includes(marker))) {
              await stage("workspace_consent", "工作区/授权页面出现异常提示，请在浏览器中检查并手动处理。");
            } else if (clicked.some((previous) => isSameConfirmScreen(previous, fingerprint))) {
              if (this.now() - lastClickAt >= confirmGrace) {
                await stage("workspace_consent", "已按默认工作区自动点击继续，如未自动跳转请在浏览器中手动确认。");
              }
            } else if (clicked.length >= maxConfirmClicks || confirmErrors >= maxConfirmErrors) {
              await stage("workspace_consent", "已多次尝试自动点击继续授权，请在浏览器中手动确认。");
            } else {
              const button = await read(confirmButton(page));
              if (this.session.done) break;
              if (!button) {
                missingTicks = missingConfirm && isSameConfirmScreen(missingConfirm, fingerprint) ? missingTicks + 1 : 1;
                missingConfirm = fingerprint;
                if (missingTicks >= 2) {
                  await stage("workspace_consent", "检测到工作区/授权确认页，未找到可点击的「继续」按钮，请在浏览器中手动确认。");
                }
              } else {
                missingConfirm = undefined;
                missingTicks = 0;
                try {
                  await stage("workspace_consent");
                  if (this.session.done) break;
                  await read(button.locator.click({ timeout: 5000 }));
                  clicked.push(fingerprint);
                  lastClickAt = this.now();
                  let label = button.label;
                  for (const secret of logSecrets) label = label.replaceAll(secret, "[redacted]");
                  this.log("[" + this.entry.email + "] 已保留默认工作区并自动点击「" + label + "」");
                } catch (error) {
                  if (error instanceof LoginCancelled || this.signal.aborted) throw error;
                  if (++confirmErrors >= maxConfirmErrors) {
                    await stage("workspace_consent", "自动点击继续授权失败，请在浏览器中手动点击继续。");
                  }
                }
                nextWait = postClick;
              }
            }
          } else if (!text) {
            await stage("waiting_callback");
          } else {
            unknownSince ??= this.now();
            const wait = !this.visible && this.now() - unknownSince < unknownGrace;
            await stage("unknown_page", wait ? "" : "等待授权回调。请检查浏览器页面是否还需要操作。");
          }
        }
      }
      await this.waitForProgress(nextWait);
    }
    try {
      return await this.session.future;
    } catch (error) {
      if (error instanceof AccountBanned) await stage("account_banned");
      throw error;
    }
  }
}
