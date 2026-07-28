// Types mirrored from pi-mono coding-agent session-manager

import type { GoalJourneyLink } from "./goal-journey";

export interface SessionHeader {
  type: "session";
  version?: number;
  id: string;
  timestamp: string;
  cwd: string;
  parentSession?: string;
}

export interface SessionEntryBase {
  type: string;
  id: string;
  parentId: string | null;
  timestamp: string;
}

export interface TextContent {
  type: "text";
  text: string;
}

export interface ImageContent {
  type: "image";
  source: {
    type: "base64" | "url";
    media_type?: string;
    data?: string;
    url?: string;
  };
}

export interface ThinkingContent {
  type: "thinking";
  thinking: string;
}

export interface ToolCallContent {
  type: "toolCall";
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
}

export interface WorkflowDagContent {
  type: "workflowDag";
  dag: import("@/lib/workflow/types").WorkflowDag;
}

export interface GoalDesignContent {
  type: "goalDesign";
  draftId: string;
  status?: string;
  goalDesignPhase?: GoalDesignPhase;
  goalDesignPackageHash?: string;
  goalRequirementDraft?: GoalRequirementDraftView;
  goalRequirementDraftHash?: string;
  package?: unknown;
  selectedSliceId?: string;
}

export type GoalDesignPhase =
  | "requirements_review"
  | "requirements_confirmed"
  | "validation_resolving"
  | "library_review"
  | "validation_ready"
  | "slice_review"
  | "ready_to_compose"
  | "composing"
  | "dag_composed"
  | "dag_validated";

export interface GoalAcceptanceCriterionView {
  id: string;
  version: number;
  observableClaim: string;
  blocking: boolean;
  verificationIntent: string[];
  requiredAssurance: Array<"deterministic" | "browser_interaction" | "semantic_review" | "human_approval">;
  evidenceIntent: string[];
}

export interface GoalRequirementView {
  id: string;
  title: string;
  statement: string;
  semanticTags?: string[];
  source: "explicit" | "inferred";
  blocking: boolean;
  userVisibleBehaviors: string[];
  businessRules: string[];
  acceptanceCriteria: GoalAcceptanceCriterionView[];
  expectedOutcomeArtifacts: Array<{ description: string; mediaType?: string }>;
  verificationIntent: string[];
  assumptions: string[];
  openQuestions: string[];
  riskTags: string[];
  interactionContractRefs: string[];
  status: "needs_clarification" | "ready" | "confirmed" | "superseded";
}

export interface GoalRequirementDraftView {
  schemaVersion: "southstar.goal_requirement_draft.v2";
  revision: number;
  parentRevision?: number;
  originalPrompt: string;
  workspace: { cwd: string; projectRef?: string };
  summary: string;
  requirements: GoalRequirementView[];
  nonGoals: string[];
  blockingInputs: string[];
  draftHash: string;
}

export interface GoalRequirementCoveragePreview {
  requirementId: string;
  status: "ready" | "partial" | "missing" | "manual" | "unknown";
  missingKinds?: string[];
  artifactRefs?: string[];
  evaluatorRefs?: string[];
  blocking?: boolean;
}

export interface GoalRequirementsContent {
  type: "goalRequirements";
  draftId: string;
  status: GoalDesignPhase | string;
  goalRequirementDraftHash: string;
  draft: GoalRequirementDraftView;
  coveragePreview?: GoalRequirementCoveragePreview[];
  /** Host-owned readiness projection. The browser must never infer this flag. */
  confirmable: boolean;
  validationIssues?: Array<{ path: string; message: string; code?: string }>;
  validationFailure?: { code: string; message: string; failedAt: string };
  blockers?: string[];
  libraryImportDraftId?: string;
}

export type GoalRequirementSelection = {
  draftId: string;
  expectedDraftHash: string;
  requirementId: string;
  draft: GoalRequirementDraftView;
  status?: string;
  confirmable?: boolean;
  validationIssues?: Array<{ path: string; message: string; code?: string }>;
  coveragePreview?: GoalRequirementCoveragePreview[];
};

export type UiInteractionElementType =
  | "button" | "input" | "textarea" | "select" | "checkbox" | "text" | "heading"
  | "list" | "card" | "form" | "table" | "image" | "link" | "status";

export interface UiInteractionContractView {
  schemaVersion: "southstar.ui_interaction_contract.v2";
  id: string;
  revision: number;
  parentRevision?: number;
  status: "draft" | "confirmed" | "superseded";
  requirementIds: string[];
  screens: Array<{
    id: string;
    title: string;
    purpose: string;
    layout: { regions: Array<{ id: string; role: string; position: string; childRefs: string[] }> };
    elements: Array<{ id: string; type: UiInteractionElementType; label?: string; visibleInStates: string[]; enabledInStates: string[] }>;
    states: string[];
    actions: Array<{ id: string; triggerElementId: string; fromState: string; toState: string; targetScreenId?: string; expectedEffect: string }>;
    responsiveRules: string[];
    accessibilityRules: string[];
  }>;
  flows: Array<{ id: string; steps: string[]; successOutcome: string }>;
  criterionBindings: Array<{ criterionId: string; criterionVersion: number; screenIds: string[]; elementIds: string[]; actionIds: string[] }>;
  contractHash: string;
}

export type UiInteractionContractSelection = {
  draftId: string;
  contractId: string;
  requirementId?: string;
};

export type GoalSliceSelection = {
  draftId: string;
  status?: string;
  goalDesignPhase?: GoalDesignPhase;
  goalDesignPackageHash?: string;
  selectedSliceId: string;
  package?: unknown;
  requirementDraft?: GoalRequirementDraftView;
};

export interface LibraryGraphContent {
  type: "libraryGraph";
  data: Record<string, unknown>;
  defaultScope?: string;
}

export interface LibraryImportCandidatesContent {
  type: "libraryImportCandidates";
  draftId: string;
  candidates: import("@/lib/library/types").LibraryImportCandidate[];
  documents?: import("@/lib/library/types").LibraryImportSourceDocument[];
  candidateCoverageTargets?: import("@/lib/library/types").LibraryImportCandidateCoverageTarget[];
  proposedEdges?: import("@/lib/library/types").LibraryImportProposedEdge[];
}

export interface WorkflowDagCustomDetails {
  kind: "workflowDag";
  dag: import("@/lib/workflow/types").WorkflowDag;
}

export type AssistantContentBlock = TextContent | ImageContent | ThinkingContent | ToolCallContent | WorkflowDagContent | GoalDesignContent | GoalRequirementsContent | LibraryGraphContent | LibraryImportCandidatesContent;

export interface UserMessage {
  role: "user";
  content: string | (TextContent | ImageContent)[];
  timestamp?: number;
}

export interface AssistantMessage {
  role: "assistant";
  content: AssistantContentBlock[];
  model: string;
  provider: string;
  stopReason?: string;
  errorMessage?: string;
  timestamp?: number;
  usage?: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    cost: {
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
      total: number;
    };
  };
}

export interface ToolResultMessage {
  role: "toolResult";
  toolCallId: string;
  toolName?: string;
  content: (TextContent | ImageContent)[];
  details?: unknown;
  isError?: boolean;
  timestamp?: number;
}

export interface CustomMessage {
  role: "custom";
  customType: string;
  content: string | (TextContent | ImageContent)[];
  display: boolean;
  details?: unknown;
  timestamp?: number;
}

export type AgentMessage = UserMessage | AssistantMessage | ToolResultMessage | CustomMessage;

export type ExtensionUiRequest =
  | {
      type: "extension_ui_request";
      id: string;
      method: "select";
      title: string;
      options: string[];
      timeout?: number;
      expiresAt?: number;
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "confirm";
      title: string;
      message: string;
      timeout?: number;
      expiresAt?: number;
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "input";
      title: string;
      placeholder?: string;
      timeout?: number;
      expiresAt?: number;
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "editor";
      title: string;
      prefill?: string;
      timeout?: number;
      expiresAt?: number;
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "notify";
      message: string;
      notifyType?: "info" | "warning" | "error";
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "setStatus";
      statusKey: string;
      statusText?: string;
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "setWidget";
      widgetKey: string;
      widgetLines?: string[];
      widgetPlacement?: "aboveEditor" | "belowEditor";
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "setTitle";
      title: string;
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "set_editor_text";
      text: string;
    };

export type ExtensionUiResponse =
  | { type: "extension_ui_response"; id: string; value: string }
  | { type: "extension_ui_response"; id: string; confirmed: boolean }
  | { type: "extension_ui_response"; id: string; cancelled: true };

export interface ExtensionStatusItem {
  key: string;
  text: string;
}

export interface ExtensionWidgetItem {
  key: string;
  lines: string[];
  placement: "aboveEditor" | "belowEditor";
}

export interface SessionMessageEntry extends SessionEntryBase {
  type: "message";
  message: AgentMessage;
}

export interface ThinkingLevelChangeEntry extends SessionEntryBase {
  type: "thinking_level_change";
  thinkingLevel: string;
}

export interface ModelChangeEntry extends SessionEntryBase {
  type: "model_change";
  provider: string;
  modelId: string;
}

export interface CompactionEntry extends SessionEntryBase {
  type: "compaction";
  summary: string;
  firstKeptEntryId: string;
  tokensBefore: number;
  details?: unknown;
  fromHook?: boolean;
}

export interface BranchSummaryEntry extends SessionEntryBase {
  type: "branch_summary";
  fromId: string;
  summary: string;
  details?: unknown;
  fromHook?: boolean;
}

export interface CustomEntry extends SessionEntryBase {
  type: "custom";
  customType: string;
  data?: unknown;
}

export interface CustomMessageEntry extends SessionEntryBase {
  type: "custom_message";
  customType: string;
  content: string | (TextContent | ImageContent)[];
  details?: unknown;
  display: boolean;
}

export interface LabelEntry extends SessionEntryBase {
  type: "label";
  targetId: string;
  label: string | undefined;
}

export interface SessionInfoEntry extends SessionEntryBase {
  type: "session_info";
  name?: string;
}

export type SessionEntry =
  | SessionMessageEntry
  | ThinkingLevelChangeEntry
  | ModelChangeEntry
  | CompactionEntry
  | BranchSummaryEntry
  | CustomEntry
  | CustomMessageEntry
  | LabelEntry
  | SessionInfoEntry;

export type FileEntry = SessionHeader | SessionEntry;

export interface SessionTreeNode {
  entry: SessionEntry;
  children: SessionTreeNode[];
  label?: string;
  compressedEntryIds?: string[];
}

export interface SessionInfo {
  path: string;
  id: string;
  cwd: string;
  kind?: "chat" | "workflow" | "library";
  /** Sessions created by Southstar's planner/import pipeline are internal and
   * should not be presented as user-editable Library conversations. */
  visibility?: "user" | "internal";
  name?: string;
  created: string;
  modified: string;
  messageCount: number;
  firstMessage: string;
  parentSessionId?: string; // set if this session was forked from another
  journey?: GoalJourneyLink;
  agentState?: {
    running: boolean;
    isStreaming: boolean;
    isCompacting: boolean;
  };
}

export type WorkspaceSurface = "chat" | "library" | "workflow" | "operator";

export interface SessionContext {
  messages: AgentMessage[];
  entryIds: string[]; // parallel to messages — the session entry id for each message
  thinkingLevel: string;
  model: { provider: string; modelId: string } | null;
}

// RPC types
export interface RpcSessionState {
  model?: { provider: string; id: string; contextWindow?: number };
  thinkingLevel: string;
  isStreaming: boolean;
  isCompacting: boolean;
  sessionFile?: string;
  sessionId: string;
  sessionName?: string;
  messageCount: number;
}
