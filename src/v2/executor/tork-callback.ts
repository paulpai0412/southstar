import type { HostObservationV1 } from "../agent-runner/host-observation.ts";
import type { TaskResultSubmission } from "../agent-runner/task-result-contract.ts";
import type { TaskRunMetrics, TaskRunnerEvent } from "../agent-runner/task-runner.ts";

/**
 * The callback is a host/runtime envelope, not an LLM response.
 *
 * `submission` is the only worker-produced result. `artifact` is the
 * deterministic projection produced by the runner from that submission and
 * is retained here because the Postgres evaluator/read-model seams consume
 * the canonical artifact payload. It is never accepted directly from prose.
 */
export type TaskRunCallbackResult = {
  runId: string;
  taskId: string;
  rootSessionId: string;
  ok: boolean;
  attempts: number;
  attemptId?: string;
  submission: TaskResultSubmission;
  observations: HostObservationV1[];
  artifact: Record<string, unknown>;
  metrics: Partial<TaskRunMetrics>;
  events: TaskRunnerEvent[];
  materializationRoot?: string;
};
