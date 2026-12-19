import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

import { DesktopSessionSupervisor } from "../../dist/desktop/session-supervisor.js";

test("desktop host: browser proxy is lazy, stable, and stopped on shutdown", async () => {
  const dir = await mkdtemp(join(tmpdir(), "qling-browser-proxy-host-"));
  const supervisor = new DesktopSessionSupervisor({
    workspaceDir: dir,
    stateDir: dir,
    onPushEvent: () => {},
  });
  try {
    const configs = await Promise.all([
      supervisor.dispatch("browser.proxyConfig"),
      supervisor.dispatch("browser.proxyConfig"),
      supervisor.dispatch("browser.proxyConfig"),
    ]);
    assert.match(configs[0].proxyUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.ok(configs.every((config) => config.proxyUrl === configs[0].proxyUrl));
    const second = await supervisor.dispatch("browser.proxyConfig");
    assert.equal(second.proxyUrl, configs[0].proxyUrl);

    const local = await supervisor.dispatch("browser.authorize", { url: "about:blank" });
    assert.equal(local.allowed, true);
    const file = await supervisor.dispatch("browser.authorize", { url: "file:///etc/passwd" });
    assert.equal(file.allowed, false);
  } finally {
    await supervisor.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

function loadElectronMain() {
  const file = fileURLToPath(new URL("../../desktop/electron/main.cjs", import.meta.url));
  const require = createRequire(file);
  let beforeRequest;
  const proxyCalls = [];
  const browserSession = {
    getUserAgent: () => "Mozilla/5.0 Electron/40.0.0",
    setUserAgent: () => {},
    setPermissionRequestHandler: () => {},
    setProxy: async (options) => { proxyCalls.push(options); },
    webRequest: {
      onBeforeRequest: (handler) => { beforeRequest = handler; },
    },
  };
  const electron = {
    app: {
      setName() {},
      setAppUserModelId() {},
      getPath: () => "fake",
      requestSingleInstanceLock: () => true,
      on() {},
      whenReady: () => new Promise(() => {}),
    },
    BrowserWindow: {},
    Menu: {},
    Tray: {},
    dialog: {},
    globalShortcut: {},
    ipcMain: { handle() {} },
    nativeImage: {},
    shell: {},
    session: {
      defaultSession: { setPermissionRequestHandler() {} },
      fromPartition: () => browserSession,
    },
    webContents: {},
  };
  const api = runInNewContext(
    readFileSync(file, "utf8") +
      "\n;({ setupSecurityGuards, configureBrowserProxy, hostBridge, setProxyReady: value => { browserProxyReady = value; } });",
    {
      require: (name) => name === "electron" ? electron : require(name),
      __dirname: dirname(file),
      process,
      URL,
      Buffer,
      setTimeout,
      clearTimeout,
      console: { log() {}, error() {}, warn() {} },
    },
  );
  return {
    api,
    proxyCalls,
    request: (url) => new Promise((resolve) => beforeRequest({ url }, resolve)),
  };
}

test("electron main: webRequest uses full-URL authorization and fails closed", async () => {
  const { api, proxyCalls, request } = loadElectronMain();
  api.hostBridge.child = { pid: 1 };
  api.hostBridge.rpc = async (method, params) => {
    if (method === "browser.proxyConfig") return { proxyUrl: "http://127.0.0.1:45678" };
    if (method === "browser.authorize") {
      return { allowed: String(params.url).includes("allowed.example") };
    }
    throw new Error(`unexpected RPC ${method}`);
  };
  api.setupSecurityGuards();
  assert.equal(await api.configureBrowserProxy(), true);
  assert.equal(proxyCalls.length, 1);
  assert.equal(proxyCalls[0].proxyRules, "http://127.0.0.1:45678");
  assert.equal(proxyCalls[0].proxyBypassRules, "<-loopback>");

  assert.equal((await request("https://allowed.example/path")).cancel, false);
  assert.equal((await request("https://denied.example/path")).cancel, true);

  api.setProxyReady(false);
  assert.equal((await request("about:blank")).cancel, false);
  assert.equal((await request("https://allowed.example/path")).cancel, true);

  api.hostBridge.rpc = async () => ({ proxyUrl: "http://example.com:1234" });
  assert.equal(await api.configureBrowserProxy(), false);
  assert.equal((await request("https://allowed.example/path")).cancel, true);
});
