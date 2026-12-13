// Split a single TypeScript build into version-matched ESM packages, without
// duplicating the runtime (in particular its permission and cancellation state).
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import ts from "typescript";

const here = fileURLToPath(import.meta.url);
const root = dirname(dirname(here));
const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const entries = {
  core: "sdk", dashboard: "dashboard-server", eval: "eval/index",
  channels: "cli/channel-bootstrap", documents: "documents/parser", "computer-use": "computer-use/controller",
};
const name = id => id === "core" ? pkg.name : pkg.name + "-" + id;

function owner(file) {
  if (/^dashboard(?:-server\.|-web\/|\/)/.test(file)) return "dashboard";
  if (/^(eval|documents)\//.test(file)) return file.split("/")[0];
  if (/^computer-use\/(controller|audit-bundle|batch-act|ax-projection)\./.test(file)) return "computer-use";
  if (/^(cli\/channel-bootstrap|sdk\/channels|channels\/(registry|webhook-base|(?:wecom|feishu(?:-ws)?|discord|dingtalk|telegram|slack)-channel))\./.test(file)) return "channels";
  return "core";
}

// Only change actual module specifiers, never prompts, comments or code examples.
function link(source, file, id) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
  const edits = [];
  function visit(node) {
    const dynamic = ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword;
    const spec = dynamic ? node.arguments[0] : ts.isImportTypeNode(node) ? node.argument.literal :
      ts.isImportDeclaration(node) || ts.isExportDeclaration(node) ? node.moduleSpecifier : undefined;
    if (spec && ts.isStringLiteral(spec) && spec.text.startsWith(".")) {
      const target = posix.join(posix.dirname(file), spec.text);
      const other = owner(target);
      if (id !== other) {
        if (id === "core" && file.endsWith(".js") && !dynamic) {
          throw Error("Static core-to-addon dependency: " + file + " -> " + target);
        }
        // Controller/driver interfaces remain available to typed core consumers.
        if (!(file.endsWith(".d.ts") && id === "core" && other === "computer-use")) {
          edits.push([spec.getStart(tree), spec.end, JSON.stringify(name(other) + "/runtime/" + target)]);
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  for (const [start, end, text] of edits.reverse()) source = source.slice(0, start) + text + source.slice(end);
  return source.replace(/\/\/# sourceMappingURL=.*\.d\.ts\.map\s*$/, "");
}

export async function buildModules(dir) {
  const dirs = {};
  for (const [id, entry] of Object.entries(entries)) {
    const folder = dirs[id] = join(dir, id);
    await mkdir(folder);
    const { version, license, engines } = pkg;
    const manifest = {
      name: name(id), version, type: "module", license, engines,
      main: "./dist/" + entry + ".js", types: "./dist/" + entry + ".d.ts",
      exports: { ".": "./dist/" + entry + ".js", "./runtime/*": "./dist/*", "./package.json": "./package.json" },
    };
    if (id === "core") {
      const { "./channels": channels, ...api } = pkg.exports;
      const { motion, react, "react-dom": reactDom, ...dependencies } = pkg.dependencies;
      Object.assign(manifest.exports, api);
      Object.assign(manifest, { bin: pkg.bin, dependencies, peerDependencies: pkg.peerDependencies,
        peerDependenciesMeta: pkg.peerDependenciesMeta });
      await cp(join(root, "skills"), join(folder, "skills"), { recursive: true });
    } else {
      manifest.peerDependencies = { [pkg.name]: version };
      if (id === "channels" || id === "eval") manifest.dependencies = { axios: pkg.dependencies.axios };
      if (id === "eval") manifest.peerDependencies[name("computer-use")] = version;
    }
    await cp(join(root, "LICENSE"), join(folder, "LICENSE"));
    await writeFile(join(folder, "package.json"), JSON.stringify(manifest, null, 2));
  }
  const dist = join(root, "dist");
  async function collect(prefix = "") {
    for (const item of await readdir(join(dist, prefix), { withFileTypes: true })) {
      const file = prefix + item.name;
      if (item.isDirectory()) { await collect(file + "/"); continue; }
      if (!item.isFile() || file.endsWith(".map")) continue;
      const id = owner(file);
      const dest = join(dirs[id], "dist", file);
      await mkdir(dirname(dest), { recursive: true });
      const input = join(dist, file);
      if (file.startsWith("dashboard-web/") || !/\.(js|d\.ts)$/.test(file)) await cp(input, dest);
      else await writeFile(dest, link(await readFile(input, "utf8"), file, id));
      if (id === "computer-use" && file.endsWith(".d.ts")) {
        await cp(dest, join(dirs.core, "dist", file));
      }
    }
  }
  await collect();
  await cp(join(root, "scripts/doc_engine.py"), join(dirs.documents, "scripts/doc_engine.py"));
  await cp(join(root, "benchmarks/swebench/container_test_exec.mjs"), join(dirs.eval, "benchmarks/swebench/container_test_exec.mjs"));
  return dirs;
}

const stage = join(root, "dist-modules");
async function stageModules() {
  const marker = join(stage, ".qling-generated");
  const old = await lstat(stage).catch(err => {
    if (err.code !== "ENOENT") throw err;
  });
  if (old) {
    if (!old.isDirectory() || await realpath(stage) !== join(await realpath(root), "dist-modules") ||
        await readFile(marker, "utf8") !== pkg.name) throw Error("Not a generated module directory: " + stage);
    await rm(stage, { recursive: true, maxRetries: 3 });
  }
  await mkdir(stage);
  await writeFile(marker, pkg.name);
  await buildModules(stage);
}

// Copy installed production packages only. npm pack follows bundleDependencies
// and prunes packages outside the selected module's transitive dependencies.
async function bundle(cwd, installed) {
  const file = join(cwd, "package.json");
  const manifest = JSON.parse(await readFile(file, "utf8"));
  if (!manifest.dependencies) return;
  const deps = Object.keys(manifest.dependencies);
  const localRoot = await realpath(root);
  for (const dir of installed) {
    const rel = relative(root, dir);
    if (!rel.startsWith("node_modules" + sep) || await realpath(dir) !== join(localRoot, rel)) {
      throw Error("Refusing dependency outside local installation: " + dir);
    }
    await cp(dir, join(cwd, rel), { recursive: true, filter: async path =>
      !["node_modules", ".npmrc", ".env", ".git"].includes(basename(path)) && !(await lstat(path)).isSymbolicLink() });
  }
  if (manifest.name === pkg.name) {
    // npm excludes better-sqlite3/build. bindings also checks this ABI-specific
    // path under lib, which is on the dependency's published files allowlist.
    const sqlite = join(cwd, "node_modules/better-sqlite3");
    const abi = `node-v${process.versions.modules}-${process.platform}-${process.arch}`;
    await cp(join(sqlite, "build/Release/better_sqlite3.node"), join(sqlite, "lib/binding", abi, "better_sqlite3.node"));
  }
  manifest.bundleDependencies = deps;
  manifest.os = [process.platform];
  manifest.cpu = [process.arch];
  manifest.engines = { node: process.versions.node.split(".")[0] + ".x" };
  await writeFile(file, JSON.stringify(manifest, null, 2));
}

async function pack(offline) {
  const base = join(root, "artifacts");
  await mkdir(base, { recursive: true });
  const output = await mkdtemp(join(base, offline ? "offline-" : "modules-"));
  const installed = offline ? execFileSync(process.execPath,
    [process.env.npm_execpath, "ls", "--offline", "--omit=dev", "--all", "--parseable"],
    { cwd: root, encoding: "utf8" }).trim().split(/\r?\n/).slice(1) : [];
  const scratch = await mkdtemp(join(output, ".staging-"));
  let previous;
  try {
    for (const id of Object.keys(entries)) {
      let cwd = join(stage, id);
      if (offline && ["core", "channels", "eval"].includes(id)) {
        cwd = join(scratch, id);
        await cp(join(stage, id), cwd, { recursive: true });
        // Reuse the disposable dependency tree; pack only follows each manifest's allowlist.
        if (previous) await rename(join(previous, "node_modules"), join(cwd, "node_modules"));
        await bundle(cwd, id === "core" ? installed : []);
        previous = cwd;
      }
      execFileSync(process.execPath, [process.env.npm_execpath, "pack", "--ignore-scripts", "--offline",
        "--pack-destination", output, "--silent"], { cwd, stdio: "inherit" });
    }
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
  }
  console.log(output);
}

if (process.argv[1] && resolve(process.argv[1]) === here) {
  if (process.argv.includes("--offline")) await pack(true);
  else if (process.argv.includes("--pack")) await pack(false);
  else await stageModules();
}
