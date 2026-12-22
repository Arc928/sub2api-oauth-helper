import type { Browser, BrowserContext, CDPSession, Page } from "playwright-core";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import type { AccountCreateRequest, JobSnapshot, RemoteOpenAIAccount } from "../../src/shared/types";
import { OAuthJobManager } from "../../src/main/oauthRunner";
import { DEFAULT_CALLBACK } from "../../src/main/loginDetectors";
import { StateStore, StorageError, StorageLoadError } from "../../src/main/storage";
import { OAUTH_OPERATION_KEY, Sub2APIError, UncertainRemoteResult } from "../../src/main/sub2apiClient";
import { generateTotp } from "../../src/main/totpUtils";
import { config, deferred, email, result, secret, useTempFiles } from "./fixtures";

const temp = useTempFiles();
const password = " raw fixture password ";
const loginUrl = "https://auth.openai.com/authorize?state=state";
const allowed = DEFAULT_CALLBACK + "?code=code&state=state";
const auth = { auth_url: loginUrl, state: "state", session_id: "session" };
type Options = NonNullable<ConstructorParameters<typeof OAuthJobManager>[1]>;
type Client = ReturnType<NonNullable<Options["clientFactory"]>>;
type Screen = { url?: string; text?: string; title?: string; frames?: readonly string[]; input?: string; button?: string };

const remote = (id = 73, overrides: Partial<RemoteOpenAIAccount> = {}): RemoteOpenAIAccount =>
  ({ id, name: "Account", platform: "openai", type: "oauth", extra: { email }, ...overrides });
const wait = (predicate: () => boolean) => vi.waitFor(() => expect(predicate()).toBe(true), { interval: 5, timeout: 4000 });
const done = (runner: OAuthJobManager) => wait(() => !runner.getStatus().running);

function mockBrowser() {
  let screen: Screen = { text: "" };
  let closed = false;
  let filter: (url: URL) => boolean;
  let handler: (route: unknown) => Promise<void>;
  function navigate(value: Screen) { screen = value; }
  async function callback(url: string) {
    if (!filter(new URL(url))) throw new Error("callback did not match route");
    const fulfill = vi.fn(async () => {});
    await handler({ request: () => ({ url: () => url }), fulfill });
    return fulfill;
  }
  const goto = vi.fn(async (_url: string): Promise<null> => { closed = false; return null; });
  const fill = vi.fn(async (_value: string, _options?: { timeout: number }) => {});
  const click = vi.fn(async () => {});
  const inputValue = vi.fn(async () => "");
  const body = vi.fn(async () => screen.text ?? "");
  const page = {
    goto, url: () => screen.url ?? loginUrl, isClosed: () => closed,
    title: async () => screen.title ?? "", frames: () => (screen.frames ?? []).map((url) => ({ url: () => url })),
    locator(selector: string) {
      if (selector === "body") return { innerText: body };
      const isButton = selector.startsWith("button");
      const visible = isButton ? Boolean(screen.button) : Boolean(screen.input && selector.includes(screen.input));
      return {
        count: async () => Number(visible),
        nth: () => ({
          isVisible: async () => visible, isEnabled: async () => true,
          getAttribute: async () => null, innerText: async () => screen.button ?? "",
          inputValue, fill, click,
        }),
      };
    },
  } as unknown as Page;
  const detach = vi.fn(async () => {});
  const contextClose = vi.fn(async () => { closed = true; });
  const browserClose = vi.fn(async () => { closed = true; });
  const route = vi.fn(async (check: typeof filter, listener: typeof handler) => { filter = check; handler = listener; });
  const context = { newPage: async () => page, close: contextClose, route } as unknown as BrowserContext;
  const newContext = vi.fn(async () => context);
  const browser = { newContext, close: browserClose } as unknown as Browser;
  const launch = vi.fn(async () => browser);
  const hide = vi.fn<NonNullable<NonNullable<Options["windowControl"]>["hideBrowserWindow"]>>().mockResolvedValue({
    browserPid: null, hiddenViaMacOS: false, minimizedViaCdp: true, windowId: 2,
    cdpSession: { detach } as unknown as CDPSession,
  });
  const reveal = vi.fn(async () => {});
  const capture = vi.fn(async () => null);
  return { goto, fill, click, inputValue, body, callback, navigate, launch, hide, reveal, capture, detach, browserClose, contextClose, newContext };
}

async function fixture(
  request: Partial<AccountCreateRequest> = {}, options: Options = {}, configOverrides: Partial<typeof config> = {},
) {
  const store = new StateStore(join(await temp(), "state.json"));
  await store.updateConfig({ ...config, ...configOverrides });
  const entry = await store.addAccount({ email, password, totp_secret: secret, mode: "create", ...request });
  const browser = mockBrowser();
  const remoteClient = {
    listOpenAIAccounts: vi.fn<Client["listOpenAIAccounts"]>(async () => []),
    getOpenAIAccount: vi.fn<Client["getOpenAIAccount"]>(async (id) => remote(id)),
    generateOpenAIAuthUrl: vi.fn<Client["generateOpenAIAuthUrl"]>(async () => auth),
    exchangeOpenAICode: vi.fn<Client["exchangeOpenAICode"]>(async () => ({ access_token: "stub-token", email })),
    createOpenAIAccount: vi.fn<Client["createOpenAIAccount"]>(async () => 73),
    applyOAuthCredentials: vi.fn<Client["applyOAuthCredentials"]>(async () => ({ id: 73 })),
    enableAccountScheduling: vi.fn<Client["enableAccountScheduling"]>(async () => ({ id: 73, schedulable: true })),
    deleteOpenAIAccount: vi.fn<Client["deleteOpenAIAccount"]>(async () => true),
    close: vi.fn(async () => {}),
  };
  const snapshots: JobSnapshot[] = [];
  const runnerOptions: Options = {
    clientFactory: () => remoteClient,
    windowControl: {
      launchVisibleBrowser: browser.launch, hideBrowserWindow: browser.hide, revealBrowserWindow: browser.reveal, captureFrontmostPid: browser.capture,
    },
    platform: "darwin", pollIntervalMs: 10, onSnapshot: (snapshot) => snapshots.push(snapshot),
    ...options,
  };
  const runner = new OAuthJobManager(store, runnerOptions);
  const start = async () => {
    await runner.start([entry.id]);
    await wait(() => runner.getStatus().accepts_callback);
  };
  return { store, entry, browser, remoteClient, runner, runnerOptions, snapshots, start };
}

it("runs an isolated queue, publishes incremental logs and retains missing/duplicate diagnostics", async () => {
  const { runner, store, entry, remoteClient, snapshots, browser } = await fixture();
  const second = await store.addAccount({ email: "two@ex.co", password: "pw", mode: "create" });
  await runner.start([entry.id, "missing", second.id, entry.id]);
  await wait(() => runner.getStatus().accepts_callback);
  const before = runner.getStatus();
  expect(before).toMatchObject({
    running: true, total_count: 2, current_index: 1, pending_entry_ids: [second.id],
    duplicate_ids: [entry.id], missing_ids: ["missing"], helper: { password, has_totp: true, totp: { period: 30 } },
  });
  runner.submitManualCallback(allowed, before.run_id, entry.id);
  await wait(() => runner.getStatus().current_index === 2 && runner.getStatus().accepts_callback);
  remoteClient.exchangeOpenAICode.mockResolvedValueOnce({ access_token: "stub-token", email: second.email });
  await browser.callback(allowed);
  await done(runner);
  const final = runner.getStatus(before.log_cursor);
  expect(final).toMatchObject({
    running: false, step: "done", completed_count: 2, logs_reset: false, helper: null,
  });
  expect(final.events[0]?.id).toBeGreaterThan(before.log_cursor);
  expect(final.events.every(({ id }) => id > before.log_cursor)).toBe(true);
  expect(runner.getStatus(10000).logs_reset).toBe(true);
  expect(snapshots.some((snapshot) => snapshot.job.step === "exchanging")).toBe(true);
  expect(snapshots.at(-1)?.job.step).toBe("done");
  expect(store.getBatch()?.items.map(({ status }) => status)).toEqual(["success", "success"]);
  expect(browser.contextClose).toHaveBeenCalledTimes(2);
  expect(browser.browserClose).toHaveBeenCalledTimes(2);
});

it("retains a 200-event ring and resets expired cursors", async () => {
  const { runner, entry, browser, start } = await fixture();
  browser.navigate({ text: "Check your email" });
  await start();
  await wait(() => runner.getStatus().can_extend_wait);
  for (let count = 0; count < 205; count++) runner.extendWait();
  const job = runner.getStatus(0);
  expect(job.events).toHaveLength(200);
  expect(job.logs_reset).toBe(true);
  expect(job.wait_remaining_seconds).toBeGreaterThan(36_000);
  expect(job.helper?.entry_id).toBe(entry.id);
  runner.cancel();
  await done(runner);
});

it("rejects stale manual callback metadata and accepts a matching denial only once", async () => {
  const { runner, entry, store, start, remoteClient } = await fixture();
  await start();
  const { run_id } = runner.getStatus();
  expect(() => runner.submitManualCallback(allowed, "old")).toThrow(/未在等待/);
  expect(() => runner.submitManualCallback(allowed, run_id, "other")).toThrow(/未在等待/);
  expect(() => runner.submitManualCallback(allowed.replace("localhost", "127.0.0.1"))).toThrow(/不一致/);
  expect(() => runner.submitManualCallback(allowed.replace("state=state", "state=old"))).toThrow(/state/);
  expect(runner.submitManualCallback(DEFAULT_CALLBACK + "?error=access_denied&state=state")).toBe(false);
  expect(() => runner.submitManualCallback(allowed)).toThrow(/未在等待/);
  await done(runner);
  expect(store.getAccount(entry.id)?.run_result).toMatchObject({ status: "error", message: expect.stringContaining("access_denied") });
  expect(remoteClient.exchangeOpenAICode).not.toHaveBeenCalled();
});

it("skips an interruptible account and retries only eligible items", async () => {
  const { runner, entry, store, remoteClient, start } = await fixture({ mode: "smart" });
  await start();
  runner.skip();
  await done(runner);
  expect(runner.getStatus()).toMatchObject({ step: "partial", skipped_count: 1 });
  expect(store.getAccount(entry.id)?.run_result?.status).toBe("skipped");
  expect(remoteClient.exchangeOpenAICode).not.toHaveBeenCalled();
  await runner.retryBatch(false);
  await wait(() => runner.getStatus().accepts_callback);
  runner.submitManualCallback(allowed);
  await done(runner);
  expect(runner.getStatus().completed_count).toBe(1);
  expect(remoteClient.listOpenAIAccounts).toHaveBeenCalledTimes(2);
});

it("cancels an interruptible catalog read before any auth request", async () => {
  const { runner, entry, remoteClient } = await fixture({ mode: "smart" });
  const started = deferred<void>();
  remoteClient.listOpenAIAccounts.mockImplementationOnce((_search, _size, signal) =>
    new Promise((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      started.resolve();
    }));
  await runner.start([entry.id]);
  await started.promise;
  expect(runner.getStatus().can_skip).toBe(true);
  runner.cancel();
  await done(runner);
  expect(runner.getStatus()).toMatchObject({ cancelled_count: 1, step: "cancelled" });
  expect(remoteClient.generateOpenAIAuthUrl).not.toHaveBeenCalled();
});

it("waits for an exchange receipt after cancel and leaves no account write", async () => {
  const { runner, entry, store, remoteClient, start } = await fixture();
  const entered = deferred<void>();
  const reply = deferred<Record<string, unknown>>();
  remoteClient.exchangeOpenAICode.mockImplementation(async () => { entered.resolve(); return reply.promise; });
  await start();
  runner.submitManualCallback(allowed);
  await entered.promise;
  expect(store.getAccount(entry.id)?.run_result).toMatchObject({ status: "reconcile_required", stage: "exchange" });
  runner.cancel();
  expect(runner.getStatus()).toMatchObject({ step: "cancelling", running: true, can_skip: false });
  reply.resolve({ access_token: "stub-token", email });
  await done(runner);
  expect(store.getAccount(entry.id)?.run_result).toMatchObject({ stage: "exchanged", status: "cancelled" });
  expect(remoteClient.createOpenAIAccount).not.toHaveBeenCalled();
});

it.each(["create", "reauth"] as const)("waits for an issued %s receipt after cancel", async (mode) => {
  const { runner, entry, store, remoteClient, start } = await fixture({ mode, target_account_id: mode === "reauth" ? 73 : null });
  const entered = deferred<void>();
  const reply = deferred<number>();
  remoteClient.createOpenAIAccount.mockImplementation(async () => { entered.resolve(); return reply.promise; });
  remoteClient.applyOAuthCredentials.mockImplementation(async () => { entered.resolve(); return { id: await reply.promise }; });
  await start();
  runner.submitManualCallback(allowed);
  await entered.promise;
  const pending = store.getAccount(entry.id)?.run_result;
  expect(pending).toMatchObject({ stage: "write", status: "reconcile_required", operation_id: expect.any(String) });
  expect(() => runner.skip()).toThrow(/等待回执/);
  runner.cancel();
  expect(runner.getStatus().running).toBe(true);
  reply.resolve(73);
  await done(runner);
  expect(store.getAccount(entry.id)?.run_result).toMatchObject({ status: "success", stage: "written", operation_id: pending?.operation_id });
  expect(remoteClient.enableAccountScheduling).not.toHaveBeenCalled();
});

it("keeps the durable write marker when the shutdown deadline passes before a receipt", async () => {
  const { runner, entry, store, remoteClient, start } = await fixture();
  const entered = deferred<void>();
  remoteClient.createOpenAIAccount.mockImplementation(async () => { entered.resolve(); return new Promise(() => {}); });
  await start();
  runner.submitManualCallback(allowed);
  await entered.promise;
  await runner.shutdown(20);
  expect(store.getAccount(entry.id)?.run_result).toMatchObject({ stage: "write", status: "reconcile_required" });
  expect(runner.getStatus().running).toBe(false);
});

it("reconciles ambiguous exchange replies without posting account changes", async () => {
  const { runner, entry, store, remoteClient, start } = await fixture();
  remoteClient.exchangeOpenAICode.mockRejectedValueOnce(new UncertainRemoteResult("lost"));
  await start();
  runner.submitManualCallback(allowed);
  await done(runner);
  expect(store.getAccount(entry.id)?.run_result).toMatchObject({ status: "reconcile_required", stage: "exchange" });
  expect(await runner.reconcileResult(entry.id)).toMatchObject({ status: "error", message: expect.stringContaining("尚未提交") });
  expect(remoteClient.createOpenAIAccount).not.toHaveBeenCalled();
});

it("confirms an update with a lost reply after restart using its operation identifier", async () => {
  const { runner, entry, store, remoteClient, runnerOptions, start } = await fixture({ mode: "reauth", target_account_id: 73 });
  remoteClient.applyOAuthCredentials.mockRejectedValueOnce(new UncertainRemoteResult("lost"));
  await start();
  runner.submitManualCallback(allowed);
  await done(runner);
  const operation = remoteClient.applyOAuthCredentials.mock.calls[0][2]?.operationId;
  expect(operation).toBeTruthy();
  const restarted = new StateStore(store.filePath);
  await restarted.load();
  const resumed = new OAuthJobManager(restarted, runnerOptions);
  remoteClient.getOpenAIAccount.mockResolvedValue(remote(73, { extra: { email, [OAUTH_OPERATION_KEY]: operation } }));
  expect(await resumed.reconcileResult(entry.id)).toMatchObject({
    status: "success", stage: "written", account_id: 73, operation_id: operation,
  });
  expect(remoteClient.applyOAuthCredentials).toHaveBeenCalledOnce();
});

it.each(["mark_not_written", "confirm_written", "automatic"] as const)("handles reconciliation decision %s", async (action) => {
  const { entry, runner, remoteClient, store } = await fixture();
  await store.recordRunResult(entry.id, result());
  remoteClient.listOpenAIAccounts.mockResolvedValue([remote(11), remote(22)]);
  remoteClient.getOpenAIAccount.mockImplementation(async (id) =>
    remote(id, { extra: { email, [OAUTH_OPERATION_KEY]: id === 22 && action === "automatic" ? "op" : "other" } }));
  if (action === "automatic") {
    expect(await runner.reconcileResult(entry.id)).toMatchObject({ status: "success", account_id: 22, stage: "written" });
  } else {
    await expect(runner.reconcileResult(entry.id)).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/#11.*#22/) });
    expect(store.getAccount(entry.id)?.run_result?.status).toBe("reconcile_required");
    if (action === "mark_not_written") expect(await runner.resolveResult(entry.id, action)).toMatchObject({ status: "error", stage: "exchanged" });
    else {
      await expect(runner.resolveResult(entry.id, action)).rejects.toThrow(/账号 ID/);
      expect(await runner.resolveResult(entry.id, action, 22)).toMatchObject({ status: "success", stage: "written", account_id: 22 });
    }
  }
});

it("retains a result that could not be saved and retries only local persistence", async () => {
  const { runner, entry, store, remoteClient, start } = await fixture();
  const real = store.recordRunResult.bind(store);
  const persist = vi.spyOn(store, "recordRunResult").mockImplementation(async (id, receipt, accountId) => {
    if (receipt.stage === "written") throw new StorageError("disk full");
    return real(id, receipt, accountId);
  });
  await start();
  runner.submitManualCallback(allowed);
  await done(runner);
  expect(runner.getStatus().pending_saves[entry.id]).toMatchObject({ error: "disk full", result: { status: "success", stage: "written" } });
  expect(store.getAccount(entry.id)?.run_result?.stage).toBe("write");
  await expect(runner.start([entry.id])).rejects.toThrow(/待保存或待核对/);
  await expect(runner.accountChange(entry.id, () => store.deleteAccount(entry.id), true)).rejects.toThrow(/待保存/);
  await expect(runner.retryResultSave(entry.id)).rejects.toThrow("disk full");
  persist.mockRestore();
  expect(await runner.retryResultSave(entry.id)).toMatchObject({ status: "success", stage: "written" });
  expect(runner.getStatus().pending_saves).toEqual({});
  expect(remoteClient.createOpenAIAccount).toHaveBeenCalledOnce();
});

it("retries scheduling without repeating credential write", async () => {
  const { runner, entry, store, remoteClient, start } = await fixture({ mode: "reauth", target_account_id: 73 });
  remoteClient.enableAccountScheduling.mockRejectedValueOnce(new Sub2APIError("temporarily unavailable"));
  await start();
  runner.submitManualCallback(allowed);
  await done(runner);
  expect(store.getAccount(entry.id)?.run_result).toMatchObject({ stage: "written", scheduling: "pending" });
  expect(await runner.retryScheduling(entry.id)).toMatchObject({ scheduling: "enabled" });
  expect(remoteClient.applyOAuthCredentials).toHaveBeenCalledOnce();
  expect(remoteClient.enableAccountScheduling).toHaveBeenCalledTimes(2);
});

it.each(["email", "chatgpt_user_id", "chatgpt_account_id", "organization_id", "missing_email"])
  ("stops before account write on identity mismatch %s", async (mismatch) => {
    const { runner, store, entry, remoteClient, start } = await fixture({ mode: "reauth", target_account_id: 73 });
    const identity = mismatch.startsWith("chatgpt_") || mismatch === "organization_id" ? { [mismatch]: "stored-value" } : {};
    remoteClient.getOpenAIAccount.mockResolvedValue(remote(73, { credentials: { email, ...identity } }));
    const oauthEmail = mismatch === "missing_email" ? undefined : mismatch === "email" ? "different@ex.co" : email;
    remoteClient.exchangeOpenAICode.mockResolvedValue({ access_token: "test", [mismatch]: "different-value", email: oauthEmail });
    await start();
    runner.submitManualCallback(allowed);
    await done(runner);
    expect(store.getAccount(entry.id)?.run_result).toMatchObject({ status: "error", stage: "exchanged" });
    expect(remoteClient.applyOAuthCredentials).not.toHaveBeenCalled();
  });

it("verifies target email before opening Chrome", async () => {
  const { runner, entry, remoteClient, browser, store } = await fixture({ mode: "reauth", target_account_id: 73 });
  remoteClient.getOpenAIAccount.mockResolvedValue(remote(73, { extra: { email: "someone@ex.co" } }));
  await runner.start([entry.id]);
  await done(runner);
  expect(store.getAccount(entry.id)?.run_result?.message).toMatch(/不符/);
  expect(browser.launch).not.toHaveBeenCalled();
  expect(remoteClient.generateOpenAIAuthUrl).not.toHaveBeenCalled();
});

it("validates browser proxy before obtaining an authorization URL", async () => {
  const { runner, entry, browser, remoteClient, store } = await fixture({ browser_proxy: "fake proxy" });
  await runner.start([entry.id]);
  await done(runner);
  expect(store.getAccount(entry.id)?.run_result?.message).toMatch(/代理格式无效/);
  expect(browser.launch).not.toHaveBeenCalled();
  expect(remoteClient.generateOpenAIAuthUrl).not.toHaveBeenCalled();
});

it("resumes only pending items after shutdown and restart", async () => {
  const { store, runner, entry, runnerOptions, browser, remoteClient } = await fixture();
  const second = await store.addAccount({ email: "second@ex.co", password, mode: "create" });
  const third = await store.addAccount({ email: "third@ex.co", password, mode: "create" });
  await runner.start([entry.id, second.id, third.id]);
  await wait(() => runner.getStatus().accepts_callback);
  runner.submitManualCallback(allowed);
  await wait(() => runner.getStatus().current_index === 2 && runner.getStatus().accepts_callback);
  await runner.shutdown();
  expect(browser.contextClose).toHaveBeenCalledTimes(2);
  expect(store.getBatch()?.items.map(({ status }) => status)).toEqual(["success", "pending", "pending"]);
  const reboot = new StateStore(store.filePath);
  await reboot.load();
  const restarted = new OAuthJobManager(reboot, runnerOptions);
  expect(restarted.getStatus().step).toBe("interrupted");
  await restarted.retryBatch(true);
  await wait(() => restarted.getStatus().accepts_callback);
  expect(restarted.getStatus().items.map(({ entry_id }) => entry_id)).toEqual([second.id, third.id]);
  await restarted.shutdown();
  expect(remoteClient.createOpenAIAccount).toHaveBeenCalledOnce();
});

it("keeps a banned hidden browser hidden and closes all resources before moving on", async () => {
  const { runner, browser, store, entry, remoteClient } = await fixture();
  browser.navigate({ url: "https://auth.openai.com/error", text: "Account has been banned. error_code: ACCOUNT_BANNED request_id: a-123" });
  await runner.start([entry.id]);
  await done(runner);
  expect(store.getAccount(entry.id)?.run_result).toMatchObject({ status: "banned", message: expect.stringMatching(/account_banned.*a-123/) });
  expect(browser.reveal).not.toHaveBeenCalled();
  expect(browser.detach).toHaveBeenCalledOnce();
  expect(browser.contextClose).toHaveBeenCalledOnce();
  expect(browser.browserClose).toHaveBeenCalledOnce();
  expect(remoteClient.exchangeOpenAICode).not.toHaveBeenCalled();
  await expect(runner.retryBatch(false)).rejects.toThrow(/封禁/);
});

it.each([false, true])("fills a hidden login and logs the matched consent label (reflected credentials: %s)", async (reflected) => {
  const now = 1_700_000_010_000;
  const { runner, browser, start, store, entry } = await fixture({}, { now: () => now, pollIntervalMs: 2 });
  const code = generateTotp(secret, now / 1000).code;
  const label = reflected ? "Continue to " + password.trim() + " " + code : "Authorize";
  const completeLogin = deferred<void>();
  browser.navigate({ input: 'input[type="email"]', text: "Login", button: "Continue" });
  browser.click
    .mockImplementationOnce(async () => browser.navigate({ input: 'input[type="password"]', text: "Enter your password", button: "Continue" }))
    .mockImplementationOnce(async () => browser.navigate({ input: 'input[autocomplete="one-time-code"]', text: "Use your authenticator", button: "Continue" }))
    .mockImplementationOnce(async () => browser.navigate({ url: "https://auth.openai.com/consent", text: "Choose a workspace", button: label }))
    .mockImplementationOnce(async () => {
      await completeLogin.promise;
      await browser.callback(allowed);
    });
  await start();
  completeLogin.resolve();
  await done(runner);
  expect(browser.fill.mock.calls.map(([value]) => value)).toEqual([email, password, code]);
  expect(browser.reveal).not.toHaveBeenCalled();
  expect(browser.click).toHaveBeenCalledTimes(4);
  expect(store.getAccount(entry.id)?.last_status).toBe("success");
  const logs = runner.getStatus().logs.join(" ");
  expect(logs).toContain("已保留默认工作区并自动点击「" + (reflected ? "Continue to [redacted] [redacted]" : label) + "」");
  expect(logs).not.toContain(password.trim());
  expect(logs).not.toContain(code);
});

it.each([
  [{ url: "https://auth.openai.com/cdn-cgi/challenge-platform/x" }, "url:/cdn-cgi/challenge-platform"],
  [{ frames: ["https://challenges.cloudflare.com/test"] }, "iframe:challenges.cloudflare.com"],
  [{ text: "请完成 人机验证" }, "text:请完成人机验证"],
  [{ title: "Just a moment" }, "title:just a moment"],
] as const)("reveals human verification once with a safe diagnostic", async (screen, signal) => {
  const { runner, browser, entry, remoteClient } = await fixture();
  browser.navigate(screen);
  await runner.start([entry.id]);
  await wait(() => runner.getStatus().login_stage === "human_verification" && runner.getStatus().browser_visible);
  expect(runner.getStatus().logs.join(" ")).toContain(signal);
  expect(browser.fill).not.toHaveBeenCalled();
  expect(browser.reveal).toHaveBeenCalledOnce();
  expect(remoteClient.exchangeOpenAICode).not.toHaveBeenCalled();
  runner.cancel();
  await done(runner);
});

it.each([
  ["email_otp", { text: "Check your email" }],
  ["totp", { text: "Use an authenticator", input: 'input[autocomplete="one-time-code"]' }],
  ["workspace_consent", { url: "https://auth.openai.com/consent", text: "Choose a workspace", button: "Continue" }],
])("reveals once when a human is needed at %s", async (stage, screen) => {
  const { runner, browser, start } = await fixture({ totp_secret: "" }, {}, { auto_confirm_workspace_consent: false });
  browser.navigate(screen as Screen);
  await start();
  await wait(() => runner.getStatus().login_stage === stage && runner.getStatus().can_extend_wait);
  expect(browser.reveal).toHaveBeenCalledOnce();
  expect(browser.fill).not.toHaveBeenCalled();
  expect(browser.click).not.toHaveBeenCalled();
  await runner.shutdown();
});

it("keeps a transient unknown screen hidden and continues when the login field appears", async () => {
  const { runner, browser, start } = await fixture();
  browser.navigate({ text: "Loading something" });
  await start();
  await wait(() => runner.getStatus().login_stage === "unknown_page");
  expect(browser.reveal).not.toHaveBeenCalled();
  browser.navigate({ text: "Authorize", input: 'input[type="email"]', button: "Continue" });
  await wait(() => browser.fill.mock.calls.length === 1);
  expect(browser.fill.mock.calls[0][0]).toBe(email);
  expect(browser.reveal).not.toHaveBeenCalled();
  runner.submitManualCallback(allowed);
  await done(runner);
});

it("does not auto-confirm consent when a generic input is visible", async () => {
  const { runner, browser, start } = await fixture();
  browser.navigate({ url: "https://auth.openai.com/consent", text: "Authorize", input: 'input[type="text"]', button: "Authorize" });
  await start();
  await wait(() => runner.getStatus().login_stage === "unknown_page");
  expect(browser.click).not.toHaveBeenCalled();
  expect(browser.fill).not.toHaveBeenCalled();
  await runner.shutdown();
});

it("skips reveal when a callback wins before the hidden polling step", async () => {
  const { runner, browser, start } = await fixture();
  const reading = deferred<void>();
  const continueBody = deferred<string>();
  browser.body.mockImplementationOnce(() => { reading.resolve(); return continueBody.promise; });
  await start();
  await reading.promise;
  runner.showBrowser();
  runner.submitManualCallback(allowed);
  continueBody.resolve("Check your email");
  await done(runner);
  expect(browser.reveal).not.toHaveBeenCalled();
});

it("reveals during initial navigation without aborting or restarting navigation", async () => {
  const { runner, browser, start } = await fixture();
  const navigation = deferred<null>();
  browser.goto.mockReturnValueOnce(navigation.promise);
  await start();
  expect(runner.getStatus()).toMatchObject({ login_stage: "loading_page", can_show_browser: true, browser_visible: false });
  runner.showBrowser();
  await wait(() => runner.getStatus().browser_visible);
  expect(browser.goto).toHaveBeenCalledOnce();
  expect(browser.browserClose).not.toHaveBeenCalled();
  navigation.resolve(null);
  runner.submitManualCallback(allowed);
  await done(runner);
});

it("wakes a long hidden polling delay immediately and resumes auto-fill", async () => {
  const { runner, browser, start } = await fixture({}, { pollIntervalMs: 30_000 });
  await start();
  await wait(() => runner.getStatus().login_stage === "waiting_callback");
  browser.navigate({ input: 'input[type="email"]', text: "Login", button: "Continue" });
  runner.showBrowser();
  await wait(() => browser.fill.mock.calls.length === 1);
  expect(browser.reveal).toHaveBeenCalledOnce();
  runner.submitManualCallback(allowed);
  await done(runner);
});

it("shields cleanup while cancelling in-flight navigation", async () => {
  const { runner, browser, start } = await fixture();
  browser.goto.mockReturnValueOnce(new Promise(() => {}));
  const cleanup = deferred<void>();
  browser.contextClose.mockReturnValueOnce(cleanup.promise);
  await start();
  const quitting = runner.shutdown(20);
  await wait(() => browser.contextClose.mock.calls.length === 1);
  expect(browser.browserClose).not.toHaveBeenCalled();
  cleanup.resolve();
  await quitting;
  expect(browser.detach).toHaveBeenCalledOnce();
  expect(browser.browserClose).toHaveBeenCalledOnce();
});

it("cancels a pending Chrome launch and waits for late cleanup on quit", async () => {
  const { runner, browser, entry, store, remoteClient } = await fixture();
  const launched = deferred<Browser>();
  const entered = deferred<void>();
  browser.launch.mockImplementationOnce(() => { entered.resolve(); return launched.promise; });
  await runner.start([entry.id]);
  await entered.promise;
  runner.cancel();
  await done(runner);
  expect(store.getAccount(entry.id)?.last_status).toBe("cancelled");
  expect(remoteClient.exchangeOpenAICode).not.toHaveBeenCalled();
  let exited = false;
  const quitting = runner.shutdown(20).then(() => { exited = true; });
  await new Promise((resolve) => setTimeout(resolve, 25));
  expect(exited).toBe(false);
  launched.resolve({ close: browser.browserClose } as unknown as Browser);
  await quitting;
  expect(browser.browserClose).toHaveBeenCalledOnce();
  expect(browser.newContext).not.toHaveBeenCalled();
});

it.each(["launch", "close"] as const)("bounds shutdown when a browser %s stalls", async (phase) => {
  const { runner, browser, entry, start } = await fixture();
  const entered = deferred<void>();
  const release = deferred<void>();
  if (phase === "launch") {
    browser.launch.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      return { close: browser.browserClose } as unknown as Browser;
    });
    await runner.start([entry.id]);
    await entered.promise;
    runner.cancel();
    await done(runner);
  } else {
    browser.browserClose.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
    });
    await start();
    runner.cancel();
    await entered.promise;
  }

  vi.useFakeTimers();
  try {
    let exited = false;
    const quitting = runner.shutdown(20).then(() => { exited = true; });
    await vi.advanceTimersByTimeAsync(1519);
    expect(exited).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(exited).toBe(true);
    await quitting;
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
    release.resolve();
    await runner.shutdown();
  }
});

it.each([
  { headless_login: false },
  { auto_fill_credentials: false },
])("starts headed when one of the hidden-login prerequisites is disabled", async (settings) => {
  const { runner, browser, start } = await fixture({}, {}, settings);
  await start();
  expect(runner.getStatus()).toMatchObject({ browser_visible: true, can_show_browser: false });
  expect(browser.hide).not.toHaveBeenCalled();
  runner.submitManualCallback(allowed);
  await done(runner);
});

it("keeps the window visible when platform hiding fails", async () => {
  const { runner, browser, start } = await fixture();
  browser.hide.mockResolvedValueOnce(null);
  await start();
  expect(runner.getStatus()).toMatchObject({ browser_visible: true, can_show_browser: false });
  expect(browser.reveal).not.toHaveBeenCalled();
  await runner.shutdown();
});

it("fulfills browser callbacks using the same state checks as manual callbacks", async () => {
  const { runner, browser, start, remoteClient } = await fixture();
  await start();
  const rejected = await browser.callback(allowed.replace("state=state", "state=old"));
  expect(rejected).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 400 }));
  expect(runner.getStatus().accepts_callback).toBe(true);
  const accepted = await browser.callback(allowed);
  expect(accepted).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 200 }));
  expect(runner.getStatus().accepts_callback).toBe(false);
  await done(runner);
  expect(remoteClient.exchangeOpenAICode).toHaveBeenCalledOnce();
});

it("refreshes a nearly expired TOTP before filling it", async () => {
  let now = 1_700_000_009_000;
  const { runner, browser, start } = await fixture({}, { now: () => now });
  browser.navigate({ input: 'input[autocomplete="one-time-code"]', text: "Authenticator", button: "Continue" });
  browser.click.mockImplementationOnce(async () => { await browser.callback(allowed); });
  await start();
  await wait(() => runner.getStatus().login_stage === "totp");
  expect(browser.fill).not.toHaveBeenCalled();
  now += 1000;
  await done(runner);
  const code = generateTotp(secret, now / 1000).code;
  expect(browser.fill.mock.calls.map(([value]) => value)).toEqual([code]);
  expect(runner.getStatus().logs.join(" ")).not.toContain(code);
});

it.each(["https://auth0.openai.com", "https://chatgpt.com"])("autofills an HTTPS redirect to %s without revealing Chrome", async (origin) => {
  const { runner, browser, start } = await fixture();
  browser.navigate({ url: origin + "/log-in", input: 'input[type="password"]', text: "Enter your password", button: "Continue" });
  await start();
  try {
    await wait(() => browser.click.mock.calls.length === 1);
    expect(browser.fill.mock.calls.map(([value]) => value)).toEqual([password]);
    expect(browser.reveal).not.toHaveBeenCalled();
    await browser.callback(allowed);
    await done(runner);
    expect(runner.getStatus().step).toBe("done");
  } finally {
    await runner.shutdown();
  }
});

it.each([
  "https://different.example", "http://auth0.openai.com", "https://auth0.openai.com:444", "https://openai.com.example",
])("reveals credential forms at %s for manual login", async (origin) => {
  const { runner, browser, start } = await fixture();
  browser.navigate({ url: origin + "/log-in", input: 'input[type="password"]', text: "Enter your password", button: "Continue" });
  await start();
  await wait(() => runner.getStatus().login_stage === "manual_login");
  expect(browser.fill).not.toHaveBeenCalled();
  expect(browser.reveal).toHaveBeenCalledOnce();
  await runner.shutdown();
});

async function bannedFixture() {
  const setup = await fixture({ target_account_id: 73 });
  await setup.store.recordRunResult(setup.entry.id, result({ status: "banned", stage: "login" }));
  return setup;
}

it("deletes only confirmed remote matches and preserves local records on a remote error", async () => {
  const { runner, entry, store, remoteClient } = await bannedFixture();
  const second = await store.addAccount({ email: "banned2@ex.co", password, target_account_id: 74 });
  const third = await store.addAccount({ email: "banned3@ex.co", password });
  const regular = await store.addAccount({ email: "valid@ex.co", password });
  for (const item of [second, third]) await store.recordRunResult(item.id, result({ status: "banned" }));
  remoteClient.getOpenAIAccount.mockImplementation(async (id) => remote(id, { extra: { email: id === 73 ? email : second.email } }));
  remoteClient.deleteOpenAIAccount.mockImplementation(async (id) => {
    if (id === 74) throw new UncertainRemoteResult("network");
    return true;
  });
  const report = await runner.deleteBannedAccounts([entry.id, second.id, third.id, regular.id, entry.id]);
  expect(report).toMatchObject({
    ok: false, requested_count: 3, deleted_local_count: 2, deleted_remote_ids: [73], deleted_ids: [entry.id, third.id],
    skipped_ids: [regular.id], remote_not_found_count: 1, failed_count: 1,
  });
  expect(report.items[1]).toMatchObject({ remote_status: "error", message: expect.stringMatching(/回执未确认/) });
  expect(store.getAccount(second.id)).not.toBeNull();
});

it("caches a failed catalog scan while still handling explicit IDs", async () => {
  const { runner, entry, store, remoteClient } = await bannedFixture();
  const rows = await store.addAccountsBatch(["missing1@ex.co", "missing2@ex.co"].map((address) => ({ email: address, password })));
  for (const row of rows) await store.recordRunResult(row.id, result({ status: "banned" }));
  remoteClient.listOpenAIAccounts.mockRejectedValue(new Sub2APIError("catalog failed"));
  const report = await runner.deleteBannedAccounts([...rows.map(({ id }) => id), entry.id]);
  expect(remoteClient.listOpenAIAccounts).toHaveBeenCalledOnce();
  expect(report).toMatchObject({ deleted_ids: [entry.id], failed_count: 2 });
});

it("supports local-only deletion without constructing a Sub2API client", async () => {
  const { store, entry } = await bannedFixture();
  const clientFactory = vi.fn(() => { throw new Error("unexpected client"); });
  const runner = new OAuthJobManager(store, { clientFactory });
  expect(await runner.deleteBannedAccounts(null, false)).toMatchObject({ ok: true, deleted_ids: [entry.id], deleted_remote_count: 0 });
  expect(clientFactory).not.toHaveBeenCalled();
});

it("rejects deletion while a batch runs, while closing, or when storage is corrupt", async () => {
  const { runner, entry, store, start } = await bannedFixture();
  await start();
  await expect(runner.deleteBannedAccounts()).rejects.toThrow(/批次结束/);
  await runner.shutdown();
  await expect(runner.deleteBannedAccounts()).rejects.toThrow(/关闭/);
  await writeFile(store.filePath, "invalid");
  const reopened = new StateStore(store.filePath);
  await reopened.load();
  await expect(new OAuthJobManager(reopened).deleteBannedAccounts([entry.id], false)).rejects.toBeInstanceOf(StorageLoadError);
});

it("reports a failed local commit after receiving a remote delete receipt", async () => {
  const { runner, entry, store } = await bannedFixture();
  vi.spyOn(store, "deleteAccountsBatch").mockRejectedValueOnce(new StorageError("disk full"));
  const report = await runner.deleteBannedAccounts();
  expect(report).toMatchObject({ ok: false, deleted_local_count: 0, deleted_remote_ids: [73], storage_error: "disk full" });
  expect(report.items[0]).toMatchObject({ remote_status: "deleted", message: expect.stringMatching(/本地记录保存失败/) });
  expect(store.getAccount(entry.id)).not.toBeNull();
});

it("commits confirmed removals if shutdown interrupts a later remote delete", async () => {
  const { runner, entry, store, remoteClient } = await bannedFixture();
  const second = await store.addAccount({ email: "second@ex.co", password, target_account_id: 74 });
  await store.recordRunResult(second.id, result({ status: "banned" }));
  remoteClient.getOpenAIAccount.mockImplementation(async (id) => remote(id, { extra: { email: id === 73 ? email : second.email } }));
  const entered = deferred<void>();
  remoteClient.deleteOpenAIAccount.mockResolvedValueOnce(true).mockImplementationOnce(async () => {
    entered.resolve();
    return new Promise(() => {});
  });
  const deleting = runner.deleteBannedAccounts();
  await entered.promise;
  await runner.shutdown(20);
  expect(await deleting).toMatchObject({ ok: false, deleted_ids: [entry.id], deleted_remote_ids: [73] });
  expect(store.getAccount(second.id)).not.toBeNull();
});
