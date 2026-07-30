import { contentHashForPayload } from "../design-library/canonical-json.ts";

export const HOST_OBSERVATION_SCHEMA_REF = "southstar.observation.tool_execution.v1" as const;

export type HostObservationV1 = {
  schemaVersion: "southstar.host_observation.v1";
  ref: string;
  schemaRef: string;
  runId: string;
  taskId: string;
  attemptId: string;
  sourceEventRef: string;
  attestor: {
    kind: "harness" | "workspace" | "approval" | "policy" | "artifact-store";
    adapterId: string;
  };
  status: "succeeded" | "failed";
  payload: Record<string, unknown>;
  payloadHash: string;
  capturedAt: string;
};

export type ToolExecutionObservationInput = {
  runId: string;
  taskId: string;
  attemptId: string;
  sourceEventRef: string;
  toolName: string;
  input: unknown;
  result: unknown;
  status: "succeeded" | "failed";
  capturedAt?: string;
  adapterId: string;
};

export function captureToolObservation(input: ToolExecutionObservationInput): HostObservationV1 {
  if (!input.runId || !input.taskId || !input.attemptId || !input.sourceEventRef || !input.toolName || !input.adapterId) {
    throw new Error("host observation identity and adapter are required");
  }
  const payload = {
    toolName: input.toolName,
    input: input.input,
    result: input.result,
  };
  const payloadHash = contentHashForPayload(payload);
  const ref = `observation:${input.runId}:${input.taskId}:${input.attemptId}:${input.sourceEventRef}`;
  return {
    schemaVersion: "southstar.host_observation.v1",
    ref,
    schemaRef: HOST_OBSERVATION_SCHEMA_REF,
    runId: input.runId,
    taskId: input.taskId,
    attemptId: input.attemptId,
    sourceEventRef: input.sourceEventRef,
    attestor: { kind: "harness", adapterId: input.adapterId },
    status: input.status,
    payload,
    payloadHash,
    capturedAt: input.capturedAt ?? new Date().toISOString(),
  };
}

export function assertHostObservation(value: unknown): HostObservationV1 {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("host observation must be an object");
  const observation = value as Partial<HostObservationV1>;
  if (observation.schemaVersion !== "southstar.host_observation.v1") throw new Error("unsupported host observation schema");
  if (observation.schemaRef !== HOST_OBSERVATION_SCHEMA_REF) throw new Error("unsupported host observation schema ref");
  if (!observation.ref || !observation.runId || !observation.taskId || !observation.attemptId || !observation.sourceEventRef) {
    throw new Error("host observation identity is incomplete");
  }
  if (!observation.payload || typeof observation.payload !== "object" || Array.isArray(observation.payload)) {
    throw new Error("host observation payload must be an object");
  }
  if (!observation.attestor || typeof observation.attestor !== "object" || Array.isArray(observation.attestor)) {
    throw new Error("host observation attestor is required");
  }
  const attestor = observation.attestor as Partial<HostObservationV1["attestor"]>;
  if (attestor.kind !== "harness" && attestor.kind !== "workspace" && attestor.kind !== "approval" && attestor.kind !== "policy" && attestor.kind !== "artifact-store") {
    throw new Error("host observation attestor kind is invalid");
  }
  if (typeof attestor.adapterId !== "string" || attestor.adapterId.length === 0) {
    throw new Error("host observation attestor adapter is required");
  }
  if (observation.status !== "succeeded" && observation.status !== "failed") throw new Error("host observation status is invalid");
  if (typeof observation.capturedAt !== "string" || observation.capturedAt.length === 0) {
    throw new Error("host observation capturedAt is required");
  }
  const expectedHash = contentHashForPayload(observation.payload);
  if (observation.payloadHash !== expectedHash) throw new Error(`host observation payload hash mismatch for ${observation.ref}`);
  return observation as HostObservationV1;
}
