import { createHash } from "node:crypto";
import type { SouthstarDb } from "../db/postgres.ts";
import type {
  CandidatePacket,
  GeneratedAgentProfile,
  GeneratedComponentProposal,
  WorkflowCompositionPlan,
  WorkflowCompositionTask,
  WorkflowNodePromptSpec,
  WorkflowCompositionValidationResult,
} from "../design-library/types.ts";
import { findLibraryObjectByKey } from "../design-library/library-graph-store.ts";
import { contentHashForPayload } from "../design-library/canonical-json.ts";
import { assertJsonSchema } from "../design-library/json-schema.ts";
import type {
  AgentProfile,
  ArtifactContract,
  ContextPolicyDefinition,
  EvaluatorPipelineDefinition,
  EvaluatorStepDefinition,
  MemoryPolicyDefinition,
  RoleDefinition,
  SessionPolicyDefinition,
  WorkspacePolicyDefinition,
} from "../design-library/runtime-types.ts";
import type { LibraryObjectSummary } from "../design-library/types.ts";
import type { LibraryObjectVersionRef, SouthstarWorkflowManifest, TaskExecutionSpec, WorkflowTaskDefinition } from "../manifests/types.ts";
import { freezeTaskResultContract, type FrozenDecisionBinding, type FrozenObservationBinding } from "../agent-runner/task-result-contract.ts";
import {
  collectSelectedObjectVersionRefs,
  collectSelectedRefs,
  isLibraryBackedRef,
  summarizeCandidates,
  type CandidateSelectionSummary,
} from "./composition-selection-summary.ts";
import { validateWorkflowCompositionPlan } from "./composition-validator.ts";
import {
  buildGoalRequirementCoverage,
  type GoalRequirementCoverageV2,
} from "./goal-requirement-coverage.ts";
import {
  goalContractHash,
  requirementSpecFromGoalContract,
  type GoalContractV1,
} from "./goal-contract.ts";
import type { GoalDesignPackage } from "./goal-design.ts";
import { runtimeBindingCapabilitiesFromEnv, type RuntimeBindingCapabilities } from "./runtime-binding-capabilities.ts";
import { acceptWorkflowComposition } from "./manifest-acceptance.ts";

export type CompileWorkflowCompositionInput = {
  runId: string;
  goalPrompt: string;
  goalContract: GoalContractV1;
  candidatePacket: CandidatePacket;
  composition: WorkflowCompositionPlan;
  goalDesignPackage: GoalDesignPackage;
  targetRequirementIds?: string[];
  scope?: string;
  manifestDomain?: string;
  runtimeBindingCapabilities?: RuntimeBindingCapabilities;
};

export type OrchestrationSnapshotV1 = {
  schemaVersion: "southstar.orchestration_snapshot.v1";
  draftId: string;
  requirementSpec: CandidatePacket["requirementSpec"];
  goalContractHash: string;
  candidatePacketHash: string;
  candidateSummary: CandidateSelectionSummary;
  selectedCompositionPlan: WorkflowCompositionPlan;
  validation: WorkflowCompositionValidationResult;
  compiler: {
    version: "library-constrained-compiler-v1";
    manifestHash: string;
    selectedLibraryRefs: string[];
    libraryVersionRefs: string[];
    libraryObjectVersionRefs: LibraryObjectVersionRef[];
  };
};

export type CompiledWorkflowComposition = {
  workflow: SouthstarWorkflowManifest;
  goalRequirementCoverage: GoalRequirementCoverageV2;
  orchestrationSnapshot: OrchestrationSnapshotV1;
};

export async function compileWorkflowComposition(
  db: SouthstarDb,
  input: CompileWorkflowCompositionInput,
): Promise<CompiledWorkflowComposition> {
  if (!input.goalDesignPackage || input.goalDesignPackage.schemaVersion !== "southstar.goal_design_package.v3") {
    throw new Error("Workflow composition requires southstar.goal_design_package.v3");
  }
  const goalDomain = nonEmptyString(input.goalContract.domain)
    ?? nonEmptyString(input.goalDesignPackage?.goalContract.domain);
  const explicitScope = nonEmptyString(input.scope);
  const libraryScope = required(explicitScope ?? goalDomain, "workflow composition requires an explicit Library scope or goal domain");
  const manifestDomain = required(
    nonEmptyString(input.manifestDomain) ?? explicitScope ?? goalDomain,
    "workflow composition requires an explicit manifest domain",
  );
  const taskDomain = manifestDomain;
  const validation = await validateWorkflowCompositionPlan(db, input.candidatePacket, input.composition, {
    scope: libraryScope,
    goalContract: input.goalContract,
    goalDesignPackage: input.goalDesignPackage,
    targetRequirementIds: input.targetRequirementIds,
    runtimeBindingCapabilities: input.runtimeBindingCapabilities ?? runtimeBindingCapabilitiesFromEnv(),
  });
  if (!validation.ok) {
    throw new Error(`workflow composition failed validation: ${JSON.stringify(validation.issues)}`);
  }

  const { byAgentRef: rolesByAgentRef, byRoleId: resolvedRoles } = await resolveRuntimeRoles(db, input.composition);
  const runtimeProfiles = await resolveRuntimeProfiles(db, input.composition);
  const { byProfileRef: profilesByRef, byProfileId: resolvedProfiles } = runtimeProfiles;
  const runtimePolicies = await resolveRuntimePolicies(db, input.composition, runtimeProfiles);
  const artifactContracts = mergeById(
    await resolveRuntimeArtifactContracts(db, input.composition),
    await compileGoalDesignArtifactContracts(db, input.goalDesignPackage),
  );
  const goalDesignEvaluatorRefs = new Set(
    input.goalDesignPackage.validationBindings.flatMap((binding) =>
      binding.criterionBindings.map((criterionBinding) => criterionBinding.evaluatorProfileRef)
    ),
  );
  const evaluatorPipelines = mergeById(
    await resolveRuntimeEvaluatorPipelines(db, input.composition, goalDesignEvaluatorRefs),
    await compileGoalDesignEvaluatorPipelines(db, input.goalDesignPackage),
  );
  const planHash = contentHashForPayload(input.composition);
  const profileRuntimeRefs = [...resolvedProfiles.values()].flatMap((profile) => [
    ...(profile.agentRef ? [profile.agentRef] : []),
    ...profile.agentsMdRefs,
    ...profile.skillRefs,
    ...profile.mcpGrantRefs,
    ...(profile.vaultLeasePolicyRefs ?? []),
    ...profile.toolPolicy.allowedTools,
    ...profile.toolPolicy.deniedTools,
    ...profile.toolPolicy.requiresApprovalFor,
    profile.contextPolicyRef,
    profile.sessionPolicyRef,
    ...(profile.systemPromptRef ? [profile.systemPromptRef] : []),
  ]).filter(isLibraryBackedRef);
  const runtimePolicyRefs = runtimePolicies.libraryObjectVersionRefs.map((pair) => pair.objectKey);
  const resolvedRuntimeRefs = [...profileRuntimeRefs, ...runtimePolicyRefs];
  const bindingVersionRefs = goalDesignBindingVersionRefs(input.goalDesignPackage);
  const artifactContractVersionRefs = artifactContracts.flatMap((contract) => (
    contract.libraryObjectRef && contract.libraryVersionRef
      ? [{ objectKey: contract.libraryObjectRef, versionRef: contract.libraryVersionRef }]
      : []
  ));
  const selectedLibraryRefs = uniqueSorted([
    ...collectSelectedRefs(input.candidatePacket, input.composition, resolvedRuntimeRefs),
    ...runtimePolicyRefs,
    ...bindingVersionRefs.map((pair) => pair.objectKey),
    ...artifactContractVersionRefs.map((pair) => pair.objectKey),
  ]);
  const libraryObjectVersionRefs = mergeLibraryObjectVersionRefs(
    collectSelectedObjectVersionRefs(input.candidatePacket, input.composition, resolvedRuntimeRefs),
    [
      ...runtimePolicies.libraryObjectVersionRefs,
      ...bindingVersionRefs,
      ...artifactContractVersionRefs,
    ],
  );
  const libraryVersionRefs = [...new Set(libraryObjectVersionRefs.map((pair) => pair.versionRef))].sort();
  const selectedTemplateRef = input.composition.selectedWorkflowTemplateRef;
  let templateVersionId: string | undefined;
  if (selectedTemplateRef) {
    const selectedTemplate = await findLibraryObjectByKey(db, selectedTemplateRef);
    templateVersionId = required(
      selectedTemplate?.headVersionId,
      `missing immutable version for ${selectedTemplateRef}`,
    );
    const selectedTemplatePair = libraryObjectVersionRefs.find((pair) =>
      pair.objectKey === selectedTemplateRef
    );
    if (selectedTemplatePair?.versionRef !== templateVersionId) {
      throw new Error(`selected workflow template object-version pair does not match current head: ${templateVersionId}`);
    }
  }
  const taskDefinitions = await Promise.all(input.composition.tasks.map(async (task): Promise<WorkflowTaskDefinition> => {
    const role = required(rolesByAgentRef.get(task.agentDefinitionRef), `missing resolved role for ${task.agentDefinitionRef}`);
    const profile = required(
      profilesByRef.get(task.agentProfileRef),
      `missing resolved profile for ${task.agentProfileRef}`,
    );
    const execution = executionForTask(task, input.composition);
    const promptTemplateRef = normalizeInstructionRef(
      task.instructionRefs[0] ?? `instruction.${profile.promptTemplateRef}`,
    );
    const nodePromptSpec = nodePromptSpecForTask(input.goalContract, task);
    const resultContract = await resultContractForTask(db, {
      task,
      artifactContracts,
      evaluatorPipelines,
      compositionTasks: input.composition.tasks,
    });
    return {
      id: task.id,
      name: task.name,
      domain: taskDomain,
      roleRef: role.id,
      agentProfileRef: profile.id,
      dependsOn: task.dependsOn,
      promptInputs: {
        goalPrompt: input.goalPrompt,
        responsibility: task.responsibility,
        sliceId: task.sliceId,
        requirementIds: task.requirementIds,
        instructionRefs: task.instructionRefs,
        nodePromptSpec,
        ...(task.workspaceMutation ? { workspaceMutation: task.workspaceMutation } : {}),
      },
      requiredArtifactRefs: task.outputArtifactRefs.map(normalizeArtifactRef),
      resultContract,
      ...(task.evaluatorProfileRef
        ? { evaluatorPipelineRef: normalizeEvaluatorRef(task.evaluatorProfileRef) }
        : {}),
      ...(task.contextPolicyRef ? { contextPolicyRef: task.contextPolicyRef } : {}),
      ...(task.workspacePolicyRef ? { workspacePolicyRef: task.workspacePolicyRef } : {}),
      ...(task.workspaceMutation ? { workspaceMutation: task.workspaceMutation } : {}),
      execution: {
        engine: execution.engine,
        image: execution.image,
        command: execution.command,
        env: execution.env,
        mounts: execution.mounts,
        timeoutSeconds: execution.timeoutSeconds,
        infraRetry: { maxAttempts: execution.infraRetry.maxAttempts },
      },
      rootSession: {
        maxRepairAttempts: 2,
      },
      instructionRefs: task.instructionRefs,
      skillRefs: task.skillRefs,
      toolGrantRefs: task.toolGrantRefs,
      vaultLeasePolicyRefs: task.vaultLeasePolicyRefs,
      mcpGrantRefs: task.mcpGrantRefs,
      subagents: [
        {
          id: `${role.id}-${task.id}`,
          harnessId: profile.harnessRef,
          prompt: `${promptTemplateRef}: ${JSON.stringify({ goalPrompt: input.goalPrompt, responsibility: task.responsibility, nodePromptSpec })}`,
          requiredArtifacts: task.outputArtifactRefs.map(normalizeArtifactRef),
        },
      ],
    };
  }));

  const workflow: SouthstarWorkflowManifest = {
    schemaVersion: "southstar.v2",
    workflowId: `wf-composed-${hash(input.runId).slice(0, 12)}`,
    title: input.composition.title,
    goalPrompt: input.goalPrompt,
    domain: manifestDomain,
    intent: input.goalContract.intent,
    workflowGeneration: {
      planId: `composition-${planHash.slice(0, 12)}`,
      generatorPolicyRef: "library-constrained-llm",
      orchestrationSnapshotId: `orch-${planHash.slice(0, 12)}`,
    },
    roles: [...resolvedRoles.values()],
    agentProfiles: [...resolvedProfiles.values()],
    artifactContracts,
    evaluatorPipelines,
    contextPolicies: runtimePolicies.contextPolicies,
    sessionPolicies: runtimePolicies.sessionPolicies,
    memoryPolicies: runtimePolicies.memoryPolicies,
    workspacePolicies: runtimePolicies.workspacePolicies,
    tasks: taskDefinitions,
    harnessDefinitions: buildHarnessDefinitions(taskDefinitions, manifestDomain),
    compiledFrom: selectedTemplateRef && templateVersionId
      ? {
          sourceKind: "workflow_template",
          templateDefinitionId: selectedTemplateRef,
          templateVersionId,
          compilerVersion: "library-constrained-compiler-v1",
          inputHash: planHash,
          libraryVersionRefs,
          libraryObjectVersionRefs,
        }
      : {
          sourceKind: "library_primitives",
          compilerVersion: "library-constrained-compiler-v1",
          inputHash: planHash,
          libraryVersionRefs,
          libraryObjectVersionRefs,
        },
  };
  const goalRequirementCoverage = buildGoalRequirementCoverage({
    goalContract: input.goalContract,
    composition: input.composition,
    goalDesignPackage: input.goalDesignPackage,
    targetRequirementIds: input.targetRequirementIds,
  });

  const acceptance = acceptWorkflowComposition({
    composition: input.composition,
    compositionValidation: validation,
    workflow,
  });
  if (!acceptance.ok) {
    throw new Error(`workflow manifest acceptance failed: ${JSON.stringify(acceptance.issues)}`);
  }

  return {
    workflow,
    goalRequirementCoverage,
    orchestrationSnapshot: {
      schemaVersion: "southstar.orchestration_snapshot.v1",
      draftId: input.runId,
      requirementSpec: requirementSpecFromGoalContract(input.goalContract),
      goalContractHash: goalContractHash(input.goalContract),
      candidatePacketHash: hash(JSON.stringify(input.candidatePacket)),
      candidateSummary: summarizeCandidates(input.candidatePacket),
      selectedCompositionPlan: input.composition,
      validation,
      compiler: {
        version: "library-constrained-compiler-v1",
        manifestHash: contentHashForPayload(workflow),
        selectedLibraryRefs,
        libraryVersionRefs,
        libraryObjectVersionRefs,
      },
    },
  };
}

function nodePromptSpecForTask(
  goalContract: GoalContractV1,
  task: WorkflowCompositionTask,
): WorkflowNodePromptSpec {
  const linkedRequirements = goalContract.requirements.filter((requirement) => task.requirementIds.includes(requirement.id));
  const nodePromptSpec = required(task.nodePromptSpec, `missing nodePromptSpec for ${task.id}`);
  return linkedRequirements.length === 0
    ? nodePromptSpec
    : {
        ...nodePromptSpec,
        requirements: linkedRequirements.map((requirement) => requirement.statement),
        acceptanceCriteria: linkedRequirements.flatMap((requirement) => (
          requirement.acceptanceCriteria.map((criterion) => criterion.observableClaim)
        )),
      };
}

type ResolvedRuntimeRoles = {
  byAgentRef: Map<string, RoleDefinition>;
  byRoleId: Map<string, RoleDefinition>;
};

type ResolvedRuntimeProfiles = {
  byProfileRef: Map<string, AgentProfile>;
  byProfileId: Map<string, AgentProfile>;
};

async function resolveRuntimeRoles(db: SouthstarDb, plan: WorkflowCompositionPlan): Promise<ResolvedRuntimeRoles> {
  const byAgentRef = new Map<string, RoleDefinition>();
  const byRoleId = new Map<string, RoleDefinition>();
  for (const task of plan.tasks) {
    if (byAgentRef.has(task.agentDefinitionRef)) continue;
    const agent = await findLibraryObjectByKey(db, task.agentDefinitionRef);
    const agentState = required(agent?.state, `library object not found for ${task.agentDefinitionRef}`);
    const runtimeRole = parseRuntimeRole(
      agentState.runtimeRole,
      `agent definition ${task.agentDefinitionRef} state.runtimeRole`,
    );
    byAgentRef.set(task.agentDefinitionRef, runtimeRole);
    byRoleId.set(runtimeRole.id, runtimeRole);
  }
  return { byAgentRef, byRoleId };
}

async function resolveRuntimeProfiles(db: SouthstarDb, plan: WorkflowCompositionPlan): Promise<ResolvedRuntimeProfiles> {
  const generatedProfileRefs = validatedGeneratedAgentProfiles(plan);
  const generatedProfileProposals = validatedGeneratedAgentProfileProposals(plan);
  const byProfileRef = new Map<string, AgentProfile>();
  const byProfileId = new Map<string, AgentProfile>();
  for (const task of plan.tasks) {
    if (byProfileRef.has(task.agentProfileRef)) continue;
    const profile = await findLibraryObjectByKey(db, task.agentProfileRef);
    const runtimeProfile = profile
      ? parseRuntimeProfile(
        profile.state.runtimeProfile,
        `agent profile ${task.agentProfileRef} state.runtimeProfile`,
      )
      : generatedProfileRefs.has(task.agentProfileRef)
        ? materializeGeneratedRuntimeProfile(
          task.agentProfileRef,
          plan.tasks.filter((candidate) => candidate.agentProfileRef === task.agentProfileRef),
          generatedProfileProposals.get(task.agentProfileRef)?.agentProfile,
        )
        : required<AgentProfile>(null, `library object not found for ${task.agentProfileRef}`);
    byProfileRef.set(task.agentProfileRef, runtimeProfile);
    byProfileId.set(runtimeProfile.id, runtimeProfile);
  }
  return { byProfileRef, byProfileId };
}

type RuntimePolicies = {
  contextPolicies: ContextPolicyDefinition[];
  sessionPolicies: SessionPolicyDefinition[];
  memoryPolicies: MemoryPolicyDefinition[];
  workspacePolicies: WorkspacePolicyDefinition[];
  libraryObjectVersionRefs: LibraryObjectVersionRef[];
};

type RuntimePolicyKind = "context" | "session" | "memory" | "workspace";

async function resolveRuntimePolicies(
  db: SouthstarDb,
  plan: WorkflowCompositionPlan,
  profiles: ResolvedRuntimeProfiles,
): Promise<RuntimePolicies> {
  const refsByKind: Record<RuntimePolicyKind, Set<string>> = {
    context: new Set(),
    session: new Set(),
    memory: new Set(),
    workspace: new Set(),
  };
  for (const profile of profiles.byProfileRef.values()) {
    refsByKind.context.add(profile.contextPolicyRef);
    refsByKind.session.add(profile.sessionPolicyRef);
  }
  for (const task of plan.tasks) {
    if (task.contextPolicyRef) refsByKind.context.add(task.contextPolicyRef);
    if (task.workspacePolicyRef) refsByKind.workspace.add(task.workspacePolicyRef);
  }

  const objects = new Map<string, LibraryObjectSummary>();
  const load = async (ref: string, kind: RuntimePolicyKind): Promise<LibraryObjectSummary> => {
    const existing = objects.get(ref);
    if (existing) {
      assertPolicyObject(existing, ref, kind);
      return existing;
    }
    const object = required(
      await findLibraryObjectByKey(db, ref),
      `missing approved Library ${kind} policy bundle: ${ref}`,
    );
    assertPolicyObject(object, ref, kind);
    objects.set(ref, object);
    return object;
  };

  const contexts = await materializePolicyObjects(refsByKind.context, "context", load, parseContextPolicy);
  const sessions = await materializePolicyObjects(refsByKind.session, "session", load, parseSessionPolicy);
  const workspaces = await materializePolicyObjects(refsByKind.workspace, "workspace", load, parseWorkspacePolicy);
  for (const context of contexts) refsByKind.memory.add(context.memoryPolicyRef);
  const memories = await materializePolicyObjects(refsByKind.memory, "memory", load, parseMemoryPolicy);

  return {
    contextPolicies: contexts,
    sessionPolicies: sessions,
    memoryPolicies: memories,
    workspacePolicies: workspaces,
    libraryObjectVersionRefs: [...objects.values()]
      .map((object) => ({
        objectKey: object.objectKey,
        versionRef: required(object.headVersionId, `missing immutable version for policy bundle ${object.objectKey}`),
      }))
      .sort((left, right) => left.objectKey.localeCompare(right.objectKey)),
  };
}

async function materializePolicyObjects<T>(
  refs: Set<string>,
  kind: RuntimePolicyKind,
  load: (ref: string, kind: RuntimePolicyKind) => Promise<LibraryObjectSummary>,
  parse: (object: LibraryObjectSummary) => T,
): Promise<T[]> {
  const values: T[] = [];
  for (const ref of [...refs].sort()) {
    values.push(parse(await load(ref, kind)));
  }
  return values;
}

function assertPolicyObject(object: LibraryObjectSummary, ref: string, expectedKind: RuntimePolicyKind): void {
  if (object.objectKind !== "policy_bundle") {
    throw new Error(`Library policy ref is not a policy_bundle: ${ref} (${object.objectKind})`);
  }
  if (object.status !== "approved") {
    throw new Error(`Library policy bundle is not approved: ${ref}`);
  }
  const actualKind = stringAt(object.state.policyKind, `${ref}.policyKind`);
  if (actualKind !== expectedKind) {
    throw new Error(`Library policy kind mismatch for ${ref}: expected ${expectedKind}, got ${actualKind}`);
  }
  if (!object.headVersionId) {
    throw new Error(`Library policy bundle has no immutable version: ${ref}`);
  }
}

function parseContextPolicy(object: LibraryObjectSummary): ContextPolicyDefinition {
  return {
    id: object.objectKey,
    maxInputTokens: positiveNumberAt(object.state.maxInputTokens, `${object.objectKey}.maxInputTokens`),
    memoryPolicyRef: stringAt(object.state.memoryPolicyRef, `${object.objectKey}.memoryPolicyRef`),
    includeAgentsMd: booleanAt(object.state.includeAgentsMd, `${object.objectKey}.includeAgentsMd`),
    includeWorkspaceSummary: booleanAt(object.state.includeWorkspaceSummary, `${object.objectKey}.includeWorkspaceSummary`),
  };
}

function parseSessionPolicy(object: LibraryObjectSummary): SessionPolicyDefinition {
  const checkpointOn = stringArrayAt(object.state.checkpointOn, `${object.objectKey}.checkpointOn`);
  if (checkpointOn.some((value) => !isSessionCheckpoint(value))) {
    throw new Error(`invalid session policy checkpointOn at ${object.objectKey}`);
  }
  return {
    id: object.objectKey,
    checkpointOn: checkpointOn as SessionPolicyDefinition["checkpointOn"],
    allowFork: booleanAt(object.state.allowFork, `${object.objectKey}.allowFork`),
    allowReset: booleanAt(object.state.allowReset, `${object.objectKey}.allowReset`),
    allowRollback: booleanAt(object.state.allowRollback, `${object.objectKey}.allowRollback`),
  };
}

function parseMemoryPolicy(object: LibraryObjectSummary): MemoryPolicyDefinition {
  const allowedKinds = stringArrayAt(object.state.allowedKinds, `${object.objectKey}.allowedKinds`);
  if (allowedKinds.some((value) => !isMemoryKind(value))) {
    throw new Error(`invalid memory policy allowedKinds at ${object.objectKey}`);
  }
  const ranking = required(isRecord(object.state.ranking) ? object.state.ranking : null, `${object.objectKey}.ranking`);
  const compression = required(isRecord(object.state.compression) ? object.state.compression : null, `${object.objectKey}.compression`);
  const strategy = stringAt(compression.strategy, `${object.objectKey}.compression.strategy`);
  if (strategy !== "none" && strategy !== "extractive" && strategy !== "llm-summary") {
    throw new Error(`invalid memory policy compression.strategy at ${object.objectKey}`);
  }
  return {
    id: object.objectKey,
    providerRef: stringAt(object.state.providerRef, `${object.objectKey}.providerRef`),
    scopes: stringArrayAt(object.state.scopes, `${object.objectKey}.scopes`),
    maxInjectedTokens: positiveNumberAt(object.state.maxInjectedTokens, `${object.objectKey}.maxInjectedTokens`),
    maxCandidates: positiveNumberAt(object.state.maxCandidates, `${object.objectKey}.maxCandidates`),
    requireWriteApproval: booleanAt(object.state.requireWriteApproval, `${object.objectKey}.requireWriteApproval`),
    allowedKinds: allowedKinds as MemoryPolicyDefinition["allowedKinds"],
    ranking: {
      relevanceWeight: numberAt(ranking.relevanceWeight, `${object.objectKey}.ranking.relevanceWeight`),
      recencyWeight: numberAt(ranking.recencyWeight, `${object.objectKey}.ranking.recencyWeight`),
      successWeight: numberAt(ranking.successWeight, `${object.objectKey}.ranking.successWeight`),
      confidenceWeight: numberAt(ranking.confidenceWeight, `${object.objectKey}.ranking.confidenceWeight`),
    },
    compression: {
      strategy,
      maxTokensPerMemory: positiveNumberAt(compression.maxTokensPerMemory, `${object.objectKey}.compression.maxTokensPerMemory`),
    },
  };
}

function parseWorkspacePolicy(object: LibraryObjectSummary): WorkspacePolicyDefinition {
  const provider = stringAt(object.state.provider, `${object.objectKey}.provider`);
  if (provider !== "git") throw new Error(`unsupported workspace policy provider at ${object.objectKey}`);
  return {
    id: object.objectKey,
    provider,
    snapshotAtTaskStart: booleanAt(object.state.snapshotAtTaskStart, `${object.objectKey}.snapshotAtTaskStart`),
    snapshotAtAcceptedArtifact: booleanAt(object.state.snapshotAtAcceptedArtifact, `${object.objectKey}.snapshotAtAcceptedArtifact`),
    forkOnCheckerReject: booleanAt(object.state.forkOnCheckerReject, `${object.objectKey}.forkOnCheckerReject`),
    rollbackOnTestFailure: booleanAt(object.state.rollbackOnTestFailure, `${object.objectKey}.rollbackOnTestFailure`),
  };
}

async function resolveRuntimeArtifactContracts(
  db: SouthstarDb,
  plan: WorkflowCompositionPlan,
): Promise<ArtifactContract[]> {
  const contracts = new Map<string, ArtifactContract>();
  for (const artifactRef of uniqueSorted(plan.tasks.flatMap((task) => [...task.inputArtifactRefs, ...task.outputArtifactRefs]))) {
    const object = await findLibraryObjectByKey(db, artifactRef);
    if (!object) throw new Error(`missing Library artifact contract: ${artifactRef}`);
    if (object.objectKind !== "artifact_contract") {
      throw new Error(`Library artifact contract kind mismatch for ${artifactRef}: got ${object.objectKind}`);
    }
    if (object.status !== "approved") throw new Error(`Library artifact contract is not approved: ${artifactRef}`);
    const libraryVersionRef = required(object.headVersionId, `missing immutable version for ${artifactRef}`);
    const contract = artifactContractFromLibraryState(object.state, {
      id: normalizeArtifactRef(artifactRef),
      libraryObjectRef: object.objectKey,
      libraryVersionRef,
      path: artifactRef,
    });
    contracts.set(contract.id, contract);
  }
  return [...contracts.values()].sort((left, right) => left.id.localeCompare(right.id));
}

async function resolveRuntimeEvaluatorPipelines(
  db: SouthstarDb,
  plan: WorkflowCompositionPlan,
  deferredEvaluatorRefs: ReadonlySet<string> = new Set(),
): Promise<EvaluatorPipelineDefinition[]> {
  const pipelines = new Map<string, EvaluatorPipelineDefinition>();
  for (const evaluatorRef of uniqueSorted(
    plan.tasks.flatMap((task) => task.evaluatorProfileRef ? [task.evaluatorProfileRef] : []),
  )) {
    if (deferredEvaluatorRefs.has(evaluatorRef)) continue;
    const object = await findLibraryObjectByKey(db, evaluatorRef);
    if (!object) throw new Error(`missing Library evaluator profile: ${evaluatorRef}`);
    if (object.objectKind !== "evaluator_profile") {
      throw new Error(`Library evaluator profile kind mismatch for ${evaluatorRef}: got ${object.objectKind}`);
    }
    if (object.status !== "approved") throw new Error(`Library evaluator profile is not approved: ${evaluatorRef}`);
    const libraryVersionRef = required(object.headVersionId, `missing immutable version for ${evaluatorRef}`);
    const state = object.state;
    const pipeline: EvaluatorPipelineDefinition = {
      id: normalizeEvaluatorRef(evaluatorRef),
      evaluators: parseEvaluatorSteps(state.evaluators),
      libraryObjectRef: object.objectKey,
      libraryVersionRef,
    };
    pipelines.set(pipeline.id, pipeline);
  }
  return [...pipelines.values()].sort((left, right) => left.id.localeCompare(right.id));
}

export async function compileGoalDesignArtifactContracts(
  db: SouthstarDb,
  packageValue: GoalDesignPackage,
): Promise<ArtifactContract[]> {
  const contracts = new Map<string, ArtifactContract>();
  for (const binding of packageValue.validationBindings) {
    for (const criterionBinding of binding.criterionBindings) {
      const artifactRef = criterionBinding.artifactContractRef;
      const versionRef = criterionBinding.artifactContractVersionRef;
      const object = await requireApprovedPinnedLibraryObject(db, artifactRef, versionRef, "artifact_contract");
      contracts.set(normalizeArtifactRef(artifactRef), artifactContractFromLibraryState(object.state, {
        id: normalizeArtifactRef(artifactRef),
        libraryObjectRef: artifactRef,
        libraryVersionRef: versionRef,
        path: artifactRef,
      }));
    }
  }
  return [...contracts.values()].sort((left, right) => left.id.localeCompare(right.id));
}

export async function compileGoalDesignEvaluatorPipelines(
  db: SouthstarDb,
  packageValue: GoalDesignPackage,
): Promise<EvaluatorPipelineDefinition[]> {
  const pipelines = new Map<string, EvaluatorPipelineDefinition>();
  for (const binding of packageValue.validationBindings) {
    for (const criterionBinding of binding.criterionBindings) {
      const object = await requireApprovedPinnedLibraryObject(
        db,
        criterionBinding.evaluatorProfileRef,
        criterionBinding.evaluatorProfileVersionRef,
        "evaluator_profile",
      );
      const state = object.state;
      const procedures = evaluatorProcedures(state.verificationProcedures, criterionBinding.evaluatorProfileRef);
      const pipelineId = normalizeEvaluatorRef(criterionBinding.evaluatorProfileRef);
      const existing = pipelines.get(pipelineId);
      if (existing && existing.libraryVersionRef !== criterionBinding.evaluatorProfileVersionRef) {
        throw new Error(`conflicting frozen evaluator versions for ${criterionBinding.evaluatorProfileRef}`);
      }
      const procedure = required(
        procedures.get(criterionBinding.procedureRef),
        `missing frozen verification procedure ${criterionBinding.procedureRef} in ${criterionBinding.evaluatorProfileRef}`,
      );
      if (procedure.checkKind !== criterionBinding.verificationMode) {
        throw new Error(`verification mode mismatch for ${criterionBinding.procedureRef}: expected ${criterionBinding.verificationMode}, got ${procedure.checkKind}`);
      }
      const step: EvaluatorStepDefinition = {
        id: `${pipelineId}-${normalizeRuntimeId(criterionBinding.criterionContract.id)}-${criterionBinding.verificationMode}`,
        kind: evaluatorStepKind(criterionBinding.verificationMode),
        required: criterionBinding.criterionContract.blocking,
        config: {
          validationBindingId: binding.id,
          requirementId: binding.requirementId,
          criterionId: criterionBinding.criterionContract.id,
          criterionVersion: criterionBinding.criterionContract.version,
          acceptanceCriterion: criterionBinding.criterionContract.observableClaim,
          procedureRef: criterionBinding.procedureRef,
          procedureVersionRef: criterionBinding.procedureVersionRef ?? criterionBinding.evaluatorProfileVersionRef,
          ...(criterionBinding.oracleRef ? {
            oracleRef: criterionBinding.oracleRef,
            oracleVersionRef: criterionBinding.oracleVersionRef,
          } : {}),
          ...(criterionBinding.typedParameters ? { typedParameters: criterionBinding.typedParameters } : {}),
          ...(criterionBinding.parameterSchema ? { parameterSchema: criterionBinding.parameterSchema } : {}),
          instruction: procedure.instruction,
          verificationMode: criterionBinding.verificationMode,
          requiredInputs: stringArrayAt(state.requiredInputs, `${criterionBinding.evaluatorProfileRef}.requiredInputs`),
          resultSchemaRef: stringAt(state.resultSchemaRef, `${criterionBinding.evaluatorProfileRef}.resultSchemaRef`),
          independence: criterionBinding.independence,
          acceptedArtifactContractRefs: requiredNonEmptyStringArray(
            procedure.acceptedArtifactContractRefs,
            `${criterionBinding.evaluatorProfileRef}.${criterionBinding.procedureRef}.acceptedArtifactContractRefs`,
          ).map(normalizeArtifactRef),
          acceptedObservationSchemaRefs: stringArrayAt(
            procedure.acceptedObservationSchemaRefs,
            `${criterionBinding.evaluatorProfileRef}.${criterionBinding.procedureRef}.acceptedObservationSchemaRefs`,
          ),
          artifactContractRefs: [criterionBinding.artifactContractRef],
          artifactContractVersionRefs: [criterionBinding.artifactContractVersionRef],
          failureClassifications: criterionBinding.failureClassifications,
        },
      };
      pipelines.set(pipelineId, {
        id: pipelineId,
        evaluators: [...(existing?.evaluators ?? []), step],
        libraryObjectRef: criterionBinding.evaluatorProfileRef,
        libraryVersionRef: criterionBinding.evaluatorProfileVersionRef,
        resultSchemaRef: stringAt(state.resultSchemaRef, `${criterionBinding.evaluatorProfileRef}.resultSchemaRef`),
        artifactContractRefs: uniqueSorted([
          ...(existing?.artifactContractRefs ?? []),
          normalizeArtifactRef(criterionBinding.artifactContractRef),
        ]),
        validationBindingIds: uniqueSorted([...(existing?.validationBindingIds ?? []), binding.id]),
      });
    }
  }
  return [...pipelines.values()].sort((left, right) => left.id.localeCompare(right.id));
}

async function requireApprovedPinnedLibraryObject(
  db: SouthstarDb,
  objectKey: string,
  versionRef: string,
  objectKind: "artifact_contract" | "evaluator_profile",
) {
  const object = await findLibraryObjectByKey(db, objectKey);
  if (!object) throw new Error(`missing frozen Library object: ${objectKey}`);
  if (object.objectKind !== objectKind) {
    throw new Error(`frozen Library object kind mismatch for ${objectKey}: expected ${objectKind}, got ${object.objectKind}`);
  }
  if (object.status !== "approved") throw new Error(`frozen Library object is not approved: ${objectKey}`);
  if (object.headVersionId !== versionRef) {
    throw new Error(`frozen Library version mismatch for ${objectKey}: expected ${versionRef}, got ${object.headVersionId ?? "missing"}`);
  }
  return object;
}

function evaluatorProcedures(value: unknown, evaluatorRef: string): Map<string, {
  checkKind: string;
  instruction: string;
  acceptedArtifactContractRefs: string[];
  acceptedObservationSchemaRefs: string[];
  procedureVersionRef?: string;
  oracleRef?: string;
  oracleVersionRef?: string;
  parameterSchema?: Record<string, unknown>;
}> {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`missing executable verification procedures for ${evaluatorRef}`);
  }
  const result = new Map<string, {
    checkKind: string;
    instruction: string;
    acceptedArtifactContractRefs: string[];
    acceptedObservationSchemaRefs: string[];
    procedureVersionRef?: string;
    oracleRef?: string;
    oracleVersionRef?: string;
    parameterSchema?: Record<string, unknown>;
  }>();
  for (const [index, raw] of value.entries()) {
    const procedure = required(isRecord(raw) ? raw : null, `invalid verification procedure ${evaluatorRef}.${index}`);
    const id = stringAt(procedure.id, `${evaluatorRef}.verificationProcedures.${index}.id`);
    if (result.has(id)) throw new Error(`duplicate verification procedure ${id} in ${evaluatorRef}`);
    const procedureVersionRef = typeof procedure.procedureVersionRef === "string" && procedure.procedureVersionRef.trim().length > 0
      ? procedure.procedureVersionRef.trim()
      : undefined;
    const oracleRef = typeof procedure.oracleRef === "string" && procedure.oracleRef.trim().length > 0
      ? procedure.oracleRef.trim()
      : undefined;
    const oracleVersionRef = typeof procedure.oracleVersionRef === "string" && procedure.oracleVersionRef.trim().length > 0
      ? procedure.oracleVersionRef.trim()
      : undefined;
    result.set(id, {
      checkKind: stringAt(procedure.checkKind, `${evaluatorRef}.verificationProcedures.${index}.checkKind`),
      instruction: stringAt(procedure.instruction, `${evaluatorRef}.verificationProcedures.${index}.instruction`),
      acceptedArtifactContractRefs: requiredNonEmptyStringArray(
        procedure.acceptedArtifactContractRefs,
        `${evaluatorRef}.verificationProcedures.${index}.acceptedArtifactContractRefs`,
      ),
      acceptedObservationSchemaRefs: stringArrayAt(
        procedure.acceptedObservationSchemaRefs,
        `${evaluatorRef}.verificationProcedures.${index}.acceptedObservationSchemaRefs`,
      ),
      ...(procedureVersionRef ? { procedureVersionRef } : {}),
      ...(oracleRef ? { oracleRef } : {}),
      ...(oracleVersionRef ? { oracleVersionRef } : {}),
      ...(isRecord(procedure.parameterSchema) ? { parameterSchema: procedure.parameterSchema } : {}),
    });
  }
  return result;
}

function evaluatorStepKind(mode: string): EvaluatorStepDefinition["kind"] {
  if (mode === "deterministic") return "test";
  if (mode === "semantic_review") return "domain";
  if (mode === "human_approval") return "policy";
  return "checker-agent";
}

function mergeById<T extends { id: string }>(base: T[], overlay: T[]): T[] {
  const valuesById = new Map<string, T>();
  for (const value of base) valuesById.set(value.id, value);
  for (const value of overlay) valuesById.set(value.id, value);
  return [...valuesById.values()].sort((left, right) => left.id.localeCompare(right.id));
}

function goalDesignBindingVersionRefs(packageValue: GoalDesignPackage): LibraryObjectVersionRef[] {
  const pairs: LibraryObjectVersionRef[] = [];
  for (const binding of packageValue.validationBindings) {
    for (const criterionBinding of binding.criterionBindings) {
      pairs.push({
        objectKey: criterionBinding.evaluatorProfileRef,
        versionRef: criterionBinding.evaluatorProfileVersionRef,
      });
      pairs.push({
        objectKey: criterionBinding.artifactContractRef,
        versionRef: criterionBinding.artifactContractVersionRef,
      });
    }
  }
  return mergeLibraryObjectVersionRefs([], pairs);
}

function mergeLibraryObjectVersionRefs(
  base: LibraryObjectVersionRef[],
  frozen: LibraryObjectVersionRef[],
): LibraryObjectVersionRef[] {
  const versions = new Map(base.map((pair) => [pair.objectKey, pair.versionRef]));
  for (const pair of frozen) {
    const current = versions.get(pair.objectKey);
    if (current && current !== pair.versionRef) {
      throw new Error(`conflicting immutable Library versions for ${pair.objectKey}: ${current} and ${pair.versionRef}`);
    }
    versions.set(pair.objectKey, pair.versionRef);
  }
  return [...versions.entries()]
    .map(([objectKey, versionRef]) => ({ objectKey, versionRef }))
    .sort((left, right) => left.objectKey.localeCompare(right.objectKey));
}

function parseEvaluatorSteps(value: unknown): EvaluatorStepDefinition[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error("evaluator profile requires a non-empty evaluators array");
  }
  return value.map((raw, index): EvaluatorStepDefinition => {
    const record = required(isRecord(raw) ? raw : null, `evaluator profile evaluators.${index}`);
    const kind = stringAt(record.kind, `evaluator profile evaluators.${index}.kind`);
    if (!isEvaluatorStepKind(kind)) {
      throw new Error(`invalid evaluator step kind at evaluator profile evaluators.${index}.kind`);
    }
    if (typeof record.required !== "boolean") {
      throw new Error(`expected boolean at evaluator profile evaluators.${index}.required`);
    }
    return {
      id: stringAt(record.id, `evaluator profile evaluators.${index}.id`),
      kind,
      config: required(isRecord(record.config) ? record.config : null, `evaluator profile evaluators.${index}.config`),
      required: record.required,
    };
  });
}

function validatedGeneratedAgentProfiles(plan: WorkflowCompositionPlan): Set<string> {
  return new Set(
    plan.generatedComponentProposals
      .filter((proposal) => proposal.kind === "agent_profile" && proposal.validationStatus === "validated")
      .map((proposal) => proposal.id),
  );
}

function validatedGeneratedAgentProfileProposals(plan: WorkflowCompositionPlan): Map<string, GeneratedComponentProposal> {
  return new Map(
    plan.generatedComponentProposals
      .filter((proposal) => proposal.kind === "agent_profile" && proposal.validationStatus === "validated")
      .map((proposal) => [proposal.id, proposal]),
  );
}

function materializeGeneratedRuntimeProfile(
  profileRef: string,
  tasks: WorkflowCompositionTask[],
  agentProfile: GeneratedAgentProfile | undefined,
): AgentProfile {
  const firstTask = required(tasks[0], `missing task for generated profile ${profileRef}`);
  const selectedProfile = required(agentProfile, `generated profile proposal is missing agentProfile: ${profileRef}`);
  const provider = required(selectedProfile.provider, `generated profile provider is missing: ${profileRef}`);
  const harnessRef = required(selectedProfile.harnessRef, `generated profile harnessRef is missing: ${profileRef}`);
  const toolPolicy = required(selectedProfile.toolPolicy, `generated profile toolPolicy is missing: ${profileRef}`);
  const budgetPolicy = required(selectedProfile.budgetPolicy, `generated profile budgetPolicy is missing: ${profileRef}`);
  return {
    id: profileRef,
    name: titleFromRef(profileRef),
    agentRef: firstTask.agentDefinitionRef,
    ...(selectedProfile.workerKind ? { workerKind: selectedProfile.workerKind } : {}),
    provider,
    model: required(selectedProfile.model, `generated profile model is missing: ${profileRef}`),
    ...(selectedProfile.thinkingLevel ? { thinkingLevel: selectedProfile.thinkingLevel } : {}),
    ...(selectedProfile.instruction ? { instruction: selectedProfile.instruction } : {}),
    harnessRef,
    agentsMdRefs: uniqueSorted([
      firstTask.agentDefinitionRef,
      ...required(selectedProfile.agentsMdRefs, `generated profile agentsMdRefs is missing: ${profileRef}`),
    ]),
    promptTemplateRef: required(selectedProfile.promptTemplateRef, `generated profile promptTemplateRef is missing: ${profileRef}`),
    skillRefs: uniqueSorted(tasks.flatMap((task) => task.skillRefs)),
    mcpGrantRefs: uniqueSorted(tasks.flatMap((task) => task.mcpGrantRefs)),
    vaultLeasePolicyRefs: uniqueSorted(tasks.flatMap((task) => task.vaultLeasePolicyRefs)),
    memoryScopes: required(selectedProfile.memoryScopes, `generated profile memoryScopes is missing: ${profileRef}`),
    contextPolicyRef: required(selectedProfile.contextPolicyRef, `generated profile contextPolicyRef is missing: ${profileRef}`),
    sessionPolicyRef: required(selectedProfile.sessionPolicyRef, `generated profile sessionPolicyRef is missing: ${profileRef}`),
    toolPolicy: {
      allowedTools: required(toolPolicy.allowedTools, `generated profile allowedTools is missing: ${profileRef}`),
      deniedTools: required(toolPolicy.deniedTools, `generated profile deniedTools is missing: ${profileRef}`),
      requiresApprovalFor: required(toolPolicy.requiresApprovalFor, `generated profile requiresApprovalFor is missing: ${profileRef}`),
    },
    budgetPolicy: {
      maxInputTokens: required(budgetPolicy.maxInputTokens, `generated profile maxInputTokens is missing: ${profileRef}`),
      maxOutputTokens: required(budgetPolicy.maxOutputTokens, `generated profile maxOutputTokens is missing: ${profileRef}`),
      ...(budgetPolicy.maxCostMicrosUsd !== undefined ? { maxCostMicrosUsd: budgetPolicy.maxCostMicrosUsd } : {}),
      maxWallTimeSeconds: required(budgetPolicy.maxWallTimeSeconds, `generated profile maxWallTimeSeconds is missing: ${profileRef}`),
    },
  };
}

function executionForTask(task: WorkflowCompositionTask, plan: WorkflowCompositionPlan): TaskExecutionSpec {
  const proposal = plan.generatedComponentProposals.find((candidate) =>
    candidate.id === task.agentProfileRef && candidate.kind === "agent_profile" && candidate.validationStatus === "validated"
  );
  const execution = proposal?.agentProfile?.execution;
  if (!execution) {
    throw new Error(`selected generated agent profile is missing validated execution profile: ${task.agentProfileRef}`);
  }
  return {
    engine: required(execution.engine, `missing execution engine for ${task.agentProfileRef}`),
    image: required(execution.image, `missing execution image for ${task.agentProfileRef}`),
    command: required(execution.command, `missing execution command for ${task.agentProfileRef}`),
    env: required(execution.env, `missing execution env for ${task.agentProfileRef}`),
    mounts: required(execution.mounts, `missing execution mounts for ${task.agentProfileRef}`).map((mount) => ({
      source: required(mount.source, `missing execution mount source for ${task.agentProfileRef}`),
      target: required(mount.target, `missing execution mount target for ${task.agentProfileRef}`),
      readonly: mount.readonly ?? false,
    })),
    timeoutSeconds: required(execution.timeoutSeconds, `missing execution timeoutSeconds for ${task.agentProfileRef}`),
    infraRetry: { maxAttempts: required(execution.infraRetry?.maxAttempts, `missing execution infraRetry.maxAttempts for ${task.agentProfileRef}`) },
  };
}

function buildHarnessDefinitions(
  tasks: WorkflowTaskDefinition[],
  capability: string,
): SouthstarWorkflowManifest["harnessDefinitions"] {
  const definitions = new Map<string, SouthstarWorkflowManifest["harnessDefinitions"][number]>();
  for (const task of tasks) {
    for (const subagent of task.subagents) {
      if (definitions.has(subagent.harnessId)) continue;
      definitions.set(subagent.harnessId, {
        id: subagent.harnessId,
        kind: harnessKindForRef(subagent.harnessId),
        entrypoint: required(task.execution.command[0], `missing execution entrypoint for harness ${subagent.harnessId}`),
        image: task.execution.image,
        capabilities: [capability],
        inputProtocol: "task-envelope-v2",
        eventProtocol: "southstar-events-v1",
        supportsCheckpoint: true,
        supportsSteering: true,
        supportsProgress: true,
      });
    }
  }
  return [...definitions.values()].sort((left, right) => left.id.localeCompare(right.id));
}

function harnessKindForRef(ref: string): SouthstarWorkflowManifest["harnessDefinitions"][number]["kind"] {
  if (ref === "pi") return "pi-agent";
  if (ref === "codex") return "codex";
  if (ref === "claude-code") return "claude-code";
  return "custom";
}

function parseRuntimeRole(value: unknown, path: string): RoleDefinition {
  const record = required(isRecord(value) ? value : null, `invalid runtime role at ${path}`);
  const stopAuthority = stringAt(record.stopAuthority, `${path}.stopAuthority`);
  if (!isStopAuthority(stopAuthority)) {
    throw new Error(`invalid runtime role stopAuthority at ${path}.stopAuthority`);
  }
  return {
    id: stringAt(record.id, `${path}.id`),
    responsibility: stringAt(record.responsibility, `${path}.responsibility`),
    defaultAgentProfileRef: stringAt(record.defaultAgentProfileRef, `${path}.defaultAgentProfileRef`),
    allowedAgentProfileRefs: stringArrayAt(record.allowedAgentProfileRefs, `${path}.allowedAgentProfileRefs`),
    artifactInputs: stringArrayAt(record.artifactInputs, `${path}.artifactInputs`),
    artifactOutputs: stringArrayAt(record.artifactOutputs, `${path}.artifactOutputs`),
    stopAuthority,
  };
}

function parseRuntimeProfile(value: unknown, path: string): AgentProfile {
  const record = required(isRecord(value) ? value : null, `invalid runtime profile at ${path}`);
  const provider = stringAt(record.provider, `${path}.provider`);
  if (!isProvider(provider)) {
    throw new Error(`invalid runtime profile provider at ${path}.provider`);
  }
  return {
    id: stringAt(record.id, `${path}.id`),
    name: stringAt(record.name, `${path}.name`),
    ...(record.agentRef !== undefined ? { agentRef: stringAt(record.agentRef, `${path}.agentRef`) } : {}),
    ...(record.workerKind !== undefined ? { workerKind: workerKindAt(record.workerKind, `${path}.workerKind`) } : {}),
    provider,
    ...(record.model !== undefined ? { model: stringAt(record.model, `${path}.model`) } : {}),
    harnessRef: stringAt(record.harnessRef, `${path}.harnessRef`),
    agentsMdRefs: stringArrayAt(record.agentsMdRefs, `${path}.agentsMdRefs`),
    promptTemplateRef: stringAt(record.promptTemplateRef, `${path}.promptTemplateRef`),
    skillRefs: stringArrayAt(record.skillRefs, `${path}.skillRefs`),
    mcpGrantRefs: stringArrayAt(record.mcpGrantRefs, `${path}.mcpGrantRefs`),
    memoryScopes: stringArrayAt(record.memoryScopes, `${path}.memoryScopes`),
    contextPolicyRef: stringAt(record.contextPolicyRef, `${path}.contextPolicyRef`),
    sessionPolicyRef: stringAt(record.sessionPolicyRef, `${path}.sessionPolicyRef`),
    toolPolicy: parseToolPolicy(record.toolPolicy, `${path}.toolPolicy`),
    budgetPolicy: parseBudgetPolicy(record.budgetPolicy, `${path}.budgetPolicy`),
  };
}

function parseToolPolicy(value: unknown, path: string): AgentProfile["toolPolicy"] {
  const record = required(isRecord(value) ? value : null, `invalid tool policy at ${path}`);
  return {
    allowedTools: stringArrayAt(record.allowedTools, `${path}.allowedTools`),
    deniedTools: stringArrayAt(record.deniedTools, `${path}.deniedTools`),
    requiresApprovalFor: stringArrayAt(record.requiresApprovalFor, `${path}.requiresApprovalFor`),
  };
}

function parseBudgetPolicy(value: unknown, path: string): AgentProfile["budgetPolicy"] {
  const record = required(isRecord(value) ? value : null, `invalid budget policy at ${path}`);
  return {
    maxInputTokens: numberAt(record.maxInputTokens, `${path}.maxInputTokens`),
    maxOutputTokens: numberAt(record.maxOutputTokens, `${path}.maxOutputTokens`),
    maxCostMicrosUsd: optionalNumberAt(record.maxCostMicrosUsd, `${path}.maxCostMicrosUsd`),
    maxWallTimeSeconds: optionalNumberAt(record.maxWallTimeSeconds, `${path}.maxWallTimeSeconds`),
  };
}

function workerKindAt(value: unknown, path: string): NonNullable<AgentProfile["workerKind"]> {
  const workerKind = stringAt(value, path);
  if (!["execution_worker", "validation_worker", "repair_worker", "review_worker"].includes(workerKind)) {
    throw new Error(`invalid runtime profile workerKind at ${path}`);
  }
  return workerKind as NonNullable<AgentProfile["workerKind"]>;
}

function stringAt(value: unknown, path: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`expected string at ${path}`);
  }
  return value;
}

function stringArrayAt(value: unknown, path: string): string[] {
  if (!Array.isArray(value)) {
    throw new Error(`expected string array at ${path}`);
  }
  for (let index = 0; index < value.length; index += 1) {
    if (typeof value[index] !== "string") {
      throw new Error(`expected string at ${path}[${index}]`);
    }
  }
  return [...value];
}

function requiredNonEmptyStringArray(value: unknown, path: string): string[] {
  const values = stringArrayAt(value, path).map((item) => item.trim()).filter(Boolean);
  if (values.length === 0) throw new Error(`expected non-empty string array at ${path}`);
  return [...new Set(values)];
}

function numberAt(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`expected number at ${path}`);
  }
  return value;
}

function positiveNumberAt(value: unknown, path: string): number {
  const number = numberAt(value, path);
  if (number <= 0) throw new Error(`expected positive number at ${path}`);
  return number;
}

function booleanAt(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") throw new Error(`expected boolean at ${path}`);
  return value;
}

function optionalNumberAt(value: unknown, path: string): number | undefined {
  if (value === undefined) return undefined;
  return numberAt(value, path);
}

function isStopAuthority(value: string): value is RoleDefinition["stopAuthority"] {
  return value === "none" || value === "can-suggest" || value === "can-accept" || value === "can-reject";
}

function isSessionCheckpoint(value: string): value is SessionPolicyDefinition["checkpointOn"][number] {
  return value === "task-start" || value === "artifact-accepted" || value === "before-recovery";
}

function isMemoryKind(value: string): value is MemoryPolicyDefinition["allowedKinds"][number] {
  return value === "preference" ||
    value === "architecture_decision" ||
    value === "domain_pattern" ||
    value === "failure_lesson" ||
    value === "artifact_summary" ||
    value === "workflow_learning";
}

function isProvider(value: string): value is AgentProfile["provider"] {
  return value === "pi" ||
    value === "codex" ||
    value === "claude-code" ||
    value === "openai" ||
    value === "openai-codex" ||
    value === "github-copilot" ||
    value === "anthropic" ||
    value === "custom";
}

function isEvaluatorStepKind(value: string): value is EvaluatorStepDefinition["kind"] {
  return value === "schema" ||
    value === "domain" ||
    value === "test" ||
    value === "evidence" ||
    value === "checker-agent" ||
    value === "policy";
}

function normalizeInstructionRef(instructionRef: string): string {
  return instructionRef.replace(/^instruction\./, "");
}

function artifactContractFromLibraryState(
  state: Record<string, unknown>,
  input: { id: string; libraryObjectRef: string; libraryVersionRef: string; path: string },
): ArtifactContract {
  return {
    id: input.id,
    artifactType: stringAt(state.artifactType, `${input.path}.artifactType`),
    schemaRef: stringAt(state.schemaRef, `${input.path}.schemaRef`),
    payloadSchema: assertJsonSchema(state.payloadSchema, `${input.path}.payloadSchema`),
    mediaTypes: stringArrayAt(state.mediaTypes, `${input.path}.mediaTypes`),
    provenanceRequirements: stringArrayAt(state.provenanceRequirements, `${input.path}.provenanceRequirements`),
    libraryObjectRef: input.libraryObjectRef,
    libraryVersionRef: input.libraryVersionRef,
  };
}

async function resultContractForTask(
  db: SouthstarDb,
  input: {
    task: WorkflowCompositionTask;
    artifactContracts: ArtifactContract[];
    evaluatorPipelines: EvaluatorPipelineDefinition[];
    compositionTasks: WorkflowCompositionTask[];
  },
): Promise<ReturnType<typeof freezeTaskResultContract>> {
  if (input.task.outputArtifactRefs.length > 1) {
    throw new Error(`task ${input.task.id} has multiple independent output artifacts; split the task before compiling`);
  }
  const outputArtifactRef = input.task.outputArtifactRefs[0];
  const outputContract = outputArtifactRef
    ? required(input.artifactContracts.find((contract) => contract.id === normalizeArtifactRef(outputArtifactRef)), `missing output artifact contract ${outputArtifactRef}`)
    : undefined;
  const outputBinding = outputContract
    ? {
        id: `output:${input.task.id}:${outputContract.id}`,
        ownerTaskId: input.task.id,
        artifactContractRef: outputContract.id,
        artifactContractVersionRef: outputContract.libraryVersionRef,
        schemaRef: outputContract.schemaRef,
        payloadSchema: outputContract.payloadSchema,
      }
    : undefined;

  const observationBindings: FrozenObservationBinding[] = [];
  for (const toolRef of uniqueSorted(input.task.toolGrantRefs)) {
    const object = await findLibraryObjectByKey(db, toolRef);
    if (!object || object.objectKind !== "tool_definition" || object.status !== "approved") {
      throw new Error(`task ${input.task.id} requires an approved tool definition: ${toolRef}`);
    }
    const schemas = stringArrayAt(object.state.observationSchemaRefs, `${toolRef}.observationSchemaRefs`);
    for (const schemaRef of schemas) {
      observationBindings.push({
        id: `observation:${input.task.id}:${normalizeRuntimeId(toolRef)}:${normalizeRuntimeId(schemaRef)}`,
        ownerTaskId: input.task.id,
        sourceToolRefs: [toolRef],
        observationSchemaRef: schemaRef,
      });
    }
  }

  const evaluatorProfileRef = input.task.evaluatorProfileRef;
  const pipeline = evaluatorProfileRef
    ? required(input.evaluatorPipelines.find((candidate) => candidate.id === normalizeEvaluatorRef(evaluatorProfileRef)), `missing evaluator pipeline ${evaluatorProfileRef}`)
    : undefined;
  const taskRequirementIds = new Set(input.task.requirementIds);
  const decisionBindings: FrozenDecisionBinding[] = pipeline?.evaluators.flatMap((step) => {
    const config = step.config;
    const criterionId = nonEmptyString(config.criterionId);
    if (!criterionId) return [];
    const requirementId = nonEmptyString(config.requirementId);
    const criterionVersion = config.criterionVersion;
    if (!requirementId) throw new Error(`evaluator step ${step.id} is missing requirementId`);
    if (!taskRequirementIds.has(requirementId)) return [];
    if (typeof criterionVersion !== "number" || !Number.isInteger(criterionVersion) || criterionVersion < 1) {
      throw new Error(`evaluator step ${step.id} is missing a positive criterionVersion`);
    }
    const acceptedArtifactContractRefs = stringArrayAt(config.acceptedArtifactContractRefs, `${step.id}.acceptedArtifactContractRefs`)
      .map(normalizeArtifactRef);
    const acceptedObservationSchemaRefs = stringArrayAt(config.acceptedObservationSchemaRefs, `${step.id}.acceptedObservationSchemaRefs`);
    const independence = config.independence;
    if (independence !== "independent") throw new Error(`evaluator step ${step.id} must declare independent ownership`);
    return [{
      id: `decision:${input.task.id}:${criterionId}`,
      ownerTaskId: input.task.id,
      requirementId,
      criterionId,
      criterionVersion,
      acceptedArtifactContractRefs,
      acceptedObservationSchemaRefs,
      independence,
    }];
  }) ?? [];

  for (const decision of decisionBindings) {
    if (decision.acceptedArtifactContractRefs.length === 0 && decision.acceptedObservationSchemaRefs.length === 0) {
      throw new Error(`decision ${decision.id} must accept at least one artifact or observation schema`);
    }
    for (const artifactRef of decision.acceptedArtifactContractRefs) {
      const producer = input.compositionTasks.find((candidate) => candidate.outputArtifactRefs.some((ref) => normalizeArtifactRef(ref) === artifactRef));
      if (!producer) throw new Error(`decision ${decision.id} has no producer for artifact contract ${artifactRef}`);
      if (producer.id === input.task.id) throw new Error(`decision ${decision.id} violates independent artifact ownership`);
    }
    for (const schemaRef of decision.acceptedObservationSchemaRefs) {
      const owner = await observationOwnerForSchema(db, input.compositionTasks, schemaRef);
      if (owner?.id === input.task.id) throw new Error(`decision ${decision.id} violates independent observation ownership`);
      if (!owner) throw new Error(`decision ${decision.id} has no observation owner for schema ${schemaRef}`);
    }
  }
  if (outputBinding && decisionBindings.some((decision) => (
    decision.acceptedArtifactContractRefs.includes(outputBinding.artifactContractRef)
  ))) {
    throw new Error(
      `task ${input.task.id} cannot emit artifact contract ${outputBinding.artifactContractRef} while its decisions accept that same contract; use a distinct evaluator report contract or omit the output`,
    );
  }
  return freezeTaskResultContract({ outputBinding, observationBindings, decisionBindings });
}

async function observationOwnerForSchema(
  db: SouthstarDb,
  tasks: WorkflowCompositionTask[],
  schemaRef: string,
): Promise<WorkflowCompositionTask | undefined> {
  for (const task of tasks) {
    for (const toolRef of task.toolGrantRefs) {
      const object = await findLibraryObjectByKey(db, toolRef);
      if (object?.objectKind !== "tool_definition") continue;
      if (Array.isArray(object.state.observationSchemaRefs) && object.state.observationSchemaRefs.includes(schemaRef)) return task;
    }
  }
  return undefined;
}

function normalizeArtifactRef(artifactRef: string): string {
  return artifactRef.replace(/^artifact\./, "");
}

function normalizeEvaluatorRef(evaluatorRef: string): string {
  return evaluatorRef.replace(/^evaluator\./, "");
}

function normalizeRuntimeId(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]+/g, "-") || "criterion";
}

function titleFromRef(ref: string): string {
  const lastSegment = ref.split(".").at(-1) ?? ref;
  return lastSegment
    .split(/[-_]+/g)
    .filter(Boolean)
    .map((part) => `${part[0]?.toUpperCase() ?? ""}${part.slice(1)}`)
    .join(" ") || ref;
}

function uniqueSorted(values: string[]): string[] {
  return [...new Set(values)].sort();
}

function required<T>(value: T | null | undefined, message: string): T {
  if (value === null || value === undefined) {
    throw new Error(message);
  }
  return value;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
