import { spawn } from "node:child_process";
import type { Browser, BrowserContext, BrowserType, CDPSession, Page } from "playwright-core";
import { sleepAbortable } from "./abortUtils";

type Log = (message: string) => void;
type Spawner = typeof spawn;

export async function launchVisibleBrowser(
  chromium: Pick<BrowserType, "launch">, log: Log, signal?: AbortSignal,
): Promise<Browser> {
  signal?.throwIfAborted();
  try {
    return await chromium.launch({ channel: "chrome", headless: false });
  } catch (error) {
    signal?.throwIfAborted();
    log("Chrome 启动失败（" + (error instanceof Error ? error.name : "Error") + "），正在尝试 Chromium。");
    try {
      return await chromium.launch({ headless: false });
    } catch (fallback) {
      throw new Error("无法启动浏览器，请安装 Chrome 或执行 npx playwright-core install chromium。", { cause: fallback });
    }
  }
}

interface JxaOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  spawner?: Spawner;
}

export function runJxa(script: string, { timeoutMs = 3000, signal, spawner = spawn }: JxaOptions = {}):
  Promise<string | null> {
  if (signal?.aborted) return Promise.resolve(null);
  return new Promise((resolve) => {
    let child;
    try {
      child = spawner("osascript", ["-l", "JavaScript", "-e", script], { stdio: ["ignore", "pipe", "pipe"] });
    } catch {
      resolve(null);
      return;
    }
    let output = "";
    let stopped = false;
    let settled = false;
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
    child.stderr?.resume();

    const stop = () => {
      if (stopped || settled) return;
      stopped = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // The child may have already exited.
      }
    };
    const timer = setTimeout(stop, timeoutMs);
    const finish = (result: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      resolve(result);
    };
    child.on("error", () => finish(null));
    child.once("close", (code) => finish(code === 0 && !stopped ? output.trim() : null));
    signal?.addEventListener("abort", stop, { once: true });
    if (signal?.aborted) stop();
  });
}

type Jxa = typeof runJxa;
const validPid = (pid: unknown): pid is number =>
  typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0;

export async function captureFrontmostPid(
  platform: NodeJS.Platform = process.platform, jxa: Jxa = runJxa, signal?: AbortSignal,
): Promise<number | null> {
  if (platform !== "darwin" || signal?.aborted) return null;
  const value = await jxa(
    'ObjC.import("AppKit"); var f = $.NSWorkspace.sharedWorkspace.frontmostApplication; ' +
    'f && !f.isNil() ? String(f.processIdentifier) : "";', { signal },
  );
  if (!value || !/^\d+$/.test(value)) return null;
  const pid = Number(value);
  return validPid(pid) ? pid : null;
}

export async function getBrowserPid(browser: Browser): Promise<number | null> {
  let cdp: CDPSession | undefined;
  try {
    cdp = await browser.newBrowserCDPSession();
    const result = await cdp.send("SystemInfo.getProcessInfo");
    for (const { id, type } of result.processInfo) {
      if (type === "browser" && validPid(id)) return id;
    }
  } catch {
    return null;
  } finally {
    await cdp?.detach().catch(() => {});
  }
  return null;
}

export interface WindowHandle {
  browserPid: number | null;
  hiddenViaMacOS: boolean;
  minimizedViaCdp: boolean;
  windowId?: number;
  cdpSession?: CDPSession;
}

interface WindowOptions {
  platform?: NodeJS.Platform;
  jxa?: Jxa;
  signal?: AbortSignal;
  sleep?: typeof sleepAbortable;
}

interface HideWindowOptions extends WindowOptions {
  prevPid?: number | null;
  shouldAbort?: () => boolean;
  browserPid?: typeof getBrowserPid;
}

function appScript(pid: number): string {
  return 'ObjC.import("AppKit"); var app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(' + pid + '); ';
}

export async function hideBrowserWindow(
  browser: Browser, context: BrowserContext, page: Page, options: HideWindowOptions = {},
): Promise<WindowHandle | null> {
  const {
    platform = process.platform, jxa = runJxa, signal, sleep = sleepAbortable, prevPid,
    browserPid: lookupPid = getBrowserPid, shouldAbort = () => false,
  } = options;
  const aborted = () => signal?.aborted || shouldAbort();
  if (aborted()) return null;
  const pid = platform === "darwin" ? await lookupPid(browser) : null;
  let ranHideScript = false;
  if (validPid(pid) && !aborted()) {
    const prefix = appScript(pid);
    let script = prefix + "if (app && !app.isNil()) app.hide;";
    if (validPid(prevPid) && prevPid !== pid) {
      script += " var prev = $.NSRunningApplication.runningApplicationWithProcessIdentifier(" +
        prevPid + "); if (prev && !prev.isNil()) prev.activateWithOptions(0);";
    }
    try {
      for (let attempt = 0; attempt < 4 && !aborted(); attempt++) {
        ranHideScript = true;
        if (await jxa(script, { signal }) === null || aborted()) break;
        await sleep(80, signal);
        if (aborted()) break;
        const hidden = await jxa(prefix + 'app && !app.isNil() ? String(app.hidden) : "";', { signal });
        if (!aborted() && hidden === "true") {
          return { browserPid: pid, hiddenViaMacOS: true, minimizedViaCdp: false };
        }
      }
    } catch {
      // CDP can still minimize the window if AppKit failed.
    }
  }

  let cdp: CDPSession | undefined;
  let minimized = false;
  if (!aborted()) {
    try {
      cdp = await context.newCDPSession(page);
      if (aborted()) return null;
      const { windowId } = await cdp.send("Browser.getWindowForTarget");
      if (Number.isSafeInteger(windowId) && !aborted()) {
        await cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "minimized" } });
        if (!aborted()) {
          minimized = true;
          return { browserPid: validPid(pid) ? pid : null, hiddenViaMacOS: false, minimizedViaCdp: true, windowId, cdpSession: cdp };
        }
      }
    } catch {
      // The browser remains available for manual login.
    } finally {
      if (!minimized) await cdp?.detach().catch(() => {});
    }
  }
  if (ranHideScript && validPid(pid) && !aborted()) {
    await jxa(appScript(pid) + "if (app && !app.isNil()) app.unhide;", { signal }).catch(() => null);
  }
  return null;
}

export async function revealBrowserWindow(
  page: Page, handle: WindowHandle | null, options: WindowOptions = {},
): Promise<void> {
  const { platform = process.platform, jxa = runJxa, sleep = sleepAbortable, signal } = options;
  if (handle?.minimizedViaCdp && handle.cdpSession && handle.windowId !== undefined) {
    const { cdpSession, windowId } = handle;
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt) await sleep(250, signal);
      signal?.throwIfAborted();
      try {
        await cdpSession.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
        const { bounds } = await cdpSession.send("Browser.getWindowBounds", { windowId });
        if (bounds.windowState !== "minimized") break;
      } catch {
        // The set can arrive during the minimization animation.
      }
    }
  }
  signal?.throwIfAborted();
  await page.bringToFront().catch(() => {});
  if (platform === "darwin" && validPid(handle?.browserPid)) {
    await jxa(appScript(handle.browserPid) + "if (app && !app.isNil()) { app.unhide; app.activateWithOptions(3); }", { signal })
      .catch(() => null);
  }
}
