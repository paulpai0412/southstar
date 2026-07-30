import { TaskResultSubmissionRequiredError, type AgentHarness, type HarnessRunResult } from "../harness/types.ts";
import type { TaskEnvelopeV2 } from "./task-envelope.ts";
import { assertJsonSchemaValue } from "../design-library/json-schema.ts";
import type { HostObservationV1 } from "./host-observation.ts";
import type { TaskResultSubmission } from "./task-result-contract.ts";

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
  submission: TaskResultSubmission;
  observations: HostObservationV1[];
  metrics: TaskRunMetrics;
  events: TaskRunnerEvent[];
  materializationRoot?: string;
};

export async function runTaskEnvelope(
  envelope: TaskEnvelopeV2,
  harness: AgentHarness,
  input: {
    attemptId: string;
  },
): Promise<TaskRunResult> {
  const startedAt = Date.now();
  const rootSessionId = envelope.session.sessionId;
  const taskId = envelope.taskId;
  const maxRepairAttempts = envelope.session.maxRepairAttempts;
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
  let latestSubmission: TaskResultSubmission | undefined;
  let latestObservations: HostObservationV1[] = [];

  for (let attempt = 1; attempt <= maxRepairAttempts; attempt++) {
    let harnessResult: HarnessRunResult;
    try {
      harnessResult = await harness.run({ envelope, attempt, attemptId: input.attemptId, repairInstruction });
    } catch (error) {
      if (!(error instanceof TaskResultSubmissionRequiredError)) throw error;
      const contractError = error.message;
      events.push({
        eventType: "artifact.created",
        actorType: "subagent",
        sessionId: rootSessionId,
        payload: { attempt, contractError },
      });
      events.push({
        eventType: "evaluator.completed",
        actorType: "evaluator",
        sessionId: rootSessionId,
        payload: { ok: false, contractError, attempt },
      });
      if (attempt >= maxRepairAttempts) {
        throw new Error(`task ${envelope.taskId} did not produce a submission satisfying the frozen result contract after ${maxRepairAttempts} attempts: ${contractError}`);
      }
      repairInstruction = `The previous model turn ended without calling submit_task_result. ${contractError} Call the host tool exactly once as the final action and satisfy the frozen task result schema.`;
      events.push({
        eventType: "repair.requested",
        actorType: "root-session",
        sessionId: rootSessionId,
        payload: { attempt, contractError, repairInstruction },
      });
      continue;
    }
    addMetrics(metrics, harnessResult.metrics);
    latestSubmission = harnessResult.submission;
    latestObservations = harnessResult.observations;
    const contractError = validateTaskSubmission(envelope, harnessResult.submission);
    const artifact = contractError ? undefined : artifactFromSubmission(envelope, harnessResult.submission);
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
      payload: {
        attempt,
        ...(contractError ? { contractError } : { artifact }),
      },
    });
    events.push({
      eventType: "evaluator.completed",
      actorType: "evaluator",
      sessionId: rootSessionId,
      payload: { ok: !contractError, ...(contractError ? { contractError } : {}), attempt },
    });
    if (!contractError) {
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
        artifact: artifact!,
        submission: latestSubmission!,
        observations: latestObservations,
        metrics: finalizeRuntimeMetrics(metrics, envelope, startedAt),
        events,
      };
    }
    if (attempt < maxRepairAttempts) {
      repairInstruction = `Submit a result that satisfies the frozen task result schema: ${contractError}`;
      events.push({
        eventType: "repair.requested",
        actorType: "root-session",
        sessionId: rootSessionId,
        payload: { attempt, contractError, repairInstruction },
      });
    }
  }

  throw new Error(`task ${envelope.taskId} did not produce a submission satisfying the frozen result contract after ${maxRepairAttempts} attempts`);
}

function validateTaskSubmission(envelope: TaskEnvelopeV2, submission: TaskResultSubmission): string | undefined {
  const contract = envelope.resultContract;
  try {
    assertJsonSchemaValue(contract.submissionSchema, submission, `task ${envelope.taskId} submission`);
    for (const decision of submission.decisions) {
      if (decision.verdict === "passed" && decision.evidenceRefs.length === 0) {
        throw new Error(`passed decision ${decision.bindingId} requires at least one evidence ref`);
      }
    }
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function artifactFromSubmission(envelope: TaskEnvelopeV2, submission: TaskResultSubmission): Record<string, unknown> {
  const outputBinding = envelope.resultContract.outputBinding;
  if (outputBinding) {
    if (!submission.output) throw new Error(`task ${envelope.taskId} submission is missing output`);
    return submission.output.payload;
  }
  return {
    contractHash: envelope.resultContract.contractHash,
    decisions: submission.decisions,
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

function numberValue(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
