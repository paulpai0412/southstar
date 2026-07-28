import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { materializeTaskEnvelope } from "../../src/v2/agent-runner/materializer.ts";
import { createManagedContextAssembler } from "../../src/v2/context/managed-context-assembler.ts";
import { upsertLibraryEdge, upsertLibraryObject } from "../../src/v2/design-library/library-graph-store.ts";
import type { WorkflowCompositionPlan } from "../../src/v2/design-library/types.ts";
import { resolveWorkflowCandidates } from "../../src/v2/orchestration/candidate-resolver.ts";
import { compileWorkflowComposition } from "../../src/v2/orchestration/composition-compiler.ts";
import { finalizeGoalDesignPackageV3 } from "../../src/v2/orchestration/goal-design.ts";
import { captureRunLibrarySnapshotPg } from "../../src/v2/orchestration/run-library-snapshot.ts";
import { validateWorkflowCompositionPlan } from "../../src/v2/orchestration/composition-validator.ts";
import { createWorkflowRunPg, createWorkflowTaskPg } from "../../src/v2/stores/postgres-runtime-store.ts";
import { createTestPostgresDb } from "./postgres-test-utils.ts";
import { softwareGoalContract } from "./fixtures/goal-contract.ts";
import { seedSoftwarePolicyBundles } from "./fixtures/software-library-graph.ts";

const GOAL_CONTRACT = {
  ...softwareGoalContract("Build todo web app"),
  requirements: softwareGoalContract("Build todo web app").requirements.map((requirement) => ({
    ...requirement,
    acceptanceCriteria: requirement.acceptanceCriteria.map((criterion) => ({
      ...criterion,
      blocking: false,
    })),
    blocking: false,
  })),
};

test("graph metadata composition refs materialize into Docker-visible task bundle", async () => {
  const db = await createTestPostgresDb();
  const libraryRoot = await mkdtemp(join(tmpdir(), "southstar-library-root-"));
  const runRoot = await mkdtemp(join(tmpdir(), "southstar-run-root-"));
  const previousLibraryRoot = process.env.SOUTHSTAR_LIBRARY_ROOT;
  process.env.SOUTHSTAR_LIBRARY_ROOT = libraryRoot;
  try {
    await seedExecutableGraph(db, libraryRoot);
    const candidatePacket = await resolveWorkflowCandidates(db, {
      scope: "software",
      requirementSpec: {
        summary: "Build todo web app",
        workType: "software_feature",
        requiredCapabilities: ["capability.frontend-ui"],
        expectedArtifacts: ["artifact.web_app"],
        acceptanceCriteria: ["Todo app works"],
        nonGoals: [],
        riskNotes: [],
        workspaceAssumptions: [],
        missingInputs: [],
      },
    });

    assert.equal(candidatePacket.graphMetadataCandidates?.nodes.some((node) => node.ref === "skill.react-ui"), true);

    const composition = generatedCompositionPlan();
    const validation = await validateWorkflowCompositionPlan(db, candidatePacket, composition, { scope: "software" });
    assert.equal(validation.ok, true, JSON.stringify(validation.issues));

    const compiled = await compileWorkflowComposition(db, {
      runId: "run-chain",
      goalPrompt: "Build todo web app",
      goalContract: GOAL_CONTRACT,
      candidatePacket,
      composition,
      scope: "software",
      goalDesignPackage: goalDesignPackage(),
    });
    const task = compiled.workflow.tasks[0]!;
    const profile = compiled.workflow.agentProfiles!.find((candidate) => candidate.id === task.agentProfileRef)!;
    const role = compiled.workflow.roles!.find((candidate) => candidate.id === task.roleRef)!;
    assert.equal(profile.agentRef, "agent.frontend-developer");
    assert.equal(profile.agentsMdRefs.includes("agent.frontend-developer"), true);
    await createWorkflowRunPg(db, {
      id: "run-chain",
      status: "running",
      domain: "software",
      goalPrompt: "Build todo web app",
      workflowManifestJson: JSON.stringify(compiled.workflow),
      executionProjectionJson: "{}",
      snapshotJson: "{}",
      runtimeContextJson: "{}",
      metricsJson: "{}",
    });
    await captureRunLibrarySnapshotPg(db, {
      runId: "run-chain",
      goalContractHash: compiled.orchestrationSnapshot.goalContractHash,
      manifestHash: compiled.orchestrationSnapshot.compiler.manifestHash,
      libraryObjectVersionRefs: compiled.orchestrationSnapshot.compiler.libraryObjectVersionRefs,
      libraryRoot,
    });
    await upsertLibraryObject(db, {
      objectKey: "agent.frontend-reviewer",
      objectKind: "agent_definition",
      status: "approved",
      headVersionId: "agent.frontend-reviewer@mutated",
      state: { scope: "software", title: "Mutated Reviewer", body: "MUTATED REVIEWER AFTER RUN CREATION" },
    });
    await createWorkflowTaskPg(db, {
      id: task.id,
      runId: "run-chain",
      taskKey: task.name,
      status: "claimed",
      sortOrder: 0,
      dependsOn: task.dependsOn,
      rootSessionId: "session-chain",
    });
    const assembler = createManagedContextAssembler(db);
    const assembled = await assembler.buildForTask({
      runId: "run-chain",
      taskId: task.id,
      sessionId: "session-chain",
      attemptId: "implement-ui-attempt-1",
      handExecutionId: "hand-execution:run-chain:implement-ui:implement-ui-attempt-1",
      dependsOn: task.dependsOn,
    });
    assert.equal(assembled.taskEnvelope.role.id, role.id);
    assert.equal(assembled.taskEnvelope.agentProfile.id, profile.id);
    assert.match(assembled.contextPacket.agentsMdBlocks.map((block) => block.text).join("\n"), /frontend developer agent playbook/);

    const taskMaterialization = await materializeTaskEnvelope(assembled.taskEnvelope, { runRoot });

    assert.match(await readFile(join(taskMaterialization.taskDir, "AGENTS.md"), "utf8"), /frontend developer agent playbook/);
    assert.match(await readFile(join(taskMaterialization.taskDir, "AGENTS.md"), "utf8"), /frontend reviewer snapshot instructions/);
    assert.doesNotMatch(await readFile(join(taskMaterialization.taskDir, "AGENTS.md"), "utf8"), /MUTATED REVIEWER/);
    assert.match(await readFile(join(taskMaterialization.taskDir, "skills", "skill.react-ui", "SKILL.md"), "utf8"), /Build React UI/);
    assert.equal(await readFile(join(taskMaterialization.taskDir, "skills", "skill.react-ui", "references", "patterns.md"), "utf8"), "Use controlled inputs.");
    assert.deepEqual(
      JSON.parse(await readFile(join(taskMaterialization.taskDir, "tools", "tool-policy.json"), "utf8")).allowedTools,
      ["edit", "write"],
    );
    assert.deepEqual(JSON.parse(await readFile(join(taskMaterialization.taskDir, "mcp", "grants.json"), "utf8")), []);
    const runtimeManifest = JSON.parse(await readFile(join(taskMaterialization.taskDir, "runtime-manifest.json"), "utf8"));
    assert.equal(runtimeManifest.policy.toolsAreGrantPolicyOnly, true);
    assert.equal(runtimeManifest.policy.mcpEntriesAreGrantPolicyOnly, true);
    assert.equal(runtimeManifest.files.some((file: { relativePath: string }) => file.relativePath === "agent-profile/profile.json"), true);
  } finally {
    if (previousLibraryRoot === undefined) delete process.env.SOUTHSTAR_LIBRARY_ROOT;
    else process.env.SOUTHSTAR_LIBRARY_ROOT = previousLibraryRoot;
    await db.close();
    await rm(libraryRoot, { recursive: true, force: true });
    await rm(runRoot, { recursive: true, force: true });
  }
});

function goalDesignPackage() {
  const requirement = GOAL_CONTRACT.requirements[0]!;
  const artifactRef = GOAL_CONTRACT.expectedArtifactRefs[0] ?? "artifact.web_app";
  return finalizeGoalDesignPackageV3({
    schemaVersion: "southstar.goal_design_package.v3",
    revision: 1,
    goalContract: GOAL_CONTRACT,
    requirementDraftHash: "runtime-generated-profile-chain-requirement-draft",
    validationBindings: [],
    slicePlan: {
      schemaVersion: "southstar.goal_slice_plan.v1",
      goalContractHash: "host-filled",
      revision: 1,
      slices: [{
        id: "slice-generated",
        requirementIds: [requirement.id],
        outcome: requirement.statement,
        stateOrArtifactOwner: artifactRef,
        mutationBoundary: "generated profile composition test",
        expectedArtifactRefs: [artifactRef],
        evaluatorContractRefs: [],
        dependsOnSliceIds: [],
        dependencyArtifactRefs: [],
      }],
    },
    compositionStrategy: {
      mode: "single-run",
      sliceIds: ["slice-generated"],
      rationale: "Exercise a generated profile through the runtime materialization path.",
    },
    templatePolicy: { mode: "auto" },
    goalDesignSkillRef: "skill.southstar-goal-design",
    goalDesignSkillVersionRef: "skill.southstar-goal-design@test",
    workspaceDiscoveryHash: "runtime-generated-profile-chain-workspace@test",
    mode: "review_before_compose",
  });
}

function generatedCompositionPlan(): WorkflowCompositionPlan {
  return {
    schemaVersion: "southstar.workflow_composition_plan.v1",
    title: "Todo web app",
    selectedWorkflowTemplateRef: "template.dynamic-single-task",
    rationale: "Use graph metadata candidates.",
    tasks: [{
      id: "implement-ui",
      name: "Implement UI",
      responsibility: "Build todo web app UI",
      requirementIds: GOAL_CONTRACT.requirements.map((requirement) => requirement.id),
      dependsOn: [],
      sliceId: "slice-generated",
      templateSlotRef: "implement",
      nodePromptSpec: {
        nodeType: "implement",
        goal: "Build the todo web app.",
        requirements: ["Build the requested todo web app."],
        boundaries: ["Stay within the todo application workspace."],
        nonGoals: ["Do not add unrelated product behavior."],
        deliverableDocuments: [],
        expectedOutputs: ["artifact.web_app"],
        testCases: [{ name: "Todo app artifact", expected: "The todo app artifact is produced." }],
        acceptanceCriteria: ["The todo web app satisfies the confirmed criteria."],
        implementationScope: ["Implement the todo web app."],
      },
      agentDefinitionRef: "agent.frontend-developer",
      agentProfileRef: "profile.generated.todo.implement-ui",
      instructionRefs: ["instruction.react-review"],
      skillRefs: ["skill.react-ui"],
      toolGrantRefs: ["tool.workspace-write"],
      mcpGrantRefs: [],
      vaultLeasePolicyRefs: [],
      inputArtifactRefs: [],
      outputArtifactRefs: ["artifact.web_app"],
      evaluatorProfileRef: "evaluator.web-app",
      recoveryStrategyRefs: [],
      rationale: "Frontend agent uses React skill and workspace write access.",
    }, {
      id: "verify-ui",
      name: "Verify UI",
      responsibility: "Verify the todo web app",
      requirementIds: GOAL_CONTRACT.requirements.map((requirement) => requirement.id),
      dependsOn: ["implement-ui"],
      sliceId: "slice-generated",
      templateSlotRef: "verify",
      nodePromptSpec: {
        nodeType: "verify",
        goal: "Verify the todo web app.",
        requirements: ["Verify the declared todo web app artifact."],
        boundaries: ["Evaluate only the declared artifact."],
        nonGoals: ["Do not change the implementation."],
        deliverableDocuments: [],
        expectedOutputs: [],
        testCases: [{ name: "Todo app verification", expected: "The artifact satisfies the confirmed criteria." }],
        acceptanceCriteria: ["The todo web app satisfies the confirmed criteria."],
        verificationChecks: ["Check the declared artifact against the confirmed criteria."],
      },
      agentDefinitionRef: "agent.frontend-developer",
      agentProfileRef: "profile.generated.todo.implement-ui",
      instructionRefs: ["instruction.react-review"],
      skillRefs: ["skill.react-ui"],
      toolGrantRefs: ["tool.workspace-write"],
      mcpGrantRefs: [],
      vaultLeasePolicyRefs: [],
      inputArtifactRefs: ["artifact.web_app"],
      outputArtifactRefs: [],
      evaluatorProfileRef: "evaluator.web-app",
      recoveryStrategyRefs: [],
      rationale: "Verify the generated implementation after the producer completes.",
    }],
    rejectedCandidates: [],
    generatedComponentProposals: [{
      id: "profile.generated.todo.implement-ui",
      kind: "agent_profile",
      risk: "medium",
      reason: "Generated from graph metadata.",
      validationStatus: "validated",
      agentProfile: {
        workerKind: "execution_worker",
        provider: "pi",
        model: "pi-agent-default",
        thinkingLevel: "high",
        harnessRef: "pi",
        instruction: "Implement the todo web app using the approved React UI skill, workspace write tool, and React review instruction. Produce artifact.web_app.",
        promptTemplateRef: "react-review",
        contextPolicyRef: "policy.software-context-default",
        sessionPolicyRef: "policy.software-session-default",
        memoryScopes: [],
        agentsMdRefs: ["agent.frontend-reviewer"],
        vaultLeasePolicyRefs: [],
        toolPolicy: {
          allowedTools: ["tool.workspace-write"],
          deniedTools: [],
          requiresApprovalFor: [],
        },
        budgetPolicy: {
          maxInputTokens: 120000,
          maxOutputTokens: 8192,
          maxWallTimeSeconds: 900,
        },
        execution: {
          engine: "tork",
          image: "southstar/pi-agent:local",
          command: ["southstar-agent-runner"],
          env: {},
          mounts: [],
          timeoutSeconds: 900,
          infraRetry: { maxAttempts: 1 },
        },
      },
    }],
  };
}

async function seedExecutableGraph(db: Awaited<ReturnType<typeof createTestPostgresDb>>, libraryRoot: string) {
  await seedSoftwarePolicyBundles(db);
  await mkdir(join(libraryRoot, "skills", "react-ui", "references"), { recursive: true });
  await writeFile(join(libraryRoot, "skills", "react-ui", "references", "patterns.md"), "Use controlled inputs.", "utf8");
  await upsertLibraryObject(db, {
    objectKey: "template.dynamic-single-task",
    objectKind: "workflow_template",
    status: "approved",
    headVersionId: "template.dynamic-single-task@1",
    state: { scope: "software", title: "Dynamic Single Task" },
  });
  await upsertLibraryObject(db, {
    objectKey: "agent.frontend-reviewer",
    objectKind: "agent_definition",
    status: "approved",
    headVersionId: "agent.frontend-reviewer@1",
    state: {
      scope: "software",
      title: "Frontend Reviewer",
      body: "Use the frontend reviewer snapshot instructions.",
      runtimeRole: {
        id: "frontend-reviewer",
        responsibility: "Review frontend implementation quality",
        defaultAgentProfileRef: "profile.generated.todo.implement-ui",
        allowedAgentProfileRefs: ["profile.generated.todo.implement-ui"],
        artifactInputs: [],
        artifactOutputs: ["web_app"],
        stopAuthority: "can-reject",
      },
    },
  });
  await upsertLibraryObject(db, {
    objectKey: "capability.frontend-ui",
    objectKind: "capability_spec",
    status: "approved",
    headVersionId: "capability.frontend-ui@1",
    state: { scope: "software", title: "Frontend UI" },
  });
  await upsertLibraryObject(db, {
    objectKey: "agent.frontend-developer",
    objectKind: "agent_definition",
    status: "approved",
    headVersionId: "agent.frontend-developer@1",
    state: {
      scope: "software",
      title: "Frontend Developer",
      body: "Use the frontend developer agent playbook for implementation quality and UI consistency.",
      runtimeRole: {
        id: "frontend-developer",
        responsibility: "Build frontend UI",
        defaultAgentProfileRef: "profile.generated.todo.implement-ui",
        allowedAgentProfileRefs: ["profile.generated.todo.implement-ui"],
        artifactInputs: [],
        artifactOutputs: ["web_app"],
        stopAuthority: "can-suggest",
      },
    },
  });
  await upsertLibraryObject(db, {
    objectKey: "skill.react-ui",
    objectKind: "skill_spec",
    status: "approved",
    headVersionId: "skill.react-ui@1",
    state: {
      scope: "software",
      title: "React UI",
      body: "# Instructions\n\nBuild React UI.",
      assetBundlePath: "library/skills/react-ui",
      allowedTools: ["workspace-write"],
      requiredMounts: ["workspace"],
      mcpRequirements: [],
      artifactContracts: ["artifact.web_app"],
    },
  });
  await upsertLibraryObject(db, {
    objectKey: "tool.workspace-write",
    objectKind: "tool_definition",
    status: "approved",
    headVersionId: "tool.workspace-write@1",
    state: { scope: "global", title: "Workspace Write", runtimeToolNames: ["edit", "write"] },
  });
  await upsertLibraryObject(db, {
    objectKey: "instruction.react-review",
    objectKind: "instruction_template",
    status: "approved",
    headVersionId: "instruction.react-review@1",
    state: { scope: "software", title: "React Review", content: "Use React best practices.", variables: [] },
  });
  await upsertLibraryObject(db, {
    objectKey: "artifact.web_app",
    objectKind: "artifact_contract",
    status: "approved",
    headVersionId: "artifact.web_app@1",
    state: {
      scope: "software",
      title: "Web App",
      artifactType: "web-app",
      requiredFields: ["summary"],
      evidenceFields: ["summary"],
    },
  });
  await upsertLibraryObject(db, {
    objectKey: "evaluator.web-app",
    objectKind: "evaluator_profile",
    status: "approved",
    headVersionId: "evaluator.web-app@1",
    state: {
      scope: "software",
      title: "Web App Evaluator",
      evaluators: [{ id: "web-app-schema", kind: "schema", config: {}, required: true }],
      onFailure: { defaultStrategy: "ask-human" },
    },
  });
  await upsertLibraryEdge(db, { fromObjectKey: "agent.frontend-developer", edgeType: "provides_capability", toObjectKey: "capability.frontend-ui", scope: "software" });
  await upsertLibraryEdge(db, { fromObjectKey: "agent.frontend-developer", edgeType: "uses", toObjectKey: "skill.react-ui", scope: "software" });
  await upsertLibraryEdge(db, { fromObjectKey: "agent.frontend-developer", edgeType: "uses", toObjectKey: "agent.frontend-reviewer", scope: "software" });
  await upsertLibraryEdge(db, { fromObjectKey: "agent.frontend-developer", edgeType: "produces_artifact", toObjectKey: "artifact.web_app", scope: "software" });
  await upsertLibraryEdge(db, { fromObjectKey: "skill.react-ui", edgeType: "requires_tool", toObjectKey: "tool.workspace-write", scope: "software" });
  await upsertLibraryEdge(db, { fromObjectKey: "skill.react-ui", edgeType: "uses_instruction", toObjectKey: "instruction.react-review", scope: "software" });
  await upsertLibraryEdge(db, { fromObjectKey: "evaluator.web-app", edgeType: "validates_artifact", toObjectKey: "artifact.web_app", scope: "software" });
}
