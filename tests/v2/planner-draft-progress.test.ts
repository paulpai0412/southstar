import assert from "node:assert/strict";
import test from "node:test";
import { DeterministicFixtureComposer, seedDeterministicWorkflowGraph } from "./fixtures/deterministic-workflow-composer.ts";
import { createPostgresPlannerDraft } from "../../src/v2/ui-api/postgres-run-api.ts";
import { createTestPostgresDb } from "./postgres-test-utils.ts";
import { softwareGoalContract } from "./fixtures/goal-contract.ts";
import { canonicalGoalDesignPackageFixture } from "./fixtures/goal-design.ts";

test("planner draft creation emits real progress stages from the backend lifecycle", async () => {
  const db = await createTestPostgresDb();
  try {
    await seedDeterministicWorkflowGraph(db);
    const goalContract = softwareGoalContract("implement calc sum with browser QA");
    const stages: string[] = [];
    const draft = await createPostgresPlannerDraft(db, {
      goalPrompt: "implement calc sum with browser QA",
      goalContract,
      goalDesignPackage: canonicalGoalDesignPackageFixture(goalContract),
      orchestrationMode: "llm-constrained",
      composerMode: "llm",
      composer: new DeterministicFixtureComposer(),
      onProgress(event) {
        stages.push(event.stage);
      },
    });

    assert.equal(draft.status, "validated");
    assert.deepEqual(stages, [
      "request.normalized",
      "goal_contract.confirmed",
      "candidate.resolving",
      "candidate.resolved",
      "composer.started",
      "composer.completed",
      "validation.completed",
      "composition.compiling",
      "composition.compiled",
      "draft.persisted",
    ]);
  } finally {
    await db.close();
  }
});
