import type { TaskEnvelopeV2 } from "../agent-runner/task-envelope.ts";
import type { HostObservationV1 } from "../agent-runner/host-observation.ts";
import type { TaskResultSubmission } from "../agent-runner/task-result-contract.ts";

export type HarnessRunInput = {
  envelope: TaskEnvelopeV2;
  attempt: number;
  attemptId: string;
  repairInstruction?: string;
};

/**
 * The harness reached its model terminal event without the host-owned result
 * tool call. This is a bounded contract-repair condition, not a successful
 * task result and must never be converted into synthetic evidence.
 */
export class TaskResultSubmissionRequiredError extends Error {
  readonly code = "task_result_submission_required";

  constructor(message: string) {
    super(message);
    this.name = "TaskResultSubmissionRequiredError";
  }
}

export type HarnessRunResult = {
  submission: TaskResultSubmission;
  progress: string[];
  observations: HostObservationV1[];
  metrics?: {
    durationMs?: number;
    toolCalls?: number;
    retryCount?: number;
    tokens?: number;
    costMicrosUsd?: number;
  };
};

export type AgentHarness = {
  id: string;
  run(input: HarnessRunInput): Promise<HarnessRunResult>;
};
