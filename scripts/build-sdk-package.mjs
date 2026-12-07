#!/usr/bin/env node
/**
 * Build a standalone zero-native-ABI `@qlingzzy/qling-sdk` package in `dist-sdk/`
 * containing ONLY the validated transitive closure of the 6 pure-TS subpaths and
 * their actual non-builtin runtime dependencies (e.g. `axios`).
 */
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validateSdkExports } from "./validate-sdk-exports.mjs";

const defaultRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

export async function buildSdkPackage(
  root = defaultRoot,
  outDir = join(root, "dist-sdk")
) {
  const validation = await validateSdkExports(root);
  if (validation.errors.length > 0) {
    throw new Error(
      `Cannot build SDK package; validation failed:\n - ${validation.errors.join("\n - ")}`
    );
  }

  const rootPkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const rootDeps = rootPkg.dependencies ?? {};

  const sdkDependencies = {};
  for (const pkgName of validation.allExternalPackages) {
    if (!rootDeps[pkgName]) {
      throw new Error(
        `SDK subpath imports external package "${pkgName}" which is not declared in root package.json dependencies`
      );
    }
    sdkDependencies[pkgName] = rootDeps[pkgName];
  }

  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });

  const distRoot = join(root, "dist");
  let copiedFiles = 0;
  for (const jsAbs of validation.allLocalFiles) {
    const relFromDist = relative(distRoot, jsAbs);
    const destJs = join(outDir, "dist", relFromDist);
    await mkdir(dirname(destJs), { recursive: true });
    await cp(jsAbs, destJs);
    copiedFiles++;

    const stem = jsAbs.slice(0, -3);
    for (const ext of [".d.ts", ".d.ts.map"]) {
      const sibling = `${stem}${ext}`;
      if (existsSync(sibling)) {
        const destSibling = join(outDir, "dist", `${relFromDist.slice(0, -3)}${ext}`);
        await cp(sibling, destSibling);
        copiedFiles++;
      }
    }
  }

  const sdkExports = {
    "./package.json": "./package.json",
  };
  for (const key of Object.keys(validation.subpaths).sort()) {
    sdkExports[key] = rootPkg.exports[key];
  }

  const sdkPkg = {
    name: "@qlingzzy/qling-sdk",
    version: rootPkg.version,
    description:
      "Zero-native-ABI subpath SDK extracted from @qlingzzy/qling (llm, metrics, mcp, mission, guard, channels)",
    type: "module",
    license: rootPkg.license ?? "MIT",
    engines: rootPkg.engines ?? { node: ">=22" },
    exports: sdkExports,
    dependencies: sdkDependencies,
  };

  await writeFile(
    join(outDir, "package.json"),
    `${JSON.stringify(sdkPkg, null, 2)}\n`,
    "utf8"
  );

  const readme = `# @qlingzzy/qling-sdk

Standalone zero-native-ABI subpath SDK built from \`@qlingzzy/qling@${rootPkg.version}\`.

- **Subpaths:** ${Object.keys(validation.subpaths)
    .sort()
    .map((k) => `\`${k}\``)
    .join(", ")}
- **External dependencies:** ${Object.keys(sdkDependencies)
    .map((k) => `\`${k}@${sdkDependencies[k]}\``)
    .join(", ") || "(none)"}
- **Zero native ABI guarantee:** Excludes \`better-sqlite3\`, \`@ast-grep/napi\`, \`playwright\`, \`electron\`, \`react\`, and \`@opentelemetry/*\`.
`;
  await writeFile(join(outDir, "README.md"), readme, "utf8");

  return {
    outDir,
    version: rootPkg.version,
    subpaths: Object.keys(validation.subpaths).sort(),
    dependencies: sdkDependencies,
    copiedFiles,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await buildSdkPackage(defaultRoot);
  console.log(
    `build-sdk-package OK -> ${result.outDir} (@qlingzzy/qling-sdk@${result.version}, ${result.copiedFiles} files, deps=${JSON.stringify(result.dependencies)})`
  );
}
