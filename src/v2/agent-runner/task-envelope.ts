import type { HarnessDefinition } from "../manifests/types.ts";
import type { AgentProfile, ArtifactContract, EvaluatorPipelineDefinition, RoleDefinition } from "../design-library/runtime-types.ts";
import type { ResolvedSkillSnapshot } from "../skills/types.ts";
import type { ContextPacket, ContextBlock } from "../context/types.ts";
import type { ToolProxyPolicyPayload } from "../tool-proxy/types.ts";
import type { FrozenTaskResultContract } from "./task-result-contract.ts";

export type MemorySnapshot = {
  items: Array<{ id: string; body: unknown }>;
  capturedAt: string;
};

export type VaultLeaseInput = {
  leaseRef: string;
  mountAs: "env" | "file";
  secretValue?: string;
};

export type McpGrantInput = {
  serverId: string;
  allowedTools: string[];
};

export type McpRuntimeConfig = {
  schemaVersion: "southstar.mcp_runtime_config.v1";
  runId: string;
  taskId: string;
  servers: McpRuntimeServerConfig[];
  policy: {
    failClosed: true;
    secretsMaterializedByVault: true;
    configContainsSecretValues: false;
  };
};

export type McpRuntimeServerConfig = {
  serverId: string;
  transport: "stdio";
  allowedTools: string[];
  command: {
    argv: string[];
    cwd?: string;
  };
  env?: Record<string, string>;
  envFromVault: Array<{
    name: string;
    leaseRef: string;
    key?: string;
  }>;
  configFiles?: Array<{
    path: string;
    leaseRef?: string;
    readonly?: boolean;
  }>;
};

export type WorkspaceHandle = {
  repoRoot: string;
  worktreePath: string;
  hostMountPath?: string;
};

export type WorkspaceSnapshotRef = {
  provider: "git" | string;
  repoRoot: string;
  commitSha?: string;
  ref?: string;
};

export type TaskEnvelopeV2 = {
  schemaVersion: "southstar.task-envelope.v2";
  runId: string;
  workflowId: string;
  taskId: string;
  domain: string;
  intent: string;
  role: RoleDefinition;
  agentProfile: AgentProfile;
  harness: HarnessDefinition;
  contextPacket: ContextPacket;
  agentPrompt: string;
  skills: ResolvedSkillSnapshot[];
  mcpGrants: McpGrantInput[];
  mcpRuntimeConfig?: McpRuntimeConfig;
  vaultLeases: Array<Omit<VaultLeaseInput, "secretValue">>;
  toolProxyPolicy?: ToolProxyPolicyPayload;
  materializedLibraryRefs?: {
    instructionRefs: string[];
    skillRefs: string[];
    toolGrantRefs: string[];
    mcpGrantRefs: string[];
    vaultLeasePolicyRefs: string[];
  };
  artifactContracts: ArtifactContract[];
  /** Frozen executable submission contract. Every runnable task must carry one. */
  resultContract: FrozenTaskResultContract;
  evaluatorPipeline?: EvaluatorPipelineDefinition;
  session: { sessionId: string; baseCheckpointId?: string; maxRepairAttempts: number };
  workspace?: { handle: WorkspaceHandle; baseSnapshotRef?: WorkspaceSnapshotRef };
};

export function buildTaskEnvelopeV2(input: Omit<TaskEnvelopeV2, "schemaVersion" | "agentPrompt"> & { agentPrompt?: string }): TaskEnvelopeV2 {
  if (!input.resultContract) throw new Error(`task ${input.taskId} is missing frozen result contract`);
  if (!Number.isInteger(input.session.maxRepairAttempts) || input.session.maxRepairAttempts < 1) {
    throw new Error(`task ${input.taskId} requires a positive maxRepairAttempts policy`);
  }
  return {
    ...input,
    schemaVersion: "southstar.task-envelope.v2",
    agentPrompt: input.agentPrompt ?? renderContextPacketPrompt(input.contextPacket, {
      role: input.role,
      agentProfile: input.agentProfile,
      mcpGrants: input.mcpGrants,
      toolProxyPolicy: input.toolProxyPolicy,
      materializedLibraryRefs: input.materializedLibraryRefs,
      artifactContracts: input.artifactContracts,
      resultContract: input.resultContract,
      evaluatorPipeline: input.evaluatorPipeline,
    }),
    vaultLeases: input.vaultLeases.map((lease) => ({ leaseRef: lease.leaseRef, mountAs: lease.mountAs })),
  };
}

export function refreshTaskEnvelopeV2Prompt(envelope: TaskEnvelopeV2): TaskEnvelopeV2 {
  return {
    ...envelope,
    agentPrompt: renderContextPacketPrompt(envelope.contextPacket, {
      role: envelope.role,
      agentProfile: envelope.agentProfile,
      mcpGrants: envelope.mcpGrants,
      toolProxyPolicy: envelope.toolProxyPolicy,
      materializedLibraryRefs: envelope.materializedLibraryRefs,
      artifactContracts: envelope.artifactContracts,
      resultContract: envelope.resultContract,
      evaluatorPipeline: envelope.evaluatorPipeline,
    }),
  };
}

function renderContextPacketPrompt(
  packet: ContextPacket,
  input: {
    role: RoleDefinition;
    agentProfile: AgentProfile;
    mcpGrants: McpGrantInput[];
    toolProxyPolicy?: ToolProxyPolicyPayload;
    materializedLibraryRefs?: TaskEnvelopeV2["materializedLibraryRefs"];
    artifactContracts: ArtifactContract[];
    resultContract: FrozenTaskResultContract;
    evaluatorPipeline?: EvaluatorPipelineDefinition;
  },
): string {
  return [
    "You are a Southstar container agent running inside a Tork task.",
    `ContextPacket: ${packet.id}`,
    `Run: ${packet.runId}`,
    `Task: ${packet.taskId}`,
    `Attempt: ${packet.executionAttempt}`,
    `Role: ${input.role.id}`,
    input.role.responsibility,
    `Agent profile: ${input.agentProfile.id}`,
    input.agentProfile.model ? `Model: ${input.agentProfile.model}` : "",
    "Southstar runtime owns workflow orchestration, session state, evaluator execution, and stop-condition decisions. Complete only this task's artifact and repository work; do not try to modify or operate Southstar runtime internals unless the task explicitly asks for runtime code changes.",
    "Command lifecycle: every command must be bounded and must clean up any server or child process it starts. When a check needs a local service, run the service in a separate process, wait for readiness with a bounded retry, run the check, and terminate the service in finally/trap cleanup. Never use a synchronous child-process call from the same event loop that is hosting the service, because the service cannot answer while that event loop is blocked.",
    "",
    "Task goal:",
    packet.taskGoal,
    formatGoalRequirementContext(packet.goalRequirementContext),
    formatNodePromptSpec(packet.nodePromptSpec),
    "",
    "Role instruction:",
    packet.roleInstruction,
    formatBlocks("Agents.md", packet.agentsMdBlocks),
    formatBlocks("Memory", packet.selectedMemories),
    formatBlocks("Knowledge Cards", packet.selectedKnowledgeCards ?? []),
    formatPriorArtifacts(packet.priorArtifacts),
    formatPriorObservations(packet.priorObservations ?? []),
    formatUiInteractionContracts(packet.uiInteractionContracts ?? []),
    formatBlocks("Checkpoint", packet.checkpointSummary ? [packet.checkpointSummary] : []),
    formatBlocks("Failure", packet.failureSummary ? [packet.failureSummary] : []),
    formatBlocks("Workspace", packet.workspaceSummary ? [packet.workspaceSummary] : []),
    formatBlocks("Skills", packet.skillInstructions),
    formatBlocks("MCP grants", packet.mcpGrantSummary),
    formatRuntimeGrantContract(input),
    formatResultContract(input.resultContract),
    formatArtifactContracts(input.artifactContracts),
    "",
    formatEvaluatorPipelineContract(input.evaluatorPipeline),
    `Forbidden actions: ${packet.forbiddenActions.length > 0 ? packet.forbiddenActions.join(", ") : "none"}`,
    "Do not return task-result JSON in assistant text; call submit_task_result exactly once before finishing.",
  ].filter((line) => line !== "").join("\n");
}

function formatResultContract(contract: FrozenTaskResultContract): string {
  return [
    "Frozen task result contract:",
    `- schemaVersion: ${contract.schemaVersion}`,
    `- contractHash: ${contract.contractHash}`,
    `- output binding: ${contract.outputBinding?.id ?? "none"}`,
    `- observation bindings: ${contract.observationBindings.map((binding) => binding.id).join(", ") || "none"}`,
    `- decision bindings: ${contract.decisionBindings.map((binding) => `${binding.id} (${binding.criterionId})`).join(", ") || "none"}`,
    "Submit the task result only through the host-provided submit_task_result tool. Do not return a raw JSON result in assistant text.",
  ].join("\n");
}

function formatGoalRequirementContext(context: ContextPacket["goalRequirementContext"]): string {
  if (!context) return "";
  return [
    "",
    "Frozen Goal requirement context:",
    `Goal Contract hash: ${context.goalContractHash}`,
    `This task owns requirement IDs: ${context.targetRequirementIds.length > 0 ? context.targetRequirementIds.join(", ") : "none"}`,
    `Complete blocking requirement IDs: ${context.blockingRequirementIds.join(", ")}`,
    "The complete blocking requirement ID list is host-authoritative. If this task says every/all blocking requirement, use exactly this complete list; never validate coverage against a self-declared subset.",
    `Requirement catalog: ${JSON.stringify(context.requirements)}`,
  ].join("\n");
}

function formatUiInteractionContracts(contracts: NonNullable<ContextPacket["uiInteractionContracts"]>): string {
  if (contracts.length === 0) return "";
  return [
    "",
    "UI Interaction Contracts:",
    "These confirmed, hash-bound structures are the executable UI contract. Use each element.id as the exact host-observable target and each action.triggerElementId for its interaction. Do not rename, alias, substitute, infer, or rewrite evidence selectors; any missing or mismatched target is contract_nonconformance and must fail closed.",
    ...contracts.map((contract) => [
      `Contract ${contract.id} revision ${contract.revision} hash ${contract.contractHash}`,
      `Requirement IDs: ${contract.requirementIds.join(", ")}`,
      `Screens: ${contract.screens.map((screen) => screen.id).join(", ")}`,
      `Structured contract: ${JSON.stringify({
        screens: contract.screens.map((screen) => ({
          id: screen.id,
          title: screen.title,
          purpose: screen.purpose,
          layout: screen.layout,
          elements: screen.elements,
          states: screen.states,
          actions: screen.actions,
          responsiveRules: screen.responsiveRules,
          accessibilityRules: screen.accessibilityRules,
        })),
        flows: contract.flows,
        criterionBindings: contract.criterionBindings,
      })}`,
    ].join("\n")),
  ].join("\n");
}

function formatNodePromptSpec(spec: ContextPacket["nodePromptSpec"]): string {
  if (!spec) return "";
  return [
    "",
    "Node prompt spec:",
    `Node type: ${spec.nodeType}`,
    `Goal: ${spec.goal}`,
    formatList("Requirements", spec.requirements),
    formatList("Boundaries", spec.boundaries),
    formatList("Non-goals", spec.nonGoals),
    formatDeliverableDocuments(spec.deliverableDocuments),
    formatList("Expected outputs", spec.expectedOutputs),
    formatTestCases(spec.testCases),
    formatList("Acceptance criteria", spec.acceptanceCriteria),
    spec.failureReportContract ? `Failure report contract: ${spec.failureReportContract}` : "",
    formatList("Planning questions", spec.planningQuestions ?? []),
    formatList("Decision criteria", spec.decisionCriteria ?? []),
    spec.planArtifactContract ? `Plan artifact contract: ${spec.planArtifactContract}` : "",
    formatList("Implementation scope", spec.implementationScope ?? []),
    formatList("Files likely to touch", spec.filesLikelyToTouch ?? []),
    formatList("Verification checks", spec.verificationChecks ?? []),
    spec.failureArtifactContract ? `Failure artifact contract: ${spec.failureArtifactContract}` : "",
    formatList("Repair inputs", spec.repairInputs ?? []),
    formatList("Must preserve", spec.mustPreserve ?? []),
    formatList("Reverification checks", spec.reverificationChecks ?? []),
    formatList("Review checklist", spec.reviewChecklist ?? []),
    formatList("Risk criteria", spec.riskCriteria ?? []),
    formatList("Summary sections", spec.summarySections ?? []),
    formatList("Handoff criteria", spec.handoffCriteria ?? []),
  ].filter((line) => line !== "").join("\n");
}

function formatDeliverableDocuments(documents: NonNullable<ContextPacket["nodePromptSpec"]>["deliverableDocuments"]): string {
  if (documents.length === 0) return "";
  return [
    "Deliverable documents:",
    ...documents.map((document) =>
      `- ${document.kind}: ${document.title} (${document.format}, ${document.required ? "required" : "optional"}) - ${document.description}`
    ),
  ].join("\n");
}

function formatList(title: string, values: string[]): string {
  if (values.length === 0) return "";
  return [`${title}:`, ...values.map((value) => `- ${value}`)].join("\n");
}

function formatTestCases(testCases: NonNullable<ContextPacket["nodePromptSpec"]>["testCases"]): string {
  if (testCases.length === 0) return "";
  return [
    "Test cases:",
    ...testCases.map((testCase) => [
      `- ${testCase.name}`,
      testCase.command ? `  Command: ${testCase.command}` : "",
      testCase.given ? `  Given: ${testCase.given}` : "",
      testCase.when ? `  When: ${testCase.when}` : "",
      testCase.then ? `  Then: ${testCase.then}` : "",
      `  Expected: ${testCase.expected}`,
    ].filter((line) => line !== "").join("\n")),
  ].join("\n");
}

function formatBlocks(title: string, blocks: ContextBlock[]): string {
  if (blocks.length === 0) return "";
  return ["", `${title}:`, ...blocks.map((block) => `- ${block.text}`)].join("\n");
}

function formatPriorArtifacts(blocks: ContextBlock[]): string {
  if (blocks.length === 0) return "";
  return [
    "",
    "Prior artifacts:",
    ...blocks.flatMap((block) => [
      `- ArtifactRef: ${requiredContextRef(block, "artifact")}`,
      `  ${block.text}`,
    ]),
    "Use upstream artifact references only when they appear in the frozen task result contract. For a decision's evidenceRefs, submit exactly the ArtifactRef value shown above (the accepted artifact resource key, typically artifact_ref:...); nested file paths or *Ref values inside the artifact payload are content pointers, not host evidence refs. Never invent, alias, or recreate evidence.",
  ].join("\n");
}

function formatPriorObservations(blocks: ContextBlock[]): string {
  if (blocks.length === 0) return "";
  return [
    "",
    "Prior host observations:",
    ...blocks.flatMap((block) => [
      `- ObservationRef: ${requiredContextRef(block, "observation")}`,
      `  ${block.text}`,
    ]),
    "Cite an ObservationRef exactly as shown only when its schemaRef is accepted by the frozen decision binding. Do not copy nested payload refs or invent observations.",
  ].join("\n");
}

function requiredContextRef(block: ContextBlock, sourceType: "artifact" | "observation"): string {
  const sourceRef = block.sourceRef?.trim();
  if (!sourceRef) throw new Error(`${sourceType} context block ${block.id} is missing sourceRef`);
  return sourceRef;
}


function formatRuntimeGrantContract(input: {
  mcpGrants: McpGrantInput[];
  toolProxyPolicy?: ToolProxyPolicyPayload;
  materializedLibraryRefs?: TaskEnvelopeV2["materializedLibraryRefs"];
}): string {
  const lines = [
    "",
    "Runtime grants:",
    "The task bundle is mounted read-only under /southstar-runs/<runId>/<taskId> in the container.",
    "Use tools and MCP servers only when they are granted here. These entries are grant policy, not bundled tool or MCP server implementations.",
    "Grant files can include: agent-profile/profile.json, context-packet.json, runtime-manifest.json, tools/tool-policy.json, mcp/grants.json, mcp/runtime-config.json, skills/<skillId>/SKILL.md.",
  ];
  if (input.toolProxyPolicy) {
    lines.push(`Allowed tools: ${input.toolProxyPolicy.allowedTools.length > 0 ? input.toolProxyPolicy.allowedTools.join(", ") : "none"}.`);
    lines.push(`Required proxy tools: ${input.toolProxyPolicy.requiredProxyTools.length > 0 ? input.toolProxyPolicy.requiredProxyTools.join(", ") : "none"}.`);
  }
  if (input.mcpGrants.length > 0) {
    lines.push(
      ...input.mcpGrants.map((grant) =>
        `MCP grant ${grant.serverId}: ${grant.allowedTools.length > 0 ? grant.allowedTools.join(", ") : "no tools"}.`
      ),
    );
  }
  const refs = input.materializedLibraryRefs;
  if (refs) {
    const selectedRefs = [
      ...refs.instructionRefs,
      ...refs.skillRefs,
      ...refs.toolGrantRefs,
      ...refs.mcpGrantRefs,
      ...refs.vaultLeasePolicyRefs,
    ];
    lines.push(`Materialized library refs: ${selectedRefs.length > 0 ? selectedRefs.join(", ") : "none"}.`);
  }
  return lines.join("\n");
}

function formatArtifactContracts(contracts: ArtifactContract[]): string {
  if (contracts.length === 0) return "";
  return [
    "",
    "Artifact contracts:",
    ...contracts.map((contract) => [
      `- ${contract.id}: ${contract.artifactType}`,
      `  - schemaRef: ${contract.schemaRef}`,
      `  - mediaTypes: ${contract.mediaTypes.join(", ")}`,
      `  - provenanceRequirements: ${contract.provenanceRequirements.join(", ")}`,
      `  - libraryVersionRef: ${contract.libraryVersionRef}`,
    ].join("\n")),
  ].join("\n");
}

function formatEvaluatorPipelineContract(
  pipeline: EvaluatorPipelineDefinition | undefined,
): string {
  if (!pipeline) return "Evaluator pipeline: none (this task is not a validation node).";
  const criterionSteps = pipeline.evaluators
    .map((step) => ({ step, config: step.config as Record<string, unknown> }))
    .filter(({ config }) => typeof config.criterionId === "string" && config.criterionId.length > 0);
  if (criterionSteps.length === 0) return `Evaluator pipeline: ${pipeline.id}`;
  return [
    `Evaluator pipeline: ${pipeline.id}`,
    `Evaluator profile ref: ${pipeline.libraryObjectRef ?? pipeline.id}`,
    `Evaluator profile version: ${pipeline.libraryVersionRef ?? "missing"}`,
    "Decision bindings are frozen in the task result contract. Submit exactly one decision for every binding; the host validates binding IDs, criterion IDs, verdicts, and accepted evidence lineage.",
    ...criterionSteps.flatMap(({ config }) => {
      const verificationMode = typeof config.verificationMode === "string" ? config.verificationMode : "missing";
      const instruction = typeof config.instruction === "string" ? config.instruction.trim() : "";
      const acceptedArtifactContractRefs = Array.isArray(config.acceptedArtifactContractRefs)
        ? config.acceptedArtifactContractRefs.filter((value): value is string => typeof value === "string")
        : [];
      const acceptedObservationSchemaRefs = Array.isArray(config.acceptedObservationSchemaRefs)
        ? config.acceptedObservationSchemaRefs.filter((value): value is string => typeof value === "string")
        : [];
      return [
        `- ${String(config.criterionId)}: ${String(config.acceptanceCriterion ?? "")}; verification mode: ${verificationMode}.`,
        `  Accepted artifact contracts: ${acceptedArtifactContractRefs.join(", ") || "none"}; accepted observation schemas: ${acceptedObservationSchemaRefs.join(", ") || "none"}.`,
        ...(acceptedArtifactContractRefs.length > 0
          ? ["  A passed decision must cite at least one exact available ArtifactRef for each accepted artifact contract listed above."]
          : []),
        ...(acceptedObservationSchemaRefs.length > 0
          ? ["  A passed decision must cite at least one exact available ObservationRef for each accepted observation schema listed above."]
          : []),
        ...(acceptedArtifactContractRefs.length > 0 || acceptedObservationSchemaRefs.length > 0
          ? ["  Use the exact refs shown under Prior artifacts and Prior host observations; a schema or contract name alone is not an evidence ref."]
          : []),
        ...(instruction ? [`  Procedure: ${instruction}`] : []),
        "  Use only evidence references accepted by this decision binding; the host observation/artifact store is authoritative.",
      ];
    }),
  ].join("\n");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
