import { createHash } from "node:crypto";
import type { AvailableEvidenceRef } from "../agent-runner/task-result-contract.ts";
import {
  EVIDENCE_PACKET_SCHEMA_VERSION,
  type EvidencePacket,
  type EvidencePacketLineage,
} from "./types.ts";

export type BuildEvidencePacketInput = {
  runId: string;
  evaluatorTaskId: string;
  evaluatorAttemptId: string;
  evaluatorArtifactRef: string;
  requiredArtifactContractRefs: string[];
  requiredObservationSchemaRefs: string[];
  availableEvidenceRefs: AvailableEvidenceRef[];
  citedEvidenceRefs: string[];
  lineage?: EvidencePacketLineage;
};

/**
 * Builds the only runtime evidence shape accepted by the evaluator.
 *
 * The host supplies the available refs and their frozen contract/schema refs.
 * A worker payload is never inspected for evidence claims here.
 */
export function buildEvidencePacket(input: BuildEvidencePacketInput): EvidencePacket {
  const requiredArtifactContractRefs = unique(input.requiredArtifactContractRefs);
  const requiredObservationSchemaRefs = unique(input.requiredObservationSchemaRefs);
  const available = uniqueEvidenceRefs(input.availableEvidenceRefs);
  const cited = new Set(input.citedEvidenceRefs);
  const refs = available.filter((ref) => cited.has(ref.ref));
  const missingSchemaRefs = [
    ...requiredArtifactContractRefs
      .filter((contractRef) => !refs.some((ref) => ref.refType === "artifact" && ref.contractRef === contractRef))
      .map((contractRef) => `artifact:${contractRef}`),
    ...requiredObservationSchemaRefs
      .filter((schemaRef) => !refs.some((ref) => ref.refType === "observation" && ref.schemaRef === schemaRef))
      .map((schemaRef) => `observation:${schemaRef}`),
  ];
  const requiredCount = requiredArtifactContractRefs.length + requiredObservationSchemaRefs.length;
  const id = `evidence-${input.runId}-${input.evaluatorTaskId}-${shortHash(JSON.stringify({
    evaluatorArtifactRef: input.evaluatorArtifactRef,
    requiredArtifactContractRefs,
    requiredObservationSchemaRefs,
    citedEvidenceRefs: unique(input.citedEvidenceRefs),
    lineage: input.lineage,
  }))}`;
  return {
    schemaVersion: EVIDENCE_PACKET_SCHEMA_VERSION,
    id,
    runId: input.runId,
    evaluatorTaskId: input.evaluatorTaskId,
    evaluatorAttemptId: input.evaluatorAttemptId,
    evaluatorArtifactRef: input.evaluatorArtifactRef,
    ...(input.lineage ? { lineage: input.lineage } : {}),
    refs,
    requiredArtifactContractRefs,
    requiredObservationSchemaRefs,
    missingSchemaRefs,
    completeness: {
      requiredCount,
      presentCount: requiredCount - missingSchemaRefs.length,
      missingSchemaRefs,
    },
  };
}

function uniqueEvidenceRefs(refs: AvailableEvidenceRef[]): AvailableEvidenceRef[] {
  const byKey = new Map<string, AvailableEvidenceRef>();
  for (const ref of refs) {
    if (ref.status !== "accepted") continue;
    const key = `${ref.ref}\u0000${ref.refType}\u0000${ref.contractRef ?? ref.schemaRef ?? ""}`;
    byKey.set(key, ref);
  }
  return [...byKey.values()].sort((left, right) => (
    left.ref.localeCompare(right.ref)
      || left.refType.localeCompare(right.refType)
      || (left.contractRef ?? left.schemaRef ?? "").localeCompare(right.contractRef ?? right.schemaRef ?? "")
  ));
}

function unique(values: string[]): string[] {
  return [...new Set(values)].sort();
}

function shortHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}
