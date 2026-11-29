import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import { runBrowserAct } from "../../dist/tools/browser-act.js";
import { resetBrowserSessionPool } from "../../dist/tools/browser-act-session.js";

const TEST_HTML = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>Qling Browser Act V2 Sandbox</title></head>
<body style="height: 2400px;">
  <h1>Task Workbench</h1>
  <input id="title" aria-label="Task Title" placeholder="Enter title" />
  <select id="prio" aria-label="Priority">
    <option value="low">Low</option>
    <option value="high">High</option>
  </select>
  <button id="add" type="button">Add Task</button>
  <button id="err" type="button">Trigger Error</button>
  <div id="out">empty</div>
  <script>
    document.getElementById("add").addEventListener("click", () => {
      const t = document.getElementById("title").value;
      const p = document.getElementById("prio").value;
      document.getElementById("out").textContent = t + ":" + p;
    });
    document.getElementById("err").addEventListener("click", () => {
      console.error("simulated_console_boom");
    });
  </script>
</body>
</html>`;

function startLocalServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(TEST_HTML);
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}/` });
    });
  });
}

test("browser_act v2: semantic snapshot -> ref targeting -> stale ref -> scroll/resize/tabs/console/screenshot", async () => {
  const prevAct = process.env.QLING_BROWSER_ACT;
  const prevPrefixes = process.env.QLING_GUARD_NETWORK_URL_FETCH_ALLOWED_URL_PREFIXES;
  const prevDenyPrivate = process.env.QLING_GUARD_NETWORK_URL_FETCH_DENY_PRIVATE_IPS;
  process.env.QLING_BROWSER_ACT = "1";
  process.env.QLING_GUARD_NETWORK_URL_FETCH_ALLOWED_URL_PREFIXES = JSON.stringify(["http://127.0.0.1:"]);
  process.env.QLING_GUARD_NETWORK_URL_FETCH_DENY_PRIVATE_IPS = "false";
  resetBrowserSessionPool();

  const { server, url } = await startLocalServer();
  const session = "v2_e2e";

  try {
    // 1. goto
    const gotoRes = await runBrowserAct({ action: "goto", session, url });
    assert.ok(!gotoRes.is_error, gotoRes.output);
    assert.match(gotoRes.output, /Qling Browser Act V2 Sandbox/);

    // 2. snapshot -> parse snapshot_id and refs
    const snapRes = await runBrowserAct({ action: "snapshot", session });
    assert.ok(!snapRes.is_error, snapRes.output);
    const snapIdMatch = snapRes.output.match(/snapshot_id:\s*(\S+)/);
    assert.ok(snapIdMatch, `missing snapshot_id in:\n${snapRes.output}`);
    const snapshotId = snapIdMatch[1];

    const titleRef = snapRes.output.match(/\[ref=(e\d+)\]\s+textbox\s+"Task Title"/)?.[1];
    const prioRef = snapRes.output.match(/\[ref=(e\d+)\]\s+combobox\s+"Priority"/)?.[1];
    const addRef = snapRes.output.match(/\[ref=(e\d+)\]\s+button\s+"Add Task"/)?.[1];
    assert.ok(titleRef && prioRef && addRef, `missing expected refs:\n${snapRes.output}`);

    // 3. type by ref with snapshot_id
    const typeRes = await runBrowserAct({
      action: "type",
      session,
      ref: titleRef,
      snapshot_id: snapshotId,
      text: "Fix browser act",
    });
    assert.ok(!typeRes.is_error, typeRes.output);

    // 4. stale ref after mutating action must be deterministically rejected
    const staleRes = await runBrowserAct({
      action: "click",
      session,
      ref: addRef,
      snapshot_id: snapshotId,
    });
    assert.equal(staleRes.is_error, true);
    assert.equal(staleRes.error?.code, "BROWSER_ACT_STALE_REF");

    // 5. refresh snapshot -> select + click
    const snap2 = await runBrowserAct({ action: "snapshot", session });
    assert.ok(!snap2.is_error, snap2.output);
    const prioRef2 = snap2.output.match(/\[ref=(e\d+)\]\s+combobox\s+"Priority"/)?.[1];
    const selRes = await runBrowserAct({ action: "select", session, ref: prioRef2, value: "high" });
    assert.ok(!selRes.is_error, selRes.output);

    const snap3 = await runBrowserAct({ action: "snapshot", session });
    const addRef3 = snap3.output.match(/\[ref=(e\d+)\]\s+button\s+"Add Task"/)?.[1];
    const clickRes = await runBrowserAct({ action: "click", session, ref: addRef3 });
    assert.ok(!clickRes.is_error, clickRes.output);

    const extRes = await runBrowserAct({ action: "extract", session, selector: "#out" });
    assert.ok(!extRes.is_error, extRes.output);
    assert.match(extRes.output, /Fix browser act:high/);

    // 6. trigger console error and inspect via action=console
    await runBrowserAct({ action: "click", session, selector: "#err" });
    const conRes = await runBrowserAct({ action: "console", session });
    assert.ok(!conRes.is_error, conRes.output);
    assert.match(conRes.output, /simulated_console_boom/);

    // 7. scroll + resize mobile + screenshot artifact
    const scrollRes = await runBrowserAct({ action: "scroll", session, direction: "down", amount: 500 });
    assert.ok(!scrollRes.is_error, scrollRes.output);
    assert.match(scrollRes.output, /scroll:\s*500\//);

    const resizeRes = await runBrowserAct({ action: "resize", session, viewport: "mobile" });
    assert.ok(!resizeRes.is_error, resizeRes.output);
    assert.match(resizeRes.output, /390x844/);

    const shotRes = await runBrowserAct({ action: "screenshot", session });
    assert.ok(!shotRes.is_error, shotRes.output);
    const shotPath = shotRes.output.match(/path:\s*(.+)/)?.[1]?.trim();
    assert.ok(shotPath && fs.existsSync(shotPath), `screenshot artifact should exist: ${shotPath}`);

    // 8. multi-tab lifecycle
    const newTabRes = await runBrowserAct({ action: "new_tab", session, url });
    assert.ok(!newTabRes.is_error, newTabRes.output);
    const tabsRes = await runBrowserAct({ action: "tabs", session });
    assert.match(tabsRes.output, /tabs \(2\)/);
    const swRes = await runBrowserAct({ action: "switch_tab", session, tab_index: 0 });
    assert.ok(!swRes.is_error, swRes.output);
    const closeTabRes = await runBrowserAct({ action: "close_tab", session, tab_index: 1 });
    assert.ok(!closeTabRes.is_error, closeTabRes.output);

    // 9. failure self-correction diagnostics include url + recent_errors + failure_screenshot
    const failRes = await runBrowserAct({
      action: "click",
      session,
      selector: "#does-not-exist",
      timeout_ms: 400,
    });
    assert.equal(failRes.is_error, true);
    assert.match(failRes.output, /url:/);
    assert.match(failRes.output, /simulated_console_boom/);
    assert.match(failRes.output, /failure_screenshot:/);
  } finally {
    await runBrowserAct({ action: "close", session }).catch(() => undefined);
    resetBrowserSessionPool();
    await new Promise((r) => server.close(r));
    if (prevAct === undefined) delete process.env.QLING_BROWSER_ACT; else process.env.QLING_BROWSER_ACT = prevAct;
    if (prevPrefixes === undefined) delete process.env.QLING_GUARD_NETWORK_URL_FETCH_ALLOWED_URL_PREFIXES; else process.env.QLING_GUARD_NETWORK_URL_FETCH_ALLOWED_URL_PREFIXES = prevPrefixes;
    if (prevDenyPrivate === undefined) delete process.env.QLING_GUARD_NETWORK_URL_FETCH_DENY_PRIVATE_IPS; else process.env.QLING_GUARD_NETWORK_URL_FETCH_DENY_PRIVATE_IPS = prevDenyPrivate;
  }
});
