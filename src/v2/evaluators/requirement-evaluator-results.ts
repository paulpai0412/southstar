import { CANONICAL_DIAGNOSTIC_CODES, canonicalDiagnostic, type CanonicalDiagnostic } from "../canonical-diagnostics.ts";
import type { SouthstarDb } from "../db/postgres.ts";
import { buildEvidencePacket } from "../artifacts/evidence.ts";
import type { EvidencePacket, EvidencePacketLineage } from "../artifacts/types.ts";
import { contentHashForPayload } from "../design-library/canonical-json.ts";
import type { SouthstarWorkflowManifest } from "../manifests/types.ts";
import type { AcceptedTaskResult } from "../agent-runner/task-result-contract.ts";
import { criterionValidationCheckKey } from "../design-library/types.ts";
import type { RequirementValidationMode } from "../design-library/types.ts";
import { recordRuntimeExceptionInTxPg } from "../exceptions/postgres-runtime-exceptions.ts";
import {
  goalContractHash,
  storedGoalContract,
  type GoalContractV1,
} from "../orchestration/goal-contract.ts";
import { goalDesignPackageV3FromUnknown } from "../orchestration/goal-design.ts";
import {
  storedGoalRequirementCoverage,
  type GoalRequirementCoverageV2,
} from "../orchestration/goal-requirement-coverage.ts";
import { getResourceByKeyPg, upsertRuntimeResourcePg } from "../stores/postgres-runtime-store.ts";

export type RequirementCriterionEvaluatorResultV2 = {
  criterionId: string;
  /** Present on newly emitted results; omitted is only unambiguous for a single-check Criterion. */
  verificationMode?: RequirementValidationMode;
  verdict: "passed" | "failed" | "blocked";
  evidenceRefs: string[];
  findings: string[];
};

export type RequirementEvaluatorResultV2 = {
  schemaVersion: "southstar.requirement_evaluator_result.v2";
  requirementId: string;
  validationBindingId: string;
  artifactRefs: string[];
  evaluatorArtifactRef: string;
  evaluatorId: string;
  evaluatorTaskId: string;
  attemptId: string;
  evaluatorProfileRef: string;
  evaluatorProfileVersionRef: string;
  verdict: "passed" | "failed" | "blocked";
  criteriaResults: RequirementCriterionEvaluatorResultV2[];
  evidenceRefs: string[];
  findings: string[];
};

export type RequirementEvaluatorResult = RequirementEvaluatorResultV2;

export const REQUIREMENT_EVALUATOR_RESULT_SCHEMA_VERSION = "southstar.requirement_evaluator_result.v2" as const;

export function requirementEvaluatorResultIncompatibility(input: {
  resourceKey: string;
  payload: unknown;
}): CanonicalDiagnostic | undefined {
  const schemaVersion = nonEmptyString(asRecord(input.payload).schemaVersion) ?? "<missing>";
  return schemaVersion === REQUIREMENT_EVALUATOR_RESULT_SCHEMA_VERSION
    ? undefined
    : canonicalDiagnostic(
      CANONICAL_DIAGNOSTIC_CODES.requirementEvaluatorResultIncompatible,
      `requirement evaluator result ${input.resourceKey} uses ${schemaVersion}; expected ${REQUIREMENT_EVALUATOR_RESULT_SCHEMA_VERSION}`,
    );
}

export type RequirementEvaluationWriteResult = {
  ok: boolean;
  failedBlockingRequirementIds: string[];
  evidenceRefs: string[];
  evaluatorResultRefs: string[];
  findings: string[];
};

type CoverageEntry = GoalRequirementCoverageV2["entries"][number];
export type FrozenCoverageContext = {
  coverage: GoalRequirementCoverageV2;
  manifest: SouthstarWorkflowManifest;
  goalContract: GoalContractV1;
  blockingRequirementIds: Set<string>;
};

type EvaluatorCallbackIdentity = {
  runId: string;
  taskId: string;
  rootSessionId: string;
  attemptId?: string;
  handExecutionId: string;
};

export async function assertRequirementEvaluatorExecutionIdentityPg(
  db: SouthstarDb,
  input: EvaluatorCallbackIdentity,
): Promise<void> {
  const context = await loadFrozenCoverageContextPg(db, input.runId);
  if (!context) {
    const diagnostic = await frozenCoverageUnavailableDiagnosticPg(db, input.runId);
    if (diagnostic) await persistFrozenCoverageDiagnosticPg(db, input, diagnostic);
    return;
  }
  const entries = context.coverage.entries.filter((entry) => entry.evaluatorTaskIds.includes(input.taskId));
  if (entries.length === 0) return;
  await assertExecutionIdentityPg(db, input, context, entries);
}

export async function recordRequirementEvaluatorResultsPg(
  db: SouthstarDb,
  input: {
    runId: string;
    taskId: string;
    artifactRefId: string;
    artifact: unknown;
    callbackOk: boolean;
    rootSessionId: string;
    attemptId?: string;
    handExecutionId: string;
    submission: AcceptedTaskResult;
    now?: string;
  },
): Promise<RequirementEvaluationWriteResult> {
  const context = await loadFrozenCoverageContextPg(db, input.runId);
  if (!context) {
    const diagnostic = await frozenCoverageUnavailableDiagnosticPg(db, input.runId);
    if (!diagnostic) return { ok: true, failedBlockingRequirementIds: [], evidenceRefs: [], evaluatorResultRefs: [], findings: [] };
    await persistFrozenCoverageDiagnosticPg(db, input, diagnostic);
    return {
      ok: false,
      failedBlockingRequirementIds: [],
      evidenceRefs: [],
      evaluatorResultRefs: [],
      findings: [diagnostic.message],
    };
  }
  const entries = context.coverage.entries.filter((entry) => entry.evaluatorTaskIds.includes(input.taskId));
  if (entries.length === 0) return { ok: true, failedBlockingRequirementIds: [], evidenceRefs: [], evaluatorResultRefs: [], findings: [] };
  await assertExecutionIdentityPg(db, input, context, entries);
  const evaluatorCriterionIds = new Set(entries.flatMap((entry) => entry.criterionIds));

  const evidenceRefs: string[] = [];
  const evaluatorResultRefs: string[] = [];
  const findings: string[] = [];
  let ok = true;
  const failedBlockingRequirementIds: string[] = [];

  for (const entry of entries) {
    if (entry.criterionIds.length === 0) {
      const diagnostic = canonicalDiagnostic(
        CANONICAL_DIAGNOSTIC_CODES.criterionCoverageRequired,
        `requirement ${entry.requirementId} has no frozen criterion coverage`,
      );
      const exception = await recordRuntimeExceptionInTxPg(db, {
        runId: input.runId,
        taskId: input.taskId,
        sessionId: input.rootSessionId,
        ...(input.attemptId ? { attemptId: input.attemptId } : {}),
        handExecutionId: input.handExecutionId,
        source: "artifact-gate",
        kind: "validation_failed",
        severity: "blocking",
        status: "blocked",
        observedAt: input.now ?? new Date().toISOString(),
        evidenceRefs: [`goal_requirement_coverage:${input.runId}`],
        providerEvidence: {
          code: diagnostic.code,
          message: diagnostic.message,
          requirementId: entry.requirementId,
          expectedSchemaVersion: REQUIREMENT_EVALUATOR_RESULT_SCHEMA_VERSION,
        },
      });
      evaluatorResultRefs.push(exception.resourceKey);
      findings.push(diagnostic.message);
      if (context.blockingRequirementIds.has(entry.requirementId)) {
        ok = false;
        failedBlockingRequirementIds.push(entry.requirementId);
      }
      continue;
    }
    const evaluation = await evaluateEntry(
      db,
      input,
      entry,
      context.manifest,
      evaluatorCriterionIds,
      context.coverage.goalContractHash,
    );
    await persistEvidencePacket(db, evaluation.evidence);
    await persistRequirementResult(db, input, evaluation.result, evaluation.resourceKey);

    evidenceRefs.push(evaluation.evidence.id);
    evaluatorResultRefs.push(evaluation.resourceKey);
    findings.push(...evaluation.result.findings);
    const blockingCriterionIds = new Set(entry.criterionBindings
      .filter((binding) => binding.blocking)
      .map((binding) => binding.criterionId));
    if (evaluation.result.criteriaResults.some((result) => (
      blockingCriterionIds.has(result.criterionId) && result.verdict !== "passed"
    ))) {
      ok = false;
      failedBlockingRequirementIds.push(entry.requirementId);
    }
  }

  return {
    ok,
    failedBlockingRequirementIds: uniqueSorted(failedBlockingRequirementIds),
    evidenceRefs: uniqueSorted(evidenceRefs),
    evaluatorResultRefs: uniqueSorted(evaluatorResultRefs),
    findings: uniqueSorted(findings),
  };
}

async function evaluateEntry(
  db: SouthstarDb,
  input: {
    runId: string;
    taskId: string;
    artifactRefId: string;
    artifact: unknown;
    callbackOk: boolean;
    rootSessionId: string;
    attemptId?: string;
    handExecutionId: string;
    submission: AcceptedTaskResult;
    now?: string;
  },
  entry: CoverageEntry,
  manifest: SouthstarWorkflowManifest,
  evaluatorCriterionIds: ReadonlySet<string>,
  goalContractHashValue: string,
): Promise<{
  evidence: EvidencePacket;
  result: RequirementEvaluatorResult;
  resourceKey: string;
}> {
  const evaluatorProfileRef = resolveEvaluatorProfileRef(manifest, entry, input.taskId);
  const criterionBindings = criterionBindingsForEvaluator(manifest, entry, input.taskId, evaluatorProfileRef);
  const acceptanceCriteriaById = new Map(entry.criterionIds.map((criterionId, index) => [
    criterionId,
    entry.acceptanceCriteria[index] ?? criterionId,
  ]));
  const evaluatorEntry: CoverageEntry = {
    ...entry,
    artifactRefs: uniqueSorted(criterionBindings.map((binding) => binding.artifactContractRef)),
    artifactContractRefs: uniqueSorted(criterionBindings.map((binding) => binding.artifactContractRef)),
    evaluatorProfileRefs: uniqueSorted(criterionBindings.map((binding) => binding.evaluatorProfileRef)),
    evaluatorProfileVersionRefs: uniqueSorted(criterionBindings.map((binding) => binding.evaluatorProfileVersionRef)),
    criterionBindings,
    criterionIds: uniqueInOrder(criterionBindings.map((binding) => binding.criterionId)),
    acceptanceCriteria: uniqueInOrder(criterionBindings.map((binding) => acceptanceCriteriaById.get(binding.criterionId) ?? binding.criterionId)),
  };
  const evaluatorIsIndependent = !entry.producerTaskIds.includes(input.taskId)
    && !(entry.evidenceTaskIds ?? []).includes(input.taskId);
  const acceptedCoverageArtifacts = evaluatorIsIndependent
    ? await acceptedCoverageArtifactsPg(db, input.runId, evaluatorEntry)
    : [];
  const acceptedCoverageObservations = evaluatorIsIndependent
    ? await acceptedCoverageObservationsPg(db, input.runId, evaluatorEntry)
    : [];
  const evaluatorAttemptId = nonEmptyString(input.attemptId);
  if (!evaluatorAttemptId) throw new Error(`evaluator task ${input.taskId} has no explicit attemptId`);
  const claimedRefs = new Set(input.submission.decisions.flatMap((decision) => decision.evidenceRefs));
  const artifactRefs = acceptedCoverageArtifacts
    .map((artifact) => artifact.resourceKey)
    .filter((ref) => claimedRefs.has(ref));
  const availableEvidenceRefs = [
    ...acceptedCoverageArtifacts.flatMap((artifact) => artifact.contractRefs.map((contractRef) => ({
      ref: artifact.resourceKey,
      refType: "artifact" as const,
      contractRef: canonicalContractRef(contractRef),
      sourceTaskId: artifact.taskId,
      status: "accepted" as const,
    }))),
    ...acceptedCoverageObservations.map((observation) => ({
      ref: observation.resourceKey,
      refType: "observation" as const,
      schemaRef: observation.schemaRef,
      sourceTaskId: observation.taskId,
      status: "accepted" as const,
    })),
  ];
  const criterionEvidence = new Map(criterionBindings.map((binding) => [
    binding.criterionId,
    acceptedEvidenceRequirements(manifest, entry, binding),
  ]));
  const lineage: EvidencePacketLineage = {
    goalContractHash: goalContractHashValue,
    evaluatorTaskId: input.taskId,
    evaluatorAttemptId,
    evaluatorArtifactRef: input.artifactRefId,
    checks: criterionBindings.map((binding) => ({
      checkKey: criterionValidationCheckKey(binding.criterionId, binding.verificationMode),
      requirementId: entry.requirementId,
      validationBindingId: requiredNonEmpty(entry.validationBindingId, `requirement ${entry.requirementId} validation binding`),
      criterionId: binding.criterionId,
      criterionVersion: binding.criterionVersion,
      verificationMode: binding.verificationMode,
      artifactContractRef: binding.artifactContractRef,
      artifactContractVersionRef: binding.artifactContractVersionRef,
      artifactInstanceRefs: [...artifactRefs],
      procedureRef: binding.procedureRef,
      ...(binding.procedureVersionRef ? { procedureVersionRef: binding.procedureVersionRef } : {}),
      ...(binding.oracleRef ? { oracleRef: binding.oracleRef, oracleVersionRef: binding.oracleVersionRef } : {}),
      ...(binding.typedParameters ? { typedParameters: binding.typedParameters } : {}),
      evaluatorTaskId: input.taskId,
      evaluatorAttemptId,
      evaluatorArtifactRef: input.artifactRefId,
      evaluatorProfileRef: binding.evaluatorProfileRef,
      evaluatorProfileVersionRef: binding.evaluatorProfileVersionRef,
    })),
  };
  const evidence = buildEvidencePacket({
    runId: input.runId,
    evaluatorTaskId: input.taskId,
    evaluatorAttemptId,
    evaluatorArtifactRef: input.artifactRefId,
    requiredArtifactContractRefs: uniqueSorted([...criterionEvidence.values()].flatMap((value) => value.acceptedArtifactContractRefs)),
    requiredObservationSchemaRefs: uniqueSorted([...criterionEvidence.values()].flatMap((value) => value.acceptedObservationSchemaRefs)),
    availableEvidenceRefs,
    citedEvidenceRefs: [...claimedRefs],
    lineage,
  });
  const contractRef = `requirement:${input.runId}:${entry.requirementId}`;
  const blockedFindings = [
    ...(!evaluatorIsIndependent ? [`evaluator task ${input.taskId} is also a producer`] : []),
    ...criterionArtifactReferenceFindings(evaluatorEntry, acceptedCoverageArtifacts, claimedRefs),
    ...evidence.missingSchemaRefs.map((schemaRef) => `missing required accepted evidence ${schemaRef}`),
  ];
  const resourceKey = `${contractRef}:${input.taskId}:${input.artifactRefId}`;
  const result = evaluateCriterionResult({
    entry: evaluatorEntry,
    taskId: input.taskId,
    artifactRefs,
    callbackOk: input.callbackOk,
    evaluatorProfileRef,
    evaluatorId: resourceKey,
    attemptId: evaluatorAttemptId,
    evidence,
    hostFindings: blockedFindings,
    evaluatorCriterionIds,
    submission: input.submission,
    availableEvidenceRefs,
    criterionEvidence,
  });
  return {
    evidence,
    resourceKey,
    result,
  };
}

type AcceptedCoverageObservation = {
  resourceKey: string;
  taskId: string;
  schemaRef: string;
};

async function acceptedCoverageObservationsPg(
  db: SouthstarDb,
  runId: string,
  entry: CoverageEntry,
): Promise<AcceptedCoverageObservation[]> {
  const taskIds = [...new Set([...entry.producerTaskIds, ...(entry.evidenceTaskIds ?? [])])];
  if (taskIds.length === 0) return [];
  const rows = await db.query<{ resource_key: string; task_id: string; payload_json: unknown }>(
    `select resource_key, task_id, payload_json
       from southstar.runtime_resources
      where run_id = $1
        and task_id = any($2::text[])
        and resource_type = 'task_observation'
        and status = 'accepted'
      order by resource_key`,
    [runId, taskIds],
  );
  return rows.rows.flatMap((row) => {
    const schemaRef = nonEmptyString(asRecord(row.payload_json).schemaRef);
    return schemaRef ? [{ resourceKey: row.resource_key, taskId: row.task_id, schemaRef }] : [];
  });
}

function evaluateCriterionResult(input: {
  entry: CoverageEntry;
  taskId: string;
  artifactRefs: string[];
  callbackOk: boolean;
  evaluatorProfileRef: string;
  evaluatorId: string;
  attemptId: string;
  evidence: EvidencePacket;
  hostFindings: string[];
  evaluatorCriterionIds: ReadonlySet<string>;
  submission: AcceptedTaskResult;
  availableEvidenceRefs: Array<{
    ref: string;
    refType: "artifact" | "observation";
    contractRef?: string;
    schemaRef?: string;
    sourceTaskId?: string;
    status: "accepted";
  }>;
  criterionEvidence: Map<string, AcceptedEvidenceRequirements>;
}): RequirementEvaluatorResultV2 {
  const rawByCheck = new Map<string, AcceptedTaskResult["decisions"]>();
  const unknownCriterionIds: string[] = [];
  for (const raw of input.submission.decisions) {
    const criterionId = nonEmptyString(raw.criterionId);
    if (!criterionId || !input.evaluatorCriterionIds.has(criterionId)) {
      unknownCriterionIds.push(criterionId ?? "<missing>");
      continue;
    }
    const candidateBindings = input.entry.criterionBindings.filter((binding) => binding.criterionId === criterionId);
    const binding = candidateBindings.length === 1 ? candidateBindings[0] : undefined;
    if (!binding) {
      const belongsToAnotherCoveredEntry = input.evaluatorCriterionIds.has(criterionId)
        && !input.entry.criterionBindings.some((candidate) => candidate.criterionId === criterionId);
      if (!belongsToAnotherCoveredEntry) {
        unknownCriterionIds.push(`${criterionId}::<ambiguous-or-missing-binding>`);
      }
      continue;
    }
    const checkKey = criterionValidationCheckKey(criterionId, binding.verificationMode);
    const values = rawByCheck.get(checkKey) ?? [];
    values.push(raw);
    rawByCheck.set(checkKey, values);
  }
  const globalFindings = [
    ...input.hostFindings,
    ...(!input.callbackOk ? [`evaluator callback failed requirement ${input.entry.requirementId}`] : []),
    ...unknownCriterionIds.map((criterionId) => `unknown criterion result ${criterionId}`),
  ];
  const criteriaResults = input.entry.criterionBindings.map((binding): RequirementCriterionEvaluatorResultV2 => {
    const criterionId = binding.criterionId;
    const checkKey = criterionValidationCheckKey(criterionId, binding.verificationMode);
    const candidates = rawByCheck.get(checkKey) ?? [];
    const raw = candidates[0];
    const findings = [
      ...(candidates.length === 0 ? [`missing criterion result ${checkKey}`] : []),
      ...(candidates.length > 1 ? [`duplicate criterion result ${checkKey}`] : []),
    ];
    const claimedVerdict = raw ? criterionVerdict(raw.verdict) : undefined;
    if (raw && !claimedVerdict) findings.push(`invalid criterion verdict ${checkKey}`);
    const evidenceRefs = raw ? uniqueSorted(raw.evidenceRefs) : [];
    const workerFindings = raw?.findings ?? [];
    if (raw && evidenceRefs.length === 0) {
      findings.push(`missing criterion evidence refs ${checkKey}`);
    }
    const requirements = input.criterionEvidence.get(criterionId);
    if (!requirements) findings.push(`missing frozen evidence requirements ${checkKey}`);
    const acceptedRefs = new Map(input.availableEvidenceRefs.map((ref) => [ref.ref, ref]));
    for (const evidenceRef of evidenceRefs) {
      const ref = acceptedRefs.get(evidenceRef);
      if (!ref || ref.status !== "accepted") {
        findings.push(`evidence ref ${evidenceRef} is not an accepted upstream ref for criterion ${checkKey}`);
        continue;
      }
      if (!requirements || !acceptedEvidenceRef(requirements, ref)) {
        findings.push(`evidence ref ${evidenceRef} is not accepted by the frozen procedure for criterion ${checkKey}`);
      }
    }
    if (requirements) {
      for (const contractRef of requirements.acceptedArtifactContractRefs) {
        if (!evidenceRefs.some((ref) => {
          const available = acceptedRefs.get(ref);
          return available?.refType === "artifact" && available.contractRef === contractRef;
        })) findings.push(`missing accepted artifact contract ${contractRef} for criterion ${checkKey}`);
      }
      for (const schemaRef of requirements.acceptedObservationSchemaRefs) {
        if (!evidenceRefs.some((ref) => {
          const available = acceptedRefs.get(ref);
          return available?.refType === "observation" && available.schemaRef === schemaRef;
        })) findings.push(`missing accepted observation schema ${schemaRef} for criterion ${checkKey}`);
      }
    }
    const verdict = !input.callbackOk
      ? "failed"
      : claimedVerdict === "failed"
        ? "failed"
        : claimedVerdict !== "passed" || findings.length > 0 || globalFindings.length > 0
          ? "blocked"
          : "passed";
    return {
      criterionId,
      verificationMode: binding.verificationMode,
      verdict,
      evidenceRefs,
      findings: uniqueSorted([...workerFindings, ...findings]),
    };
  });
  const verdict = !input.callbackOk || criteriaResults.some((result) => result.verdict === "failed")
    ? "failed"
    : criteriaResults.some((result) => result.verdict === "blocked") || globalFindings.length > 0
      ? "blocked"
      : "passed";
  const evaluatorProfileVersionRef = requiredSingle(
    input.entry.evaluatorProfileVersionRefs,
    `requirement ${input.entry.requirementId} evaluator profile version`,
  );
  const validationBindingId = nonEmptyString(input.entry.validationBindingId);
  if (!validationBindingId) throw new Error(`requirement ${input.entry.requirementId} validation binding is missing`);
  return {
    schemaVersion: "southstar.requirement_evaluator_result.v2",
    requirementId: input.entry.requirementId,
    validationBindingId,
    artifactRefs: input.artifactRefs,
    evaluatorArtifactRef: input.evidence.evaluatorArtifactRef,
    evaluatorId: input.evaluatorId,
    evaluatorTaskId: input.taskId,
    evaluatorProfileRef: input.evaluatorProfileRef,
    evaluatorProfileVersionRef,
    attemptId: input.attemptId,
    verdict,
    criteriaResults,
    evidenceRefs: [input.evidence.id],
    findings: uniqueSorted([
      ...globalFindings,
      ...criteriaResults.flatMap((result) => result.findings),
    ]),
  };
}

type AcceptedEvidenceRequirements = {
  acceptedArtifactContractRefs: string[];
  acceptedObservationSchemaRefs: string[];
};

function acceptedEvidenceRequirements(
  manifest: SouthstarWorkflowManifest,
  entry: CoverageEntry,
  binding: CoverageEntry["criterionBindings"][number],
): AcceptedEvidenceRequirements {
  const criterionId = binding.criterionId;
  const profileRef = binding.evaluatorProfileRef;
  const versionRef = binding.evaluatorProfileVersionRef;
  const pipeline = (manifest.evaluatorPipelines ?? []).find((candidate) =>
    normalizeRequirementEvidenceRef(candidate.libraryObjectRef ?? candidate.id, "evaluator")
      === normalizeRequirementEvidenceRef(profileRef, "evaluator")
      && candidate.libraryVersionRef === versionRef
  );
  if (!pipeline) throw new Error(`manifest is missing frozen evaluator pipeline ${profileRef}@${versionRef}`);
  const step = pipeline.evaluators.find((candidate) => {
    const config = asRecord(candidate.config);
    return config.criterionId === criterionId && config.verificationMode === binding.verificationMode;
  });
  if (!step) throw new Error(`manifest evaluator pipeline is missing criterion check ${criterionValidationCheckKey(criterionId, binding.verificationMode)}`);
  const config = asRecord(step.config);
  if (
    config.validationBindingId !== entry.validationBindingId
    || config.procedureRef !== binding.procedureRef
    || config.verificationMode !== binding.verificationMode
  ) throw new Error(`manifest evaluator criterion check ${criterionValidationCheckKey(criterionId, binding.verificationMode)} does not match frozen Criterion binding`);
  const acceptedArtifactContractRefs = stringArray(config.acceptedArtifactContractRefs)
    .map((ref) => normalizeRequirementEvidenceRef(ref, "artifact"));
  const acceptedObservationSchemaRefs = stringArray(config.acceptedObservationSchemaRefs);
  if (acceptedArtifactContractRefs.length === 0 && acceptedObservationSchemaRefs.length === 0) {
    throw new Error(`manifest evaluator criterion check ${criterionValidationCheckKey(criterionId, binding.verificationMode)} has no accepted artifact or observation schema refs`);
  }
  if (config.validationBindingId !== entry.validationBindingId
    || config.procedureRef !== binding.procedureRef
    || config.verificationMode !== binding.verificationMode) {
    throw new Error(`manifest evaluator criterion check ${criterionValidationCheckKey(criterionId, binding.verificationMode)} does not match frozen Criterion binding`);
  }
  return {
    acceptedArtifactContractRefs: uniqueSorted(acceptedArtifactContractRefs),
    acceptedObservationSchemaRefs: uniqueSorted(acceptedObservationSchemaRefs),
  };
}

function acceptedEvidenceRef(
  requirements: AcceptedEvidenceRequirements,
  ref: { refType: "artifact" | "observation"; contractRef?: string; schemaRef?: string },
): boolean {
  return ref.refType === "artifact"
    ? Boolean(ref.contractRef && requirements.acceptedArtifactContractRefs.includes(ref.contractRef))
    : ref.refType === "observation"
      ? Boolean(ref.schemaRef && requirements.acceptedObservationSchemaRefs.includes(ref.schemaRef))
      : false;
}

function criterionVerdict(value: unknown): RequirementCriterionEvaluatorResultV2["verdict"] | undefined {
  return value === "passed" || value === "failed" || value === "blocked" ? value : undefined;
}

function requiredSingle(values: string[], label: string): string {
  if (values.length !== 1 || !nonEmptyString(values[0])) throw new Error(`${label} must contain exactly one value`);
  return values[0]!;
}

function requiredNonEmpty(value: string | undefined, label: string): string {
  const normalized = nonEmptyString(value);
  if (!normalized) throw new Error(`${label} is missing`);
  return normalized;
}

type AcceptedCoverageArtifact = {
  resourceKey: string;
  taskId: string;
  contractRefs: string[];
  contractVersionRefs: string[];
};

async function acceptedCoverageArtifactsPg(
  db: SouthstarDb,
  runId: string,
  entry: CoverageEntry,
): Promise<AcceptedCoverageArtifact[]> {
  const artifactTaskIds = [...new Set([
    ...entry.producerTaskIds,
    ...(entry.evidenceTaskIds ?? []),
  ])];
  if (artifactTaskIds.length === 0 || entry.artifactRefs.length === 0) return [];
  const rows = await db.query<{ resource_key: string; task_id: string; payload_json: unknown }>(
    `select resource_key, task_id, payload_json
       from southstar.runtime_resources
      where run_id = $1
        and task_id = any($2::text[])
        and resource_type = 'artifact_ref'
        and status = 'accepted'
      order by resource_key`,
    [runId, artifactTaskIds],
  );
  const requiredContracts = new Set(entry.artifactRefs.map(canonicalContractRef));
  const requiredContractVersionRefs = new Set(entry.criterionBindings.map((binding) => binding.artifactContractVersionRef));
  if (requiredContractVersionRefs.size === 0) return [];

  const candidates: AcceptedCoverageArtifact[] = [];
  for (const row of rows.rows) {
    const payload = asRecord(row.payload_json);
    if (
      payload.runId !== runId
      || payload.taskId !== row.task_id
      || payload.artifactRefId !== row.resource_key
      || payload.status !== "accepted"
    ) continue;
    const contractRefs = stringArray(payload.contractRefs);
    const hasContract = contractRefs
      .map(canonicalContractRef)
      .some((ref) => requiredContracts.has(ref));
    const contractVersionRefs = stringArray(payload.contractVersionRefs);
    if (!hasContract || !contractVersionRefs.some((ref) => requiredContractVersionRefs.has(ref))) continue;
    candidates.push({
      resourceKey: row.resource_key,
      taskId: row.task_id,
      contractRefs,
      contractVersionRefs,
    });
  }

  const coveredVersionRefs = new Set(candidates.flatMap((artifact) => artifact.contractVersionRefs));
  if ([...requiredContractVersionRefs].some((versionRef) => !coveredVersionRefs.has(versionRef))) return [];
  return candidates;
}

function criterionArtifactReferenceFindings(
  entry: CoverageEntry,
  acceptedArtifacts: AcceptedCoverageArtifact[],
  claimedRefs: ReadonlySet<string>,
): string[] {
  return entry.criterionBindings.flatMap((binding) => {
    const matchingArtifacts = acceptedArtifacts.filter((artifact) => (
      artifact.contractVersionRefs.includes(binding.artifactContractVersionRef)
    ));
    if (matchingArtifacts.length === 0) {
      return [`no accepted artifact carries frozen contract version ${binding.artifactContractVersionRef} for criterion ${criterionValidationCheckKey(binding.criterionId, binding.verificationMode)}`];
    }
    if (!matchingArtifacts.some((artifact) => claimedRefs.has(artifact.resourceKey))) {
      return [`evaluator did not reference an accepted artifact for criterion ${criterionValidationCheckKey(binding.criterionId, binding.verificationMode)}`];
    }
    return [];
  });
}

async function persistEvidencePacket(db: SouthstarDb, evidence: EvidencePacket): Promise<void> {
  await upsertRuntimeResourcePg(db, {
    id: evidence.id,
    resourceType: "evidence_packet",
    resourceKey: evidence.id,
    runId: evidence.runId,
    taskId: evidence.evaluatorTaskId,
    scope: "evaluator",
    status: evidence.missingSchemaRefs.length === 0 ? "complete" : "incomplete",
    title: `Evidence ${evidence.evaluatorTaskId}`,
    payload: evidence,
    summary: evidence.completeness,
  });
}

async function persistRequirementResult(
  db: SouthstarDb,
  input: { runId: string; taskId: string },
  result: RequirementEvaluatorResult,
  resourceKey: string,
): Promise<void> {
  const requirementIds = [result.requirementId];
  await upsertRuntimeResourcePg(db, {
    id: resourceKey,
    resourceType: "requirement_evaluator_result",
    resourceKey,
    runId: input.runId,
    taskId: input.taskId,
    scope: "evaluator",
    status: result.verdict,
    title: `Requirement evaluator ${requirementIds.join(", ")}`,
    payload: result,
    summary: { requirementIds, findingCount: result.findings.length },
  });
}

export async function loadFrozenCoverageContextPg(
  db: SouthstarDb,
  runId: string,
): Promise<FrozenCoverageContext | undefined> {
  return (await loadFrozenCoverageContextsPg(db, [runId])).get(runId);
}

export async function loadFrozenCoverageContextsPg(
  db: SouthstarDb,
  runIds: string[],
): Promise<Map<string, FrozenCoverageContext>> {
  const ids = [...new Set(runIds)];
  if (ids.length === 0) return new Map();
  const runs = (await db.query<{
    id: string;
    runtime_context_json: unknown;
    workflow_manifest_json: unknown;
  }>(
    "select id, runtime_context_json, workflow_manifest_json from southstar.workflow_runs where id = any($1::text[])",
    [ids],
  )).rows;
  if (runs.length !== ids.length) {
    const found = new Set(runs.map((run) => run.id));
    throw new Error(`run not found: ${ids.find((id) => !found.has(id))}`);
  }
  const draftIds = runs
    .map((run) => nonEmptyString(asRecord(run.runtime_context_json).draftId))
    .filter((value): value is string => Boolean(value));
  const coverageRows = await db.query<CoverageResourceRow>(
    `select resource_key, run_id, scope, status, payload_json
       from southstar.runtime_resources
      where run_id = any($1::text[]) and resource_type = 'goal_requirement_coverage'`,
    [ids],
  );
  const draftRows = draftIds.length === 0
    ? { rows: [], rowCount: 0 }
    : await db.query<{ resource_key: string; status: string; payload_json: unknown }>(
      `select resource_key, status, payload_json
         from southstar.runtime_resources
        where resource_type = 'planner_draft' and resource_key = any($1::text[])`,
      [draftIds],
    );
  const revisionRows = await db.query<CoverageResourceRow>(
    `select resource_key, run_id, scope, status, payload_json
       from southstar.runtime_resources
      where run_id = any($1::text[]) and resource_type = 'goal_requirement_coverage_revision'
      order by created_at, resource_key`,
    [ids],
  );
  const coverageByRun = new Map(coverageRows.rows.map((row) => [row.run_id, row]));
  const draftById = new Map(draftRows.rows.map((row) => [row.resource_key, row]));
  const revisionsByRun = new Map<string, CoverageResourceRow[]>();
  for (const row of revisionRows.rows) {
    if (!row.run_id) continue;
    const rows = revisionsByRun.get(row.run_id) ?? [];
    rows.push(row);
    revisionsByRun.set(row.run_id, rows);
  }
  const result = new Map<string, FrozenCoverageContext>();
  for (const run of runs) {
    const runtimeContext = asRecord(run.runtime_context_json);
    const runContractHash = nonEmptyString(runtimeContext.goalContractHash);
    const runGoalDesignPackageHash = nonEmptyString(runtimeContext.goalDesignPackageHash);
    const coverageResource = coverageByRun.get(run.id);
    if (!coverageResource) {
      continue;
    }
    if (
      coverageResource.run_id !== run.id
      || coverageResource.resource_key !== run.id
      || coverageResource.scope !== "run"
      || coverageResource.status !== "frozen"
    ) continue;
    if (!runContractHash) continue;
    const draftId = nonEmptyString(runtimeContext.draftId);
    if (!draftId) continue;
    const plannerDraft = draftById.get(draftId);
    if (!plannerDraft || plannerDraft.status !== "validated") continue;
    const draftPayload = asRecord(plannerDraft.payload_json);
    const goalDesignPackage = goalDesignPackageV3FromUnknown(draftPayload.goalDesignPackage);
    if (!goalDesignPackage) continue;
    if (!runGoalDesignPackageHash || runGoalDesignPackageHash !== goalDesignPackage.packageHash) continue;
    const goalContract = storedGoalContract(draftPayload.goalContract);
    if (!goalContract) continue;
    const canonicalHash = goalContractHash(goalContract);
    if (goalDesignPackage.goalContractHash !== canonicalHash) continue;
    if (runContractHash !== canonicalHash || nonEmptyString(draftPayload.goalContractHash) !== canonicalHash) continue;
    let manifest: SouthstarWorkflowManifest;
    let coverage: GoalRequirementCoverageV2;
    try {
      manifest = parseManifest(run.workflow_manifest_json, run.id);
      const baseCoverage = parseCoverage(coverageResource.payload_json, run.id, goalContract, manifest);
      coverage = loadEffectiveCoverage(revisionsByRun.get(run.id) ?? [], run.id, goalContract, manifest, baseCoverage);
    } catch {
      continue;
    }
    if (coverage.goalContractHash !== canonicalHash) continue;
    result.set(run.id, {
      coverage,
      manifest,
      goalContract,
      blockingRequirementIds: new Set(
        coverage.entries
          .filter((entry) => entry.criterionBindings.some((binding) => binding.blocking))
          .map((entry) => entry.requirementId),
      ),
    });
  }
  return result;
}

export async function frozenCoverageUnavailableDiagnosticPg(
  db: SouthstarDb,
  runId: string,
): Promise<CanonicalDiagnostic | undefined> {
  const row = await db.maybeOne<{
    runtime_context_json: unknown;
    draft_resource_key: string | null;
    draft_status: string | null;
    draft_payload_json: unknown;
    coverage_resource_key: string | null;
    coverage_run_id: string | null;
    coverage_scope: string | null;
    coverage_status: string | null;
  }>(
    `select r.runtime_context_json,
            d.resource_key as draft_resource_key,
            d.status as draft_status,
            d.payload_json as draft_payload_json,
            c.resource_key as coverage_resource_key,
            c.run_id as coverage_run_id,
            c.scope as coverage_scope,
            c.status as coverage_status
       from southstar.workflow_runs r
       left join southstar.runtime_resources d
         on d.resource_type = 'planner_draft'
        and d.resource_key = nullif(r.runtime_context_json->>'draftId', '')
       left join southstar.runtime_resources c
         on c.resource_type = 'goal_requirement_coverage'
        and c.resource_key = r.id
      where r.id = $1`,
    [runId],
  );
  if (!row) return undefined;
  const runtimeContext = asRecord(row.runtime_context_json);
  const goalContractHashRef = nonEmptyString(runtimeContext.goalContractHash);
  const draftId = nonEmptyString(runtimeContext.draftId);
  const runGoalDesignPackageHash = nonEmptyString(runtimeContext.goalDesignPackageHash);
  if (!goalContractHashRef && !draftId && !runGoalDesignPackageHash) {
    return canonicalDiagnostic(
      CANONICAL_DIAGNOSTIC_CODES.goalDesignPackageRequired,
      `run ${runId} has no canonical Goal Design lineage`,
    );
  }
  if (!draftId) {
    return canonicalDiagnostic(
      CANONICAL_DIAGNOSTIC_CODES.goalDesignPackageRequired,
      `run ${runId} has no canonical planner draft lineage`,
    );
  }
  if (!row.draft_resource_key) {
    return canonicalDiagnostic(
      CANONICAL_DIAGNOSTIC_CODES.goalDesignPackageRequired,
      `run ${runId} planner draft lineage ${draftId} does not exist`,
    );
  }
  if (row.draft_status !== "validated") {
    return canonicalDiagnostic(
      CANONICAL_DIAGNOSTIC_CODES.goalDesignPackageInvalid,
      `run ${runId} planner draft ${draftId} is not validated`,
    );
  }
  const draftPayload = asRecord(row.draft_payload_json);
  const goalDesignPackage = goalDesignPackageV3FromUnknown(draftPayload.goalDesignPackage);
  if (!goalDesignPackage) {
    return canonicalDiagnostic(
      draftPayload.goalDesignPackage === undefined
        ? CANONICAL_DIAGNOSTIC_CODES.goalDesignPackageRequired
        : CANONICAL_DIAGNOSTIC_CODES.goalDesignPackageInvalid,
      `planner draft ${draftId} does not contain a valid southstar.goal_design_package.v3`,
    );
  }
  if (!runGoalDesignPackageHash || runGoalDesignPackageHash !== goalDesignPackage.packageHash) {
    return canonicalDiagnostic(
      CANONICAL_DIAGNOSTIC_CODES.goalDesignPackageInvalid,
      `run ${runId} immutable Goal Design package hash does not match planner draft ${draftId}`,
    );
  }
  const goalContract = storedGoalContract(draftPayload.goalContract);
  if (!goalContract) {
    return canonicalDiagnostic(
      CANONICAL_DIAGNOSTIC_CODES.goalDesignPackageInvalid,
      `planner draft ${draftId} does not contain a valid canonical Goal Contract`,
    );
  }
  const canonicalHash = goalContractHash(goalContract);
  if (
    goalContractHashRef !== canonicalHash
    || nonEmptyString(draftPayload.goalContractHash) !== canonicalHash
    || goalDesignPackage.goalContractHash !== canonicalHash
  ) {
    return canonicalDiagnostic(
      CANONICAL_DIAGNOSTIC_CODES.goalDesignPackageInvalid,
      `run ${runId} Goal Contract hash does not match planner draft ${draftId}`,
    );
  }
  if (!row.coverage_resource_key) {
    return canonicalDiagnostic(
      CANONICAL_DIAGNOSTIC_CODES.goalRequirementCoverageMissing,
      `run ${runId} has no frozen goal requirement coverage`,
    );
  }
  if (
    row.coverage_resource_key !== runId
    || row.coverage_run_id !== runId
    || row.coverage_scope !== "run"
    || row.coverage_status !== "frozen"
  ) {
    return canonicalDiagnostic(
      CANONICAL_DIAGNOSTIC_CODES.goalRequirementCoverageInvalid,
      `run ${runId} Goal Requirement Coverage is not a frozen run-scoped resource`,
    );
  }
  return canonicalDiagnostic(
    CANONICAL_DIAGNOSTIC_CODES.goalRequirementCoverageInvalid,
    `run ${runId} frozen Goal Requirement Coverage is incompatible with canonical Goal Design lineage`,
  );
}

async function persistFrozenCoverageDiagnosticPg(
  db: SouthstarDb,
  input: { runId: string; taskId?: string; rootSessionId?: string; attemptId?: string; handExecutionId?: string; now?: string },
  diagnostic: CanonicalDiagnostic,
): Promise<void> {
  await recordRuntimeExceptionInTxPg(db, {
    runId: input.runId,
    ...(input.taskId ? { taskId: input.taskId } : {}),
    ...(input.rootSessionId ? { sessionId: input.rootSessionId } : {}),
    ...(input.attemptId ? { attemptId: input.attemptId } : {}),
    ...(input.handExecutionId ? { handExecutionId: input.handExecutionId } : {}),
    source: "callback",
    kind: diagnostic.code === CANONICAL_DIAGNOSTIC_CODES.requirementEvaluatorResultIncompatible
      ? "callback_contract_violation"
      : "validation_failed",
    severity: "blocking",
    status: "blocked",
    observedAt: input.now ?? new Date().toISOString(),
    evidenceRefs: [diagnostic.message],
    providerEvidence: diagnostic,
  });
}

type CoverageResourceRow = {
  resource_key: string;
  run_id: string | null;
  scope: string;
  status: string;
  payload_json: unknown;
};

function loadEffectiveCoverage(
  rows: CoverageResourceRow[],
  runId: string,
  goalContract: GoalContractV1,
  manifest: SouthstarWorkflowManifest,
  baseCoverage: GoalRequirementCoverageV2,
): GoalRequirementCoverageV2 {
  let effective = baseCoverage;
  for (const row of rows) {
    const payload = asRecord(row.payload_json);
    const targetRequirementIds = stringArray(payload.targetRequirementIds).sort();
    const repairCoverage = asRecord(payload.repairCoverage);
    const storedEffective = asRecord(payload.effectiveCoverage);
    if (
      row.run_id !== runId
      || row.scope !== "run"
      || row.status !== "frozen"
      || payload.schemaVersion !== "southstar.goal_requirement_coverage_revision.v1"
      || payload.baseCoverageResourceKey !== runId
      || payload.goalContractHash !== goalContractHash(goalContract)
      || payload.baseCoverageHash !== contentHashForPayload(effective)
      || targetRequirementIds.length === 0
      || repairCoverage.schemaVersion !== "southstar.goal_requirement_coverage.v2"
      || repairCoverage.goalContractHash !== goalContractHash(goalContract)
      || !Array.isArray(repairCoverage.entries)
      || !Array.isArray(storedEffective.entries)
      || payload.effectiveCoverageHash !== contentHashForPayload(storedEffective)
    ) throw new Error(`invalid Goal Requirement Coverage revision for run ${runId}: ${row.resource_key}`);
    const repairEntries = repairCoverage.entries.map(asRecord);
    if (
      repairEntries.length !== targetRequirementIds.length
      || repairEntries.map((entry) => nonEmptyString(entry.requirementId)).sort().join("\u0000") !== targetRequirementIds.join("\u0000")
    ) throw new Error(`invalid Goal Requirement Coverage revision targets for run ${runId}: ${row.resource_key}`);
    const replacement = new Map(repairEntries.map((entry) => [entry.requirementId as string, entry]));
    const expected = {
      ...effective,
      entries: effective.entries.map((entry) => replacement.get(entry.requirementId) ?? entry),
    };
    if (contentHashForPayload(expected) !== contentHashForPayload(storedEffective)) {
      throw new Error(`invalid Goal Requirement Coverage revision fold for run ${runId}: ${row.resource_key}`);
    }
    effective = parseCoverage(storedEffective, runId, goalContract, manifest);
  }
  return effective;
}

function parseCoverage(
  value: unknown,
  runId: string,
  goalContract: GoalContractV1,
  manifest: SouthstarWorkflowManifest,
): GoalRequirementCoverageV2 {
  const fail = (path: string): never => {
    throw new Error(`invalid Goal Requirement Coverage for run ${runId}: ${path}`);
  };
  const rawCoverage = asRecord(value);
  if (rawCoverage.schemaVersion !== "southstar.goal_requirement_coverage.v2") fail("schemaVersion");
  const rawEntries = rawCoverage.entries;
  const entries = Array.isArray(rawEntries) ? rawEntries : fail("entries");
  for (const [index, rawEntry] of entries.entries()) {
    const entry = asRecord(rawEntry);
    for (const key of [
      "producerTaskIds",
      "artifactRefs",
      "evaluatorTaskIds",
      "evaluatorProfileRefs",
    ]) {
      if (!Array.isArray(entry[key])) fail(`entries[${index}].${key}`);
    }
    if (entry.evidenceTaskIds !== undefined && !Array.isArray(entry.evidenceTaskIds)) {
      fail(`entries[${index}].evidenceTaskIds`);
    }
  }
  const coverage = storedGoalRequirementCoverage(value);
  if (!coverage) throw new Error(`invalid Goal Requirement Coverage for run ${runId}: stored projection`);
  const requirements = new Map(goalContract.requirements.map((requirement) => [requirement.id, requirement]));
  const criteria = new Map(goalContract.requirements.flatMap((requirement) => requirement.acceptanceCriteria.map((criterion) => [criterion.id, criterion] as const)));
  for (const acceptance of coverage.assuranceRiskAcceptances ?? []) {
    const criterion = criteria.get(acceptance.criterionId);
    if (!criterion
      || criterion.version !== acceptance.criterionVersion
      || criterion.requiredAssurance.length !== 1
      || acceptance.omittedAssurance.length !== 1
      || criterion.requiredAssurance[0] !== acceptance.omittedAssurance[0]) {
      fail(`assuranceRiskAcceptances contains a stale or mismatched Criterion ${acceptance.criterionId}`);
    }
  }
  const manifestTasks = new Map(manifest.tasks.map((task) => [task.id, task]));
  const manifestTaskIds = new Set(manifestTasks.keys());
  const seenRequirements = new Set<string>();
  for (const [index, entry] of coverage.entries.entries()) {
    const path = `entries[${index}]`;
    const requirement = requirements.get(entry.requirementId);
    if (!requirement) throw new Error(`invalid Goal Requirement Coverage for run ${runId}: ${path}.requirementId references unknown Goal Contract requirement`);
    seenRequirements.add(entry.requirementId);
    const blockingCriterionIds = new Set(requirement.acceptanceCriteria
      .filter((criterion) => criterion.blocking)
      .map((criterion) => criterion.id));
    const requiresBlockingCoverage = blockingCriterionIds.size > 0;
    for (const key of ["producerTaskIds", "artifactRefs", "evaluatorTaskIds", "evaluatorProfileRefs"] as const) {
      const values = entry[key];
      if (requiresBlockingCoverage && values.length === 0) fail(`${path}.${key}`);
    }
    const hasCriterionCoverage = entry.criterionBindings.length > 0;
    const riskAcceptedChecks = new Set((coverage.assuranceRiskAcceptances ?? [])
      .filter((acceptance) => acceptance.criterionVersion > 0 && acceptance.omittedAssurance.length === 1)
      .map((acceptance) => `${acceptance.criterionId}::${acceptance.criterionVersion}::${acceptance.omittedAssurance[0]}`));
    for (const criterion of requirement.acceptanceCriteria) {
      const hasBinding = entry.criterionBindings.some((binding) => binding.criterionId === criterion.id);
      const accepted = riskAcceptedChecks.has(`${criterion.id}::${criterion.version}::${criterion.requiredAssurance[0]}`);
      if (criterion.blocking && !hasBinding && !accepted) fail(`${path}.criterionBindings missing Criterion ${criterion.id}`);
    }
    if (hasCriterionCoverage) {
      const criteriaById = new Map(requirement.acceptanceCriteria.map((criterion) => [criterion.id, criterion]));
      const childCheckKeys = entry.criterionBindings.map((binding) => criterionValidationCheckKey(
        binding.criterionId,
        binding.verificationMode,
      ));
      if (new Set(childCheckKeys).size !== childCheckKeys.length) fail(`${path}.criterionBindings`);
      const childCriterionIds = [...new Set(entry.criterionBindings.map((binding) => binding.criterionId))];
      if (JSON.stringify(childCriterionIds) !== JSON.stringify(entry.criterionIds)) fail(`${path}.criterionIds`);
      const childClaims = childCriterionIds.map((criterionId) => criteriaById.get(criterionId)?.observableClaim);
      if (childClaims.some((claim) => claim === undefined)
        || JSON.stringify(childClaims) !== JSON.stringify(entry.acceptanceCriteria)
      ) fail(`${path}.acceptanceCriteria`);
      for (const [criterionIndex, binding] of entry.criterionBindings.entries()) {
        const criterion = criteriaById.get(binding.criterionId);
        if (!criterion
          || binding.criterionVersion !== criterion.version
          || binding.blocking !== criterion.blocking
          || criterion.requiredAssurance.length !== 1
          || criterion.requiredAssurance[0] !== binding.verificationMode
        ) fail(`${path}.criterionBindings[${criterionIndex}]`);
      }
      for (const criterion of requirement.acceptanceCriteria) {
        const modes = new Set(entry.criterionBindings
          .filter((binding) => binding.criterionId === criterion.id)
          .map((binding) => binding.verificationMode));
        const accepted = riskAcceptedChecks.has(`${criterion.id}::${criterion.version}::${criterion.requiredAssurance[0]}`);
        if (!accepted && criterion.blocking && (criterion.requiredAssurance.length !== 1
          || !modes.has(criterion.requiredAssurance[0]!))) {
          fail(`${path}.criterionBindings missing required assurance for ${criterion.id}`);
        }
      }
      if ([...blockingCriterionIds].some((criterionId) => !childCriterionIds.includes(criterionId))) {
        fail(`${path}.criterionBindings missing blocking Criterion`);
      }
      const validationBindingId = entry.validationBindingId ?? fail(`${path}.validationBindingId`);
      if (!sameStringValues(entry.evaluatorProfileRefs, entry.criterionBindings.map((binding) => binding.evaluatorProfileRef))) {
        fail(`${path}.evaluatorProfileRefs`);
      }
      if (!sameStringValues(entry.evaluatorProfileVersionRefs, entry.criterionBindings.map((binding) => binding.evaluatorProfileVersionRef))) {
        fail(`${path}.evaluatorProfileVersionRefs`);
      }
      if (!sameStringValues(entry.artifactContractRefs ?? [], entry.criterionBindings.map((binding) => binding.artifactContractRef))) {
        fail(`${path}.artifactContractRefs`);
      }
      for (const binding of entry.criterionBindings) {
        const profileRef = binding.evaluatorProfileRef;
        const profileVersionRef = binding.evaluatorProfileVersionRef;
        const pipeline = (manifest.evaluatorPipelines ?? []).find((candidate) =>
          normalizeRequirementEvidenceRef(candidate.libraryObjectRef ?? candidate.id, "evaluator")
            === normalizeRequirementEvidenceRef(profileRef, "evaluator")
            && candidate.libraryVersionRef === profileVersionRef
        ) ?? fail(`manifest is missing frozen evaluator pipeline ${profileRef}@${profileVersionRef}`);
        if (!pipeline.validationBindingIds?.includes(validationBindingId)) {
          fail(`manifest evaluator pipeline is missing validation binding ${validationBindingId}`);
        }
        const step = pipeline.evaluators.find((candidate) => {
          const config = asRecord(candidate.config);
          return config.validationBindingId === validationBindingId
            && config.criterionId === binding.criterionId
            && config.verificationMode === binding.verificationMode;
        }) ?? fail(`manifest evaluator pipeline is missing criterion ${binding.criterionId}`);
        const config = asRecord(step.config);
        if (
          step.required !== binding.blocking
          || config.procedureRef !== binding.procedureRef
          || (binding.procedureVersionRef !== undefined && config.procedureVersionRef !== binding.procedureVersionRef)
          || (binding.oracleRef !== undefined && (config.oracleRef !== binding.oracleRef || config.oracleVersionRef !== binding.oracleVersionRef))
          || config.verificationMode !== binding.verificationMode
        ) fail(`manifest evaluator criterion ${binding.criterionId} does not match frozen Criterion binding`);
        if (binding.blocking && !entry.evaluatorTaskIds.some((taskId) => {
          const task = manifestTasks.get(taskId);
          return normalizeRequirementEvidenceRef(task?.evaluatorPipelineRef ?? "", "evaluator")
            === normalizeRequirementEvidenceRef(pipeline.id, "evaluator");
        })) fail(`no evaluator task is bound to blocking Criterion ${binding.criterionId}`);
      }
    } else if (
      entry.acceptanceCriteria.length > 0
      || entry.criterionIds.length > 0
      || entry.evaluatorProfileRefs.length > 0
      || entry.evaluatorProfileVersionRefs.length > 0
      || (entry.artifactContractRefs?.length ?? 0) > 0
      || entry.validationBindingId !== undefined
    ) {
      fail(`${path} has partial criterion coverage`);
    }
    for (const producerTaskId of entry.producerTaskIds) {
      if (!manifestTaskIds.has(producerTaskId)) fail(`manifest is missing producer task ${producerTaskId}`);
    }
    for (const evidenceTaskId of entry.evidenceTaskIds ?? []) {
      if (!manifestTaskIds.has(evidenceTaskId)) fail(`manifest is missing evidence task ${evidenceTaskId}`);
    }
    const coverageArtifactRefs = new Set(
      [...entry.producerTaskIds, ...(entry.evidenceTaskIds ?? [])].flatMap((producerTaskId) =>
        (manifestTasks.get(producerTaskId)?.requiredArtifactRefs ?? [])
          .map(canonicalContractRef)
      ),
    );
    for (const artifactRef of entry.artifactRefs) {
      if (!coverageArtifactRefs.has(canonicalContractRef(artifactRef))) {
        fail(`artifact ref ${artifactRef} is not declared by a producer or evidence task`);
      }
    }
    for (const evaluatorTaskId of entry.evaluatorTaskIds) {
      if (!manifestTaskIds.has(evaluatorTaskId)) fail(`manifest is missing evaluator task ${evaluatorTaskId}`);
    }
  }
  for (const requirement of goalContract.requirements) {
    if (requirement.acceptanceCriteria.some((criterion) => criterion.blocking) && !seenRequirements.has(requirement.id)) {
      fail(`missing blocking requirement ${requirement.id}`);
    }
  }
  return coverage;
}

function resolveEvaluatorProfileRef(
  manifest: SouthstarWorkflowManifest,
  entry: CoverageEntry,
  taskId: string,
): string {
  const profiles = uniqueSorted(entry.evaluatorProfileRefs);
  const task = manifest.tasks.find((candidate) => candidate.id === taskId);
  if (!task) throw new Error(`manifest is missing evaluator task ${taskId}`);
  const manifestRef = nonEmptyString(task.evaluatorPipelineRef);
  const matched = manifestRef
    ? profiles.find((profile) => profile.replace(/^evaluator\./, "") === manifestRef.replace(/^evaluator\./, ""))
    : undefined;
  if (matched) return matched;
  if (manifestRef) {
    throw new Error(`evaluator profile ${manifestRef} does not match frozen coverage for task ${taskId}`);
  }
  if (profiles.length !== 1) {
    throw new Error(`requirement ${entry.requirementId} has no unambiguous evaluator profile for task ${taskId}`);
  }
  return profiles[0]!;
}

function criterionBindingsForEvaluator(
  manifest: SouthstarWorkflowManifest,
  entry: CoverageEntry,
  taskId: string,
  evaluatorProfileRef: string,
): CoverageEntry["criterionBindings"] {
  const task = manifest.tasks.find((candidate) => candidate.id === taskId);
  if (!task) throw new Error(`manifest is missing evaluator task ${taskId}`);
  const ownedCriteria = new Map(task.resultContract.decisionBindings.map((binding) => [
    binding.criterionId,
    binding.requirementId,
  ]));
  if (ownedCriteria.size === 0) {
    throw new Error(`evaluator task ${taskId} has no frozen decision bindings`);
  }
  const normalizedProfileRef = normalizeRequirementEvidenceRef(evaluatorProfileRef, "evaluator");
  const pipeline = (manifest.evaluatorPipelines ?? []).find((candidate) => (
    normalizeRequirementEvidenceRef(candidate.libraryObjectRef ?? candidate.id, "evaluator") === normalizedProfileRef
  ));
  if (!pipeline?.libraryVersionRef) {
    throw new Error(`manifest is missing frozen evaluator pipeline ${evaluatorProfileRef} for task ${taskId}`);
  }
  const bindings = entry.criterionBindings.filter((binding) => (
    normalizeRequirementEvidenceRef(binding.evaluatorProfileRef, "evaluator") === normalizedProfileRef
    && binding.evaluatorProfileVersionRef === pipeline.libraryVersionRef
    && ownedCriteria.get(binding.criterionId) === entry.requirementId
  ));
  if (bindings.length === 0) {
    throw new Error(`task ${taskId} has no frozen Criterion binding for ${evaluatorProfileRef}@${pipeline.libraryVersionRef}`);
  }
  return bindings;
}

async function assertExecutionIdentityPg(
  db: SouthstarDb,
  input: EvaluatorCallbackIdentity,
  context: FrozenCoverageContext,
  entries: CoverageEntry[],
): Promise<void> {
  const attemptId = nonEmptyString(input.attemptId);
  const prefix = `evaluator execution identity ${input.runId}/${input.taskId}/${input.attemptId ?? "missing"}`;
  if (!attemptId) throw new Error(`${prefix}: explicit attemptId is required`);

  const task = await db.one<{ root_session_id: string | null }>(
    "select root_session_id from southstar.workflow_tasks where run_id = $1 and id = $2",
    [input.runId, input.taskId],
  );
  if (task.root_session_id !== input.rootSessionId) throw new Error(`${prefix}: sessionId does not match current task session`);

  const intentKey = `task-intent:${input.runId}:${input.taskId}:${attemptId}`;
  const latestIntent = await db.maybeOne<{ resource_key: string }>(
    `select resource_key
       from southstar.runtime_resources
      where run_id = $1 and task_id = $2 and resource_type = 'task_execution_intent'
      order by created_at desc, resource_key desc
      limit 1`,
    [input.runId, input.taskId],
  );
  const intent = await getResourceByKeyPg(db, "task_execution_intent", intentKey);
  if (!intent || latestIntent?.resource_key !== intentKey) {
    throw new Error(`${prefix}: missing persisted execution binding for current attempt`);
  }
  assertResourceTuple(prefix, intent, input, "task");
  const intentPayload = asRecord(intent.payload);
  if (
    intentPayload.runId !== input.runId
    || intentPayload.taskId !== input.taskId
    || intentPayload.sessionId !== input.rootSessionId
    || intentPayload.attemptId !== attemptId
    || !nonEmptyString(intentPayload.handProviderId)
  ) throw new Error(`${prefix}: task execution intent tuple mismatch`);

  const handExecution = await getResourceByKeyPg(db, "hand_execution", input.handExecutionId);
  if (!handExecution) throw new Error(`${prefix}: hand execution is missing`);
  assertResourceTuple(prefix, handExecution, input, "hand");
  const handPayload = asRecord(handExecution.payload);
  if (
    handPayload.schemaVersion !== "southstar.runtime.hand_execution.v1"
    || handPayload.handExecutionId !== input.handExecutionId
    || handPayload.providerId !== intentPayload.handProviderId
    || handPayload.runId !== input.runId
    || handPayload.taskId !== input.taskId
    || handPayload.sessionId !== input.rootSessionId
    || handPayload.attemptId !== attemptId
    || handPayload.status !== handExecution.status
  ) throw new Error(`${prefix}: hand execution tuple mismatch`);

  const bindingKey = `executor-${input.runId}-${input.taskId}-${attemptId}`;
  const executorBinding = await getResourceByKeyPg(db, "executor_binding", bindingKey);
  if (executorBinding) {
    assertResourceTuple(prefix, executorBinding, input, "executor", false);
    const payload = asRecord(executorBinding.payload);
    if (
      payload.runId !== input.runId
      || payload.taskId !== input.taskId
      || payload.attemptId !== attemptId
      || payload.executorType !== "tork"
    ) throw new Error(`${prefix}: executor binding tuple mismatch`);
  }

  const envelopeKey = `task-envelope-${input.runId}-${input.taskId}-${attemptId}`;
  const taskEnvelope = await getResourceByKeyPg(db, "task_envelope", envelopeKey);
  if (!taskEnvelope || taskEnvelope.status !== "materialized") throw new Error(`${prefix}: task envelope is missing`);
  assertResourceTuple(prefix, taskEnvelope, input, "task");
  const envelope = asRecord(asRecord(taskEnvelope.payload).envelope);
  const envelopeSession = asRecord(envelope.session);
  const contextPacket = asRecord(envelope.contextPacket);
  if (
    envelope.runId !== input.runId
    || envelope.taskId !== input.taskId
    || envelopeSession.sessionId !== input.rootSessionId
    || (contextPacket.rootSessionId !== undefined && contextPacket.rootSessionId !== input.rootSessionId)
  ) throw new Error(`${prefix}: task envelope tuple mismatch`);
  const executedProfile = nonEmptyString(asRecord(envelope.evaluatorPipeline).id);
  if (!executedProfile) throw new Error(`${prefix}: task envelope evaluator profile is missing`);
  for (const entry of entries) {
    const expectedProfile = resolveEvaluatorProfileRef(context.manifest, entry, input.taskId);
    if (normalizeRequirementEvidenceRef(executedProfile, "evaluator") !== normalizeRequirementEvidenceRef(expectedProfile, "evaluator")) {
      throw new Error(`executed evaluator profile ${executedProfile} does not match frozen coverage for task ${input.taskId}`);
    }
  }
}

function assertResourceTuple(
  prefix: string,
  resource: { runId?: string; taskId?: string; sessionId?: string; scope: string },
  input: EvaluatorCallbackIdentity,
  scope: string,
  requireSession = true,
): void {
  if (
    resource.runId !== input.runId
    || resource.taskId !== input.taskId
    || (requireSession && resource.sessionId !== input.rootSessionId)
    || resource.scope !== scope
  ) throw new Error(`${prefix}: persisted ${scope} resource tuple mismatch`);
}

function parseManifest(value: unknown, runId: string): SouthstarWorkflowManifest {
  const manifest = asRecord(value);
  if (manifest.schemaVersion !== "southstar.v2" || !Array.isArray(manifest.tasks)) {
    throw new Error(`invalid Goal Requirement Coverage for run ${runId}: workflow manifest`);
  }
  if (manifest.tasks.some((task) => !nonEmptyString(asRecord(task).id))) {
    throw new Error(`invalid Goal Requirement Coverage for run ${runId}: workflow manifest tasks`);
  }
  return value as SouthstarWorkflowManifest;
}

function canonicalContractRef(ref: string): string {
  return normalizeRequirementEvidenceRef(ref, "artifact");
}

export function normalizeRequirementEvidenceRef(value: string, namespace: "artifact" | "evaluator"): string {
  return value.replace(new RegExp(`^${namespace}[.:]`), "");
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.length > 0)
    : [];
}

function uniqueSorted(values: string[]): string[] {
  return [...new Set(values)].sort();
}

function uniqueInOrder(values: string[]): string[] {
  return [...new Set(values)];
}

function sameStringValues(left: string[], right: string[]): boolean {
  return uniqueSorted(left).join("\u0000") === uniqueSorted(right).join("\u0000");
}
