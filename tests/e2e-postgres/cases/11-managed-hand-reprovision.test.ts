import test from "node:test";
import assert from "node:assert/strict";
import { createInitializedRealPostgresE2E } from "../postgres-real-harness.ts";
import type { HandBinding, HandProvider } from "../../../src/v2/hands/types.ts";
import { createPostgresSessionStore } from "../../../src/v2/session/postgres-session-store.ts";
import { createPostgresRecoveryController } from "../../../src/v2/session-recovery/postgres-controller.ts";
import { createWorkflowRunPg } from "../../../src/v2/stores/postgres-runtime-store.ts";

test("11 managed hand reprovision: real Postgres hand failure can provision a new hand", async () => {
  const harness = await createInitializedRealPostgresE2E();
  try {
    await createWorkflowRunPg(harness.db, {
      id: "real-managed-hand-reprovision",
      status: "running",
      domain: "software",
      goalPrompt: "hand reprovision",
      workflowManifestJson: JSON.stringify({
        schemaVersion: "southstar.v2",
        workflowId: "wf-managed-hand-reprovision",
        title: "Managed hand reprovision",
        goalPrompt: "hand reprovision",
        tasks: [],
        harnessDefinitions: [],
        evaluators: [],
        vaultPolicy: { leaseTtlSeconds: 60, mountMode: "env" },
        mcpServers: [],
        mcpGrants: [],
        progressPolicy: { firstEventWithinSeconds: 30, minEventsPerLongTask: 1 },
        steeringPolicy: { enabled: true, acceptedSignals: [] },
        learningPolicy: { recordMemoryDeltas: true, recordWorkflowLearnings: true },
      }),
      executionProjectionJson: "{}",
      snapshotJson: "{}",
      runtimeContextJson: "{}",
      metricsJson: "{}",
    });

    const sessionStore = createPostgresSessionStore(harness.db);
    await sessionStore.emitEvent({ eventType: "session.created", actorType: "orchestrator", runId: "real-managed-hand-reprovision", sessionId: "session-real-hand", payload: {} });
    await sessionStore.emitEvent({ eventType: "hand.failed", actorType: "hand", runId: "real-managed-hand-reprovision", taskId: "task-1", sessionId: "session-real-hand", payload: { error: "workspace container exited" } });

    const controller = createPostgresRecoveryController({
      db: harness.db,
      sessionStore,
      handProvider: deterministicHandProvider("managed-hand-e2e"),
    });
    const result = await controller.recover({
      runId: "real-managed-hand-reprovision",
      taskId: "task-1",
      sessionId: "session-real-hand",
      strategy: "reprovision-hand",
      reason: "workspace container exited",
      contextPacketId: "ctx-real-hand",
      handName: "workspace",
    });

    assert.ok(result.handBindingId);
    const binding = await harness.db.maybeOne<{ resource_key: string; status: string }>(
      "select resource_key, status from southstar.runtime_resources where resource_type = 'hand_binding' and resource_key = $1",
      [result.handBindingId],
    );
    assert.equal(binding?.status, "provisioned");
  } finally {
    await harness.close();
  }
});

function deterministicHandProvider(providerId: string): HandProvider {
  return {
    providerId,
    async provision(input): Promise<HandBinding> {
      return {
        id: `hand-${input.runId}-${input.taskId}`,
        providerId,
        runId: input.runId,
        taskId: input.taskId,
        handName: input.handName,
        status: "provisioned",
        createdAt: new Date().toISOString(),
        payload: { recoveryKey: input.recoveryKey ?? null },
      };
    },
  };
}
