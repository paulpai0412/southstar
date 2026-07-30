import type { SouthstarDb } from "../../../src/v2/db/postgres.ts";
import { upsertLibraryEdge, upsertLibraryObject } from "../../../src/v2/design-library/library-graph-store.ts";
import type { GeneratedAgentProfile, WorkflowCompositionPlan, WorkflowCompositionTask } from "../../../src/v2/design-library/types.ts";
import type { ComposeWorkflowInput, WorkflowComposer } from "../../../src/v2/orchestration/composer.ts";
import type { GoalContractV1 } from "../../../src/v2/orchestration/goal-contract.ts";
import type { GoalDesignPackage } from "../../../src/v2/orchestration/goal-design.ts";
import { softwareGoalContract } from "./goal-contract.ts";

export class DeterministicFixtureComposer implements WorkflowComposer {
  async compose(input: ComposeWorkflowInput): Promise<WorkflowCompositionPlan> {
    return deterministicFixtureComposition(input.goalContract, input.goalDesignPackage);
  }
}

export function deterministicFixtureComposition(
  goalContract: GoalContractV1 = softwareGoalContract(),
  goalDesignPackage?: GoalDesignPackage,
): WorkflowCompositionPlan {
  const requirementIds = goalContract.requirements
    .filter((requirement) => requirement.blocking)
    .map((requirement) => requirement.id);
  const composition: WorkflowCompositionPlan = {
    schemaVersion: "southstar.workflow_composition_plan.v1",
    title: "Software Dynamic Feature Workflow",
    selectedWorkflowTemplateRef: "template.software-feature",
    rationale: "Test fixture selects graph-backed agents and generated node profiles.",
    tasks: [
      task(
        "understand-repo",
        requirementIds,
        [],
        "agent.software-explorer",
        "profile.generated.software-understand-repo",
        ["artifact.implementation_plan"],
        "evaluator.software-plan-quality",
      ),
      task(
        "review-spec",
        requirementIds,
        ["understand-repo"],
        "agent.software-spec-reviewer",
        "profile.generated.software-review-spec",
        ["artifact.implementation_plan"],
        "evaluator.software-plan-quality",
      ),
      task(
        "implement-feature",
        requirementIds,
        ["review-spec"],
        "agent.software-maker",
        "profile.generated.software-implement-feature",
        ["artifact.implementation_report"],
        "evaluator.software-feature-quality",
      ),
      task(
        "verify-feature",
        requirementIds,
        ["understand-repo", "implement-feature"],
        "agent.software-checker",
        "profile.generated.software-verify-feature",
        ["artifact.verification_report"],
        "evaluator.software-verification-quality",
      ),
      task(
        "review-code-quality",
        requirementIds,
        ["understand-repo", "implement-feature"],
        "agent.software-code-quality-reviewer",
        "profile.generated.software-review-code-quality",
        ["artifact.verification_report"],
        "evaluator.software-verification-quality",
      ),
      task(
        "summarize-completion",
        [],
        ["verify-feature", "review-code-quality"],
        "agent.software-summarizer",
        "profile.generated.software-summarize-completion",
        ["artifact.completion_report"],
        "evaluator.software-completion-quality",
      ),
    ],
    rejectedCandidates: [],
    generatedComponentProposals: [
      generatedProfile("profile.generated.software-understand-repo", "Inspect the repository and produce an implementation plan."),
      generatedProfile("profile.generated.software-review-spec", "Review the implementation plan against the requested goal."),
      generatedProfile("profile.generated.software-implement-feature", "Implement the requested feature and report changed behavior."),
      generatedProfile("profile.generated.software-verify-feature", "Verify the feature and produce verification evidence."),
      generatedProfile("profile.generated.software-review-code-quality", "Review code quality and produce verification evidence."),
      generatedProfile("profile.generated.software-summarize-completion", "Summarize the completed workflow and remaining risks."),
    ],
  };
  return goalDesignPackage
    ? alignFixtureCompositionWithGoalDesignPackage(composition, goalDesignPackage)
    : composition;
}

export async function seedDeterministicWorkflowGraph(db: SouthstarDb, scope = "software"): Promise<void> {
  await seedRuntimePolicies(db, scope);
  await upsertLibraryObject(db, {
    objectKey: "template.software-feature",
    objectKind: "workflow_template",
    status: "approved",
    headVersionId: "template.software-feature@test",
    state: { scope, title: "Software Feature Test Template" },
  });
  for (const agentRef of [
    "agent.software-explorer",
    "agent.software-spec-reviewer",
    "agent.software-maker",
    "agent.software-checker",
    "agent.software-code-quality-reviewer",
    "agent.software-summarizer",
  ]) {
    await upsertLibraryObject(db, {
      objectKey: agentRef,
      objectKind: "agent_definition",
      status: "approved",
      headVersionId: `${agentRef}@test`,
      state: { scope, title: titleFromRef(agentRef), runtimeRole: runtimeRoleForAgent(agentRef) },
    });
  }
  for (const artifactRef of [
    "artifact.implementation_plan",
    "artifact.implementation_report",
    "artifact.verification_report",
    "artifact.completion_report",
  ]) {
    await upsertLibraryObject(db, {
      objectKey: artifactRef,
      objectKind: "artifact_contract",
      status: "approved",
      headVersionId: `${artifactRef}@test`,
      state: {
        scope,
        title: titleFromRef(artifactRef),
        artifactType: artifactRef.slice("artifact.".length),
        payloadSchema: {
          type: "object",
          required: ["summary"],
          properties: { summary: { type: "string", minLength: 1 } },
          additionalProperties: false,
        },
        mediaTypes: ["application/json"],
        schemaRef: `southstar.${artifactRef}.v1`,
        provenanceRequirements: ["workspace-artifact"],
      },
    });
  }
  for (const evaluatorRef of [
    "evaluator.software-plan-quality",
    "evaluator.software-feature-quality",
    "evaluator.software-verification-quality",
    "evaluator.software-completion-quality",
  ]) {
    await upsertLibraryObject(db, {
      objectKey: evaluatorRef,
      objectKind: "evaluator_profile",
      status: "approved",
      headVersionId: `${evaluatorRef}@test`,
      state: {
        scope,
        title: titleFromRef(evaluatorRef),
        validatesArtifactRefs: [artifactRefForEvaluator(evaluatorRef)],
        requiredInputs: ["accepted-artifact"],
        verificationModes: ["deterministic"],
        evaluators: [{ id: `${evaluatorRef}-schema`, kind: "schema", config: {}, required: true }],
        verificationProcedures: [{
          id: "procedure.test",
          checkKind: "deterministic",
          instruction: "Verify the accepted task output against the frozen criterion.",
          acceptedArtifactContractRefs: [artifactRefForEvaluator(evaluatorRef)],
          acceptedObservationSchemaRefs: [],
        }],
        independencePolicy: "independent",
        resultSchemaRef: "southstar.requirement_evaluator_result.v2",
        failureClassifications: ["implementation_gap"],
      },
    });
  }
  await upsertLibraryObject(db, {
    objectKey: "skill.software-implementation",
    objectKind: "skill_spec",
    status: "approved",
    headVersionId: "skill.software-implementation@test",
    state: {
      scope,
      title: "Software implementation",
      body: "Implement the linked requirement and report verified changes.",
      allowedTools: ["workspace-write"],
      requiredMounts: ["workspace"],
      mcpRequirements: ["mcp.filesystem-workspace"],
      artifactContracts: ["artifact.implementation_report"],
    },
  });
  await upsertLibraryObject(db, {
    objectKey: "skill.software-verification",
    objectKind: "skill_spec",
    status: "approved",
    headVersionId: "skill.software-verification@test",
    state: {
      scope,
      title: "Software verification",
      body: "Verify the linked requirement and record the observed evidence.",
      allowedTools: ["workspace-read"],
      requiredMounts: ["workspace"],
      mcpRequirements: ["mcp.filesystem-workspace"],
      artifactContracts: ["artifact.verification_report"],
    },
  });
  await upsertLibraryObject(db, {
    objectKey: "tool.workspace-write",
    objectKind: "tool_definition",
    status: "approved",
    headVersionId: "tool.workspace-write@test",
    state: { scope: "global", title: "Workspace write", runtimeToolNames: ["edit", "write"] },
  });
  await upsertLibraryObject(db, {
    objectKey: "mcp.filesystem-workspace",
    objectKind: "mcp_tool_grant",
    status: "approved",
    headVersionId: "mcp.filesystem-workspace@test",
    state: {
      scope: "global",
      title: "Filesystem workspace",
      serverId: "filesystem-workspace",
      transport: "stdio",
      command: "node",
      args: ["/app/mcp-server.js"],
      allowedTools: ["read_file", "write_file"],
    },
  });
  await upsertLibraryEdge(db, { fromObjectKey: "evaluator.software-plan-quality", edgeType: "validates_artifact", toObjectKey: "artifact.implementation_plan", scope });
  await upsertLibraryEdge(db, { fromObjectKey: "evaluator.software-feature-quality", edgeType: "validates_artifact", toObjectKey: "artifact.implementation_report", scope });
  await upsertLibraryEdge(db, { fromObjectKey: "evaluator.software-verification-quality", edgeType: "validates_artifact", toObjectKey: "artifact.verification_report", scope });
  await upsertLibraryEdge(db, { fromObjectKey: "evaluator.software-completion-quality", edgeType: "validates_artifact", toObjectKey: "artifact.completion_report", scope });
  for (const artifactRef of [
    "artifact.implementation_plan",
    "artifact.implementation_report",
    "artifact.verification_report",
    "artifact.completion_report",
  ]) {
    await upsertLibraryEdge(db, {
      fromObjectKey: "evaluator.software-feature-quality",
      edgeType: "validates_artifact",
      toObjectKey: artifactRef,
      scope,
    });
  }
}

function artifactRefForEvaluator(evaluatorRef: string): string {
  if (evaluatorRef.includes("plan")) return "artifact.implementation_plan";
  if (evaluatorRef.includes("verification")) return "artifact.verification_report";
  if (evaluatorRef.includes("completion")) return "artifact.completion_report";
  return "artifact.implementation_report";
}

export async function seedRuntimePolicies(db: SouthstarDb, scope: string): Promise<void> {
  const policies = [
    {
      objectKey: "policy.software-memory-default",
      state: {
        scope,
        title: "Runtime memory policy",
        policyKind: "memory",
        providerRef: "postgres",
        scopes: [scope, "workspace", "run"],
        maxInjectedTokens: 1500,
        maxCandidates: 5,
        requireWriteApproval: true,
        allowedKinds: ["preference", "architecture_decision", "domain_pattern", "failure_lesson", "artifact_summary", "workflow_learning"],
        ranking: { relevanceWeight: 0.5, recencyWeight: 0.2, successWeight: 0.2, confidenceWeight: 0.1 },
        compression: { strategy: "none", maxTokensPerMemory: 800 },
      },
    },
    {
      objectKey: "policy.software-context-default",
      state: {
        scope,
        title: "Runtime context policy",
        policyKind: "context",
        maxInputTokens: 120000,
        memoryPolicyRef: "policy.software-memory-default",
        includeAgentsMd: true,
        includeWorkspaceSummary: true,
      },
    },
    {
      objectKey: "policy.software-session-default",
      state: {
        scope,
        title: "Runtime session policy",
        policyKind: "session",
        checkpointOn: ["task-start", "artifact-accepted", "before-recovery"],
        allowFork: true,
        allowReset: true,
        allowRollback: true,
      },
    },
    {
      objectKey: "policy.software-workspace-default",
      state: {
        scope,
        title: "Runtime workspace policy",
        policyKind: "workspace",
        provider: "git",
        snapshotAtTaskStart: true,
        snapshotAtAcceptedArtifact: true,
        forkOnCheckerReject: true,
        rollbackOnTestFailure: true,
      },
    },
  ] as const;
  for (const policy of policies) {
    await upsertLibraryObject(db, {
      objectKey: policy.objectKey,
      objectKind: "policy_bundle",
      status: "approved",
      headVersionId: `${policy.objectKey}@test`,
      state: policy.state,
    });
  }
}

function runtimeRoleForAgent(agentRef: string): Record<string, unknown> {
  const roles: Record<string, Record<string, unknown>> = {
    "agent.software-explorer": {
      id: "explorer",
      responsibility: "Inspect the repository and produce a scoped implementation plan.",
      defaultAgentProfileRef: "profile.generated.software-understand-repo",
      allowedAgentProfileRefs: ["profile.generated.software-understand-repo"],
      artifactInputs: [],
      artifactOutputs: ["implementation_plan"],
      stopAuthority: "can-suggest",
    },
    "agent.software-spec-reviewer": {
      id: "spec-reviewer",
      responsibility: "Review the implementation plan for missing requirements and execution risk.",
      defaultAgentProfileRef: "profile.generated.software-review-spec",
      allowedAgentProfileRefs: ["profile.generated.software-review-spec"],
      artifactInputs: ["implementation_plan"],
      artifactOutputs: ["implementation_plan"],
      stopAuthority: "can-reject",
    },
    "agent.software-maker": {
      id: "maker",
      responsibility: "Implement the requested feature and provide code-change evidence.",
      defaultAgentProfileRef: "profile.generated.software-implement-feature",
      allowedAgentProfileRefs: ["profile.generated.software-implement-feature"],
      artifactInputs: ["implementation_plan"],
      artifactOutputs: ["implementation_report"],
      stopAuthority: "none",
    },
    "agent.software-checker": {
      id: "checker",
      responsibility: "Verify implementation behavior and test outcomes.",
      defaultAgentProfileRef: "profile.generated.software-verify-feature",
      allowedAgentProfileRefs: ["profile.generated.software-verify-feature"],
      artifactInputs: ["implementation_report"],
      artifactOutputs: ["verification_report"],
      stopAuthority: "can-reject",
    },
    "agent.software-code-quality-reviewer": {
      id: "code-quality-reviewer",
      responsibility: "Assess maintainability, style, and regression risk of the implementation.",
      defaultAgentProfileRef: "profile.generated.software-review-code-quality",
      allowedAgentProfileRefs: ["profile.generated.software-review-code-quality"],
      artifactInputs: ["implementation_report"],
      artifactOutputs: ["verification_report"],
      stopAuthority: "can-reject",
    },
    "agent.software-summarizer": {
      id: "summarizer",
      responsibility: "Synthesize completed work, verification, and follow-up notes.",
      defaultAgentProfileRef: "profile.generated.software-summarize-completion",
      allowedAgentProfileRefs: ["profile.generated.software-summarize-completion"],
      artifactInputs: ["verification_report"],
      artifactOutputs: ["completion_report"],
      stopAuthority: "can-accept",
    },
  };
  const role = roles[agentRef];
  if (!role) throw new Error(`missing deterministic runtime role fixture: ${agentRef}`);
  return role;
}

export function alignFixtureCompositionWithGoalDesignPackage(
  composition: WorkflowCompositionPlan,
  goalDesignPackage: GoalDesignPackage,
): WorkflowCompositionPlan {
  const firstSliceId = goalDesignPackage.slicePlan.slices[0]?.id;
  const producerIds = new Set(composition.tasks
    .filter((task) => task.nodePromptSpec?.nodeType === "implement")
    .map((task) => task.id));
  return {
    ...composition,
    tasks: composition.tasks.map((task) => {
      const requirementIds = [...task.requirementIds];
      const binding = goalDesignPackage.validationBindings.find((candidate) =>
        requirementIds.includes(candidate.requirementId)
      );
      const sliceId = goalDesignPackage.slicePlan.slices.find((slice) =>
        requirementIds.some((requirementId) => slice.requirementIds.includes(requirementId))
      )?.id ?? firstSliceId;
      const nodePromptSpec = task.nodePromptSpec
        && (task.nodePromptSpec.nodeType === "verify" || task.nodePromptSpec.nodeType === "review")
        && [...producerIds].some((producerId) => !task.dependsOn.includes(producerId))
        ? {
            ...task.nodePromptSpec,
            nodeType: "plan" as const,
            planningQuestions: ["What work and evidence are required?"],
          }
        : task.nodePromptSpec;
      const validationTask = nodePromptSpec?.nodeType === "verify" || nodePromptSpec?.nodeType === "review";
      const criterionBinding = binding?.criterionBindings.find((candidate) => (
        task.outputArtifactRefs.includes(candidate.artifactContractRef)
      )) ?? (validationTask ? binding?.criterionBindings[0] : undefined);
      const outputArtifactRefs = validationTask && criterionBinding
        ? [criterionBinding.artifactContractRef]
        : task.outputArtifactRefs;
      const { evaluatorProfileRef: _evaluatorProfileRef, ...taskWithoutEvaluator } = task;
      return {
        ...taskWithoutEvaluator,
        requirementIds,
        outputArtifactRefs,
        ...(sliceId ? { sliceId } : {}),
        ...(nodePromptSpec
          ? { nodePromptSpec: { ...nodePromptSpec, expectedOutputs: outputArtifactRefs } }
          : {}),
        ...(validationTask && criterionBinding
          ? { evaluatorProfileRef: criterionBinding.evaluatorProfileRef }
          : {}),
      };
    }),
  };
}

function task(
  id: string,
  requirementIds: string[],
  dependsOn: string[],
  agentDefinitionRef: string,
  agentProfileRef: string,
  outputArtifactRefs: string[],
  evaluatorProfileRef: string,
): WorkflowCompositionTask {
  const name = id
    .split("-")
    .map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`)
    .join(" ");
  const nodePromptSpec = fixtureNodePromptSpec(id, name, outputArtifactRefs);
  const validationTask = nodePromptSpec.nodeType === "verify" || nodePromptSpec.nodeType === "review";
  return {
    id,
    name,
    responsibility: id,
    requirementIds,
    nodePromptSpec,
    dependsOn,
    templateSlotRef: id,
    agentDefinitionRef,
    agentProfileRef,
    instructionRefs: [],
    skillRefs: [],
    toolGrantRefs: [],
    mcpGrantRefs: [],
    vaultLeasePolicyRefs: [],
    inputArtifactRefs: [],
    outputArtifactRefs,
    ...(validationTask ? { evaluatorProfileRef } : {}),
    rationale: `Select ${agentProfileRef} for ${id}`,
  };
}

function fixtureNodePromptSpec(
  id: string,
  name: string,
  expectedOutputs: string[],
): NonNullable<WorkflowCompositionTask["nodePromptSpec"]> {
  const nodeType = id.startsWith("understand-")
    ? "plan"
    : id.startsWith("implement-")
      ? "implement"
      : id.startsWith("verify-")
        ? "verify"
        : id.startsWith("review-")
          ? "review"
          : id.startsWith("summarize-")
            ? "summary"
            : "general";
  return {
    nodeType,
    goal: `${name}: complete the task responsibility.`,
    requirements: ["Satisfy the linked Goal Contract requirement."],
    boundaries: ["Stay within the declared task responsibility."],
    nonGoals: ["Do not perform unrelated workflow work."],
    deliverableDocuments: [],
    expectedOutputs,
    testCases: [],
    acceptanceCriteria: ["Produce the declared task output with evidence."],
    ...(nodeType === "plan" ? { planningQuestions: ["What work and evidence are required?"] } : {}),
    ...(nodeType === "implement" ? { implementationScope: ["Implement only the linked requirement."] } : {}),
    ...(nodeType === "verify" ? { verificationChecks: ["Verify the linked requirement and its artifacts."] } : {}),
    ...(nodeType === "review" ? { reviewChecklist: ["Review requirement coverage, quality, and risk."] } : {}),
    ...(nodeType === "summary" ? { summarySections: ["completed work", "verification", "risks"] } : {}),
  };
}

function generatedProfile(id: string, instruction: string): WorkflowCompositionPlan["generatedComponentProposals"][number] {
  return {
    id,
    kind: "agent_profile",
    risk: "medium",
    reason: "Test fixture generated from graph-backed primitives.",
    validationStatus: "validated",
    agentProfile: generatedAgentProfile(instruction),
  };
}

function generatedAgentProfile(instruction: string): GeneratedAgentProfile {
  return {
    workerKind: "execution_worker",
    provider: "pi",
    model: "pi-agent-default",
    thinkingLevel: "high",
    harnessRef: "pi",
    instruction,
    promptTemplateRef: "graph-generated",
    contextPolicyRef: "policy.software-context-default",
    sessionPolicyRef: "policy.software-session-default",
    memoryScopes: [],
    agentsMdRefs: [],
    vaultLeasePolicyRefs: [],
    toolPolicy: {
      allowedTools: [],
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
  };
}

function titleFromRef(ref: string): string {
  return ref
    .split(".")
    .at(-1)!
    .split(/[-_]+/g)
    .map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`)
    .join(" ");
}
