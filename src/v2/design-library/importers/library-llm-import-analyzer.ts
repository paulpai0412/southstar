import {
  type LibraryImportCandidate,
  type LibraryImportCandidateCoverageTarget,
  type LibraryImportCandidateKind,
  type LibraryImportCoverageConstraint,
  type LibraryImportEdgeType,
  type LibraryImportProposedEdge,
} from "./library-candidate-extractor.ts";
import type { LibraryImportSourceDocument } from "./library-source-fetcher.ts";
import type { LibraryDefinitionKind, LibraryDefinitionStatus, LibraryEdgeType } from "../types.ts";
import type { PiPlannerResponseSchema } from "../../planner/types.ts";
import {
  LIBRARY_VALIDATION_EVIDENCE_KINDS,
  LIBRARY_VERIFICATION_MODES,
  normalizeLibraryImportCandidateKindFields,
  REQUIREMENT_EVALUATOR_RESULT_SCHEMA_REF,
} from "./library-import-candidate-schema.ts";
import { PI_RUNTIME_TOOL_NAMES } from "../../harness/pi-runtime-tools.ts";
export { LIBRARY_VALIDATION_EVIDENCE_KINDS, LIBRARY_VERIFICATION_MODES } from "./library-import-candidate-schema.ts";

const ALLOWED_ONTOLOGY_EDGE_TYPES: LibraryImportEdgeType[] = [
  "belongs_to_domain",
  "has_capability",
  "provides",
  "uses",
  "requires",
  "conflicts_with",
  "precedes",
  "workflow_precedes",
  "unblocks",
  "validates",
  "reviews",
  "produces",
  "consumes",
  "similar_to",
  "substitutes",
  "complements",
  "incompatible_with",
  "requires_approval",
  "requires_secret_group",
  "requires_secret",
];
const MAX_PROMPT_DOCUMENT_CHARS = 120_000;
const MAX_DOCUMENT_EXCERPT_CHARS = 1_200;

const LIBRARY_IMPORT_RUNTIME_ROLE_RESPONSE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    "id", "responsibility", "defaultAgentProfileRef", "allowedAgentProfileRefs",
    "artifactInputs", "artifactOutputs", "stopAuthority",
  ],
  properties: {
    id: { type: "string", minLength: 1 },
    responsibility: { type: "string", minLength: 1 },
    defaultAgentProfileRef: { type: "string", minLength: 1 },
    allowedAgentProfileRefs: { type: "array", items: { type: "string", minLength: 1 } },
    artifactInputs: { type: "array", items: { type: "string", minLength: 1 } },
    artifactOutputs: { type: "array", items: { type: "string", minLength: 1 } },
    stopAuthority: { type: "string", enum: ["none", "can-suggest", "can-accept", "can-reject"] },
  },
} as const;

/** Structured output contract used by the Pi-backed Library import analyzer. */
export const LIBRARY_IMPORT_CANDIDATE_RESPONSE_SCHEMA: PiPlannerResponseSchema = {
  name: "southstar_library_import_candidates",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["candidates"],
    properties: {
      candidates: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["objectKey", "kind", "title", "selectedByDefault"],
          properties: {
            objectKey: { type: "string", minLength: 1 },
            kind: { type: "string", enum: ["agent", "skill", "mcp", "tool", "domain", "capability", "artifact", "evaluator"] },
            title: { type: "string", minLength: 1 },
            scope: { type: "string", minLength: 1 },
            domain: { type: "string", minLength: 1 },
            displayDomain: { type: "string", minLength: 1 },
            classificationReason: { type: "string", minLength: 1 },
            sourcePath: { type: "string", minLength: 1 },
            selectedByDefault: { type: "boolean" },
            confidence: { type: "number", minimum: 0, maximum: 1 },
            description: { type: "string", minLength: 1 },
            runtimeRole: LIBRARY_IMPORT_RUNTIME_ROLE_RESPONSE_SCHEMA,
            semanticTags: { type: "array", items: { type: "string", minLength: 1 } },
            aliases: { type: "array", items: { type: "string", minLength: 1 } },
            requiredOperations: { type: "array", items: { type: "string", minLength: 1 } },
            operations: { type: "array", items: { type: "string", minLength: 1 } },
            runtimeToolNames: { type: "array", items: { type: "string", minLength: 1 } },
            artifactType: { type: "string", minLength: 1 },
            mediaTypes: { type: "array", items: { type: "string", minLength: 1 } },
            evidenceKinds: { type: "array", items: { type: "string", minLength: 1 } },
            validationRules: { type: "array", items: { type: "string", minLength: 1 } },
            schemaRef: { type: "string", minLength: 1 },
            requiredFields: { type: "array", items: { type: "string", minLength: 1 } },
            evidenceFields: { type: "array", items: { type: "string", minLength: 1 } },
            provenanceRequirements: { type: "array", items: { type: "string", minLength: 1 } },
            validatesArtifactRefs: { type: "array", items: { type: "string", minLength: 1 } },
            requiredInputs: { type: "array", items: { type: "string", minLength: 1 } },
            verificationModes: { type: "array", items: { type: "string", minLength: 1 } },
            verificationProcedures: { type: "array", items: { type: "object" } },
            evaluators: { type: "array", items: { type: "object" } },
            onFailure: { type: "object" },
            independencePolicy: { type: "string", enum: ["independent"] },
            resultSchemaRef: { type: "string", minLength: 1 },
            failureClassifications: { type: "array", items: { type: "string", minLength: 1 } },
          },
        },
      },
      candidateCoverageTargets: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["candidateObjectKey", "gapRef", "requirementId", "criterionIds"],
          properties: {
            candidateObjectKey: { type: "string", minLength: 1 },
            gapRef: { type: "string", minLength: 1 },
            requirementId: { type: "string", minLength: 1 },
            criterionIds: { type: "array", items: { type: "string", minLength: 1 } },
          },
        },
      },
      proposedEdges: { type: "array", items: { type: "object" } },
      edges: { type: "array", items: { type: "object" } },
    },
  },
};

export type LibraryImportLlmProvider = (input: {
  prompt: string;
  scope: string;
  documents: LibraryImportSourceDocument[];
  requestPrompt?: string;
  sourceRepoPath?: string;
  responseSchema?: PiPlannerResponseSchema;
}) => Promise<string>;

export type LibraryImportLlmAnalysisResult = {
  candidates: LibraryImportCandidate[];
  candidateCoverageTargets: LibraryImportCandidateCoverageTarget[];
  proposedEdges: LibraryImportProposedEdge[];
};

export type LibraryImportProposalValidator = (proposal: {
  candidates: LibraryImportCandidate[];
  candidateCoverageTargets: LibraryImportCandidateCoverageTarget[];
}) => void | Promise<void>;

export type LibraryImportOntologyAnalysisResult = {
  proposedEdges: LibraryImportProposedEdge[];
};

export type LibraryImportOntologyExistingGraphNode = {
  objectKey: string;
  objectKind: LibraryDefinitionKind;
  status: LibraryDefinitionStatus;
  title?: string;
  scope?: string;
  summary?: string;
  headVersionId?: string | null;
};

export type LibraryImportOntologyExistingGraphEdge = {
  fromObjectKey: string;
  edgeType: LibraryEdgeType;
  toObjectKey: string;
  scope?: string;
  weight?: number;
};

export type LibraryImportOntologyExistingGraph = {
  nodes: LibraryImportOntologyExistingGraphNode[];
  edges: LibraryImportOntologyExistingGraphEdge[];
};

export async function analyzeLibraryImportWithLlm(input: {
  documents: LibraryImportSourceDocument[];
  scope: string;
  llmProvider?: LibraryImportLlmProvider;
  requestPrompt?: string;
  sourceRepoPath?: string;
  coverageConstraints?: LibraryImportCoverageConstraint[];
  maxRepairAttempts?: number;
  proposalValidator?: LibraryImportProposalValidator;
  progress?: (progress: { event: string; data: Record<string, unknown> }) => void;
}): Promise<LibraryImportLlmAnalysisResult> {
  const result = await analyzeLibraryImportCandidateResultWithLlm(input);
  return {
    candidates: result.candidates,
    candidateCoverageTargets: result.candidateCoverageTargets,
    proposedEdges: [],
  };
}

export async function analyzeLibraryImportCandidatesWithLlm(input: {
  documents: LibraryImportSourceDocument[];
  scope: string;
  llmProvider?: LibraryImportLlmProvider;
  requestPrompt?: string;
  sourceRepoPath?: string;
  coverageConstraints?: LibraryImportCoverageConstraint[];
  maxRepairAttempts?: number;
  proposalValidator?: LibraryImportProposalValidator;
  progress?: (progress: { event: string; data: Record<string, unknown> }) => void;
}): Promise<LibraryImportCandidate[]> {
  return (await analyzeLibraryImportCandidateResultWithLlm(input)).candidates;
}

export async function analyzeLibraryImportCandidateResultWithLlm(input: {
  documents: LibraryImportSourceDocument[];
  scope: string;
  llmProvider?: LibraryImportLlmProvider;
  requestPrompt?: string;
  sourceRepoPath?: string;
  coverageConstraints?: LibraryImportCoverageConstraint[];
  maxRepairAttempts?: number;
  proposalValidator?: LibraryImportProposalValidator;
  progress?: (progress: { event: string; data: Record<string, unknown> }) => void;
}): Promise<{ candidates: LibraryImportCandidate[]; candidateCoverageTargets: LibraryImportCandidateCoverageTarget[] }> {
  if (!input.llmProvider) {
    throw new Error("library import analysis requires an LLM provider");
  }

  const basePrompt = buildLibraryImportCandidatePrompt(input.documents, input.scope, {
    requestPrompt: input.requestPrompt,
    sourceRepoPath: input.sourceRepoPath,
    coverageConstraints: input.coverageConstraints,
  });
  const maxRepairAttempts = normalizedRepairAttempts(input.maxRepairAttempts);
  let prompt = basePrompt;
  let previousOutput = "";
  let previousIssue = "";
  for (let attempt = 0; attempt <= maxRepairAttempts; attempt += 1) {
    input.progress?.({
      event: attempt === 0 ? "library.import.candidates.llm.started" : "library.import.candidates.repair.started",
      data: { attempt: attempt + 1, maxAttempts: maxRepairAttempts + 1, ...(previousIssue ? { previousIssue } : {}) },
    });
    const raw = await input.llmProvider({
      scope: input.scope,
      documents: input.documents,
      requestPrompt: input.requestPrompt,
      sourceRepoPath: input.sourceRepoPath,
      prompt,
      responseSchema: LIBRARY_IMPORT_CANDIDATE_RESPONSE_SCHEMA,
    });
    previousOutput = raw;
    try {
      const analysis = normalizeLlmImportAnalysis(raw, {
        scope: input.scope,
        sourcePaths: new Set(input.documents.map((document) => document.path)),
        coverageConstraints: input.coverageConstraints,
      });
      await input.proposalValidator?.({
        candidates: analysis.candidates,
        candidateCoverageTargets: analysis.candidateCoverageTargets,
      });
      input.progress?.({
        event: "library.import.candidates.validated",
        data: {
          attempt: attempt + 1,
          candidateCount: analysis.candidates.length,
          coverageTargetCount: analysis.candidateCoverageTargets.length,
        },
      });
      return {
        candidates: analysis.candidates,
        candidateCoverageTargets: analysis.candidateCoverageTargets,
      };
    } catch (error) {
      previousIssue = error instanceof Error ? error.message : String(error);
      input.progress?.({
        event: "library.import.candidates.validation_failed",
        data: { attempt: attempt + 1, issue: previousIssue, repairable: attempt < maxRepairAttempts },
      });
      if (attempt >= maxRepairAttempts) throw error;
      prompt = buildLibraryImportRepairPrompt(basePrompt, previousOutput, previousIssue);
    }
  }
  throw new Error("library import candidate analysis exhausted without a validated proposal");
}

export async function analyzeLibraryImportOntologyWithLlm(input: {
  candidates: LibraryImportCandidate[];
  scope: string;
  llmProvider?: LibraryImportLlmProvider;
  requestPrompt?: string;
  sourceRepoPath?: string;
  documents?: LibraryImportSourceDocument[];
  existingGraph?: LibraryImportOntologyExistingGraph;
}): Promise<LibraryImportProposedEdge[]> {
  return (await analyzeLibraryImportOntologyResultWithLlm(input)).proposedEdges;
}

export async function analyzeLibraryImportOntologyResultWithLlm(input: {
  candidates: LibraryImportCandidate[];
  scope: string;
  llmProvider?: LibraryImportLlmProvider;
  requestPrompt?: string;
  sourceRepoPath?: string;
  documents?: LibraryImportSourceDocument[];
  existingGraph?: LibraryImportOntologyExistingGraph;
}): Promise<LibraryImportOntologyAnalysisResult> {
  if (!input.llmProvider) {
    throw new Error("library import ontology analysis requires an LLM provider");
  }
  const documents = input.documents ?? [];
  const raw = await input.llmProvider({
    scope: input.scope,
    documents,
    requestPrompt: input.requestPrompt,
    sourceRepoPath: input.sourceRepoPath,
    prompt: buildLibraryImportOntologyPrompt(input.candidates, input.scope, {
      requestPrompt: input.requestPrompt,
      sourceRepoPath: input.sourceRepoPath,
      existingGraph: input.existingGraph,
    }),
  });
  const candidateKeys = new Set(input.candidates.map((candidate) => candidate.objectKey));
  const value = safeJsonParse(raw);
  const proposedEdges = normalizeEdges(
    edgeArrayFromRecord(isRecord(value)
      ? value as Record<string, unknown>
      : {}),
    candidateKeys,
    { existingObjectKeys: new Set((input.existingGraph?.nodes ?? []).map((node) => node.objectKey)) },
  );
  return { proposedEdges };
}

export function buildLibraryImportAnalysisPrompt(
  documents: LibraryImportSourceDocument[],
  scope: string,
  options: { requestPrompt?: string; sourceRepoPath?: string; coverageConstraints?: LibraryImportCoverageConstraint[] } = {},
): string {
  return buildLibraryImportCandidatePrompt(documents, scope, options);
}

export function buildLibraryImportCandidatePrompt(
  documents: LibraryImportSourceDocument[],
  scope: string,
  options: { requestPrompt?: string; sourceRepoPath?: string; coverageConstraints?: LibraryImportCoverageConstraint[] } = {},
): string {
  const manifest = documents.map((document) => `- ${document.path}: ${document.label}`).join("\n");
  const excerpts = renderDocumentExcerpts(documents);
  const requestSection = options.requestPrompt
    ? ["UserImportRequest:", options.requestPrompt].join("\n")
    : "";
  const repoPathSection = options.sourceRepoPath
    ? [
      "LocalRepositoryPath:",
      options.sourceRepoPath,
      "Use this local repository path as the primary source of truth. Inspect the repository contents yourself before selecting candidates. Do not rely on path names alone.",
    ].join("\n")
    : "";
  const coverageConstraints = options.coverageConstraints ?? [];
  const coverageSection = coverageConstraints.length > 0
    ? [
      "GoalValidationCoverageConstraints:",
      JSON.stringify(coverageConstraints),
      "This is one complete proposal for the current validation resolution. Return candidateCoverageTargets with one or more entries for every constraint where blocking=true.",
      "Treat requirementStatement, criterionStatements, expectedOutcomeArtifacts, and verificationIntent in each constraint as authoritative semantic requirements. They are included here so no Requirement meaning depends on a truncated source excerpt.",
      "Each target must use an exact candidateObjectKey from candidates, exact gapRef and requirementId from GoalValidationCoverageConstraints, and criterionIds drawn only from that constraint. Across the targets for a blocking gap, cover every criterionId in that constraint.",
      "For every blocking Requirement, the targeted candidates must contain a complete compatible artifact/evaluator pair. Both contracts and at least one evaluator procedure must cover all requiredEvidenceKinds for that Requirement, and the evaluator validatesArtifactRefs must include the targeted artifact objectKey.",
      "Coverage is validated by running the same Goal Validation resolver used after installation. A target is not proof by itself: artifactType, schemaRef, requiredFields, validationRules, evaluator inputs, and procedure instructions must be semantically capable of verifying the supplied Requirement and criteria.",
      "Do not use a generic evidence bundle as a catch-all when the confirmed Requirement explicitly requires a domain outcome or a domain-specific persisted artifact. Reuse an existing compatible contract when possible; otherwise propose the narrowest reusable domain contract that actually exposes the required outcome.",
      "For every artifact/evaluator candidate targeted to a GoalValidationCoverageConstraint, include semanticTags: a non-empty array of short lower-case or kebab-case reusable outcome/domain concepts. These tags are reviewed by the user during import and are later checked against the confirmed Requirement; do not invent host-side vocabulary or copy technical ids.",
      "Target-entry rule: for each blocking constraint, emit one target entry for the selected artifact and a second target entry for the selected evaluator, using the exact same gapRef, requirementId, and complete criterionIds. The evaluator target is mandatory; do not target only the artifact, and do not target an evaluator that does not validate that exact artifact objectKey.",
      "Every proposed candidate must have at least one target. One reusable candidate may target multiple constraints. Do not copy these Goal-specific ids into candidate contract fields.",
      "Before returning, perform this host-equivalent closure check for every blocking constraint: choose an artifact whose evidenceKinds contains every requiredEvidenceKinds value; choose an evaluator whose validatesArtifactRefs contains that exact artifact key and whose evidenceKinds contains the same values; include a verification procedure whose checkKind is declared in verificationModes and whose allowedEvidenceKinds contains the same values; target both candidates across all required criterionIds. If any check fails, revise the candidate contract definitions before returning the JSON.",
      "Machine-readable closure obligations:",
      JSON.stringify(coverageConstraints.filter((constraint) => constraint.blocking).map((constraint) => ({
        gapRef: constraint.gapRef,
        requirementId: constraint.requirementId,
        criterionIds: constraint.criterionIds,
        requiredEvidenceKinds: constraint.requiredEvidenceKinds,
        artifactMustExpose: ["artifactType", "schemaRef", "requiredFields", "evidenceFields", "validationRules", "evidenceKinds"],
        evaluatorMustExpose: ["validatesArtifactRefs", "evidenceKinds", "verificationModes", "verificationProcedures", "independencePolicy", "resultSchemaRef"],
        procedureMustExpose: ["id", "checkKind", "instruction", "allowedEvidenceKinds"],
      }))),
    ].join("\n")
    : "Do not return candidateCoverageTargets for a general Library import that has no GoalValidationCoverageConstraints.";
  return [
    "Classify the requested repository/library source into Southstar library candidates.",
    "Return exactly one JSON object. No markdown, comments, or prose outside JSON.",
    "Use this shape: {\"candidates\":[{\"objectKey\":\"artifact.example\",\"kind\":\"artifact\",\"title\":\"Example\",\"scope\":\"engineering\",\"classificationReason\":\"...\",\"artifactType\":\"report\",\"mediaTypes\":[\"application/json\"],\"evidenceKinds\":[\"artifact-ref\"],\"validationRules\":[\"rule.example\"],\"schemaRef\":\"schema.example.v1\",\"requiredFields\":[\"summary\"],\"evidenceFields\":[],\"provenanceRequirements\":[\"workspace-artifact\"],\"selectedByDefault\":true}],\"candidateCoverageTargets\":[{\"candidateObjectKey\":\"artifact.example\",\"gapRef\":\"gap-...\",\"requirementId\":\"R1\",\"criterionIds\":[\"AC1\"]}]}",
    "Allowed candidate kinds: agent, skill, mcp, tool, domain, capability, artifact, evaluator.",
    "objectKey prefixes must match kind: agent.<slug>, skill.<slug>, mcp.<slug>, tool.<slug>, domain.<slug>, capability.<slug>, artifact.<slug>, evaluator.<slug>.",
    "For agent candidates, runtimeRole is required and must be an object with exactly id:string, responsibility:string, defaultAgentProfileRef:string, allowedAgentProfileRefs:string[], artifactInputs:string[], artifactOutputs:string[], and stopAuthority one of none|can-suggest|can-accept|can-reject. Do not return an executable agent candidate without this complete runtimeRole.",
    "For skill, mcp, and tool candidates, preserve a domain only when it is established by the source or the user request. Domain values are data, not a fixed runtime enum; unfamiliar values remain reviewable candidates and must not be silently discarded.",
    "Vocabulary candidate schemas are strict; omit fields that are not listed for that kind.",
    `tool requires operations:string[] and runtimeToolNames:string[]. runtimeToolNames values must be executable Pi tool names selected only from: ${PI_RUNTIME_TOOL_NAMES.join(", ")}. If the source does not establish a real mapping to one of those runtime tools, do not propose a tool candidate.`,
    "domain may include aliases:string[]. capability requires description:string and requiredOperations:string[].",
    "artifact requires artifactType:string, mediaTypes:string[], evidenceKinds:string[], validationRules:string[], schemaRef:string, requiredFields:string[], evidenceFields:string[] (it may be empty when evidence is represented only by artifact refs), provenanceRequirements:string[], and semanticTags:string[] when it targets a GoalValidationCoverageConstraint.",
    `evaluator requires validatesArtifactRefs:string[], requiredInputs:string[], evidenceKinds:string[], verificationModes:string[], verificationProcedures:{id:string,procedureVersionRef?:string,checkKind:string,instruction:string,allowedEvidenceKinds:string[],oracleRef?:string,oracleVersionRef?:string,parameterSchema?:Record<string,{type:'string'|'number'|'boolean'|'string[]'|'object',required?:boolean}>}[], independencePolicy:'independent', resultSchemaRef:'${REQUIREMENT_EVALUATOR_RESULT_SCHEMA_REF}', failureClassifications:string[], and semanticTags:string[] when it targets a GoalValidationCoverageConstraint.`,
    `evidenceKinds and allowedEvidenceKinds values are limited exactly to: ${LIBRARY_VALIDATION_EVIDENCE_KINDS.join(", ")}.`,
    `verificationModes and verificationProcedures.checkKind values are limited exactly to: ${LIBRARY_VERIFICATION_MODES.join(", ")}.`,
    "Every verification procedure checkKind must be declared in verificationModes, and every allowedEvidenceKinds value must also appear in the evaluator evidenceKinds.",
    "Artifact and evaluator candidates must describe reusable applicability: reusable evidence shapes, verification methods, and procedures that can serve more than one Goal Contract.",
    "Do not copy Goal-specific acceptance criteria, screen names, sample values, or one-off feature wording into reusable Library contracts. Goal-specific acceptance criteria remain in RequirementValidationBinding, not in artifact or evaluator candidates.",
    "A domain-specific contract is allowed only when the source establishes a reusable domain concept; do not turn the current Goal request itself into a permanent contract.",
    "Vocabulary candidates describe only concepts evidenced by UserImportRequest or source documents. Do not invent organization policy. status, schemaVersion, file path, and graph version are host-owned and must be omitted.",
    "If the user asks to import agents from a repo catalog, inspect the repo and return one agent candidate per real agent definition. Do not collapse many agents into a summary candidate.",
    "If the source is a skill repository, return one skill candidate per real skills/<slug>/SKILL.md definition using objectKey skill.<slug> and that SKILL.md as sourcePath. Do not collapse many skills into a summary candidate.",
    "For large repositories, first inspect repository catalog/index/list documents when present, then inspect representative linked definitions as needed before returning JSON.",
    "Treat LocalRepositoryPath as read-only for this analysis. Do not create, edit, delete, or install files while analyzing candidates.",
    coverageSection,
    `Scope: ${scope}`,
    requestSection,
    repoPathSection,
    "OptionalDocumentManifest:",
    manifest || "(none; inspect LocalRepositoryPath)",
    "",
    "OptionalDocumentContentExcerpts:",
    excerpts || "(none; inspect LocalRepositoryPath)",
  ].filter((line) => line.length > 0).join("\n");
}

export function buildLibraryImportOntologyPrompt(
  candidates: LibraryImportCandidate[],
  scope: string,
  options: {
    requestPrompt?: string;
    sourceRepoPath?: string;
    existingGraph?: LibraryImportOntologyExistingGraph;
  } = {},
): string {
  const requestSection = options.requestPrompt
    ? ["UserImportRequest:", options.requestPrompt].join("\n")
    : "";
  const repoPathSection = options.sourceRepoPath
    ? [
      "LocalRepositoryPath:",
      options.sourceRepoPath,
      "Use this local repository path as supporting evidence when deciding relationships. Treat it as read-only.",
    ].join("\n")
    : "";
  return [
    "Generate ontology edges for the selected Southstar library candidates and the existing approved Southstar library graph.",
    "Return exactly one JSON object. No markdown, comments, or prose outside JSON.",
    "Use this shape: {\"proposedEdges\":[{\"fromObjectKey\":\"agent.example\",\"edgeType\":\"uses\",\"toObjectKey\":\"skill.example\",\"confidence\":0.8,\"rationale\":\"...\"}]}",
    `Allowed ontology edges: ${ALLOWED_ONTOLOGY_EDGE_TYPES.join(", ")}.`,
    "Generate incremental ontology edges for the selected candidates. Relate new nodes to selected or existing approved nodes when evidence supports profile composition, workflow order, artifact flow, similarity, substitution, complementarity, risk, or conflict.",
    "At least one endpoint must be one of the selected candidates. Do not create edges where both endpoints are existing graph nodes.",
    "Only use endpoints from SelectedCandidates or ExistingApprovedGraphNodes. Omit uncertain edges.",
    `Scope: ${scope}`,
    requestSection,
    repoPathSection,
    "SelectedCandidates:",
    JSON.stringify(candidates.map((candidate) => ({
      objectKey: candidate.objectKey,
      kind: candidate.kind,
      title: candidate.title,
      sourcePath: candidate.sourcePath,
    }))),
    "ExistingApprovedGraphNodes:",
    JSON.stringify((options.existingGraph?.nodes ?? []).map((node) => ({
      objectKey: node.objectKey,
      objectKind: node.objectKind,
      title: node.title,
      scope: node.scope,
      summary: node.summary,
      headVersionId: node.headVersionId,
    }))),
    "ExistingApprovedGraphEdges:",
    JSON.stringify((options.existingGraph?.edges ?? []).map((edge) => ({
      fromObjectKey: edge.fromObjectKey,
      edgeType: edge.edgeType,
      toObjectKey: edge.toObjectKey,
      scope: edge.scope,
      weight: edge.weight,
    }))),
  ].filter((line) => line.length > 0).join("\n");
}

function renderDocumentExcerpts(documents: LibraryImportSourceDocument[]): string {
  const chunks: string[] = [];
  let remaining = MAX_PROMPT_DOCUMENT_CHARS;
  for (const document of documents) {
    if (remaining <= 0) break;
    const excerpt = normalizeExcerpt(document.content).slice(0, Math.min(MAX_DOCUMENT_EXCERPT_CHARS, remaining));
    const chunk = [
      `--- ${document.path}`,
      excerpt,
    ].join("\n");
    chunks.push(chunk);
    remaining -= chunk.length;
  }
  return chunks.join("\n\n");
}

function normalizeExcerpt(content: string): string {
  return content.replaceAll(/\r\n?/g, "\n").trim();
}

function normalizeLlmImportAnalysis(
  raw: string,
  options: { scope: string; sourcePaths: Set<string>; coverageConstraints?: LibraryImportCoverageConstraint[] },
): { candidates: LibraryImportCandidate[]; candidateCoverageTargets: LibraryImportCandidateCoverageTarget[]; proposedEdges: LibraryImportProposedEdge[] } {
  const value = safeJsonParse(raw);
  if (!isRecord(value)) throw new Error("library import analysis must be a JSON object");
  const record = value;
  const candidates = normalizeLibraryImportCandidates(record.candidates, options);
  const candidateKeys = new Set(candidates.map((candidate) => candidate.objectKey));
  const candidateCoverageTargets = normalizeLibraryImportCoverageTargets(
    record.candidateCoverageTargets,
    candidates,
    options.coverageConstraints ?? [],
  );
  const proposedEdges = normalizeEdges(edgeArrayFromRecord(record), candidateKeys);
  return { candidates, candidateCoverageTargets, proposedEdges };
}

export function normalizeLibraryImportCoverageTargets(
  value: unknown,
  candidates: LibraryImportCandidate[],
  constraints: LibraryImportCoverageConstraint[],
): LibraryImportCandidateCoverageTarget[] {
  if (constraints.length === 0) {
    if (value !== undefined && (!Array.isArray(value) || value.length > 0)) {
      throw new Error("general Library imports must not contain Goal-specific candidateCoverageTargets");
    }
    return [];
  }
  if (!Array.isArray(value)) throw new Error("Goal-linked Library import must contain candidateCoverageTargets");
  const candidateKeys = new Set(candidates.map((candidate) => candidate.objectKey));
  const constraintsByRef = new Map(constraints.map((constraint) => [constraint.gapRef, constraint]));
  const targets: LibraryImportCandidateCoverageTarget[] = [];
  const seen = new Set<string>();
  for (const [index, item] of value.entries()) {
    if (!isRecord(item)) throw new Error(`candidateCoverageTargets.${index} must be an object`);
    const keys = Object.keys(item);
    const unsupported = keys.filter((key) => !["candidateObjectKey", "gapRef", "requirementId", "criterionIds"].includes(key));
    if (unsupported.length > 0) throw new Error(`candidateCoverageTargets.${index} contains unsupported fields: ${unsupported.join(", ")}`);
    const candidateObjectKey = requiredString(item.candidateObjectKey, `candidateCoverageTargets.${index}.candidateObjectKey`);
    const gapRef = requiredString(item.gapRef, `candidateCoverageTargets.${index}.gapRef`);
    const requirementId = requiredString(item.requirementId, `candidateCoverageTargets.${index}.requirementId`);
    const criterionIds = strictStringArray(item.criterionIds, `candidateCoverageTargets.${index}.criterionIds`);
    if (!candidateKeys.has(candidateObjectKey)) throw new Error(`candidateCoverageTargets.${index} references unknown candidate ${candidateObjectKey}`);
    const constraint = constraintsByRef.get(gapRef);
    if (!constraint) throw new Error(`candidateCoverageTargets.${index} references unknown gap ${gapRef}`);
    if (requirementId !== constraint.requirementId) throw new Error(`candidateCoverageTargets.${index} requirementId does not match ${gapRef}`);
    const allowedCriteria = new Set(constraint.criterionIds);
    const unsupportedCriteria = criterionIds.filter((criterionId) => !allowedCriteria.has(criterionId));
    if (unsupportedCriteria.length > 0) throw new Error(`candidateCoverageTargets.${index} references unsupported criteria: ${unsupportedCriteria.join(", ")}`);
    const key = `${candidateObjectKey}\u0000${gapRef}\u0000${criterionIds.slice().sort().join("\u0000")}`;
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push({ candidateObjectKey, gapRef, requirementId, criterionIds: [...new Set(criterionIds)].sort() });
  }
  const targetedCandidates = new Set(targets.map((target) => target.candidateObjectKey));
  const untargetedCandidates = candidates.filter((candidate) => !targetedCandidates.has(candidate.objectKey));
  if (untargetedCandidates.length > 0) {
    throw new Error(`Goal-linked Library import contains candidates without coverage targets: ${untargetedCandidates.map((candidate) => candidate.objectKey).join(", ")}`);
  }
  const targetedGaps = new Set(targets.map((target) => target.gapRef));
  const uncoveredBlocking = constraints.filter((constraint) => constraint.blocking && !targetedGaps.has(constraint.gapRef));
  if (uncoveredBlocking.length > 0) {
    throw new Error(`Goal-linked Library import does not cover blocking gaps: ${uncoveredBlocking.map((constraint) => constraint.gapRef).join(", ")}`);
  }
  for (const constraint of constraints.filter((item) => item.blocking)) {
    const coveredCriteria = new Set(targets.filter((target) => target.gapRef === constraint.gapRef).flatMap((target) => target.criterionIds));
    const uncoveredCriteria = constraint.criterionIds.filter((criterionId) => !coveredCriteria.has(criterionId));
    if (uncoveredCriteria.length > 0) {
      throw new Error(`Goal-linked Library import does not cover all criteria for ${constraint.gapRef}: ${uncoveredCriteria.join(", ")}`);
    }
  }
  assertBlockingRequirementCandidateCompatibility(candidates, targets, constraints);
  return targets;
}

function assertBlockingRequirementCandidateCompatibility(
  candidates: LibraryImportCandidate[],
  targets: LibraryImportCandidateCoverageTarget[],
  constraints: LibraryImportCoverageConstraint[],
): void {
  const candidateByKey = new Map(candidates.map((candidate) => [candidate.objectKey, candidate]));
  const blockingRequirementIds = [...new Set(constraints.filter((constraint) => constraint.blocking).map((constraint) => constraint.requirementId))];
  for (const requirementId of blockingRequirementIds) {
    const requirementGapRefs = new Set(constraints.filter((constraint) => constraint.blocking && constraint.requirementId === requirementId).map((constraint) => constraint.gapRef));
    const requirementCandidates = [...new Set(targets
      .filter((target) => target.requirementId === requirementId && requirementGapRefs.has(target.gapRef))
      .map((target) => candidateByKey.get(target.candidateObjectKey))
      .filter((candidate): candidate is LibraryImportCandidate => Boolean(candidate)))];
    const artifacts = requirementCandidates.filter((candidate) => candidate.kind === "artifact");
    const evaluators = requirementCandidates.filter((candidate) => candidate.kind === "evaluator");
    if (artifacts.length === 0 || evaluators.length === 0) {
      throw new Error(`Blocking Requirement ${requirementId} must be covered by a complete artifact/evaluator candidate pair`);
    }
    const requiredEvidenceKinds = [...new Set(constraints
      .filter((constraint) => constraint.blocking && constraint.requirementId === requirementId)
      .flatMap((constraint) => constraint.requiredEvidenceKinds))].sort();
    const compatibleArtifacts = artifacts.filter((artifact) => containsAll(artifact.evidenceKinds ?? [], requiredEvidenceKinds));
    const compatiblePairs = evaluators.flatMap((evaluator) => compatibleArtifacts.flatMap((artifact) => {
      const validatesArtifact = evaluator.validatesArtifactRefs?.includes(artifact.objectKey) === true;
      const evaluatorAcceptsEvidence = containsAll(evaluator.evidenceKinds ?? [], requiredEvidenceKinds);
      const hasCompatibleProcedure = evaluator.verificationProcedures?.some((procedure) => containsAll(procedure.allowedEvidenceKinds, requiredEvidenceKinds)) === true;
      return validatesArtifact && evaluatorAcceptsEvidence && hasCompatibleProcedure ? [{ artifact, evaluator }] : [];
    }));
    if (compatiblePairs.length === 0) {
      const evidence = requiredEvidenceKinds.length > 0 ? requiredEvidenceKinds.join(", ") : "the confirmed Requirement evidence contract";
      throw new Error(`Blocking Requirement ${requirementId} has no targeted artifact/evaluator pair compatible with ${evidence}`);
    }
  }
}

function containsAll(values: string[], required: string[]): boolean {
  const set = new Set(values);
  return required.every((value) => set.has(value));
}

export function normalizeLibraryImportCandidates(
  value: unknown,
  options: { scope: string; sourcePaths: Set<string> },
): LibraryImportCandidate[] {
  if (!Array.isArray(value)) throw new Error("library import candidates must be an array");
  const candidates: LibraryImportCandidate[] = [];
  const seen = new Set<string>();
  for (const [index, candidate] of value.entries()) {
    if (!isRecord(candidate)) throw new Error(`library import candidate ${index} must be an object`);
    const kind = normalizeKind(candidate.kind);
    if (!kind) throw new Error(`library import candidate ${index} has unsupported kind`);
    const objectKey = canonicalizeObjectKeyFromSourcePath(
      kind,
      optionalString(candidate.objectKey) ?? objectKeyFromKindAndTitle(kind, optionalString(candidate.title)),
      optionalString(candidate.sourcePath),
    );
    if (!objectKey || !objectKey.startsWith(`${kind}.`)) {
      throw new Error(`library import candidate ${index} has invalid objectKey for kind ${kind}`);
    }
    if (seen.has(objectKey)) throw new Error(`library import candidates contain duplicate objectKey: ${objectKey}`);
    seen.add(objectKey);
    const kindFields = normalizeLibraryImportCandidateKindFields(candidate, kind, objectKey);
    const sourcePath = optionalString(candidate.sourcePath);
    if (sourcePath && options.sourcePaths.size > 0 && !options.sourcePaths.has(sourcePath)) continue;
    const domain = optionalString(candidate.domain);
    const scope = optionalString(candidate.scope) ?? options.scope;
    const title = optionalString(candidate.title);
    candidates.push({
      objectKey,
      kind,
      title: title && !isGenericDefinitionTitle(title, kind) ? title : titleFromObjectKey(objectKey),
      scope,
      ...(domain ? { domain } : {}),
      ...(optionalString(candidate.displayDomain) ? { displayDomain: optionalString(candidate.displayDomain) } : {}),
      ...(optionalString(candidate.classificationReason) ? { classificationReason: optionalString(candidate.classificationReason) } : {}),
      ...(sourcePath ? { sourcePath } : {}),
      selectedByDefault: typeof candidate.selectedByDefault === "boolean" ? candidate.selectedByDefault : true,
      confidence: clampConfidence(candidate.confidence),
      ...kindFields,
    });
  }
  return candidates;
}

function normalizeEdges(
  value: unknown,
  candidateKeys: Set<string>,
  options: { existingObjectKeys?: Set<string> } = {},
): LibraryImportProposedEdge[] {
  if (!Array.isArray(value)) return [];
  const edges: LibraryImportProposedEdge[] = [];
  const seen = new Set<string>();
  const existingObjectKeys = options.existingObjectKeys ?? new Set<string>();
  const allowedObjectKeys = new Set([...candidateKeys, ...existingObjectKeys]);
  for (const edge of value) {
    if (!isRecord(edge)) continue;
    const edgeType = normalizeEdgeType(edge.edgeType);
    const fromObjectKey = optionalString(edge.fromObjectKey);
    const toObjectKey = optionalString(edge.toObjectKey);
    if (!edgeType || !fromObjectKey || !toObjectKey) continue;
    if (!allowedObjectKeys.has(fromObjectKey) || !allowedObjectKeys.has(toObjectKey)) continue;
    if (!candidateKeys.has(fromObjectKey) && !candidateKeys.has(toObjectKey)) continue;
    const identity = `${fromObjectKey}:${edgeType}:${toObjectKey}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    edges.push({
      fromObjectKey,
      edgeType,
      toObjectKey,
      confidence: clampConfidence(edge.confidence),
      ...(optionalString(edge.rationale) ? { rationale: optionalString(edge.rationale) } : {}),
    });
  }
  return edges;
}

function edgeArrayFromRecord(record: Record<string, unknown>): unknown {
  return Array.isArray(record.proposedEdges) ? record.proposedEdges : record.edges;
}

function safeJsonParse(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    throw new Error("library import analysis returned invalid JSON");
  }
}

function normalizedRepairAttempts(value: number | undefined): number {
  const configured = value ?? Number(process.env.SOUTHSTAR_LIBRARY_IMPORT_REPAIR_ATTEMPTS ?? 2);
  if (!Number.isInteger(configured) || configured < 0) {
    throw new Error("SOUTHSTAR_LIBRARY_IMPORT_REPAIR_ATTEMPTS must be a non-negative integer");
  }
  return configured;
}

function buildLibraryImportRepairPrompt(basePrompt: string, previousOutput: string, issue: string): string {
  const serialized = previousOutput;
  return [
    basePrompt,
    "HostValidationFailed:",
    issue,
    "PreviousInvalidOutput:",
    serialized.slice(0, MAX_PROMPT_DOCUMENT_CHARS),
    "Return a complete corrected JSON object. Preserve valid reusable candidates, repair the stated host validation issue, and cover the full blocking constraint set in one proposal.",
    "Treat the host issue as the authoritative dry-run result. Revise contract semantics, schemas, procedures, or pair relationships as needed; do not merely add candidateCoverageTargets that repeat an unsupported claim.",
    "Re-run the complete closure check before responding: every required evidence kind must be present in the artifact, evaluator, and at least one compatible evaluator procedure; the evaluator must validate the exact artifact key; both candidates must have target entries with the same gapRef, requirementId, and complete criterionIds. Do not return a candidate pair that only has matching names or a target entry without compatible contract fields.",
  ].join("\n");
}

function normalizeKind(value: unknown): LibraryImportCandidateKind | null {
  return value === "agent" || value === "skill" || value === "mcp" || value === "tool"
    || value === "domain" || value === "capability" || value === "artifact" || value === "evaluator"
    ? value
    : null;
}

function normalizeEdgeType(value: unknown): LibraryImportEdgeType | null {
  return ALLOWED_ONTOLOGY_EDGE_TYPES.includes(value as LibraryImportEdgeType)
    ? value as LibraryImportEdgeType
    : null;
}

function clampConfidence(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0.5;
  return Math.min(1, Math.max(0, value));
}

function objectKeyFromKindAndTitle(kind: LibraryImportCandidateKind, title: string | undefined): string | null {
  if (!title) return null;
  const slug = title.replaceAll(/[^A-Za-z0-9._-]+/g, "-").replaceAll(/^-+|-+$/g, "").toLowerCase();
  return slug.length > 0 ? `${kind}.${slug}` : null;
}

function canonicalizeObjectKeyFromSourcePath(
  kind: LibraryImportCandidateKind,
  objectKey: string | null,
  sourcePath: string | undefined,
): string | null {
  if (!objectKey || !sourcePath) return objectKey;
  const normalizedPath = sourcePath.replaceAll("\\", "/");
  const segments = normalizedPath.split("/").filter(Boolean);
  if (segments.length === 0) return objectKey;
  const fileName = segments.at(-1);
  if (!fileName) return objectKey;
  const stem = fileName.replace(/\.[^.]+$/, "");
  const canonicalSlug = slugFromCanonicalDefinitionPath(kind, segments, stem);
  if (!objectKey.startsWith(`${kind}.`)) return `${kind}.${canonicalSlug}`;
  const slugSegments = objectKey.slice(`${kind}.`.length).split(".").filter(Boolean);
  if (isGenericDefinitionTitle(slugSegments.join("."), kind)) return `${kind}.${canonicalSlug}`;
  if (slugSegments.length > 1 && slugSegments.at(-1) === stem) return `${kind}.${canonicalSlug}`;
  return objectKey;
}

function slugFromCanonicalDefinitionPath(kind: LibraryImportCandidateKind, segments: string[], stem: string): string {
  if (!isGenericDefinitionTitle(stem, kind)) return stem;
  const folderName = kind === "mcp" ? "mcp" : kind === "capability" ? "capabilities" : `${kind}s`;
  const folderIndex = segments.findLastIndex((segment) => segment.toLowerCase() === folderName);
  return folderIndex >= 0 && segments[folderIndex + 1] ? segments[folderIndex + 1] : stem;
}

function isGenericDefinitionTitle(value: string, kind: LibraryImportCandidateKind): boolean {
  const normalized = value.trim().toLowerCase();
  return normalized === kind || normalized === `${kind}s`;
}

function titleFromObjectKey(objectKey: string): string {
  const slug = objectKey.replace(/^[^.]+\./, "");
  return slug.split(/[-_.]+/g)
    .filter(Boolean)
    .map((part) => `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`)
    .join(" ");
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function requiredString(value: unknown, label: string): string {
  const normalized = optionalString(value);
  if (!normalized) throw new Error(`${label} must be a non-empty string`);
  return normalized;
}

function strictStringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be a string array`);
  const normalized = value.map((item, index) => requiredString(item, `${label}.${index}`));
  return [...new Set(normalized)];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
