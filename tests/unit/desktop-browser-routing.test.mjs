import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { EventEmitter } from "node:events";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

// Load the real main-process IPC handlers without starting Electron or the agent.
function desktop(io) {
  const file = fileURLToPath(new URL("../../desktop/electron/main.cjs", import.meta.url));
  const require = createRequire(file);
  const handlers = new Map();
  const windows = [];
  const electron = {
    app: { setName() {}, setAppUserModelId() {}, getPath: () => "fake", requestSingleInstanceLock: () => true,
      on() {}, whenReady: () => new Promise(() => {}) },
    BrowserWindow: { getFocusedWindow: () => null,
      fromWebContents: sender => windows.find(w => w.webContents === sender) },
    ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    webContents: { fromId: id => windows.find(w => w.webContents.id === id)?.webContents },
  };
  const api = runInNewContext(readFileSync(file, "utf8") +
    "\nsetupIpcHandlers(); ({ mainWindows, sendBrowserCommand, hostBridge, rendererUrlFor, saveWindowState, loadWindowState })", {
    require: name => name === "electron" ? electron : io && name === "node:fs" ? {} :
      io && name === "node:fs/promises" ? io : require(name),
    __dirname: dirname(file), process, URL, setTimeout, clearTimeout, console,
  });
  const calls = [];
  api.hostBridge.rpc = async (method, params) => { calls.push({ method, params }); };
  function window(id) {
    const events = [];
    const sender = Object.assign(new EventEmitter(), {
      id, isDestroyed: () => false, send: (_, payload) => events.push(payload),
      mainFrame: { frameTreeNodeId: id, url: api.rendererUrlFor("index.html") },
    });
    const win = { webContents: sender, isDestroyed: () => false };
    windows.push(win);
    api.mainWindows.add(win);
    const rpc = (method, params) => handlers.get("qling:rpc")({ sender, senderFrame: sender.mainFrame }, { method, params });
    return { sender, events, rpc };
  }
  return { a: window(1), b: window(2), calls, send: api.sendBrowserCommand, api };
}

test("desktop bounds are cached immediately and saved in close order despite a failed write", async () => {
  const writes = [];
  const { api } = desktop({
    mkdir: async () => {},
    writeFile: async (_, data) => {
      writes.push(JSON.parse(data).width);
      if (writes.length === 1) throw Error("busy");
    },
  });
  const win = width => ({ isDestroyed: () => false, getBounds: () => ({ width, height: 800 }), isMaximized: () => false });
  api.saveWindowState(win(1100));
  const pending = api.saveWindowState(win(1200));
  assert.equal(api.loadWindowState().width, 1200);
  assert.deepEqual(writes, []);
  await pending;
  assert.deepEqual(writes, [1100, 1200]);
});

const click = { type: "browser.command", action: "click", requestId: "r1", timeoutMs: 5000,
  cursor: { schemaVersion: 1, hostId: "host", sequence: 1 } };

test("no attached renderer: do not broadcast a browser action", () => {
  const { a, b, send } = desktop();
  send(click);
  assert.equal([...a.events, ...b.events].filter(e => e.type === "browser.command").length, 0);
});

test("only owner sees parameters, other windows keep their cursor, responses stay bound to request", async () => {
  const { a, b, calls, send } = desktop();
  await a.rpc("browser.attach");
  send(click);
  assert.equal(a.events[0], click);
  assert.equal(b.events[0]?.cursor, click.cursor);
  assert.equal(b.events[0].action, undefined);
  await b.rpc("browser.attach");
  for (const win of [b, a, a]) await win.rpc("browser.commandResult", { requestId: "r1", result: win.sender.id });
  assert.deepEqual(calls.filter(c => c.method === "browser.commandResult").map(c => c.params.result), [1]);
  await a.rpc("browser.detach");
  assert.equal(calls.some(c => c.method === "browser.detach"), false);
  send({ ...click, requestId: "r2" });
  assert.equal(b.events.at(-1).requestId, "r2");
});

test("closing the new owner restores the previous attached renderer without duplicate listeners", async () => {
  const { a, b, send } = desktop();
  await a.rpc("browser.attach");
  await b.rpc("browser.attach");
  await b.rpc("browser.attach");
  assert.equal(b.sender.listenerCount("destroyed"), 1);
  await b.rpc("browser.detach");
  send(click);
  assert.equal(a.events[0], click);
  assert.equal(b.events[0]?.action, undefined);
});
