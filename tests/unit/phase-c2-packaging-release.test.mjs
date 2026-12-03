import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";

describe("Phase C.2 Windows Desktop + CLI Unified Installer & Release Pipeline", () => {
  it("1. desktop/electron-builder.json bundles CLI extraResources, non-admin NSIS, and Artifact Signing config", async () => {
    const cfg = JSON.parse(await fs.readFile(path.resolve("desktop/electron-builder.json"), "utf8"));
    assert.equal(cfg.appId, "com.qling.desktop");
    assert.equal(cfg.nsis.perMachine, false);
    assert.equal(cfg.nsis.include, "build/installer.nsh");
    assert.ok(Array.isArray(cfg.extraResources) && cfg.extraResources.some((r) => r.to === "cli"));
    assert.equal(cfg.artifactSigning.provider, "microsoft-artifact-signing");
    assert.equal(cfg.artifactSigning.requiresFullDistinguishedName, true);
  });

  it("2. desktop/build/installer.nsh registers HKCU PATH and broadcasts WM_SETTINGCHANGE", async () => {
    const nsh = await fs.readFile(path.resolve("desktop/build/installer.nsh"), "utf8");
    assert.ok(nsh.includes('HKCU "Environment" "Path"'));
    assert.ok(nsh.includes("WM_SETTINGCHANGE"));
    assert.ok(nsh.includes("customInstall"));
    assert.ok(nsh.includes("customUnInstall"));
  });

  it("3. .github/workflows/release-v2-desktop-cli.yml aligns v2 tags, Artifact Signing secrets, and WinGet release", async () => {
    const wf = await fs.readFile(path.resolve(".github/workflows/release-v2-desktop-cli.yml"), "utf8");
    assert.ok(wf.includes("AZURE_SIGN_ENDPOINT"));
    assert.ok(wf.includes("electron-builder"));
    assert.ok(wf.includes("vedantmgoyal9/winget-releaser@latest"));
    assert.ok(wf.includes("build:portable-win"));
  });
});
