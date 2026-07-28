import type { SouthstarDb } from "../db/postgres.ts";
import { startRunSchedulingPg } from "../server/run-execution-controller.ts";
import { getResourceByKeyPg, upsertRuntimeResourcePg } from "../stores/postgres-runtime-store.ts";

export type GoalExecutionSetEntryV1 = {
  sliceId: string;
  runId: string;
  manifestHash: string;
  librarySnapshotHash: string;
  approvalId: string;
  dependsOnSliceIds: string[];
  dependencyArtifactRefs: string[];
  status: "created" | "awaiting_approval" | "scheduling" | "running" | "terminal" | "blocked";
};

export type GoalExecutionSetV1 = {
  schemaVersion: "southstar.goal_execution_set.v1";
  id: string;
  draftId: string;
  goalDesignPackageHash: string;
  cwd: string;
  goalRequirementDraftId?: string;
  goalRequirementDraftHash?: string;
  launchOrder: string[];
  entries: GoalExecutionSetEntryV1[];
  status: "created" | "running" | "terminal";
};

export type GoalExecutionSetOutcomeV1 = {
  schemaVersion: "southstar.goal_execution_set_outcome.v1";
  executionSetId: string;
  goalDesignPackageHash: string;
  status: "in_progress" | "satisfied" | "unsatisfied" | "needs_input";
  runOutcomeRefs: string[];
  failedSliceIds: string[];
  blockedSliceIds: string[];
};

export async function advanceGoalExecutionSetPg(
  db: SouthstarDb,
  input: { executionSetId: string },
): Promise<{ startedRunIds: string[]; waitingSliceIds: string[] }> {
  return await db.tx(async (tx) => {
    const executionSet = await loadGoalExecutionSetForUpdatePg(tx, input.executionSetId);
    if (executionSet.status === "terminal") return { startedRunIds: [], waitingSliceIds: [] };
    const refreshed = await refreshExecutionSetEntriesPg(tx, executionSet);
    const outcome = await evaluateGoalExecutionSetOutcomeLockedPg(tx, refreshed);
    if (outcome.status !== "in_progress") {
      await persistExecutionSetPg(tx, { ...refreshed, status: "terminal" });
      return { startedRunIds: [], waitingSliceIds: [] };
    }

    const waitingSliceIds: string[] = [];
    for (const sliceId of refreshed.launchOrder) {
      const entry = refreshed.entries.find((candidate) => candidate.sliceId === sliceId);
      if (!entry || entry.status !== "created") continue;
      if (!await dependenciesSatisfiedPg(tx, refreshed, entry)) {
        waitingSliceIds.push(entry.sliceId);
        continue;
      }
      await startRunSchedulingPg(tx, { runId: entry.runId });
      const next = updateEntry(refreshed, entry.sliceId, { status: "scheduling" });
      await persistExecutionSetPg(tx, { ...next, status: "running" });
      return { startedRunIds: [entry.runId], waitingSliceIds };
    }
    await persistExecutionSetPg(tx, refreshed);
    return { startedRunIds: [], waitingSliceIds };
  });
}

export async function evaluateGoalExecutionSetOutcomePg(
  db: SouthstarDb,
  input: { executionSetId: string },
): Promise<GoalExecutionSetOutcomeV1> {
  return await db.tx(async (tx) => {
    const executionSet = await loadGoalExecutionSetForUpdatePg(tx, input.executionSetId);
    return await evaluateGoalExecutionSetOutcomeLockedPg(tx, await refreshExecutionSetEntriesPg(tx, executionSet));
  });
}

async function dependenciesSatisfiedPg(
  db: SouthstarDb,
  executionSet: GoalExecutionSetV1,
  entry: GoalExecutionSetEntryV1,
): Promise<boolean> {
  for (const dependencyId of entry.dependsOnSliceIds) {
    const dependency = executionSet.entries.find((candidate) => candidate.sliceId === dependencyId);
    if (!dependency) return false;
    const outcome = await loadRunOutcomePg(db, dependency.runId);
    if (outcome?.status !== "satisfied") return false;
  }
  return true;
}

async function refreshExecutionSetEntriesPg(db: SouthstarDb, executionSet: GoalExecutionSetV1): Promise<GoalExecutionSetV1> {
  const entries = await Promise.all(executionSet.entries.map(async (entry) => {
    const run = await db.one<{ status: string }>("select status from southstar.workflow_runs where id = $1", [entry.runId]);
    const outcome = await loadRunOutcomePg(db, entry.runId);
    if (outcome && (outcome.status === "satisfied" || outcome.status === "unsatisfied" || outcome.status === "blocked")) {
      return { ...entry, status: "terminal" as const };
    }
    if (run.status === "created") return { ...entry, status: "created" as const };
    if (run.status === "awaiting_approval") return { ...entry, status: "awaiting_approval" as const };
    if (run.status === "scheduling") return { ...entry, status: "scheduling" as const };
    if (run.status === "running") return { ...entry, status: "running" as const };
    if (run.status === "blocked") return { ...entry, status: "blocked" as const };
    if (run.status === "cancelled" || run.status === "failed" || run.status === "completed") return { ...entry, status: "terminal" as const };
    return entry;
  }));
  return { ...executionSet, entries };
}

async function evaluateGoalExecutionSetOutcomeLockedPg(
  db: SouthstarDb,
  executionSet: GoalExecutionSetV1,
): Promise<GoalExecutionSetOutcomeV1> {
  const runOutcomeRefs: string[] = [];
  const failedSliceIds: string[] = [];
  const blockedSliceIds: string[] = executionSet.entries.filter((entry) => entry.status === "blocked").map((entry) => entry.sliceId);
  let allSatisfied = true;
  for (const entry of executionSet.entries) {
    const outcome = await loadRunOutcomePg(db, entry.runId);
    if (!outcome) {
      allSatisfied = false;
      continue;
    }
    runOutcomeRefs.push(`goal-outcome:${entry.runId}`);
    if (outcome.status === "satisfied") continue;
    allSatisfied = false;
    if (outcome.status === "unsatisfied") failedSliceIds.push(entry.sliceId);
    else blockedSliceIds.push(entry.sliceId);
  }
  const status = failedSliceIds.length > 0
    ? "unsatisfied"
    : blockedSliceIds.length > 0
      ? "needs_input"
      : allSatisfied
        ? "satisfied"
        : "in_progress";
  const outcome: GoalExecutionSetOutcomeV1 = {
    schemaVersion: "southstar.goal_execution_set_outcome.v1",
    executionSetId: executionSet.id,
    goalDesignPackageHash: executionSet.goalDesignPackageHash,
    status,
    runOutcomeRefs,
    failedSliceIds: [...new Set(failedSliceIds)].sort(),
    blockedSliceIds: [...new Set(blockedSliceIds)].sort(),
  };
  await upsertRuntimeResourcePg(db, {
    id: `goal-execution-set-outcome:${executionSet.id}`,
    resourceType: "goal_execution_set_outcome",
    resourceKey: executionSet.id,
    scope: "planner",
    status,
    title: "Goal Execution Set Outcome",
    payload: outcome,
    summary: {
      executionSetId: executionSet.id,
      goalDesignPackageHash: executionSet.goalDesignPackageHash,
      status,
      failedSliceIds: outcome.failedSliceIds,
      blockedSliceIds: outcome.blockedSliceIds,
    },
  });
  return outcome;
}

async function loadRunOutcomePg(db: SouthstarDb, runId: string): Promise<{ status: string } | undefined> {
  const resource = await getResourceByKeyPg(db, "goal_outcome", `goal-outcome:${runId}`);
  return resource ? { status: resource.status } : undefined;
}

async function persistExecutionSetPg(db: SouthstarDb, executionSet: GoalExecutionSetV1): Promise<void> {
  await upsertRuntimeResourcePg(db, {
    id: executionSet.id,
    resourceType: "goal_execution_set",
    resourceKey: executionSet.id,
    scope: "planner",
    status: executionSet.status,
    title: "Goal Execution Set",
    payload: executionSet,
    summary: {
      draftId: executionSet.draftId,
      goalDesignPackageHash: executionSet.goalDesignPackageHash,
      cwd: executionSet.cwd,
      ...(executionSet.goalRequirementDraftId ? { goalRequirementDraftId: executionSet.goalRequirementDraftId } : {}),
      ...(executionSet.goalRequirementDraftHash ? { goalRequirementDraftHash: executionSet.goalRequirementDraftHash } : {}),
      entryCount: executionSet.entries.length,
      status: executionSet.status,
    },
  });
}

async function loadGoalExecutionSetForUpdatePg(db: SouthstarDb, executionSetId: string): Promise<GoalExecutionSetV1> {
  const row = await db.one<{ payload_json: GoalExecutionSetV1 }>(
    "select payload_json from southstar.runtime_resources where resource_type = 'goal_execution_set' and resource_key = $1 for update",
    [executionSetId],
  );
  return row.payload_json;
}

function updateEntry(
  executionSet: GoalExecutionSetV1,
  sliceId: string,
  patch: Partial<GoalExecutionSetEntryV1>,
): GoalExecutionSetV1 {
  return {
    ...executionSet,
    entries: executionSet.entries.map((entry) => entry.sliceId === sliceId ? { ...entry, ...patch } : entry),
  };
}
