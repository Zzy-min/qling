import { performance } from "node:perf_hooks";
import { mkdir, mkdtemp } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { ComputerUseController } from "../dist/computer-use/controller.js";
import { CuaMcpDriver } from "../dist/computer-use/driver.js";
import { ContentAddressedArtifactStore } from "../dist/harness/artifact-store.js";

// Read-only native acceptance probe. Run against an explicitly selected test window.
const [pidArg, windowArg, outputDir] = process.argv.slice(2);
const pid = Number(pidArg);
const window_id = Number(windowArg);
const command = process.env.QLING_COMPUTER_USE_DRIVER_PATH;
if (process.platform !== "win32" || !command || !isAbsolute(command) ||
    ![pid, window_id].every(value => Number.isSafeInteger(value) && value > 0) ||
    !outputDir || !isAbsolute(outputDir)) {
  console.error("Windows only: configure QLING_COMPUTER_USE_DRIVER_PATH and pass <pid> <window_id> <absolute evidence directory>");
  process.exitCode = 2;
} else {
  await mkdir(outputDir, { recursive: true });
  const stateDir = await mkdtemp(join(outputDir, "capture-"));
  const controller = new ComputerUseController({ enabled: true, driver: new CuaMcpDriver({ command }), stateDir });
  try {
    const start = performance.now();
    const result = JSON.parse((await controller.execute({ action: "capture", pid, window_id }, AbortSignal.timeout(30000))).output);
    const data = result.data;
    const captureMs = Math.round(performance.now() - start);
    const screenshot = data?.screenshot;
    let verifiedScreenshot;
    let artifactCode;
    if (result.ok === true && screenshot) {
      try {
        const bytes = await new ContentAddressedArtifactStore(stateDir).read({ hash: screenshot.hash });
        if (bytes.length !== screenshot.bytes) throw new Error("Artifact size mismatch");
        verifiedScreenshot = { hash: screenshot.hash, path: screenshot.path, bytes: bytes.length };
      } catch {
        artifactCode = "SCREENSHOT_ARTIFACT_UNVERIFIED";
      }
    }
    const captured = Boolean(verifiedScreenshot);
    console.log(JSON.stringify({
      verdict: captured ? "captured" : "unverified", pid, window_id,
      elapsedMs: captureMs,
      screenshotHash: verifiedScreenshot?.hash ?? null,
      screenshot: verifiedScreenshot ?? null,
      screenshotWidth: data?.screenshot_width ?? null,
      screenshotHeight: data?.screenshot_height ?? null,
      elementCount: data?.elements?.length ?? null,
      coordinateInputAvailable: data?.coordinate_input_available ?? false,
      code: artifactCode ?? result.code ?? null, stateDir,
    }));
    process.exitCode = captured ? 0 : 1;
  } finally {
    await controller.close();
  }
}
