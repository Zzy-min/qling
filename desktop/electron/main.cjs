"use strict";

const {
  app,
  BrowserWindow,
  Menu,
  Tray,
  dialog,
  globalShortcut,
  ipcMain,
  nativeImage,
  shell,
  session,
  webContents,
} = require("electron");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");
const { pathToFileURL } = require("node:url");
const {
  isExecutableOpenTarget,
  isSensitiveAttachmentPath,
  isPathWithinAuthorizedRoots,
} = require("./attachment-guard.cjs");

const DESKTOP_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(DESKTOP_ROOT, "..");
const RENDERER_DIST = path.join(DESKTOP_ROOT, "dist", "renderer");
const HOST_ENTRY = path.join(REPO_ROOT, "dist", "desktop", "host.js");
const PRELOAD_PATH = path.join(__dirname, "preload.cjs");

const BOOT_STARTED_AT = Date.now();
let hostReadyMs = 0;
let browserProxyReady = false;

const APP_ID = "com.qling.desktop";
const APP_NAME = "Qling Studio";
const SMOKE_MODE = process.argv.includes("--smoke");
const NO_SINGLE_LOCK = SMOKE_MODE || process.argv.includes("--allow-multiple");

function getArgValue(flag) {
  for (let i = 0; i < process.argv.length; i++) {
    const cur = process.argv[i];
    if (cur === flag && process.argv[i + 1]) return process.argv[i + 1];
    if (cur.startsWith(flag + "=")) return cur.slice(flag.length + 1);
  }
  return null;
}

const SCREENSHOT_PATH = getArgValue("--screenshot");
const SMOKE_THEME = getArgValue("--theme");
const SMOKE_WIDTH = Number(getArgValue("--width")) || 0;
const SMOKE_VIEW = getArgValue("--view");
const INITIAL_WORKSPACE = path.resolve(getArgValue("--workspace") || process.env.QLING_WORKSPACE_DIR || REPO_ROOT);
const SMOKE_TEMP_STATE_DIR = SMOKE_MODE ? path.join(os.tmpdir(), `qling-desktop-smoke-state-${process.pid}`) : null;
const INITIAL_STATE_DIR = path.resolve(
  getArgValue("--state-dir") ||
    process.env.QLING_FILE_STATE_DIR ||
    SMOKE_TEMP_STATE_DIR ||
    path.join(os.homedir(), ".qling")
);

const THEME_OVERLAYS = {
  dark: { color: "#0c0f12", symbolColor: "#edf2f7", bg: "#0c0f12" },
  light: { color: "#f6f8f7", symbolColor: "#0f172a", bg: "#f6f8f7" },
};

let currentTheme = "dark";
let tray = null;
let quickAskWindow = null;
let isQuitting = false;
const mainWindows = new Set();
const pickedAttachments = new WeakMap();
const requiresReconnect = new WeakSet();
const authorizedWorkspaceRoots = new Set([
  (() => {
    try {
      return fs.realpathSync(INITIAL_WORKSPACE);
    } catch {
      return INITIAL_WORKSPACE;
    }
  })(),
]);

app.setName(APP_NAME);
if (SMOKE_MODE) {
  app.setPath("userData", path.join(os.tmpdir(), `qling-desktop-smoke-${process.pid}`));
}
if (process.platform === "win32") {
  app.setAppUserModelId(APP_ID);
}

if (!NO_SINGLE_LOCK) {
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    app.quit();
  } else {
    app.on("second-instance", () => {
      const first = mainWindows.values().next().value;
      if (first && !first.isDestroyed()) {
        if (first.isMinimized()) first.restore();
        first.show();
        first.focus();
      } else {
        createMainWindow();
      }
    });
  }
}

// Generate a crisp 32x32 PNG app/tray icon in pure Node (no external binary required)
function createQlingIcon() {
  // Minimal 16x16 RGBA raw bitmap turned into NativeImage
  const size = 32;
  const buf = Buffer.alloc(size * size * 4);
  const cx = size / 2;
  const cy = size / 2;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const dx = x - cx + 0.5;
      const dy = y - cy + 0.5;
      const dist = Math.sqrt(dx * dx + dy * dy);
      // Rounded obsidian tile background
      const inTile = Math.abs(dx) <= 13.5 && Math.abs(dy) <= 13.5 && dist <= 17.5;
      if (!inTile) {
        buf[idx] = 0; buf[idx + 1] = 0; buf[idx + 2] = 0; buf[idx + 3] = 0;
        continue;
      }
      // Celadon Q ring + tail on Inkstone tile
      const inRing = dist >= 5.2 && dist <= 9.2;
      const inTail = dx >= 2 && dx <= 10 && dy >= 2 && dy <= 10 && Math.abs(dx - dy) <= 2.2;
      if (inRing || inTail) {
        // BGRA on Windows? Electron createFromBitmap expects BGRA on win32/linux/mac!
        buf[idx] = 0xbf;     // B
        buf[idx + 1] = 0xd4; // G
        buf[idx + 2] = 0x2d; // R (#2dd4bf celadon)
        buf[idx + 3] = 0xff; // A
      } else {
        buf[idx] = 0x19;     // B
        buf[idx + 1] = 0x14; // G
        buf[idx + 2] = 0x10; // R (#101419 inkstone)
        buf[idx + 3] = 0xff; // A
      }
    }
  }
  return nativeImage.createFromBitmap(buf, { width: size, height: size });
}

class QlingHostBridge {
  constructor() {
    this.child = null;
    this.rl = null;
    this.nextId = 1;
    this.pending = new Map();
    this.readyPromise = null;
  }

  start() {
    if (this.child && !this.child.killed) return this.readyPromise;
    if (!fs.existsSync(HOST_ENTRY)) {
      return Promise.reject(
        new Error(`未找到编译后的后端宿主文件：${HOST_ENTRY}，请先运行 npm run build。`)
      );
    }

    const nodeBin = process.env.QLING_NODE_BIN || "node";
    this.readyPromise = new Promise((resolve, reject) => {
      let settled = false;
      const child = spawn(
        nodeBin,
        [HOST_ENTRY, "--workspace", INITIAL_WORKSPACE, "--state-dir", INITIAL_STATE_DIR],
        {
          cwd: REPO_ROOT,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
          env: {
            ...process.env,
            QLING_METRICS_ENABLED: process.env.QLING_METRICS_ENABLED || "false",
          },
        }
      );
      this.child = child;

      const timeout = setTimeout(() => {
        if (!settled) {
          onDisconnect(new Error("Desktop Host 启动超时"));
          child.kill();
        }
      }, 20_000);

      child.stderr.on("data", (chunk) => {
        const text = chunk.toString("utf8").trim();
        if (!text) return;
        if (!settled && text.includes("[qling-desktop-host] ready")) {
          settled = true;
          clearTimeout(timeout);
          resolve();
        }
      });

      const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      this.rl = rl;
      rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg;
        try {
          msg = JSON.parse(trimmed);
        } catch {
          return;
        }
        if (msg.method === "desktop.event" && msg.params) {
          if (msg.params.type === "browser.command") {
            sendBrowserCommand(msg.params);
            return;
          }
          broadcastToWindows("qling:event", msg.params);
          return;
        }
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const entry = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) {
            entry.reject(new Error(msg.error.message || "RPC Error"));
          } else {
            entry.resolve(msg.result);
          }
        }
      });

      const onDisconnect = (err) => {
        if (this.child !== child) return;
        browserProxyReady = false;
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          reject(err);
        }
        this.rejectAll(err);
        for (const route of browserRoutes.values()) clearTimeout(route.timer);
        browserRoutes.clear();
        this.child = null;
        this.rl = null;
        this.readyPromise = null;
        rl.close();
        if (!isQuitting) {
          for (const win of mainWindows) {
            if (!win.isDestroyed()) requiresReconnect.add(win.webContents);
          }
          broadcastToWindows("qling:event", { type: "host.disconnected" });
        }
      };
      child.on("error", onDisconnect);
      child.stdin.on("error", onDisconnect);
      child.on("exit", (code) => onDisconnect(new Error(`Desktop Host 退出 (code=${code})`)));
    });

    return this.readyPromise;
  }

  rejectAll(err) {
    for (const [, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }

  async rpc(method, params = {}) {
    await this.start();
    if (!this.child || !this.child.stdin || this.child.killed) {
      throw new Error("Desktop Host 未就绪");
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC 超时 (${method})`));
      }, 60_000);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"
      );
    });
  }

  stop() {
    if (this.rl) {
      try { this.rl.close(); } catch {}
      this.rl = null;
    }
    if (this.child && !this.child.killed) {
      try { this.child.stdin.end(); } catch {}
      try { this.child.kill("SIGTERM"); } catch {}
    }
    this.child = null;
    this.readyPromise = null;
  }
}

const hostBridge = new QlingHostBridge();

async function configureBrowserProxy() {
  browserProxyReady = false;
  try {
    const config = await hostBridge.rpc("browser.proxyConfig");
    const proxyUrl = String(config?.proxyUrl ?? "");
    const parsed = new URL(proxyUrl);
    const proxyPort = Number(parsed.port);
    if (
      parsed.protocol !== "http:" ||
      parsed.hostname !== "127.0.0.1" ||
      !Number.isInteger(proxyPort) ||
      proxyPort < 1 ||
      proxyPort > 65535
    ) {
      throw new Error("Desktop Host returned an invalid browser proxy URL");
    }
    const browserSession = session.fromPartition(BROWSER_PARTITION);
    await browserSession.setProxy({
      proxyRules: proxyUrl,
      // Remove Chromium's implicit localhost bypass so loopback targets cannot
      // escape the same SSRF/pinning path as public targets.
      proxyBypassRules: "<-loopback>",
    });
    browserProxyReady = true;
  } catch (err) {
    browserProxyReady = false;
    console.error("[qling-desktop] Failed to configure pinned browser proxy:", err);
  }
  return browserProxyReady;
}

function broadcastToWindows(channel, payload) {
  for (const win of mainWindows) {
    if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send(channel, payload);
    }
  }
}

// Latest attached workbench receives new commands. In-flight replies belong to the
// original recipient even if a second workbench attaches before the reply arrives.
const browserClients = new Map();
const browserRoutes = new Map();

function attachBrowser(sender) {
  if (browserClients.has(sender)) return;
  const closed = () => {
    detachBrowser(sender);
    if (!browserClients.size && hostBridge.child && !isQuitting) {
      void hostBridge.rpc("browser.detach").catch(() => {});
    }
  };
  browserClients.set(sender, closed);
  sender.once("destroyed", closed);
}

function detachBrowser(sender) {
  const closed = browserClients.get(sender);
  if (!closed) return;
  sender.removeListener("destroyed", closed);
  browserClients.delete(sender);
  for (const [id, route] of browserRoutes) {
    if (route.sender !== sender) continue;
    clearTimeout(route.timer);
    browserRoutes.delete(id);
    if (hostBridge.child && !isQuitting) {
      void hostBridge.rpc("browser.commandResult", {
        requestId: id, ok: false, error: "执行窗口已断开，动作结果未知",
      }).catch(() => {});
    }
  }
}

function sendBrowserCommand(payload) {
  const { requestId, cursor, timeoutMs } = payload;
  if (browserRoutes.has(requestId)) return;
  const sender = [...browserClients.keys()].reverse().find(client =>
    !client.isDestroyed() && !requiresReconnect.has(client));
  // All windows consume the same host sequence. Withholding the cursor would force
  // a full bootstrap in every other window after every browser action.
  for (const win of mainWindows) {
    if (win.isDestroyed() || win.webContents.isDestroyed()) continue;
    if (win.webContents !== sender && cursor) {
      win.webContents.send("qling:event", { type: "browser.cursor", cursor });
    }
  }
  if (!sender) {
    void hostBridge.rpc("browser.commandResult", {
      requestId, ok: false, error: "没有已连接的侧边栏窗口",
    }).catch(() => {});
    return;
  }
  const timer = setTimeout(() => browserRoutes.delete(requestId), timeoutMs);
  timer.unref();
  browserRoutes.set(requestId, { sender, timer });
  sender.send("qling:event", payload);
}

async function pathExists(target) {
  try {
    await fsp.access(target);
    return true;
  } catch {
    return false;
  }
}

function windowStatePath() {
  return path.join(app.getPath("userData"), "qling-window-state.json");
}

let cachedWindowState;
let pendingWindowSave;

function loadWindowState() {
  if (cachedWindowState) return cachedWindowState;
  try {
    const raw = fs.readFileSync(windowStatePath(), "utf8");
    const parsed = JSON.parse(raw);
    cachedWindowState = {
      width: Math.max(960, Math.min(2400, Number(parsed.width) || 1380)),
      height: Math.max(640, Math.min(1600, Number(parsed.height) || 880)),
      x: typeof parsed.x === "number" ? parsed.x : undefined,
      y: typeof parsed.y === "number" ? parsed.y : undefined,
      maximized: Boolean(parsed.maximized),
    };
  } catch {
    cachedWindowState = { width: 1380, height: 880, maximized: false };
  }
  return cachedWindowState;
}

function saveWindowState(win) {
  if (!win || win.isDestroyed() || SMOKE_MODE) return;
  try {
    const bounds = win.getBounds();
    const state = {
      ...bounds,
      maximized: win.isMaximized(),
    };
    const file = windowStatePath();
    cachedWindowState = state;
    const save = Promise.resolve(pendingWindowSave).then(async () => {
      await fsp.mkdir(path.dirname(file), { recursive: true });
      await fsp.writeFile(file, JSON.stringify(state, null, 2), "utf8");
    }).catch(() => {
      // Window preferences are optional; a failed write must not poison the queue.
    }).finally(() => {
      if (pendingWindowSave === save) pendingWindowSave = undefined;
    });
    pendingWindowSave = save;
    return save;
  } catch {
    // ignore persistence errors
  }
}

function rendererUrlFor(pageFile) {
  const devUrl = process.env.QLING_DESKTOP_DEV_URL;
  if (devUrl) {
    return `${devUrl.replace(/\/+$/, "")}/${pageFile}`;
  }
  return pathToFileURL(path.join(RENDERER_DIST, pageFile)).href;
}

function isRendererPage(candidate, pageFile) {
  try {
    const url = new URL(candidate);
    url.hash = "";
    return url.href === new URL(rendererUrlFor(pageFile)).href;
  } catch {
    return false;
  }
}

function requireWorkbenchFrame(event) {
  const win = BrowserWindow.fromWebContents(event.sender);
  const frame = event.senderFrame;
  if (!mainWindows.has(win) || !frame ||
      frame.frameTreeNodeId !== event.sender.mainFrame.frameTreeNodeId ||
      !isRendererPage(frame.url, "index.html")) {
    throw new Error("当前页面无权访问桌面工作台。");
  }
}

function requireAuthorizedDesktopFrame(event) {
  const win = BrowserWindow.fromWebContents(event.sender);
  const frame = event.senderFrame;
  const isMain = mainWindows.has(win) && isRendererPage(frame?.url, "index.html");
  const isQuickAsk = win && win === quickAskWindow && isRendererPage(frame?.url, "quick-ask.html");
  if (!frame || frame.frameTreeNodeId !== event.sender.mainFrame.frameTreeNodeId || (!isMain && !isQuickAsk)) {
    throw new Error("当前页面无权调用桌面接口。");
  }
}

function isSafeLocalRevealPath(target) {
  const raw = String(target ?? "").trim();
  if (!raw || raw.includes("\0")) return false;
  // Block Windows UNC / SMB / WebDAV network paths to prevent outbound NTLM credential leaks
  if (raw.startsWith("\\\\") || raw.startsWith("//")) return false;
  return path.isAbsolute(raw);
}

const BROWSER_PARTITION = "persist:qling-browser";

function isSafeBrowserUrl(candidate, allowAboutBlank = false) {
  const raw = String(candidate ?? "").trim();
  if (!raw) return false;
  if (allowAboutBlank && raw.toLowerCase() === "about:blank") return true;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function createMainWindow() {
  const saved = loadWindowState();
  const overlay = THEME_OVERLAYS[currentTheme] || THEME_OVERLAYS.dark;
  const win = new BrowserWindow({
    width: saved.width,
    height: saved.height,
    x: mainWindows.size === 0 ? saved.x : undefined,
    y: mainWindows.size === 0 ? saved.y : undefined,
    minWidth: 880,
    minHeight: 580,
    show: !SMOKE_MODE || Boolean(SCREENSHOT_PATH),
    backgroundColor: overlay.bg,
    icon: createQlingIcon(),
    title: APP_NAME,
    titleBarStyle: process.platform === "win32" || process.platform === "darwin" ? "hidden" : "default",
    ...(process.platform === "win32"
      ? {
          titleBarOverlay: {
            color: overlay.color,
            symbolColor: overlay.symbolColor,
            height: 42,
          },
        }
      : {}),
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      webviewTag: true,
      spellcheck: true,
    },
  });

  // Harden any embedded <webview> attached by the workbench renderer
  win.webContents.on("will-attach-webview", (event, webPreferences, params) => {
    delete webPreferences.preload;
    webPreferences.nodeIntegration = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
    webPreferences.webSecurity = true;
    webPreferences.allowRunningInsecureContent = false;
    params.partition = BROWSER_PARTITION;
    if (params.src && !isSafeBrowserUrl(params.src, true)) {
      event.preventDefault();
    }
  });

  if (saved.maximized && mainWindows.size === 0 && !SMOKE_MODE) {
    win.maximize();
  }

  mainWindows.add(win);
  win.on("close", (event) => {
    saveWindowState(win);
    if (!isQuitting && !SMOKE_MODE && tray && mainWindows.size === 1) {
      event.preventDefault();
      win.hide();
    }
  });
  win.on("closed", () => {
    mainWindows.delete(win);
  });

  const url = rendererUrlFor("index.html");
  void win.loadURL(url);
  return win;
}

function openOrFocusQuickAsk() {
  if (quickAskWindow && !quickAskWindow.isDestroyed()) {
    if (quickAskWindow.isVisible()) {
      quickAskWindow.hide();
      return;
    }
    quickAskWindow.show();
    quickAskWindow.focus();
    return;
  }

  const overlay = THEME_OVERLAYS[currentTheme] || THEME_OVERLAYS.dark;
  quickAskWindow = new BrowserWindow({
    width: 620,
    height: 152,
    frame: false,
    resizable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    center: true,
    show: true,
    backgroundColor: overlay.bg,
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
    },
  });

  quickAskWindow.on("blur", () => {
    if (quickAskWindow && !quickAskWindow.isDestroyed() && !SMOKE_MODE) {
      quickAskWindow.hide();
    }
  });
  quickAskWindow.on("closed", () => {
    quickAskWindow = null;
  });
  void quickAskWindow.loadURL(rendererUrlFor("quick-ask.html"));
}

function setupTray() {
  if (SMOKE_MODE || tray) return;
  try {
    tray = new Tray(createQlingIcon());
    tray.setToolTip("Qling Desktop — 本地 AI Agent 工作台");
    const menu = Menu.buildFromTemplate([
      {
        label: "打开主工作台",
        click: () => {
          const first = mainWindows.values().next().value;
          if (first && !first.isDestroyed()) {
            if (first.isMinimized()) first.restore();
            first.show();
            first.focus();
          } else {
            createMainWindow();
          }
        },
      },
      {
        label: "快捷提问 (Ctrl+Alt+Q)",
        click: () => openOrFocusQuickAsk(),
      },
      {
        label: "新建工作台窗口",
        click: () => createMainWindow(),
      },
      { type: "separator" },
      {
        label: "退出 Qling Desktop",
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ]);
    tray.setContextMenu(menu);
    tray.on("click", () => {
      const first = mainWindows.values().next().value;
      if (first && !first.isDestroyed()) {
        if (first.isMinimized()) first.restore();
        first.show();
        first.focus();
      } else {
        createMainWindow();
      }
    });
  } catch {
    // non-fatal if tray unavailable in headless session
  }
}

function setupSecurityGuards() {
  app.on("web-contents-created", (_event, contents) => {
    if (contents.getType() === "webview") {
      contents.setWindowOpenHandler(({ url }) => {
        if (isSafeBrowserUrl(url, false)) {
          const hostWc = contents.hostWebContents;
          const hostWin = hostWc ? BrowserWindow.fromWebContents(hostWc) : null;
          if (hostWin && !hostWin.isDestroyed() && !hostWin.webContents.isDestroyed()) {
            hostWin.webContents.send("qling:browser:open-tab", { url });
          }
        }
        return { action: "deny" };
      });

      contents.on("will-navigate", (event, navUrl) => {
        if (!isSafeBrowserUrl(navUrl, true)) {
          event.preventDefault();
        }
      });
      return;
    }

    contents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) {
        void shell.openExternal(url).catch(() => {});
      }
      return { action: "deny" };
    });

    contents.on("will-navigate", (event, navUrl) => {
      if (!isRendererPage(navUrl, "index.html") && !isRendererPage(navUrl, "quick-ask.html")) {
        event.preventDefault();
      }
    });
  });

  if (session.defaultSession) {
    session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => {
      callback(false);
    });
  }

  const browserSession = session.fromPartition(BROWSER_PARTITION);
  if (browserSession) {
    const cleanUa = browserSession.getUserAgent().replace(/\s*Electron\/[^\s]+/i, "");
    if (cleanUa) browserSession.setUserAgent(cleanUa);
    browserSession.setPermissionRequestHandler((_wc, _permission, callback) => {
      callback(false);
    });
    browserSession.webRequest.onBeforeRequest((details, callback) => {
      let protocol = "";
      try {
        protocol = new URL(details.url).protocol;
      } catch {
        callback({ cancel: true });
        return;
      }
      if (["about:", "data:", "blob:"].includes(protocol)) {
        callback({ cancel: false });
        return;
      }
      if (!browserProxyReady || !hostBridge.child) {
        callback({ cancel: true });
        return;
      }
      void hostBridge.rpc("browser.authorize", { url: details.url }).then((result) => {
        callback({ cancel: result?.allowed !== true });
      }).catch(() => callback({ cancel: true }));
    });
  }
}

function setupIpcHandlers() {
  ipcMain.handle("qling:rpc", async (event, payload) => {
    requireWorkbenchFrame(event);
    const method = String(payload?.method ?? "");
    const params = payload?.params && typeof payload.params === "object" ? payload.params : {};
    if (method === "app.bootstrap") {
      const snapshot = await hostBridge.rpc(method, params);
      await configureBrowserProxy();
      if (requiresReconnect.delete(event.sender) && browserClients.has(event.sender)) {
        await hostBridge.rpc("browser.attach");
      }
      return snapshot;
    }
    if (requiresReconnect.has(event.sender)) {
      throw new Error("请先重新连接本地 Agent。");
    }
    if (method === "browser.attach") {
      attachBrowser(event.sender);
    } else if (method === "browser.detach") {
      detachBrowser(event.sender);
      if (browserClients.size) return { attached: true };
    } else if (method === "browser.commandResult") {
      const route = browserRoutes.get(params.requestId);
      if (route?.sender !== event.sender) return { delivered: false };
      clearTimeout(route.timer);
      browserRoutes.delete(params.requestId);
    }
    if (method === "chat.send" && params.attachments !== undefined) {
      const selected = pickedAttachments.get(event.sender);
      if (!Array.isArray(params.attachments) || params.attachments.length > 8) {
        throw new Error("单条消息最多附加 8 个文件。");
      }
      const attachments = params.attachments.map((attachment) => {
        const granted = selected?.get(attachment?.path);
        if (!granted) throw new Error("请先通过文件选择框添加此附件。");
        return granted;
      });
      return hostBridge.rpc(method, { ...params, attachments });
    }
    return hostBridge.rpc(method, params);
  });

  ipcMain.handle("qling:dialog:pick-directory", async (event) => {
    requireWorkbenchFrame(event);
    const win = BrowserWindow.fromWebContents(event.sender);
    const res = await dialog.showOpenDialog(win || undefined, {
      title: "选择工作区项目文件夹",
      properties: ["openDirectory"],
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    try {
      authorizedWorkspaceRoots.add(await fsp.realpath(res.filePaths[0]));
    } catch {
      authorizedWorkspaceRoots.add(path.resolve(res.filePaths[0]));
    }
    return res.filePaths[0];
  });

  // Async on purpose: a picked file can be hundreds of megabytes, and every sync read here ran on the
  // Electron main (UI) thread, freezing window dragging and IPC while the preview loaded.
  async function registerAttachmentsForSender(sender, filePaths) {
    const results = [];
    const selected = pickedAttachments.get(sender) ?? new Map();
    pickedAttachments.set(sender, selected);
    for (const rawPath of filePaths.slice(0, 8)) {
      const filePath = String(rawPath ?? "").trim();
      if (!filePath || !isSafeLocalRevealPath(filePath)) continue;
      try {
        const realPath = await fsp.realpath(filePath);
        if (isSensitiveAttachmentPath(realPath)) continue;
        const info = await fsp.lstat(realPath);
        if (!info.isFile()) continue;
        const ext = path.extname(realPath).toLowerCase();
        const isImg = [".png", ".jpg", ".jpeg", ".webp", ".gif"].includes(ext);
        let previewDataUrl;
        if (isImg && info.size <= 2 * 1024 * 1024) {
          const mime = ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : ext === ".gif" ? "image/gif" : "image/jpeg";
          previewDataUrl = `data:${mime};base64,${(await fsp.readFile(realPath)).toString("base64")}`;
        }
        const attachment = {
          path: realPath,
          name: path.basename(realPath),
          kind: isImg ? "image" : "file",
          size: info.size,
          previewDataUrl,
        };
        selected.delete(realPath);
        selected.set(realPath, attachment);
        results.push(attachment);
      } catch {
        // skip unreadable
      }
    }
    while (selected.size > 256) selected.delete(selected.keys().next().value);
    return results;
  }

  ipcMain.handle("qling:dialog:pick-files", async (event) => {
    requireWorkbenchFrame(event);
    const win = BrowserWindow.fromWebContents(event.sender);
    const res = await dialog.showOpenDialog(win || undefined, {
      title: "附加文件或图片",
      properties: ["openFile", "multiSelections"],
    });
    if (res.canceled || res.filePaths.length === 0) return [];
    return await registerAttachmentsForSender(event.sender, res.filePaths);
  });

  ipcMain.handle("qling:dialog:resolve-dropped-files", async (event, payload) => {
    requireWorkbenchFrame(event);
    const paths = Array.isArray(payload?.filePaths) ? payload.filePaths : [];
    if (paths.length === 0) return [];
    const inWorkspace = [];
    const outsideWorkspace = [];
    for (const rawPath of paths.slice(0, 8)) {
      const candidate = String(rawPath ?? "").trim();
      if (!candidate || !isSafeLocalRevealPath(candidate)) continue;
      try {
        const realPath = await fsp.realpath(candidate);
        const info = await fsp.lstat(realPath);
        if (!info.isFile()) continue;
        if (isSensitiveAttachmentPath(realPath)) continue;
        if (isPathWithinAuthorizedRoots(realPath, authorizedWorkspaceRoots)) {
          inWorkspace.push(realPath);
        } else {
          outsideWorkspace.push(realPath);
        }
      } catch {
        // skip unreadable or missing
      }
    }
    const approved = [...inWorkspace];
    if (outsideWorkspace.length > 0) {
      const win = BrowserWindow.fromWebContents(event.sender);
      const previewList = outsideWorkspace.slice(0, 5).join("\n");
      const extraCount = outsideWorkspace.length > 5 ? `\n... 等共 ${outsideWorkspace.length} 个文件` : "";
      const choice = await dialog.showMessageBox(win || undefined, {
        type: "question",
        buttons: ["取消", "确认附加"],
        defaultId: 0,
        cancelId: 0,
        title: "确认附加工作区外文件",
        message: "以下拖放文件位于当前授权工作区之外，是否允许读取并附加到对话？",
        detail: `${previewList}${extraCount}`,
      });
      if (choice.response === 1) {
        approved.push(...outsideWorkspace);
      }
    }
    if (approved.length === 0) return [];
    return await registerAttachmentsForSender(event.sender, approved);
  });

  // 剪贴板贴图：把 renderer 传来的 data URL 落盘临时 PNG，再按选文件同一条授权链登记附件
  ipcMain.handle("qling:dialog:save-clipboard-image", async (event, payload) => {
    requireWorkbenchFrame(event);
    const raw = String(payload?.dataUrl ?? "");
    const match = /^data:(image\/(png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=]+)$/.exec(raw);
    if (!match) throw new Error("剪贴板内容不是受支持的图片格式。");
    const mime = match[1];
    const base64 = match[3];
    if (base64.length > 12 * 1024 * 1024) throw new Error("剪贴板图片过大（上限约 9MB）。");
    const ext = mime === "image/png" ? "png" : mime === "image/webp" ? "webp" : mime === "image/gif" ? "gif" : "jpg";
    const dir = path.join(os.tmpdir(), "qling-clipboard");
    await fsp.mkdir(dir, { recursive: true });
    const target = path.join(dir, `clipboard-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`);
    await fsp.writeFile(target, Buffer.from(base64, "base64"));
    const registered = await registerAttachmentsForSender(event.sender, [target]);
    if (registered.length === 0) throw new Error("剪贴板图片保存失败。");
    return registered[0];
  });

  ipcMain.handle("qling:dialog:save-file", async (event, payload) => {
    requireWorkbenchFrame(event);
    const win = BrowserWindow.fromWebContents(event.sender);
    const defaultName = path.basename(String(payload?.defaultName || "export.txt"));
    const content = String(payload?.content ?? "");
    const res = await dialog.showSaveDialog(win || undefined, {
      title: "导出成果文件",
      defaultPath: defaultName,
    });
    if (res.canceled || !res.filePath) return { saved: false };
    await fsp.writeFile(res.filePath, content, "utf8");
    return { saved: true, filePath: res.filePath };
  });

  ipcMain.handle("qling:shell:reveal-in-folder", async (event, payload) => {
    requireWorkbenchFrame(event);
    const target = String(payload?.filePath ?? "").trim();
    if (!isSafeLocalRevealPath(target) || !(await pathExists(target))) return { ok: false };
    shell.showItemInFolder(target);
    return { ok: true };
  });

  ipcMain.handle("qling:shell:open-path", async (event, payload) => {
    requireWorkbenchFrame(event);
    const target = String(payload?.filePath ?? "").trim();
    if (!isSafeLocalRevealPath(target) || !(await pathExists(target))) {
      return { ok: false, error: "文件路径无效或不存在。" };
    }
    try {
      const realPath = await fsp.realpath(target);
      const info = await fsp.lstat(realPath);
      if (!info.isFile()) {
        return { ok: false, error: "仅支持打开本地文件。" };
      }
      const execCheck = isExecutableOpenTarget(realPath, info.mode);
      if (execCheck.blocked) {
        return { ok: false, error: execCheck.reason };
      }
      const errMsg = await shell.openPath(realPath);
      if (errMsg) return { ok: false, error: errMsg };
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle("qling:shell:open-external", async (event, payload) => {
    requireWorkbenchFrame(event);
    const url = String(payload?.url ?? "");
    if (!/^https?:\/\//i.test(url)) return { ok: false };
    await shell.openExternal(url);
    return { ok: true };
  });

  ipcMain.handle("qling:window:set-theme-overlay", async (event, payload) => {
    requireWorkbenchFrame(event);
    const theme = payload?.theme === "light" ? "light" : "dark";
    currentTheme = theme;
    const overlay = THEME_OVERLAYS[theme];
    for (const win of mainWindows) {
      if (win.isDestroyed()) continue;
      win.setBackgroundColor(overlay.bg);
      if (process.platform === "win32" && typeof win.setTitleBarOverlay === "function") {
        try {
          win.setTitleBarOverlay({
            color: overlay.color,
            symbolColor: overlay.symbolColor,
            height: 42,
          });
        } catch {
          // ignore on unsupported window states
        }
      }
    }
    return { ok: true, theme };
  });

  ipcMain.handle("qling:window:new", async (event) => {
    requireWorkbenchFrame(event);
    createMainWindow();
    return { ok: true };
  });

  ipcMain.handle("qling:quick-ask:open", async (event) => {
    requireAuthorizedDesktopFrame(event);
    openOrFocusQuickAsk();
    return { ok: true };
  });

  ipcMain.handle("qling:quick-ask:close", async (event) => {
    requireAuthorizedDesktopFrame(event);
    if (quickAskWindow && !quickAskWindow.isDestroyed()) quickAskWindow.hide();
    return { ok: true };
  });

  ipcMain.handle("qling:quick-ask:submit", async (event, payload) => {
    requireAuthorizedDesktopFrame(event);
    const text = String(payload?.text ?? "").trim();
    if (quickAskWindow && !quickAskWindow.isDestroyed()) quickAskWindow.hide();
    let target = mainWindows.values().next().value;
    if (!target || target.isDestroyed()) {
      target = createMainWindow();
    }
    if (target.isMinimized()) target.restore();
    target.show();
    target.focus();
    if (text) {
      if (target.webContents.isLoading()) {
        target.webContents.once("did-finish-load", () => {
          target.webContents.send("qling:compose-text", { text, autoSend: true });
        });
      } else {
        target.webContents.send("qling:compose-text", { text, autoSend: true });
      }
    }
    return { ok: true };
  });

  // Agent 驱动侧边栏网页时的可视截图：写入临时 PNG，host 再落内容寻址产物库，
  // 避免把 base64 塞进模型上下文或大帧。
  ipcMain.handle("qling:browser:capture-page", async (event, payload) => {
    requireWorkbenchFrame(event);
    const targetId = Number(payload?.webContentsId);
    if (!Number.isSafeInteger(targetId) || targetId <= 0) {
      throw new Error("无效的 webview id");
    }
    const target = webContents.fromId(targetId);
    if (!target || target.isDestroyed() || target.getType() !== "webview") {
      throw new Error("目标网页不可用（可能已关闭或尚未加载）");
    }
    const hostWc = target.hostWebContents;
    if (!hostWc || hostWc !== event.sender) {
      throw new Error("目标网页不属于当前工作台窗口");
    }
    const image = await target.capturePage();
    const png = image.toPNG();
    if (!png || png.length === 0) {
      throw new Error("截图失败：画面为空");
    }
    const tempPath = path.join(os.tmpdir(), `qling-browser-shot-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.png`);
    await fs.promises.writeFile(tempPath, png);
    return { path: tempPath, bytes: png.length };
  });

  ipcMain.handle("qling:meta", async (event) => {
    requireAuthorizedDesktopFrame(event);
    return {
      appVersion: app.getVersion(),
      electronVersion: process.versions.electron,
      chromeVersion: process.versions.chrome,
      platform: process.platform,
      arch: process.arch,
      isWindows11Overlay: process.platform === "win32",
    };
  });
}

async function runSmokeCheck(win) {
  const consoleErrors = [];
  win.webContents.on("console-message", (details) => {
    const level = typeof details?.level === "string" ? details.level : String(details?.level ?? "");
    const message = typeof details?.message === "string" ? details.message : String(details ?? "");
    if (level === "error" || level === "3") {
      consoleErrors.push(message);
    }
  });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Renderer load timeout")), 15_000);
    win.webContents.once("did-finish-load", () => {
      clearTimeout(timer);
      resolve();
    });
    win.webContents.once("did-fail-load", (_e, code, desc) => {
      clearTimeout(timer);
      reject(new Error(`Renderer failed to load: ${code} ${desc}`));
    });
  });

  // Poll until React workbench finishes bootstrapping (up to 6s) instead of blind sleep
  const waitDeadline = Date.now() + 6000;
  while (Date.now() < waitDeadline) {
    const ready = await win.webContents.executeJavaScript(
      `Boolean(document.querySelector('[data-testid="chat-composer-input"]'))`
    );
    if (ready) break;
    await new Promise((r) => setTimeout(r, 150));
  }

  const probe = await win.webContents.executeJavaScript(`
    (async () => {
      const hasBridge = typeof window.qlingDesktop === "object" && typeof window.qlingDesktop.rpc === "function";
      const hasNodeLeak = typeof window.require !== "undefined" || typeof window.process !== "undefined";
      const rpcStart = performance.now();
      const boot = hasBridge ? await window.qlingDesktop.rpc("app.bootstrap") : null;
      const bootstrapRpcMs = Math.round(performance.now() - rpcStart);
      const rootText = document.getElementById("root")?.innerText || "";
      const hasComposer = Boolean(document.querySelector('[data-testid="chat-composer-input"]'));
      const hasThreadSwitcher = Boolean(document.querySelector('[data-testid="thread-switcher-pill"]'));
      const hasTitlebar = Boolean(document.querySelector('[data-testid="desktop-titlebar"]'));
      return {
        hasBridge,
        hasNodeLeak,
        workspaceDir: boot?.workspaceDir || null,
        sessionId: boot?.activeSession?.sessionId || null,
        presetsCount: boot?.settings?.presets?.length || 0,
        hasComposer,
        hasThreadSwitcher,
        hasTitlebar,
        rootLength: rootText.length,
        bootstrapRpcMs,
      };
    })()
  `);

  const mem = process.memoryUsage();
  const perfBaseline = {
    hostReadyMs,
    coldStartToInteractiveMs: Date.now() - BOOT_STARTED_AT,
    bootstrapRpcMs: probe.bootstrapRpcMs,
    mainMemoryRssMb: Math.round(mem.rss / (1024 * 1024)),
    mainHeapUsedMb: Math.round(mem.heapUsed / (1024 * 1024)),
  };

  if (SMOKE_WIDTH >= 800 && SMOKE_WIDTH <= 2400) {
    win.setContentSize(SMOKE_WIDTH, 880);
    await new Promise((r) => setTimeout(r, 150));
  }
  if (SMOKE_THEME === "light" || SMOKE_THEME === "dark") {
    await win.webContents.executeJavaScript(
      `document.documentElement.dataset.theme = ${JSON.stringify(SMOKE_THEME)}; void window.qlingDesktop?.setThemeOverlay?.(${JSON.stringify(SMOKE_THEME)});`
    );
    await new Promise((r) => setTimeout(r, 120));
  }
  if (SMOKE_VIEW === "approvals") {
    await win.webContents.executeJavaScript(`
      (() => {
        document.querySelector('[data-testid="nav-settings"]')?.click();
        setTimeout(() => {
          const btn = Array.from(document.querySelectorAll('.settings-nav button')).find((el) => el.textContent?.includes('授权'));
          btn?.click();
        }, 50);
      })()
    `);
    await new Promise((r) => setTimeout(r, 250));
  } else if (SMOKE_VIEW === "settings-mcp") {
    await win.webContents.executeJavaScript(`
      (() => {
        document.querySelector('[data-testid="nav-settings"]')?.click();
        setTimeout(() => {
          const btn = Array.from(document.querySelectorAll('.settings-nav button')).find((el) => el.textContent?.includes('MCP'));
          btn?.click();
        }, 50);
      })()
    `);
    await new Promise((r) => setTimeout(r, 250));
  } else if (SMOKE_VIEW === "settings-models") {
    await win.webContents.executeJavaScript(`
      (() => {
        document.querySelector('[data-testid="nav-settings"]')?.click();
      })()
    `);
    await new Promise((r) => setTimeout(r, 250));
  }

  if (process.argv.includes("--smoke-multi-window")) {
    probe.routing = await require("./smoke-routing.cjs")(win, createMainWindow, sendBrowserCommand, browserRoutes);
  }
  if (SCREENSHOT_PATH) {
    const img = await win.webContents.capturePage();
    await fsp.mkdir(path.dirname(path.resolve(SCREENSHOT_PATH)), { recursive: true });
    await fsp.writeFile(path.resolve(SCREENSHOT_PATH), img.toPNG());
  }

  const ok =
    probe.hasBridge &&
    !probe.hasNodeLeak &&
    Boolean(probe.sessionId) &&
    probe.presetsCount > 0 &&
    probe.hasComposer &&
    probe.hasThreadSwitcher &&
    probe.hasTitlebar &&
    consoleErrors.length === 0;

  process.stdout.write(
    JSON.stringify({ status: ok ? "QLING_DESKTOP_SMOKE_OK" : "QLING_DESKTOP_SMOKE_FAILED", probe, perfBaseline, consoleErrors }, null, 2) + "\n"
  );
  hostBridge.stop();
  app.exit(ok ? 0 : 1);
}

app.whenReady().then(async () => {
  setupSecurityGuards();
  setupIpcHandlers();
  Menu.setApplicationMenu(null);

  try {
    await hostBridge.start();
    hostReadyMs = Date.now() - BOOT_STARTED_AT;
  } catch (err) {
    console.error("[qling-desktop] Failed to boot Node Desktop Host:", err);
    if (SMOKE_MODE) {
      app.exit(1);
      return;
    }
  }

  if (hostBridge.child) await configureBrowserProxy();
  const win = createMainWindow();
  setupTray();

  if (!SMOKE_MODE) {
    try {
      globalShortcut.register("CommandOrControl+Alt+Q", () => openOrFocusQuickAsk());
    } catch {
      // ignore shortcut conflict
    }
  } else {
    void runSmokeCheck(win).catch((err) => {
      console.error("QLING_DESKTOP_SMOKE_FAILED:", err);
      hostBridge.stop();
      app.exit(1);
    });
  }
});

app.on("before-quit", () => {
  isQuitting = true;
  globalShortcut.unregisterAll();
  hostBridge.stop();
  if (SMOKE_TEMP_STATE_DIR && INITIAL_STATE_DIR === path.resolve(SMOKE_TEMP_STATE_DIR)) {
    try { fs.rmSync(SMOKE_TEMP_STATE_DIR, { recursive: true, force: true }); } catch {}
  }
});

app.on("will-quit", (event) => {
  if (!pendingWindowSave) return;
  event.preventDefault();
  void pendingWindowSave.then(() => app.quit());
});

app.on("window-all-closed", () => {
  if (SMOKE_MODE || isQuitting || process.platform !== "darwin") {
    hostBridge.stop();
    app.quit();
  }
});
