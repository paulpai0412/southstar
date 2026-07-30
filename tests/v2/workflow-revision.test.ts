import test from "node:test";
import assert from "node:assert/strict";
import { applyWorkflowRevision } from "../../src/v2/manifests/workflow-revision.ts";
import type { SouthstarWorkflowManifest, WorkflowRevisionRequest } from "../../src/v2/manifests/types.ts";
import { implementationReportContract, implementationResultContract } from "./fixtures/runtime-manifest-primitives.ts";

test("applies a revision that adds a follow-up task", () => {
  const result = applyWorkflowRevision(baseWorkflow(), addVerificationTaskRequest(), {
    "task-implement": "completed",
  });

  assert.equal(result.newTaskIds.includes("task-follow-up-verification"), true);
  assert.equal(result.workflow.tasks.some((task) => task.id === "task-follow-up-verification"), true);
  assert.match(result.manifestFingerprint, /^[a-f0-9]{64}$/);
});

test("rejects a revision that creates a cycle", () => {
  assert.throws(() => applyWorkflowRevision(baseWorkflow(), {
    ...addVerificationTaskRequest(),
    dependencyChanges: [{ taskId: "task-implement", dependsOn: ["task-follow-up-verification"] }],
  }, {
    "task-implement": "pending",
  }), /cycle/i);
});

test("rejects removing a completed task", () => {
  assert.throws(() => applyWorkflowRevision(baseWorkflow(), {
    ...addVerificationTaskRequest(),
    addTasks: [],
    removeTaskIds: ["task-implement"],
  }, {
    "task-implement": "completed",
  }), /completed/i);
});

function addVerificationTaskRequest(): WorkflowRevisionRequest {
  return {
    revisionId: "rev-1",
    baseRevisionId: "base",
    runId: "run-1",
    actorType: "root-session",
    reason: "artifact gap requires follow-up verification",
    addTasks: [{
      ...baseWorkflow().tasks[0],
      id: "task-follow-up-verification",
      name: "Follow-up verification",
      dependsOn: ["task-implement"],
      resultContract: implementationResultContract("task-follow-up-verification"),
    }],
    removeTaskIds: [],
    dependencyChanges: [],
    idempotencyKey: "rev-1",
  };
}

function baseWorkflow(): SouthstarWorkflowManifest {
  const artifactContract = implementationReportContract();
  return {
    schemaVersion: "southstar.v2",
    workflowId: "wf-software-mvp",
    title: "Software MVP",
    goalPrompt: "implement calc sum",
    domain: "software",
    intent: "implement_feature",
    artifactContracts: [artifactContract],
    tasks: [{
      id: "task-implement",
      name: "Implement CLI",
      domain: "software",
      dependsOn: [],
      requiredArtifactRefs: ["implementation_report"],
      resultContract: implementationResultContract("task-implement"),
      execution: {
        engine: "tork",
        image: "southstar/codex-agent:local",
        command: ["southstar-agent-runner"],
        env: {},
        mounts: [],
        timeoutSeconds: 900,
        infraRetry: { maxAttempts: 1 },
      },
      rootSession: { maxRepairAttempts: 2 },
      subagents: [{ id: "impl", harnessId: "codex", prompt: "implement", requiredArtifacts: ["implementation_report"] }],
    }],
    harnessDefinitions: [{
      id: "codex",
      kind: "codex",
      entrypoint: "southstar-agent-runner",
      image: "southstar/codex-agent:local",
      capabilities: ["software"],
      inputProtocol: "task-envelope-v2",
      eventProtocol: "southstar-events-v1",
      supportsCheckpoint: true,
      supportsSteering: true,
      supportsProgress: true,
    }],
    contextPolicies: [],
    sessionPolicies: [],
    memoryPolicies: [],
    workspacePolicies: [],
  };
}
