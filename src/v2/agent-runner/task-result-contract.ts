import { contentHashForPayload } from "../design-library/canonical-json.ts";
import { assertJsonSchema, assertJsonSchemaValue, type JsonSchema } from "../design-library/json-schema.ts";

export const TASK_RESULT_CONTRACT_SCHEMA_VERSION = "southstar.task_result_contract.v1" as const;

export type FrozenOutputBinding = {
  id: string;
  ownerTaskId: string;
  artifactContractRef: string;
  artifactContractVersionRef: string;
  schemaRef: string;
  payloadSchema: JsonSchema;
};

export type FrozenObservationBinding = {
  id: string;
  ownerTaskId: string;
  sourceToolRefs: string[];
  observationSchemaRef: string;
};

export type FrozenDecisionBinding = {
  id: string;
  ownerTaskId: string;
  requirementId: string;
  criterionId: string;
  criterionVersion: number;
  acceptedArtifactContractRefs: string[];
  acceptedObservationSchemaRefs: string[];
  independence: "independent";
};

export type FrozenTaskResultContract = {
  schemaVersion: typeof TASK_RESULT_CONTRACT_SCHEMA_VERSION;
  contractHash: string;
  outputBinding?: FrozenOutputBinding;
  observationBindings: FrozenObservationBinding[];
  decisionBindings: FrozenDecisionBinding[];
  submissionSchema: JsonSchema;
};

export type TaskResultSubmission = {
  output?: {
    bindingId: string;
    payload: Record<string, unknown>;
  };
  decisions: Array<{
    bindingId: string;
    criterionId: string;
    verdict: "passed" | "failed" | "blocked";
    evidenceRefs: string[];
    findings: string[];
  }>;
};

export type AcceptedTaskResult = {
  contractHash: string;
  output?: {
    bindingId: string;
    payload: Record<string, unknown>;
  };
  decisions: TaskResultSubmission["decisions"];
};

export type AvailableEvidenceRef = {
  ref: string;
  refType: "artifact" | "observation";
  /** Frozen artifact contract ref for an artifact, or observation schema ref for an observation. */
  contractRef?: string;
  schemaRef?: string;
  sourceTaskId?: string;
  status: "accepted";
};

export function parseFrozenTaskResultContract(value: unknown): FrozenTaskResultContract {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("task result contract must be an object");
  }
  const contract = value as Partial<FrozenTaskResultContract>;
  if (contract.schemaVersion !== TASK_RESULT_CONTRACT_SCHEMA_VERSION) {
    throw new Error(`unsupported task result contract schema ${String(contract.schemaVersion)}`);
  }
  if (typeof contract.contractHash !== "string" || contract.contractHash.length === 0) {
    throw new Error("task result contract hash is required");
  }
  if (!Array.isArray(contract.observationBindings) || !Array.isArray(contract.decisionBindings)) {
    throw new Error("task result contract bindings are required");
  }
  if (!contract.submissionSchema || typeof contract.submissionSchema !== "object" || Array.isArray(contract.submissionSchema)) {
    throw new Error("task result contract submissionSchema is required");
  }
  return contract as FrozenTaskResultContract;
}

export function projectTaskResultArtifact(
  contract: FrozenTaskResultContract,
  result: Pick<AcceptedTaskResult, "contractHash" | "output" | "decisions">,
): Record<string, unknown> {
  if (contract.contractHash !== result.contractHash) {
    throw new Error(`accepted task result contract hash mismatch: expected ${contract.contractHash}, got ${result.contractHash}`);
  }
  return result.output?.payload ?? {
    contractHash: result.contractHash,
    decisions: result.decisions,
  };
}

export function compileTaskSubmissionSchema(input: {
  outputBinding?: FrozenOutputBinding;
  decisionBindings: FrozenDecisionBinding[];
}): JsonSchema {
  if (input.outputBinding) assertJsonSchema(input.outputBinding.payloadSchema, "outputBinding.payloadSchema");
  const decisionBindingIds = input.decisionBindings.map((binding) => binding.id);
  const criterionIds = input.decisionBindings.map((binding) => binding.criterionId);
  if (new Set(decisionBindingIds).size !== decisionBindingIds.length) {
    throw new Error("decision binding ids must be unique");
  }
  if (new Set(criterionIds).size !== criterionIds.length) {
    throw new Error("decision criterion ids must be unique");
  }
  const decisionItem: Record<string, unknown> = {
    type: "object",
    required: ["bindingId", "criterionId", "verdict", "evidenceRefs", "findings"],
    properties: {
      bindingId: { type: "string", enum: decisionBindingIds },
      criterionId: { type: "string", enum: criterionIds },
      verdict: { type: "string", enum: ["passed", "failed", "blocked"] },
      evidenceRefs: { type: "array", items: { type: "string", minLength: 1 } },
      findings: { type: "array", items: { type: "string" } },
    },
    additionalProperties: false,
  };
  const properties: Record<string, unknown> = {
    decisions: {
      type: "array",
      minItems: decisionItemCount(input.decisionBindings),
      maxItems: decisionItemCount(input.decisionBindings),
      items: decisionItem,
    },
  };
  const required = ["decisions"];
  if (input.outputBinding) {
    required.push("output");
    properties.output = {
      type: "object",
      required: ["bindingId", "payload"],
      properties: {
        bindingId: { type: "string", const: input.outputBinding.id },
        payload: input.outputBinding.payloadSchema,
      },
      additionalProperties: false,
    };
  }
  const schema = assertJsonSchema({
    type: "object",
    required,
    properties,
    additionalProperties: false,
  }, "submissionSchema");
  return schema;
}

export function freezeTaskResultContract(input: {
  outputBinding?: FrozenOutputBinding;
  observationBindings: FrozenObservationBinding[];
  decisionBindings: FrozenDecisionBinding[];
}): FrozenTaskResultContract {
  const outputBinding = input.outputBinding
    ? normalizeOutputBinding(input.outputBinding)
    : undefined;
  const observationBindings = input.observationBindings.map(normalizeObservationBinding);
  const decisionBindings = input.decisionBindings.map(normalizeDecisionBinding);
  assertUnique(observationBindings.map((binding) => binding.id), "observation binding ids");
  assertUnique(decisionBindings.map((binding) => binding.id), "decision binding ids");
  assertUnique(decisionBindings.map((binding) => binding.criterionId), "decision criterion ids");
  const submissionSchema = compileTaskSubmissionSchema({ outputBinding, decisionBindings });
  const withoutHash = {
    schemaVersion: TASK_RESULT_CONTRACT_SCHEMA_VERSION,
    outputBinding,
    observationBindings,
    decisionBindings,
    submissionSchema,
  } satisfies Omit<FrozenTaskResultContract, "contractHash">;
  return {
    ...withoutHash,
    contractHash: contentHashForPayload(withoutHash),
  };
}

export function acceptTaskResult(input: {
  contract: FrozenTaskResultContract;
  submission: TaskResultSubmission;
  availableEvidenceRefs: AvailableEvidenceRef[];
}): AcceptedTaskResult {
  const { contract, submission } = input;
  if (contract.schemaVersion !== TASK_RESULT_CONTRACT_SCHEMA_VERSION) {
    throw new Error(`unsupported task result contract schema ${contract.schemaVersion}`);
  }
  const expectedContractHash = contentHashForPayload({
    schemaVersion: contract.schemaVersion,
    outputBinding: contract.outputBinding,
    observationBindings: contract.observationBindings,
    decisionBindings: contract.decisionBindings,
    submissionSchema: contract.submissionSchema,
  });
  if (contract.contractHash !== expectedContractHash) {
    throw new Error(`task result contract hash mismatch: expected ${expectedContractHash}, got ${contract.contractHash}`);
  }
  const expectedSubmissionSchema = compileTaskSubmissionSchema({
    outputBinding: contract.outputBinding,
    decisionBindings: contract.decisionBindings,
  });
  if (contentHashForPayload(contract.submissionSchema) !== contentHashForPayload(expectedSubmissionSchema)) {
    throw new Error("task result submission schema does not match frozen bindings");
  }
  assertJsonSchemaValue(contract.submissionSchema, submission, "task result submission");
  if (submission.output && !contract.outputBinding) {
    throw new Error("task result contains output but contract has no output binding");
  }
  if (contract.outputBinding && submission.output?.bindingId !== contract.outputBinding.id) {
    throw new Error(`output binding mismatch: expected ${contract.outputBinding.id}`);
  }
  if (submission.output && contract.outputBinding) {
    assertJsonSchemaValue(contract.outputBinding.payloadSchema, submission.output.payload, "task result output.payload");
  }

  const expectedDecisions = new Map(contract.decisionBindings.map((binding) => [binding.id, binding]));
  const seen = new Set<string>();
  const available = new Map<string, AvailableEvidenceRef[]>();
  for (const ref of input.availableEvidenceRefs) {
    const refs = available.get(ref.ref) ?? [];
    refs.push(ref);
    available.set(ref.ref, refs);
  }
  for (const decision of submission.decisions) {
    if (seen.has(decision.bindingId)) throw new Error(`duplicate decision binding ${decision.bindingId}`);
    seen.add(decision.bindingId);
    const binding = expectedDecisions.get(decision.bindingId);
    if (!binding) throw new Error(`unknown decision binding ${decision.bindingId}`);
    if (decision.criterionId !== binding.criterionId) {
      throw new Error(`criterion mismatch for ${decision.bindingId}: expected ${binding.criterionId}`);
    }
    if (decision.verdict === "passed" && decision.evidenceRefs.length === 0) {
      throw new Error(`passed decision ${decision.bindingId} requires at least one accepted evidence ref`);
    }
    for (const ref of decision.evidenceRefs) {
      const availableRefs = available.get(ref);
      if (!availableRefs || availableRefs.length === 0) throw new Error(`unavailable evidence ref ${ref}`);
      if (availableRefs.every((availableRef) => availableRef.status !== "accepted")) throw new Error(`evidence ref ${ref} is not accepted`);
      const accepted = availableRefs.some((availableRef) => {
        if (availableRef.status !== "accepted") return false;
        return availableRef.refType === "artifact"
          ? Boolean(availableRef.contractRef && binding.acceptedArtifactContractRefs.includes(availableRef.contractRef))
          : availableRef.refType === "observation"
            ? Boolean(availableRef.schemaRef && binding.acceptedObservationSchemaRefs.includes(availableRef.schemaRef))
            : false;
      });
      if (!accepted) {
        const evidenceSchema = availableRefs.map((availableRef) => availableRef.contractRef ?? availableRef.schemaRef ?? "<missing-schema-ref>").join(",");
        throw new Error(`evidence ref ${ref} schema ${evidenceSchema} is not accepted by ${decision.bindingId}`);
      }
    }
  }
  if (seen.size !== expectedDecisions.size) {
    const missing = [...expectedDecisions.keys()].filter((id) => !seen.has(id));
    throw new Error(`missing decision bindings: ${missing.join(", ")}`);
  }
  return {
    contractHash: contract.contractHash,
    ...(submission.output ? { output: submission.output } : {}),
    decisions: submission.decisions,
  };
}

function normalizeOutputBinding(binding: FrozenOutputBinding): FrozenOutputBinding {
  if (!binding.id || !binding.ownerTaskId || !binding.artifactContractRef || !binding.artifactContractVersionRef || !binding.schemaRef) {
    throw new Error("output binding identity and version refs are required");
  }
  return { ...binding, payloadSchema: assertJsonSchema(binding.payloadSchema, `outputBinding(${binding.id}).payloadSchema`) };
}

function normalizeObservationBinding(binding: FrozenObservationBinding): FrozenObservationBinding {
  if (!binding.id || !binding.ownerTaskId || !binding.observationSchemaRef) throw new Error("observation binding identity is required");
  if (binding.sourceToolRefs.length === 0) throw new Error(`observation binding ${binding.id} requires a tool ref`);
  return { ...binding, sourceToolRefs: [...new Set(binding.sourceToolRefs)].sort() };
}

function normalizeDecisionBinding(binding: FrozenDecisionBinding): FrozenDecisionBinding {
  if (!binding.id || !binding.ownerTaskId || !binding.requirementId || !binding.criterionId) throw new Error("decision binding identity is required");
  if (!Number.isInteger(binding.criterionVersion) || binding.criterionVersion < 1) throw new Error(`invalid criterion version for ${binding.id}`);
  if (binding.acceptedArtifactContractRefs.length === 0 && binding.acceptedObservationSchemaRefs.length === 0) {
    throw new Error(`decision binding ${binding.id} requires an accepted artifact or observation schema`);
  }
  return {
    ...binding,
    acceptedArtifactContractRefs: [...new Set(binding.acceptedArtifactContractRefs)].sort(),
    acceptedObservationSchemaRefs: [...new Set(binding.acceptedObservationSchemaRefs)].sort(),
  };
}

function decisionItemCount(bindings: FrozenDecisionBinding[]): number {
  return bindings.length;
}

function assertUnique(values: string[], label: string): void {
  if (values.some((value) => value.length === 0)) throw new Error(`${label} must be non-empty`);
  if (new Set(values).size !== values.length) throw new Error(`${label} must be unique`);
}
