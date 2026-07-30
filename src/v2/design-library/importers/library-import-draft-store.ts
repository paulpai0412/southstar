import { randomUUID } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { SouthstarDb } from "../../db/postgres.ts";
import { parseLibraryFileContent } from "../files/library-file-parser.ts";
import {
  readLibraryFile,
  prepareLibraryFilePublication,
  validateLibraryFileGraphReferences,
  type LibraryFilePublicationIdentity,
} from "../files/library-file-store.ts";
import type { LibraryFileRecord } from "../files/library-file-types.ts";
import {
  loadLibraryFileCatalog,
  acquireLibraryReconcileLockPg,
  commitLibraryFilePublicationPg,
  finalizeCommittedLibraryPublication,
  reconcileLibraryCatalogLockedPg,
  type LibraryReconcileResult,
} from "../files/library-reconcile-service.ts";
import type { LibraryGraphSyncResult } from "../files/library-file-store.ts";
import {
  getResourceByKeyPg,
  insertRuntimeResourceIfAbsentPg,
  type RuntimeResourceRecord,
} from "../../stores/postgres-runtime-store.ts";
import { contentHashForPayload } from "../canonical-json.ts";
import type { LibraryImportProposal } from "./library-import-proposal.ts";
import {
  asImportSource,
  type LibraryImportSource,
} from "./library-import-extractor.ts";
import {
  fetchLibraryImportSourceSnapshot,
  type LibraryImportSourceDocument,
  type LibraryImportSourceFetcher,
} from "./library-source-fetcher.ts";
import {
  analyzeLibraryImportWithLlm,
  analyzeLibraryImportOntologyResultWithLlm,
  normalizeLibraryImportCoverageTargets,
  type LibraryImportOntologyExistingGraph,
  type LibraryImportLlmProvider,
  type LibraryImportProposalValidator,
} from "./library-llm-import-analyzer.ts";
import {
  normalizeLibraryImportCandidateKindFields,
} from "./library-import-candidate-schema.ts";
import type {
  LibraryImportCandidate,
  LibraryImportCandidateCoverageTarget,
  LibraryImportCandidateKind,
  LibraryImportCoverageConstraint,
  LibraryImportEdgeType,
  LibraryImportProposedEdge,
} from "./library-candidate-extractor.ts";
import { findLibraryObjectByKey, listLibraryEdges, listLibraryObjects, upsertLibraryEdge } from "../library-graph-store.ts";
import type { LibraryDefinitionKind, LibraryEdgeRecord, LibraryObjectSummary } from "../types.ts";

export const LIBRARY_IMPORT_DRAFT_RESOURCE_TYPE = "library_import_draft";
export const LIBRARY_IMPORT_DRAFT_SCHEMA_VERSION = "southstar.library.import_draft.v1";
const APPROVAL_LEASE_MS = 15 * 60 * 1000;

export type LibraryImportDraftResult = {
  draftId: string;
  status: "draft";
  proposal: LibraryImportProposal;
  documents?: LibraryImportSourceDocument[];
  candidates?: LibraryImportCandidate[];
  candidateCoverageTargets?: LibraryImportCandidateCoverageTarget[];
  proposedEdges?: LibraryImportProposedEdge[];
};

export type LibraryImportDraftApprovalResult = {
  draftId: string;
  status: "approved";
  proposal: LibraryImportProposal;
  files: Array<{ relativePath: string }>;
  synced: LibraryGraphSyncResult["results"];
  reconcile: LibraryReconcileResult;
  librarySnapshotHash: string;
};

export type LibraryImportCandidateInstallResult = {
  draftId: string;
  status: "installed";
  installedObjects: Array<{
    objectKey: string;
    kind: LibraryImportCandidateKind;
    relativePath: string;
    object: LibraryObjectSummary;
  }>;
  installedEdges: LibraryEdgeRecord[];
  graph: {
    objectKeys: string[];
    edgeIds: string[];
  };
};

type LibraryImportDraftApplyReservation = {
  kind: "apply";
  resourceId: string;
  title: string;
  payload: Record<string, unknown>;
  summary: Record<string, unknown>;
  proposal: LibraryImportProposal;
  approval: { actor: string; reason: string; approvedAt: string };
  approvalLease: { attemptId: string; startedAt: string; expiresAt: string };
};

type PreflightedLibraryImportFile = {
  relativePath: string;
  content: string;
  file: LibraryFileRecord;
  existingFile?: boolean;
  originalContent?: string;
};

type SupportingLibraryImportFile = {
  relativePath: string;
  content: Buffer;
  existingFile?: boolean;
  originalContent?: Buffer;
};

export type LibraryImportProgressListener = (event: {
  event: string;
  data: Record<string, unknown>;
}) => void;

export async function createLibraryImportDraft(
  db: SouthstarDb,
  input: {
    source: LibraryImportSource;
    scope: string;
    sessionId?: string;
    sourceFetcher?: LibraryImportSourceFetcher;
    llmProvider?: LibraryImportLlmProvider;
    localRoot?: string;
    maxFiles?: number;
    maxBytes?: number;
    requestPrompt?: string;
    progress?: LibraryImportProgressListener;
    originGoalDraftId?: string;
    originGoalContractHash?: string;
    originGoalRequirementDraftHash?: string;
    originGoalValidationResolutionHash?: string;
    originGoalValidationGapHash?: string;
    originGoalValidationAttempt?: number;
    coverageConstraints?: LibraryImportCoverageConstraint[];
    proposalValidator?: LibraryImportProposalValidator;
  },
): Promise<LibraryImportDraftResult> {
  const origin = await goalValidationImportOrigin(db, input);
  const draftId = origin
    ? `library-import-goal-${contentHashForPayload(origin).slice(0, 32)}`
    : `library-import-draft-${randomUUID()}`;
  if (origin) {
    const existing = await getResourceByKeyPg(db, LIBRARY_IMPORT_DRAFT_RESOURCE_TYPE, draftId);
    if (existing) return linkedLibraryImportDraftResult(existing, origin);
  }
  const source = asImportSource(input.source);
  input.progress?.({ event: "library.import.source.started", data: { sourceKind: source.kind } });
  const sourceSnapshot = await fetchLibraryImportSourceSnapshot({
    source,
    sourceFetcher: input.sourceFetcher,
    localRoot: input.localRoot,
    maxFiles: input.maxFiles,
    maxBytes: input.maxBytes,
  });
  const documents = sourceSnapshot.documents;
  input.progress?.({
    event: "library.import.source.completed",
    data: {
      sourceKind: source.kind,
      documentCount: documents.length,
      ...(sourceSnapshot.repoPath ? { sourceRepoPath: sourceSnapshot.repoPath } : {}),
    },
  });
  input.progress?.({ event: "library.import.candidates.started", data: { sourceKind: source.kind } });
  const analysis = await analyzeLibraryImportWithLlm({
    documents,
    scope: input.scope,
    llmProvider: input.llmProvider,
    requestPrompt: input.requestPrompt,
    sourceRepoPath: sourceSnapshot.repoPath,
    coverageConstraints: input.coverageConstraints,
    proposalValidator: input.proposalValidator,
    progress: input.progress,
  });
  input.progress?.({
    event: "library.import.candidates.completed",
    data: { candidateCount: analysis.candidates.length },
  });
  const proposal = proposalFromCandidates(draftId, analysis.candidates);
  const resource = await insertRuntimeResourceIfAbsentPg(db, {
    resourceType: LIBRARY_IMPORT_DRAFT_RESOURCE_TYPE,
    resourceKey: draftId,
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    scope: "library",
    status: "draft",
    title: `Library import draft: ${proposal.objectKeys.join(", ") || "proposal"}`,
    payload: {
      schemaVersion: LIBRARY_IMPORT_DRAFT_SCHEMA_VERSION,
      draftId,
      status: "draft",
      source,
      scope: input.scope,
      ...(input.requestPrompt ? { requestPrompt: input.requestPrompt } : {}),
      ...(sourceSnapshot.repoPath ? { sourceRepoPath: sourceSnapshot.repoPath } : {}),
      proposal,
      documents,
      candidates: analysis.candidates,
      candidateCoverageTargets: analysis.candidateCoverageTargets,
      ...(input.coverageConstraints ? { coverageConstraints: input.coverageConstraints } : {}),
      proposedEdges: analysis.proposedEdges,
      ...(origin ?? {}),
    },
    summary: {
      scope: input.scope,
      objectKeys: proposal.objectKeys,
      filePaths: proposal.files.map((file) => file.relativePath),
      candidateKeys: analysis.candidates.map((candidate) => candidate.objectKey),
      proposedEdgeCount: analysis.proposedEdges.length,
      ...(origin ?? {}),
      ...(sourceSnapshot.repoPath ? { sourceRepoPath: sourceSnapshot.repoPath } : {}),
    },
  });
  return origin
    ? linkedLibraryImportDraftResult(resource, origin)
    : {
      draftId,
      status: "draft",
      proposal,
      documents,
      candidates: analysis.candidates,
      candidateCoverageTargets: analysis.candidateCoverageTargets,
      proposedEdges: analysis.proposedEdges,
    };
}

type GoalValidationImportOrigin = {
  originGoalDraftId: string;
  originGoalContractHash: string;
  originGoalRequirementDraftHash: string;
  originGoalValidationResolutionHash: string;
  originGoalValidationGapHash: string;
  originGoalValidationAttempt: number;
};

async function goalValidationImportOrigin(db: SouthstarDb, input: {
  originGoalDraftId?: string;
  originGoalContractHash?: string;
  originGoalRequirementDraftHash?: string;
  originGoalValidationResolutionHash?: string;
  originGoalValidationGapHash?: string;
  originGoalValidationAttempt?: number;
}): Promise<GoalValidationImportOrigin | undefined> {
  const values = [
    input.originGoalDraftId,
    input.originGoalContractHash,
    input.originGoalRequirementDraftHash,
    input.originGoalValidationResolutionHash,
  ];
  if (values.every((value) => value === undefined)) return undefined;
  if (values.some((value) => typeof value !== "string" || value.trim().length === 0)) {
    throw new Error("Goal-linked Library import drafts require complete origin metadata");
  }
  const originWithoutAttempt = {
    originGoalDraftId: input.originGoalDraftId!,
    originGoalContractHash: input.originGoalContractHash!,
    originGoalRequirementDraftHash: input.originGoalRequirementDraftHash!,
    originGoalValidationResolutionHash: input.originGoalValidationResolutionHash!,
    originGoalValidationGapHash: input.originGoalValidationGapHash ?? input.originGoalValidationResolutionHash!,
  };
  const prior = await db.query<{ status: string; payload_json: Record<string, unknown> }>(
    `select status, payload_json
       from southstar.runtime_resources
      where resource_type = $1
        and payload_json->>'originGoalDraftId' = $2
        and payload_json->>'originGoalContractHash' = $3
        and payload_json->>'originGoalRequirementDraftHash' = $4`,
    [
      LIBRARY_IMPORT_DRAFT_RESOURCE_TYPE,
      originWithoutAttempt.originGoalDraftId,
      originWithoutAttempt.originGoalContractHash,
      originWithoutAttempt.originGoalRequirementDraftHash,
    ],
  );
  const active = prior.rows.find((row) => {
    const payload = asRecord(row.payload_json);
    return row.status === "draft"
      && payload.originGoalValidationResolutionHash === originWithoutAttempt.originGoalValidationResolutionHash
      && (payload.originGoalValidationGapHash ?? payload.originGoalValidationResolutionHash) === originWithoutAttempt.originGoalValidationGapHash;
  });
  const activeAttempt = active ? positiveInteger(asRecord(active.payload_json).originGoalValidationAttempt) ?? 1 : undefined;
  const maxAttempt = prior.rows.reduce((maximum, row) =>
    Math.max(maximum, positiveInteger(asRecord(row.payload_json).originGoalValidationAttempt) ?? 1), 0);
  const requestedAttempt = positiveInteger(input.originGoalValidationAttempt);
  return {
    ...originWithoutAttempt,
    originGoalValidationAttempt: requestedAttempt ?? activeAttempt ?? maxAttempt + 1,
  };
}

function linkedLibraryImportDraftResult(
  resource: RuntimeResourceRecord,
  origin: GoalValidationImportOrigin,
): LibraryImportDraftResult {
  const payload = asRecord(resource.payload);
  for (const [key, expected] of Object.entries(origin)) {
    if (payload[key] !== expected) throw new Error(`linked Library import draft origin conflict: ${resource.resourceKey}`);
  }
  if (resource.status !== "draft") {
    throw new Error(`linked Library import draft is ${resource.status}: ${resource.resourceKey}`);
  }
  const proposal = payload.proposal;
  if (!proposal || typeof proposal !== "object" || Array.isArray(proposal)) {
    throw new Error(`linked Library import draft proposal is missing: ${resource.resourceKey}`);
  }
  return {
    draftId: resource.resourceKey,
    status: "draft",
    proposal: proposal as LibraryImportProposal,
    documents: asImportSourceDocuments(payload.documents),
    candidates: asImportCandidates(payload.candidates),
    candidateCoverageTargets: asImportCandidateCoverageTargets(
      payload.candidateCoverageTargets,
      asImportCandidates(payload.candidates),
      payload.coverageConstraints,
    ),
    proposedEdges: asImportProposedEdges(payload.proposedEdges),
  };
}

function proposalFromCandidates(draftId: string, candidates: LibraryImportCandidate[]): LibraryImportProposal {
  const files = candidates.map((candidate) => renderLibraryImportCandidate(draftId, candidate));
  return {
    files,
    objectKeys: candidates.map((candidate) => candidate.objectKey),
    objectSummaries: candidates.map((candidate, index) => ({
      objectKey: candidate.objectKey,
      objectKind: candidateObjectKind(candidate.kind),
      title: candidate.title,
      scope: candidate.scope,
      status: "draft",
      relativePath: files[index]?.relativePath ?? candidateRelativePath(candidate.kind, slugFromCandidate(candidate)),
    })),
    dependencies: [],
  };
}

function candidateObjectKind(kind: LibraryImportCandidateKind): string {
  if (kind === "agent") return "agent_definition";
  if (kind === "skill") return "skill_spec";
  if (kind === "tool") return "tool_definition";
  if (kind === "mcp") return "mcp_tool_grant";
  if (kind === "domain") return "domain_taxonomy";
  if (kind === "capability") return "capability_spec";
  if (kind === "artifact") return "artifact_contract";
  return "evaluator_profile";
}

function libraryPublicationIdentity(
  kind: "candidate_install" | "import_approval",
  importDraftId: string,
  payload: Record<string, unknown>,
): LibraryFilePublicationIdentity {
  const stringField = (key: string): string | undefined =>
    typeof payload[key] === "string" && payload[key].trim().length > 0 ? payload[key] as string : undefined;
  return {
    kind,
    importDraftId,
    ...(stringField("originGoalDraftId") ? { plannerDraftId: stringField("originGoalDraftId") } : {}),
    ...(stringField("originGoalContractHash") ? { originGoalContractHash: stringField("originGoalContractHash") } : {}),
    ...(stringField("originGoalRequirementDraftHash") ? { originGoalRequirementDraftHash: stringField("originGoalRequirementDraftHash") } : {}),
    ...(stringField("originGoalValidationResolutionHash") ? { originGoalValidationResolutionHash: stringField("originGoalValidationResolutionHash") } : {}),
    ...(stringField("originGoalValidationGapHash") ? { originGoalValidationGapHash: stringField("originGoalValidationGapHash") } : {}),
  };
}

export async function approveLibraryImportDraft(
  db: SouthstarDb,
  input: { root: string; draftId: string; actor: string; reason: string },
): Promise<LibraryImportDraftApprovalResult> {
  const reserved = await reserveLibraryImportDraftApproval(db, input);
  if (reserved.kind === "already-approved") return reserved.result;
  let publication: Awaited<ReturnType<typeof prepareLibraryFilePublication>> | undefined;

  try {
    const preflighted = await preflightLibraryImportProposal(db, { root: input.root, proposal: reserved.proposal });
    const files = preflighted.map((file) => ({ relativePath: file.relativePath }));
    publication = await prepareLibraryFilePublication({
      root: input.root,
      identity: libraryPublicationIdentity("import_approval", input.draftId, reserved.payload),
      files: preflighted.map((file) => ({ relativePath: file.relativePath, content: file.content, mode: "create" })),
    });

    const applied = {
      files,
      objectKeys: reserved.proposal.objectKeys,
    };
    const importedKeys = new Set(preflighted.map((file) => file.file.objectKey));
    const { reconcile, synced } = await db.tx(async (tx) => {
      await acquireLibraryReconcileLockPg(tx);
      await publication!.publish();
      try {
        const catalog = await loadLibraryFileCatalog({ root: input.root });
        const { result: reconcile, graphSync } = await reconcileLibraryCatalogLockedPg(tx, {
          catalog,
          root: input.root,
          trigger: "import_approval",
          rejectExistingObjectKeys: importedKeys,
        });
        const synced = graphSync.results.filter((item) => importedKeys.has(item.object.objectKey));
        const updated = await tx.query(
          `update southstar.runtime_resources
            set status = 'approved',
                title = $2,
                payload_json = $3::jsonb,
                summary_json = $4::jsonb,
                updated_at = now()
          where id = $1
            and status = 'applying'
            and payload_json->'approvalLease'->>'attemptId' = $5`,
          [
            reserved.resourceId,
            reserved.title,
            JSON.stringify({
              ...withoutTransientApplyState(reserved.payload),
              status: "approved",
              approval: reserved.approval,
              applied: {
                ...applied,
                publicationId: publication!.publicationId,
                reconcile,
                librarySnapshotHash: reconcile.snapshotHash,
                synced,
              },
            }),
            JSON.stringify({
              ...reserved.summary,
              status: "approved",
              approvedBy: reserved.approval.actor,
              objectKeys: reserved.proposal.objectKeys,
              filePaths: files.map((file) => file.relativePath),
            }),
            reserved.approvalLease.attemptId,
          ],
        );
        if ((updated.rowCount ?? 0) === 0) {
          throw new Error(`library import draft approval lease was lost: ${input.draftId}`);
        }
        await commitLibraryFilePublicationPg(tx, publication!);
        return { reconcile, synced };
      } catch (error) {
        await publication!.rollbackPublished();
        await publication!.discard();
        throw error;
      }
    });
    await finalizeCommittedLibraryPublication(publication);

    return {
      draftId: input.draftId,
      status: "approved",
      proposal: reserved.proposal,
      files,
      synced,
      reconcile,
      librarySnapshotHash: reconcile.snapshotHash,
    };
  } catch (error) {
    await markLibraryImportDraftApplyFailed(db, reserved, error);
    throw error;
  }
}

export async function installLibraryImportCandidates(
  db: SouthstarDb,
  input: {
    root: string;
    draftId: string;
    selectedCandidateIds: string[];
    selectedEdgeIds?: string[];
    actor?: string;
    reason: string;
    llmProvider?: LibraryImportLlmProvider;
    progress?: LibraryImportProgressListener;
    transactionGuard?: (tx: SouthstarDb) => Promise<void>;
  },
): Promise<LibraryImportCandidateInstallResult> {
  let publication: Awaited<ReturnType<typeof prepareLibraryFilePublication>> | undefined;

  try {
    const draft = await loadLibraryImportCandidateDraft(db, input.draftId);
    const selectedCandidates = selectLibraryImportCandidates(draft.candidates, input.selectedCandidateIds);
    if (draft.coverageConstraints.length > 0) {
      const selectedKeys = new Set(selectedCandidates.map((candidate) => candidate.objectKey));
      normalizeLibraryImportCoverageTargets(
        draft.candidateCoverageTargets.filter((target) => selectedKeys.has(target.candidateObjectKey)),
        selectedCandidates,
        draft.coverageConstraints,
      );
    }
    const existingGraph = await loadLibraryImportOntologyExistingGraph(db, selectedCandidates);
    input.progress?.({
      event: "library.import.existing_graph.loaded",
      data: {
        draftId: input.draftId,
        nodeCount: existingGraph.nodes.length,
        edgeCount: existingGraph.edges.length,
      },
    });
    input.progress?.({
      event: "library.import.ontology.started",
      data: { draftId: input.draftId, selectedCandidateCount: selectedCandidates.length },
    });
    const ontologyAnalysis = input.llmProvider
      ? await analyzeLibraryImportOntologyResultWithLlm({
        candidates: selectedCandidates,
        scope: selectedCandidateScope(selectedCandidates),
        llmProvider: input.llmProvider,
        requestPrompt: typeof draft.payload.requestPrompt === "string" ? draft.payload.requestPrompt : undefined,
        sourceRepoPath: typeof draft.payload.sourceRepoPath === "string" ? draft.payload.sourceRepoPath : undefined,
        documents: asImportSourceDocuments(draft.payload.documents),
        existingGraph,
      })
      : { proposedEdges: draft.proposedEdges };
    const generatedEdges = ontologyAnalysis.proposedEdges;
    input.progress?.({
      event: "library.import.ontology.completed",
      data: {
        draftId: input.draftId,
        proposedEdgeCount: generatedEdges.length,
      },
    });
    input.progress?.({
      event: "library.import.install.started",
      data: { draftId: input.draftId, selectedCandidateCount: selectedCandidates.length },
    });
    const preflighted = await preflightLibraryImportCandidates(db, {
      root: input.root,
      draftId: input.draftId,
      candidates: selectedCandidates,
      documents: asImportSourceDocuments(draft.payload.documents),
      sourceRepoPath: typeof draft.payload.sourceRepoPath === "string" ? draft.payload.sourceRepoPath : undefined,
      allowExistingCandidateFiles: true,
    });
    const proposedEdges = selectLibraryImportCandidateEdges(generatedEdges, {
      selectedObjectKeys: new Set(selectedCandidates.map((candidate) => candidate.objectKey)),
      existingObjectKeys: new Set(existingGraph.nodes.map((node) => node.objectKey)),
      selectedEdgeIds: input.selectedEdgeIds,
    });

    publication = await prepareLibraryFilePublication({
      root: input.root,
      identity: libraryPublicationIdentity("candidate_install", input.draftId, draft.payload),
      files: preflighted.flatMap((file) => [
        {
          relativePath: file.relativePath,
          content: file.content,
          mode: file.existingFile ? "replace" as const : "create" as const,
          ...(file.originalContent === undefined ? {} : { expectedContent: file.originalContent }),
        },
        ...file.supportingFiles.map((supportingFile) => ({
          relativePath: supportingFile.relativePath,
          content: supportingFile.content,
          mode: supportingFile.existingFile ? "replace" as const : "create" as const,
          ...(supportingFile.originalContent === undefined ? {} : { expectedContent: supportingFile.originalContent }),
        })),
      ]),
    });

    const result = await db.tx(async (tx) => {
      try {
        await input.transactionGuard?.(tx);
      } catch (error) {
        // The guard may persist a stale marker while holding the Goal and import
        // rows. Return it as data so that marker commits before we rethrow and
        // clean up preflighted filesystem writes outside the transaction.
        return { transactionGuardRejected: true as const, error };
      }
      const lockedDraft = await tx.maybeOne<{ status: string }>(
        `select status from southstar.runtime_resources
          where resource_type = 'library_import_draft' and resource_key = $1
          for update`,
        [input.draftId],
      );
      if (lockedDraft?.status !== "draft") throw new Error(`library import draft install state changed: ${input.draftId}`);
      await acquireLibraryReconcileLockPg(tx);
      await publication!.publish();
      try {
        const catalog = await loadLibraryFileCatalog({ root: input.root });
        const { graphSync } = await reconcileLibraryCatalogLockedPg(tx, {
          catalog,
          root: input.root,
          trigger: "import_approval",
        });
        const installedObjects = preflighted.map((file) => {
          const object = graphSync.results.find((synced) => synced.object.objectKey === file.file.objectKey)?.object;
          if (!object) throw new Error(`library object sync result missing: ${file.file.objectKey}`);
          return {
            objectKey: file.file.objectKey,
            kind: file.candidate.kind,
            relativePath: file.relativePath,
            object,
          };
        });

        const installGeneratedAt = new Date().toISOString();
        const installedEdges = [];
        for (const edge of proposedEdges) {
          const sourceObject = await findLibraryObjectByKey(tx, edge.fromObjectKey);
          const targetObject = await findLibraryObjectByKey(tx, edge.toObjectKey);
          if (!sourceObject?.headVersionId || !targetObject?.headVersionId) {
            throw new Error(`library import ontology edge is missing version pins: ${edge.fromObjectKey} -> ${edge.toObjectKey}`);
          }
          installedEdges.push(await upsertLibraryEdge(tx, {
            fromObjectKey: edge.fromObjectKey,
            fromVersionRef: sourceObject.headVersionId,
            edgeType: edge.edgeType,
            toObjectKey: edge.toObjectKey,
            toVersionRef: targetObject.headVersionId,
            scope: scopeForImportedEdge(edge, selectedCandidates),
            status: "active",
            weight: edge.confidence,
            metadata: {
              source: input.llmProvider ? "library-import-ontology" : "library-import-candidate",
              draftId: input.draftId,
              newObjectKeys: installedObjects.map((object) => object.objectKey),
              confidence: edge.confidence,
              generatedAt: installGeneratedAt,
              ...(edge.rationale ? { rationale: edge.rationale } : {}),
            },
          }));
        }

        const install = {
          actor: input.actor ?? "operator",
          reason: input.reason,
          installedAt: installGeneratedAt,
          selectedCandidateIds: input.selectedCandidateIds,
          ...(input.selectedEdgeIds ? { selectedEdgeIds: input.selectedEdgeIds } : {}),
          generatedOntologyAt: installGeneratedAt,
          publicationId: publication!.publicationId,
          installedObjectKeys: installedObjects.map((object) => object.objectKey),
          installedObjects: installedObjects.map((object) => ({
            objectKey: object.objectKey,
            kind: object.kind,
            relativePath: object.relativePath,
            headVersionId: object.object.headVersionId,
          })),
          installedEdges: installedEdges.map((edge) => ({
            id: edge.id,
            fromObjectKey: edge.fromObjectKey,
            edgeType: edge.edgeType,
            toObjectKey: edge.toObjectKey,
            scope: edge.scope,
            metadata: edge.metadata,
          })),
        };

        const updated = await tx.query(
          `update southstar.runtime_resources
            set status = 'installed',
                payload_json = $3::jsonb,
                summary_json = $4::jsonb,
                updated_at = now()
          where id = $1
            and status = $2`,
          [
            draft.resourceId,
            draft.status,
            JSON.stringify({
              ...withoutTransientApplyState(draft.payload),
              status: "installed",
              proposedEdges,
              install,
            }),
            JSON.stringify({
              ...draft.summary,
              status: "installed",
              installedBy: install.actor,
              installedObjectKeys: install.installedObjectKeys,
              installedEdgeCount: installedEdges.length,
            }),
          ],
        );
        if ((updated.rowCount ?? 0) === 0) {
          throw new Error(`library import draft install state changed: ${input.draftId}`);
        }
        await commitLibraryFilePublicationPg(tx, publication!);

        return {
          draftId: input.draftId,
          status: "installed" as const,
          installedObjects,
          installedEdges,
          graph: {
            objectKeys: installedObjects.map((object) => object.objectKey),
            edgeIds: installedEdges.map((edge) => edge.id),
          },
        };
      } catch (error) {
        await publication!.rollbackPublished();
        await publication!.discard();
        throw error;
      }
    });

    if ("transactionGuardRejected" in result) {
      await publication.discard();
      throw result.error;
    }
    await finalizeCommittedLibraryPublication(publication);

    try {
      input.progress?.({
        event: "library.import.install.completed",
        data: {
          draftId: input.draftId,
          installedObjectCount: result.installedObjects.length,
          installedEdgeCount: result.installedEdges.length,
        },
      });
    } catch {
      // The database transaction and file writes have committed. A progress
      // observer failure must not roll back or delete committed Library state.
    }
    return result;
  } catch (error) {
    await markLibraryImportCandidateInstallFailed(db, input.draftId, error);
    throw error;
  }
}

async function preflightLibraryImportProposal(
  db: SouthstarDb,
  input: { root: string; proposal: LibraryImportProposal },
): Promise<PreflightedLibraryImportFile[]> {
  const seenPaths = new Set<string>();
  const seenObjectKeys = new Set<string>();
  const preflighted: PreflightedLibraryImportFile[] = [];

  for (const file of input.proposal.files) {
    if (seenPaths.has(file.relativePath)) {
      throw new Error(`library import proposal contains duplicate file: ${file.relativePath}`);
    }
    seenPaths.add(file.relativePath);
    const parsed = parseLibraryFileContent({ path: `library/${file.relativePath}`, content: file.content });
    if (!parsed.ok) {
      throw new Error(
        `library file is invalid: ${parsed.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ")}`,
      );
    }
    validateLibraryFileGraphReferences(parsed.file);
    if (seenObjectKeys.has(parsed.file.objectKey)) {
      throw new Error(`library import proposal contains duplicate object: ${parsed.file.objectKey}`);
    }
    seenObjectKeys.add(parsed.file.objectKey);
    if (await libraryFileExists(input.root, file.relativePath)) {
      throw new Error(`library import file already exists: ${file.relativePath}`);
    }
    if (await findLibraryObjectByKey(db, parsed.file.objectKey)) {
      throw new Error(`library import object already exists: ${parsed.file.objectKey}`);
    }
    preflighted.push({ relativePath: file.relativePath, content: file.content, file: parsed.file });
  }
  return preflighted;
}

export type LibraryImportCandidateDraft = {
  resourceId: string;
  status: string;
  payload: Record<string, unknown>;
  documents: LibraryImportSourceDocument[];
  summary: Record<string, unknown>;
  candidates: LibraryImportCandidate[];
  candidateCoverageTargets: LibraryImportCandidateCoverageTarget[];
  coverageConstraints: LibraryImportCoverageConstraint[];
  proposedEdges: LibraryImportProposedEdge[];
};

export async function loadLibraryImportCandidateDraft(
  db: SouthstarDb,
  draftId: string,
  options: { allowInstalled?: boolean } = {},
): Promise<LibraryImportCandidateDraft> {
  const resource = await db.maybeOne<LibraryImportDraftResourceRow>(
    `select id, status, title, payload_json, summary_json
       from southstar.runtime_resources
      where resource_type = $1 and resource_key = $2`,
    [LIBRARY_IMPORT_DRAFT_RESOURCE_TYPE, draftId],
  );
  if (!resource) throw new Error(`library import draft not found: ${draftId}`);
  const payload = asRecord(resource.payload_json);
  if (payload.schemaVersion !== LIBRARY_IMPORT_DRAFT_SCHEMA_VERSION) {
    throw new Error(`library import draft has unsupported schema: ${draftId}`);
  }
  if (resource.status !== "draft" && !(options.allowInstalled && resource.status === "installed")) {
    throw new Error(`library import draft is already ${resource.status}: ${draftId}`);
  }
  const candidates = asImportCandidates(payload.candidates);
  if (candidates.length === 0) {
    throw new Error(`library import draft has no candidates to install: ${draftId}`);
  }
  return {
    resourceId: resource.id,
    status: resource.status,
    payload,
    documents: asImportSourceDocuments(payload.documents),
    summary: asRecord(resource.summary_json),
    candidates,
    candidateCoverageTargets: asImportCandidateCoverageTargets(
      payload.candidateCoverageTargets,
      candidates,
      payload.coverageConstraints,
    ),
    coverageConstraints: asImportCoverageConstraints(payload.coverageConstraints),
    proposedEdges: asImportProposedEdges(payload.proposedEdges),
  };
}

async function preflightLibraryImportCandidates(
  db: SouthstarDb,
  input: {
    root: string;
    draftId: string;
    candidates: LibraryImportCandidate[];
    documents?: LibraryImportSourceDocument[];
    sourceRepoPath?: string;
    allowExistingCandidateFiles?: boolean;
  },
): Promise<Array<PreflightedLibraryImportFile & {
  candidate: LibraryImportCandidate;
  supportingFiles: SupportingLibraryImportFile[];
}>> {
  const seenPaths = new Set<string>();
  const seenObjectKeys = new Set<string>();
  const preflighted: Array<PreflightedLibraryImportFile & {
    candidate: LibraryImportCandidate;
    supportingFiles: SupportingLibraryImportFile[];
  }> = [];
  const sourceDocuments = new Map((input.documents ?? []).map((document) => [document.path, document]));

  for (const candidate of input.candidates) {
    const rendered = renderLibraryImportCandidate(input.draftId, candidate, {
      sourceContent: await sourceContentForCandidate(candidate, {
        documents: sourceDocuments,
        sourceRepoPath: input.sourceRepoPath,
      }),
    });
    if (seenPaths.has(rendered.relativePath)) {
      throw new Error(`library import candidates contain duplicate file: ${rendered.relativePath}`);
    }
    seenPaths.add(rendered.relativePath);
    if (seenObjectKeys.has(candidate.objectKey)) {
      throw new Error(`library import candidates contain duplicate object: ${candidate.objectKey}`);
    }
    seenObjectKeys.add(candidate.objectKey);

    const parsed = parseLibraryFileContent({ path: `library/${rendered.relativePath}`, content: rendered.content });
    if (!parsed.ok) {
      throw new Error(
        `library file is invalid: ${parsed.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ")}`,
      );
    }
    validateLibraryFileGraphReferences(parsed.file);
    if (parsed.file.objectKey !== candidate.objectKey) {
      throw new Error(`library import candidate rendered unexpected object: ${parsed.file.objectKey}`);
    }
    const existingFile = await candidateFileExists(input.root, rendered.relativePath, candidate);
    if (existingFile && !input.allowExistingCandidateFiles) {
      throw new Error(`library import file already exists: ${rendered.relativePath}`);
    }
    const originalContent = existingFile
      ? (await readLibraryFile({ root: input.root, relativePath: rendered.relativePath })).content
      : undefined;
    const existingObject = await findLibraryObjectByKey(db, parsed.file.objectKey);
    if (existingObject && !input.allowExistingCandidateFiles) {
      throw new Error(`library import object already exists: ${parsed.file.objectKey}`);
    }
    const supportingFiles = await supportingFilesForCandidate(candidate, {
      sourceRepoPath: input.sourceRepoPath,
      destinationSlug: slugFromCandidate(candidate),
    });
    for (const supportingFile of supportingFiles) {
      if (seenPaths.has(supportingFile.relativePath)) {
        throw new Error(`library import candidates contain duplicate file: ${supportingFile.relativePath}`);
      }
      seenPaths.add(supportingFile.relativePath);
      const existingSupportingFile = await supportingFileExists(input.root, supportingFile.relativePath, candidate);
      if (existingSupportingFile && !input.allowExistingCandidateFiles) {
        throw new Error(`library import file already exists: ${supportingFile.relativePath}`);
      }
      supportingFile.existingFile = existingSupportingFile;
      supportingFile.originalContent = existingSupportingFile
        ? await readFile(resolveLibraryImportPath(input.root, supportingFile.relativePath))
        : undefined;
    }
    preflighted.push({
      relativePath: rendered.relativePath,
      content: rendered.content,
      file: parsed.file,
      existingFile: existingFile === true,
      ...(originalContent === undefined ? {} : { originalContent }),
      candidate,
      supportingFiles,
    });
  }

  return preflighted;
}

function selectLibraryImportCandidates(
  candidates: LibraryImportCandidate[],
  selectedCandidateIds: string[],
): LibraryImportCandidate[] {
  if (!Array.isArray(selectedCandidateIds) || selectedCandidateIds.length === 0) {
    throw new Error("selectedCandidateIds is required");
  }
  const byKey = new Map(candidates.map((candidate) => [candidate.objectKey, candidate]));
  const selected: LibraryImportCandidate[] = [];
  const seen = new Set<string>();
  for (const candidateId of selectedCandidateIds) {
    if (typeof candidateId !== "string" || candidateId.length === 0) {
      throw new Error("selectedCandidateIds must contain strings");
    }
    if (seen.has(candidateId)) continue;
    const candidate = byKey.get(candidateId);
    if (!candidate) throw new Error(`library import candidate not found: ${candidateId}`);
    selected.push(candidate);
    seen.add(candidateId);
  }
  return selected;
}

function selectedCandidateScope(candidates: LibraryImportCandidate[]): string {
  const scopes = new Set(
    candidates.map((candidate) => candidate.scope.trim()).filter((scope) => scope.length > 0),
  );
  if (scopes.size === 0) throw new Error("selected Library import candidates require an explicit scope");
  if (scopes.size > 1) {
    throw new Error(`selected Library import candidates must share one scope: ${[...scopes].sort().join(", ")}`);
  }
  return [...scopes][0]!;
}

function selectLibraryImportCandidateEdges(
  proposedEdges: LibraryImportProposedEdge[],
  input: { selectedObjectKeys: Set<string>; existingObjectKeys?: Set<string>; selectedEdgeIds?: string[] },
): LibraryImportProposedEdge[] {
  const selectedEdgeIds = input.selectedEdgeIds ? new Set(input.selectedEdgeIds) : null;
  const availableEdgeIds = new Set(proposedEdges.map(libraryImportEdgeId));
  const existingObjectKeys = input.existingObjectKeys ?? new Set<string>();
  const allowedObjectKeys = new Set([...input.selectedObjectKeys, ...existingObjectKeys]);
  if (selectedEdgeIds) {
    for (const edgeId of selectedEdgeIds) {
      if (!availableEdgeIds.has(edgeId)) throw new Error(`library import proposed edge not found: ${edgeId}`);
    }
  }

  return proposedEdges.filter((edge) => {
    if (!allowedObjectKeys.has(edge.fromObjectKey) || !allowedObjectKeys.has(edge.toObjectKey)) {
      return false;
    }
    if (!input.selectedObjectKeys.has(edge.fromObjectKey) && !input.selectedObjectKeys.has(edge.toObjectKey)) {
      return false;
    }
    return selectedEdgeIds ? selectedEdgeIds.has(libraryImportEdgeId(edge)) : true;
  });
}

function libraryImportEdgeId(edge: LibraryImportProposedEdge): string {
  return `${edge.fromObjectKey}|${edge.edgeType}|${edge.toObjectKey}`;
}

const ONTOLOGY_GRAPH_KINDS: ReadonlySet<LibraryDefinitionKind> = new Set([
  "agent_definition",
  "skill_spec",
  "tool_definition",
  "mcp_tool_grant",
  "vault_lease_policy",
  "domain_taxonomy",
]);

async function loadLibraryImportOntologyExistingGraph(
  db: SouthstarDb,
  selectedCandidates: LibraryImportCandidate[],
): Promise<LibraryImportOntologyExistingGraph> {
  const selectedObjectKeys = new Set(selectedCandidates.map((candidate) => candidate.objectKey));
  const objects = (await listLibraryObjects(db, { status: "approved" }))
    .filter((object) => ONTOLOGY_GRAPH_KINDS.has(object.objectKind))
    .filter((object) => !selectedObjectKeys.has(object.objectKey));
  const objectKeys = new Set(objects.map((object) => object.objectKey));
  const edges = (await listLibraryEdges(db, { status: "active" }))
    .filter((edge) => objectKeys.has(edge.fromObjectKey) && objectKeys.has(edge.toObjectKey));

  return {
    nodes: objects.map((object) => ({
      objectKey: object.objectKey,
      objectKind: object.objectKind,
      status: object.status,
      title: stringFromState(object.state, "title") ?? stringFromState(object.state, "name"),
      scope: stringFromState(object.state, "scope"),
      summary: stringFromState(object.state, "summary") ?? stringFromState(object.state, "description"),
      headVersionId: object.headVersionId,
    })),
    edges: edges.map((edge) => ({
      fromObjectKey: edge.fromObjectKey,
      edgeType: edge.edgeType,
      toObjectKey: edge.toObjectKey,
      scope: edge.scope,
      weight: edge.weight,
    })),
  };
}

function scopeForImportedEdge(edge: LibraryImportProposedEdge, selectedCandidates: LibraryImportCandidate[]): string {
  const scope = selectedCandidateScope(selectedCandidates);
  const endpointScopes = [edge.fromObjectKey, edge.toObjectKey]
    .map((objectKey) => selectedCandidates.find((candidate) => candidate.objectKey === objectKey)?.scope.trim())
    .filter((candidateScope): candidateScope is string => Boolean(candidateScope));
  if (endpointScopes.length === 0) {
    throw new Error(`library import ontology edge has no selected candidate endpoint: ${edge.fromObjectKey} -> ${edge.toObjectKey}`);
  }
  if (endpointScopes.some((candidateScope) => candidateScope !== scope)) {
    throw new Error(`library import ontology edge crosses selected candidate scopes: ${edge.fromObjectKey} -> ${edge.toObjectKey}`);
  }
  return scope;
}

function stringFromState(state: Record<string, unknown>, key: string): string | undefined {
  const value = state[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function renderLibraryImportCandidate(
  draftId: string,
  candidate: LibraryImportCandidate,
  options: { sourceContent?: string } = {},
): { relativePath: string; content: string } {
  if (candidate.kind === "artifact" && !candidate.payloadSchema) {
    throw new Error(`artifact candidate ${candidate.objectKey} is missing payloadSchema`);
  }
  const slug = slugFromCandidate(candidate);
  const relativePath = candidateRelativePath(candidate.kind, slug);
  const schemaVersion = candidateSchemaVersion(candidate.kind);
  const title = yamlScalar(candidate.title);
  const scope = yamlScalar(candidate.scope);
  const provenance = [
    `importDraftId: ${yamlScalar(draftId)}`,
    `importCandidateKey: ${yamlScalar(candidate.objectKey)}`,
    ...(candidate.sourcePath ? [`importSourcePath: ${yamlScalar(candidate.sourcePath)}`] : []),
  ].join("\n");

  if (candidate.kind !== "agent" && candidate.kind !== "skill") {
    const definitionLines = candidate.kind === "domain"
      ? [
        ...(candidate.description ? [`description: ${yamlScalar(candidate.description)}`] : []),
        ...yamlArray("aliases", candidate.aliases),
      ]
      : candidate.kind === "capability"
        ? [
          `description: ${yamlScalar(candidate.description ?? "")}`,
          ...yamlArray("requiredOperations", candidate.requiredOperations),
        ]
        : candidate.kind === "tool"
          ? [
            ...(candidate.description ? [`description: ${yamlScalar(candidate.description)}`] : []),
            ...yamlArray("runtimeToolNames", candidate.runtimeToolNames),
            ...yamlArray("observationSchemaRefs", candidate.observationSchemaRefs),
          ]
        : candidate.kind === "artifact"
          ? [
            ...(candidate.description ? [`description: ${yamlScalar(candidate.description)}`] : []),
            ...(candidate.semanticTags ? yamlArray("semanticTags", candidate.semanticTags) : []),
            `artifactType: ${yamlScalar(candidate.artifactType ?? "")}`,
            ...yamlArray("mediaTypes", candidate.mediaTypes),
            `schemaRef: ${yamlScalar(candidate.schemaRef ?? "")}`,
            `payloadSchema: ${JSON.stringify(candidate.payloadSchema)}`,
            ...yamlArray("provenanceRequirements", candidate.provenanceRequirements),
          ]
          : candidate.kind === "evaluator"
            ? [
              ...(candidate.description ? [`description: ${yamlScalar(candidate.description)}`] : []),
              ...(candidate.semanticTags ? yamlArray("semanticTags", candidate.semanticTags) : []),
              ...yamlArray("validatesArtifactRefs", candidate.validatesArtifactRefs),
              ...yamlArray("requiredInputs", candidate.requiredInputs),
              ...yamlArray("verificationModes", candidate.verificationModes),
              ...yamlVerificationProcedures(candidate.verificationProcedures),
              ...yamlEvaluatorSteps(candidate.evaluators),
              `independencePolicy: ${yamlScalar(candidate.independencePolicy ?? "")}`,
              `resultSchemaRef: ${yamlScalar(candidate.resultSchemaRef ?? "")}`,
              ...yamlArray("failureClassifications", candidate.failureClassifications),
            ]
            : candidate.description ? [`description: ${yamlScalar(candidate.description)}`] : [];
    return {
      relativePath,
      content: [
        `schemaVersion: ${schemaVersion}`,
        `id: ${candidate.objectKey}`,
        `title: ${title}`,
        `scope: ${scope}`,
        "status: approved",
        ...definitionLines,
        provenance,
        "",
      ].join("\n"),
    };
  }

  const heading = candidate.kind === "agent" ? "Identity" : "Instructions";
  const body = options.sourceContent
    ? [
      `# ${heading}`,
      "",
      `Imported ${candidate.kind} candidate from library import draft ${draftId}.`,
      "",
      "## Source Definition",
      "",
      options.sourceContent.trim(),
      "",
    ]
    : [
      `# ${heading}`,
      "",
      `Imported ${candidate.kind} candidate from library import draft ${draftId}.`,
      "",
    ];
  return {
    relativePath,
    content: [
      "---",
      `schemaVersion: ${schemaVersion}`,
      `id: ${candidate.objectKey}`,
      `title: ${title}`,
      `scope: ${scope}`,
      "status: approved",
      ...(candidate.description ? [`description: ${yamlScalar(candidate.description)}`] : []),
      ...(candidate.kind === "agent" ? [`runtimeRole: ${JSON.stringify(candidate.runtimeRole)}`] : []),
      provenance,
      "---",
      "",
      ...body,
    ].join("\n"),
  };
}

async function sourceContentForCandidate(
  candidate: LibraryImportCandidate,
  input: { documents: Map<string, LibraryImportSourceDocument>; sourceRepoPath?: string },
): Promise<string | undefined> {
  if (!candidate.sourcePath || (candidate.kind !== "agent" && candidate.kind !== "skill")) return undefined;
  const document = input.documents.get(candidate.sourcePath);
  if (document) return document.content;
  if (!input.sourceRepoPath) return undefined;
  return await readImportSourceFile(input.sourceRepoPath, candidate.sourcePath);
}

async function supportingFilesForCandidate(
  candidate: LibraryImportCandidate,
  input: { sourceRepoPath?: string; destinationSlug: string },
): Promise<SupportingLibraryImportFile[]> {
  if (candidate.kind !== "skill" || !candidate.sourcePath || !input.sourceRepoPath) return [];
  const sourceDirectory = await resolveImportSourceDirectory(input.sourceRepoPath, candidate.sourcePath);
  if (!sourceDirectory) return [];
  const files = await collectImportSourceFiles(sourceDirectory.absolutePath, sourceDirectory.absolutePath);
  return files.map((file) => ({
    relativePath: path.posix.join("skills", input.destinationSlug, file.relativePath),
    content: file.content,
  }));
}

async function resolveImportSourceDirectory(
  sourceRepoPath: string,
  sourcePath: string,
): Promise<{ absolutePath: string } | null> {
  const sourceFile = resolveImportSourcePath(sourceRepoPath, sourcePath);
  const sourceStats = await stat(sourceFile);
  if (sourceStats.isDirectory()) return { absolutePath: sourceFile };
  if (!sourceStats.isFile()) return null;
  if (path.basename(sourceFile).toLowerCase() !== "skill.md") return null;
  return { absolutePath: path.dirname(sourceFile) };
}

async function collectImportSourceFiles(
  directory: string,
  root: string,
): Promise<Array<{ relativePath: string; content: Buffer }>> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: Array<{ relativePath: string; content: Buffer }> = [];
  for (const entry of entries) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const absolutePath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...await collectImportSourceFiles(absolutePath, root));
      continue;
    }
    if (!entry.isFile()) continue;
    files.push({
      relativePath: toPosixPath(path.relative(root, absolutePath)),
      content: await readFile(absolutePath),
    });
  }
  return files.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
}

async function readImportSourceFile(sourceRepoPath: string, sourcePath: string): Promise<string> {
  return await readFile(resolveImportSourcePath(sourceRepoPath, sourcePath), "utf8");
}

function resolveImportSourcePath(sourceRepoPath: string, sourcePath: string): string {
  const normalizedSegments = sourcePath.split(/[\\/]+/g).filter(Boolean);
  if (normalizedSegments.length === 0 || normalizedSegments.some((segment) => segment === "." || segment === "..")) {
    throw new Error(`library import candidate sourcePath is invalid: ${sourcePath}`);
  }
  const root = path.resolve(sourceRepoPath);
  const filePath = path.resolve(root, ...normalizedSegments);
  const relative = path.relative(root, filePath);
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`library import candidate sourcePath escapes source repo: ${sourcePath}`);
  }
  return filePath;
}

function slugFromCandidate(candidate: LibraryImportCandidate): string {
  const prefix = `${candidate.kind}.`;
  if (!candidate.objectKey.startsWith(prefix)) {
    throw new Error(`library import candidate objectKey must start with ${prefix}: ${candidate.objectKey}`);
  }
  const slug = candidate.objectKey.slice(prefix.length)
    .replaceAll(/[^A-Za-z0-9._-]+/g, "-")
    .replaceAll(/^-+|-+$/g, "")
    .toLowerCase();
  if (slug.length === 0) throw new Error(`library import candidate objectKey has empty slug: ${candidate.objectKey}`);
  return slug;
}

function candidateRelativePath(kind: LibraryImportCandidateKind, slug: string): string {
  if (kind === "agent") return `agents/${slug}.agent.md`;
  if (kind === "skill") return `skills/${slug}.skill.md`;
  if (kind === "tool") return `tools/${slug}.tool.yaml`;
  if (kind === "mcp") return `mcp/${slug}.mcp.yaml`;
  if (kind === "domain") return `domains/${slug}.domain.yaml`;
  if (kind === "capability") return `capabilities/${slug}.capability.yaml`;
  if (kind === "artifact") return `artifacts/${slug}.artifact.yaml`;
  return `evaluators/${slug}.evaluator.yaml`;
}

function candidateSchemaVersion(kind: LibraryImportCandidateKind): string {
  if (kind === "agent") return "southstar.library.agent_definition_file.v1";
  if (kind === "skill") return "southstar.library.skill_spec_file.v1";
  if (kind === "tool") return "southstar.library.tool_definition_file.v2";
  if (kind === "mcp") return "southstar.library.mcp_grant_file.v1";
  if (kind === "domain") return "southstar.library.domain_taxonomy_file.v1";
  if (kind === "capability") return "southstar.library.capability_spec_file.v1";
  if (kind === "artifact") return "southstar.library.artifact_contract_file.v2";
  return "southstar.library.evaluator_profile_file.v2";
}

function asImportCandidates(value: unknown): LibraryImportCandidate[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => {
    const record = asRecord(item);
    const objectKey = requiredString(record.objectKey, "candidates.objectKey");
    const kind = requiredImportCandidateKind(record.kind);
    const kindFields = normalizeLibraryImportCandidateKindFields(record, kind, objectKey);
    const selectedByDefault = requiredBoolean(record.selectedByDefault, `candidates.${objectKey}.selectedByDefault`);
    const confidence = optionalConfidence(record.confidence, `candidates.${objectKey}.confidence`);
    const domain = optionalStrictString(record.domain, `candidates.${objectKey}.domain`);
    const displayDomain = optionalStrictString(record.displayDomain, `candidates.${objectKey}.displayDomain`);
    const classificationReason = optionalStrictString(record.classificationReason, `candidates.${objectKey}.classificationReason`);
    const sourcePath = optionalStrictString(record.sourcePath, `candidates.${objectKey}.sourcePath`);
    const candidate: LibraryImportCandidate = {
      objectKey,
      kind,
      title: requiredString(record.title, "candidates.title"),
      scope: requiredString(record.scope, "candidates.scope"),
      ...(domain ? { domain } : {}),
      ...(displayDomain ? { displayDomain } : {}),
      ...(classificationReason ? { classificationReason } : {}),
      ...(sourcePath ? { sourcePath } : {}),
      selectedByDefault,
      ...(confidence !== undefined ? { confidence } : {}),
      ...kindFields,
    };
    return candidate;
  });
}

function asImportCandidateCoverageTargets(
  value: unknown,
  candidates: LibraryImportCandidate[],
  constraintsValue: unknown,
): LibraryImportCandidateCoverageTarget[] {
  return normalizeLibraryImportCoverageTargets(value, candidates, asImportCoverageConstraints(constraintsValue));
}

function asImportCoverageConstraints(value: unknown): LibraryImportCoverageConstraint[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error("coverageConstraints must be an array");
  return value.map((item, index) => {
    const record = asRecord(item);
    if (typeof record.blocking !== "boolean") throw new Error(`coverageConstraints.${index}.blocking must be boolean`);
    if (!Array.isArray(record.criterionIds) || record.criterionIds.some((criterionId) => typeof criterionId !== "string" || criterionId.trim().length === 0)) {
      throw new Error(`coverageConstraints.${index}.criterionIds must be a string array`);
    }
    if (!Array.isArray(record.criterionStatements)) {
      throw new Error(`coverageConstraints.${index}.criterionStatements must be an array`);
    }
    const criterionStatements = record.criterionStatements.map((item, criterionIndex) => {
      const criterion = asRecord(item);
      const requiredAssurance = requiredString(
        criterion.requiredAssurance,
        `coverageConstraints.${index}.criterionStatements.${criterionIndex}.requiredAssurance`,
      );
      if (!(["deterministic", "browser_interaction", "semantic_review", "human_approval"] as string[]).includes(requiredAssurance)) {
        throw new Error(`coverageConstraints.${index}.criterionStatements.${criterionIndex}.requiredAssurance is unsupported`);
      }
      return {
        criterionId: requiredString(criterion.criterionId, `coverageConstraints.${index}.criterionStatements.${criterionIndex}.criterionId`),
        statement: requiredString(criterion.statement, `coverageConstraints.${index}.criterionStatements.${criterionIndex}.statement`),
        requiredAssurance: requiredAssurance as LibraryImportCoverageConstraint["criterionStatements"][number]["requiredAssurance"],
      };
    });
    const criterionIds = [...new Set(record.criterionIds as string[])].sort();
    const statementIds = [...new Set(criterionStatements.map((criterion) => criterion.criterionId))].sort();
    if (JSON.stringify(criterionIds) !== JSON.stringify(statementIds)) {
      throw new Error(`coverageConstraints.${index}.criterionStatements must describe every criterionId exactly once`);
    }
    if (record.expectedOutcomeArtifacts !== undefined && !Array.isArray(record.expectedOutcomeArtifacts)) {
      throw new Error(`coverageConstraints.${index}.expectedOutcomeArtifacts must be an array`);
    }
    const expectedOutcomeArtifacts = (record.expectedOutcomeArtifacts ?? []).map((item, artifactIndex) => {
      const artifact = asRecord(item);
      const mediaType = artifact.mediaType === undefined
        ? undefined
        : requiredString(artifact.mediaType, `coverageConstraints.${index}.expectedOutcomeArtifacts.${artifactIndex}.mediaType`);
      return {
        description: requiredString(artifact.description, `coverageConstraints.${index}.expectedOutcomeArtifacts.${artifactIndex}.description`),
        ...(mediaType ? { mediaType } : {}),
      };
    });
    return {
      gapRef: requiredString(record.gapRef, `coverageConstraints.${index}.gapRef`),
      requirementId: requiredString(record.requirementId, `coverageConstraints.${index}.requirementId`),
      criterionIds,
      blocking: record.blocking,
      gapKind: requiredString(record.gapKind, `coverageConstraints.${index}.gapKind`),
      ...(record.requirementStatement === undefined ? {} : {
        requirementStatement: requiredString(record.requirementStatement, `coverageConstraints.${index}.requirementStatement`),
      }),
      criterionStatements,
      expectedOutcomeArtifacts,
      verificationIntent: strictStoredStringArray(
        record.verificationIntent,
        `coverageConstraints.${index}.verificationIntent`,
      ),
    };
  });
}

function strictStoredStringArray(value: unknown, label: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.trim().length === 0)) {
    throw new Error(`${label} must be a string array`);
  }
  return [...new Set(value as string[])].sort();
}

function asImportSourceDocuments(value: unknown): LibraryImportSourceDocument[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const record = asRecord(item);
    if (typeof record.path !== "string" || typeof record.label !== "string" || typeof record.content !== "string") return [];
    return [{ path: record.path, label: record.label, content: record.content }];
  });
}

function asImportProposedEdges(value: unknown): LibraryImportProposedEdge[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => {
    const record = asRecord(item);
    return {
      fromObjectKey: requiredString(record.fromObjectKey, "proposedEdges.fromObjectKey"),
      edgeType: requiredImportEdgeType(record.edgeType),
      toObjectKey: requiredString(record.toObjectKey, "proposedEdges.toObjectKey"),
      confidence: typeof record.confidence === "number" ? record.confidence : 0.5,
      ...(typeof record.rationale === "string" && record.rationale.length > 0 ? { rationale: record.rationale } : {}),
    };
  });
}

function requiredImportCandidateKind(value: unknown): LibraryImportCandidateKind {
  if (
    value === "agent" || value === "skill" || value === "tool" || value === "mcp"
    || value === "domain" || value === "capability" || value === "artifact" || value === "evaluator"
  ) return value;
  throw new Error(`library import candidate kind is invalid: ${String(value)}`);
}

function requiredImportEdgeType(value: unknown): LibraryImportEdgeType {
  if (
    value === "uses" ||
    value === "requires" ||
    value === "belongs_to_domain" ||
    value === "has_capability" ||
    value === "provides" ||
    value === "conflicts_with" ||
    value === "precedes" ||
    value === "workflow_precedes" ||
    value === "unblocks" ||
    value === "validates" ||
    value === "reviews" ||
    value === "produces" ||
    value === "consumes" ||
    value === "similar_to" ||
    value === "substitutes" ||
    value === "complements" ||
    value === "incompatible_with" ||
    value === "requires_approval" ||
    value === "requires_secret_group" ||
    value === "requires_secret"
  ) {
    return value;
  }
  throw new Error(`library import proposed edge type is invalid: ${String(value)}`);
}

function yamlScalar(value: string): string {
  return JSON.stringify(value.replaceAll(/\r?\n/g, " ").trim());
}

function yamlArray(key: string, values: string[] | undefined): string[] {
  if (!values || values.length === 0) return [`${key}: []`];
  return [`${key}:`, ...values.map((value) => `  - ${yamlScalar(value)}`)];
}

function yamlVerificationProcedures(
  procedures: LibraryImportCandidate["verificationProcedures"],
): string[] {
  if (!procedures || procedures.length === 0) return ["verificationProcedures: []"];
  const lines = ["verificationProcedures:"];
  for (const procedure of procedures) {
    lines.push(`  - id: ${yamlScalar(procedure.id)}`);
    if (procedure.procedureVersionRef) lines.push(`    procedureVersionRef: ${yamlScalar(procedure.procedureVersionRef)}`);
    lines.push(`    checkKind: ${yamlScalar(procedure.checkKind)}`);
    lines.push(`    instruction: ${yamlScalar(procedure.instruction)}`);
    if (procedure.oracleRef) {
      lines.push(`    oracleRef: ${yamlScalar(procedure.oracleRef)}`);
      lines.push(`    oracleVersionRef: ${yamlScalar(procedure.oracleVersionRef!)}`);
    }
    if (procedure.parameterSchema && Object.keys(procedure.parameterSchema).length > 0) {
      // The library file parser intentionally supports the canonical scalar/object
      // surface, not arbitrary YAML nesting. Keep this contract object on one
      // JSON-valued line so its parameter names cannot be mistaken for procedure
      // fields during the round trip.
      lines.push(`    parameterSchema: ${JSON.stringify(procedure.parameterSchema)}`);
    }
    lines.push("    acceptedArtifactContractRefs:");
    for (const artifactRef of procedure.acceptedArtifactContractRefs ?? []) {
      lines.push(`      - ${yamlScalar(artifactRef)}`);
    }
    const observationSchemaRefs = procedure.acceptedObservationSchemaRefs;
    if (!observationSchemaRefs) {
      throw new Error(`library import evaluator procedure ${procedure.id} is missing acceptedObservationSchemaRefs`);
    }
    if (observationSchemaRefs.length === 0) {
      lines.push("    acceptedObservationSchemaRefs: []");
    } else {
      lines.push("    acceptedObservationSchemaRefs:");
      for (const schemaRef of observationSchemaRefs) {
        lines.push(`      - ${yamlScalar(schemaRef)}`);
      }
    }
  }
  return lines;
}

function yamlEvaluatorSteps(
  evaluators: LibraryImportCandidate["evaluators"],
): string[] {
  if (!evaluators || evaluators.length === 0) return [];
  const lines = ["evaluators:"];
  for (const evaluator of evaluators) {
    lines.push(`  - id: ${yamlScalar(evaluator.id)}`);
    lines.push(`    kind: ${yamlScalar(evaluator.kind)}`);
    lines.push(`    config: ${JSON.stringify(evaluator.config)}`);
    lines.push(`    required: ${evaluator.required ? "true" : "false"}`);
  }
  return lines;
}

function yamlObject(key: string, value: Record<string, string> | undefined): string[] {
  if (!value) return [];
  return [`${key}:`, ...Object.entries(value).map(([name, item]) => `  ${name}: ${yamlScalar(item)}`)];
}

function requiredBoolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw new Error(`${label} must be a boolean`);
  return value;
}

function optionalConfidence(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`${label} must be a number between 0 and 1`);
  }
  return value;
}

function optionalStrictString(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim().length === 0) throw new Error(`${label} must be a non-empty string`);
  return value;
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

async function libraryFileExists(root: string, relativePath: string): Promise<boolean> {
  try {
    await readLibraryFile({ root, relativePath });
    return true;
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function candidateFileExists(
  root: string,
  relativePath: string,
  candidate: LibraryImportCandidate,
): Promise<boolean> {
  try {
    const existing = await readLibraryFile({ root, relativePath });
    if (!existing.parsed.ok) throw new Error(`library import file already exists: ${relativePath}`);
    if (existing.parsed.file.objectKey !== candidate.objectKey) {
      throw new Error(`library import file already exists for different object: ${relativePath}`);
    }
    return true;
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function supportingFileExists(
  root: string,
  relativePath: string,
  candidate: LibraryImportCandidate,
): Promise<boolean> {
  try {
    const absolutePath = resolveLibraryImportPath(root, relativePath);
    await stat(absolutePath);
    const expectedPrefix = `skills/${slugFromCandidate(candidate)}/`;
    if (!relativePath.startsWith(expectedPrefix)) {
      throw new Error(`library import file already exists outside candidate directory: ${relativePath}`);
    }
    return true;
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function resolveLibraryImportPath(root: string, relativePath: string): string {
  const normalizedSegments = relativePath.split(/[\\/]+/g).filter(Boolean);
  if (normalizedSegments.length === 0 || normalizedSegments.some((segment) => segment === "." || segment === "..")) {
    throw new Error(`library import file path is invalid: ${relativePath}`);
  }
  const resolvedRoot = path.resolve(root);
  const resolvedPath = path.resolve(resolvedRoot, ...normalizedSegments);
  const relative = path.relative(resolvedRoot, resolvedPath);
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`library import file path escapes library root: ${relativePath}`);
  }
  return resolvedPath;
}

function toPosixPath(value: string): string {
  return value.split(path.sep).join("/");
}

async function reserveLibraryImportDraftApproval(
  db: SouthstarDb,
  input: { draftId: string; actor: string; reason: string },
): Promise<
  | { kind: "already-approved"; result: LibraryImportDraftApprovalResult }
  | LibraryImportDraftApplyReservation
> {
  return await db.tx(async (tx) => {
    const resource = await tx.maybeOne<LibraryImportDraftResourceRow>(
      `select id, status, title, payload_json, summary_json
         from southstar.runtime_resources
        where resource_type = $1 and resource_key = $2
        for update`,
      [LIBRARY_IMPORT_DRAFT_RESOURCE_TYPE, input.draftId],
    );
    if (!resource) throw new Error(`library import draft not found: ${input.draftId}`);
    const payload = asRecord(resource.payload_json);
    if (payload.schemaVersion !== LIBRARY_IMPORT_DRAFT_SCHEMA_VERSION) {
      throw new Error(`library import draft has unsupported schema: ${input.draftId}`);
    }
    const proposal = asProposal(payload.proposal);
    const summary = asRecord(resource.summary_json);
    const title = resource.title ?? `Library import draft: ${input.draftId}`;

    if (resource.status === "approved") {
      return {
        kind: "already-approved",
        result: approvedResultFromPayload(input.draftId, payload, proposal),
      };
    }
    if (resource.status === "applying") {
      const existingLease = asApprovalLease(payload.approvalLease);
      if (existingLease && Date.parse(existingLease.expiresAt) > Date.now()) {
        throw new Error(`library import draft is already applying: ${input.draftId}`);
      }
      const approval = asApproval(payload.approval) ?? {
        actor: input.actor,
        reason: input.reason,
        approvedAt: new Date().toISOString(),
      };
      const approvalLease = newApprovalLease();
      await tx.query(
        `update southstar.runtime_resources
            set payload_json = $2::jsonb,
                summary_json = $3::jsonb,
                updated_at = now()
          where id = $1`,
        [
          resource.id,
          JSON.stringify({ ...payload, status: "applying", approval, approvalLease }),
          JSON.stringify({ ...summary, status: "applying", approvedBy: approval.actor }),
        ],
      );
      return {
        kind: "apply",
        resourceId: resource.id,
        title,
        payload,
        summary,
        proposal,
        approval,
        approvalLease,
      };
    }
    if (resource.status !== "draft") {
      throw new Error(`library import draft is already ${resource.status}: ${input.draftId}`);
    }

    const approval = {
      actor: input.actor,
      reason: input.reason,
      approvedAt: new Date().toISOString(),
    };
    const approvalLease = newApprovalLease();
    await tx.query(
      `update southstar.runtime_resources
          set status = 'applying',
              payload_json = $2::jsonb,
              summary_json = $3::jsonb,
              updated_at = now()
        where id = $1`,
      [
        resource.id,
        JSON.stringify({ ...payload, status: "applying", approval, approvalLease }),
        JSON.stringify({ ...summary, status: "applying", approvedBy: approval.actor }),
      ],
    );

    return {
      kind: "apply",
      resourceId: resource.id,
      title,
      payload,
      summary,
      proposal,
      approval,
      approvalLease,
    };
  });
}

async function markLibraryImportDraftApplyFailed(
  db: SouthstarDb,
  reserved: LibraryImportDraftApplyReservation,
  error: unknown,
): Promise<void> {
  const message = error instanceof Error ? error.message : String(error);
  await db.query(
    `update southstar.runtime_resources
        set status = 'draft',
            payload_json = $2::jsonb,
            summary_json = $3::jsonb,
            updated_at = now()
      where id = $1
        and status = 'applying'
        and payload_json->'approvalLease'->>'attemptId' = $4`,
    [
      reserved.resourceId,
      JSON.stringify({
        ...reserved.payload,
        status: "draft",
        approvalLease: reserved.approvalLease,
        lastError: {
          message,
          failedAt: new Date().toISOString(),
          approvalAttempt: reserved.approval,
        },
      }),
      JSON.stringify({
        ...reserved.summary,
        status: "draft",
        lastError: message,
      }),
      reserved.approvalLease.attemptId,
    ],
  );
}

async function markLibraryImportCandidateInstallFailed(
  db: SouthstarDb,
  draftId: string,
  error: unknown,
): Promise<void> {
  const message = error instanceof Error ? error.message : String(error);
  await db.query(
    `update southstar.runtime_resources
        set status = 'draft',
            payload_json = payload_json || $3::jsonb,
            summary_json = coalesce(summary_json, '{}'::jsonb) || $4::jsonb,
            updated_at = now()
      where resource_type = $1
        and resource_key = $2
        and status = 'draft'`,
    [
      LIBRARY_IMPORT_DRAFT_RESOURCE_TYPE,
      draftId,
      JSON.stringify({
        status: "draft",
        lastError: {
          message,
          failedAt: new Date().toISOString(),
          installAttempt: true,
        },
      }),
      JSON.stringify({
        status: "draft",
        lastError: message,
      }),
    ],
  );
}

function approvedResultFromPayload(
  draftId: string,
  payload: Record<string, unknown>,
  proposal: LibraryImportProposal,
): LibraryImportDraftApprovalResult {
  const applied = asRecord(payload.applied);
  const files = Array.isArray(applied.files)
    ? applied.files.map((file) => {
        const record = asRecord(file);
        return { relativePath: requiredString(record.relativePath, "applied.files.relativePath") };
      })
    : proposal.files.map((file) => ({ relativePath: file.relativePath }));
  const reconcile = asRecord(applied.reconcile) as unknown as LibraryReconcileResult;
  const librarySnapshotHash = typeof applied.librarySnapshotHash === "string"
    ? applied.librarySnapshotHash
    : reconcile.snapshotHash;
  if (!librarySnapshotHash || typeof reconcile.snapshotHash !== "string") {
    throw new Error(`approved library import draft is missing reconcile snapshot: ${draftId}`);
  }
  const synced = Array.isArray(applied.synced)
    ? applied.synced as LibraryGraphSyncResult["results"]
    : [];
  return { draftId, status: "approved", proposal, files, synced, reconcile, librarySnapshotHash };
}

type LibraryImportDraftResourceRow = {
  id: string;
  status: string;
  title: string | null;
  payload_json: unknown;
  summary_json: unknown;
};

function asApproval(value: unknown): { actor: string; reason: string; approvedAt: string } | null {
  const record = asRecord(value);
  const actor = typeof record.actor === "string" ? record.actor : null;
  const reason = typeof record.reason === "string" ? record.reason : null;
  const approvedAt = typeof record.approvedAt === "string" ? record.approvedAt : null;
  return actor && reason && approvedAt ? { actor, reason, approvedAt } : null;
}

function asApprovalLease(value: unknown): { attemptId: string; startedAt: string; expiresAt: string } | null {
  const record = asRecord(value);
  const attemptId = typeof record.attemptId === "string" ? record.attemptId : null;
  const startedAt = typeof record.startedAt === "string" ? record.startedAt : null;
  const expiresAt = typeof record.expiresAt === "string" ? record.expiresAt : null;
  return attemptId && startedAt && expiresAt ? { attemptId, startedAt, expiresAt } : null;
}

function newApprovalLease(): { attemptId: string; startedAt: string; expiresAt: string } {
  const startedAt = new Date();
  return {
    attemptId: `library-import-approval-${randomUUID()}`,
    startedAt: startedAt.toISOString(),
    expiresAt: new Date(startedAt.getTime() + APPROVAL_LEASE_MS).toISOString(),
  };
}

function withoutTransientApplyState(payload: Record<string, unknown>): Record<string, unknown> {
  const { lastError: _lastError, approvalLease: _approvalLease, ...rest } = payload;
  return rest;
}

function asProposal(value: unknown): LibraryImportProposal {
  const record = asRecord(value);
  const files = Array.isArray(record.files)
    ? record.files.map((file) => {
        const fileRecord = asRecord(file);
        return {
          relativePath: requiredString(fileRecord.relativePath, "proposal.files.relativePath"),
          content: requiredString(fileRecord.content, "proposal.files.content"),
        };
      })
    : [];
  const objectKeys = Array.isArray(record.objectKeys)
    ? record.objectKeys.filter((item): item is string => typeof item === "string" && item.length > 0)
    : [];
  if (files.length === 0) throw new Error("library import draft has no files to approve");
  const objectSummaries = Array.isArray(record.objectSummaries)
    ? record.objectSummaries.map((item) => {
        const summary = asRecord(item);
        return {
          objectKey: requiredString(summary.objectKey, "proposal.objectSummaries.objectKey"),
          objectKind: requiredString(summary.objectKind, "proposal.objectSummaries.objectKind"),
          title: requiredString(summary.title, "proposal.objectSummaries.title"),
          scope: requiredString(summary.scope, "proposal.objectSummaries.scope"),
          status: requiredString(summary.status, "proposal.objectSummaries.status"),
          relativePath: requiredString(summary.relativePath, "proposal.objectSummaries.relativePath"),
        };
      })
    : [];
  const dependencies = Array.isArray(record.dependencies)
    ? record.dependencies.map((item) => {
        const dependency = asRecord(item);
        return {
          fromObjectKey: requiredString(dependency.fromObjectKey, "proposal.dependencies.fromObjectKey"),
          edgeType: requiredString(dependency.edgeType, "proposal.dependencies.edgeType"),
          toObjectKey: requiredString(dependency.toObjectKey, "proposal.dependencies.toObjectKey"),
          scope: requiredString(dependency.scope, "proposal.dependencies.scope"),
        };
      })
    : [];
  return { files, objectKeys, objectSummaries, dependencies };
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== "string") throw new Error(`${field} is required`);
  return value;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
  return {};
}
