import test from "node:test";
import assert from "node:assert/strict";
import { validatePlanBundle } from "../../src/v2/manifests/validate.ts";
import type { PlanBundle } from "../../src/v2/manifests/types.ts";
import { freezeTaskResultContract } from "../../src/v2/agent-runner/task-result-contract.ts";

test("validates a canonical Southstar workflow manifest", () => {
  const bundle = makeBundle();

  assert.deepEqual(validatePlanBundle(bundle), { ok: true, issues: [] });
});

test("rejects an unpinned artifact contract referenced by a task", () => {
  const bundle = makeBundle();
  bundle.workflow.tasks[0]!.requiredArtifactRefs = ["implementation_report"];
  const unpinned = makeArtifactContract();
  delete (unpinned as { libraryVersionRef?: string }).libraryVersionRef;
  bundle.workflow.artifactContracts = [unpinned];

  const result = validatePlanBundle(bundle);

  assert.equal(result.ok, false);
  assert.match(result.issues.map((issue) => `${issue.path}: ${issue.message}`).join("\n"), /libraryVersionRef/);
});

test("rejects unknown harness references and non-Tork execution", () => {
  const bundle = makeBundle();
  bundle.workflow.tasks[0].execution.engine = "local" as never;
  bundle.workflow.tasks[0].subagents[0].harnessId = "missing";

  const result = validatePlanBundle(bundle);

  assert.equal(result.ok, false);
  assert.match(result.issues.map((issue) => issue.message).join("\n"), /must be tork/);
  assert.match(result.issues.map((issue) => issue.message).join("\n"), /unknown harness id/);
});

test("rejects task dependency cycles", () => {
  const bundle = makeBundle();
  bundle.workflow.tasks.push({
    ...bundle.workflow.tasks[0],
    id: "task-cycle",
    name: "Cycle",
    dependsOn: ["task-implement"],
  });
  bundle.workflow.tasks[0].dependsOn = ["task-cycle"];

  const result = validatePlanBundle(bundle);

  assert.equal(result.ok, false);
  assert.match(result.issues.map((issue) => issue.message).join("\n"), /cycle/);
});

test("validates compiledFrom metadata when present", () => {
  const bundle = makeBundle();
  bundle.workflow.compiledFrom = {
    templateDefinitionId: "obj-software-template",
    templateVersionId: "ver-software-template-1",
    sourceKind: "workflow_template",
    compilerVersion: "design-library-compiler-v1",
    inputHash: "1".repeat(64),
    libraryVersionRefs: ["ver-software-template-1"],
    libraryObjectVersionRefs: [{ objectKey: "obj-software-template", versionRef: "ver-software-template-1" }],
  };
  assert.deepEqual(validatePlanBundle(bundle), { ok: true, issues: [] });

  bundle.workflow.compiledFrom.inputHash = "not-sha256";
  const invalid = validatePlanBundle(bundle);
  assert.equal(invalid.ok, false);
  assert.match(invalid.issues.map((issue) => issue.path).join("\n"), /compiledFrom\.inputHash/);
});

test("compiledFrom includes its selected template version in immutable Library refs", () => {
  const bundle = makeBundle();
  bundle.workflow.compiledFrom = {
    templateDefinitionId: "template.software-feature",
    templateVersionId: "template.software-feature@1",
    sourceKind: "workflow_template",
    compilerVersion: "library-constrained-compiler-v1",
    inputHash: "1".repeat(64),
    libraryVersionRefs: ["agent.software-maker@1"],
    libraryObjectVersionRefs: [{ objectKey: "template.software-feature", versionRef: "agent.software-maker@1" }],
  };

  const result = validatePlanBundle(bundle);

  assert.equal(result.ok, false);
  assert.match(result.issues.map((issue) => `${issue.path}: ${issue.message}`).join("\n"), /templateVersionId.*libraryVersionRefs/i);
});

test("compiledFrom rejects swapped Library object-version pairs", () => {
  const bundle = makeBundle();
  bundle.workflow.compiledFrom = {
    templateDefinitionId: "template.software-feature",
    templateVersionId: "template.software-feature@1",
    sourceKind: "workflow_template",
    compilerVersion: "library-constrained-compiler-v1",
    inputHash: "1".repeat(64),
    libraryVersionRefs: ["template.software-feature@1", "agent.software-maker@1"],
    libraryObjectVersionRefs: [
      { objectKey: "template.software-feature", versionRef: "agent.software-maker@1" },
      { objectKey: "agent.software-maker", versionRef: "template.software-feature@1" },
    ],
  };

  const result = validatePlanBundle(bundle);

  assert.equal(result.ok, false);
  assert.match(result.issues.map((issue) => `${issue.path}: ${issue.message}`).join("\n"), /object-version|templateDefinitionId/i);
});

test("compiledFrom reports malformed object-version pairs without throwing", () => {
  const bundle = makeBundle();
  bundle.workflow.compiledFrom = {
    templateDefinitionId: "template.software-feature",
    templateVersionId: "template.software-feature@1",
    sourceKind: "workflow_template",
    compilerVersion: "library-constrained-compiler-v1",
    inputHash: "1".repeat(64),
    libraryVersionRefs: ["template.software-feature@1"],
    libraryObjectVersionRefs: [null],
  } as never;

  const result = validatePlanBundle(bundle);

  assert.equal(result.ok, false);
  assert.match(result.issues.map((issue) => `${issue.path}: ${issue.message}`).join("\n"), /object-version pair/i);
});

test("compiledFrom reports malformed version-ref containers without throwing", () => {
  for (const malformed of [{}, 42, null]) {
    const flatBundle = makeBundle();
    flatBundle.workflow.compiledFrom = {
      templateDefinitionId: "template.software-feature",
      templateVersionId: "template.software-feature@1",
      compilerVersion: "library-constrained-compiler-v1",
      inputHash: "1".repeat(64),
      libraryVersionRefs: malformed,
      libraryObjectVersionRefs: [{ objectKey: "template.software-feature", versionRef: "template.software-feature@1" }],
    } as never;

    const flatResult = validatePlanBundle(flatBundle);
    assert.equal(flatResult.ok, false);
    assert.match(flatResult.issues.map((issue) => issue.path).join("\n"), /compiledFrom\.libraryVersionRefs/);

    const pairBundle = makeBundle();
    pairBundle.workflow.compiledFrom = {
      templateDefinitionId: "template.software-feature",
      templateVersionId: "template.software-feature@1",
      compilerVersion: "library-constrained-compiler-v1",
      inputHash: "1".repeat(64),
      libraryVersionRefs: ["template.software-feature@1"],
      libraryObjectVersionRefs: malformed,
    } as never;

    const pairResult = validatePlanBundle(pairBundle);
    assert.equal(pairResult.ok, false);
    assert.match(pairResult.issues.map((issue) => issue.path).join("\n"), /compiledFrom\.libraryObjectVersionRefs/);
  }
});

test("compiledFrom validates library_primitives provenance without template fields", () => {
  const bundle = makeBundle();
  bundle.workflow.compiledFrom = {
    sourceKind: "library_primitives",
    compilerVersion: "library-constrained-compiler-v1",
    inputHash: "1".repeat(64),
    libraryVersionRefs: ["agent.software-maker@1"],
    libraryObjectVersionRefs: [{ objectKey: "agent.software-maker", versionRef: "agent.software-maker@1" }],
  };

  assert.deepEqual(validatePlanBundle(bundle), { ok: true, issues: [] });

  bundle.workflow.compiledFrom = {
    sourceKind: "library_primitives",
    templateDefinitionId: "template.software-feature",
    templateVersionId: "template.software-feature@1",
    compilerVersion: "library-constrained-compiler-v1",
    inputHash: "1".repeat(64),
    libraryVersionRefs: ["template.software-feature@1"],
    libraryObjectVersionRefs: [{ objectKey: "template.software-feature", versionRef: "template.software-feature@1" }],
  } as never;

  const primitiveWithTemplateFields = validatePlanBundle(bundle);
  assert.equal(primitiveWithTemplateFields.ok, false);
  assert.match(primitiveWithTemplateFields.issues.map((issue) => issue.message).join("\n"), /must not include template fields/);
});

function makeBundle(): PlanBundle {
  const artifactContract = makeArtifactContract();
  const resultContract = freezeTaskResultContract({
    outputBinding: {
      id: "output:task-implement",
      ownerTaskId: "task-implement",
      artifactContractRef: "implementation_report",
      artifactContractVersionRef: artifactContract.libraryVersionRef,
      schemaRef: artifactContract.schemaRef,
      payloadSchema: artifactContract.payloadSchema,
    },
    observationBindings: [],
    decisionBindings: [],
  });
  return {
    workflow: {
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
        resultContract,
        execution: {
          engine: "tork",
          image: "southstar/codex-agent:local",
          command: ["southstar-agent-runner", "--task-id", "task-implement"],
          env: {},
          mounts: [],
          timeoutSeconds: 900,
          infraRetry: { maxAttempts: 1 },
        },
        rootSession: { maxRepairAttempts: 2 },
        subagents: [{
          id: "impl",
          harnessId: "codex",
          prompt: "implement",
          requiredArtifacts: ["implementation_report"],
        }],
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
    },
    plannerTrace: { model: "pi-agent", promptHash: "hash", generatedAt: "2026-06-11T00:00:00.000Z" },
  };
}

function makeArtifactContract() {
  return {
    id: "implementation_report",
    artifactType: "implementation-report",
    schemaRef: "schema.implementation-report.v1",
    payloadSchema: {
      type: "object",
      required: ["status", "changes", "evidenceRefs"],
      properties: {
        status: { type: "string", minLength: 1 },
        changes: { type: "array", items: { type: "string", minLength: 1 } },
        evidenceRefs: { type: "array", items: { type: "string", minLength: 1 } },
      },
      additionalProperties: false,
    },
    mediaTypes: ["application/json"],
    provenanceRequirements: ["task-callback"],
    libraryObjectRef: "artifact.implementation_report",
    libraryVersionRef: "artifact.implementation_report@v1",
  };
}
