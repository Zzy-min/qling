import { runPublicBenchmarkSuite } from "../dist/eval/public-benchmarks.js";

const report = await runPublicBenchmarkSuite();
console.log(JSON.stringify(report));
if (report.status !== "pass") {
  process.exit(1);
}
