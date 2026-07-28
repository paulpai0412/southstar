import type { EvidencePacket, ValidatorResult } from "./types.ts";
import { VALIDATOR_RESULT_SCHEMA_VERSION } from "./types.ts";

export function evidenceValidatorResult(input: {
  runId: string;
  taskId: string;
  artifactRef: string;
  contractRef: string;
  evidence: EvidencePacket;
  now?: string;
}): ValidatorResult {
  const missingMessages = input.evidence.completeness.missingKinds.map((kind) => ({
    severity: "error" as const,
    path: `evidence.${kind}`,
    text: `Missing required ${kind} evidence`,
  }));
  const invalidMessages = input.evidence.evidenceItems
    .filter((item) => item.status === "invalid" || item.status === "stale")
    .map((item) => ({
      severity: "error" as const,
      path: `evidence.${item.kind}`,
      text: `Invalid ${item.kind} evidence: ${item.summary}`,
    }));
  const messages = [...missingMessages, ...invalidMessages];
  return {
    schemaVersion: VALIDATOR_RESULT_SCHEMA_VERSION,
    id: `validator:${input.evidence.id}`,
    runId: input.runId,
    taskId: input.taskId,
    artifactRef: input.artifactRef,
    validatorRef: `${input.contractRef}:evidence`,
    validatorType: "custom",
    verdict: messages.length === 0 ? "passed" : "failed",
    blocking: true,
    checkedContractRefs: [input.contractRef],
    checkedEvidenceRefs: [input.evidence.id],
    messages,
    repairHint: messages.length === 0
      ? undefined
      : "Provide required evidence from persisted host observations.",
    createdAt: input.now ?? new Date().toISOString(),
  };
}
