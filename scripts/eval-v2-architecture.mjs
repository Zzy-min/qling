import { runV2ArchitectureBenchmark } from "../dist/eval/benchmark-suite.js";

const report = runV2ArchitectureBenchmark();
console.log(JSON.stringify(report));
if (report.status !== "pass") {
  process.exit(1);
}
