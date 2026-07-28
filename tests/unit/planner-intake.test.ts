import test from "node:test";
import assert from "node:assert/strict";
import {
  buildRunGoalRequestFromPlannerDraftBody,
  plannerDraftReceiptFromGoalResult,
} from "../../src/v2/orchestration/planner-intake.ts";

test("planner intake requires explicit cwd and idempotency key", () => {
  const request = buildRunGoalRequestFromPlannerDraftBody({
    goalPrompt: "  Ship feature ",
    cwd: " /tmp/demo ",
    projectRef: "demo",
    idempotencyKey: "request-1",
  });
  assert.deepEqual(request, {
    goalPrompt: "Ship feature",
    cwd: "/tmp/demo",
    projectRef: "demo",
    idempotencyKey: "request-1",
  });
  assert.throws(
    () => buildRunGoalRequestFromPlannerDraftBody({ goalPrompt: "Ship feature", cwd: "/tmp/demo" }),
    /idempotencyKey is required/,
  );
  assert.throws(
    () => buildRunGoalRequestFromPlannerDraftBody({ goalPrompt: "Ship feature", idempotencyKey: "request-1" }),
    /cwd is required/,
  );
});

test("planner intake receipt keeps phase result fields at one transport seam", () => {
  const receipt = plannerDraftReceiptFromGoalResult({
    draftId: "draft-1",
    draftStatus: "requirements_review",
    goalContractHash: "goal-hash",
    goalRequirementDraftId: "requirements-1",
    goalRequirementDraftHash: "requirements-hash",
    goalDesignPhase: "requirements_review",
    blockers: ["review"],
    validationIssues: [],
  }, "Ship feature");
  assert.deepEqual(receipt, {
    draftId: "draft-1",
    goalPrompt: "Ship feature",
    workflowId: "",
    status: "requirements_review",
    goalContractHash: "goal-hash",
    goalRequirementDraftId: "requirements-1",
    goalRequirementDraftHash: "requirements-hash",
    goalDesignPhase: "requirements_review",
    blockers: ["review"],
    validationIssues: [],
    taskSummaries: [],
  });
});
