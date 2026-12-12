#!/usr/bin/env node
import { buildHelpText, buildVersionText, formatCliError, parseCliArgs } from "./cli/startup-contract.js";

// Parse once. Help/version do not initialize providers, .env, native dependencies or the TUI.
async function main() {
  const args = process.argv.slice(2);
  const decision = parseCliArgs(args);
  if (decision.kind === "error") {
    if (args.includes("--json")) {
      const { writeHeadlessLine, formatHeadlessError } = await import("./cli/headless-json.js");
      writeHeadlessLine(formatHeadlessError(decision.code, decision.message));
    } else console.error(formatCliError(decision.code, decision.message));
    process.exitCode = decision.exitCode;
  } else if (decision.mode === "help") {
    console.log(buildHelpText("qling", decision.subArgs.join(" ")));
  } else if (decision.mode === "version") {
    console.log(buildVersionText("qling"));
  } else {
    const { runCli } = await import("./cli-main.js");
    await runCli(decision);
  }
}

main().catch((err: unknown) => {
  const code = (err as { code?: string })?.code ?? "CLI_FAILED";
  console.error(`[${code}] ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
