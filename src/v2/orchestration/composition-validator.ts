import type { SouthstarDb } from "../db/postgres.ts";
import { validateGeneratedNodeProfile } from "../design-library/profile-composer/generated-profile-validator.ts";
import { findLibraryEdgesFrom, findLibraryObjectByKey } from "../design-library/library-graph-store.ts";
import type {
  CandidatePacket,
  LibraryEdgeType,
  WorkflowCompositionPlan,
  WorkflowCompositionValidationIssue,
  WorkflowCompositionValidationResult,
} from "../design-library/types.ts";
import {
  GENERATED_AGENT_PROFILE_COMMAND_ENTRYPOINT,
} from "./generated-agent-profile-policy.ts";
import {
  buildGoalRequirementCoverage,
  isCoverageExceptionTask,
  isProducerTask,
} from "./goal-requirement-coverage.ts";
import type { GoalDesignPackage } from "./goal-design.ts";
import type { GoalContractV1 } from "./goal-contract.ts";
import type { RuntimeBindingCapabilities } from "./runtime-binding-capabilities.ts";
import { classifyWorkflowCompositionTask } from "./workflow-node-classifier.ts";

export type ValidateWorkflowCompositionOptions = {
  scope?: string;
  goalContract?: GoalContractV1;
  goalDesignPackage?: GoalDesignPackage;
  targetRequirementIds?: string[];
  runtimeBindingCapabilities?: RuntimeBindingCapabilities;
};

export async function validateWorkflowCompositionPlan(
  db: SouthstarDb,
  packet: CandidatePacket,
  plan: WorkflowCompositionPlan,
  options: ValidateWorkflowCompositionOptions = {},
): Promise<WorkflowCompositionValidationResult> {
  const issues: WorkflowCompositionValidationIssue[] = [];
  if (plan.schemaVersion !== "southstar.workflow_composition_plan.v1") {
    issues.push(issue("invalid_schema_version", "schemaVersion", "schemaVersion must be southstar.workflow_composition_plan.v1"));
  }
  const candidateRefSet = candidateRefs(packet);
  const selectedTemplateRef = plan.selectedWorkflowTemplateRef;
  const templatePolicy = options.goalDesignPackage?.templatePolicy;
  if (selectedTemplateRef) {
    if (!candidateRefSet.has(selectedTemplateRef)) {
      issues.push(issue("unknown_template", "selectedWorkflowTemplateRef", `template is not an approved candidate: ${selectedTemplateRef}`));
    } else if (templatePolicy?.mode === "require" && selectedTemplateRef !== templatePolicy.templateRef) {
      issues.push(issue("required_template_mismatch", "selectedWorkflowTemplateRef", `required template policy must select ${templatePolicy.templateRef}`));
    }
  } else if (templatePolicy?.mode === "require") {
    issues.push(issue("unknown_template", "selectedWorkflowTemplateRef", "required template policy must select an approved workflow template"));
  }
  const constraints = selectedTemplateRef ? compositionConstraintsForTemplate(packet, selectedTemplateRef) : null;
  validateExplicitNodePromptSpecs(plan, issues);
  validateTaskDependencies(plan, issues);
  validateProducerDependencyArtifactFlow(plan, issues);
  if (options.goalDesignPackage) {
    validateGoalDesignSlicePlan(plan, options.goalDesignPackage, issues);
  }
  if (options.goalContract && options.goalDesignPackage) {
    validateGoalRequirementCoverage(
      options.goalContract,
      plan,
      options.goalDesignPackage,
      issues,
      options.targetRequirementIds,
    );
  }
  validateCoverageConstraints(constraints, plan, issues);
  validateInputArtifactsAreSatisfied(plan, constraints, issues);
  if (selectedTemplateRef) validateTemplateSlotConstraints(selectedTemplateRef, constraints, plan, issues);
  const hostRefs = options.goalDesignPackage ? goalDesignHostRefs(options.goalDesignPackage) : new Set<string>();
  validateCandidateMembership(
    plan,
    packet,
    candidateRefSet,
    hostRefs,
    issues,
    options.runtimeBindingCapabilities,
  );
  await validateEvaluatorContracts(db, plan, issues, options.goalDesignPackage);
  validateNodeWorkerKinds(plan, issues);
  const validationScope = workflowValidationScope(options, packet);
  if (!validationScope) {
    issues.push(issue(
      "composer_output_schema_violation",
      "scope",
      "workflow composition validation requires an explicit Library scope or Goal Contract domain",
    ));
  } else {
    await validateGeneratedProfileClosure(db, plan, issues, validationScope);
    await validateEdgeConstraints(db, plan, issues, validationScope, options.goalDesignPackage);
  }
  await validatePolicyClosure(db, plan, issues);
  return { ok: issues.length === 0, issues };
}

function validateNodeWorkerKinds(
  plan: WorkflowCompositionPlan,
  issues: WorkflowCompositionValidationIssue[],
): void {
  const profiles = new Map(
    plan.generatedComponentProposals
      .filter((proposal) => proposal.kind === "agent_profile" && proposal.validationStatus === "validated" && proposal.agentProfile)
      .map((proposal) => [proposal.id, proposal.agentProfile]),
  );
  for (const [taskIndex, task] of plan.tasks.entries()) {
    const nodeType = classifyWorkflowCompositionTask(task);
    if (nodeType !== "verify" && nodeType !== "review") continue;
    const workerKind = profiles.get(task.agentProfileRef)?.workerKind;
    if (workerKind === "validation_worker" || workerKind === "review_worker") continue;
    issues.push(issue(
      "worker_kind_node_mismatch",
      `tasks.${taskIndex}.agentProfileRef`,
      `${nodeType} task ${task.id} must use a validation_worker or review_worker profile so evaluator failure can enter recovery`,
    ));
  }
}

function validateExplicitNodePromptSpecs(
  plan: WorkflowCompositionPlan,
  issues: WorkflowCompositionValidationIssue[],
): void {
  for (const [taskIndex, task] of plan.tasks.entries()) {
    if (task.nodePromptSpec) continue;
    issues.push(issue(
      "composer_output_schema_violation",
      `tasks.${taskIndex}.nodePromptSpec`,
      `task ${task.id} must declare nodePromptSpec.nodeType and its worker-facing prompt contract`,
    ));
  }
}

function workflowValidationScope(options: ValidateWorkflowCompositionOptions, packet: CandidatePacket): string | undefined {
  return nonEmptyString(options.scope)
    ?? nonEmptyString(options.goalContract?.domain)
    ?? nonEmptyString(options.goalDesignPackage?.goalContract.domain)
    ?? nonEmptyString(packet.graphMetadataCandidates?.scope);
}

function validateGoalDesignSlicePlan(
  plan: WorkflowCompositionPlan,
  packageValue: GoalDesignPackage,
  issues: WorkflowCompositionValidationIssue[],
): void {
  const slicesById = new Map(packageValue.slicePlan.slices.map((slice) => [slice.id, slice]));
  const taskIdsBySlice = new Map<string, WorkflowCompositionPlan["tasks"]>();
  for (const [taskIndex, task] of plan.tasks.entries()) {
    const sliceId = task.sliceId;
    const slice = typeof sliceId === "string" && sliceId.length > 0 ? slicesById.get(sliceId) : undefined;
    const nodeType = classifyWorkflowCompositionTask(task);
    if (!slice || !sliceId) {
      issues.push(issue(
        "unknown_slice_id",
        `tasks.${taskIndex}.sliceId`,
        `task ${task.id} must reference an existing Goal Design sliceId`,
      ));
      continue;
    }
    const tasks = taskIdsBySlice.get(sliceId) ?? [];
    tasks.push(task);
    taskIdsBySlice.set(sliceId, tasks);
    const ownedRequirementIds = new Set(slice.requirementIds);
    if (nodeType === "verify" || nodeType === "review") {
      if (!task.evaluatorProfileRef) {
        issues.push(issue(
          "evaluator_required_for_validation_task",
          `tasks.${taskIndex}.evaluatorProfileRef`,
          `${nodeType} task ${task.id} must select an evaluator profile`,
        ));
        continue;
      }
      const allowedEvaluatorRefs = new Set(packageValue.validationBindings
        .filter((binding) => task.requirementIds.includes(binding.requirementId))
        .flatMap((binding) => binding.criterionBindings.map((item) => item.evaluatorProfileRef)));
      if (allowedEvaluatorRefs.size > 0 && !allowedEvaluatorRefs.has(task.evaluatorProfileRef)) {
        issues.push(issue(
          "evaluator_binding_mismatch",
          `tasks.${taskIndex}.evaluatorProfileRef`,
          `task ${task.id} must use a frozen evaluator profile for its requirement bindings`,
        ));
      }
      continue;
    }
    for (const requirementId of task.requirementIds) {
      if (ownedRequirementIds.has(requirementId)) continue;
      issues.push(issue(
        "requirement_not_owned_by_slice",
        `tasks.${taskIndex}.requirementIds`,
        `task ${task.id} references requirement ${requirementId} outside slice ${sliceId}`,
      ));
    }
  }
  for (const [sliceIndex, slice] of packageValue.slicePlan.slices.entries()) {
    const tasks = taskIdsBySlice.get(slice.id) ?? [];
    if (!tasks.some((task) => isProducerTask(task))) {
      issues.push(issue(
        "slice_without_producer",
        `goalDesignPackage.slicePlan.slices.${sliceIndex}`,
        `slice has no producer task: ${slice.id}`,
      ));
    }
    if (!plan.tasks.some((task) => {
      const nodeType = classifyWorkflowCompositionTask(task);
      return (nodeType === "verify" || nodeType === "review")
        && task.requirementIds.some((requirementId) => slice.requirementIds.includes(requirementId));
    })) {
      issues.push(issue(
        "slice_without_evaluator",
        `goalDesignPackage.slicePlan.slices.${sliceIndex}`,
        `slice has no verify or review evaluator task: ${slice.id}`,
      ));
    }
  }
}

async function validateEvaluatorContracts(
  db: SouthstarDb,
  plan: WorkflowCompositionPlan,
  issues: WorkflowCompositionValidationIssue[],
  packageValue?: GoalDesignPackage,
): Promise<void> {
  const frozenEvaluatorRefs = new Set(
    packageValue?.validationBindings.flatMap((binding) =>
      binding.criterionBindings.map((criterionBinding) => criterionBinding.evaluatorProfileRef)
    ) ?? [],
  );
  for (const [taskIndex, task] of plan.tasks.entries()) {
    const evaluatorRef = task.evaluatorProfileRef;
    const nodeType = classifyWorkflowCompositionTask(task);
    if (!evaluatorRef) {
      if (nodeType === "verify" || nodeType === "review") {
        issues.push(issue(
          "evaluator_required_for_validation_task",
          `tasks.${taskIndex}.evaluatorProfileRef`,
          `${nodeType} task ${task.id} must select an evaluator profile`,
        ));
      }
      continue;
    }
    if (frozenEvaluatorRefs.has(evaluatorRef)) {
      if (nodeType !== "verify" && nodeType !== "review") {
        issues.push(issue(
          "evaluator_validation_binding_on_non_validation_task",
          `tasks.${taskIndex}.evaluatorProfileRef`,
          `${evaluatorRef} is a frozen Goal Design validation binding and may only be selected by verify or review tasks`,
        ));
      }
      continue;
    }
    const object = await findLibraryObjectByKey(db, evaluatorRef);
    if (!object || object.objectKind !== "evaluator_profile" || object.status !== "approved") continue;
    const state = object.state;
    const hasRuntimeEvaluators = Array.isArray(state.evaluators) && state.evaluators.length > 0;
    if (hasRuntimeEvaluators) continue;
    issues.push(issue(
      "evaluator_runtime_contract_missing",
      `tasks.${taskIndex}.evaluatorProfileRef`,
      `${evaluatorRef} exposes Goal Design verificationProcedures but no executable runtime evaluators contract; bind it to a frozen validation Criterion or omit it from this task`,
    ));
  }
}

function validateProducerDependencyArtifactFlow(
  plan: WorkflowCompositionPlan,
  issues: WorkflowCompositionValidationIssue[],
): void {
  const tasksById = new Map(plan.tasks.map((task) => [task.id, task]));
  for (const [taskIndex, task] of plan.tasks.entries()) {
    if (!isProducerTask(task)) continue;
    for (const dependencyId of task.dependsOn) {
      const dependency = tasksById.get(dependencyId);
      if (!dependency || !isProducerTask(dependency)) continue;
      if (dependency.outputArtifactRefs.some((ref) => task.inputArtifactRefs.includes(ref))) continue;
      issues.push(issue(
        "producer_dependency_without_artifact_flow",
        `tasks.${taskIndex}.dependsOn`,
        `producer task ${task.id} depends on producer ${dependencyId} without consuming one of its output artifacts`,
      ));
    }
  }
}

function validateGoalRequirementCoverage(
  goalContract: GoalContractV1,
  plan: WorkflowCompositionPlan,
  goalDesignPackage: GoalDesignPackage,
  issues: WorkflowCompositionValidationIssue[],
  targetRequirementIds: string[] | undefined,
): void {
  const knownRequirementIds = new Set(goalContract.requirements.map((requirement) => requirement.id));
  const targetRequirementIdSet = targetRequirementIds === undefined
    ? knownRequirementIds
    : new Set(targetRequirementIds);
  if (targetRequirementIds !== undefined && targetRequirementIdSet.size === 0) {
    issues.push(issue(
      "target_requirement_scope_empty",
      "targetRequirementIds",
      "targetRequirementIds must contain at least one Goal Contract requirement id",
    ));
  }
  for (const targetRequirementId of targetRequirementIdSet) {
    if (knownRequirementIds.has(targetRequirementId)) continue;
    issues.push(issue(
      "unknown_target_requirement_id",
      "targetRequirementIds",
      `targetRequirementIds references unknown Goal Contract requirement: ${targetRequirementId}`,
    ));
  }
  const validTargetRequirementIds = new Set(
    [...targetRequirementIdSet].filter((requirementId) => knownRequirementIds.has(requirementId)),
  );
  for (const [taskIndex, task] of plan.tasks.entries()) {
    const requirementIds = task.requirementIds ?? [];
    for (const requirementId of requirementIds) {
      if (!knownRequirementIds.has(requirementId)) {
        issues.push(issue(
          "unknown_requirement_id",
          `tasks.${taskIndex}.requirementIds`,
          `task ${task.id} references unknown Goal Contract requirement: ${requirementId}`,
        ));
      } else if (!validTargetRequirementIds.has(requirementId)) {
        issues.push(issue(
          "requirement_outside_target_scope",
          `tasks.${taskIndex}.requirementIds`,
          `task ${task.id} references Goal Contract requirement outside targetRequirementIds: ${requirementId}`,
        ));
      }
    }
    if (requirementIds.some((requirementId) => validTargetRequirementIds.has(requirementId))) continue;
    if (isCoverageExceptionTask(task)) continue;
    issues.push(issue(
      "task_without_requirement_coverage",
      `tasks.${taskIndex}.requirementIds`,
      `task ${task.id} does not contribute to a Goal Contract requirement`,
    ));
  }

  if (validTargetRequirementIds.size === 0) return;
  const coverage = buildGoalRequirementCoverage({
    goalContract,
    composition: plan,
    goalDesignPackage,
    targetRequirementIds: [...validTargetRequirementIds],
  });
  const coverageByRequirementId = new Map(coverage.entries.map((entry) => [entry.requirementId, entry]));
  const tasksById = new Map(plan.tasks.map((task) => [task.id, task]));
  for (const [requirementIndex, requirement] of goalContract.requirements.entries()) {
    if (!validTargetRequirementIds.has(requirement.id)) continue;
    if (!requirement.acceptanceCriteria.some((criterion) => criterion.blocking)) continue;
    const entry = coverageByRequirementId.get(requirement.id)!;
    const path = `goalContract.requirements.${requirementIndex}`;
    if (entry.producerTaskIds.length === 0) {
      issues.push(issue(
        "requirement_missing_producer",
        path,
        `blocking requirement has no producer task: ${requirement.id}`,
      ));
    }
    if (entry.artifactRefs.length === 0) {
      issues.push(issue(
        "requirement_missing_artifact",
        path,
        `blocking requirement has no outcome or evidence artifact: ${requirement.id}`,
      ));
    }
    const coverageArtifactRefs = new Set(entry.artifactRefs.map(canonicalArtifactRef));
    for (const criterionBinding of entry.criterionBindings) {
      if (coverageArtifactRefs.has(canonicalArtifactRef(criterionBinding.artifactContractRef))) continue;
      issues.push(issue(
        "requirement_missing_artifact",
        `${path}.acceptanceCriteria`,
        `outcome producer or evidence tasks for ${requirement.id} must emit the frozen Criterion artifact contract: ${criterionBinding.artifactContractRef}`,
      ));
    }
    if (entry.evaluatorTaskIds.length === 0) {
      issues.push(issue(
        "requirement_missing_evaluator",
        path,
        `blocking requirement has no verify or review evaluator task: ${requirement.id}`,
      ));
    }
    // Outcome producers and evidence collectors have different coverage roles.
    // Each frozen Criterion is evaluated by the evaluator profile selected for
    // that Criterion. Require a matching evaluator task to directly consume
    // every task that emits that Criterion's artifact contract. A requirement
    // may legitimately have multiple frozen evaluator profiles (for example,
    // one dataset evaluator and one evidence evaluator), so a single task
    // must not be forced to depend on unrelated Criterion artifacts.
    const coverageArtifactTaskIds = [...new Set([
      ...entry.producerTaskIds,
      ...(entry.evidenceTaskIds ?? []),
    ])];
    const independentEvaluator = entry.criterionBindings.length > 0 && entry.criterionBindings.every((criterionBinding) => {
      const criterionArtifactRef = canonicalArtifactRef(criterionBinding.artifactContractRef);
      const criterionArtifactTaskIds = coverageArtifactTaskIds.filter((taskId) => {
        const task = tasksById.get(taskId);
        return task?.outputArtifactRefs.some((artifactRef) => canonicalArtifactRef(artifactRef) === criterionArtifactRef) ?? false;
      });
      if (criterionArtifactTaskIds.length === 0) return false;
      return entry.evaluatorTaskIds.some((evaluatorTaskId) => {
        if (entry.producerTaskIds.includes(evaluatorTaskId) || (entry.evidenceTaskIds ?? []).includes(evaluatorTaskId)) return false;
        const evaluatorTask = tasksById.get(evaluatorTaskId);
        if (!evaluatorTask || evaluatorTask.evaluatorProfileRef !== criterionBinding.evaluatorProfileRef) return false;
        return criterionArtifactTaskIds.every((taskId) => evaluatorTask.dependsOn.includes(taskId));
      });
    });
    if (!independentEvaluator) {
      issues.push(issue(
        "requirement_evaluator_not_independent",
        path,
        `blocking requirement evaluator must be distinct from and directly depend on every frozen Criterion artifact source: ${requirement.id}`,
      ));
    }
  }
}

type CompositionTaskGroupMatcher = {
  taskId?: string;
  agentDefinitionRef?: string;
  agentProfileRef?: string;
  skillRef?: string;
  instructionRef?: string;
  toolGrantRef?: string;
  outputArtifactRef?: string;
};

type CompositionRequiredTaskGroup = {
  id: string;
  minCount: number;
  matchAny: CompositionTaskGroupMatcher[];
};

type CompositionRequiredGroupDependency = {
  fromGroup: string;
  toGroup: string;
};

type CompositionTemplateSlotConstraint = {
  slotRef: string;
  matchAny: CompositionTaskGroupMatcher[];
};

type CompositionConstraints = {
  requiredTaskGroups: CompositionRequiredTaskGroup[];
  requiredGroupDependencies: CompositionRequiredGroupDependency[];
  templateSlots: CompositionTemplateSlotConstraint[];
  initialArtifactRefs: string[];
};

function validateCoverageConstraints(
  constraints: CompositionConstraints | null,
  plan: WorkflowCompositionPlan,
  issues: WorkflowCompositionValidationIssue[],
): void {
  if (!constraints) return;
  const taskIdsByGroup = new Map<string, Set<string>>();
  const taskIndexById = new Map<string, number>(plan.tasks.map((task, index) => [task.id, index]));
  const tasksById = new Map(plan.tasks.map((task) => [task.id, task]));

  for (const rule of constraints.requiredTaskGroups) {
    const matchedTaskIds = new Set(
      plan.tasks.filter((task) => matchesTaskGroupRule(task, rule)).map((task) => task.id),
    );
    taskIdsByGroup.set(rule.id, matchedTaskIds);
    if (matchedTaskIds.size === 0) {
      issues.push(
        issue(
          "missing_required_task_group",
          `compositionConstraints.requiredTaskGroups.${rule.id}`,
          `composition is missing required task group: ${rule.id}`,
        ),
      );
      continue;
    }
    if (matchedTaskIds.size < rule.minCount) {
      issues.push(
        issue(
          "insufficient_task_group_count",
          `compositionConstraints.requiredTaskGroups.${rule.id}`,
          `task group ${rule.id} requires at least ${rule.minCount} task(s), found ${matchedTaskIds.size}`,
        ),
      );
    }
  }

  for (const dependency of constraints.requiredGroupDependencies) {
    const fromTaskIds = taskIdsByGroup.get(dependency.fromGroup);
    const toTaskIds = taskIdsByGroup.get(dependency.toGroup);
    if (!fromTaskIds || !toTaskIds || fromTaskIds.size === 0 || toTaskIds.size === 0) {
      continue;
    }
    for (const fromTaskId of fromTaskIds) {
      const fromTask = tasksById.get(fromTaskId);
      if (!fromTask) continue;
      const dependsOnRequiredGroup = fromTask.dependsOn.some((dependencyTaskId) => toTaskIds.has(dependencyTaskId));
      if (dependsOnRequiredGroup) continue;
      const taskIndex = taskIndexById.get(fromTaskId);
      issues.push(
        issue(
          "missing_required_group_dependency",
          taskIndex === undefined ? "tasks" : `tasks.${taskIndex}.dependsOn`,
          `task group ${dependency.fromGroup} must depend on task group ${dependency.toGroup}`,
        ),
      );
    }
  }
}

function validateInputArtifactsAreSatisfied(
  plan: WorkflowCompositionPlan,
  constraints: CompositionConstraints | null,
  issues: WorkflowCompositionValidationIssue[],
): void {
  const initialArtifacts = new Set(constraints?.initialArtifactRefs ?? []);
  const taskById = new Map(plan.tasks.map((task) => [task.id, task]));

  for (const [taskIndex, task] of plan.tasks.entries()) {
    const availableArtifacts = new Set(initialArtifacts);
    const upstreamTaskIds = collectUpstreamTaskIds(task, taskById);
    for (const upstreamTaskId of upstreamTaskIds) {
      const upstreamTask = taskById.get(upstreamTaskId);
      if (!upstreamTask) continue;
      for (const artifactRef of upstreamTask.outputArtifactRefs) {
        availableArtifacts.add(artifactRef);
      }
    }
    for (const artifactRef of task.inputArtifactRefs) {
      if (availableArtifacts.has(artifactRef)) continue;
      issues.push(
        issue(
          "input_artifact_not_satisfied",
          `tasks.${taskIndex}.inputArtifactRefs`,
          `task ${task.id} input artifact is not satisfied by initial artifacts or upstream outputs: ${artifactRef}`,
        ),
      );
    }
  }
}

function collectUpstreamTaskIds(
  task: WorkflowCompositionPlan["tasks"][number],
  taskById: Map<string, WorkflowCompositionPlan["tasks"][number]>,
): Set<string> {
  const upstreamTaskIds = new Set<string>();
  const stack = [...task.dependsOn];
  while (stack.length > 0) {
    const dependencyTaskId = stack.pop();
    if (!dependencyTaskId || upstreamTaskIds.has(dependencyTaskId)) continue;
    upstreamTaskIds.add(dependencyTaskId);
    const dependencyTask = taskById.get(dependencyTaskId);
    if (!dependencyTask) continue;
    stack.push(...dependencyTask.dependsOn);
  }
  return upstreamTaskIds;
}

function validateTemplateSlotConstraints(
  templateRef: string,
  constraints: CompositionConstraints | null,
  plan: WorkflowCompositionPlan,
  issues: WorkflowCompositionValidationIssue[],
): void {
  if (!constraints || constraints.templateSlots.length === 0) return;
  const slotByRef = new Map(constraints.templateSlots.map((slot) => [slot.slotRef, slot]));

  for (const [taskIndex, task] of plan.tasks.entries()) {
    const slot = slotByRef.get(task.templateSlotRef);
    if (!slot) {
      issues.push(
        issue(
          "template_slot_not_allowed",
          `tasks.${taskIndex}.templateSlotRef`,
          `template ${templateRef} does not allow slot: ${task.templateSlotRef}`,
        ),
      );
      continue;
    }
    if (slot.matchAny.length === 0) continue;
    if (slot.matchAny.some((matcher) => matchesTaskGroupMatcher(task, matcher))) continue;
    issues.push(
      issue(
        "template_slot_not_allowed",
        `tasks.${taskIndex}.templateSlotRef`,
        `task ${task.id} does not satisfy template slot constraints for slot: ${task.templateSlotRef}`,
      ),
    );
  }
}

function compositionConstraintsForTemplate(
  packet: CandidatePacket,
  templateRef: string,
): CompositionConstraints | null {
  const templateCandidate = packet.workflowTemplateCandidates.find((candidate) => candidate.ref === templateRef);
  if (!templateCandidate || !isRecord(templateCandidate.state)) return null;
  const rawConstraints = templateCandidate.state.compositionConstraints;
  if (!isRecord(rawConstraints)) return null;
  const requiredTaskGroups = parseRequiredTaskGroups(rawConstraints.requiredTaskGroups);
  const requiredGroupDependencies = parseRequiredGroupDependencies(rawConstraints.requiredGroupDependencies);
  const templateSlots = parseTemplateSlotConstraints(rawConstraints.templateSlots);
  const initialArtifactRefs = parseStringArray(rawConstraints.initialArtifactRefs);
  if (
    requiredTaskGroups.length === 0
    && requiredGroupDependencies.length === 0
    && templateSlots.length === 0
    && initialArtifactRefs.length === 0
  ) {
    return null;
  }
  return { requiredTaskGroups, requiredGroupDependencies, templateSlots, initialArtifactRefs };
}

function parseRequiredTaskGroups(value: unknown): CompositionRequiredTaskGroup[] {
  if (!Array.isArray(value)) return [];
  const rules: CompositionRequiredTaskGroup[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    if (typeof item.id !== "string" || item.id.length === 0) continue;
    const matchAny = parseTaskGroupMatchers(item.matchAny);
    if (matchAny.length === 0) continue;
    const minCount = typeof item.minCount === "number" && Number.isFinite(item.minCount) && item.minCount > 0
      ? Math.floor(item.minCount)
      : 1;
    rules.push({
      id: item.id,
      minCount,
      matchAny,
    });
  }
  return rules;
}

function parseRequiredGroupDependencies(value: unknown): CompositionRequiredGroupDependency[] {
  if (!Array.isArray(value)) return [];
  const dependencies: CompositionRequiredGroupDependency[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    if (typeof item.fromGroup !== "string" || item.fromGroup.length === 0) continue;
    if (typeof item.toGroup !== "string" || item.toGroup.length === 0) continue;
    dependencies.push({ fromGroup: item.fromGroup, toGroup: item.toGroup });
  }
  return dependencies;
}

function parseTaskGroupMatchers(value: unknown): CompositionTaskGroupMatcher[] {
  if (!Array.isArray(value)) return [];
  const matchers: CompositionTaskGroupMatcher[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const matcher: CompositionTaskGroupMatcher = {};
    if (typeof item.taskId === "string" && item.taskId.length > 0) matcher.taskId = item.taskId;
    if (typeof item.agentDefinitionRef === "string" && item.agentDefinitionRef.length > 0) matcher.agentDefinitionRef = item.agentDefinitionRef;
    if (typeof item.agentProfileRef === "string" && item.agentProfileRef.length > 0) matcher.agentProfileRef = item.agentProfileRef;
    if (typeof item.skillRef === "string" && item.skillRef.length > 0) matcher.skillRef = item.skillRef;
    if (typeof item.instructionRef === "string" && item.instructionRef.length > 0) matcher.instructionRef = item.instructionRef;
    if (typeof item.toolGrantRef === "string" && item.toolGrantRef.length > 0) matcher.toolGrantRef = item.toolGrantRef;
    if (typeof item.outputArtifactRef === "string" && item.outputArtifactRef.length > 0) matcher.outputArtifactRef = item.outputArtifactRef;
    if (Object.keys(matcher).length === 0) continue;
    matchers.push(matcher);
  }
  return matchers;
}

function parseTemplateSlotConstraints(value: unknown): CompositionTemplateSlotConstraint[] {
  if (!Array.isArray(value)) return [];
  const slots: CompositionTemplateSlotConstraint[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const slotRef = typeof item.slotRef === "string" && item.slotRef.length > 0
      ? item.slotRef
      : typeof item.id === "string" && item.id.length > 0
        ? item.id
        : null;
    if (!slotRef) continue;
    slots.push({
      slotRef,
      matchAny: parseTaskGroupMatchers(item.matchAny),
    });
  }
  return slots;
}

function parseStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.length > 0);
}

function matchesTaskGroupRule(task: WorkflowCompositionPlan["tasks"][number], rule: CompositionRequiredTaskGroup): boolean {
  return rule.matchAny.some((matcher) => matchesTaskGroupMatcher(task, matcher));
}

function matchesTaskGroupMatcher(task: WorkflowCompositionPlan["tasks"][number], matcher: CompositionTaskGroupMatcher): boolean {
  if (matcher.taskId && task.id !== matcher.taskId) return false;
  if (matcher.agentDefinitionRef && task.agentDefinitionRef !== matcher.agentDefinitionRef) return false;
  if (matcher.agentProfileRef && task.agentProfileRef !== matcher.agentProfileRef) return false;
  if (matcher.skillRef && !task.skillRefs.includes(matcher.skillRef)) return false;
  if (matcher.instructionRef && !task.instructionRefs.includes(matcher.instructionRef)) return false;
  if (matcher.toolGrantRef && !task.toolGrantRefs.includes(matcher.toolGrantRef)) return false;
  if (matcher.outputArtifactRef && !task.outputArtifactRefs.includes(matcher.outputArtifactRef)) return false;
  return true;
}

function validateTaskDependencies(plan: WorkflowCompositionPlan, issues: WorkflowCompositionValidationIssue[]): void {
  const taskIds = new Set<string>();
  for (const [index, task] of plan.tasks.entries()) {
    if (taskIds.has(task.id)) {
      issues.push(issue("duplicate_task_id", `tasks.${index}.id`, `duplicate task id: ${task.id}`));
    }
    taskIds.add(task.id);
  }

  for (const [index, task] of plan.tasks.entries()) {
    for (const dependencyTaskId of task.dependsOn) {
      if (!taskIds.has(dependencyTaskId)) {
        issues.push(issue("unknown_dependency", `tasks.${index}.dependsOn`, `unknown dependency: ${dependencyTaskId}`));
      }
    }
  }

  if (hasCycle(plan.tasks.map((task) => ({ id: task.id, dependsOn: task.dependsOn })))) {
    issues.push(issue("dependency_cycle", "tasks", "task dependency graph contains a cycle"));
  }
}

function validateCandidateMembership(
  plan: WorkflowCompositionPlan,
  packet: CandidatePacket,
  candidateRefSet: Set<string>,
  hostRefs: Set<string>,
  issues: WorkflowCompositionValidationIssue[],
  runtimeBindingCapabilities?: RuntimeBindingCapabilities,
): void {
  const generatedRefs = new Set(plan.generatedComponentProposals.map((proposal) => proposal.id));
  const validatedGeneratedAgentProfileRefs = validatedGeneratedAgentProfiles(plan);
  for (const [taskIndex, task] of plan.tasks.entries()) {
    const generatedProfileSelected = generatedRefs.has(task.agentProfileRef);
    if (generatedProfileSelected && !validatedGeneratedAgentProfileRefs.has(task.agentProfileRef)) {
      issues.push(
        issue(
          "generated_component_selected",
          `tasks.${taskIndex}.agentProfileRef`,
          `generated proposal cannot be selected for runtime: ${task.agentProfileRef}`,
        ),
      );
    }
    if (generatedProfileSelected && validatedGeneratedAgentProfileRefs.has(task.agentProfileRef)) {
      validateSelectedGeneratedProfileSpec(
        plan,
        task.agentProfileRef,
        taskIndex,
        issues,
        runtimeBindingCapabilities,
      );
    }

    const selectedRefs = generatedProfileSelected
      ? [
          ...(task.evaluatorProfileRef ? [task.evaluatorProfileRef] : []),
          ...(task.contextPolicyRef ? [task.contextPolicyRef] : []),
          ...(task.workspacePolicyRef ? [task.workspacePolicyRef] : []),
          ...task.vaultLeasePolicyRefs,
          ...task.inputArtifactRefs,
          ...task.outputArtifactRefs,
        ]
      : [
          task.agentDefinitionRef,
          task.agentProfileRef,
          ...(task.evaluatorProfileRef ? [task.evaluatorProfileRef] : []),
          ...task.instructionRefs,
          ...task.skillRefs,
          ...task.toolGrantRefs,
          ...task.mcpGrantRefs,
          ...task.vaultLeasePolicyRefs,
          ...task.inputArtifactRefs,
          ...task.outputArtifactRefs,
          ...(task.contextPolicyRef ? [task.contextPolicyRef] : []),
          ...(task.workspacePolicyRef ? [task.workspacePolicyRef] : []),
        ];
    for (const ref of selectedRefs) {
      if (!candidateRefSet.has(ref) && !hostRefs.has(ref)) {
        issues.push(issue("ref_not_in_candidate_packet", `tasks.${taskIndex}`, `ref is not in candidate packet: ${ref}`));
      }
    }
    if (validatedGeneratedAgentProfileRefs.has(task.agentProfileRef)) {
      validateGeneratedProfilePrimitiveMembership(packet, task, taskIndex, issues);
      const proposal = plan.generatedComponentProposals.find((candidate) => candidate.id === task.agentProfileRef);
      for (const ref of [proposal?.agentProfile?.contextPolicyRef, proposal?.agentProfile?.sessionPolicyRef]) {
        if (ref && !candidateRefSet.has(ref) && !hostRefs.has(ref)) {
          issues.push(issue("ref_not_in_candidate_packet", `tasks.${taskIndex}.agentProfileRef`, `policy ref is not in candidate packet: ${ref}`));
        }
      }
    }
    validateGraphMetadataConflictEdges(packet, task, taskIndex, issues);
  }
}

function validateSelectedGeneratedProfileSpec(
  plan: WorkflowCompositionPlan,
  profileRef: string,
  taskIndex: number,
  issues: WorkflowCompositionValidationIssue[],
  runtimeBindingCapabilities?: RuntimeBindingCapabilities,
): void {
  const proposalIndex = plan.generatedComponentProposals.findIndex((candidate) => candidate.id === profileRef);
  const proposal = proposalIndex >= 0 ? plan.generatedComponentProposals[proposalIndex] : undefined;
  const path = `generatedComponentProposals.${proposalIndex}.agentProfile`;
  const profile = proposal?.agentProfile;
  if (!profile) {
    issues.push(issue("generated_profile_missing_agent_profile", path, `selected generated profile must include agentProfile: ${profileRef}`));
    return;
  }

  const requiredStringFields = [
    "workerKind",
    "provider",
    "model",
    "thinkingLevel",
    "harnessRef",
    "instruction",
    "promptTemplateRef",
    "contextPolicyRef",
    "sessionPolicyRef",
  ] as const;
  for (const field of requiredStringFields) {
    if (typeof profile[field] !== "string" || profile[field].trim().length === 0) {
      issues.push(issue("generated_profile_incomplete_agent_profile", `${path}.${field}`, `selected generated profile is missing ${field}: ${profileRef}`));
    }
  }
  for (const field of ["memoryScopes", "agentsMdRefs", "vaultLeasePolicyRefs"] as const) {
    if (!Array.isArray(profile[field])) {
      issues.push(issue("generated_profile_incomplete_agent_profile", `${path}.${field}`, `selected generated profile must include ${field}: ${profileRef}`));
    }
  }

  const toolPolicy = profile.toolPolicy;
  for (const field of ["allowedTools", "deniedTools", "requiresApprovalFor"] as const) {
    if (!Array.isArray(toolPolicy?.[field])) {
      issues.push(issue("generated_profile_incomplete_agent_profile", `${path}.toolPolicy.${field}`, `selected generated profile toolPolicy must include ${field}: ${profileRef}`));
    }
  }

  const budgetPolicy = profile.budgetPolicy;
  for (const field of ["maxInputTokens", "maxOutputTokens", "maxWallTimeSeconds"] as const) {
    if (typeof budgetPolicy?.[field] !== "number" || !Number.isFinite(budgetPolicy[field])) {
      issues.push(issue("generated_profile_incomplete_agent_profile", `${path}.budgetPolicy.${field}`, `selected generated profile budgetPolicy must include ${field}: ${profileRef}`));
    }
  }

  const task = plan.tasks[taskIndex];
  if (task && !task.toolGrantRefs.every((ref) => profile.toolPolicy?.allowedTools?.includes(ref))) {
    issues.push(issue("generated_profile_incomplete_agent_profile", `${path}.toolPolicy.allowedTools`, `selected generated profile toolPolicy must allow the task toolGrantRefs: ${profileRef}`));
  }
  if (task && !task.vaultLeasePolicyRefs.every((ref) => profile.vaultLeasePolicyRefs?.includes(ref))) {
    issues.push(issue("generated_profile_incomplete_agent_profile", `${path}.vaultLeasePolicyRefs`, `selected generated profile must include the task vaultLeasePolicyRefs: ${profileRef}`));
  }

  const execution = profile.execution;
  if (!execution) {
    issues.push(issue("generated_profile_incomplete_agent_profile", `${path}.execution`, `selected generated profile must include execution: ${profileRef}`));
    return;
  }
  if (execution.engine !== "tork") {
    issues.push(issue("generated_profile_incomplete_agent_profile", `${path}.execution.engine`, `selected generated profile execution.engine must be tork: ${profileRef}`));
  }
  if (typeof execution.image !== "string" || execution.image.trim().length === 0) {
    issues.push(issue("generated_profile_incomplete_agent_profile", `${path}.execution.image`, `selected generated profile execution must include image: ${profileRef}`));
  }
  validateRuntimeBindingCapability(runtimeBindingCapabilities?.providers, profile.provider, `${path}.provider`, profileRef, issues);
  validateRuntimeBindingCapability(runtimeBindingCapabilities?.models, profile.model, `${path}.model`, profileRef, issues);
  validateRuntimeBindingCapability(runtimeBindingCapabilities?.harnesses, profile.harnessRef, `${path}.harnessRef`, profileRef, issues);
  validateRuntimeBindingCapability(runtimeBindingCapabilities?.executionEngines, execution.engine, `${path}.execution.engine`, profileRef, issues);
  validateRuntimeBindingCapability(runtimeBindingCapabilities?.images, execution.image, `${path}.execution.image`, profileRef, issues);
  if (!Array.isArray(execution.command) || execution.command.length === 0) {
    issues.push(issue("generated_profile_incomplete_agent_profile", `${path}.execution.command`, `selected generated profile execution must include command: ${profileRef}`));
  }
  if (Array.isArray(execution.command) && execution.command[0] !== GENERATED_AGENT_PROFILE_COMMAND_ENTRYPOINT) {
    issues.push(issue(
      "generated_profile_invalid_value",
      `${path}.execution.command`,
      `selected generated profile execution.command must start with ${GENERATED_AGENT_PROFILE_COMMAND_ENTRYPOINT}: ${profileRef}`,
    ));
  }
  if (!execution.env || typeof execution.env !== "object" || Array.isArray(execution.env)) {
    issues.push(issue("generated_profile_incomplete_agent_profile", `${path}.execution.env`, `selected generated profile execution must include env object: ${profileRef}`));
  }
  if (!Array.isArray(execution.mounts)) {
    issues.push(issue("generated_profile_incomplete_agent_profile", `${path}.execution.mounts`, `selected generated profile execution must include mounts array: ${profileRef}`));
  }
  if (Array.isArray(execution.mounts)) {
    for (const [mountIndex, mount] of execution.mounts.entries()) {
      if (!mount || typeof mount !== "object" || Array.isArray(mount)) {
        issues.push(issue("generated_profile_invalid_value", `${path}.execution.mounts.${mountIndex}`, `selected generated profile execution mount must be an object: ${profileRef}`));
        continue;
      }
      const source = (mount as { source?: unknown }).source;
      const target = (mount as { target?: unknown }).target;
      if (typeof source !== "string" || !isHostMountSource(source)) {
        issues.push(issue(
          "generated_profile_invalid_value",
          `${path}.execution.mounts.${mountIndex}.source`,
          `selected generated profile execution mount source must be an absolute host path; workspace mounts are injected by runtime: ${profileRef}`,
        ));
      }
      if (typeof target !== "string" || !target.startsWith("/")) {
        issues.push(issue(
          "generated_profile_invalid_value",
          `${path}.execution.mounts.${mountIndex}.target`,
          `selected generated profile execution mount target must be an absolute container path: ${profileRef}`,
        ));
      }
    }
  }
  if (typeof execution.timeoutSeconds !== "number" || !Number.isFinite(execution.timeoutSeconds)) {
    issues.push(issue("generated_profile_incomplete_agent_profile", `${path}.execution.timeoutSeconds`, `selected generated profile execution must include timeoutSeconds: ${profileRef}`));
  }
  if (typeof execution.infraRetry?.maxAttempts !== "number" || !Number.isFinite(execution.infraRetry.maxAttempts)) {
    issues.push(issue("generated_profile_incomplete_agent_profile", `${path}.execution.infraRetry.maxAttempts`, `selected generated profile execution must include infraRetry.maxAttempts: ${profileRef}`));
  }
}

function validateRuntimeBindingCapability(
  allowedValues: string[] | undefined,
  value: unknown,
  path: string,
  profileRef: string,
  issues: WorkflowCompositionValidationIssue[],
): void {
  if (!allowedValues || (typeof value === "string" && allowedValues.includes(value))) return;
  issues.push(issue(
    "generated_profile_invalid_value",
    path,
    `runtime host does not advertise binding ${String(value)} for ${profileRef}; configure the host capability or select an advertised binding`,
  ));
}

function isHostMountSource(value: string): boolean {
  return value.startsWith("/") && !value.startsWith("/workspace/");
}

function validateGeneratedProfilePrimitiveMembership(
  packet: CandidatePacket,
  task: WorkflowCompositionPlan["tasks"][number],
  taskIndex: number,
  issues: WorkflowCompositionValidationIssue[],
): void {
  const primitiveCandidates = packet.profilePrimitiveCandidates ?? {
    agents: [],
    skills: [],
    tools: [],
    mcpGrants: [],
    instructions: [],
  };
  const metadataRefs = graphMetadataRefSet(packet);
  const agents = metadataRefs ?? new Set(primitiveCandidates.agents);
  const skills = metadataRefs ?? new Set(primitiveCandidates.skills);
  const tools = metadataRefs ?? new Set(primitiveCandidates.tools);
  const mcpGrants = metadataRefs ?? new Set(primitiveCandidates.mcpGrants);
  const instructions = metadataRefs ?? new Set(primitiveCandidates.instructions);

  requirePrimitiveRef(agents, task.agentDefinitionRef, `tasks.${taskIndex}.agentDefinitionRef`, issues);
  for (const [index, ref] of task.skillRefs.entries()) {
    requirePrimitiveRef(skills, ref, `tasks.${taskIndex}.skillRefs.${index}`, issues);
  }
  for (const [index, ref] of task.toolGrantRefs.entries()) {
    requirePrimitiveRef(tools, ref, `tasks.${taskIndex}.toolGrantRefs.${index}`, issues);
  }
  for (const [index, ref] of task.mcpGrantRefs.entries()) {
    requirePrimitiveRef(mcpGrants, ref, `tasks.${taskIndex}.mcpGrantRefs.${index}`, issues);
  }
  for (const [index, ref] of task.instructionRefs.entries()) {
    requirePrimitiveRef(instructions, ref, `tasks.${taskIndex}.instructionRefs.${index}`, issues);
  }
}

function validatedGeneratedAgentProfiles(plan: WorkflowCompositionPlan): Set<string> {
  return new Set(
    plan.generatedComponentProposals
      .filter((proposal) => proposal.kind === "agent_profile" && proposal.validationStatus === "validated")
      .map((proposal) => proposal.id),
  );
}

function requirePrimitiveRef(
  allowedRefs: Set<string>,
  ref: string,
  path: string,
  issues: WorkflowCompositionValidationIssue[],
): void {
  if (allowedRefs.has(ref)) return;
  issues.push(issue("ref_not_in_candidate_packet", path, `ref is not in profile primitive candidates: ${ref}`));
}

function validateGraphMetadataConflictEdges(
  packet: CandidatePacket,
  task: WorkflowCompositionPlan["tasks"][number],
  taskIndex: number,
  issues: WorkflowCompositionValidationIssue[],
): void {
  const graph = packet.graphMetadataCandidates;
  if (!graph) return;
  const selected = new Set([
    task.agentDefinitionRef,
    task.agentProfileRef,
    ...task.instructionRefs,
    ...task.skillRefs,
    ...task.toolGrantRefs,
    ...task.mcpGrantRefs,
    ...task.vaultLeasePolicyRefs,
    ...task.inputArtifactRefs,
    ...task.outputArtifactRefs,
    ...(task.evaluatorProfileRef ? [task.evaluatorProfileRef] : []),
  ]);
  for (const edge of graph.edges) {
    if (edge.type !== "conflicts_with" && edge.type !== "incompatible_with") continue;
    if (selected.has(edge.from) && selected.has(edge.to)) {
      issues.push(issue("conflicting_refs", `tasks.${taskIndex}`, `${edge.from} ${edge.type} ${edge.to}`));
    }
  }
}

async function validateGeneratedProfileClosure(
  db: SouthstarDb,
  plan: WorkflowCompositionPlan,
  issues: WorkflowCompositionValidationIssue[],
  scope: string,
): Promise<void> {
  const generatedProfileRefs = validatedGeneratedAgentProfiles(plan);
  for (const [taskIndex, task] of plan.tasks.entries()) {
    if (!generatedProfileRefs.has(task.agentProfileRef)) continue;
    const validation = await validateGeneratedNodeProfile(db, {
      scope,
      nodeId: task.id,
      agentRef: task.agentDefinitionRef,
      skillRefs: task.skillRefs,
      toolGrantRefs: task.toolGrantRefs,
      mcpGrantRefs: task.mcpGrantRefs,
      instructionRefs: task.instructionRefs,
    });
    for (const validationIssue of validation.issues) {
      issues.push(issue(
        validationIssue.code as WorkflowCompositionValidationIssue["code"],
        `tasks.${taskIndex}.${validationIssue.path}`,
        validationIssue.message,
      ));
    }
  }
}

async function validatePolicyClosure(
  db: SouthstarDb,
  plan: WorkflowCompositionPlan,
  issues: WorkflowCompositionValidationIssue[],
): Promise<void> {
  const refsByKind = new Map<string, { kind: "context" | "session" | "memory" | "workspace"; path: string }>();
  const add = (ref: unknown, kind: "context" | "session" | "memory" | "workspace", path: string) => {
    if (typeof ref !== "string" || ref.trim().length === 0) return;
    if (!refsByKind.has(ref)) refsByKind.set(ref, { kind, path });
  };
  const generatedProposals = new Map(
    plan.generatedComponentProposals
      .filter((proposal) => proposal.kind === "agent_profile" && proposal.validationStatus === "validated")
      .map((proposal) => [proposal.id, proposal.agentProfile]),
  );
  for (const [taskIndex, task] of plan.tasks.entries()) {
    add(task.contextPolicyRef, "context", `tasks.${taskIndex}.contextPolicyRef`);
    add(task.workspacePolicyRef, "workspace", `tasks.${taskIndex}.workspacePolicyRef`);
    const profile = generatedProposals.get(task.agentProfileRef);
    if (profile) {
      add(profile.contextPolicyRef, "context", `generatedComponentProposals.${task.agentProfileRef}.agentProfile.contextPolicyRef`);
      add(profile.sessionPolicyRef, "session", `generatedComponentProposals.${task.agentProfileRef}.agentProfile.sessionPolicyRef`);
      continue;
    }
    const profileObject = await findLibraryObjectByKey(db, task.agentProfileRef);
    const runtimeProfile = profileObject?.state.runtimeProfile;
    if (!runtimeProfile || typeof runtimeProfile !== "object" || Array.isArray(runtimeProfile)) continue;
    const record = runtimeProfile as Record<string, unknown>;
    add(record.contextPolicyRef, "context", `agentProfiles.${task.agentProfileRef}.contextPolicyRef`);
    add(record.sessionPolicyRef, "session", `agentProfiles.${task.agentProfileRef}.sessionPolicyRef`);
  }

  const loaded = new Map<string, Record<string, unknown>>();
  const checked = new Set<string>();
  const check = async (ref: string, expectedKind: "context" | "session" | "memory" | "workspace", path: string): Promise<void> => {
    const existing = loaded.get(ref);
    if (existing) {
      checkPolicyKind(existing, ref, expectedKind, path, issues);
      return;
    }
    const object = await findLibraryObjectByKey(db, ref);
    if (!object) {
      issues.push(issue("policy_ref_not_in_library", path, `policy ref is not an approved Library object: ${ref}`));
      return;
    }
    if (object.objectKind !== "policy_bundle" || object.status !== "approved" || !object.headVersionId) {
      issues.push(issue("policy_bundle_not_approved", path, `policy ref must resolve to an approved immutable policy_bundle: ${ref}`));
      return;
    }
    loaded.set(ref, object.state);
    checkPolicyKind(object.state, ref, expectedKind, path, issues);
  };

  for (const [ref, target] of refsByKind) {
    await check(ref, target.kind, target.path);
    if (target.kind !== "context" || checked.has(ref)) continue;
    checked.add(ref);
    const state = loaded.get(ref);
    const memoryRef = state?.memoryPolicyRef;
    if (typeof memoryRef === "string" && memoryRef.trim().length > 0) {
      await check(memoryRef, "memory", `${target.path}.memoryPolicyRef`);
    } else if (state) {
      issues.push(issue("policy_definition_invalid", `${target.path}.memoryPolicyRef`, `context policy must name a memory policy: ${ref}`));
    }
  }
}

function checkPolicyKind(
  state: Record<string, unknown>,
  ref: string,
  expectedKind: "context" | "session" | "memory" | "workspace",
  path: string,
  issues: WorkflowCompositionValidationIssue[],
): void {
  if (state.policyKind !== expectedKind) {
    issues.push(issue("policy_kind_mismatch", path, `policy ${ref} declares ${String(state.policyKind)}; expected ${expectedKind}`));
  }
}

async function validateEdgeConstraints(
  db: SouthstarDb,
  plan: WorkflowCompositionPlan,
  issues: WorkflowCompositionValidationIssue[],
  scope: string,
  packageValue?: GoalDesignPackage,
): Promise<void> {
  const generatedProfileRefs = validatedGeneratedAgentProfiles(plan);
  const hostArtifactRefs = new Set(packageValue?.slicePlan.slices.flatMap((slice) => slice.expectedArtifactRefs) ?? []);
  for (const [taskIndex, task] of plan.tasks.entries()) {
    if (!generatedProfileRefs.has(task.agentProfileRef)) {
      await requireOutgoingEdge(
        db,
        task.agentProfileRef,
        "implements",
        task.agentDefinitionRef,
        scope,
        issues,
        "profile_does_not_implement_agent",
        `tasks.${taskIndex}.agentProfileRef`,
      );
      for (const skillRef of task.skillRefs) {
        await requireAnyOutgoingEdge(
          db,
          task.agentProfileRef,
          ["uses"],
          skillRef,
          scope,
          issues,
          "profile_does_not_allow_skill",
          `tasks.${taskIndex}.skillRefs`,
        );
      }
      for (const toolRef of task.toolGrantRefs) {
        await requireAnyOutgoingEdge(
          db,
          task.agentProfileRef,
          ["allows_tool", "uses"],
          toolRef,
          scope,
          issues,
          "profile_does_not_allow_tool",
          `tasks.${taskIndex}.toolGrantRefs`,
        );
      }
      for (const mcpRef of task.mcpGrantRefs) {
        await requireAnyOutgoingEdge(
          db,
          task.agentProfileRef,
          ["allows_mcp_grant", "uses"],
          mcpRef,
          scope,
          issues,
          "profile_does_not_allow_mcp",
          `tasks.${taskIndex}.mcpGrantRefs`,
        );
      }
      for (const vaultRef of task.vaultLeasePolicyRefs) {
        await requireOutgoingEdge(
          db,
          task.agentProfileRef,
          "requires_secret_group",
          vaultRef,
          scope,
          issues,
          "profile_does_not_allow_vault_lease",
          `tasks.${taskIndex}.vaultLeasePolicyRefs`,
        );
      }
      for (const instructionRef of task.instructionRefs) {
        await requireAnyOutgoingEdge(
          db,
          task.agentProfileRef,
          ["uses_instruction", "uses"],
          instructionRef,
          scope,
          issues,
          "profile_does_not_allow_instruction",
          `tasks.${taskIndex}.instructionRefs`,
        );
      }
    }
    for (const artifactRef of task.outputArtifactRefs) {
      if (!generatedProfileRefs.has(task.agentProfileRef) && !hostArtifactRefs.has(artifactRef)) {
        await requireAnyOutgoingEdge(
          db,
          task.agentDefinitionRef,
          ["produces_artifact", "produces"],
          artifactRef,
          scope,
          issues,
          "agent_does_not_produce_artifact",
          `tasks.${taskIndex}.outputArtifactRefs`,
        );
      }
    }
  }
}

async function requireAnyOutgoingEdge(
  db: SouthstarDb,
  fromRef: string,
  edgeTypes: readonly LibraryEdgeType[],
  toRef: string,
  scope: string,
  issues: WorkflowCompositionValidationIssue[],
  code: WorkflowCompositionValidationIssue["code"],
  path: string,
): Promise<void> {
  for (const edgeType of edgeTypes) {
    const edges = await findLibraryEdgesFrom(db, fromRef, edgeType, { scope });
    if (edges.some((edge) => edge.toObjectKey === toRef)) return;
  }
  issues.push(issue(code, path, `${fromRef} does not have ${edgeTypes.join(" or ")} edge to ${toRef}`));
}

async function requireOutgoingEdge(
  db: SouthstarDb,
  fromRef: string,
  edgeType: LibraryEdgeType,
  toRef: string,
  scope: string,
  issues: WorkflowCompositionValidationIssue[],
  code: WorkflowCompositionValidationIssue["code"],
  path: string,
): Promise<void> {
  const edges = await findLibraryEdgesFrom(db, fromRef, edgeType, { scope });
  if (edges.some((edge) => edge.toObjectKey === toRef)) return;
  issues.push(issue(code, path, `${fromRef} does not have ${edgeType} edge to ${toRef}`));
}

function candidateRefs(packet: CandidatePacket): Set<string> {
  const metadataRefs = graphMetadataRefSet(packet);
  if (metadataRefs) {
    for (const candidate of packet.workflowTemplateCandidates) metadataRefs.add(candidate.ref);
    return metadataRefs;
  }
  const refs = new Set<string>();
  for (const candidate of packet.workflowTemplateCandidates) refs.add(candidate.ref);
  for (const candidates of Object.values(packet.agentCandidatesByCapability)) for (const candidate of candidates) refs.add(candidate.ref);
  for (const candidates of Object.values(packet.profileCandidatesByAgent)) for (const candidate of candidates) refs.add(candidate.ref);
  for (const candidates of Object.values(packet.skillCandidatesByProfile)) for (const candidate of candidates) refs.add(candidate.ref);
  for (const candidates of Object.values(packet.toolCandidatesByProfile)) for (const candidate of candidates) refs.add(candidate.ref);
  for (const candidates of Object.values(packet.mcpGrantCandidatesByProfile)) for (const candidate of candidates) refs.add(candidate.ref);
  for (const candidates of Object.values(packet.vaultLeaseCandidatesByProfile)) for (const candidate of candidates) refs.add(candidate.ref);
  for (const candidates of Object.values(packet.instructionCandidatesByProfile)) for (const candidate of candidates) refs.add(candidate.ref);
  for (const candidate of packet.artifactContractCandidates) refs.add(candidate.ref);
  for (const candidates of Object.values(packet.evaluatorCandidatesByArtifact)) for (const candidate of candidates) refs.add(candidate.ref);
  for (const candidate of packet.policyConstraints) refs.add(candidate.ref);
  return refs;
}

function canonicalArtifactRef(ref: string): string {
  return ref.startsWith("artifact.") ? ref : `artifact.${ref}`;
}

function goalDesignHostRefs(packageValue: GoalDesignPackage): Set<string> {
  return new Set([
    ...packageValue.slicePlan.slices.flatMap((slice) => slice.expectedArtifactRefs),
    ...packageValue.validationBindings.flatMap((binding) => (
      binding.criterionBindings.flatMap((item) => [
        item.evaluatorProfileRef,
        item.artifactContractRef,
      ])
    )),
  ]);
}

function graphMetadataRefSet(packet: CandidatePacket): Set<string> | null {
  if (!packet.graphMetadataCandidates) return null;
  return new Set(packet.graphMetadataCandidates.nodes.map((node) => node.ref));
}

function hasCycle(tasks: Array<{ id: string; dependsOn: string[] }>): boolean {
  const taskById = new Map(tasks.map((task) => [task.id, task]));
  const visiting = new Set<string>();
  const visited = new Set<string>();

  const visit = (taskId: string): boolean => {
    if (visited.has(taskId)) return false;
    if (visiting.has(taskId)) return true;
    visiting.add(taskId);
    for (const dependencyTaskId of taskById.get(taskId)?.dependsOn ?? []) {
      if (!taskById.has(dependencyTaskId)) continue;
      if (visit(dependencyTaskId)) return true;
    }
    visiting.delete(taskId);
    visited.add(taskId);
    return false;
  };

  return tasks.some((task) => visit(task.id));
}

function issue(
  code: WorkflowCompositionValidationIssue["code"],
  path: string,
  message: string,
): WorkflowCompositionValidationIssue {
  return { code, path, message };
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
