import type { SouthstarDb } from "../db/postgres.ts";
import type { WorkflowComposer } from "../orchestration/composer.ts";
import { resolveWorkflowCandidates } from "../orchestration/candidate-resolver.ts";
import { compileWorkflowComposition } from "../orchestration/composition-compiler.ts";
import { runCompositionRepairLoop } from "../orchestration/composition-repair-loop.ts";
import {
  goalContractHash,
  requirementSpecFromGoalContract,
  storedGoalContract,
  type GoalContractV1,
} from "../orchestration/goal-contract.ts";
import {
  goalDesignPackageV3FromUnknown,
  type GoalDesignPackageV3,
} from "../orchestration/goal-design.ts";
import type { WorkflowCompositionPlan } from "../design-library/types.ts";
import { contentHashForPayload } from "../design-library/canonical-json.ts";
import { findLibraryObjectByKey } from "../design-library/library-graph-store.ts";
import { persistTerminalGoalOutcomePg } from "../evaluators/goal-outcome.ts";
import { loadFrozenCoverageContextPg, type FrozenCoverageContext } from "../evaluators/requirement-evaluator-results.ts";
import { applyWorkflowRevision } from "../manifests/workflow-revision.ts";
import type { AgentProfile } from "../design-library/runtime-types.ts";
import { freezeTaskResultContract } from "../agent-runner/task-result-contract.ts";
import type { SouthstarWorkflowManifest, WorkflowTaskDefinition } from "../manifests/types.ts";
import { loadRunLibrarySnapshotPg, type RunLibrarySnapshotV1 } from "../orchestration/run-library-snapshot.ts";
import { isLibraryBackedRef } from "../orchestration/composition-selection-summary.ts";
import {
  appendHistoryEventPg,
  appendHistoryEventOncePg,
  createWorkflowTaskPg,
  getResourceByKeyPg,
  upsertRuntimeResourcePg,
  updateWorkflowManifestPg,
} from "../stores/postgres-runtime-store.ts";

export type DynamicRepairRevisionInput = {
  runId: string;
  failedTaskId: string;
  failedArtifactRefId?: string;
  failedArtifact?: unknown;
  failedRequirementIds?: string[];
  workflowComposer?: WorkflowComposer;
  maxDynamicRepairRounds?: number;
};

export type DynamicRepairRevisionResult =
  | { status: "applied"; revisionId: string; newTaskIds: string[] }
  | { status: "waiting_operator_approval"; approvalId: string }
  | { status: "blocked"; reason: string }
  | { status: "skipped"; reason: string };

type TaskRow = {
  id: string;
  status: string;
  sort_order: number;
  depends_on_json: unknown;
  snapshot_json: unknown;
};

type RunRow = {
  status: string;
  domain: string;
  goal_prompt: string;
  workflow_manifest_json: SouthstarWorkflowManifest;
  runtime_context_json: unknown;
};

export async function maybeApplyDynamicRepairRevisionPg(
  db: SouthstarDb,
  input: DynamicRepairRevisionInput,
): Promise<DynamicRepairRevisionResult> {
  const workflowComposer = input.workflowComposer;
  if (!workflowComposer) return { status: "skipped", reason: "workflow-composer-unavailable" };
  const maxRounds = input.maxDynamicRepairRounds ?? 2;
  if (maxRounds < 1) return { status: "skipped", reason: "dynamic-repair-disabled" };

  return await db.tx(async (tx) => {
    const run = await tx.maybeOne<RunRow>(
      `select status, domain, goal_prompt, workflow_manifest_json, runtime_context_json
         from southstar.workflow_runs
        where id = $1
        for update`,
      [input.runId],
    );
    if (!run) throw new Error(`run not found: ${input.runId}`);
    if (!["running", "scheduling", "awaiting_approval"].includes(run.status)) {
      return { status: "skipped", reason: `run-status:${run.status}` };
    }
    const goalContractLineage = await loadCanonicalGoalContractLineage(tx, run);
    if ("reason" in goalContractLineage) {
      return { status: "skipped", reason: goalContractLineage.reason };
    }
    const protection = await loadFrozenRepairProtectionPg(tx, input.runId, run, goalContractLineage.goalContractHash);
    if ("reason" in protection) return { status: "skipped", reason: protection.reason };

    const taskRows = await tx.query<TaskRow>(
      `select id, status, sort_order, depends_on_json, snapshot_json
         from southstar.workflow_tasks
        where run_id = $1
        order by sort_order, id
        for update`,
      [input.runId],
    );
    const failedTaskRow = taskRows.rows.find((task) => task.id === input.failedTaskId);
    if (!failedTaskRow) throw new Error(`failed task not found: ${input.runId}/${input.failedTaskId}`);
    const failedTask = run.workflow_manifest_json.tasks.find((task) => task.id === input.failedTaskId);
    if (!failedTask) throw new Error(`failed task missing from manifest: ${input.failedTaskId}`);
    const taskRequirements = taskRequirementIds(failedTask);
    const explicitFailedRequirementIds = input.failedRequirementIds === undefined
      ? undefined
      : unique(input.failedRequirementIds).sort();
    if (explicitFailedRequirementIds?.length === 0) {
      return { status: "skipped", reason: "dynamic-repair-failed-requirements-empty" };
    }
    const targetRequirementIds = explicitFailedRequirementIds ?? taskRequirements;
    if (targetRequirementIds.length === 0) {
      return { status: "skipped", reason: "dynamic-repair-target-requirements-missing" };
    }
    const knownRequirementIds = new Set(
      goalContractLineage.goalContract.requirements.map((requirement) => requirement.id),
    );
    if (targetRequirementIds.some((requirementId) => !knownRequirementIds.has(requirementId))) {
      return { status: "skipped", reason: "dynamic-repair-target-requirements-invalid" };
    }
    if (targetRequirementIds.some((requirementId) => !taskRequirements.includes(requirementId))) {
      return { status: "skipped", reason: "dynamic-repair-failed-requirements-not-in-task" };
    }
    if (protection.coverageContext && targetRequirementIds.some((requirementId) =>
      !protection.coverageContext!.coverage.entries.some((entry) => entry.requirementId === requirementId)
    )) {
      return { status: "skipped", reason: "dynamic-repair-target-coverage-missing" };
    }
    const targetValidationBindings = dynamicRepairValidationBindings(
      goalContractLineage.goalDesignPackage,
      targetRequirementIds,
    );
    const frozenCriterionArtifactRefs = unique(targetValidationBindings.map((binding) => binding.artifactContractRef));
    const frozenCriterionObservationSchemaRefs = observationSchemaRefsForRequirements(
      run.workflow_manifest_json,
      protection.coverageContext,
      targetRequirementIds,
    );
    if (frozenCriterionArtifactRefs.length === 0 && frozenCriterionObservationSchemaRefs.length === 0) {
      return { status: "skipped", reason: "dynamic-repair-target-criterion-bindings-missing" };
    }
    if (!taskHasResultContract(failedTask)) {
      return { status: "skipped", reason: "dynamic-repair-failed-task-result-contract-missing" };
    }
    const rootFailedTaskId = dynamicRepairRootFailedTaskId(failedTask, failedTaskRow) ?? input.failedTaskId;
    const repairSeedTask = findRepairSeedTask(
      run.workflow_manifest_json,
      failedTask,
      frozenCriterionArtifactRefs,
      frozenCriterionObservationSchemaRefs,
    );
    if (!repairSeedTask) {
      return { status: "skipped", reason: "dynamic-repair-repair-source-missing" };
    }
    const profileHints = dynamicRepairProfileHints({
      workflow: run.workflow_manifest_json,
      failedTask,
      repairSeedTask,
    });

    const round = await nextRepairRound(tx, {
      runId: input.runId,
      rootFailedTaskId,
      workflow: run.workflow_manifest_json,
      taskRows: taskRows.rows,
    });
    if (round > maxRounds) {
      await persistExhaustedRepairOutcomePg(tx, input.runId, targetRequirementIds, maxRounds);
      return { status: "skipped", reason: "dynamic-repair-round-limit" };
    }

    const resourceKey = dynamicRevisionResourceKey(input.runId, rootFailedTaskId, round);
    if (await getResourceByKeyPg(tx, "workflow_dynamic_repair_revision", resourceKey)) {
      return { status: "skipped", reason: "dynamic-repair-revision-already-recorded" };
    }

    const scope = run.domain || run.workflow_manifest_json.domain || goalContractLineage.goalContract.domain;
    if (!scope) return { status: "skipped", reason: "dynamic-repair-scope-missing" };
    const candidateScope = scope;
    const repairGoalPrompt = dynamicRepairGoalPrompt({
      goalPrompt: run.goal_prompt,
      failedTask,
      rootFailedTaskId,
      failedArtifactRefId: input.failedArtifactRefId,
      failedArtifact: input.failedArtifact,
      profileHints,
      targetRequirementIds,
      validationBindings: targetValidationBindings,
      round,
      maxRounds,
    });
    const repairGoalContract = goalContractLineage.goalContract;
    const requirementSpec = requirementSpecFromGoalContract(repairGoalContract);
    const candidatePacket = await resolveWorkflowCandidates(tx, {
      requirementSpec: {
        ...requirementSpec,
        expectedArtifacts: unique([
          ...requirementSpec.expectedArtifacts,
          ...(failedTask.requiredArtifactRefs ?? []),
          ...frozenCriterionArtifactRefs,
        ]),
      },
      scope: candidateScope,
    });
    const repairLoopComposer: WorkflowComposer = {
      async compose(composeInput) {
        return await workflowComposer.compose(composeInput);
      },
      ...(workflowComposer.repair ? {
        async repair(repairInput) {
          // The repair loop receives the already-normalized dynamic plan. Keep
          // the underlying composer on that same bounded-patch contract; do
          // not recompose or rewrite dynamic dependencies here.
          return await workflowComposer.repair!(repairInput);
        },
      } : {}),
    };
    let repairLoop: Awaited<ReturnType<typeof runCompositionRepairLoop>>;
    try {
      repairLoop = await runCompositionRepairLoop({
        db: tx,
        goalPrompt: repairGoalPrompt,
        goalContract: repairGoalContract,
        goalDesignPackage: goalContractLineage.goalDesignPackage,
        targetRequirementIds,
        candidatePacket,
        composer: repairLoopComposer,
        scope: candidateScope,
        maxRepairAttempts: 2,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.startsWith("dynamic repair proposal moved ")) {
        return { status: "skipped", reason: message };
      }
      throw error;
    }
    if (!repairLoop.validation.ok || !repairLoop.composition) {
      const firstIssue = repairLoop.validation.issues[0];
      return {
        status: "skipped",
        reason: `dynamic-repair-composition-invalid:${firstIssue?.code ?? "unknown"}:${firstIssue?.message ?? "unknown"}`,
      };
    }
    const composition = repairLoop.composition;
    const compiled = await compileWorkflowComposition(tx, {
      runId: `${input.runId}-dynamic-repair-${round}`,
      goalPrompt: run.goal_prompt,
      goalContract: repairGoalContract,
      candidatePacket,
      composition,
      goalDesignPackage: goalContractLineage.goalDesignPackage,
      targetRequirementIds,
      scope: candidateScope,
      manifestDomain: run.workflow_manifest_json.domain ?? scope,
    });
    const newTasks = rewriteDynamicRepairTasks(compiled.workflow.tasks, {
      failedTaskId: input.failedTaskId,
      rootFailedTaskId,
      failedTaskDependsOn: dependencyList(failedTaskRow.depends_on_json),
      failedArtifactRefId: input.failedArtifactRefId,
      round,
    });
    const repairCoverage = rewriteRepairCoverageTaskIds(
      compiled.goalRequirementCoverage,
      compiled.workflow.tasks,
      newTasks,
    );
    let authorityApprovalId: string | undefined;
    if (protection.snapshot) {
      const closureFailure = await compiledLibraryClosureFailurePg(tx, compiled.workflow, protection.snapshot);
      if (closureFailure) return { status: "skipped", reason: closureFailure };
      const requestedAuthority = expandedRepairAuthority(run.workflow_manifest_json, compiled.workflow, newTasks, {
        repairSourceTask: repairSeedTask,
        decisionSourceTask: failedTask,
      });
      if (hasExpandedAuthority(requestedAuthority)) {
        const compositionHash = contentHashForPayload(composition);
        const approval = await requireDynamicRepairAuthorityApprovalPg(tx, {
          runId: input.runId,
          failedTaskId: input.failedTaskId,
          round,
          goalContractHash: goalContractLineage.goalContractHash,
          librarySnapshotHash: protection.snapshot.snapshotHash,
          baseManifestHash: contentHashForPayload(run.workflow_manifest_json),
          targetRequirementIds,
          requestedAuthority,
          compositionHash,
        });
        if (approval.status === "waiting_operator_approval") {
          await persistDynamicRepairRequestPg(tx, {
            approvalId: approval.approvalId,
            runId: input.runId,
            failedTaskId: input.failedTaskId,
            failedArtifactRefId: input.failedArtifactRefId,
            failedRequirementIds: targetRequirementIds,
            maxDynamicRepairRounds: maxRounds,
            composition,
            compositionHash,
          });
          return approval;
        }
        if (approval.status === "skipped") return approval;
        authorityApprovalId = approval.approvalId;
      }
    }
    const reconnectTargetTaskIds = dynamicRepairReconnectTargetTaskIds(
      newTasks,
      targetValidationBindings,
      frozenCriterionArtifactRefs,
      frozenCriterionObservationSchemaRefs,
    );
    if (reconnectTargetTaskIds.length === 0) {
      return { status: "skipped", reason: "dynamic-repair-reconnect-target-missing" };
    }
    const downstreamDependencyChanges = downstreamDependencyChangesFor({
      workflowTasks: run.workflow_manifest_json.tasks,
      taskRows: taskRows.rows,
      failedTaskId: input.failedTaskId,
      reconnectTargetTaskIds,
    });
    const revisionId = `dynamic-repair-${input.failedTaskId}-attempt-${round}`;
    const taskStates = Object.fromEntries(taskRows.rows.map((task) => [task.id, normalizeTaskStatus(task.status)]));
    const revision = applyWorkflowRevision(run.workflow_manifest_json, {
      revisionId,
      baseRevisionId: run.workflow_manifest_json.workflowGeneration?.planId ?? "current",
      runId: input.runId,
      actorType: "orchestrator",
      reason: `Dynamic repair for failed task ${input.failedTaskId}`,
      addTasks: newTasks,
      removeTaskIds: [],
      dependencyChanges: downstreamDependencyChanges,
      idempotencyKey: resourceKey,
    }, taskStates);
    const mergedWorkflow = mergeRuntimeDefinitions(revision.workflow, compiled.workflow);
    await updateWorkflowManifestPg(tx, input.runId, JSON.stringify(mergedWorkflow));
    for (const change of downstreamDependencyChanges) {
      await tx.query(
        `update southstar.workflow_tasks
            set depends_on_json = $3::jsonb,
                updated_at = now()
          where run_id = $1 and id = $2`,
        [input.runId, change.taskId, JSON.stringify(change.dependsOn)],
      );
    }
    const maxSortOrder = Math.max(-1, ...taskRows.rows.map((task) => task.sort_order));
    for (const [index, task] of newTasks.entries()) {
      await createWorkflowTaskPg(tx, {
        id: task.id,
        runId: input.runId,
        taskKey: task.name ?? task.id,
        status: "pending",
        sortOrder: maxSortOrder + index + 1,
        dependsOn: task.dependsOn,
        snapshot: {
          roleRef: task.roleRef,
          agentProfileRef: task.agentProfileRef,
          dynamicRepair: {
            originalFailedTaskId: rootFailedTaskId,
            rootFailedTaskId,
            failedTaskId: input.failedTaskId,
            failedArtifactRefId: input.failedArtifactRefId,
            round,
          },
        },
      });
    }
    if (protection.coverageContext) {
      const effectiveCoverage = mergeGoalRequirementCoverage(
        protection.coverageContext.coverage,
        repairCoverage,
        targetRequirementIds,
      );
      await upsertRuntimeResourcePg(tx, {
        id: `goal-requirement-coverage-revision:${input.runId}:${revisionId}`,
        resourceType: "goal_requirement_coverage_revision",
        resourceKey: `goal-requirement-coverage-revision:${input.runId}:${revisionId}`,
        runId: input.runId,
        taskId: input.failedTaskId,
        scope: "run",
        status: "frozen",
        title: `Goal Requirement Coverage revision ${revisionId}`,
        payload: {
          schemaVersion: "southstar.goal_requirement_coverage_revision.v1",
          revisionId,
          baseCoverageResourceKey: input.runId,
          goalContractHash: goalContractLineage.goalContractHash,
          targetRequirementIds,
          baseCoverageHash: contentHashForPayload(protection.coverageContext.coverage),
          repairCoverage,
          effectiveCoverage,
          effectiveCoverageHash: contentHashForPayload(effectiveCoverage),
        },
        summary: { revisionId, targetRequirementIds },
      });
    }
    await upsertRuntimeResourcePg(tx, {
      id: `workflow-dynamic-repair-${input.runId}-${input.failedTaskId}-${round}`.replace(/[^a-z0-9_-]+/gi, "-").toLowerCase(),
      resourceType: "workflow_dynamic_repair_revision",
      resourceKey,
      runId: input.runId,
      taskId: input.failedTaskId,
      scope: "workflow",
      status: "applied",
      title: "Dynamic repair workflow revision",
      payload: {
        revisionId,
        originalFailedTaskId: rootFailedTaskId,
        rootFailedTaskId,
        failedTaskId: input.failedTaskId,
        failedArtifactRefId: input.failedArtifactRefId,
        round,
        maxRounds,
        newTaskIds: revision.newTaskIds,
        reconnectTargetTaskIds,
        downstreamDependencyChanges,
        composition,
        compiledComposition: composition,
        goalContractHash: goalContractLineage.goalContractHash,
        goalRequirementCoverage: repairCoverage,
        orchestrationSnapshot: compiled.orchestrationSnapshot,
        repairLoopAttempts: repairLoop.attempts.map((attempt) => ({
          attempt: attempt.attempt,
          ok: attempt.validation.ok,
          issueCount: attempt.validation.issues.length,
          issues: attempt.validation.issues,
        })),
      },
      summary: { revisionId, newTaskIds: revision.newTaskIds, downstreamDependencyChanges, round },
    });
    await appendHistoryEventPg(tx, {
      runId: input.runId,
      taskId: input.failedTaskId,
      eventType: "workflow.dynamic_repair_revision_applied",
      actorType: "orchestrator",
      idempotencyKey: `${resourceKey}:history`,
      payload: {
        revisionId,
        failedArtifactRefId: input.failedArtifactRefId,
        rootFailedTaskId,
        round,
        newTaskIds: revision.newTaskIds,
        downstreamDependencyChanges,
        manifestFingerprint: revision.manifestFingerprint,
      },
    });
    await tx.query(
      "update southstar.workflow_runs set status = 'running', updated_at = now() where id = $1 and status = 'awaiting_approval'",
      [input.runId],
    );
    const result = { status: "applied" as const, revisionId, newTaskIds: revision.newTaskIds };
    if (authorityApprovalId) await completeDynamicRepairRequestPg(tx, authorityApprovalId, result);
    return result;
  });
}

export async function continueDynamicRepairApprovalPg(
  db: SouthstarDb,
  input: { runId: string; approvalId: string },
): Promise<DynamicRepairRevisionResult> {
  return await db.tx(async (tx) => {
    if (!await tx.maybeOne("select id from southstar.workflow_runs where id = $1 for update", [input.runId])) {
      throw new Error(`run not found: ${input.runId}`);
    }
    const request = await tx.maybeOne<{ status: string; payload_json: unknown }>(
      `select status, payload_json from southstar.runtime_resources
        where resource_type = 'dynamic_repair_request' and resource_key = $1 and run_id = $2
        for update`,
      [input.approvalId, input.runId],
    );
    if (!request) throw new Error(`dynamic repair request not found: ${input.approvalId}`);
    const payload = parseDynamicRepairRequest(request.payload_json, input);
    if (request.status === "applied") return parseAppliedRepairResult(payload.appliedResult, input.approvalId);
    if (request.status === "rejected") return { status: "skipped", reason: `dynamic-repair-request-rejected:${input.approvalId}` };
    const approval = await tx.maybeOne<{ status: string }>(
      `select status from southstar.runtime_resources
        where resource_type = 'approval' and resource_key = $1 and run_id = $2
        for update`,
      [input.approvalId, input.runId],
    );
    if (!approval || approval.status !== "approved") {
      throw new Error(`dynamic repair approval is not approved: ${input.approvalId}`);
    }
    return await maybeApplyDynamicRepairRevisionPg(tx, {
      runId: input.runId,
      failedTaskId: payload.failedTaskId,
      ...(payload.failedArtifactRefId ? { failedArtifactRefId: payload.failedArtifactRefId } : {}),
      failedRequirementIds: payload.failedRequirementIds,
      maxDynamicRepairRounds: payload.maxDynamicRepairRounds,
      workflowComposer: {
        async compose() {
          return structuredClone(payload.composition);
        },
      },
    });
  });
}

export async function rejectDynamicRepairApprovalPg(
  db: SouthstarDb,
  input: { runId: string; approvalId: string; reason: string },
): Promise<{ status: "unsatisfied" }> {
  return await db.tx(async (tx) => {
    const request = await getResourceByKeyPg(tx, "dynamic_repair_request", input.approvalId);
    if (!request || request.runId !== input.runId) throw new Error(`dynamic repair request not found: ${input.approvalId}`);
    const payload = parseDynamicRepairRequest(request.payload, input);
    if (request.status !== "rejected") {
      await upsertRuntimeResourcePg(tx, {
        id: dynamicRepairRequestId(input.approvalId),
        resourceType: "dynamic_repair_request",
        resourceKey: input.approvalId,
        runId: input.runId,
        taskId: payload.failedTaskId,
        scope: "workflow",
        status: "rejected",
        title: `Dynamic repair request for ${payload.failedTaskId}`,
        payload: { ...payload, rejectionReason: input.reason },
        summary: { approvalId: input.approvalId, failedRequirementIds: payload.failedRequirementIds },
      });
    }
    await persistTerminalGoalOutcomePg(tx, {
      runId: input.runId,
      outcomeStatus: "unsatisfied",
      failedRequirementIds: payload.failedRequirementIds,
      findings: [`dynamic repair authority rejected: ${input.reason}`],
      mergeExisting: true,
      actorType: "operator",
      idempotencyKey: `dynamic-repair-rejected:${input.approvalId}:completed`,
    });
    return { status: "unsatisfied" };
  });
}

function mergeGoalRequirementCoverage(
  base: FrozenCoverageContext["coverage"],
  repair: FrozenCoverageContext["coverage"],
  targetRequirementIds: string[],
): FrozenCoverageContext["coverage"] {
  const targets = new Set(targetRequirementIds);
  const replacements = new Map(repair.entries.map((entry) => [entry.requirementId, entry]));
  if (replacements.size !== targets.size || [...targets].some((id) => !replacements.has(id))) {
    throw new Error("dynamic repair coverage does not exactly match target requirements");
  }
  return {
    ...base,
    entries: base.entries.map((entry) => targets.has(entry.requirementId)
      ? required(replacements.get(entry.requirementId), `missing repair coverage for ${entry.requirementId}`)
      : entry),
  };
}

function rewriteRepairCoverageTaskIds(
  coverage: FrozenCoverageContext["coverage"],
  compiledTasks: WorkflowTaskDefinition[],
  rewrittenTasks: WorkflowTaskDefinition[],
): FrozenCoverageContext["coverage"] {
  if (compiledTasks.length !== rewrittenTasks.length) throw new Error("dynamic repair task rewrite changed task count");
  const idMap = new Map(compiledTasks.map((task, index) => [task.id, required(rewrittenTasks[index], `missing rewritten task ${task.id}`).id]));
  return {
    ...coverage,
    entries: coverage.entries.map((entry) => ({
      ...entry,
      producerTaskIds: entry.producerTaskIds.map((id) => required(idMap.get(id), `missing rewritten producer task ${id}`)),
      ...(entry.evidenceTaskIds
        ? { evidenceTaskIds: entry.evidenceTaskIds.map((id) => required(idMap.get(id), `missing rewritten evidence task ${id}`)) }
        : {}),
      evaluatorTaskIds: entry.evaluatorTaskIds.map((id) => required(idMap.get(id), `missing rewritten evaluator task ${id}`)),
    })),
  };
}

async function loadCanonicalGoalContractLineage(
  db: SouthstarDb,
  run: RunRow,
): Promise<
  | { goalContract: GoalContractV1; goalContractHash: string; goalDesignPackage: GoalDesignPackageV3 }
  | { reason: string }
> {
  const runtimeContext = asRecord(run.runtime_context_json);
  const draftId = nonEmptyString(runtimeContext.draftId);
  if (!draftId) return { reason: "goal-contract-lineage-missing:draftId" };
  const runGoalContractHash = nonEmptyString(runtimeContext.goalContractHash);
  if (!runGoalContractHash) return { reason: "goal-contract-lineage-missing:goalContractHash" };
  const runGoalDesignPackageHash = nonEmptyString(runtimeContext.goalDesignPackageHash);
  if (!runGoalDesignPackageHash) return { reason: "goal-contract-lineage-missing:goalDesignPackageHash" };

  const plannerDraft = await getResourceByKeyPg(db, "planner_draft", draftId);
  if (!plannerDraft || plannerDraft.status !== "validated") {
    return { reason: "goal-contract-lineage-missing:plannerDraft" };
  }
  const payload = asRecord(plannerDraft.payload);
  const goalContract = storedGoalContract(payload.goalContract);
  if (!goalContract) return { reason: "goal-contract-lineage-missing:plannerDraft.goalContract" };
  const goalDesignPackage = goalDesignPackageV3FromUnknown(payload.goalDesignPackage);
  if (!goalDesignPackage) return { reason: "goal-contract-lineage-missing:plannerDraft.goalDesignPackage" };
  const plannerDraftGoalContractHash = nonEmptyString(payload.goalContractHash);
  if (!plannerDraftGoalContractHash) {
    return { reason: "goal-contract-lineage-missing:plannerDraft.goalContractHash" };
  }
  const recomputedGoalContractHash = goalContractHash(goalContract);
  if (
    runGoalContractHash !== plannerDraftGoalContractHash
    || plannerDraftGoalContractHash !== recomputedGoalContractHash
    || goalDesignPackage.goalContractHash !== recomputedGoalContractHash
    || goalDesignPackage.packageHash !== runGoalDesignPackageHash
  ) {
    return { reason: "goal-contract-hash-mismatch" };
  }
  return { goalContract, goalContractHash: recomputedGoalContractHash, goalDesignPackage };
}

async function loadFrozenRepairProtectionPg(
  db: SouthstarDb,
  runId: string,
  run: RunRow,
  canonicalGoalContractHash: string,
): Promise<
  | { coverageContext?: FrozenCoverageContext; snapshot?: RunLibrarySnapshotV1 }
  | { reason: string }
> {
  const runtimeContext = asRecord(run.runtime_context_json);
  const librarySnapshotHash = nonEmptyString(runtimeContext.librarySnapshotHash);
  if (!librarySnapshotHash) return { reason: "dynamic-repair-library-snapshot-missing" };
  const coverageContext = await loadFrozenCoverageContextPg(db, runId);
  if (!coverageContext) return { reason: "dynamic-repair-frozen-coverage-missing" };
  const snapshot = await loadRunLibrarySnapshotPg(db, runId);
  if (
    snapshot.snapshotHash !== librarySnapshotHash
    || snapshot.goalContractHash !== canonicalGoalContractHash
    || snapshot.manifestHash !== nonEmptyString(runtimeContext.manifestHash)
  ) return { reason: "dynamic-repair-frozen-lineage-mismatch" };
  return { coverageContext, snapshot };
}

async function compiledLibraryClosureFailurePg(
  db: SouthstarDb,
  compiled: SouthstarWorkflowManifest,
  snapshot: RunLibrarySnapshotV1,
): Promise<string | undefined> {
  const refs = compiled.compiledFrom?.libraryObjectVersionRefs;
  if (!refs || refs.length === 0) return "dynamic-repair-compiled-library-refs-missing";
  const compiledRefByKey = new Map(refs.map((pair) => [pair.objectKey, pair]));
  for (const runtimeRef of runtimeLibraryRefs(compiled)) {
    if (!compiledRefByKey.has(runtimeRef)) {
      return `dynamic-repair-runtime-ref-version-missing:${runtimeRef}`;
    }
  }
  const snapshotByKey = new Map(snapshot.objects.map((object) => [object.objectKey, object]));
  for (const pair of [...refs].sort((a, b) => a.objectKey.localeCompare(b.objectKey))) {
    const frozen = snapshotByKey.get(pair.objectKey);
    if (!frozen || frozen.versionRef !== pair.versionRef) {
      return `dynamic-repair-ref-version-not-in-run-snapshot:${pair.versionRef}`;
    }
    const current = await findLibraryObjectByKey(db, pair.objectKey);
    if (
      !current
      || current.headVersionId !== pair.versionRef
      || contentHashForPayload(current.state) !== frozen.stateHash
    ) return `dynamic-repair-ref-state-not-in-run-snapshot:${pair.versionRef}`;
  }
  return undefined;
}

function runtimeLibraryRefs(workflow: SouthstarWorkflowManifest): string[] {
  const inlineRefs = new Set([
    ...(workflow.contextPolicies ?? []).map((policy) => policy.id),
    ...(workflow.sessionPolicies ?? []).map((policy) => policy.id),
    ...(workflow.memoryPolicies ?? []).map((policy) => policy.id),
    ...(workflow.workspacePolicies ?? []).map((policy) => policy.id),
  ]);
  const refs = new Set<string>();
  const add = (values: Array<string | undefined>) => {
    for (const value of values) {
      if (value && isLibraryBackedRef(value) && !inlineRefs.has(value)) refs.add(value);
    }
  };
  for (const profile of workflow.agentProfiles ?? []) {
    add([
      profile.agentRef,
      profile.systemPromptRef,
      profile.contextPolicyRef,
      profile.sessionPolicyRef,
      ...profile.agentsMdRefs,
      ...profile.skillRefs,
      ...profile.mcpGrantRefs,
      ...(profile.vaultLeasePolicyRefs ?? []),
      ...profile.toolPolicy.allowedTools,
      ...profile.toolPolicy.deniedTools,
      ...profile.toolPolicy.requiresApprovalFor,
    ]);
  }
  for (const task of workflow.tasks) {
    add([
      ...(task.instructionRefs ?? []),
      ...(task.skillRefs ?? []),
      ...(task.toolGrantRefs ?? []),
      ...(task.mcpGrantRefs ?? []),
      ...(task.vaultLeasePolicyRefs ?? []),
      task.contextPolicyRef,
      task.sessionPolicyRef,
      task.workspacePolicyRef,
    ]);
  }
  return [...refs].sort();
}

type RepairAuthorityExpansion = {
  toolGrantRefs: string[];
  mcpGrantRefs: string[];
  vaultLeasePolicyRefs: string[];
  mounts: Array<{ source: string; target: string; readonly: boolean }>;
  removedDeniedTools: string[];
  removedApprovalRequirements: string[];
};

function expandedRepairAuthority(
  current: SouthstarWorkflowManifest,
  compiled: SouthstarWorkflowManifest,
  newTasks: WorkflowTaskDefinition[],
  sources: {
    repairSourceTask: WorkflowTaskDefinition;
    decisionSourceTask: WorkflowTaskDefinition;
  },
): RepairAuthorityExpansion {
  const currentProfiles = new Map((current.agentProfiles ?? []).map((profile) => [profile.id, profile]));
  const proposedProfiles = new Map((compiled.agentProfiles ?? []).map((profile) => [profile.id, profile]));
  const toolGrantRefs = new Set<string>();
  const mcpGrantRefs = new Set<string>();
  const vaultLeasePolicyRefs = new Set<string>();
  const mounts = new Map<string, { source: string; target: string; readonly: boolean }>();
  const removedDeniedTools = new Set<string>();
  const removedApprovalRequirements = new Set<string>();
  for (const task of newTasks) {
    const proposedProfile = task.agentProfileRef ? proposedProfiles.get(task.agentProfileRef) : undefined;
    if (!proposedProfile) continue;
    const sourceTask = task.resultContract.decisionBindings.length > 0
      ? sources.decisionSourceTask
      : sources.repairSourceTask;
    const sourceProfile = sourceTask.agentProfileRef ? currentProfiles.get(sourceTask.agentProfileRef) : undefined;
    const currentToolCapabilities = sourceProfile
      ? executableToolCapabilities([sourceTask], [sourceProfile])
      : new Map<string, { executable: boolean; noApproval: boolean; allowedButDenied: boolean }>();
    const proposedToolCapabilities = executableToolCapabilities([task], [proposedProfile]);
    for (const [tool, proposed] of proposedToolCapabilities) {
      const existing = currentToolCapabilities.get(tool);
      if (proposed.executable && !existing?.executable) toolGrantRefs.add(tool);
      if (proposed.executable && !existing?.executable && existing?.allowedButDenied) removedDeniedTools.add(tool);
      if (proposed.noApproval && existing?.executable && !existing.noApproval) removedApprovalRequirements.add(tool);
    }
    const currentMcp = new Set([...(sourceTask.mcpGrantRefs ?? []), ...(sourceProfile?.mcpGrantRefs ?? [])]);
    for (const ref of unique([...(task.mcpGrantRefs ?? []), ...proposedProfile.mcpGrantRefs])) {
      if (!currentMcp.has(ref)) mcpGrantRefs.add(ref);
    }
    const currentVault = new Set([
      ...(sourceTask.vaultLeasePolicyRefs ?? []),
      ...(sourceProfile?.vaultLeasePolicyRefs ?? []),
    ]);
    for (const ref of unique([...(task.vaultLeasePolicyRefs ?? []), ...(proposedProfile.vaultLeasePolicyRefs ?? [])])) {
      if (!currentVault.has(ref)) vaultLeasePolicyRefs.add(ref);
    }
    const currentMounts = new Set(sourceTask.execution.mounts.map(mountKey));
    for (const mount of task.execution.mounts) {
      if (!currentMounts.has(mountKey(mount))) mounts.set(mountKey(mount), mount);
    }
  }
  return {
    toolGrantRefs: [...toolGrantRefs].sort(),
    mcpGrantRefs: [...mcpGrantRefs].sort(),
    vaultLeasePolicyRefs: [...vaultLeasePolicyRefs].sort(),
    mounts: [...mounts.values()].sort((a, b) => mountKey(a).localeCompare(mountKey(b))),
    removedDeniedTools: [...removedDeniedTools].sort(),
    removedApprovalRequirements: [...removedApprovalRequirements].sort(),
  };
}

function executableToolCapabilities(
  tasks: WorkflowTaskDefinition[],
  profiles: AgentProfile[],
): Map<string, { executable: boolean; noApproval: boolean; allowedButDenied: boolean }> {
  const byProfile = new Map(profiles.map((profile) => [profile.id, profile]));
  const capabilities = new Map<string, { executable: boolean; noApproval: boolean; allowedButDenied: boolean }>();
  for (const task of tasks) {
    const profile = task.agentProfileRef ? byProfile.get(task.agentProfileRef) : undefined;
    if (!profile) continue;
    const taskTools = new Set(task.toolGrantRefs ?? []);
    const denied = new Set(profile.toolPolicy.deniedTools);
    const requiresApproval = new Set(profile.toolPolicy.requiresApprovalFor);
    for (const tool of profile.toolPolicy.allowedTools) {
      if (!taskTools.has(tool)) continue;
      const current = capabilities.get(tool) ?? { executable: false, noApproval: false, allowedButDenied: false };
      const isDenied = denied.has(tool);
      capabilities.set(tool, {
        executable: current.executable || !isDenied,
        noApproval: current.noApproval || (!isDenied && !requiresApproval.has(tool)),
        allowedButDenied: current.allowedButDenied || isDenied,
      });
    }
  }
  return capabilities;
}

function hasExpandedAuthority(authority: RepairAuthorityExpansion): boolean {
  return authority.toolGrantRefs.length > 0
    || authority.mcpGrantRefs.length > 0
    || authority.vaultLeasePolicyRefs.length > 0
    || authority.mounts.length > 0
    || authority.removedDeniedTools.length > 0
    || authority.removedApprovalRequirements.length > 0;
}

async function requireDynamicRepairAuthorityApprovalPg(
  db: SouthstarDb,
  input: {
    runId: string;
    failedTaskId: string;
    round: number;
    goalContractHash: string;
    librarySnapshotHash: string;
    baseManifestHash: string;
    targetRequirementIds: string[];
    requestedAuthority: RepairAuthorityExpansion;
    compositionHash: string;
  },
): Promise<
  | { status: "approved"; approvalId: string }
  | { status: "waiting_operator_approval"; approvalId: string }
  | { status: "skipped"; reason: string }
> {
  const proposalHash = contentHashForPayload({
    actionType: "dynamic_repair_authority_expansion",
    failedTaskId: input.failedTaskId,
    round: input.round,
    goalContractHash: input.goalContractHash,
    librarySnapshotHash: input.librarySnapshotHash,
    baseManifestHash: input.baseManifestHash,
    targetRequirementIds: [...input.targetRequirementIds].sort(),
    requestedAuthority: input.requestedAuthority,
    compositionHash: input.compositionHash,
  });
  const approvalId = `dynamic-repair-approval:${input.runId}:${proposalHash}`;
  const existing = await getResourceByKeyPg(db, "approval", approvalId);
  if (existing) {
    const payload = asRecord(existing.payload);
    const validTuple = existing.runId === input.runId
      && existing.taskId === input.failedTaskId
      && existing.scope === "approval"
      && payload.schemaVersion === "southstar.dynamic_repair_authority_approval.v1"
      && payload.approvalId === approvalId
      && payload.runId === input.runId
      && payload.failedTaskId === input.failedTaskId
      && payload.actionType === "dynamic_repair_authority_expansion"
      && payload.round === input.round
      && payload.proposalHash === proposalHash
      && payload.baseManifestHash === input.baseManifestHash
      && payload.goalContractHash === input.goalContractHash
      && payload.librarySnapshotHash === input.librarySnapshotHash
      && payload.compositionHash === input.compositionHash
      && contentHashForPayload(payload.requestedAuthority) === contentHashForPayload(input.requestedAuthority)
      && contentHashForPayload(stringArray(payload.targetRequirementIds).sort())
        === contentHashForPayload([...input.targetRequirementIds].sort());
    if (!validTuple) return { status: "skipped", reason: `dynamic-repair-authority-approval-invalid:${approvalId}` };
  }
  if (existing?.status === "approved") return { status: "approved", approvalId };
  if (existing?.status === "rejected") return { status: "skipped", reason: `dynamic-repair-authority-approval-rejected:${approvalId}` };
  if (!existing) {
    await upsertRuntimeResourcePg(db, {
      id: approvalId,
      resourceType: "approval",
      resourceKey: approvalId,
      runId: input.runId,
      taskId: input.failedTaskId,
      scope: "approval",
      status: "waiting_operator_approval",
      title: `Dynamic repair authority approval for ${input.failedTaskId}`,
      payload: {
        schemaVersion: "southstar.dynamic_repair_authority_approval.v1",
        approvalId,
        actionType: "dynamic_repair_authority_expansion",
        runId: input.runId,
        failedTaskId: input.failedTaskId,
        round: input.round,
        goalContractHash: input.goalContractHash,
        librarySnapshotHash: input.librarySnapshotHash,
        baseManifestHash: input.baseManifestHash,
        proposalHash,
        targetRequirementIds: [...input.targetRequirementIds].sort(),
        requestedAuthority: input.requestedAuthority,
        compositionHash: input.compositionHash,
      },
      summary: { proposalHash, targetRequirementIds: input.targetRequirementIds },
    });
    await appendHistoryEventPg(db, {
      runId: input.runId,
      taskId: input.failedTaskId,
      eventType: "approval.requested",
      actorType: "orchestrator",
      idempotencyKey: `${approvalId}:requested`,
      payload: { approvalId, actionType: "dynamic_repair_authority_expansion", proposalHash },
    });
  }
  await db.query(
    "update southstar.workflow_runs set status = 'awaiting_approval', updated_at = now() where id = $1 and status in ('running', 'scheduling')",
    [input.runId],
  );
  return { status: "waiting_operator_approval", approvalId };
}

type DynamicRepairRequestPayloadV1 = {
  schemaVersion: "southstar.dynamic_repair_request.v1";
  approvalId: string;
  runId: string;
  failedTaskId: string;
  failedArtifactRefId?: string;
  failedRequirementIds: string[];
  maxDynamicRepairRounds: number;
  composition: WorkflowCompositionPlan;
  compositionHash: string;
  appliedResult?: unknown;
  rejectionReason?: string;
};

async function persistDynamicRepairRequestPg(
  db: SouthstarDb,
  input: Omit<DynamicRepairRequestPayloadV1, "schemaVersion">,
): Promise<void> {
  const payload: DynamicRepairRequestPayloadV1 = {
    schemaVersion: "southstar.dynamic_repair_request.v1",
    ...input,
  };
  const existing = await getResourceByKeyPg(db, "dynamic_repair_request", input.approvalId);
  if (existing && contentHashForPayload(existing.payload) !== contentHashForPayload(payload)) {
    throw new Error(`dynamic repair request payload mismatch: ${input.approvalId}`);
  }
  if (existing) return;
  await upsertRuntimeResourcePg(db, {
    id: dynamicRepairRequestId(input.approvalId),
    resourceType: "dynamic_repair_request",
    resourceKey: input.approvalId,
    runId: input.runId,
    taskId: input.failedTaskId,
    scope: "workflow",
    status: "waiting_operator_approval",
    title: `Dynamic repair request for ${input.failedTaskId}`,
    payload,
    summary: { approvalId: input.approvalId, failedRequirementIds: input.failedRequirementIds, compositionHash: input.compositionHash },
  });
}

async function completeDynamicRepairRequestPg(
  db: SouthstarDb,
  approvalId: string,
  result: Extract<DynamicRepairRevisionResult, { status: "applied" }>,
): Promise<void> {
  const request = await getResourceByKeyPg(db, "dynamic_repair_request", approvalId);
  if (!request) return;
  const payload = parseDynamicRepairRequest(request.payload, { runId: request.runId ?? "", approvalId });
  await upsertRuntimeResourcePg(db, {
    id: dynamicRepairRequestId(approvalId),
    resourceType: "dynamic_repair_request",
    resourceKey: approvalId,
    runId: payload.runId,
    taskId: payload.failedTaskId,
    scope: "workflow",
    status: "applied",
    title: `Dynamic repair request for ${payload.failedTaskId}`,
    payload: { ...payload, appliedResult: result },
    summary: { approvalId, revisionId: result.revisionId, newTaskIds: result.newTaskIds },
  });
}

function dynamicRepairRequestId(approvalId: string): string {
  return `dynamic-repair-request:${approvalId}`;
}

function parseDynamicRepairRequest(
  value: unknown,
  input: { runId: string; approvalId: string },
): DynamicRepairRequestPayloadV1 {
  const payload = asRecord(value);
  const failedRequirementIds = stringArray(payload.failedRequirementIds).sort();
  if (
    payload.schemaVersion !== "southstar.dynamic_repair_request.v1"
    || payload.approvalId !== input.approvalId
    || payload.runId !== input.runId
    || !nonEmptyString(payload.failedTaskId)
    || failedRequirementIds.length === 0
    || typeof payload.maxDynamicRepairRounds !== "number"
    || !Number.isInteger(payload.maxDynamicRepairRounds)
    || payload.maxDynamicRepairRounds < 1
    || !payload.composition
    || payload.compositionHash !== contentHashForPayload(payload.composition)
  ) throw new Error(`invalid dynamic repair request: ${input.approvalId}`);
  return {
    ...(payload as DynamicRepairRequestPayloadV1),
    failedRequirementIds,
  };
}

function parseAppliedRepairResult(value: unknown, approvalId: string): Extract<DynamicRepairRevisionResult, { status: "applied" }> {
  const result = asRecord(value);
  if (result.status !== "applied" || !nonEmptyString(result.revisionId) || !isStringArray(result.newTaskIds)) {
    throw new Error(`invalid applied dynamic repair result: ${approvalId}`);
  }
  return { status: "applied", revisionId: result.revisionId as string, newTaskIds: result.newTaskIds as string[] };
}

async function persistExhaustedRepairOutcomePg(
  db: SouthstarDb,
  runId: string,
  failedRequirementIds: string[],
  maxRounds: number,
): Promise<void> {
  const existing = await getResourceByKeyPg(db, "goal_outcome", `goal-outcome:${runId}`);
  const payload = asRecord(existing?.payload);
  const allFailedRequirementIds = unique([
    ...stringArray(payload.failedRequirementIds),
    ...failedRequirementIds,
  ]).sort();
  const findings = unique([
    ...stringArray(payload.findings),
    `dynamic repair round limit exhausted after ${maxRounds} rounds`,
  ]);
  const auditPayload = {
    outcomeStatus: "unsatisfied",
    failedRequirementIds: allFailedRequirementIds,
    maxRounds,
    findings,
  };
  await appendHistoryEventOncePg(db, {
    runId,
    eventType: "workflow.dynamic_repair_exhausted",
    actorType: "orchestrator",
    idempotencyKey: `dynamic-repair-exhausted:${runId}:${contentHashForPayload(auditPayload)}`,
    payload: auditPayload,
  });
  await persistTerminalGoalOutcomePg(db, {
    runId,
    outcomeStatus: "unsatisfied",
    coveredRequirementIds: stringArray(payload.coveredRequirementIds),
    failedRequirementIds: allFailedRequirementIds,
    findings,
    mergeExisting: true,
    actorType: "orchestrator",
    idempotencyKey: `dynamic-repair-exhausted:${runId}:completed`,
  });
}

function mountKey(mount: { source: string; target: string; readonly: boolean }): string {
  return `${mount.source}\u0000${mount.target}\u0000${mount.readonly ? "readonly" : "write"}`;
}

function rewriteDynamicRepairTasks(
  tasks: WorkflowTaskDefinition[],
  input: {
    failedTaskId: string;
    rootFailedTaskId: string;
    failedTaskDependsOn: string[];
    failedArtifactRefId?: string;
    round: number;
  },
): WorkflowTaskDefinition[] {
  const idMap = new Map<string, string>();
  for (const task of tasks) {
    idMap.set(task.id, `${task.id}-attempt-${input.round}`);
  }
  return tasks.map((task) => {
    const nextId = required(idMap.get(task.id), `missing dynamic id for ${task.id}`);
    const externalDependsOn = task.dependsOn.filter((dependency) => !idMap.has(dependency));
    if (externalDependsOn.length > 0) {
      throw new Error(`dynamic repair task ${task.id} references unknown generated dependencies: ${externalDependsOn.join(", ")}`);
    }
    const internalDependsOn = task.dependsOn.map((dependency) => required(
      idMap.get(dependency),
      `missing dynamic dependency ${dependency} for ${task.id}`,
    ));
    const dependsOn = internalDependsOn.length > 0 ? internalDependsOn : input.failedTaskDependsOn;
    const resultContract = freezeTaskResultContract({
      ...(task.resultContract.outputBinding ? { outputBinding: {
        ...task.resultContract.outputBinding,
        ownerTaskId: nextId,
      } } : {}),
      observationBindings: task.resultContract.observationBindings.map((binding) => ({
        ...binding,
        ownerTaskId: nextId,
      })),
      decisionBindings: task.resultContract.decisionBindings.map((binding) => ({
        ...binding,
        ownerTaskId: nextId,
      })),
    });
    return {
      ...task,
      id: nextId,
      dependsOn,
      resultContract,
      promptInputs: {
        ...(task.promptInputs ?? {}),
        dynamicRepair: {
          originalFailedTaskId: input.rootFailedTaskId,
          rootFailedTaskId: input.rootFailedTaskId,
          failedTaskId: input.failedTaskId,
          failedArtifactRefId: input.failedArtifactRefId,
          round: input.round,
        },
      },
      subagents: task.subagents.map((subagent) => ({
        ...subagent,
        id: `${subagent.id}-${nextId}`,
      })),
    };
  });
}

function dynamicRepairReconnectTargetTaskIds(
  newTasks: WorkflowTaskDefinition[],
  validationBindings: Array<{ requirementId: string; criterionId: string }>,
  artifactContractRefs: string[],
  observationSchemaRefs: string[],
): string[] {
  const targetCriteria = new Set(validationBindings.map((binding) => `${binding.requirementId}\u0000${binding.criterionId}`));
  const expectedArtifacts = new Set(artifactContractRefs);
  const expectedObservations = new Set(observationSchemaRefs);
  const ownsTargetDecision = (task: WorkflowTaskDefinition): boolean => task.resultContract.decisionBindings.some((binding) =>
    targetCriteria.has(`${binding.requirementId}\u0000${binding.criterionId}`),
  );
  const emitsTargetArtifact = (task: WorkflowTaskDefinition): boolean => {
    const artifactContractRef = task.resultContract.outputBinding?.artifactContractRef;
    return artifactContractRef !== undefined && expectedArtifacts.has(artifactContractRef);
  };
  const ownsTargetObservation = (task: WorkflowTaskDefinition): boolean => task.resultContract.observationBindings.some((binding) =>
    expectedObservations.has(binding.observationSchemaRef),
  );
  const artifactTaskIds = newTasks.filter(emitsTargetArtifact).map((task) => task.id);
  if (artifactTaskIds.length > 0) return unique(artifactTaskIds);
  const decisionTaskIds = newTasks.filter(ownsTargetDecision).map((task) => task.id);
  if (decisionTaskIds.length > 0) return unique(decisionTaskIds);
  return unique(newTasks.filter(ownsTargetObservation).map((task) => task.id));
}

function downstreamDependencyChangesFor(input: {
  workflowTasks: WorkflowTaskDefinition[];
  taskRows: TaskRow[];
  failedTaskId: string;
  reconnectTargetTaskIds: string[];
}): Array<{ taskId: string; dependsOn: string[] }> {
  const rowsById = new Map(input.taskRows.map((row) => [row.id, row]));
  const changes: Array<{ taskId: string; dependsOn: string[] }> = [];
  for (const task of input.workflowTasks) {
    if (task.id === input.failedTaskId || !task.dependsOn.includes(input.failedTaskId)) continue;
    const row = rowsById.get(task.id);
    if (!row) continue;
    const status = normalizeTaskStatus(row.status);
    if (status === "completed" || status === "running") continue;
    const dependsOn = unique(task.dependsOn.flatMap((dependency) =>
      dependency === input.failedTaskId ? input.reconnectTargetTaskIds : [dependency],
    ));
    if (sameStringArray(dependsOn, task.dependsOn)) continue;
    changes.push({ taskId: task.id, dependsOn });
  }
  return changes;
}

function mergeRuntimeDefinitions(
  base: SouthstarWorkflowManifest,
  generated: SouthstarWorkflowManifest,
): SouthstarWorkflowManifest {
  return {
    ...base,
    roles: mergeById(base.roles ?? [], generated.roles ?? []),
    agentProfiles: mergeById(base.agentProfiles ?? [], generated.agentProfiles ?? []),
    harnessDefinitions: mergeById(base.harnessDefinitions, generated.harnessDefinitions),
    artifactContracts: mergeById(base.artifactContracts ?? [], generated.artifactContracts ?? []),
    evaluatorPipelines: mergeById(base.evaluatorPipelines ?? [], generated.evaluatorPipelines ?? []),
    contextPolicies: mergeById(base.contextPolicies ?? [], generated.contextPolicies ?? []),
    sessionPolicies: mergeById(base.sessionPolicies ?? [], generated.sessionPolicies ?? []),
    memoryPolicies: mergeById(base.memoryPolicies ?? [], generated.memoryPolicies ?? []),
    workspacePolicies: mergeById(base.workspacePolicies ?? [], generated.workspacePolicies ?? []),
    compiledFrom: mergeCompiledFrom(base, generated),
  };
}

function mergeCompiledFrom(
  base: SouthstarWorkflowManifest,
  generated: SouthstarWorkflowManifest,
): SouthstarWorkflowManifest["compiledFrom"] {
  if (!base.compiledFrom) return generated.compiledFrom;
  if (!generated.compiledFrom) return base.compiledFrom;
  const pairs = new Map(base.compiledFrom.libraryObjectVersionRefs.map((pair) => [pair.objectKey, pair]));
  for (const pair of generated.compiledFrom.libraryObjectVersionRefs) pairs.set(pair.objectKey, pair);
  const libraryObjectVersionRefs = [...pairs.values()].sort((a, b) => a.objectKey.localeCompare(b.objectKey));
  return {
    ...base.compiledFrom,
    libraryObjectVersionRefs,
    libraryVersionRefs: unique(libraryObjectVersionRefs.map((pair) => pair.versionRef)).sort(),
  };
}

function dynamicRepairGoalPrompt(input: {
  goalPrompt: string;
  failedTask: WorkflowTaskDefinition;
  rootFailedTaskId: string;
  failedArtifactRefId?: string;
  failedArtifact?: unknown;
  profileHints: DynamicRepairProfileHints;
  targetRequirementIds: string[];
  validationBindings: Array<{
    requirementId: string;
    criterionId: string;
    criterionVersion: number;
    blocking: boolean;
    artifactContractRef: string;
    artifactContractVersionRef: string;
    evaluatorProfileRef: string;
    evaluatorProfileVersionRef: string;
    verificationMode: string;
    procedureRef: string;
    procedureVersionRef?: string;
    oracleRef?: string;
    oracleVersionRef?: string;
    typedParameters?: Record<string, unknown>;
  }>;
  round: number;
  maxRounds: number;
}): string {
  return [
    input.goalPrompt,
    "",
    "Runtime dynamic repair request:",
    `Failed task: ${input.failedTask.id}`,
    `Root failed task: ${input.rootFailedTaskId}`,
    `Repair round: ${input.round} of ${input.maxRounds}`,
    `Target Goal Contract requirement ids: ${input.targetRequirementIds.join(", ")}`,
    `Frozen validation bindings for the target requirements: ${JSON.stringify(input.validationBindings)}`,
    taskSliceId(input.failedTask) ? `Frozen slice id: ${taskSliceId(input.failedTask)}` : "",
    input.failedArtifactRefId ? `Failed artifact ref: ${input.failedArtifactRefId}` : "",
    "Generate only appended runtime repair tasks, not a replacement initial workflow.",
    "Every appended task must reference only the target Goal Contract requirement ids listed above.",
    "When a frozen slice id is listed, every appended task must use that exact sliceId; do not invent or rename slice ownership.",
    "Generate the smallest bounded graph that restores every frozen binding. Include only the tasks needed to change the failed result, capture declared Host observations, and submit the frozen decision bindings; each task must satisfy its selected frozen result contract.",
    "A task that changes a domain result must consume the failed result and accepted upstream artifacts, preserve the existing outcome, fix only the reported blocking failures, and emit only its declared result contract.",
    "A task with decision bindings must depend on the repaired artifact/observation path, preserve the frozen Criterion bindings, and submit decisions only through its declared result contract. If a frozen binding requires an observation schema, the task that owns that observation binding must perform the approved procedure and emit the exact Host observation; a decision owner must only cite accepted upstream refs. If a task declares an output binding, that output must be a distinct approved contract and must not be reused as an input to its own decisions. Preserve the frozen artifact/evaluator version refs and Criterion identity; derive payload schemas, observation schemas, and failure representation from the declared Library contracts and failed result; do not invent a generic report shape.",
    "Every generated nodePromptSpec must describe the task's actual frozen output, observation, and decision bindings. Do not add a node solely because of a task type or worker kind.",
    "Profile reuse hints:",
    JSON.stringify(input.profileHints, null, 2),
    "Use repairProfileSeed as the preferred source for the task that changes the failed result: preserve its agentRef, provider/model/thinkingLevel/harnessRef, skills, tools, MCP grants, vault grants, context/session policy, budget, and execution image/command/mount shape unless the repair evidence requires a narrower safe change.",
    "Use decisionProfileSeed as the preferred source for the task that owns the frozen decisions: preserve its agentRef, provider/model/thinkingLevel/harnessRef, skills, tools, MCP grants, vault grants, context/session policy, budget, evaluator intent, and execution image/command/mount shape unless validation requires a narrower safe change.",
    "Do not reuse the original profile ids directly. Generate new agentProfileRef ids for appended dynamic profiles and select all profile capabilities from the supplied candidates.",
    "Select agentDefinitionRef, skillRefs, toolGrantRefs, mcpGrantRefs, instructionRefs, evaluatorProfileRef, inputArtifactRefs, and outputArtifactRefs only from GraphMetadataCandidates.nodes. Do not use capability refs as agentDefinitionRef.",
    "Do not generate cyclic dependencies, back edges, or repeat already completed implementation work unless needed for the bounded repair.",
    `Failed artifact: ${JSON.stringify(input.failedArtifact ?? {})}`,
  ].filter(Boolean).join("\n");
}

function dynamicRepairValidationBindings(
  goalDesignPackage: GoalDesignPackageV3,
  targetRequirementIds: string[],
): Array<{
  requirementId: string;
  criterionId: string;
  criterionVersion: number;
  blocking: boolean;
  artifactContractRef: string;
  artifactContractVersionRef: string;
  evaluatorProfileRef: string;
  evaluatorProfileVersionRef: string;
  verificationMode: string;
  procedureRef: string;
  procedureVersionRef?: string;
  oracleRef?: string;
  oracleVersionRef?: string;
  typedParameters?: Record<string, unknown>;
}> {
  const targets = new Set(targetRequirementIds);
  return goalDesignPackage.validationBindings
    .filter((binding) => targets.has(binding.requirementId))
    .flatMap((binding) => binding.criterionBindings.map((criterion) => ({
      requirementId: binding.requirementId,
      criterionId: criterion.criterionContract.id,
      criterionVersion: criterion.criterionContract.version,
      blocking: criterion.criterionContract.blocking,
      artifactContractRef: criterion.artifactContractRef,
      artifactContractVersionRef: criterion.artifactContractVersionRef,
      evaluatorProfileRef: criterion.evaluatorProfileRef,
      evaluatorProfileVersionRef: criterion.evaluatorProfileVersionRef,
      verificationMode: criterion.verificationMode,
      procedureRef: criterion.procedureRef,
      ...(criterion.procedureVersionRef ? { procedureVersionRef: criterion.procedureVersionRef } : {}),
      ...(criterion.oracleRef ? { oracleRef: criterion.oracleRef } : {}),
      ...(criterion.oracleVersionRef ? { oracleVersionRef: criterion.oracleVersionRef } : {}),
      ...(criterion.typedParameters ? { typedParameters: criterion.typedParameters } : {}),
    })));
}

function observationSchemaRefsForRequirements(
  workflow: SouthstarWorkflowManifest,
  coverageContext: FrozenCoverageContext | undefined,
  requirementIds: string[],
): string[] {
  if (!coverageContext) return [];
  const targets = new Set(requirementIds);
  const evaluatorTaskIds = new Set(
    coverageContext.coverage.entries
      .filter((entry) => targets.has(entry.requirementId))
      .flatMap((entry) => entry.evaluatorTaskIds),
  );
  return unique(workflow.tasks
    .filter((task) => evaluatorTaskIds.has(task.id))
    .flatMap((task) => task.resultContract.decisionBindings.flatMap((binding) => binding.acceptedObservationSchemaRefs)));
}

function taskHasResultContract(task: WorkflowTaskDefinition): boolean {
  return Boolean(task.resultContract.outputBinding)
    || task.resultContract.observationBindings.length > 0
    || task.resultContract.decisionBindings.length > 0;
}

type DynamicRepairProfileHints = {
  repairProfileSeed: DynamicRepairProfileSeed;
  decisionProfileSeed: DynamicRepairProfileSeed;
};

type DynamicRepairProfileSeed = {
  seedTaskId: string;
  seedTaskName: string;
  seedAgentProfileId?: string;
  seedPurpose: "repair_from_producer" | "decision_from_failed_result";
  agentProfile?: Partial<AgentProfile>;
  taskRefs: {
    roleRef?: string;
    agentProfileRef?: string;
    skillRefs: string[];
    instructionRefs: string[];
    toolGrantRefs: string[];
    mcpGrantRefs: string[];
    vaultLeasePolicyRefs: string[];
    requiredArtifactRefs: string[];
    evaluatorPipelineRef?: string;
    contextPolicyRef?: string;
    sessionPolicyRef?: string;
    workspacePolicyRef?: string;
  };
  taskPromptSpec?: unknown;
  execution?: WorkflowTaskDefinition["execution"];
};

function dynamicRepairProfileHints(input: {
  workflow: SouthstarWorkflowManifest;
  failedTask: WorkflowTaskDefinition;
  repairSeedTask: WorkflowTaskDefinition;
}): DynamicRepairProfileHints {
  return {
    repairProfileSeed: profileSeedForTask(input.workflow, input.repairSeedTask, "repair_from_producer"),
    decisionProfileSeed: profileSeedForTask(input.workflow, input.failedTask, "decision_from_failed_result"),
  };
}

function findRepairSeedTask(
  workflow: SouthstarWorkflowManifest,
  failedTask: WorkflowTaskDefinition,
  artifactContractRefs: string[],
  observationSchemaRefs: string[],
): WorkflowTaskDefinition | undefined {
  const taskById = new Map(workflow.tasks.map((task) => [task.id, task]));
  const queue = failedTask.dependsOn
    .map((dependencyId) => taskById.get(dependencyId))
    .filter((task): task is WorkflowTaskDefinition => Boolean(task));
  const visited = new Set<string>();
  const ancestors: WorkflowTaskDefinition[] = [];
  while (queue.length > 0) {
    const task = queue.shift()!;
    if (visited.has(task.id)) continue;
    visited.add(task.id);
    ancestors.push(task);
    for (const dependencyId of task.dependsOn) {
      const dependency = taskById.get(dependencyId);
      if (dependency && !visited.has(dependency.id)) queue.push(dependency);
    }
  }
  const candidates = [failedTask, ...ancestors.filter((task) => task.id !== failedTask.id)];
  const expectedRefs = new Set(artifactContractRefs);
  const expectedObservationSchemas = new Set(observationSchemaRefs);
  const producesExpectedArtifact = (task: WorkflowTaskDefinition): boolean => {
    const outputRef = task.resultContract.outputBinding?.artifactContractRef;
    return (outputRef !== undefined && expectedRefs.has(outputRef))
      || (task.requiredArtifactRefs ?? []).some((ref) => expectedRefs.has(ref));
  };
  const ownsExpectedObservation = (task: WorkflowTaskDefinition): boolean => task.resultContract.observationBindings
    .some((binding) => expectedObservationSchemas.has(binding.observationSchemaRef));
  return candidates.find((task) => producesExpectedArtifact(task) || ownsExpectedObservation);
}

function profileSeedForTask(
  workflow: SouthstarWorkflowManifest,
  task: WorkflowTaskDefinition,
  seedPurpose: DynamicRepairProfileSeed["seedPurpose"],
  knownProfile?: AgentProfile,
): DynamicRepairProfileSeed {
  const profile = knownProfile ?? workflow.agentProfiles?.find((candidate) => candidate.id === task.agentProfileRef);
  return {
    seedTaskId: task.id,
    seedTaskName: task.name,
    seedAgentProfileId: profile?.id ?? task.agentProfileRef,
    seedPurpose,
    ...(profile ? { agentProfile: profileSeedProfile(profile) } : {}),
    taskRefs: {
      ...(task.roleRef ? { roleRef: task.roleRef } : {}),
      ...(task.agentProfileRef ? { agentProfileRef: task.agentProfileRef } : {}),
      skillRefs: task.skillRefs ?? [],
      instructionRefs: task.instructionRefs ?? [],
      toolGrantRefs: task.toolGrantRefs ?? [],
      mcpGrantRefs: task.mcpGrantRefs ?? [],
      vaultLeasePolicyRefs: task.vaultLeasePolicyRefs ?? [],
      requiredArtifactRefs: task.requiredArtifactRefs ?? [],
      ...(task.evaluatorPipelineRef ? { evaluatorPipelineRef: task.evaluatorPipelineRef } : {}),
      ...(task.contextPolicyRef ? { contextPolicyRef: task.contextPolicyRef } : {}),
      ...(task.sessionPolicyRef ? { sessionPolicyRef: task.sessionPolicyRef } : {}),
      ...(task.workspacePolicyRef ? { workspacePolicyRef: task.workspacePolicyRef } : {}),
    },
    ...(task.promptInputs?.nodePromptSpec ? { taskPromptSpec: task.promptInputs.nodePromptSpec } : {}),
    execution: task.execution,
  };
}

function profileSeedProfile(profile: AgentProfile): Partial<AgentProfile> {
  return {
    id: profile.id,
    name: profile.name,
    ...(profile.agentRef ? { agentRef: profile.agentRef } : {}),
    ...(profile.workerKind ? { workerKind: profile.workerKind } : {}),
    provider: profile.provider,
    ...(profile.model ? { model: profile.model } : {}),
    ...(profile.thinkingLevel ? { thinkingLevel: profile.thinkingLevel } : {}),
    ...(profile.harnessRef ? { harnessRef: profile.harnessRef } : {}),
    ...(profile.promptTemplateRef ? { promptTemplateRef: profile.promptTemplateRef } : {}),
    skillRefs: profile.skillRefs,
    mcpGrantRefs: profile.mcpGrantRefs,
    vaultLeasePolicyRefs: profile.vaultLeasePolicyRefs ?? [],
    memoryScopes: profile.memoryScopes,
    contextPolicyRef: profile.contextPolicyRef,
    sessionPolicyRef: profile.sessionPolicyRef,
    toolPolicy: profile.toolPolicy,
    budgetPolicy: profile.budgetPolicy,
    agentsMdRefs: profile.agentsMdRefs,
  };
}

function dynamicRepairRootFailedTaskId(task: WorkflowTaskDefinition, taskRow?: TaskRow): string | undefined {
  const dynamicRepair = task.promptInputs?.dynamicRepair ?? snapshotDynamicRepair(taskRow?.snapshot_json);
  if (!dynamicRepair || typeof dynamicRepair !== "object") return undefined;
  if ("rootFailedTaskId" in dynamicRepair && typeof dynamicRepair.rootFailedTaskId === "string") {
    return dynamicRepair.rootFailedTaskId;
  }
  if ("originalFailedTaskId" in dynamicRepair && typeof dynamicRepair.originalFailedTaskId === "string") {
    return dynamicRepair.originalFailedTaskId;
  }
  return undefined;
}

function snapshotDynamicRepair(snapshot: unknown): unknown {
  if (!snapshot || typeof snapshot !== "object" || !("dynamicRepair" in snapshot)) return undefined;
  return (snapshot as { dynamicRepair?: unknown }).dynamicRepair;
}

async function nextRepairRound(
  db: SouthstarDb,
  input: {
    runId: string;
    rootFailedTaskId: string;
    workflow: SouthstarWorkflowManifest;
    taskRows: TaskRow[];
  },
): Promise<number> {
  const row = await db.one<{ max_round: string }>(
    `select coalesce(max(
        case
          when jsonb_typeof(payload_json->'round') = 'number'
          then (payload_json->>'round')::int
          else null
        end
      ), count(*)::int, 0)::text as max_round
       from southstar.runtime_resources
      where run_id = $1
        and resource_type = 'workflow_dynamic_repair_revision'
        and coalesce(payload_json->>'rootFailedTaskId', payload_json->>'originalFailedTaskId') = $2
        and status = 'applied'`,
    [input.runId, input.rootFailedTaskId],
  );
  const rounds = [
    Number.parseInt(row.max_round, 10) || 0,
    ...existingDynamicRepairRounds(input.workflow, input.taskRows),
  ];
  return Math.max(0, ...rounds) + 1;
}

function existingDynamicRepairRounds(
  workflow: SouthstarWorkflowManifest,
  taskRows: TaskRow[],
): number[] {
  const rounds: number[] = [];
  for (const task of workflow.tasks) {
    const round = dynamicRepairRound(task.promptInputs?.dynamicRepair);
    if (round) rounds.push(round);
  }
  for (const row of taskRows) {
    const round = dynamicRepairRound(snapshotDynamicRepair(row.snapshot_json));
    if (round) rounds.push(round);
  }
  return rounds;
}

function dynamicRepairRound(dynamicRepair: unknown): number | undefined {
  if (!dynamicRepair || typeof dynamicRepair !== "object" || !("round" in dynamicRepair)) return undefined;
  const round = (dynamicRepair as { round?: unknown }).round;
  const value = typeof round === "number" ? round : typeof round === "string" ? Number.parseInt(round, 10) : NaN;
  return Number.isInteger(value) && value > 0 ? value : undefined;
}

function dynamicRevisionResourceKey(runId: string, failedTaskId: string, round: number): string {
  return `workflow-dynamic-repair:${runId}:${failedTaskId}:attempt-${round}`;
}

function dependencyList(value: unknown): string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string") ? value : [];
}

function taskRequirementIds(task: WorkflowTaskDefinition): string[] {
  const requirementIds = task.promptInputs?.requirementIds;
  return Array.isArray(requirementIds) && requirementIds.every((item) => typeof item === "string")
    ? unique(requirementIds)
    : [];
}

function taskSliceId(task: WorkflowTaskDefinition): string | undefined {
  const sliceId = task.promptInputs?.sliceId;
  return typeof sliceId === "string" && sliceId.length > 0 ? sliceId : undefined;
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function sameStringArray(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function normalizeTaskStatus(status: string) {
  return ["pending", "running", "completed", "failed", "cancelled"].includes(status)
    ? status as "pending" | "running" | "completed" | "failed" | "cancelled"
    : "pending";
}

function mergeById<T extends { id: string }>(base: T[], generated: T[]): T[] {
  const values = new Map<string, T>();
  for (const item of base) values.set(item.id, item);
  for (const item of generated) {
    const existing = values.get(item.id);
    if (!existing) {
      values.set(item.id, item);
      continue;
    }
    if (contentHashForPayload(existing) !== contentHashForPayload(item)) {
      throw new Error(`dynamic repair definition id collision: ${item.id}`);
    }
  }
  return [...values.values()];
}

function required<T>(value: T | undefined | null, message: string): T {
  if (value === undefined || value === null) throw new Error(message);
  return value;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function stringArray(value: unknown): string[] {
  return isStringArray(value) ? value : [];
}
