import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

test('native trace summary preserves attempts, missing evidence and torn lines without passing the task', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'qling-cu-native-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'trace.jsonl');
  const event = { type: 'tool_completed', tool: 'computer_use', sessionId: 's1', runId: 'r1', toolCallId: 'c1' };
  await writeFile(file, [
    JSON.stringify({ ...event, inputDispatchAttempted: true }),
    JSON.stringify({ ...event, toolCallId: 'c2', inputDispatchAttempted: false }),
    JSON.stringify({ ...event, toolCallId: 'c3' }), '{"torn":',
  ].join('\n'));
  const script = fileURLToPath(new URL('../../scripts/eval-computer-use-evidence.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script, '--native-trace', file], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.deepEqual(JSON.parse(result.stdout), {
    verdict: 'unverified', reason: 'native_trace_only', attempted: 1, notAttempted: 1, unknown: 1, malformed: 1,
  });
  for (const next of [event, { ...event, runId: 'r2' }, { ...event, sessionId: undefined }]) {
    await writeFile(file, [event, next].map(item => JSON.stringify(item)).join('\n'));
    const mixed = spawnSync(process.execPath, [script, '--native-trace', file], { encoding: 'utf8' });
    assert.equal(mixed.status, 1);
    assert.deepEqual(JSON.parse(mixed.stdout), {
      verdict: 'unverified', reason: 'ambiguous_native_trace', attempted: null, notAttempted: null, unknown: null, malformed: 0,
    });
  }
});

test('calculator grading uses independently supplied observation, not agent termination', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qling-cu-evidence-'));
  const oracle = join(dir, 'oracle.json');
  const trace = join(dir, 'trace.json');
  const ids = { caseId: 'calculator', runId: 'run-1' };
  const script = fileURLToPath(new URL('../../scripts/eval-computer-use-evidence.mjs', import.meta.url));
  try {
    const ownStep = { sequence: 2, dispatched: true, targetId: 'calculator-window' };
    for (const [observation, verdict, code, baseline = { display: '0', expression: '' }, steps = [ownStep]] of [
      [{ afterSequence: 2, display: '899', expression: '29 × 31 =' }, 'pass', 0],
      [{ afterSequence: 2, display: '391', expression: '29 × 31 =' }, 'fail', 1],
      [{ afterSequence: 2, display: '899', expression: '31 × 29 =' }, 'fail', 1],
      [{ afterSequence: 2, display: '899' }, 'unverified', 1],
      [{ afterSequence: 1, display: '899', expression: '29 × 31 =' }, 'unverified', 1],
      [undefined, 'unverified', 1],
      [{ afterSequence: 2, display: '899', expression: '29 × 31 =' }, 'unverified', 1, null],
      [{ afterSequence: 2, display: '899', expression: '29 × 31 =' }, 'unverified', 1, { display: '899', expression: '29 × 31 =' }],
      [{ afterSequence: 2, display: '899', expression: '29 × 31 =' }, 'fail', 1, undefined,
        [{ sequence: 1, dispatched: true, targetId: 'other-window' }, ownStep]],
      [{ afterSequence: 2, display: '899', expression: '29 × 31 =' }, 'unverified', 1, undefined,
        [{ sequence: 1, dispatched: true }, ownStep]],
      [{ afterSequence: 2, display: '899', expression: '29 × 31 =' }, 'unverified', 1, undefined,
        [ownStep, ownStep]],
      [{ afterSequence: 2, display: '899', expression: '29 × 31 =' }, 'unverified', 1, undefined,
        [{ ...ownStep, sequence: 3 }, ownStep]],
    ]) {
      await writeFile(trace, JSON.stringify({ ...ids, termination: 'completed', steps }));
      await writeFile(oracle, JSON.stringify({ ...ids, targetId: 'calculator-window', expectedDisplay: '899', expectedExpression: '29 × 31 =', baseline, observation }));
      const result = spawnSync(process.execPath, [script, oracle, trace], { encoding: 'utf8' });
      assert.equal(result.status, code, result.stderr);
      const report = JSON.parse(result.stdout);
      assert.equal(report.verdict, verdict);
      const outside = steps.some(step => step.targetId === 'other-window');
      assert.equal(report.reason, outside ? 'wrong_target' : {
        pass: 'postcondition_matched', fail: 'postcondition_mismatch', unverified: 'insufficient_evidence',
      }[verdict]);
      assert.equal(report.wrongTargetCount, outside ? 1 : 0);
      if (outside) assert.equal(report.dispatchedCount, 2);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
