import { app, BrowserWindow, clipboard, dialog, ipcMain, shell } from "electron";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { IPC_CHANNELS } from "../shared/ipc";
import { createServiceHandlers, registerIpcHandlers } from "./ipcHandlers";
import { OAuthJobManager } from "./oauthRunner";
import { StateStore } from "./storage";

const rendererFile = join(__dirname, "../renderer/index.html");
const rendererOverride = app.isPackaged ? undefined : process.env.ELECTRON_RENDERER_URL;
const devUrl = rendererOverride && URL.canParse(rendererOverride) ? new URL(rendererOverride) : null;
const devRendererUrl = devUrl && ["http:", "https:"].includes(devUrl.protocol) ? devUrl : null;
const rendererOrigin = devRendererUrl?.origin;
const rendererFileUrl = pathToFileURL(rendererFile).href;

let win: BrowserWindow | null = null;
let runner: OAuthJobManager | null = null;
let quitting = false;
let rendererLifetime = new AbortController();

function isRendererUrl(raw: string): boolean {
  if (!URL.canParse(raw)) return false;
  const url = new URL(raw);
  if (rendererOrigin) return url.origin === rendererOrigin;
  url.search = "";
  url.hash = "";
  return url.href === rendererFileUrl;
}

function createWindow(): void {
  if (quitting || win) return;
  const window = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1024,
    minHeight: 680,
    show: false,
    backgroundColor: "#0c0d10",
    ...(process.platform === "darwin" ? { titleBarStyle: "hiddenInset", trafficLightPosition: { x: 16, y: 16 } } : {}),
    webPreferences: {
      preload: join(__dirname, "../preload/index.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win = window;
  // A navigation within the same document keeps the review UI alive. A reload,
  // renderer crash or closed window loses the only consumer of these requests.
  const endDocument = () => {
    if (win !== window) return;
    rendererLifetime.abort();
    rendererLifetime = new AbortController();
  };
  window.webContents.on("did-start-navigation", ({ isMainFrame, isSameDocument }) => {
    if (isMainFrame && !isSameDocument) endDocument();
  });
  window.webContents.on("render-process-gone", endDocument);
  window.once("ready-to-show", () => { if (!quitting) window.show(); });
  window.once("closed", () => {
    endDocument();
    if (win === window) win = null;
  });
  window.webContents.on("will-navigate", (event, url) => { if (!isRendererUrl(url)) event.preventDefault(); });
  window.webContents.on("will-redirect", (event, url) => { if (!isRendererUrl(url)) event.preventDefault(); });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  const load = devRendererUrl ? window.loadURL(devRendererUrl.href) : window.loadFile(rendererFile);
  void load.catch(() => {
    if (!quitting && !window.isDestroyed()) dialog.showErrorBox("无法打开应用", "无法加载应用界面。");
  });
}

async function initialize(): Promise<void> {
  const statePath = resolve(process.env.SUB2API_HELPER_DATA_PATH || join(app.getPath("userData"), "state.json"));
  const store = new StateStore(statePath);
  await store.load();
  if (quitting) return;
  runner = new OAuthJobManager(store, {
    onSnapshot(snapshot) {
      if (win && !win.isDestroyed() && !win.webContents.isDestroyed() && isRendererUrl(win.webContents.getURL())) {
        win.webContents.send(IPC_CHANNELS.EVENT_JOB_SNAPSHOT, snapshot);
      }
    },
  });
  registerIpcHandlers(ipcMain, createServiceHandlers({
    store, runner, version: app.getVersion(), clipboard, shell,
    rendererSignal: () => rendererLifetime.signal,
    dialog: {
      showOpenDialog(options) { return win ? dialog.showOpenDialog(win, options) : dialog.showOpenDialog(options); },
      showSaveDialog(options) { return win ? dialog.showSaveDialog(win, options) : dialog.showSaveDialog(options); },
    },
  }), (event) => Boolean(win && !win.isDestroyed() && event.sender === win.webContents &&
    event.senderFrame === win.webContents.mainFrame && isRendererUrl(event.senderFrame.url)));
  createWindow();
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (quitting || !runner) return;
    if (!win) createWindow();
    if (win?.isMinimized()) win.restore();
    win?.show();
    win?.focus();
  });

  app.on("activate", () => {
    if (runner) createWindow();
  });
  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });

  app.on("before-quit", (event) => {
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    rendererLifetime.abort();
    void (async () => {
      try {
        await runner?.shutdown(10_000);
      } finally {
        app.exit(0);
      }
    })().catch(() => {});
  });

  void app.whenReady().then(initialize).catch(() => {
    dialog.showErrorBox("无法打开应用", "初始化本地数据时发生错误。");
    app.quit();
  });
}
