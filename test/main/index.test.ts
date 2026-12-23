import { EventEmitter } from "node:events";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IPC_CHANNELS } from "../../src/shared/ipc";
import type { SyncOpenAIAccountsResponse } from "../../src/shared/types";
import { config, deferred, email, useTempFiles } from "./fixtures";

const electron = vi.hoisted(() => ({
  app: {
    isPackaged: false,
    requestSingleInstanceLock: vi.fn(() => true),
    whenReady: vi.fn(async () => {}),
    getPath: vi.fn(),
    getVersion: vi.fn(() => "0.1.0"),
    on: vi.fn(),
    quit: vi.fn(),
  },
  loadFile: vi.fn(async () => {}),
  loadURL: vi.fn(async () => {}),
  showErrorBox: vi.fn(),
}));

const windowEvents = new EventEmitter();
const contents = Object.assign(new EventEmitter(), {
  mainFrame: { url: "http://localhost:5173/" },
  setWindowOpenHandler: vi.fn(),
});
const handle = vi.fn();

vi.mock("electron", () => ({
  app: electron.app,
  BrowserWindow: class {
    once = windowEvents.once.bind(windowEvents);
    webContents = contents;
    isDestroyed = () => false;
    loadFile = electron.loadFile;
    loadURL = electron.loadURL;
  },
  clipboard: {},
  dialog: { showErrorBox: electron.showErrorBox },
  ipcMain: { handle },
  shell: {},
}));

const temp = useTempFiles();

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  windowEvents.removeAllListeners();
  contents.removeAllListeners();
  electron.app.isPackaged = false;
  electron.app.getPath.mockReturnValue(await temp());
  vi.stubEnv("SUB2API_HELPER_DATA_PATH", undefined);
});

afterEach(() => vi.unstubAllEnvs());

it.each(["malformed URL", "file:///tmp/page.html", "javascript:void(0)"])
  ("falls back to the local renderer for %s", async (override) => {
    vi.stubEnv("ELECTRON_RENDERER_URL", override);
    await import("../../src/main/index");
    await vi.waitFor(() => expect(electron.loadFile)
      .toHaveBeenCalledExactlyOnceWith(expect.stringContaining(join("renderer", "index.html"))));
    expect(electron.loadURL).not.toHaveBeenCalled();
    expect(electron.showErrorBox).not.toHaveBeenCalled();
  });

it("uses a valid HTTP development renderer URL", async () => {
  const url = "http://localhost:5173/";
  vi.stubEnv("ELECTRON_RENDERER_URL", url);
  await import("../../src/main/index");
  await vi.waitFor(() => expect(electron.loadURL).toHaveBeenCalledExactlyOnceWith(url));
  expect(electron.loadFile).not.toHaveBeenCalled();
});

it.each(["reload", "renderer crash", "window closed"])(
  "aborts active intelligence checks on %s but not subframe or in-page navigation", async (event) => {
    vi.stubEnv("ELECTRON_RENDERER_URL", contents.mainFrame.url);
    // resetModules gives each Electron bootstrap a fresh client prototype.
    const { Sub2APIClient } = await import("../../src/main/sub2apiClient");
    const accounts = vi.spyOn(Sub2APIClient.prototype, "listOpenAIAccounts").mockResolvedValue([{ id: 73, email }]);
    const started = deferred<AbortSignal>();
    const session = vi.spyOn(Sub2APIClient.prototype, "getCheckSession").mockImplementation((_, signal) => {
      const pending = deferred<never>();
      signal.addEventListener("abort", () => pending.reject(signal.reason), { once: true });
      started.resolve(signal);
      return pending.promise;
    });
    try {
      await import("../../src/main/index");
      await vi.waitFor(() => expect(electron.loadURL).toHaveBeenCalled());
      const routes = new Map<string, (...args: unknown[]) => Promise<unknown>>(handle.mock.calls.map(([key, fn]) => [key, fn]));
      const sender = { sender: contents, senderFrame: contents.mainFrame };
      await routes.get(IPC_CHANNELS.CONFIG_UPDATE)!(sender, config);
      const sync = await routes.get(IPC_CHANNELS.SUB2API_SYNC_OPENAI_ACCOUNTS)!(sender) as { data: SyncOpenAIAccountsResponse };
      const pending = routes.get(IPC_CHANNELS.CHECK_RUN)!(sender, {
        account_id: 73, check_identity: sync.data.accounts[0].checkIdentity, model: "gpt-5.4", reasoning_effort: "high",
      });
      const signal = await started.promise;
      contents.emit("did-start-navigation", { isMainFrame: false, isSameDocument: false });
      contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
      expect(signal.aborted).toBe(false);
      if (event === "window closed") windowEvents.emit("closed");
      else if (event === "renderer crash") contents.emit("render-process-gone");
      else contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
      expect(signal.aborted).toBe(true);
      expect(await pending).toEqual({ ok: true, data: null });
    } finally {
      accounts.mockRestore();
      session.mockRestore();
    }
  },
);
