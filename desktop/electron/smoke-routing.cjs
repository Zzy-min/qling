"use strict";

// Smoke-only, two real isolated renderers. Use a read-only command, never a click.
module.exports = async function checkRouting(first, createWindow, send, routes) {
  const second = createWindow();
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Second window load timed out")), 15000);
      second.webContents.once("did-finish-load", () => { clearTimeout(timer); resolve(); });
    });
    const windows = [first, second];
    for (const win of windows) {
      const deadline = Date.now() + 15000;
      while (!await win.webContents.executeJavaScript('Boolean(document.querySelector(\'[data-testid="chat-composer-input"]\'))')) {
        if (Date.now() >= deadline) throw new Error("Workbench did not bootstrap");
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      await win.webContents.executeJavaScript(`(async () => {
        await window.qlingDesktop.rpc("browser.attach");
        window.smokeEvents = [];
        window.qlingDesktop.onEvent(e => {
          if (e.type === "browser.command" || e.type === "browser.cursor") {
            window.smokeEvents.push([e.type, e.action ?? null, e.cursor.sequence]);
          }
        });
      })()`);
    }
    const { cursor } = await first.webContents.executeJavaScript('window.qlingDesktop.rpc("app.bootstrap")');
    const check = async (sequence, owner) => {
      send({ type: "browser.command", requestId: "smoke-" + sequence, action: "tabs",
        params: {}, timestamp: Date.now(), timeoutMs: 5000, cursor: { ...cursor, sequence } });
      const events = await Promise.all(windows.map(win => win.webContents.executeJavaScript("window.smokeEvents.splice(0)")));
      for (const [index, frames] of events.entries()) {
        const expected = index === owner ? ["browser.command", "tabs", sequence] : ["browser.cursor", null, sequence];
        if (JSON.stringify(frames) !== JSON.stringify([expected])) throw new Error("Unexpected IPC delivery: " + JSON.stringify(events));
      }
      const deadline = Date.now() + 4000;
      while (routes.has("smoke-" + sequence)) {
        if (Date.now() >= deadline) throw new Error("No renderer response for " + sequence);
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      return events;
    };
    const before = await check(cursor.sequence + 1, 1);
    await second.webContents.executeJavaScript('window.qlingDesktop.rpc("browser.detach")');
    const after = await check(cursor.sequence + 2, 0);
    return { before, after };
  } finally {
    second.destroy();
  }
};
