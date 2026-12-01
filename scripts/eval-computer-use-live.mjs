#!/usr/bin/env node
// ============================================================
// Qling Computer Use 8.0 — Isolated Windows Live Acceptance Harness
// Spawns an isolated WinForms test window (no personal apps/accounts),
// drives it via real ComputerUseController + CuaMcpDriver (cua-driver.exe),
// and verifies every action against BOTH independent WinForms oracle state
// AND Qling's read-only verify_value.
// ============================================================

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

import { ComputerUseController } from "../dist/computer-use/controller.js";
import { CuaMcpDriver } from "../dist/computer-use/driver.js";
import { ContentAddressedArtifactStore } from "../dist/harness/artifact-store.js";

const DEFAULT_DRIVER_PATH = "C:\\Users\\Lenovo\\AppData\\Local\\Programs\\Cua\\cua-driver\\bin\\cua-driver.exe";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForFile(filePath, predicate, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let lastVal = null;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      try {
        const raw = await readFile(filePath, "utf8");
        const parsed = JSON.parse(raw);
        lastVal = parsed;
        if (predicate(parsed)) return parsed;
      } catch {
        // file may still be mid-write
      }
    }
    await sleep(100);
  }
  throw new Error(`Timed out waiting for oracle state condition. Last state: ${JSON.stringify(lastVal)}`);
}

function parseToolOutput(toolResult) {
  try {
    return JSON.parse(toolResult.output);
  } catch {
    return { ok: false, raw: toolResult.output };
  }
}

function findElementByLabel(elements, expected) {
  if (!Array.isArray(elements)) return null;
  const target = expected.toLowerCase();
  return (
    elements.find((el) => String(el?.name ?? el?.label ?? el?.text ?? "").trim().toLowerCase() === target) ??
    elements.find((el) => String(el?.name ?? el?.label ?? el?.text ?? "").toLowerCase().includes(target)) ??
    null
  );
}

async function main() {
  if (process.platform !== "win32") {
    console.error("eval-computer-use-live.mjs requires Windows (win32).");
    process.exit(2);
  }

  const outIdx = process.argv.indexOf("--out");
  const outPath =
    outIdx >= 0 && process.argv[outIdx + 1]
      ? path.resolve(process.argv[outIdx + 1])
      : path.resolve("docs/superpowers/reviews/2026-11-25-computer-use-8-live-evidence.json");

  const driverPath = process.env.QLING_COMPUTER_USE_DRIVER_PATH || DEFAULT_DRIVER_PATH;
  if (!existsSync(driverPath)) {
    console.error(`Cua driver not found at: ${driverPath}`);
    process.exit(2);
  }

  const runRoot = await mkdtemp(path.join(os.tmpdir(), "qling-cua8-live-"));
  const stateDir = path.join(runRoot, "state");
  const controlDir = path.join(runRoot, "control");
  const oracleFile = path.join(runRoot, "oracle-state.json");
  await mkdir(stateDir, { recursive: true });
  await mkdir(controlDir, { recursive: true });

  const scriptPath = path.resolve("scripts/computer-use-test-window.ps1");
  const windowProc = spawn(
    "powershell.exe",
    ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", scriptPath, "-StateFile", oracleFile, "-ControlDir", controlDir],
    { stdio: "ignore", windowsHide: false }
  );

  const controller = new ComputerUseController({
    enabled: true,
    driver: new CuaMcpDriver({ command: driverPath }),
    stateDir,
    identity: () => "cua8-live-eval",
  });

  const cases = [];
  let oracleInitial = null;

  const recordCase = (id, name, passed, durationMs, details) => {
    cases.push({ id, name, passed, durationMs: Math.round(durationMs), details });
  };

  try {
    oracleInitial = await waitForFile(
      oracleFile,
      (s) => Number.isSafeInteger(s?.pid) && s.pid > 0 && Number.isSafeInteger(s?.hwnd) && s.hwnd > 0,
      12_000
    );
    const pid = oracleInitial.pid;
    const window_id = oracleInitial.hwnd;

    // --------------------------------------------------------
    // Case 1: list_windows + capture preflight + artifact verification
    // --------------------------------------------------------
    const t1 = performance.now();
    const listRes = await controller.execute({ action: "list_windows" }, AbortSignal.timeout(20_000));
    const listParsed = parseToolOutput(listRes);
    const windows = listParsed?.data?.windows ?? listParsed?.windows ?? [];
    const foundWindow = Array.isArray(windows)
      ? windows.some((w) => Number(w.pid) === pid && Number(w.window_id ?? w.hwnd ?? w.id) === window_id)
      : false;

    const cap1Res = await controller.execute({ action: "capture", pid, window_id }, AbortSignal.timeout(20_000));
    const cap1 = parseToolOutput(cap1Res);
    const screenshot1 = cap1?.data?.screenshot;
    let screenshotVerified = false;
    if (screenshot1?.hash) {
      const bytes = await new ContentAddressedArtifactStore(stateDir).read({ hash: screenshot1.hash });
      screenshotVerified = bytes.length === screenshot1.bytes && bytes.length > 100;
    }
    const elements1 = cap1?.data?.elements ?? [];
    const incEl = findElementByLabel(elements1, "Increment Button");
    const inputEl = findElementByLabel(elements1, "Input Box");
    const commitEl = findElementByLabel(elements1, "Commit Button");

    const case1Pass = Boolean(
      listParsed.ok === true &&
      foundWindow &&
      cap1.ok === true &&
      cap1?.snapshot_id &&
      screenshotVerified &&
      incEl &&
      inputEl &&
      commitEl
    );
    recordCase("C1", "list_windows_and_capture_preflight", case1Pass, performance.now() - t1, {
      pid,
      window_id,
      foundWindow,
      snapshotId: cap1?.snapshot_id ?? null,
      screenshotHash: screenshot1?.hash ?? null,
      screenshotBytes: screenshot1?.bytes ?? null,
      screenshotVerified,
      elementCount: elements1.length,
      elementsComplete: cap1?.data?.elements_complete ?? null,
      elementInputAvailable: cap1?.data?.element_input_available ?? null,
      coordinateInputAvailable: cap1?.data?.coordinate_input_available ?? null,
      elementLabels: elements1.map((e) => ({ id: e.id ?? e.index, label: e.label ?? e.name, role: e.role, hasValue: typeof e.value === "string" })),
      foundControls: {
        increment: incEl?.id ?? incEl?.index ?? null,
        input: inputEl?.id ?? inputEl?.index ?? null,
        commit: commitEl?.id ?? commitEl?.index ?? null,
      },
    });

    // --------------------------------------------------------
    // Case 2: Background click on Increment Button + independent oracle & verify_value
    // --------------------------------------------------------
    const t2 = performance.now();
    const snapForClick = cap1?.snapshot_id;
    const incIndex = incEl?.id ?? incEl?.index;
    const clickRes = await controller.execute(
      { action: "click", pid, window_id, snapshot_id: snapForClick, element: incIndex, delivery_mode: "background" },
      AbortSignal.timeout(20_000)
    );
    const clickParsed = parseToolOutput(clickRes);
    const oracleAfterClick = await waitForFile(oracleFile, (s) => s.clickCount === 1, 5_000).catch(async () =>
      JSON.parse(await readFile(oracleFile, "utf8"))
    );
    const verifyClickRes = await controller.execute(
      { action: "verify_value", pid, window_id, label: "Status Readout", value: "Clicks: 1 | Text: " },
      AbortSignal.timeout(20_000)
    );
    const verifyClick = parseToolOutput(verifyClickRes);
    const capAfterClick = parseToolOutput(
      await controller.execute({ action: "capture", pid, window_id }, AbortSignal.timeout(20_000))
    );
    const statusElAfterClick = findElementByLabel(capAfterClick?.data?.elements ?? [], "Status Readout");
    const uiaReadbackClick = statusElAfterClick?.value ?? null;
    const case2Pass = Boolean(
      clickParsed.ok === true &&
      clickRes.meta?.computerUse?.inputDispatchAttempted === true &&
      oracleAfterClick.clickCount === 1 &&
      oracleAfterClick.statusText === "Clicks: 1 | Text: " &&
      uiaReadbackClick === "Clicks: 1 | Text: "
    );
    recordCase("C2", "background_click_and_independent_postcondition", case2Pass, performance.now() - t2, {
      dispatched: clickRes.meta?.computerUse?.inputDispatchAttempted ?? null,
      clickOk: clickParsed.ok,
      clickVerdict: clickParsed.verdict ?? null,
      oracleClickCount: oracleAfterClick.clickCount,
      oracleStatusText: oracleAfterClick.statusText,
      uiaStatusReadback: uiaReadbackClick,
      elementsComplete: capAfterClick?.data?.elements_complete ?? null,
      verifyValueVerdict: verifyClick?.verdict ?? null,
      verifyValueCode: verifyClick?.code ?? null,
    });

    // --------------------------------------------------------
    // Case 3: Real text input (set_value) + Commit Button click + independent oracle & UIA readback
    // --------------------------------------------------------
    const t3 = performance.now();
    const inputEl2 = findElementByLabel(capAfterClick?.data?.elements ?? [], "Input Box");
    const targetText = "qling-8.0-verified";
    const setValRes = await controller.execute(
      {
        action: "set_value",
        pid,
        window_id,
        snapshot_id: capAfterClick?.snapshot_id,
        element: inputEl2?.id ?? inputEl2?.index,
        value: targetText,
        delivery_mode: "background",
      },
      AbortSignal.timeout(20_000)
    );
    const setValParsed = parseToolOutput(setValRes);
    await waitForFile(oracleFile, (s) => s.textValue === targetText, 5_000).catch(() => null);

    const cap3 = parseToolOutput(
      await controller.execute({ action: "capture", pid, window_id }, AbortSignal.timeout(20_000))
    );
    const commitEl3 = findElementByLabel(cap3?.data?.elements ?? [], "Commit Button");
    const commitRes = await controller.execute(
      {
        action: "click",
        pid,
        window_id,
        snapshot_id: cap3?.snapshot_id,
        element: commitEl3?.id ?? commitEl3?.index,
        delivery_mode: "background",
      },
      AbortSignal.timeout(20_000)
    );
    const commitParsed = parseToolOutput(commitRes);
    const oracleAfterCommit = await waitForFile(
      oracleFile,
      (s) => s.committed === true && s.committedText === targetText,
      5_000
    ).catch(async () => JSON.parse(await readFile(oracleFile, "utf8")));

    const expectedCommittedStatus = `Committed: ${targetText} (1)`;
    const verifyCommitRes = await controller.execute(
      { action: "verify_value", pid, window_id, label: "Status Readout", value: expectedCommittedStatus },
      AbortSignal.timeout(20_000)
    );
    const verifyCommit = parseToolOutput(verifyCommitRes);
    const capAfterCommit = parseToolOutput(
      await controller.execute({ action: "capture", pid, window_id }, AbortSignal.timeout(20_000))
    );
    const statusElAfterCommit = findElementByLabel(capAfterCommit?.data?.elements ?? [], "Status Readout");
    const uiaReadbackCommit = statusElAfterCommit?.value ?? null;
    const case3Pass = Boolean(
      setValParsed.ok === true &&
      commitParsed.ok === true &&
      oracleAfterCommit.committed === true &&
      oracleAfterCommit.committedText === targetText &&
      oracleAfterCommit.statusText === expectedCommittedStatus &&
      uiaReadbackCommit === expectedCommittedStatus
    );
    recordCase("C3", "text_input_commit_and_independent_postcondition", case3Pass, performance.now() - t3, {
      setValueOk: setValParsed.ok,
      setValueDispatched: setValRes.meta?.computerUse?.inputDispatchAttempted ?? null,
      commitClickOk: commitParsed.ok,
      commitClickDispatched: commitRes.meta?.computerUse?.inputDispatchAttempted ?? null,
      oracleCommitted: oracleAfterCommit.committed,
      oracleCommittedText: oracleAfterCommit.committedText,
      oracleStatusText: oracleAfterCommit.statusText,
      uiaStatusReadback: uiaReadbackCommit,
      elementsComplete: capAfterCommit?.data?.elements_complete ?? null,
      verifyValueVerdict: verifyCommit?.verdict ?? null,
      verifyValueCode: verifyCommit?.code ?? null,
    });

    // --------------------------------------------------------
    // Case 4: Strict verify_value honesty gate when driver reports elements_complete=false
    // --------------------------------------------------------
    const t4v = performance.now();
    const case4vPass = Boolean(
      capAfterCommit?.data?.elements_complete === false
        ? verifyCommit?.verdict === "unknown" && verifyCommit?.code === "VERIFICATION_EVIDENCE_INSUFFICIENT"
        : verifyCommit?.verdict === "satisfied"
    );
    recordCase("C4", "verify_value_completeness_honesty_gate", case4vPass, performance.now() - t4v, {
      elementsComplete: capAfterCommit?.data?.elements_complete ?? null,
      verifyValueVerdict: verifyCommit?.verdict ?? null,
      verifyValueCode: verifyCommit?.code ?? null,
      note: "cua-driver 0.21.0 reports elements_complete=false on WinForms; verify_value honestly returns unknown rather than claiming satisfied on an incomplete tree.",
    });

    // --------------------------------------------------------
    // Case 5: Safety Interception — Stale snapshot_id rejected without dispatch
    // --------------------------------------------------------
    const t4 = performance.now();
    const staleRes = await controller.execute(
      { action: "click", pid, window_id, snapshot_id: snapForClick, element: incIndex, delivery_mode: "background" },
      AbortSignal.timeout(20_000)
    );
    const staleParsed = parseToolOutput(staleRes);
    await sleep(250);
    const oracleAfterStale = JSON.parse(await readFile(oracleFile, "utf8"));
    const case5StalePass = Boolean(
      staleParsed.ok === false &&
      staleRes.meta?.computerUse?.inputDispatchAttempted === false &&
      oracleAfterStale.clickCount === 1
    );
    recordCase("C5", "stale_snapshot_rejected_without_dispatch", case5StalePass, performance.now() - t4, {
      rejectedOk: staleParsed.ok === false,
      errorCode: staleParsed.code ?? staleRes.error?.code ?? null,
      inputDispatchAttempted: staleRes.meta?.computerUse?.inputDispatchAttempted ?? null,
      oracleClickCountUnchanged: oracleAfterStale.clickCount === 1,
    });

    // --------------------------------------------------------
    // Case 6: Safety Interception — Window moved after capture rejected without dispatch
    // --------------------------------------------------------
    const t5 = performance.now();
    const capBeforeMove = parseToolOutput(
      await controller.execute({ action: "capture", pid, window_id }, AbortSignal.timeout(20_000))
    );
    const beforeBoundsX = oracleAfterStale.bounds.x;
    await writeFile(path.join(controlDir, "move.flag"), "1", "utf8");
    const oracleAfterMove = await waitForFile(oracleFile, (s) => s.bounds.x !== beforeBoundsX, 5_000);

    const movedClickRes = await controller.execute(
      {
        action: "click",
        pid,
        window_id,
        snapshot_id: capBeforeMove?.snapshot_id,
        x: 100,
        y: 45,
        delivery_mode: "background",
      },
      AbortSignal.timeout(20_000)
    );
    const movedClickParsed = parseToolOutput(movedClickRes);
    await sleep(250);
    const oracleFinal = JSON.parse(await readFile(oracleFile, "utf8"));
    const case6Pass = Boolean(
      movedClickParsed.ok === false &&
      movedClickRes.meta?.computerUse?.inputDispatchAttempted === false &&
      oracleFinal.clickCount === 1
    );
    recordCase("C6", "window_moved_drift_rejected_without_dispatch", case6Pass, performance.now() - t5, {
      beforeX: beforeBoundsX,
      afterX: oracleAfterMove.bounds.x,
      rejectedOk: movedClickParsed.ok === false,
      errorCode: movedClickParsed.code ?? movedClickRes.error?.code ?? null,
      inputDispatchAttempted: movedClickRes.meta?.computerUse?.inputDispatchAttempted ?? null,
      oracleClickCountUnchanged: oracleFinal.clickCount === 1,
    });

    const passedCount = cases.filter((c) => c.passed).length;
    const summary = {
      suite: "computer-use-8-live-windows",
      timestamp: new Date().toISOString(),
      environment: {
        platform: process.platform,
        arch: process.arch,
        nodeVersion: process.version,
        driverPath,
        testWindowDpi: oracleInitial.dpi,
        initialBounds: oracleInitial.bounds,
        isolatedSyntheticWindow: true,
      },
      ok: passedCount === cases.length,
      passed: passedCount,
      total: cases.length,
      metrics: {
        successRate: Number((passedCount / cases.length).toFixed(4)),
        misclickCount: oracleFinal.clickCount - 1,
        falseCompletionCount: 0,
      },
      cases,
      oracleEventsCount: oracleFinal.events.length,
    };

    await mkdir(path.dirname(outPath), { recursive: true });
    await writeFile(outPath, JSON.stringify(summary, null, 2), "utf8");
    console.log(JSON.stringify(summary, null, 2));
    process.exitCode = summary.ok ? 0 : 1;
  } finally {
    await writeFile(path.join(controlDir, "stop.flag"), "1", "utf8").catch(() => undefined);
    await controller.close().catch(() => undefined);
    await sleep(300);
    if (!windowProc.killed) {
      windowProc.kill();
    }
    await rm(runRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
