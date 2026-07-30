import type {
  LibraryImportCandidate,
  LibraryImportCandidateKind,
  LibraryVerificationProcedure,
  VerificationParameterSpec,
  VerificationParameterType,
} from "./library-candidate-extractor.ts";
import type { RoleDefinition } from "../runtime-types.ts";
import { unsupportedPiRuntimeToolNames } from "../../harness/pi-runtime-tools.ts";
import { assertJsonSchema } from "../json-schema.ts";

export const LIBRARY_VERIFICATION_MODES = [
  "deterministic",
  "browser_interaction",
  "semantic_review",
  "human_approval",
] as const;

export const REQUIREMENT_EVALUATOR_RESULT_SCHEMA_REF = "southstar.requirement_evaluator_result.v2" as const;

const VERIFICATION_MODES = new Set<string>(LIBRARY_VERIFICATION_MODES);

export const LIBRARY_IMPORT_CANDIDATE_COMMON_FIELDS = [
  "objectKey", "kind", "title", "scope", "domain", "displayDomain", "classificationReason", "sourcePath",
  "selectedByDefault", "confidence", "description",
] as const;

const LIBRARY_FILE_CONTRACT_COMMON_FIELDS = [
  "objectKey", "kind", "title", "scope", "description", "semanticTags",
] as const;

export type LibraryContractSchemaSurface = "import_candidate" | "library_file";

export const LIBRARY_IMPORT_CANDIDATE_KIND_FIELDS: Record<LibraryImportCandidateKind, readonly string[]> = {
  agent: ["runtimeRole"],
  skill: [],
  mcp: [],
  tool: ["runtimeToolNames", "observationSchemaRefs"],
  domain: ["aliases"],
  capability: ["requiredOperations"],
  artifact: [
    "artifactType", "mediaTypes", "schemaRef", "payloadSchema",
    "provenanceRequirements", "semanticTags",
  ],
  evaluator: [
    "validatesArtifactRefs", "requiredInputs", "verificationModes", "verificationProcedures",
    "evaluators", "independencePolicy", "resultSchemaRef", "failureClassifications", "semanticTags",
  ],
};

export function assertLibraryImportCandidateExactKeys(
  record: Record<string, unknown>,
  kind: LibraryImportCandidateKind,
  objectKey: string,
  surface: LibraryContractSchemaSurface = "import_candidate",
): void {
  const commonFields = surface === "library_file"
    ? LIBRARY_FILE_CONTRACT_COMMON_FIELDS
    : LIBRARY_IMPORT_CANDIDATE_COMMON_FIELDS;
  const allowed = new Set([...commonFields, ...LIBRARY_IMPORT_CANDIDATE_KIND_FIELDS[kind]]);
  const unsupported = Object.keys(record).filter((key) => !allowed.has(key));
  if (unsupported.length > 0) {
    throw new Error(`library import ${kind} candidate ${objectKey} contains unsupported fields: ${unsupported.join(", ")}`);
  }
}

export function normalizeLibraryImportCandidateKindFields(
  record: Record<string, unknown>,
  kind: LibraryImportCandidateKind,
  objectKey: string,
  options: { surface?: LibraryContractSchemaSurface } = {},
): Partial<LibraryImportCandidate> {
  assertLibraryImportCandidateExactKeys(record, kind, objectKey, options.surface);
  const description = optionalNonEmptyString(record.description, `candidates.${objectKey}.description`);
  if (kind === "agent") {
    return {
      ...(description ? { description } : {}),
      runtimeRole: normalizeRuntimeRole(record.runtimeRole, `candidates.${objectKey}.runtimeRole`),
    };
  }
  if (kind === "skill" || kind === "mcp") {
    return description ? { description } : {};
  }
  if (kind === "tool") {
    const runtimeToolNames = strictStringArray(record.runtimeToolNames, `candidates.${objectKey}.runtimeToolNames`);
    const observationSchemaRefs = strictStringArray(record.observationSchemaRefs, `candidates.${objectKey}.observationSchemaRefs`);
    const unsupportedRuntimeToolNames = unsupportedPiRuntimeToolNames(runtimeToolNames);
    if (unsupportedRuntimeToolNames.length > 0) {
      throw new Error(`library import tool ${objectKey} has unsupported Pi runtimeToolNames: ${unsupportedRuntimeToolNames.join(", ")}`);
    }
    return {
      ...(description ? { description } : {}),
      runtimeToolNames,
      observationSchemaRefs,
    };
  }
  if (kind === "domain") {
    return {
      ...(description ? { description } : {}),
      ...(record.aliases === undefined ? {} : { aliases: strictStringArray(record.aliases, `candidates.${objectKey}.aliases`) }),
    };
  }
  if (kind === "capability") {
    return {
      description: requiredNonEmptyString(record.description, `candidates.${objectKey}.description`),
      requiredOperations: strictStringArray(record.requiredOperations, `candidates.${objectKey}.requiredOperations`),
    };
  }
  if (kind === "artifact") {
    const semanticTags = optionalStringArray(record.semanticTags, `candidates.${objectKey}.semanticTags`);
    const payloadSchema = assertJsonSchema(record.payloadSchema, `candidates.${objectKey}.payloadSchema`);
    return {
      ...(description ? { description } : {}),
      ...(semanticTags ? { semanticTags } : {}),
      artifactType: requiredNonEmptyString(record.artifactType, `candidates.${objectKey}.artifactType`),
      mediaTypes: strictStringArray(record.mediaTypes, `candidates.${objectKey}.mediaTypes`),
      schemaRef: requiredNonEmptyString(record.schemaRef, `candidates.${objectKey}.schemaRef`),
      payloadSchema,
      provenanceRequirements: strictStringArray(record.provenanceRequirements, `candidates.${objectKey}.provenanceRequirements`),
    };
  }

  const verificationModes = strictVerificationModes(record.verificationModes, `candidates.${objectKey}.verificationModes`);
  const semanticTags = optionalStringArray(record.semanticTags, `candidates.${objectKey}.semanticTags`);
  const procedures = normalizeVerificationProcedures(record.verificationProcedures, objectKey, verificationModes);
  const evaluators = record.evaluators === undefined
    ? undefined
    : normalizeEvaluatorSteps(record.evaluators, objectKey);
  const validatesArtifactRefs = strictStringArray(record.validatesArtifactRefs, `candidates.${objectKey}.validatesArtifactRefs`);
  if (validatesArtifactRefs.some((ref) => !ref.startsWith("artifact."))) {
    throw new Error(`library import evaluator ${objectKey} has invalid validatesArtifactRefs`);
  }
  const resultSchemaRef = requiredNonEmptyString(record.resultSchemaRef, `candidates.${objectKey}.resultSchemaRef`);
  if (resultSchemaRef !== REQUIREMENT_EVALUATOR_RESULT_SCHEMA_REF) {
    throw new Error(`library import evaluator ${objectKey} resultSchemaRef must be ${REQUIREMENT_EVALUATOR_RESULT_SCHEMA_REF}`);
  }
  if (record.independencePolicy !== "independent") {
    throw new Error(`library import evaluator ${objectKey} independencePolicy must be independent`);
  }
  return {
    ...(description ? { description } : {}),
    ...(semanticTags ? { semanticTags } : {}),
    validatesArtifactRefs,
    requiredInputs: strictStringArray(record.requiredInputs, `candidates.${objectKey}.requiredInputs`),
    verificationModes,
    verificationProcedures: procedures,
    ...(evaluators ? { evaluators } : {}),
    independencePolicy: "independent",
    resultSchemaRef: REQUIREMENT_EVALUATOR_RESULT_SCHEMA_REF,
    failureClassifications: strictStringArray(record.failureClassifications, `candidates.${objectKey}.failureClassifications`),
  };
}

function normalizeRuntimeRole(value: unknown, label: string): RoleDefinition {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  const record = value as Record<string, unknown>;
  const unsupported = Object.keys(record).filter((key) => ![
    "id", "responsibility", "defaultAgentProfileRef", "allowedAgentProfileRefs",
    "artifactInputs", "artifactOutputs", "stopAuthority",
  ].includes(key));
  if (unsupported.length > 0) throw new Error(`${label} contains unsupported fields: ${unsupported.join(", ")}`);
  const stopAuthority = record.stopAuthority;
  if (stopAuthority !== "none" && stopAuthority !== "can-suggest" && stopAuthority !== "can-accept" && stopAuthority !== "can-reject") {
    throw new Error(`${label}.stopAuthority is unsupported`);
  }
  return {
    id: requiredNonEmptyString(record.id, `${label}.id`),
    responsibility: requiredNonEmptyString(record.responsibility, `${label}.responsibility`),
    defaultAgentProfileRef: requiredNonEmptyString(record.defaultAgentProfileRef, `${label}.defaultAgentProfileRef`),
    allowedAgentProfileRefs: nonEmptyOrEmptyStringArray(record.allowedAgentProfileRefs, `${label}.allowedAgentProfileRefs`),
    artifactInputs: nonEmptyOrEmptyStringArray(record.artifactInputs, `${label}.artifactInputs`),
    artifactOutputs: nonEmptyOrEmptyStringArray(record.artifactOutputs, `${label}.artifactOutputs`),
    stopAuthority,
  };
}

export function isRuntimeRoleDefinition(value: unknown): value is RoleDefinition {
  try {
    normalizeRuntimeRole(value, "runtimeRole");
    return true;
  } catch {
    return false;
  }
}

function nonEmptyOrEmptyStringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.trim().length === 0)) {
    throw new Error(`${label} must be an array of non-empty strings`);
  }
  return [...new Set(value as string[])];
}

function normalizeEvaluatorSteps(
  value: unknown,
  objectKey: string,
): NonNullable<LibraryImportCandidate["evaluators"]> {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`candidates.${objectKey}.evaluators must be a non-empty array`);
  }
  return value.map((raw, index) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`candidates.${objectKey}.evaluators.${index} must be an object`);
    }
    const step = raw as Record<string, unknown>;
    const id = requiredNonEmptyString(step.id, `candidates.${objectKey}.evaluators.${index}.id`);
    const kind = requiredNonEmptyString(step.kind, `candidates.${objectKey}.evaluators.${index}.kind`);
    if (!step.config || typeof step.config !== "object" || Array.isArray(step.config)) {
      throw new Error(`candidates.${objectKey}.evaluators.${index}.config must be an object`);
    }
    if (typeof step.required !== "boolean") {
      throw new Error(`candidates.${objectKey}.evaluators.${index}.required must be a boolean`);
    }
    return { id, kind, config: step.config as Record<string, unknown>, required: step.required };
  });
}

export function strictStringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.length === 0
    || value.some((item) => typeof item !== "string" || item.trim().length === 0)) {
    throw new Error(`${label} must be a non-empty array of non-empty strings`);
  }
  return [...new Set(value as string[])];
}

function stringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value)
    || value.some((item) => typeof item !== "string" || item.trim().length === 0)) {
    throw new Error(`${label} must be an array of non-empty strings`);
  }
  return [...new Set(value as string[])];
}

function strictVerificationModes(
  value: unknown,
  label: string,
): NonNullable<LibraryImportCandidate["verificationModes"]> {
  const values = strictStringArray(value, label);
  if (values.some((item) => !VERIFICATION_MODES.has(item))) throw new Error(`${label} contains unsupported verificationModes`);
  return values as NonNullable<LibraryImportCandidate["verificationModes"]>;
}

function normalizeVerificationProcedures(
  value: unknown,
  objectKey: string,
  verificationModes: NonNullable<LibraryImportCandidate["verificationModes"]>,
): NonNullable<LibraryImportCandidate["verificationProcedures"]> {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`candidates.${objectKey}.verificationProcedures must be a non-empty array`);
  }
  const seen = new Set<string>();
  return value.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`candidates.${objectKey}.verificationProcedures.${index} must be an object`);
    }
    const procedure = item as Record<string, unknown>;
    const unsupported = Object.keys(procedure).filter((key) => ![
      "id", "procedureVersionRef", "checkKind", "instruction", "acceptedArtifactContractRefs", "acceptedObservationSchemaRefs",
      "oracleRef", "oracleVersionRef", "parameterSchema",
    ].includes(key));
    if (unsupported.length > 0) {
      throw new Error(`candidates.${objectKey}.verificationProcedures.${index} contains unsupported fields: ${unsupported.join(", ")}`);
    }
    const id = requiredNonEmptyString(procedure.id, `candidates.${objectKey}.verificationProcedures.${index}.id`);
    if (seen.has(id)) throw new Error(`library import evaluator ${objectKey} has duplicate verification procedure id: ${id}`);
    seen.add(id);
    const checkKind = requiredNonEmptyString(procedure.checkKind, `candidates.${objectKey}.verificationProcedures.${index}.checkKind`);
    if (!verificationModes.includes(checkKind as never)) {
      throw new Error(`library import evaluator ${objectKey} procedure ${id} is not declared in verificationModes`);
    }
    const instruction = requiredNonEmptyString(procedure.instruction, `candidates.${objectKey}.verificationProcedures.${index}.instruction`);
    const acceptedArtifactContractRefs = strictStringArray(
      procedure.acceptedArtifactContractRefs,
      `candidates.${objectKey}.verificationProcedures.${index}.acceptedArtifactContractRefs`,
    );
    const acceptedObservationSchemaRefs = stringArray(
      procedure.acceptedObservationSchemaRefs,
      `candidates.${objectKey}.verificationProcedures.${index}.acceptedObservationSchemaRefs`,
    );
    const procedureVersionRef = optionalNonEmptyString(
      procedure.procedureVersionRef,
      `candidates.${objectKey}.verificationProcedures.${index}.procedureVersionRef`,
    );
    const oracleRef = optionalNonEmptyString(
      procedure.oracleRef,
      `candidates.${objectKey}.verificationProcedures.${index}.oracleRef`,
    );
    const oracleVersionRef = optionalNonEmptyString(
      procedure.oracleVersionRef,
      `candidates.${objectKey}.verificationProcedures.${index}.oracleVersionRef`,
    );
    if ((oracleRef === undefined) !== (oracleVersionRef === undefined)) {
      throw new Error(`candidates.${objectKey}.verificationProcedures.${index} must provide oracleRef and oracleVersionRef together`);
    }
    const parameterSchema = normalizeVerificationParameterSchema(
      procedure.parameterSchema,
      `candidates.${objectKey}.verificationProcedures.${index}.parameterSchema`,
    );
    return {
      id,
      checkKind: checkKind as NonNullable<LibraryImportCandidate["verificationProcedures"]>[number]["checkKind"],
      instruction,
      acceptedArtifactContractRefs,
      acceptedObservationSchemaRefs,
      ...(procedureVersionRef ? { procedureVersionRef } : {}),
      ...(oracleRef ? { oracleRef, oracleVersionRef: oracleVersionRef! } : {}),
      ...(parameterSchema ? { parameterSchema } : {}),
    } satisfies LibraryVerificationProcedure;
  });
}

function normalizeVerificationParameterSchema(
  value: unknown,
  label: string,
): Record<string, VerificationParameterSpec> | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  const result: Record<string, VerificationParameterSpec> = {};
  for (const [name, rawSpec] of Object.entries(value as Record<string, unknown>)) {
    if (!name.trim()) throw new Error(`${label} contains an empty parameter name`);
    if (!rawSpec || typeof rawSpec !== "object" || Array.isArray(rawSpec)) {
      throw new Error(`${label}.${name} must be an object`);
    }
    const spec = rawSpec as Record<string, unknown>;
    const unsupported = Object.keys(spec).filter((key) => !["type", "required"].includes(key));
    if (unsupported.length > 0) throw new Error(`${label}.${name} contains unsupported fields: ${unsupported.join(", ")}`);
    const type = spec.type;
    if (!isVerificationParameterType(type)) throw new Error(`${label}.${name}.type is unsupported`);
    if (spec.required !== undefined && typeof spec.required !== "boolean") {
      throw new Error(`${label}.${name}.required must be a boolean`);
    }
    result[name] = {
      type,
      ...(spec.required === undefined ? {} : { required: spec.required }),
    };
  }
  if (Object.keys(result).length === 0) throw new Error(`${label} must contain at least one parameter`);
  return result;
}

function isVerificationParameterType(value: unknown): value is VerificationParameterType {
  return value === "string" || value === "number" || value === "boolean"
    || value === "string[]" || value === "object";
}

function requiredNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) throw new Error(`${label} must be a non-empty string`);
  return value;
}

function optionalNonEmptyString(value: unknown, label: string): string | undefined {
  return value === undefined ? undefined : requiredNonEmptyString(value, label);
}

function optionalStringArray(value: unknown, label: string): string[] | undefined {
  return value === undefined ? undefined : strictStringArray(value, label);
}
