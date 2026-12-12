// Physical source lines, including comments and blanks. Include untracked nonignored sources.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
const git = (...args) => execFileSync("git", ["-c", "core.quotePath=false", ...args], {
  encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
}).trimEnd().split("\n");
const source = /\.(?:[cm]?[jt]sx?|css|html|py|rs|go|cs|ps1|sh)$/i;
const production = /^(?:src|desktop\/(?:src|electron)|ee\/src)\//;
for (const revision of ["7e53a98", "002af8c", "worktree"]) {
  const rows = revision === "worktree"
    ? git("ls-files", "--cached", "--others", "--exclude-standard")
      .filter(file => source.test(file))
      .map(file => {
        const text = readFileSync(file, "utf8");
        return [file, text ? text.split("\n").length - Number(text.endsWith("\n")) : 0];
      })
    : git("grep", "-I", "-c", "^", revision, "--")
      .map(line => [line.slice(revision.length + 1, line.lastIndexOf(":")), Number(line.slice(line.lastIndexOf(":") + 1))]);
  const total = { revision, allSource: 0, production: 0, productionFiles: 0, orchestration: 0 };
  for (const [file, count] of rows) {
    if (!source.test(file)) continue;
    total.allSource += count;
    if (!production.test(file) || /\.(test|spec)\./.test(file)) continue;
    total.production += count;
    total.productionFiles++;
    if (/^src\/(?:(mission|plan|pipeline|agents|execution)\/|(?:agent\/swarm-executor|utils\/task-graph)\.ts$)/.test(file)) total.orchestration += count;
  }
  console.log(JSON.stringify(total));
}
