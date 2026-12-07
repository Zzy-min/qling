#!/usr/bin/env node
/**
 * Static ABI & dependency isolation gate for Qling SDK subpath exports.
 * Ensures every subpath export (excluding "." and "./package.json") exists as
 * both compiled JS and `.d.ts`, and never transitively imports native ABI,
 * browser automation, UI, or OTel packages.
 */
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const defaultRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

export const BANNED_SDK_PACKAGES = new Set([
  "better-sqlite3",
  "sqlite3",
  "@ast-grep/napi",
  "playwright",
  "playwright-core",
  "electron",
  "node-pty",
  "react",
  "react-dom",
  "motion",
]);

export function isBannedSdkPackage(pkgName) {
  if (BANNED_SDK_PACKAGES.has(pkgName)) return true;
  if (pkgName.startsWith("@ast-grep/")) return true;
  if (pkgName.startsWith("@opentelemetry/")) return true;
  return false;
}

const STATIC_SPEC_RE =
  /(?:^|\n)\s*(?:import|export)\s+(?:[^;\n]*?\s+from\s+)?['"]([^'"]+)['"]/g;
const DYNAMIC_LITERAL_SPEC_RE = /import\(\s*['"]([^'"]+)['"]\s*\)/g;

function normalizePackageName(spec) {
  if (spec.startsWith("@")) {
    const parts = spec.split("/");
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : spec;
  }
  return spec.split("/")[0];
}

function resolveRelativeJs(fromFile, spec) {
  const base = resolve(dirname(fromFile), spec);
  const candidates = [
    base,
    base.endsWith(".js") ? base : `${base}.js`,
    join(base, "index.js"),
  ];
  for (const cand of candidates) {
    if (existsSync(cand)) return cand;
  }
  return null;
}

async function traceCompiledSubpath(root, entryFile) {
  const visited = new Set();
  const externalPackages = new Set();
  const violations = [];
  const parent = new Map([[entryFile, null]]);
  const stack = [entryFile];

  while (stack.length > 0) {
    const current = stack.pop();
    if (visited.has(current)) continue;
    visited.add(current);

    const source = await readFile(current, "utf8");
    const specs = [];
    for (const re of [STATIC_SPEC_RE, DYNAMIC_LITERAL_SPEC_RE]) {
      re.lastIndex = 0;
      let match;
      while ((match = re.exec(source)) !== null) {
        specs.push(match[1]);
      }
    }

    for (const spec of specs) {
      if (spec.startsWith(".")) {
        const target = resolveRelativeJs(current, spec);
        if (!target) {
          violations.push(
            `missing relative module "${spec}" imported from ${relative(root, current).replace(/\\/g, "/")}`
          );
          continue;
        }
        if (!visited.has(target)) {
          parent.set(target, current);
          stack.push(target);
        }
      } else if (!isBuiltin(spec)) {
        const pkgName = normalizePackageName(spec);
        externalPackages.add(pkgName);
        if (isBannedSdkPackage(pkgName)) {
          const chain = [];
          let cursor = current;
          while (cursor) {
            chain.push(relative(root, cursor).replace(/\\/g, "/"));
            cursor = parent.get(cursor) ?? null;
          }
          violations.push(
            `banned package "${pkgName}" reachable via ${chain.reverse().join(" -> ")}`
          );
        }
      }
    }
  }

  return {
    localFiles: [...visited].sort(),
    externalPackages: [...externalPackages].sort(),
    violations,
  };
}

export async function validateSdkExports(root = defaultRoot) {
  const errors = [];
  const pkgPath = join(root, "package.json");
  const pkg = JSON.parse(await readFile(pkgPath, "utf8"));
  const exportsMap = pkg.exports ?? {};
  const subpathKeys = Object.keys(exportsMap).filter(
    (key) => key.startsWith("./") && key !== "./package.json"
  );

  if (subpathKeys.length === 0) {
    errors.push("package.json exports declares no subpath exports");
    return { errors, subpaths: {}, allLocalFiles: [], allExternalPackages: [] };
  }

  const subpaths = {};
  const allLocalFiles = new Set();
  const allExternalPackages = new Set();

  for (const key of subpathKeys) {
    const entry = exportsMap[key];
    const importRel =
      typeof entry === "string"
        ? entry
        : entry?.import ?? entry?.default ?? null;
    const typesRel = typeof entry === "object" && entry !== null ? entry.types ?? null : null;

    if (!importRel) {
      errors.push(`subpath "${key}" is missing an "import" or "default" target`);
      continue;
    }
    const importAbs = resolve(root, importRel);
    if (!existsSync(importAbs)) {
      errors.push(`subpath "${key}" missing compiled JS target: ${importRel}`);
      continue;
    }

    if (!typesRel) {
      errors.push(`subpath "${key}" is missing a "types" target`);
    } else if (!existsSync(resolve(root, typesRel))) {
      errors.push(`subpath "${key}" missing declaration target: ${typesRel}`);
    }

    const trace = await traceCompiledSubpath(root, importAbs);
    for (const v of trace.violations) {
      errors.push(`subpath "${key}": ${v}`);
    }
    for (const f of trace.localFiles) allLocalFiles.add(f);
    for (const ext of trace.externalPackages) allExternalPackages.add(ext);

    subpaths[key] = {
      importRel,
      typesRel,
      localFileCount: trace.localFiles.length,
      externalPackages: trace.externalPackages,
    };
  }

  return {
    errors,
    subpaths,
    allLocalFiles: [...allLocalFiles].sort(),
    allExternalPackages: [...allExternalPackages].sort(),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await validateSdkExports(defaultRoot);
  if (result.errors.length > 0) {
    console.error("validate-sdk-exports FAILED:");
    for (const err of result.errors) console.error(" -", err);
    process.exit(1);
  }
  const keys = Object.keys(result.subpaths);
  console.log(
    `validate-sdk-exports OK: ${keys.length} subpaths (${keys.join(", ")}), ${result.allLocalFiles.length} local files, external deps=[${result.allExternalPackages.join(", ")}]`
  );
}
