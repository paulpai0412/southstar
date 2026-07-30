import test from "node:test";
import assert from "node:assert/strict";
import { assertHostObservation, captureToolObservation } from "../../src/v2/agent-runner/host-observation.ts";

test("host observation captures generic tool input and result without domain classification", () => {
  const observation = captureToolObservation({
    runId: "run-1",
    taskId: "task-1",
    attemptId: "attempt-1",
    sourceEventRef: "tool-call-1",
    toolName: "workspace.inspect",
    input: { path: "notes.md" },
    result: { status: "ok", bytes: 12 },
    status: "succeeded",
    adapterId: "pi-sdk",
    capturedAt: "2026-07-28T00:00:00.000Z",
  });

  assert.equal(observation.schemaRef, "southstar.observation.tool_execution.v1");
  assert.deepEqual(assertHostObservation(observation), observation);
  assert.equal("browser" in observation.payload, false);
  assert.equal("evidenceKind" in observation.payload, false);
});

test("host observation rejects payload tampering", () => {
  const observation = captureToolObservation({
    runId: "run-1",
    taskId: "task-1",
    attemptId: "attempt-1",
    sourceEventRef: "tool-call-1",
    toolName: "writer.publish",
    input: { title: "A" },
    result: { status: "ok" },
    status: "succeeded",
    adapterId: "pi-sdk",
  });
  assert.throws(() => assertHostObservation({ ...observation, payload: { changed: true } }), /payload hash mismatch/);
});
