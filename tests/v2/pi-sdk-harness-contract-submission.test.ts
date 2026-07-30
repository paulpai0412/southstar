import assert from "node:assert/strict";
import test from "node:test";
import type { TaskEnvelopeV2 } from "../../src/v2/agent-runner/task-envelope.ts";
import type { TaskResultSubmission } from "../../src/v2/agent-runner/task-result-contract.ts";
import { createPiSdkAgentHarness } from "../../src/v2/harness/pi-sdk-harness.ts";

test("Pi harness re-prompts the same session when its required result submission is absent", async () => {
  const prompts: string[] = [];
  const listeners: Array<(event: unknown) => void> = [];
  const submission: TaskResultSubmission = {
    output: {
      bindingId: "output:task-1:report",
      payload: { report: "measured result" },
    },
    decisions: [],
  };
  const harness = createPiSdkAgentHarness({
    createSession: async (input) => ({
      subscribe(listener) {
        listeners.push(listener);
        return () => undefined;
      },
      async prompt(prompt) {
        prompts.push(prompt);
        if (prompts.length === 2) input.resultCapture.submission = submission;
        for (const listener of listeners) listener({ type: "agent_end" });
      },
    }),
  });

  const result = await harness.run({
    envelope: envelope(),
    attempt: 1,
    attemptId: "task-1-attempt-1",
  });

  assert.deepEqual(result.submission, submission);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1] ?? "", /ended without submitting a task result/);
  assert.match(prompts[1] ?? "", /submit_task_result/);
});

function envelope(): TaskEnvelopeV2 {
  return {
    runId: "run-1",
    taskId: "task-1",
    agentPrompt: "Complete the measured task.",
    skills: [],
    agentProfile: { budgetPolicy: { maxWallTimeSeconds: 60 } },
    resultContract: {
      schemaVersion: "southstar.task_result_contract.v1",
      contractHash: "contract-1",
      outputBinding: {
        id: "output:task-1:report",
        ownerTaskId: "task-1",
        artifactContractRef: "artifact.report",
        artifactContractVersionRef: "artifact.report@version",
        schemaRef: "southstar.artifact.report.v1",
        payloadSchema: {
          type: "object",
          required: ["report"],
          properties: { report: { type: "string" } },
        },
      },
      observationBindings: [],
      decisionBindings: [],
      submissionSchema: {
        type: "object",
        required: ["output", "decisions"],
        properties: {},
      },
    },
    session: { sessionId: "session-1", maxRepairAttempts: 1 },
  } as TaskEnvelopeV2;
}
