import test from "node:test";
import assert from "node:assert/strict";
import {
  acceptTaskResult,
  freezeTaskResultContract,
  type FrozenTaskResultContract,
} from "../../src/v2/agent-runner/task-result-contract.ts";

test("task result contract accepts a schema-valid output", () => {
  const contract = freezeTaskResultContract({
    outputBinding: {
      id: "output:article",
      ownerTaskId: "write",
      artifactContractRef: "artifact.article",
      artifactContractVersionRef: "artifact.article@v1",
      schemaRef: "schema.article.v1",
      payloadSchema: {
        type: "object",
        required: ["title"],
        properties: { title: { type: "string", minLength: 1 } },
        additionalProperties: false,
      },
    },
    observationBindings: [],
    decisionBindings: [],
  });

  const accepted = acceptTaskResult({
    contract,
    submission: { output: { bindingId: "output:article", payload: { title: "A" } }, decisions: [] },
    availableEvidenceRefs: [],
  });
  assert.deepEqual(accepted.output?.payload, { title: "A" });
});

test("task result contract requires every frozen decision exactly once", () => {
  const contract = verifierContract();
  assert.throws(() => acceptTaskResult({
    contract,
    submission: { decisions: [] },
    availableEvidenceRefs: [],
  }), /task result submission/);
  assert.throws(() => acceptTaskResult({
    contract,
    submission: {
      decisions: [
        { bindingId: "decision:c1", criterionId: "c1", verdict: "passed", evidenceRefs: ["observation:1"], findings: [] },
        { bindingId: "decision:c1", criterionId: "c1", verdict: "passed", evidenceRefs: ["observation:1"], findings: [] },
      ],
    },
    availableEvidenceRefs: [{ ref: "observation:1", refType: "observation", schemaRef: "schema.observation.v1", status: "accepted" }],
  }), /task result submission/);
});

test("task result contract rejects a ref outside the frozen accepted schemas", () => {
  const contract = verifierContract();
  assert.throws(() => acceptTaskResult({
    contract,
    submission: {
      decisions: [{ bindingId: "decision:c1", criterionId: "c1", verdict: "passed", evidenceRefs: ["artifact:1"], findings: [] }],
    },
    availableEvidenceRefs: [{ ref: "artifact:1", refType: "artifact", contractRef: "schema.other.v1", status: "accepted" }],
  }), /not accepted/);
});

test("task result contract rejects tampering with the frozen hash", () => {
  const contract = verifierContract();
  const tampered = { ...contract, contractHash: "0".repeat(64) };
  assert.throws(() => acceptTaskResult({
    contract: tampered,
    submission: { decisions: [{ bindingId: "decision:c1", criterionId: "c1", verdict: "blocked", evidenceRefs: [], findings: ["missing"] }] },
    availableEvidenceRefs: [],
  }), /contract hash mismatch/);
});

function verifierContract(): FrozenTaskResultContract {
  return freezeTaskResultContract({
    observationBindings: [],
    decisionBindings: [{
      id: "decision:c1",
      ownerTaskId: "verify",
      requirementId: "req-1",
      criterionId: "c1",
      criterionVersion: 1,
      acceptedArtifactContractRefs: ["schema.artifact.v1"],
      acceptedObservationSchemaRefs: ["schema.observation.v1"],
      independence: "independent",
    }],
  });
}
