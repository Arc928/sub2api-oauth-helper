import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { Browser, BrowserContext, BrowserType, CDPSession, Page } from "playwright-core";
import { afterEach, expect, it, vi } from "vitest";
import {
  captureFrontmostPid, getBrowserPid, hideBrowserWindow, launchVisibleBrowser, revealBrowserWindow, runJxa,
} from "../../src/main/windowControl";

afterEach(() => vi.useRealTimers());

function mockWindow() {
  const send = vi.fn(async (command: string, _params?: unknown): Promise<unknown> => {
    if (command === "Browser.getWindowForTarget") return { windowId: 4 };
    if (command === "Browser.getWindowBounds") return { bounds: { windowState: "normal" } };
    return {};
  });
  const detach = vi.fn(async () => {});
  const bringToFront = vi.fn(async () => {});
  const browser = {} as Browser;
  const cdp = { send, detach } as unknown as CDPSession;
  const newCDPSession = vi.fn(async () => cdp);
  const context = { newCDPSession } as unknown as BrowserContext;
  const page = { bringToFront } as unknown as Page;
  const sleep = vi.fn(async (_ms: number) => {});
  return { browser, context, page, cdp, send, detach, newCDPSession, bringToFront, sleep };
}

it("launches regular headed Chrome and uses headed Chromium on failure", async () => {
  const browser = {} as Browser;
  const launch = vi.fn<BrowserType["launch"]>().mockResolvedValue(browser);
  const log = vi.fn();
  expect(await launchVisibleBrowser({ launch }, log)).toBe(browser);
  expect(launch.mock.calls).toEqual([[{ channel: "chrome", headless: false }]]);
  launch.mockClear().mockRejectedValueOnce(new Error("missing"));
  expect(await launchVisibleBrowser({ launch }, log)).toBe(browser);
  expect(launch.mock.calls).toEqual([[{ channel: "chrome", headless: false }], [{ headless: false }]]);
  launch.mockRejectedValue(new Error("missing"));
  await expect(launchVisibleBrowser({ launch }, log)).rejects.toThrow(/无法启动浏览器/);
});

it("uses the browser process from CDP and detaches the discovery session", async () => {
  const detach = vi.fn(async () => {});
  const send = vi.fn(async () => ({ processInfo: [{ type: "renderer", id: 1 }, { type: "browser", id: 123 }] }));
  const browser = { newBrowserCDPSession: async () => ({ send, detach }) } as unknown as Browser;
  expect(await getBrowserPid(browser)).toBe(123);
  expect(send).toHaveBeenCalledExactlyOnceWith("SystemInfo.getProcessInfo");
  expect(detach).toHaveBeenCalledOnce();
});

it.each([true, false, "123", 1.5, 0, -3, Infinity, Number.MAX_SAFE_INTEGER + 1])("never interpolates invalid PID %j", async (pid) => {
  const { browser, context, page } = mockWindow();
  const jxa = vi.fn(async () => "true");
  await hideBrowserWindow(browser, context, page, {
    platform: "darwin", browserPid: async () => pid as number, prevPid: pid as number, jxa,
  });
  expect(jxa).not.toHaveBeenCalled();
  const send = vi.fn(async () => ({ processInfo: [{ type: "browser", id: pid }] }));
  expect(await getBrowserPid({ newBrowserCDPSession: async () => ({ send, detach: async () => {} }) } as unknown as Browser)).toBeNull();
});

it("uses AppKit and retries until Chrome is hidden, restoring the previous PID", async () => {
  const { browser, context, page, sleep, newCDPSession } = mockWindow();
  const jxa = vi.fn<typeof runJxa>().mockResolvedValue("").mockResolvedValueOnce("").mockResolvedValueOnce("false")
    .mockResolvedValueOnce("").mockResolvedValueOnce("true");
  const hidden = await hideBrowserWindow(browser, context, page, {
    platform: "darwin", browserPid: async () => 40, prevPid: 20, jxa, sleep,
  });
  expect(hidden).toMatchObject({ browserPid: 40, hiddenViaMacOS: true, minimizedViaCdp: false });
  expect(jxa.mock.calls[0][0]).toContain("runningApplicationWithProcessIdentifier(40)");
  expect(jxa.mock.calls[0][0]).toContain("runningApplicationWithProcessIdentifier(20)");
  expect(jxa.mock.calls[0][0]).toContain("prev.activateWithOptions(0)");
  expect(jxa.mock.calls[1][0]).toContain("String(app.hidden)");
  expect(sleep.mock.calls).toEqual([[80, undefined], [80, undefined]]);
  expect(newCDPSession).not.toHaveBeenCalled();
  await revealBrowserWindow(page, hidden, { platform: "darwin", jxa, sleep });
  expect(jxa.mock.lastCall?.[0]).toContain("app.unhide; app.activateWithOptions(3)");
});

it("returns immediately after an AppKit abort without querying hidden state or CDP", async () => {
  const { browser, context, page, sleep, newCDPSession } = mockWindow();
  let aborted = false;
  const jxa = vi.fn(async () => { aborted = true; return ""; });
  expect(await hideBrowserWindow(browser, context, page, {
    platform: "darwin", browserPid: async () => 40, jxa, sleep, shouldAbort: () => aborted,
  })).toBeNull();
  expect(jxa).toHaveBeenCalledOnce();
  expect(sleep).not.toHaveBeenCalled();
  expect(newCDPSession).not.toHaveBeenCalled();
});

it("uses CDP fallback and retries restore after a window animation", async () => {
  const { browser, context, page, send, detach, sleep, bringToFront } = mockWindow();
  const handle = await hideBrowserWindow(browser, context, page, { platform: "win32" });
  expect(handle).toMatchObject({ minimizedViaCdp: true, windowId: 4 });
  expect(send.mock.calls).toEqual([
    ["Browser.getWindowForTarget"], ["Browser.setWindowBounds", { windowId: 4, bounds: { windowState: "minimized" } }],
  ]);
  expect(detach).not.toHaveBeenCalled();
  send.mockResolvedValueOnce({}).mockResolvedValueOnce({ bounds: { windowState: "minimized" } });
  await revealBrowserWindow(page, handle, { platform: "win32", sleep });
  expect(sleep).toHaveBeenCalledExactlyOnceWith(250, undefined);
  expect(send.mock.calls.filter(([command]) => command === "Browser.getWindowBounds")).toHaveLength(2);
  expect(bringToFront).toHaveBeenCalledOnce();
});

it.each(["failure", "abort"])("detaches abandoned CDP session on %s", async (cause) => {
  const { browser, context, page, send, detach } = mockWindow();
  let aborted = false;
  send.mockImplementationOnce(async () => {
    if (cause === "failure") throw new Error("CDP failed");
    aborted = true;
    return { windowId: 4 };
  });
  expect(await hideBrowserWindow(browser, context, page, { shouldAbort: () => aborted, platform: "linux" })).toBeNull();
  expect(detach).toHaveBeenCalledOnce();
});

it("unhides a Mac window after both hiding methods fail", async () => {
  const { browser, context, page, send, sleep } = mockWindow();
  const jxa = vi.fn<typeof runJxa>().mockResolvedValue(null);
  send.mockRejectedValue(new Error("no CDP"));
  expect(await hideBrowserWindow(browser, context, page, {
    platform: "darwin", browserPid: async () => 40, prevPid: 40, jxa, sleep,
  })).toBeNull();
  expect(jxa.mock.calls[0][0]).not.toContain("var prev");
  expect(jxa.mock.calls[1][0]).toContain("app.unhide");
});

it("captures the foreground PID only on macOS", async () => {
  const jxa = vi.fn<typeof runJxa>().mockResolvedValue("123");
  expect(await captureFrontmostPid("linux", jxa)).toBeNull();
  expect(jxa).not.toHaveBeenCalled();
  expect(await captureFrontmostPid("darwin", jxa)).toBe(123);
  jxa.mockResolvedValue("1.5");
  expect(await captureFrontmostPid("darwin", jxa)).toBeNull();
});

function childProcess() {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(() => true),
  });
  const spawner = vi.fn(() => child);
  return { child, spawner: spawner as unknown as NonNullable<Parameters<typeof runJxa>[1]>["spawner"] };
}

it.each(["timeout", "abort"])("kills JXA on %s and waits for close", async (cause) => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const { child, spawner } = childProcess();
  let settled = false;
  const running = runJxa("example", { timeoutMs: 25, signal: controller.signal, spawner })
    .finally(() => { settled = true; });
  if (cause === "abort") controller.abort();
  else await vi.advanceTimersByTimeAsync(25);
  expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
  expect(settled).toBe(false);
  child.emit("exit", null, "SIGKILL");
  expect(settled).toBe(false);
  child.emit("close", null, "SIGKILL");
  await expect(running).resolves.toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});

it("collects JXA output on a successful close", async () => {
  const good = childProcess();
  const running = runJxa("example", { spawner: good.spawner });
  good.child.stdout.write(" 123\n");
  good.child.emit("close", 0);
  expect(await running).toBe("123");
});

it("settles a JXA spawn error without a close event and releases the timer and abort listener", async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const bad = childProcess();
  const failed = runJxa("example", { signal: controller.signal, spawner: bad.spawner });
  const completed = vi.fn();
  void failed.then(completed);
  bad.child.emit("error", Object.assign(new Error("missing osascript"), { code: "ENOENT" }));
  await Promise.resolve();
  expect(completed).toHaveBeenCalledExactlyOnceWith(null);
  expect(vi.getTimerCount()).toBe(0);
  controller.abort();
  expect(bad.child.kill).not.toHaveBeenCalled();
  bad.child.emit("close", -2);
  expect(await failed).toBeNull();
  expect(completed).toHaveBeenCalledOnce();
});
