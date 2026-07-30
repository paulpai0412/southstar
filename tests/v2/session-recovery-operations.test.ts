import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { applySessionRecoveryOperationPg } from "../../src/v2/session-recovery/session-operations.ts";
import { captureWorkspaceSnapshotForTaskPg } from "../../src/v2/session-recovery/workspace-snapshot.ts";
import {
  createWorkflowRunPg,
  createWorkflowTaskPg,
  getResourceByKeyPg,
  listHistoryForRunPg,
  listResourcesPg,
  upsertRuntimeResourcePg,
} from "../../src/v2/stores/postgres-runtime-store.ts";
import { createTestPostgresDb } from "./postgres-test-utils.ts";

const execFileAsync = promisify(execFile);

test("reset-session releases failed task with durable reset evidence and stable new root session", async () => {
  const db = await createTestPostgresDb();
  try {
    await createSessionRecoveryFixture(db);

    const result = await applySessionRecoveryOperationPg(db, {
      operationId: "session-op-reset-1",
      runId: "run-session-ops",
      taskId: "implement",
      path: "reset-session",
      approved: true,
      checkpointId: "checkpoint-base",
      reason: "reset after context assembly drift",
      now: "2026-06-22T08:00:00.000Z",
    });

    assert.equal(result.status, "succeeded");
    assert.equal(result.newRootSessionId, "root-run-session-ops-implement-reset-session-621dc3176c");

    const task = await db.one<{ status: string; completed_at: Date | null; root_session_id: string | null }>(
      "select status, completed_at, root_session_id from southstar.workflow_tasks where run_id = $1 and id = $2",
      ["run-session-ops", "implement"],
    );
    assert.equal(task.status, "pending");
    assert.equal(task.completed_at, null);
    assert.equal(task.root_session_id, result.newRootSessionId);

    const reset = await getResourceByKeyPg(db, "session_reset", "session_reset:session-op-reset-1");
    assert.equal(reset?.status, "succeeded");
    assert.equal((reset?.payload as { checkpointId?: string }).checkpointId, "checkpoint-base");
    assert.equal((reset?.payload as { previousRootSessionId?: string }).previousRootSessionId, "root-run-session-ops-implement-old");
    assert.equal((reset?.payload as { newRootSessionId?: string }).newRootSessionId, result.newRootSessionId);

    const history = await listHistoryForRunPg(db, "run-session-ops");
    const resetEvents = history.filter((event) => event.eventType === "session.reset");
    assert.equal(resetEvents.length, 1);
    assert.equal(resetEvents[0]?.sessionId, result.newRootSessionId);
  } finally {
    await db.close();
  }
});

test("rollback-session waits for approval without rollback marker or task mutation", async () => {
  const db = await createTestPostgresDb();
  try {
    await createSessionRecoveryFixture(db);
    await assert.rejects(
      () => applySessionRecoveryOperationPg(db, {
        operationId: "session-op-rollback-waiting-missing-snapshot-resource",
        runId: "run-session-ops",
        taskId: "implement",
        path: "rollback-session",
        approved: false,
        checkpointId: "checkpoint-base",
        workspaceSnapshotRef: "workspace_snapshot:missing",
        reason: "rollback waits but snapshot evidence is absent",
        now: "2026-06-22T08:00:30.000Z",
      }),
      /rollback-session workspace snapshot evidence not found: workspace_snapshot:missing/,
    );
    await seedWorkspaceSnapshotEvidence(db, {
      resourceKey: "workspace_snapshot:base",
      status: "captured",
    });

    const result = await applySessionRecoveryOperationPg(db, {
      operationId: "session-op-rollback-waiting",
      runId: "run-session-ops",
      taskId: "implement",
      path: "rollback-session",
      approved: false,
      checkpointId: "checkpoint-base",
      workspaceSnapshotRef: "workspace_snapshot:base",
      reason: "rollback needs operator approval",
      now: "2026-06-22T08:01:00.000Z",
    });

    assert.equal(result.status, "waiting_operator_approval");

    const task = await db.one<{ status: string; completed_at: Date | null; root_session_id: string | null }>(
      "select status, completed_at, root_session_id from southstar.workflow_tasks where run_id = $1 and id = $2",
      ["run-session-ops", "implement"],
    );
    assert.equal(task.status, "failed");
    assert.ok(task.completed_at);
    assert.equal(task.root_session_id, "root-run-session-ops-implement-old");

    const markers = await listResourcesPg(db, { resourceType: "rollback_marker" });
    assert.equal(markers.length, 0);
  } finally {
    await db.close();
  }
});

test("fork-session releases failed task with durable fork evidence", async () => {
  const db = await createTestPostgresDb();
  try {
    await createSessionRecoveryFixture(db);

    const result = await applySessionRecoveryOperationPg(db, {
      operationId: "session-op-fork-1",
      runId: "run-session-ops",
      taskId: "implement",
      path: "fork-session",
      approved: true,
      checkpointId: "checkpoint-base",
      reason: "fork from stable checkpoint",
      now: "2026-06-22T08:02:00.000Z",
    });

    assert.equal(result.status, "succeeded");
    assert.match(result.newRootSessionId ?? "", /^root-run-session-ops-implement-fork-session-/);

    const task = await db.one<{ status: string; completed_at: Date | null; root_session_id: string | null }>(
      "select status, completed_at, root_session_id from southstar.workflow_tasks where run_id = $1 and id = $2",
      ["run-session-ops", "implement"],
    );
    assert.equal(task.status, "pending");
    assert.equal(task.completed_at, null);
    assert.equal(task.root_session_id, result.newRootSessionId);

    const fork = await getResourceByKeyPg(db, "session_fork", "session_fork:session-op-fork-1");
    assert.equal(fork?.status, "succeeded");
    assert.equal((fork?.payload as { checkpointId?: string }).checkpointId, "checkpoint-base");

    const history = await listHistoryForRunPg(db, "run-session-ops");
    assert.equal(history.filter((event) => event.eventType === "session.fork").length, 1);
  } finally {
    await db.close();
  }
});

test("workspace snapshot captures clean git repo and rollback restores files", async () => {
  const db = await createTestPostgresDb();
  const repo = await mkdtemp(join(tmpdir(), "southstar-workspace-snapshot-"));
  try {
    await git(repo, ["init"]);
    await git(repo, ["config", "user.email", "southstar@example.test"]);
    await git(repo, ["config", "user.name", "Southstar Test"]);
    await writeFile(join(repo, "app.txt"), "before\n");
    await git(repo, ["add", "app.txt"]);
    await git(repo, ["commit", "-m", "initial"]);
    await createWorkflowRunPg(db, {
      id: "run-git-snapshot",
      status: "running",
      domain: "software",
      goalPrompt: "snapshot clean repo",
      workflowManifestJson: "{}",
      executionProjectionJson: "{}",
      snapshotJson: "{}",
      runtimeContextJson: JSON.stringify({ cwd: repo, projectRoot: repo }),
      metricsJson: "{}",
    });
    await createWorkflowTaskPg(db, {
      id: "implement",
      runId: "run-git-snapshot",
      taskKey: "implement",
      status: "failed",
      sortOrder: 0,
      dependsOn: [],
      rootSessionId: "root-run-git-snapshot-implement-old",
    });

    const snapshot = await captureWorkspaceSnapshotForTaskPg(db, {
      runId: "run-git-snapshot",
      taskId: "implement",
      sessionId: "root-run-git-snapshot-implement-old",
      attemptId: "attempt-1",
    });
    assert.ok(snapshot);
    assert.deepEqual(snapshot, { resourceKey: "workspace_snapshot:run-git-snapshot:implement:attempt-1", status: "captured" });
    await writeFile(join(repo, "app.txt"), "after\n");

    await applySessionRecoveryOperationPg(db, {
      operationId: "session-op-git-rollback",
      runId: "run-git-snapshot",
      taskId: "implement",
      path: "rollback-session",
      approved: true,
      workspaceSnapshotRef: snapshot.resourceKey,
      reason: "restore clean git snapshot",
    });
    assert.equal(await readFile(join(repo, "app.txt"), "utf8"), "before\n");
  } finally {
    await db.close();
  }
});

async function createSessionRecoveryFixture(db: Awaited<ReturnType<typeof createTestPostgresDb>>): Promise<void> {
  await createWorkflowRunPg(db, {
    id: "run-session-ops",
    status: "running",
    domain: "software",
    goalPrompt: "recover failed session",
    workflowManifestJson: "{}",
    executionProjectionJson: "{}",
    snapshotJson: "{}",
    runtimeContextJson: "{}",
    metricsJson: "{}",
  });
  await createWorkflowTaskPg(db, {
    id: "implement",
    runId: "run-session-ops",
    taskKey: "implement",
    status: "failed",
    sortOrder: 0,
    dependsOn: [],
    rootSessionId: "root-run-session-ops-implement-old",
  });
  await db.query(
    "update southstar.workflow_tasks set completed_at = $1, updated_at = now() where run_id = $2 and id = $3",
    ["2026-06-22T07:59:00.000Z", "run-session-ops", "implement"],
  );
}

async function seedWorkspaceSnapshotEvidence(
  db: Awaited<ReturnType<typeof createTestPostgresDb>>,
  input: { resourceKey: string; status: string },
): Promise<void> {
  await upsertRuntimeResourcePg(db, {
    resourceType: "workspace_snapshot",
    resourceKey: input.resourceKey,
    runId: "run-session-ops",
    taskId: "implement",
    sessionId: "root-run-session-ops-implement-old",
    scope: "workspace",
    status: input.status,
    title: "Workspace snapshot evidence",
    payload: {
      schemaVersion: "southstar.workspace_snapshot.v1",
      provider: "git",
      repoRoot: "/tmp/southstar-session-ops",
      commitSha: "abc123",
    },
    summary: { provider: "git", commitSha: "abc123" },
  });
}

async function git(cwd: string, args: string[]): Promise<void> {
  await execFileAsync("git", ["-C", cwd, ...args]);
}
