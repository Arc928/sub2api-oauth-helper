import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useTempFiles } from "./fixtures";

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

vi.mock("electron", () => ({
  app: electron.app,
  BrowserWindow: class {
    once = vi.fn();
    webContents = { on: vi.fn(), setWindowOpenHandler: vi.fn() };
    loadFile = electron.loadFile;
    loadURL = electron.loadURL;
  },
  clipboard: {},
  dialog: { showErrorBox: electron.showErrorBox },
  ipcMain: { handle: vi.fn() },
  shell: {},
}));

const temp = useTempFiles();

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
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
