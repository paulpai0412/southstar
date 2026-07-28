import type { SkillFieldGuidance, SkillRepairGuidance } from "../design-library/types.ts";

export type ArtifactRepairContext = {
  contractId: string;
  fieldGuidance: Record<string, SkillFieldGuidance>;
  repairGuidance?: SkillRepairGuidance;
};

export type ArtifactGateInput = {
  artifact: Record<string, unknown>;
  requiredFields: string[];
  attempt: number;
  maxRepairAttempts: number;
  repairContext?: ArtifactRepairContext;
  evidenceRequirements?: ArtifactEvidenceRequirement[];
  blockingFindings?: string[];
};

/**
 * Host-owned evidence requirements for a verifier artifact.  The worker must
 * return the evidence records and cite their ids; the runner never invents a
 * reference for a missing record.
 */
export type ArtifactEvidenceRequirement = {
  criterionId: string;
  expectedEvidenceKinds: string[];
};

export type ArtifactGateResult = {
  ok: boolean;
  missingFields: string[];
  decision: "pass" | "repair" | "fail";
  repairInstruction?: string;
  normalizedArtifact: Record<string, unknown>;
};

export function evaluateArtifactGate(input: ArtifactGateInput): ArtifactGateResult {
  const normalizedArtifact = input.artifact;
  const missingFields = [
    ...input.requiredFields.filter((field) => !hasRequiredField(normalizedArtifact, field)),
    ...evidenceRequirementErrors(normalizedArtifact, input.evidenceRequirements ?? []),
    ...(input.blockingFindings ?? []),
  ];
  if (missingFields.length === 0) {
    return { ok: true, missingFields: [], decision: "pass", normalizedArtifact };
  }
  if (input.attempt >= input.maxRepairAttempts) {
    return { ok: false, missingFields, decision: "fail", normalizedArtifact };
  }
  return {
    ok: false,
    missingFields,
    decision: "repair",
    repairInstruction: buildRepairInstruction({
      missingFields,
      attempt: input.attempt + 1,
      maxAttempts: input.maxRepairAttempts,
      repairContext: input.repairContext,
    }),
    normalizedArtifact,
  };
}

function evidenceRequirementErrors(
  artifact: Record<string, unknown>,
  requirements: ArtifactEvidenceRequirement[],
): string[] {
  if (requirements.length === 0) return [];

  const records = Array.isArray(artifact.evidenceRecords)
    ? artifact.evidenceRecords.filter(isRecord)
    : [];
  const errors: string[] = [];
  if (!Array.isArray(artifact.evidenceRecords) || records.length !== artifact.evidenceRecords.length || records.length === 0) {
    errors.push("evidenceRecords");
  }

  const recordsById = new Map<string, Record<string, unknown>>();
  for (const [index, record] of records.entries()) {
    const id = nonEmptyString(record.id);
    const kind = nonEmptyString(record.evidenceKind);
    if (!id) errors.push(`evidenceRecords[${index}].id`);
    if (!kind) errors.push(`evidenceRecords[${index}].evidenceKind`);
    if (id && recordsById.has(id)) errors.push(`evidenceRecords[${index}].id(duplicate:${id})`);
    if (id && kind && !recordsById.has(id)) recordsById.set(id, record);
  }

  const criteriaResults = Array.isArray(artifact.criteriaResults)
    ? artifact.criteriaResults.filter(isRecord)
    : [];
  for (const requirement of requirements) {
    const criterion = criteriaResults.find((item) => item.criterionId === requirement.criterionId);
    if (!criterion) {
      errors.push(`criteriaResults[${requirement.criterionId}]`);
      continue;
    }
    const refs = Array.isArray(criterion.evidenceRefs)
      ? criterion.evidenceRefs.filter((ref): ref is string => typeof ref === "string" && ref.length > 0)
      : [];
    if (!Array.isArray(criterion.evidenceRefs) || refs.length === 0) {
      errors.push(`criteriaResults[${requirement.criterionId}].evidenceRefs`);
      continue;
    }
    for (const kind of new Set(requirement.expectedEvidenceKinds)) {
      if (!refs.some((ref) => recordsById.get(ref)?.evidenceKind === kind)) {
        errors.push(`criteriaResults[${requirement.criterionId}].evidenceRefs(${kind})`);
      }
    }
  }
  return [...new Set(errors)];
}

/**
 * Required-field contracts may describe repeated evidence records with paths
 * such as `evidenceItems[].kind`. Validate the path against every item instead
 * of treating the bracketed path as a literal object key.
 */
function hasRequiredField(value: unknown, field: string): boolean {
  const segments = field.split(".").filter(Boolean);
  if (segments.length === 0) return false;
  return hasRequiredFieldAt(value, segments, 0);
}

function hasRequiredFieldAt(value: unknown, segments: string[], index: number): boolean {
  if (index >= segments.length) return hasValue(value);
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;

  const segment = segments[index]!;
  const repeated = segment.endsWith("[]");
  const key = repeated ? segment.slice(0, -2) : segment;
  const child = (value as Record<string, unknown>)[key];
  if (repeated) {
    if (!Array.isArray(child) || child.length === 0) return false;
    return child.every((item) => hasRequiredFieldAt(item, segments, index + 1));
  }
  if (index === segments.length - 1) return hasValue(child);
  return hasRequiredFieldAt(child, segments, index + 1);
}

function buildRepairInstruction(input: {
  missingFields: string[];
  attempt: number;
  maxAttempts: number;
  repairContext?: ArtifactRepairContext;
}): string {
  const genericRepairInstruction = [
    `Artifact is missing required fields: ${input.missingFields.join(", ")}.`,
    "Re-read your skill instructions, regenerate the complete artifact, and self-validate before submitting.",
  ].join(" ");

  const repairGuidance = input.repairContext?.repairGuidance;
  if (!repairGuidance) return genericRepairInstruction;

  const fieldInstructions = input.missingFields
    .map((field) => {
      const guidance = input.repairContext?.fieldGuidance[field];
      if (!guidance) return `- ${field} -> check artifact contract and skill instructions`;
      return repairGuidance.fieldReferenceFormat
        .replaceAll("{field}", field)
        .replaceAll("{sectionId}", guidance.sectionId)
        .replaceAll("{description}", guidance.description);
    })
    .join("\n");

  return repairGuidance.template
    .replaceAll("{attempt}", String(input.attempt))
    .replaceAll("{maxAttempts}", String(input.maxAttempts))
    .replaceAll("{missingFieldsList}", input.missingFields.join(", "))
    .replaceAll("{fieldInstructions}", fieldInstructions);
}

function hasValue(value: unknown): boolean {
  return value !== undefined && value !== null && value !== "";
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
