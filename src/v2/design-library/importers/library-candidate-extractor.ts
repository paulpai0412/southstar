import type { LibraryImportSourceDocument } from "./library-source-fetcher.ts";
import type { RoleDefinition } from "../runtime-types.ts";
import type { JsonSchema } from "../json-schema.ts";
import type { RequirementValidationMode } from "../types.ts";

export type LibraryImportCandidateKind =
  | "agent"
  | "skill"
  | "mcp"
  | "tool"
  | "domain"
  | "capability"
  | "artifact"
  | "evaluator";

export type VerificationParameterType = "string" | "number" | "boolean" | "string[]" | "object";

export type VerificationParameterSpec = {
  type: VerificationParameterType;
  required?: boolean;
};

export type LibraryVerificationProcedure = {
  id: string;
  /** Version of this procedure inside (or referenced by) the evaluator contract. */
  procedureVersionRef?: string;
  checkKind: RequirementValidationMode;
  instruction: string;
  acceptedArtifactContractRefs?: string[];
  acceptedObservationSchemaRefs?: string[];
  /** Approved Library oracle used to make the procedure's observation reproducible. */
  oracleRef?: string;
  oracleVersionRef?: string;
  /** Typed inputs accepted by the procedure; values are supplied by the frozen binding. */
  parameterSchema?: Record<string, VerificationParameterSpec>;
};
export type LibraryImportEdgeType =
  | "belongs_to_domain"
  | "has_capability"
  | "provides"
  | "uses"
  | "requires"
  | "conflicts_with"
  | "precedes"
  | "workflow_precedes"
  | "unblocks"
  | "validates"
  | "reviews"
  | "produces"
  | "consumes"
  | "similar_to"
  | "substitutes"
  | "complements"
  | "incompatible_with"
  | "requires_approval"
  | "requires_secret_group"
  | "requires_secret";

export type LibraryImportCandidate = {
  objectKey: string;
  kind: LibraryImportCandidateKind;
  title: string;
  scope: string;
  domain?: string;
  displayDomain?: string;
  classificationReason?: string;
  sourcePath?: string;
  selectedByDefault: boolean;
  confidence?: number;
  description?: string;
  /** Executable agent contract consumed by composition compilation. */
  runtimeRole?: RoleDefinition;
  /** Reusable outcome vocabulary supplied by the source/LLM and reviewed by the user. */
  semanticTags?: string[];
  aliases?: string[];
  requiredOperations?: string[];
  runtimeToolNames?: string[];
  observationSchemaRefs?: string[];
  artifactType?: string;
  payloadSchema?: JsonSchema;
  mediaTypes?: string[];
  schemaRef?: string;
  provenanceRequirements?: string[];
  validatesArtifactRefs?: string[];
  requiredInputs?: string[];
  verificationModes?: Array<"deterministic" | "browser_interaction" | "semantic_review" | "human_approval">;
  verificationProcedures?: LibraryVerificationProcedure[];
  evaluators?: Array<{ id: string; kind: string; config: Record<string, unknown>; required: boolean }>;
  independencePolicy?: "independent";
  resultSchemaRef?: string;
  failureClassifications?: string[];
};

/**
 * Goal-scoped provenance for an import proposal. This is intentionally kept
 * outside LibraryImportCandidate so reusable Library files never inherit one
 * Goal Contract's Requirement ids or Acceptance Criteria.
 */
export type LibraryImportCandidateCoverageTarget = {
  candidateObjectKey: string;
  gapRef: string;
  requirementId: string;
  criterionIds: string[];
};

export type LibraryImportCoverageConstraint = {
  gapRef: string;
  requirementId: string;
  criterionIds: string[];
  blocking: boolean;
  gapKind: string;
  requirementStatement?: string;
  criterionStatements: Array<{
    criterionId: string;
    statement: string;
    requiredAssurance: RequirementValidationMode;
  }>;
  expectedOutcomeArtifacts?: Array<{ description: string; mediaType?: string }>;
  verificationIntent?: string[];
  semanticTags?: string[];
};

export type LibraryImportProposedEdge = {
  fromObjectKey: string;
  edgeType: LibraryImportEdgeType;
  toObjectKey: string;
  confidence: number;
  rationale?: string;
};

export function extractLibraryCandidatesFromDocuments(input: {
  documents: LibraryImportSourceDocument[];
  scope: string;
}): { candidates: LibraryImportCandidate[]; proposedEdges: LibraryImportProposedEdge[] } {
  const candidates = input.documents.flatMap((document) => {
    const kind = kindFromDocumentPath(document.path);
    if (!kind) return [];
    const slug = slugFromDocumentPath(document.path, kind);
    return [{
      objectKey: `${kind}.${slug}`,
      kind,
      title: isGenericDefinitionLabel(document.label, kind) ? titleFromSlug(slug) : (document.label || titleFromSlug(slug)),
      scope: input.scope,
      sourcePath: document.path,
      selectedByDefault: true,
      confidence: 0.6,
    }];
  });

  return {
    candidates,
    proposedEdges: proposeSimpleEdges(candidates),
  };
}

function proposeSimpleEdges(candidates: LibraryImportCandidate[]): LibraryImportProposedEdge[] {
  const agents = candidates.filter((candidate) => candidate.kind === "agent");
  const skills = candidates.filter((candidate) => candidate.kind === "skill");
  const mcps = candidates.filter((candidate) => candidate.kind === "mcp");
  const tools = candidates.filter((candidate) => candidate.kind === "tool");
  const edges: LibraryImportProposedEdge[] = [];

  if (agents.length === 1 && skills.length === 1) {
    edges.push({
      fromObjectKey: agents[0].objectKey,
      edgeType: "uses",
      toObjectKey: skills[0].objectKey,
      confidence: 0.6,
      rationale: "Detected one agent and one skill in imported documents.",
    });
  }

  if (skills.length === 1) {
    for (const mcp of mcps) {
      edges.push({
        fromObjectKey: skills[0].objectKey,
        edgeType: "requires",
        toObjectKey: mcp.objectKey,
        confidence: 0.6,
        rationale: "Detected skill and imported MCP grant documents.",
      });
    }
    for (const tool of tools) {
      edges.push({
        fromObjectKey: skills[0].objectKey,
        edgeType: "requires",
        toObjectKey: tool.objectKey,
        confidence: 0.6,
        rationale: "Detected skill and imported tool documents.",
      });
    }
  }

  return edges;
}

function kindFromDocumentPath(documentPath: string): LibraryImportCandidateKind | null {
  const normalized = documentPath.toLowerCase();
  const segments = normalized.split("/").filter(Boolean);
  if (segments.includes("agents") || normalized.includes(".agent.")) return "agent";
  if (segments.includes("skills") || normalized.includes(".skill.")) return "skill";
  if (segments.includes("mcp") || normalized.includes(".mcp.")) return "mcp";
  if (segments.includes("tools") || normalized.includes(".tool.")) return "tool";
  if (segments.includes("domains") || normalized.includes(".domain.")) return "domain";
  if (segments.includes("capabilities") || normalized.includes(".capability.")) return "capability";
  if (segments.includes("artifacts") || normalized.includes(".artifact.")) return "artifact";
  if (segments.includes("evaluators") || normalized.includes(".evaluator.")) return "evaluator";
  return null;
}

function slugFromDocumentPath(documentPath: string, kind: LibraryImportCandidateKind): string {
  const segments = documentPath.split("/").filter(Boolean);
  const basename = segments.at(-1) ?? documentPath;
  const stem = basename.replace(/\.(mdx?|ya?ml|json)$/i, "");
  const canonicalDefinitionNames = new Set([kind, kind.toUpperCase(), `${kind}s`, `${kind.toUpperCase()}S`]);
  const folderName = kind === "mcp" ? "mcp" : kind === "capability" ? "capabilities" : `${kind}s`;
  const folderIndex = segments.findLastIndex((segment) => segment.toLowerCase() === folderName);
  const slugSource = canonicalDefinitionNames.has(stem) && folderIndex >= 0 && segments[folderIndex + 1]
    ? segments[folderIndex + 1]
    : stem;
  return slugSource
    .replace(/\.(mdx?|ya?ml|json)$/i, "")
    .replace(new RegExp(`\\.${kind}$`, "i"), "")
    .replaceAll(/[^A-Za-z0-9._-]+/g, "-")
    .replaceAll(/^-+|-+$/g, "")
    .toLowerCase();
}

function isGenericDefinitionLabel(value: string | undefined, kind: LibraryImportCandidateKind): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === kind || normalized === `${kind}s`;
}

function titleFromSlug(slug: string): string {
  return slug.split(/[-_.]+/g)
    .filter(Boolean)
    .map((part) => `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`)
    .join(" ");
}
