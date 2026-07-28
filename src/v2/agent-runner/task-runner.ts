import type { AgentHarness, HarnessRunResult } from "../harness/types.ts";
import { evaluateArtifactGate, type ArtifactEvidenceRequirement } from "./root-session.ts";
import type { ArtifactRepairContext } from "./root-session.ts";
import type { TaskEnvelopeV2 } from "./task-envelope.ts";
import {
  browserCliEvidenceFindings,
  browserEvidenceExecutionOwner,
  browserEvidenceExpectedKinds,
} from "../evaluators/browser-cli-evidence.ts";

export type TaskRunnerEvent = {
  eventType: string;
  actorType: string;
  sessionId?: string;
  payload: unknown;
};

export type TaskRunMetrics = {
  durationMs: number;
  toolCalls: number;
  retryCount: number;
  tokens: number;
  costMicrosUsd: number;
};

export type TaskRunResult = {
  runId: string;
  taskId: string;
  rootSessionId: string;
  ok: boolean;
  attempts: number;
  attemptId?: string;
  artifact: Record<string, unknown>;
  metrics: TaskRunMetrics;
  events: TaskRunnerEvent[];
  materializationRoot?: string;
};

export async function runTaskEnvelope(
  envelope: TaskEnvelopeV2,
  harness: AgentHarness,
  input: {
    requiredFields: string[];
    evidenceRequirements?: ArtifactEvidenceRequirement[];
    attemptId?: string;
  },
): Promise<TaskRunResult> {
  const startedAt = Date.now();
  const rootSessionId = envelope.session.sessionId;
  const taskId = envelope.taskId;
  const maxRepairAttempts = envelope.session.maxRepairAttempts ?? 1;
  const events: TaskRunnerEvent[] = [{
    eventType: "session.entry",
    actorType: "root-session",
    sessionId: rootSessionId,
    payload: {
      rootSessionId,
      taskId,
      memoryItemCount: envelope.contextPacket.selectedMemories.length,
    },
  }, {
    eventType: "task.started",
    actorType: "root-session",
    sessionId: rootSessionId,
    payload: { taskId, harnessId: harness.id },
  }];
  const metrics = emptyMetrics();
  let repairInstruction: string | undefined;
  let latestArtifact: Record<string, unknown> = {};

  for (let attempt = 1; attempt <= maxRepairAttempts; attempt++) {
    const harnessResult = await harness.run({ envelope, attempt, repairInstruction });
    addMetrics(metrics, harnessResult.metrics);
    latestArtifact = harnessResult.artifact;
    for (const message of harnessResult.progress) {
      events.push({
        eventType: "progress.commentary",
        actorType: "subagent",
        sessionId: rootSessionId,
        payload: { message, attempt },
      });
    }
    events.push({
      eventType: "artifact.created",
      actorType: "subagent",
      sessionId: rootSessionId,
      payload: { attempt, artifact: latestArtifact },
    });
    const gate = evaluateArtifactGate({
      artifact: latestArtifact,
      requiredFields: input.requiredFields,
      evidenceRequirements: input.evidenceRequirements,
      blockingFindings: browserEvidenceExecutionOwner({
        taskId: envelope.taskId,
        context: envelope.contextPacket.goalRequirementContext,
        pipeline: envelope.evaluatorPipeline,
      })
        ? browserCliEvidenceFindings({
          artifact: latestArtifact,
          expectedEvidenceKinds: browserEvidenceExpectedKinds({
            taskId: envelope.taskId,
            context: envelope.contextPacket.goalRequirementContext,
            pipeline: envelope.evaluatorPipeline,
          }),
        })
        : [],
      attempt,
      maxRepairAttempts,
      repairContext: repairContextFromEnvelope(envelope),
    });
    events.push({
      eventType: "evaluator.completed",
      actorType: "evaluator",
      sessionId: rootSessionId,
      payload: { ok: gate.ok, missingFields: gate.missingFields, attempt },
    });
    if (gate.ok) {
      latestArtifact = gate.normalizedArtifact;
      events.push({
        eventType: "subagent.completed",
        actorType: "subagent",
        sessionId: rootSessionId,
        payload: { subagentIds: [envelope.agentProfile.id], attempt },
      });
      return {
        runId: envelope.runId,
        taskId,
        rootSessionId,
        ok: true,
        attempts: attempt,
        artifact: latestArtifact,
        metrics: finalizeRuntimeMetrics(metrics, envelope, startedAt),
        events,
      };
    }
    if (gate.decision === "repair") {
      repairInstruction = gate.repairInstruction;
      events.push({
        eventType: "repair.requested",
        actorType: "root-session",
        sessionId: rootSessionId,
        payload: { attempt, missingFields: gate.missingFields, repairInstruction },
      });
    }
  }

  return {
    runId: envelope.runId,
    taskId,
    rootSessionId,
    ok: false,
    attempts: maxRepairAttempts,
    artifact: latestArtifact,
    metrics: finalizeRuntimeMetrics(metrics, envelope, startedAt),
    events,
  };
}

function emptyMetrics(): TaskRunMetrics {
  return { durationMs: 0, toolCalls: 0, retryCount: 0, tokens: 0, costMicrosUsd: 0 };
}

function addMetrics(target: TaskRunMetrics, next: HarnessRunResult["metrics"]): void {
  if (!next) return;
  target.durationMs += numberValue(next.durationMs);
  target.toolCalls += numberValue(next.toolCalls);
  target.retryCount += numberValue(next.retryCount);
  target.tokens += numberValue(next.tokens);
  target.costMicrosUsd += numberValue(next.costMicrosUsd);
}

function finalizeRuntimeMetrics(metrics: TaskRunMetrics, _envelope: TaskEnvelopeV2, startedAt: number): TaskRunMetrics {
  const finalized = { ...metrics };
  finalized.durationMs = Math.max(finalized.durationMs, Date.now() - startedAt, 1);
  return finalized;
}

function repairContextFromEnvelope(envelope: TaskEnvelopeV2): ArtifactRepairContext | undefined {
  const contract = envelope.artifactContracts[0];
  if (!contract) return undefined;

  const specialized = [...envelope.skills]
    .reverse()
    .find((skill) => skill.fieldGuidance && Object.keys(skill.fieldGuidance).length > 0);
  if (!specialized?.fieldGuidance) return undefined;

  return {
    contractId: contract.id,
    fieldGuidance: specialized.fieldGuidance,
    repairGuidance: specialized.repairGuidance,
  };
}

function numberValue(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
