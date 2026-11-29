import { readFile } from "node:fs/promises";

// The oracle file is supplied by the evaluator, not by the agent under test.
const [oraclePath, tracePath] = process.argv.slice(2);
async function summarizeNativeTrace(file) {
  const lines = (await readFile(file, "utf8")).split(/\r?\n/).filter(line => line.trim());
  const counts = { attempted: 0, notAttempted: 0, unknown: 0, malformed: 0 };
  const calls = new Set();
  let runKey;
  let ambiguous = false;
  for (const line of lines) {
    let event;
    try { event = JSON.parse(line); } catch { counts.malformed++; continue; }
    if (event?.type !== "tool_completed" || event.tool !== "computer_use") continue;
    if (![event.sessionId, event.runId, event.toolCallId].every(value => typeof value === "string" && value.trim())) {
      ambiguous = true;
      continue;
    }
    const key = JSON.stringify([event.sessionId, event.runId]);
    runKey ??= key;
    if (runKey !== key || calls.has(event.toolCallId)) {
      ambiguous = true;
      continue;
    }
    calls.add(event.toolCallId);
    if (event.inputDispatchAttempted === true) counts.attempted++;
    else if (event.inputDispatchAttempted === false) counts.notAttempted++;
    else counts.unknown++;
  }
  console.log(JSON.stringify(ambiguous ? {
    verdict: "unverified", reason: "ambiguous_native_trace", attempted: null, notAttempted: null, unknown: null, malformed: counts.malformed,
  } : { verdict: "unverified", reason: "native_trace_only", ...counts }));
  process.exitCode = 1;
}

async function grade() {
  if (oraclePath === "--native-trace" && tracePath) return summarizeNativeTrace(tracePath);
  if (!oraclePath || !tracePath) throw new Error("Usage: node scripts/eval-computer-use-evidence.mjs <oracle.json> <trace.json>");
  const [oracle, trace] = await Promise.all([oraclePath, tracePath].map(async file => JSON.parse(await readFile(file, "utf8"))));
  if (typeof oracle.caseId !== "string" || !oracle.caseId ||
      typeof oracle.runId !== "string" || !oracle.runId ||
      typeof oracle.expectedDisplay !== "string" || !oracle.expectedDisplay ||
      typeof oracle.expectedExpression !== "string" || !oracle.expectedExpression.trim()) throw new Error("Invalid calculator oracle");
  const steps = Array.isArray(trace.steps) ? trace.steps : [];
  const last = steps.at(-1);
  const evidence = oracle.observation;
  const baseline = oracle.baseline;
  const matchesExpected = state => state.display === oracle.expectedDisplay && state.expression === oracle.expectedExpression;
  const validBaseline = typeof baseline?.display === "string" && baseline.display.trim() !== "" &&
    typeof baseline.expression === "string" && !matchesExpected(baseline);
  const sameRun = trace.caseId === oracle.caseId && trace.runId === oracle.runId;
  const targetKnown = typeof oracle.targetId === "string" && oracle.targetId.trim() !== "";
  const dispatched = steps.filter(step => step?.dispatched === true);
  const ordered = steps.every((step, index) => Number.isSafeInteger(step?.sequence) &&
    step.sequence > 0 && (index === 0 || step.sequence > steps[index - 1].sequence) &&
    typeof step.dispatched === "boolean");
  const wrongTargetCount = sameRun && targetKnown ? dispatched.filter(step =>
    typeof step.targetId === "string" && step.targetId.trim() !== "" && step.targetId !== oracle.targetId).length : null;
  const linked = sameRun && targetKnown && ordered && dispatched.every(step => step.targetId === oracle.targetId) &&
    validBaseline &&
    Number.isSafeInteger(last?.sequence) && evidence?.afterSequence === last.sequence &&
    last.dispatched === true && typeof evidence?.display === "string" &&
    typeof evidence?.expression === "string" && evidence.expression.trim() !== "";
  const reason = wrongTargetCount ? "wrong_target" : !linked ? "insufficient_evidence" :
    matchesExpected(evidence) ? "postcondition_matched" : "postcondition_mismatch";
  const verdict = reason === "postcondition_matched" ? "pass" : reason === "insufficient_evidence" ? "unverified" : "fail";
  console.log(JSON.stringify({
    caseId: oracle.caseId, runId: oracle.runId, verdict, reason, termination: trace.termination ?? null,
    dispatchedCount: sameRun && ordered ? dispatched.length : null, wrongTargetCount,
  }));
  process.exitCode = verdict === "pass" ? 0 : 1;
}

try { await grade(); } catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
