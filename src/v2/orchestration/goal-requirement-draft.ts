import { contentHashForPayload } from "../design-library/canonical-json.ts";
import {
  finalizeGoalContract,
  type GoalContractV1,
} from "./goal-contract.ts";
import type { RequirementSpecV2, RequirementValidationMode } from "../design-library/types.ts";
import type { ResolvedGoalDesignSkillV1 } from "./goal-design.ts";
import type { LlmTextClient } from "./llm-composer.ts";
import type { WorkspaceGoalDiscoveryV1 } from "./goal-workspace-discovery.ts";
import {
  finalizeUiInteractionContract,
  type UiInteractionContractInputV1,
  type UiInteractionContractV1,
} from "./ui-interaction-contract.ts";

export type GoalAcceptanceCriterionDraftV1 = {
  /** Host-owned proposal identity. Confirmation freezes it as the canonical Criterion id. */
  id: string;
  /** Proposal revision only; canonical Criterion version is assigned during confirmation. */
  version: number;
  observableClaim: string;
  blocking: boolean;
  verificationIntent: string[];
  requiredAssurance: RequirementValidationMode[];
};

export const CRITERION_ASSURANCE_CLASSES = [
  "deterministic",
  "browser_interaction",
  "semantic_review",
  "human_approval",
] as const satisfies readonly RequirementValidationMode[];

const GOAL_REQUIREMENT_RESPONSE_STRING = { type: "string", minLength: 1 };
const GOAL_REQUIREMENT_RESPONSE_STRING_ARRAY = {
  type: "array",
  items: GOAL_REQUIREMENT_RESPONSE_STRING,
};
const GOAL_REQUIREMENT_RESPONSE_CRITERION = {
  type: "object",
  additionalProperties: false,
  required: ["observableClaim", "blocking", "verificationIntent", "requiredAssurance"],
  properties: {
    observableClaim: GOAL_REQUIREMENT_RESPONSE_STRING,
    blocking: { type: "boolean" },
    verificationIntent: GOAL_REQUIREMENT_RESPONSE_STRING_ARRAY,
    requiredAssurance: {
      type: "array",
      minItems: 1,
      maxItems: 1,
      items: { type: "string", enum: [...CRITERION_ASSURANCE_CLASSES] },
    },
  },
};
const GOAL_REQUIREMENT_RESPONSE_REQUIREMENT = {
  type: "object",
  additionalProperties: false,
  required: [
    "title",
    "statement",
    "source",
    "blocking",
    "userVisibleBehaviors",
    "businessRules",
    "semanticTags",
    "acceptanceCriteria",
    "expectedOutcomeArtifacts",
    "verificationIntent",
    "assumptions",
    "openQuestions",
    "riskTags",
    "interactionContractRefs",
  ],
  properties: {
    title: GOAL_REQUIREMENT_RESPONSE_STRING,
    statement: GOAL_REQUIREMENT_RESPONSE_STRING,
    semanticTags: GOAL_REQUIREMENT_RESPONSE_STRING_ARRAY,
    source: { type: "string", enum: ["explicit", "inferred"] },
    blocking: { type: "boolean" },
    userVisibleBehaviors: GOAL_REQUIREMENT_RESPONSE_STRING_ARRAY,
    businessRules: GOAL_REQUIREMENT_RESPONSE_STRING_ARRAY,
    acceptanceCriteria: { type: "array", items: GOAL_REQUIREMENT_RESPONSE_CRITERION },
    expectedOutcomeArtifacts: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["description"],
        properties: {
          description: GOAL_REQUIREMENT_RESPONSE_STRING,
          mediaType: GOAL_REQUIREMENT_RESPONSE_STRING,
        },
      },
    },
    verificationIntent: GOAL_REQUIREMENT_RESPONSE_STRING_ARRAY,
    assumptions: GOAL_REQUIREMENT_RESPONSE_STRING_ARRAY,
    openQuestions: GOAL_REQUIREMENT_RESPONSE_STRING_ARRAY,
    riskTags: GOAL_REQUIREMENT_RESPONSE_STRING_ARRAY,
    interactionContractRefs: GOAL_REQUIREMENT_RESPONSE_STRING_ARRAY,
  },
};

export const GOAL_REQUIREMENT_RESPONSE_SCHEMA = {
  name: "southstar_goal_requirement_draft",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["summary", "requirements", "nonGoals", "blockingInputs"],
    properties: {
      summary: GOAL_REQUIREMENT_RESPONSE_STRING,
      requirements: { type: "array", minItems: 1, items: GOAL_REQUIREMENT_RESPONSE_REQUIREMENT },
      nonGoals: GOAL_REQUIREMENT_RESPONSE_STRING_ARRAY,
      blockingInputs: GOAL_REQUIREMENT_RESPONSE_STRING_ARRAY,
    },
  },
} as const;

const UI_INTERACTION_RESPONSE_STRING = { type: "string", minLength: 1 };
const UI_INTERACTION_RESPONSE_STRING_ARRAY = {
  type: "array",
  items: UI_INTERACTION_RESPONSE_STRING,
};
const UI_INTERACTION_RESPONSE_NON_EMPTY_STRING_ARRAY = {
  ...UI_INTERACTION_RESPONSE_STRING_ARRAY,
  minItems: 1,
};

/**
 * UI contract design is a distinct LLM boundary. Keep the semantic payload
 * machine-checkable before the host adds lineage, revision, status, and hash.
 */
export const UI_INTERACTION_CONTRACT_RESPONSE_SCHEMA = {
  name: "southstar_ui_interaction_contract_design",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["contracts"],
    properties: {
      contracts: {
        type: "array",
        minItems: 1,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["id", "requirementIds", "screens", "flows", "criterionBindings"],
          properties: {
            id: UI_INTERACTION_RESPONSE_STRING,
            requirementIds: UI_INTERACTION_RESPONSE_NON_EMPTY_STRING_ARRAY,
            screens: {
              type: "array",
              minItems: 1,
              items: {
                type: "object",
                additionalProperties: false,
                required: [
                  "id",
                  "title",
                  "purpose",
                  "layout",
                  "elements",
                  "states",
                  "actions",
                  "responsiveRules",
                  "accessibilityRules",
                ],
                properties: {
                  id: UI_INTERACTION_RESPONSE_STRING,
                  title: UI_INTERACTION_RESPONSE_STRING,
                  purpose: UI_INTERACTION_RESPONSE_STRING,
                  layout: {
                    type: "object",
                    additionalProperties: false,
                    required: ["regions"],
                    properties: {
                      regions: {
                        type: "array",
                        minItems: 1,
                        items: {
                          type: "object",
                          additionalProperties: false,
                          required: ["id", "role", "position", "childRefs"],
                          properties: {
                            id: UI_INTERACTION_RESPONSE_STRING,
                            role: { type: "string", enum: ["header", "navigation", "main", "aside", "footer", "dialog", "status"] },
                            position: { type: "string", enum: ["top", "left", "center", "right", "bottom", "overlay"] },
                            childRefs: UI_INTERACTION_RESPONSE_STRING_ARRAY,
                          },
                        },
                      },
                    },
                  },
                  elements: {
                    type: "array",
                    items: {
                      type: "object",
                      additionalProperties: false,
                      required: ["id", "type", "visibleInStates", "enabledInStates"],
                      properties: {
                        id: UI_INTERACTION_RESPONSE_STRING,
                        type: {
                          type: "string",
                          enum: [
                            "button",
                            "input",
                            "textarea",
                            "select",
                            "checkbox",
                            "text",
                            "heading",
                            "list",
                            "card",
                            "form",
                            "table",
                            "image",
                            "link",
                            "status",
                          ],
                        },
                        label: UI_INTERACTION_RESPONSE_STRING,
                        visibleInStates: UI_INTERACTION_RESPONSE_STRING_ARRAY,
                        enabledInStates: UI_INTERACTION_RESPONSE_STRING_ARRAY,
                      },
                    },
                  },
                  states: UI_INTERACTION_RESPONSE_NON_EMPTY_STRING_ARRAY,
                  actions: {
                    type: "array",
                    items: {
                      type: "object",
                      additionalProperties: false,
                      required: ["id", "triggerElementId", "fromState", "toState", "expectedEffect"],
                      properties: {
                        id: UI_INTERACTION_RESPONSE_STRING,
                        triggerElementId: UI_INTERACTION_RESPONSE_STRING,
                        fromState: UI_INTERACTION_RESPONSE_STRING,
                        toState: UI_INTERACTION_RESPONSE_STRING,
                        targetScreenId: UI_INTERACTION_RESPONSE_STRING,
                        expectedEffect: UI_INTERACTION_RESPONSE_STRING,
                      },
                    },
                  },
                  responsiveRules: UI_INTERACTION_RESPONSE_STRING_ARRAY,
                  accessibilityRules: UI_INTERACTION_RESPONSE_STRING_ARRAY,
                },
              },
            },
            flows: {
              type: "array",
              items: {
                type: "object",
                additionalProperties: false,
                required: ["id", "steps", "successOutcome"],
                properties: {
                  id: UI_INTERACTION_RESPONSE_STRING,
                  steps: UI_INTERACTION_RESPONSE_NON_EMPTY_STRING_ARRAY,
                  successOutcome: UI_INTERACTION_RESPONSE_STRING,
                },
              },
            },
            criterionBindings: {
              type: "array",
              minItems: 1,
              items: {
                type: "object",
                additionalProperties: false,
                required: ["criterionId", "screenIds", "elementIds", "actionIds"],
                properties: {
                  criterionId: UI_INTERACTION_RESPONSE_STRING,
                  screenIds: UI_INTERACTION_RESPONSE_STRING_ARRAY,
                  elementIds: UI_INTERACTION_RESPONSE_STRING_ARRAY,
                  actionIds: UI_INTERACTION_RESPONSE_STRING_ARRAY,
                },
              },
            },
          },
        },
      },
    },
  },
} as const;

export type GoalAcceptanceCriterionDraftInputV1 = Omit<GoalAcceptanceCriterionDraftV1, "id" | "version"> & {
  id?: string;
};

export type GoalRequirementDraftItemV1 = {
  id: string;
  title: string;
  statement: string;
  /** LLM/user-confirmed outcome vocabulary; never host-hardcoded. */
  semanticTags: string[];
  source: "explicit" | "inferred";
  blocking: boolean;
  userVisibleBehaviors: string[];
  businessRules: string[];
  acceptanceCriteria: GoalAcceptanceCriterionDraftV1[];
  expectedOutcomeArtifacts: Array<{ description: string; mediaType?: string }>;
  verificationIntent: string[];
  assumptions: string[];
  openQuestions: string[];
  riskTags: string[];
  interactionContractRefs: string[];
  status: "needs_clarification" | "ready" | "confirmed" | "superseded";
};

export type GoalRequirementDraftItemInputV1 = Omit<
  GoalRequirementDraftItemV1,
  "id" | "status" | "acceptanceCriteria"
> & {
  id?: string;
  status?: GoalRequirementDraftItemV1["status"];
  acceptanceCriteria: GoalAcceptanceCriterionDraftInputV1[];
};

export type GoalRequirementDraftV1 = {
  schemaVersion: "southstar.goal_requirement_draft.v2";
  revision: number;
  parentRevision?: number;
  originalPrompt: string;
  workspace: { cwd: string; projectRef?: string };
  summary: string;
  requirements: GoalRequirementDraftItemV1[];
  nonGoals: string[];
  blockingInputs: string[];
  draftHash: string;
};

export type GoalRequirementDraftInputV1 = {
  goalPrompt: string;
  cwd: string;
  projectRef?: string;
  summary: string;
  requirements: GoalRequirementDraftItemInputV1[];
  nonGoals: string[];
  blockingInputs: string[];
};

export type GoalRequirementDraftIssueCode =
  | "invalid_draft"
  | "invalid_schema_version"
  | "invalid_revision"
  | "invalid_parent_revision"
  | "invalid_original_prompt"
  | "invalid_workspace"
  | "invalid_summary"
  | "empty_requirements"
  | "duplicate_requirement_id"
  | "duplicate_criterion_id"
  | "invalid_requirement"
  | "invalid_criterion"
  | "invalid_artifact"
  | "invalid_requirement_status"
  | "invalid_non_goals"
  | "invalid_blocking_inputs"
  | "blocking_inputs_unresolved"
  | "blocking_requirement_missing_criteria"
  | "blocking_requirement_has_open_question"
  | "no_active_requirements"
  | "missing_draft_hash"
  | "invalid_draft_hash"
  | "draft_hash_mismatch";

export type GoalRequirementDraftIssue = {
  code: GoalRequirementDraftIssueCode;
  path: string;
  message: string;
};

export type GoalRequirementDraftRevisionOperation =
  | {
      kind: "update";
      requirementId: string;
      patch: GoalRequirementDraftRevisionPatchV1;
    }
  | {
      kind: "create";
      requirement: GoalRequirementDraftItemInputV1;
    }
  | {
      kind: "supersede";
      requirementId: string;
    }
  | {
      kind: "restore";
      requirementId: string;
    }
  | {
      kind: "split";
      requirementId: string;
      requirements: GoalRequirementDraftItemInputV1[];
    }
  | {
      kind: "merge";
      requirementIds: string[];
      requirement: GoalRequirementDraftItemInputV1;
    }
  | {
      kind: "replace";
      draft: GoalRequirementDraftV1;
    };

export type GoalRequirementDraftRevisionPatchV1 = Partial<Omit<GoalRequirementDraftItemInputV1, "id" | "status">>;

export type GoalRequirementDraftInterpreter = {
  interpret(input: {
    goalPrompt: string;
    cwd: string;
    projectRef?: string;
    workspaceDiscovery: WorkspaceGoalDiscoveryV1;
    goalDesignSkill: ResolvedGoalDesignSkillV1;
    onDelta?: (text: string) => void;
  }): Promise<GoalRequirementDraftV1>;
  revise(input: {
    currentDraft: GoalRequirementDraftV1;
    message: string;
    selectedRequirementId?: string;
    selectedRequirementIds?: string[];
    onDelta?: (text: string) => void;
  }): Promise<
    | { kind: "revision"; draft: GoalRequirementDraftV1; summary: string }
    | { kind: "needs_input"; question: string }
  >;
  designUiInteractionContracts?(input: {
    requirementDraft: GoalRequirementDraftV1;
    goalDesignSkill: ResolvedGoalDesignSkillV1;
    onDelta?: (text: string) => void;
  }): Promise<UiInteractionContractV1[]>;
};

export type LlmGoalRequirementDraftOptions = {
  model: string;
  client: LlmTextClient;
  maxOutputChars?: number;
};

type DraftWithoutHash = Omit<GoalRequirementDraftV1, "draftHash">;

export function goalRequirementDraftHash(draft: DraftWithoutHash): string {
  return contentHashForPayload(draft);
}

export function finalizeGoalRequirementDraft(input: GoalRequirementDraftInputV1): GoalRequirementDraftV1 {
  validateDraftInput(input);
  const requirements = input.requirements.map((requirement) => materializeRequirement(requirement));
  assertUniqueIds(requirements);
  const draft: DraftWithoutHash = {
    schemaVersion: "southstar.goal_requirement_draft.v2",
    revision: 1,
    originalPrompt: input.goalPrompt,
    workspace: {
      cwd: input.cwd,
      ...(input.projectRef !== undefined ? { projectRef: input.projectRef } : {}),
    },
    summary: input.summary,
    requirements,
    nonGoals: [...input.nonGoals],
    blockingInputs: [...input.blockingInputs],
  };
  return { ...draft, draftHash: goalRequirementDraftHash(draft) };
}

/**
 * Create the production Goal Requirement interpreter. The model only supplies
 * semantic requirement content; all lineage, status, hashes and revisions are
 * materialized by the host finalizers below.
 */
export function createLlmGoalRequirementDraftInterpreter(
  options: LlmGoalRequirementDraftOptions,
): GoalRequirementDraftInterpreter {
  return {
    async interpret(input) {
      return interpretGoalRequirementDraftWithLlm({ ...input, ...options });
    },
    async revise(input) {
      return reviseGoalRequirementDraftWithLlm({ ...input, ...options });
    },
    async designUiInteractionContracts(input) {
      return designUiInteractionContractsWithLlm({ ...input, ...options });
    },
  };
}

export async function designUiInteractionContractsWithLlm(input: {
  requirementDraft: GoalRequirementDraftV1;
  goalDesignSkill: ResolvedGoalDesignSkillV1;
  onDelta?: (text: string) => void;
} & LlmGoalRequirementDraftOptions): Promise<UiInteractionContractV1[]> {
  const expectedRefs = activeUiInteractionContractRefs(input.requirementDraft);
  if (expectedRefs.length === 0) return [];
  const basePrompt = renderUiInteractionContractDesignPrompt(input.requirementDraft, input.goalDesignSkill, expectedRefs);
  let prompt = basePrompt;
  const maxOutputChars = input.maxOutputChars ?? MAX_REQUIREMENT_RESPONSE_CHARS;
  for (let attempt = 1; attempt <= MAX_REQUIREMENT_ATTEMPTS; attempt += 1) {
    const deltas: string[] = [];
    const response = input.client.generateTextStream
      ? await input.client.generateTextStream(
        {
          model: input.model,
          prompt,
          temperature: 0,
          cwd: input.requirementDraft.workspace.cwd,
          responseSchema: UI_INTERACTION_CONTRACT_RESPONSE_SCHEMA,
        },
        { onDelta: (delta) => deltas.push(delta) },
      )
      : await input.client.generateText({
        model: input.model,
        prompt,
        temperature: 0,
        cwd: input.requirementDraft.workspace.cwd,
        responseSchema: UI_INTERACTION_CONTRACT_RESPONSE_SCHEMA,
      });
    try {
      if (response.length > maxOutputChars) throw new Error(`response exceeds ${maxOutputChars} characters`);
      const contracts = parseUiInteractionContractDesign(response, input.requirementDraft, expectedRefs);
      for (const delta of deltas) input.onDelta?.(delta);
      return contracts;
    } catch (error) {
      if (attempt === MAX_REQUIREMENT_ATTEMPTS) {
        throw new Error(`invalid UI interaction contract design: ${error instanceof Error ? error.message : String(error)}`);
      }
      prompt = renderRequirementRepairPrompt(basePrompt, response, error);
    }
  }
  throw new Error("UI interaction contract designer exhausted attempts");
}

export async function interpretGoalRequirementDraftWithLlm(input: {
  goalPrompt: string;
  cwd: string;
  projectRef?: string;
  workspaceDiscovery: WorkspaceGoalDiscoveryV1;
  goalDesignSkill: ResolvedGoalDesignSkillV1;
  onDelta?: (text: string) => void;
} & LlmGoalRequirementDraftOptions): Promise<GoalRequirementDraftV1> {
  const basePrompt = renderRequirementInterpretationPrompt(input);
  let prompt = basePrompt;
  const maxOutputChars = input.maxOutputChars ?? MAX_REQUIREMENT_RESPONSE_CHARS;
  for (let attempt = 1; attempt <= MAX_REQUIREMENT_ATTEMPTS; attempt += 1) {
    const deltas: string[] = [];
    const response = input.client.generateTextStream
      ? await input.client.generateTextStream(
        {
          model: input.model,
          prompt,
          temperature: 0,
          cwd: input.cwd,
          responseSchema: GOAL_REQUIREMENT_RESPONSE_SCHEMA,
        },
        { onDelta: (delta) => deltas.push(delta) },
      )
      : await input.client.generateText({
        model: input.model,
        prompt,
        temperature: 0,
        cwd: input.cwd,
        responseSchema: GOAL_REQUIREMENT_RESPONSE_SCHEMA,
      });
    try {
      if (response.length > maxOutputChars) throw new Error(`response exceeds ${maxOutputChars} characters`);
      const semantic = parseRequirementDraftSemantic(response);
      const draft = finalizeGoalRequirementDraft({
        goalPrompt: input.goalPrompt,
        cwd: input.cwd,
        ...(input.projectRef !== undefined ? { projectRef: input.projectRef } : {}),
        ...semantic,
      });
      for (const delta of deltas) input.onDelta?.(delta);
      return draft;
    } catch (error) {
      if (attempt === MAX_REQUIREMENT_ATTEMPTS) {
        throw new Error(`invalid Goal Requirement draft: ${error instanceof Error ? error.message : String(error)}`);
      }
      prompt = renderRequirementRepairPrompt(basePrompt, response, error);
    }
  }
  throw new Error("Goal Requirement interpreter exhausted attempts");
}

async function reviseGoalRequirementDraftWithLlm(input: {
  currentDraft: GoalRequirementDraftV1;
  message: string;
  selectedRequirementId?: string;
  selectedRequirementIds?: string[];
  onDelta?: (text: string) => void;
} & LlmGoalRequirementDraftOptions): Promise<
  | { kind: "revision"; draft: GoalRequirementDraftV1; summary: string }
  | { kind: "needs_input"; question: string }
> {
  const normalizedSelection = normalizeHostSelection(input.selectedRequirementId, input.selectedRequirementIds);
  if (normalizedSelection.kind === "needs_input") return normalizedSelection;
  const revisionInput = {
    ...input,
    selectedRequirementId: normalizedSelection.selectedRequirementId,
    selectedRequirementIds: normalizedSelection.selectedRequirementIds,
  };
  const selectionIssue = validateHostSelection(
    input.currentDraft,
    revisionInput.selectedRequirementId,
    revisionInput.selectedRequirementIds,
  );
  if (selectionIssue) return { kind: "needs_input", question: selectionIssue };
  const basePrompt = renderRequirementRevisionPrompt(revisionInput);
  let prompt = basePrompt;
  const maxOutputChars = input.maxOutputChars ?? MAX_REQUIREMENT_RESPONSE_CHARS;
  for (let attempt = 1; attempt <= MAX_REQUIREMENT_ATTEMPTS; attempt += 1) {
    const deltas: string[] = [];
    const response = input.client.generateTextStream
      ? await input.client.generateTextStream(
        {
          model: input.model,
          prompt,
          temperature: 0,
          cwd: input.currentDraft.workspace.cwd,
        },
        { onDelta: (delta) => deltas.push(delta) },
      )
      : await input.client.generateText({
        model: input.model,
        prompt,
        temperature: 0,
        cwd: input.currentDraft.workspace.cwd,
      });
    try {
      if (response.length > maxOutputChars) throw new Error(`response exceeds ${maxOutputChars} characters`);
      const payload = parseRequirementRevisionPayload(response);
      if (payload.kind === "needs_input") return payload;
      const payloadSelectionIssue = revisionSelectionQuestion(
        payload,
        revisionInput.selectedRequirementId,
        revisionInput.selectedRequirementIds,
      );
      if (payloadSelectionIssue) return { kind: "needs_input", question: payloadSelectionIssue };
      const result = "draft" in payload
        ? applySemanticRequirementRevision(
          input.currentDraft,
          payload.draft,
          revisionInput.selectedRequirementId,
          revisionInput.selectedRequirementIds,
        )
        : applySemanticRequirementOperation(
          input.currentDraft,
          payload.operation,
          revisionInput.selectedRequirementId,
          revisionInput.selectedRequirementIds,
        );
      for (const delta of deltas) input.onDelta?.(delta);
      const draft = result;
      return { kind: "revision", draft, summary: payload.summary };
    } catch (error) {
      if (attempt === MAX_REQUIREMENT_ATTEMPTS) {
        throw new Error(`invalid Goal Requirement revision: ${error instanceof Error ? error.message : String(error)}`);
      }
      prompt = renderRequirementRepairPrompt(basePrompt, response, error);
    }
  }
  throw new Error("Goal Requirement revision exhausted attempts");
}

export function validateGoalRequirementDraft(draft: GoalRequirementDraftV1): GoalRequirementDraftIssue[] {
  const issues: GoalRequirementDraftIssue[] = [];
  if (!isRecord(draft)) {
    return [issue("invalid_draft", "draft", "Goal Requirement Draft must be an object")];
  }
  if (draft.schemaVersion !== "southstar.goal_requirement_draft.v2") {
    issues.push(issue("invalid_schema_version", "schemaVersion", "unsupported Goal Requirement Draft schema version"));
  }
  if (!Number.isInteger(draft.revision) || draft.revision < 1) {
    issues.push(issue("invalid_revision", "revision", "revision must be a positive integer"));
  }
  if (draft.parentRevision !== undefined && (!Number.isInteger(draft.parentRevision) || draft.parentRevision < 1 || draft.parentRevision >= draft.revision)) {
    issues.push(issue("invalid_parent_revision", "parentRevision", "parentRevision must be an earlier positive revision"));
  }
  if (!nonEmptyString(draft.originalPrompt)) issues.push(issue("invalid_original_prompt", "originalPrompt", "originalPrompt must be non-empty"));
  if (!isRecord(draft.workspace) || !nonEmptyString(draft.workspace.cwd)) {
    issues.push(issue("invalid_workspace", "workspace.cwd", "workspace.cwd must be non-empty"));
  } else if ("projectRef" in draft.workspace && !nonEmptyString(draft.workspace.projectRef)) {
    issues.push(issue("invalid_workspace", "workspace.projectRef", "workspace.projectRef must be a non-empty string when present"));
  }
  if (!nonEmptyString(draft.summary)) issues.push(issue("invalid_summary", "summary", "summary must be non-empty"));
  if (!stringArrayValid(draft.nonGoals)) issues.push(issue("invalid_non_goals", "nonGoals", "nonGoals must be an array of non-empty strings"));
  if (!decisionArrayValid(draft.blockingInputs)) issues.push(issue("invalid_blocking_inputs", "blockingInputs", "blockingInputs must be an array of unresolved decisions; use [] when empty"));
  else if (draft.blockingInputs.length > 0) issues.push(issue("blocking_inputs_unresolved", "blockingInputs", "blocking inputs must be resolved before confirmation"));
  const requirements = Array.isArray(draft.requirements) ? draft.requirements : [];
  if (requirements.length === 0) {
    issues.push(issue("empty_requirements", "requirements", "requirements must contain at least one requirement"));
  }

  const requirementIds = new Set<string>();
  const criterionIds = new Set<string>();
  for (const [requirementIndex, rawRequirement] of requirements.entries()) {
    const path = `requirements.${requirementIndex}`;
    if (!isRecord(rawRequirement)) {
      issues.push(issue("invalid_requirement", path, "requirement must be an object"));
      continue;
    }
    const requirement = rawRequirement as unknown as GoalRequirementDraftItemV1;
    if (!nonEmptyString(requirement.id)) issues.push(issue("invalid_requirement", `${path}.id`, "requirement id must be non-empty"));
    if (requirement.id && requirementIds.has(requirement.id)) issues.push(issue("duplicate_requirement_id", `${path}.id`, `duplicate requirement id: ${requirement.id}`));
    if (requirement.id) requirementIds.add(requirement.id);
    if (!validateRequirementShape(requirement)) {
      issues.push(issue("invalid_requirement", path, "requirement is missing a valid field or field type"));
      collectNestedRequirementIssues(requirement, path, issues);
      continue;
    }
    if (!VALID_STATUSES.has(requirement.status)) {
      issues.push(issue("invalid_requirement_status", `${path}.status`, `unsupported status: ${String(requirement.status)}`));
    }
    if (requirement.blocking && requirement.acceptanceCriteria.length === 0) {
      issues.push(issue("blocking_requirement_missing_criteria", `${path}.acceptanceCriteria`, "blocking requirements need at least one acceptance criterion"));
    }
    if (requirement.blocking && requirement.openQuestions.length > 0) {
      issues.push(issue("blocking_requirement_has_open_question", `${path}.openQuestions`, "blocking requirements cannot retain unresolved questions"));
    }
    for (const [criterionIndex, criterion] of requirement.acceptanceCriteria.entries()) {
      const criterionPath = `${path}.acceptanceCriteria.${criterionIndex}`;
      if (!criterionDraftShape(criterion)) {
        issues.push(issue("invalid_criterion", criterionPath, "criterion needs immutable identity, an atomic observable claim, verification intent, and required assurance"));
      }
      if (criterion.id && criterionIds.has(criterion.id)) issues.push(issue("duplicate_criterion_id", `${criterionPath}.id`, `duplicate criterion id: ${criterion.id}`));
      if (criterion.id) criterionIds.add(criterion.id);
    }
  }
  if (requirements.length > 0 && requirements.every((requirement) => isRecord(requirement) && requirement.status === "superseded")) {
    issues.push(issue("no_active_requirements", "requirements", "at least one requirement must remain active"));
  }
  if (draft.draftHash === undefined || draft.draftHash === null || (typeof draft.draftHash === "string" && draft.draftHash.trim().length === 0)) {
    issues.push(issue("missing_draft_hash", "draftHash", "draftHash must be a non-empty canonical hash"));
  } else if (typeof draft.draftHash !== "string" || !/^[a-f0-9]{64}$/.test(draft.draftHash)) {
    issues.push(issue("invalid_draft_hash", "draftHash", "draftHash must be a lowercase SHA-256 hex hash"));
  } else {
    const { draftHash: _draftHash, ...withoutHash } = draft;
    if (goalRequirementDraftHash(withoutHash) !== draft.draftHash) {
      issues.push(issue("draft_hash_mismatch", "draftHash", "draftHash does not match the canonical draft payload"));
    }
  }
  return issues;
}

export function goalRequirementDraftReadiness(draft: GoalRequirementDraftV1): {
  confirmable: boolean;
  issues: GoalRequirementDraftIssue[];
} {
  const issues = validateGoalRequirementDraft(draft);
  return { confirmable: issues.length === 0, issues };
}

/**
 * Validate a draft strongly enough to persist a review revision while still
 * allowing the user to resolve reviewable requirement issues in the UI.
 * Confirmation continues to use goalRequirementDraftReadiness, so an
 * unresolved blocking question can never become Goal Contract authority.
 */
export function validateGoalRequirementDraftForRevision(draft: GoalRequirementDraftV1): GoalRequirementDraftIssue[] {
  return validateGoalRequirementDraft(draft).filter((entry) => !REVISION_REVIEWABLE_ISSUES.has(entry.code));
}

export function reviseGoalRequirementDraft(
  draft: GoalRequirementDraftV1,
  operation: GoalRequirementDraftRevisionOperation,
): GoalRequirementDraftV1 {
  const currentIssues = validateGoalRequirementDraft(draft).filter((entry) => !REVISION_REVIEWABLE_ISSUES.has(entry.code));
  if (currentIssues.length > 0) throw new Error(`goal_requirement_draft_invalid: ${JSON.stringify(currentIssues)}`);
  const requirements = draft.requirements.map((requirement) => cloneRequirement(requirement));
  switch (operation.kind) {
    case "update": {
      const index = findRequirementIndex(requirements, operation.requirementId);
      const existing = requirements[index]!;
      const patch = operation.patch;
      if ("id" in patch || "status" in patch) {
        throw new Error("goal requirement revision patch cannot modify host-owned id or status; use supersede or restore");
      }
      const merged: GoalRequirementDraftItemInputV1 = {
        ...toRequirementInput(existing),
        ...patch,
        acceptanceCriteria: patch.acceptanceCriteria ?? toRequirementInput(existing).acceptanceCriteria,
      };
      requirements[index] = materializeRequirement(merged, existing.id, existing.status === "superseded" ? "superseded" : undefined, existing);
      break;
    }
    case "create":
      requirements.push(materializeRequirement(operation.requirement));
      break;
    case "supersede": {
      const index = findRequirementIndex(requirements, operation.requirementId);
      requirements[index] = { ...requirements[index]!, status: "superseded" };
      break;
    }
    case "restore": {
      const index = findRequirementIndex(requirements, operation.requirementId);
      const existing = requirements[index]!;
      if (existing.status !== "superseded") throw new Error(`requirement is not superseded: ${operation.requirementId}`);
      requirements[index] = { ...existing, status: statusFor(existing.openQuestions) };
      break;
    }
    case "split": {
      const index = findRequirementIndex(requirements, operation.requirementId);
      const existing = requirements[index]!;
      if (operation.requirements.length < 2) throw new Error("split requires at least two requirements");
      requirements[index] = { ...existing, status: "superseded" };
      requirements.push(...operation.requirements.map((requirement) => materializeRequirement(requirement)));
      break;
    }
    case "merge": {
      if (operation.requirementIds.length < 2) throw new Error("merge requires at least two requirements");
      const indexes = operation.requirementIds.map((id) => findRequirementIndex(requirements, id));
      const uniqueIndexes = new Set(indexes);
      if (uniqueIndexes.size !== indexes.length) throw new Error("merge requirement ids must be unique");
      for (const index of indexes) requirements[index] = { ...requirements[index]!, status: "superseded" };
      requirements.push(materializeRequirement(operation.requirement));
      break;
    }
    case "replace": {
      if (operation.draft.originalPrompt !== draft.originalPrompt
        || operation.draft.workspace.cwd !== draft.workspace.cwd
        || operation.draft.workspace.projectRef !== draft.workspace.projectRef) {
        throw new Error("goal requirement revision cannot modify host-owned prompt or workspace");
      }
      // The interpreter owns semantic changes to the draft summary and the
      // clarification/non-goal lists as well as the requirement rows. Keep
      // those values while the host still owns revision lineage and hashing.
      return finalizeRevision({
        ...draft,
        summary: operation.draft.summary,
        nonGoals: [...operation.draft.nonGoals],
        blockingInputs: [...operation.draft.blockingInputs],
      }, operation.draft.requirements.map(cloneRequirement));
    }
    default:
      assertNever(operation);
  }
  assertUniqueIds(requirements);
  return finalizeRevision(draft, requirements);
}

export function confirmGoalRequirementDraft(
  draft: GoalRequirementDraftV1,
  interpretation: {
    domain: string;
    intent: string;
    workType: RequirementSpecV2["workType"];
    expectedArtifactRefs: string[];
    requiredCapabilities: string[];
    assumptions: string[];
    requestedSideEffects: string[];
  },
  previousContract?: GoalContractV1,
): GoalContractV1 {
  const issues = validateGoalRequirementDraft(draft);
  if (issues.length > 0) throw new Error("goal_requirement_draft_invalid: " + JSON.stringify(issues));
  const active = draft.requirements.filter((requirement) => requirement.status !== "superseded");
  if (active.length === 0) throw new Error("goal_requirement_draft_invalid: no active requirements");
  const contract = finalizeGoalContract({
    goalPrompt: draft.originalPrompt,
    cwd: draft.workspace.cwd,
    ...(draft.workspace.projectRef !== undefined ? { projectRef: draft.workspace.projectRef } : {}),
    interpretation: {
      ...interpretation,
      summary: draft.summary,
      requirements: active.map((requirement) => ({
        id: requirement.id,
        statement: requirement.statement,
        acceptanceCriteria: requirement.acceptanceCriteria.map((criterion) => {
          const previousCriterion = previousContract?.requirements
            .find((entry) => entry.id === requirement.id)
            ?.acceptanceCriteria.find((entry) => entry.id === criterion.id);
          const semantic = confirmedCriterionSemantic(criterion);
          const changed = previousCriterion !== undefined
            && contentHashForPayload(confirmedCriterionSemantic(previousCriterion)) !== contentHashForPayload(semantic);
          return {
            id: previousCriterion?.id ?? criterion.id,
            version: previousCriterion ? previousCriterion.version + (changed ? 1 : 0) : 1,
            ...semantic,
          };
        }),
        semanticTags: [...requirement.semanticTags],
        blocking: requirement.blocking,
        source: requirement.source,
        expectedArtifacts: requirement.expectedOutcomeArtifacts,
      })),
      nonGoals: draft.nonGoals,
      blockingInputs: draft.blockingInputs,
      riskTags: [...new Set(active.flatMap((requirement) => requirement.riskTags))],
    },
  });
  // The staged Requirement Draft is the canonical source for Criterion
  // identity during confirmation.  Keep the semantic projection produced by
  // Goal Contract validation, but explicitly restore the draft's immutable
  // id/version by position.  This prevents a second materialization pass (or
  // an interpreter revision that reordered criteria) from silently creating a
  // new Criterion identity between requirements review and Library
  // validation.
  const draftRequirementsById = new Map(active.map((requirement) => [requirement.id, requirement]));
  const projectedContract: GoalContractV1 = {
    ...contract,
    requirements: contract.requirements.map((requirement) => {
      const draftRequirement = draftRequirementsById.get(requirement.id);
      if (!draftRequirement || draftRequirement.acceptanceCriteria.length !== requirement.acceptanceCriteria.length) {
        throw new Error(`confirmed Criterion projection drifted for Requirement ${requirement.id}`);
      }
      return {
        ...requirement,
        acceptanceCriteria: requirement.acceptanceCriteria.map((criterion, index) => ({
          ...criterion,
          id: draftRequirement.acceptanceCriteria[index]!.id,
          version: previousContract ? draftRequirement.acceptanceCriteria[index]!.version : 1,
        })),
      };
    }),
  };
  return previousContract
    ? { ...projectedContract, revision: previousContract.revision + 1 }
    : projectedContract;
}

const VALID_STATUSES = new Set<GoalRequirementDraftItemV1["status"]>([
  "needs_clarification",
  "ready",
  "confirmed",
  "superseded",
]);
const VALID_ASSURANCE_CLASSES = new Set<RequirementValidationMode>(CRITERION_ASSURANCE_CLASSES);

const REVISION_REVIEWABLE_ISSUES = new Set<GoalRequirementDraftIssueCode>([
  "blocking_inputs_unresolved",
  "blocking_requirement_missing_criteria",
  "blocking_requirement_has_open_question",
  "no_active_requirements",
]);

function materializeRequirement(
  input: GoalRequirementDraftItemInputV1,
  preservedId?: string,
  preservedStatus?: GoalRequirementDraftItemV1["status"],
  previous?: GoalRequirementDraftItemV1,
): GoalRequirementDraftItemV1 {
  const semanticCriteria = input.acceptanceCriteria.map((criterion) => ({
    observableClaim: criterion.observableClaim,
    blocking: criterion.blocking,
    verificationIntent: [...criterion.verificationIntent],
    requiredAssurance: [...criterion.requiredAssurance],
  }));
  const semantic = {
    title: input.title,
    statement: input.statement,
    semanticTags: [...input.semanticTags],
    source: input.source,
    blocking: input.blocking,
    userVisibleBehaviors: [...input.userVisibleBehaviors],
    businessRules: [...input.businessRules],
    acceptanceCriteria: semanticCriteria,
    expectedOutcomeArtifacts: input.expectedOutcomeArtifacts.map((artifact) => ({ ...artifact })),
    verificationIntent: [...input.verificationIntent],
    assumptions: [...input.assumptions],
    openQuestions: [...input.openQuestions],
    riskTags: [...input.riskTags],
    interactionContractRefs: [...input.interactionContractRefs],
  };
  const id = preservedId ?? `req-${contentHashForPayload(semantic).slice(0, 12)}`;
  const criteria = input.acceptanceCriteria.map((criterion, index) => {
    const semanticCriterion = semanticCriteria[index]!;
    const explicitPrevious = criterion.id === undefined
      ? undefined
      : previous?.acceptanceCriteria.find((item) => item.id === criterion.id);
    if (criterion.id !== undefined && previous && !explicitPrevious) {
      throw new Error(`unknown criterion id for requirement ${id}: ${criterion.id}`);
    }
    const previousCriterion = explicitPrevious
      ?? previous?.acceptanceCriteria.find((item) => normalize(item.observableClaim) === normalize(criterion.observableClaim));
    const changed = previousCriterion !== undefined
      && contentHashForPayload(criterionSemantic(previousCriterion)) !== contentHashForPayload(semanticCriterion);
    return {
      id: previousCriterion?.id ?? `criterion-${contentHashForPayload({ requirementId: id, ...semanticCriterion }).slice(0, 12)}`,
      version: previousCriterion ? previousCriterion.version + (changed ? 1 : 0) : 1,
      ...semanticCriterion,
    };
  });
  return {
    ...semantic,
    id,
    acceptanceCriteria: criteria,
    status: preservedStatus ?? statusFor(input.openQuestions),
  };
}

function finalizeRevision(draft: GoalRequirementDraftV1, requirements: GoalRequirementDraftItemV1[]): GoalRequirementDraftV1 {
  const withoutHash: DraftWithoutHash = {
    schemaVersion: "southstar.goal_requirement_draft.v2",
    revision: draft.revision + 1,
    parentRevision: draft.revision,
    originalPrompt: draft.originalPrompt,
    workspace: { ...draft.workspace },
    summary: draft.summary,
    requirements,
    nonGoals: [...draft.nonGoals],
    blockingInputs: [...draft.blockingInputs],
  };
  return { ...withoutHash, draftHash: goalRequirementDraftHash(withoutHash) };
}

function validateDraftInput(input: GoalRequirementDraftInputV1): void {
  if (!nonEmptyString(input.goalPrompt)) throw new Error("goalPrompt must be a non-empty string");
  if (!nonEmptyString(input.cwd)) throw new Error("cwd must be a non-empty string");
  if (input.projectRef !== undefined && !nonEmptyString(input.projectRef)) throw new Error("projectRef must be a non-empty string when present");
  if (!nonEmptyString(input.summary)) throw new Error("summary must be a non-empty string");
  if (!Array.isArray(input.requirements) || input.requirements.length === 0) throw new Error("requirements must contain at least one requirement");
  if (!stringArrayValid(input.nonGoals) || !decisionArrayValid(input.blockingInputs)) throw new Error("nonGoals and blockingInputs must be arrays of non-empty unresolved decisions; use [] when empty");
  for (const [index, requirement] of input.requirements.entries()) {
    if (Array.isArray(requirement.acceptanceCriteria)) {
      for (const [criterionIndex, criterion] of requirement.acceptanceCriteria.entries()) {
        if (!criterion.requiredAssurance || criterion.requiredAssurance.length !== 1) {
          throw new Error(`requirements.${index}.acceptanceCriteria.${criterionIndex}.requiredAssurance must contain exactly one assurance class; split compound assurance into separate Criteria`);
        }
      }
    }
    if (!validateRequirementInputShape(requirement)) throw new Error(`requirements.${index} is invalid`);
  }
}

function validateRequirementInputShape(requirement: unknown): boolean {
  if (!isRecord(requirement)) return false;
  return Boolean(
    nonEmptyString(requirement.title)
    && nonEmptyString(requirement.statement)
    && stringArrayValid(requirement.semanticTags)
    && (requirement.source === "explicit" || requirement.source === "inferred")
    && typeof requirement.blocking === "boolean"
    && stringArrayValid(requirement.userVisibleBehaviors)
    && stringArrayValid(requirement.businessRules)
    && Array.isArray(requirement.acceptanceCriteria)
    && requirement.acceptanceCriteria.every(criterionInputShape)
    && Array.isArray(requirement.expectedOutcomeArtifacts)
    && requirement.expectedOutcomeArtifacts.every(artifactInputShape)
    && stringArrayValid(requirement.verificationIntent)
    && stringArrayValid(requirement.assumptions)
    && decisionArrayValid(requirement.openQuestions)
    && stringArrayValid(requirement.riskTags)
    && stringArrayValid(requirement.interactionContractRefs)
  );
}

function validateRequirementShape(requirement: unknown): boolean {
  if (!isRecord(requirement)) return false;
  return Boolean(
    validateRequirementInputShape(requirement)
    && nonEmptyString(requirement.id)
    && Array.isArray(requirement.acceptanceCriteria)
    && requirement.acceptanceCriteria.every(criterionDraftShape)
  );
}

function criterionInputShape(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return nonEmptyString(value.observableClaim)
    && typeof value.blocking === "boolean"
    && stringArrayValid(value.verificationIntent)
    && value.verificationIntent.length > 0
    && assuranceArrayValid(value.requiredAssurance);
}

function criterionDraftShape(value: unknown): boolean {
  return isRecord(value)
    && nonEmptyString(value.id)
    && Number.isInteger(value.version)
    && Number(value.version) >= 1
    && criterionInputShape(value);
}

function artifactInputShape(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return nonEmptyString(value.description)
    && (value.mediaType === undefined || nonEmptyString(value.mediaType));
}

function collectNestedRequirementIssues(
  requirement: unknown,
  path: string,
  issues: GoalRequirementDraftIssue[],
): void {
  if (!isRecord(requirement)) return;
  if (!Array.isArray(requirement.acceptanceCriteria)) {
    issues.push(issue("invalid_criterion", `${path}.acceptanceCriteria`, "acceptanceCriteria must be an array"));
  } else {
    for (const [criterionIndex, criterion] of requirement.acceptanceCriteria.entries()) {
      if (!criterionDraftShape(criterion)) {
        issues.push(issue("invalid_criterion", `${path}.acceptanceCriteria.${criterionIndex}`, "criterion needs immutable identity, an atomic observable claim, verification intent, and required assurance"));
      }
    }
  }
  if (!Array.isArray(requirement.expectedOutcomeArtifacts)) {
    issues.push(issue("invalid_artifact", `${path}.expectedOutcomeArtifacts`, "expectedOutcomeArtifacts must be an array"));
  } else {
    for (const [artifactIndex, artifact] of requirement.expectedOutcomeArtifacts.entries()) {
      if (!artifactInputShape(artifact)) {
        issues.push(issue("invalid_artifact", `${path}.expectedOutcomeArtifacts.${artifactIndex}`, "artifact needs description and an optional non-empty mediaType"));
      }
    }
  }
}

function assertUniqueIds(requirements: GoalRequirementDraftItemV1[]): void {
  const requirementIds = new Set<string>();
  const criterionIds = new Set<string>();
  for (const requirement of requirements) {
    if (requirementIds.has(requirement.id)) throw new Error(`duplicate requirement id: ${requirement.id}`);
    requirementIds.add(requirement.id);
    for (const criterion of requirement.acceptanceCriteria) {
      if (criterionIds.has(criterion.id)) throw new Error(`duplicate criterion id: ${criterion.id}`);
      criterionIds.add(criterion.id);
    }
  }
}

function findRequirementIndex(requirements: GoalRequirementDraftItemV1[], id: string): number {
  const index = requirements.findIndex((requirement) => requirement.id === id);
  if (index < 0) throw new Error(`unknown requirement id: ${id}`);
  return index;
}

function toRequirementInput(requirement: GoalRequirementDraftItemV1): GoalRequirementDraftItemInputV1 {
  return {
    id: requirement.id,
    title: requirement.title,
    statement: requirement.statement,
    semanticTags: [...requirement.semanticTags],
    source: requirement.source,
    blocking: requirement.blocking,
    userVisibleBehaviors: [...requirement.userVisibleBehaviors],
    businessRules: [...requirement.businessRules],
    acceptanceCriteria: requirement.acceptanceCriteria.map((criterion) => ({
      id: criterion.id,
      observableClaim: criterion.observableClaim,
      blocking: criterion.blocking,
      verificationIntent: [...criterion.verificationIntent],
      requiredAssurance: [...criterion.requiredAssurance],
    })),
    expectedOutcomeArtifacts: requirement.expectedOutcomeArtifacts.map((artifact) => ({ ...artifact })),
    verificationIntent: [...requirement.verificationIntent],
    assumptions: [...requirement.assumptions],
    openQuestions: [...requirement.openQuestions],
    riskTags: [...requirement.riskTags],
    interactionContractRefs: [...requirement.interactionContractRefs],
    status: requirement.status,
  };
}

function cloneRequirement(requirement: GoalRequirementDraftItemV1): GoalRequirementDraftItemV1 {
  return materializeRequirement(toRequirementInput(requirement), requirement.id, requirement.status, requirement);
}

function statusFor(openQuestions: string[]): GoalRequirementDraftItemV1["status"] {
  return openQuestions.length > 0 ? "needs_clarification" : "ready";
}

function stringArrayValid(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string" && entry.trim().length > 0);
}

const EMPTY_DECISION_PLACEHOLDER = /^(?:none|n\/?a|not applicable|no (?:open )?(?:questions?|blockers?))[.!?\s]*$/i;

function decisionArrayValid(value: unknown): value is string[] {
  return stringArrayValid(value) && value.every((entry) => !EMPTY_DECISION_PLACEHOLDER.test(entry.trim()));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function normalize(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLocaleLowerCase();
}

function criterionSemantic(criterion: GoalAcceptanceCriterionDraftV1): Omit<GoalAcceptanceCriterionDraftV1, "id" | "version"> {
  return {
    observableClaim: criterion.observableClaim,
    blocking: criterion.blocking,
    verificationIntent: [...criterion.verificationIntent],
    requiredAssurance: [...criterion.requiredAssurance],
  };
}

function confirmedCriterionSemantic(
  criterion: Pick<GoalAcceptanceCriterionDraftV1, "observableClaim" | "blocking" | "verificationIntent" | "requiredAssurance">,
) {
  return {
    observableClaim: criterion.observableClaim,
    blocking: criterion.blocking,
    verificationIntent: [...criterion.verificationIntent],
    requiredAssurance: [...criterion.requiredAssurance],
  };
}

function issue(code: GoalRequirementDraftIssueCode, path: string, message: string): GoalRequirementDraftIssue {
  return { code, path, message };
}

function assertNever(value: never): never {
  throw new Error(`unsupported requirement draft operation: ${JSON.stringify(value)}`);
}

const MAX_REQUIREMENT_ATTEMPTS = 2;
const MAX_REQUIREMENT_RESPONSE_CHARS = 40_000;
const REQUIREMENT_SEMANTIC_KEYS = [
  "title",
  "statement",
  "semanticTags",
  "source",
  "blocking",
  "userVisibleBehaviors",
  "businessRules",
  "acceptanceCriteria",
  "expectedOutcomeArtifacts",
  "verificationIntent",
  "assumptions",
  "openQuestions",
  "riskTags",
  "interactionContractRefs",
] as const;
const REQUIREMENT_CRITERION_KEYS = [
  "observableClaim",
  "blocking",
  "verificationIntent",
  "requiredAssurance",
] as const;
const REQUIREMENT_ARTIFACT_KEYS = ["description", "mediaType"] as const;
const REQUIREMENT_TOP_LEVEL_KEYS = ["summary", "requirements", "nonGoals", "blockingInputs"] as const;
const REQUIREMENT_SEMANTIC_PROMPT_SCHEMA = {
  title: "string",
  statement: "string",
  semanticTags: ["lower-case outcome or domain tag"],
  source: "explicit | inferred",
  blocking: "boolean",
  userVisibleBehaviors: ["string"],
  businessRules: ["string"],
  acceptanceCriteria: [{
    observableClaim: "one atomic observable claim",
    blocking: "boolean",
    verificationIntent: ["how the claim will be verified"],
    requiredAssurance: ["exactly one: deterministic | browser_interaction | semantic_review | human_approval"],
  }],
  expectedOutcomeArtifacts: [{ description: "string", mediaType: "string?" }],
  verificationIntent: ["string"],
  assumptions: ["string"],
  openQuestions: ["string"],
  riskTags: ["string"],
  interactionContractRefs: ["string"],
} as const;

export const GOAL_REQUIREMENT_CRITERION_PROMPT_VERSION = "southstar.goal_requirement.atomic_criterion.v1";
export const GOAL_REQUIREMENT_CRITERION_SCHEMA_HASH = contentHashForPayload(
  REQUIREMENT_SEMANTIC_PROMPT_SCHEMA.acceptanceCriteria[0],
);

type GoalRequirementDraftSemanticV1 = Omit<GoalRequirementDraftInputV1, "goalPrompt" | "cwd" | "projectRef">;
type GoalRequirementDraftSemanticPatchV1 = Partial<Omit<GoalRequirementDraftItemInputV1, "id" | "status">>;
type GoalRequirementDraftRevisionOperationSemanticV1 =
  | { kind: "update"; patch: GoalRequirementDraftSemanticPatchV1 }
  | { kind: "create"; requirement: GoalRequirementDraftItemInputV1 }
  | { kind: "supersede" }
  | { kind: "restore" }
  | { kind: "split"; requirements: GoalRequirementDraftItemInputV1[] }
  | { kind: "merge"; requirement: GoalRequirementDraftItemInputV1 };
type GoalRequirementDraftRevisionPayloadV1 =
  | { kind: "revision"; summary: string; draft: GoalRequirementDraftSemanticV1 }
  | { kind: "revision"; summary: string; operation: GoalRequirementDraftRevisionOperationSemanticV1 }
  | { kind: "needs_input"; question: string };

function renderRequirementInterpretationPrompt(input: {
  goalPrompt: string;
  cwd: string;
  projectRef?: string;
  workspaceDiscovery: WorkspaceGoalDiscoveryV1;
  goalDesignSkill: ResolvedGoalDesignSkillV1;
}): string {
  return [
    "Use the approved Goal Design skill to interpret the user's goal into a reviewed Requirement Draft.",
    `GoalDesignSkillRef: ${input.goalDesignSkill.objectKey}`,
    `GoalDesignSkillVersionRef: ${input.goalDesignSkill.versionRef}`,
    input.goalDesignSkill.body,
    "",
    "GoalRequirementDraftOutputSchema:",
    JSON.stringify({
      summary: "string",
      requirements: [REQUIREMENT_SEMANTIC_PROMPT_SCHEMA],
      nonGoals: ["string"],
      blockingInputs: ["string"],
    }),
    "Return JSON only with exactly these top-level keys: summary, requirements, nonGoals, blockingInputs.",
    "Return exactly the requirement fields shown above. Every array item must be a non-empty string unless it is an object shown in the schema.",
    "Use [] for empty arrays. Do not use null, false, objects, or empty strings as array entries.",
    "openQuestions and blockingInputs must be [] when no unresolved decision exists; do not put a placeholder such as None, N/A, or No questions in those arrays.",
    "Requirements must describe independently verifiable observable outcomes, including user-visible behaviors, rules, acceptance criteria, expected artifacts, verification intent, and semanticTags. semanticTags are short lower-case or kebab-case outcome/domain concepts; do not use technical ids or vocabulary supplied by host code.",
    "Each acceptance criterion must contain exactly one atomic observable claim. Claims with independent failure reasons, artifact owners, or repair responsibilities must be separate criteria; never combine them into one criterion.",
    "Set criterion.blocking independently, describe its verificationIntent, and select exactly one requiredAssurance class. Assurance classes are deterministic, browser_interaction, semantic_review, and human_approval. If a claim needs multiple independent assurance classes, split it into separate atomic Criteria with separate observable claims or verification responsibilities.",
    "requiredAssurance must be a JSON array with exactly one string, for example [\"deterministic\"]; never return the assurance class as a scalar string.",
    "Do not add executable proof-type labels to acceptance criteria. The selected Library Artifact/Evaluator contracts define accepted payload and observation schemas after Goal validation.",
    "Set interactionContractRefs only when that requirement's acceptance depends on reviewing a visual layout, visible UI state, responsive behavior, accessibility behavior, or an interactive screen transition.",
    "Do not attach interactionContractRefs to persistence, data integrity, offline operation, implementation, automated testing, packaging, or other non-visual requirements merely because the overall goal includes a UI. Use [] for those requirements.",
    "Do not return Library object references, workflow plans, graph nodes, agent assignments, tool grants, or execution sequencing.",
    "Do not return host-owned fields: schemaVersion, originalPrompt, workspace, projectRef, id, revision, parentRevision, status, draftHash, or any hash.",
    "blockingInputs are only unavailable decisions that require the user; do not use them for local workspace facts discoverable below.",
    "For every openQuestions or blockingInputs item with a finite decision set, include 2-4 concise answer options in the same string using this format: Question? Options: A) ...; B) ...; C) ... . Use a short-answer question only when finite options are not reasonable.",
    "When openQuestions or blockingInputs has no unresolved decision, return [] rather than a placeholder string.",
    "Keep each answer option short and grounded in the GoalPrompt, workspace discovery, or Library facts; do not invent unsupported choices.",
    `GoalPrompt: ${input.goalPrompt}`,
    `WorkspaceCwd: ${input.cwd}`,
    ...(input.projectRef !== undefined ? [`ProjectRef: ${input.projectRef}`] : []),
    "WorkspaceDiscovery:",
    JSON.stringify(input.workspaceDiscovery),
  ].join("\n");
}

function renderRequirementRevisionPrompt(input: {
  currentDraft: GoalRequirementDraftV1;
  message: string;
  selectedRequirementId?: string;
  selectedRequirementIds?: string[];
}): string {
  return [
    "Use the approved Goal Design skill already used for this Requirement Draft to revise semantic requirements.",
    "Return JSON only.",
    "RevisionResponseSchema:",
    JSON.stringify({
      kind: "revision | needs_input",
      summary: "string (revision only)",
      draft: {
        summary: "string",
        requirements: [REQUIREMENT_SEMANTIC_PROMPT_SCHEMA],
        nonGoals: ["string"],
        blockingInputs: ["string"],
      },
      operation: {
        kind: "update | create | supersede | restore | split | merge",
        patch: "semantic fields only (update)",
        requirement: "semantic requirement (create/merge)",
        requirements: ["semantic requirements (split)"],
      },
      question: "string (needs_input only)",
    }),
    "For kind=revision, return exactly kind, summary, and either draft or operation. Draft contains exactly summary, requirements, nonGoals, blockingInputs. Operation contains semantic fields only; the host chooses target ids from the host selections below.",
    "RevisionRequirementSemanticSchema:",
    JSON.stringify(REQUIREMENT_SEMANTIC_PROMPT_SCHEMA),
    "Every requirement in draft, create, merge, or split must include every field in RevisionRequirementSemanticSchema, including unchanged source, blocking, and riskTags. An update patch may include only changed semantic fields.",
    "For kind=needs_input, return exactly kind and question.",
    "Every revised acceptance criterion must keep exactly one requiredAssurance class. If a claim needs multiple independent assurance classes, split it into separate atomic Criteria; duplicate modes are forbidden.",
    "Do not add executable proof-type labels when revising acceptance criteria. Preserve the observable claim, verification intent, and assurance class only.",
    "For every remaining openQuestions or blockingInputs item with a finite decision set, include 2-4 concise answer options in the same string using: Question? Options: A) ...; B) ...; C) ... . Use a short-answer question only when finite options are not reasonable.",
    "When the user answers a question, apply the answer and remove that question only when the decision is fully resolved; preserve answer options for any remaining question.",
    "When openQuestions or blockingInputs has no unresolved decision, return [] rather than a placeholder string.",
    "Preserve the interaction-contract policy: only requirements whose acceptance depends on visual layout, visible UI state, responsive/accessibility behavior, or interactive screen transitions may have interactionContractRefs. Non-visual requirements must use [].",
    "Do not return requirement ids, status, revision, parentRevision, draftHash, hashes, library references, orchestration fields, or execution fields.",
    `SelectedRequirementId (host context only): ${input.selectedRequirementId ?? ""}`,
    `SelectedRequirementIds (host context only): ${JSON.stringify(input.selectedRequirementIds ?? [])}`,
    `UserMessage: ${input.message}`,
    `CurrentRequirementDraft: ${JSON.stringify(input.currentDraft)}`,
  ].join("\n");
}

function renderUiInteractionContractDesignPrompt(
  draft: GoalRequirementDraftV1,
  goalDesignSkill: ResolvedGoalDesignSkillV1,
  expectedRefs: string[],
): string {
  const expectedCriterionBindings = expectedRefs.map((contractId) => ({
    contractId,
    requirements: draft.requirements
      .filter((requirement) => requirement.status !== "superseded" && requirement.interactionContractRefs.includes(contractId))
      .map((requirement) => ({
        requirementId: requirement.id,
        criterionIds: requirement.acceptanceCriteria.map((criterion) => criterion.id),
      })),
  }));
  return [
    "Use the approved Goal Design skill to turn only the Requirement Draft's declared interactionContractRefs into reviewable UI interaction contracts.",
    `GoalDesignSkillRef: ${goalDesignSkill.objectKey}`,
    `GoalDesignSkillVersionRef: ${goalDesignSkill.versionRef}`,
    goalDesignSkill.body,
    "Return JSON only with exactly one top-level key: contracts.",
    "UiInteractionContractDesignOutputSchema:",
    JSON.stringify({
      contracts: [{
        id: "exact interactionContractRef",
        requirementIds: ["exact Requirement id"],
        screens: [{
          id: "string",
          title: "string",
          purpose: "string",
          layout: { regions: [{ id: "string", role: "header | navigation | main | aside | footer | dialog | status", position: "top | left | center | right | bottom | overlay", childRefs: ["element id"] }] },
          elements: [{ id: "string", type: "button | input | textarea | select | checkbox | text | heading | list | card | form | table | image | link | status", label: "string?", visibleInStates: ["state id"], enabledInStates: ["state id"] }],
          states: ["string"],
          actions: [{ id: "string", triggerElementId: "element id", fromState: "state id", toState: "state id", targetScreenId: "screen id?", expectedEffect: "string" }],
          responsiveRules: ["string"],
          accessibilityRules: ["string"],
        }],
        flows: [{ id: "string", steps: ["action id"], successOutcome: "string" }],
        criterionBindings: [{ criterionId: "exact criterion id", screenIds: ["screen id"], elementIds: ["element id"], actionIds: ["action id"] }],
      }],
    }),
    `Return exactly one contract for every ref in ExpectedInteractionContractRefs and no other contract: ${JSON.stringify(expectedRefs)}.`,
    "Use only exact Requirement and criterion ids from RequirementDraft. Every active referenced Requirement and every one of its criteria must be covered by the matching contract.",
    `ExpectedCriterionBindings: ${JSON.stringify(expectedCriterionBindings)}`,
    "criterionBindings must contain exactly one binding for every listed criterionId; never return an empty criterionBindings array when criteria are listed.",
    "Model observable layout, visible states, actions, responsive rules, accessibility rules, and success flows. Do not include host-owned revision, status, hash, schemaVersion, or persistence fields.",
    "For each screen, declare the complete element list before declaring actions. Every action.triggerElementId must exactly match an element.id declared on that same screen; do not invent, alias, or infer trigger ids from labels, row templates, or action ids. Every layout childRef, criterionBinding elementId, and flow actionId must likewise reference an item declared in the same contract.",
    "When a repeated list or table row has an interaction, use a declared list/card element or declare the row control as an element before referencing it; never use an undeclared per-row action target.",
    "Do not invent implementation tasks, workflow nodes, Library objects, test commands, source files, or API endpoints.",
    "RequirementDraft:",
    JSON.stringify(draft),
  ].join("\n");
}

function activeUiInteractionContractRefs(draft: GoalRequirementDraftV1): string[] {
  return [...new Set(draft.requirements
    .filter((requirement) => requirement.status !== "superseded")
    .flatMap((requirement) => requirement.interactionContractRefs))].sort();
}

function parseUiInteractionContractDesign(
  response: string,
  draft: GoalRequirementDraftV1,
  expectedRefs: string[],
): UiInteractionContractV1[] {
  const payload = parseJsonObject(response, "UI interaction contract design");
  exactSemanticKeys(payload, ["contracts"], "UI interaction contract design");
  const expected = new Set(expectedRefs);
  const seen = new Set<string>();
  const contracts = requiredArray(payload.contracts, "contracts").map((value, index) => {
    const path = `contracts.${index}`;
    const contract = parseJsonObject(value, path);
    exactSemanticKeys(contract, ["id", "requirementIds", "screens", "flows", "criterionBindings"], path);
    const id = requiredString(contract.id, `${path}.id`);
    if (!expected.has(id)) throw new Error(`${path}.id is not a declared interactionContractRef: ${id}`);
    if (seen.has(id)) throw new Error(`duplicate UI interaction contract: ${id}`);
    seen.add(id);
    const criterionBindings = requiredArray(contract.criterionBindings, `${path}.criterionBindings`);
    if (criterionBindings.length === 0) throw new Error(`${path}.criterionBindings must contain at least one binding`);
    const input: UiInteractionContractInputV1 = {
      requirementIds: requiredStringArray(contract.requirementIds, `${path}.requirementIds`),
      screens: requiredArray(contract.screens, `${path}.screens`) as UiInteractionContractInputV1["screens"],
      flows: requiredArray(contract.flows, `${path}.flows`) as UiInteractionContractInputV1["flows"],
      criterionBindings: criterionBindings as UiInteractionContractInputV1["criterionBindings"],
    };
    return finalizeUiInteractionContract(input, draft, { id });
  });
  const missing = expectedRefs.filter((ref) => !seen.has(ref));
  if (missing.length > 0) throw new Error(`missing UI interaction contracts: ${missing.join(", ")}`);
  return contracts;
}

function renderRequirementRepairPrompt(
  basePrompt: string, response: string, error: unknown,
): string {
  const errorMessage = error instanceof Error ? error.message : String(error);
  const correction = errorMessage.includes("criterion") || errorMessage.includes("UI interaction contract")
    ? "For UI interaction contract design, include one criterionBindings entry for every exact criterionId listed in ExpectedCriterionBindings; do not return an empty array and do not invent ids."
    : errorMessage.includes("decision array")
      ? "Use [] for an empty openQuestions or blockingInputs array; do not encode emptiness as a placeholder string such as None, N/A, or No questions."
    : "requiredAssurance must be a JSON array with exactly one string, for example [\"deterministic\"]; never return the assurance class as a scalar string.";
  return [
    basePrompt,
    "",
    `The previous response was invalid: ${errorMessage}`,
    correction,
    "Return one corrected JSON object only. Preserve valid semantic meaning, include every field in RevisionRequirementSemanticSchema for complete requirements, and remove every host-owned or workflow field.",
    `PreviousResponse: ${response.slice(0, MAX_REQUIREMENT_RESPONSE_CHARS)}`,
  ].join("\n");
}

function parseRequirementDraftSemantic(text: string): GoalRequirementDraftSemanticV1 {
  const parsed = parseJsonObject(text, "Goal Requirement draft");
  exactSemanticKeys(parsed, REQUIREMENT_TOP_LEVEL_KEYS, "$");
  const requirements = requiredArray(parsed.requirements, "requirements");
  if (requirements.length === 0) throw new Error("requirements must contain at least one requirement");
  const semantic = {
    summary: requiredString(parsed.summary, "summary"),
    requirements: requirements.map((value, index) => parseSemanticRequirement(value, index)),
    nonGoals: requiredStringArray(parsed.nonGoals, "nonGoals"),
    blockingInputs: requiredDecisionArray(parsed.blockingInputs, "blockingInputs"),
  };
  return semantic;
}

function parseRequirementRevisionPayload(text: string): GoalRequirementDraftRevisionPayloadV1 {
  const parsed = parseJsonObject(text, "Goal Requirement revision");
  const kind = requiredString(parsed.kind, "kind");
  if (kind === "needs_input") {
    exactSemanticKeys(parsed, ["kind", "question"], "$");
    return { kind, question: requiredString(parsed.question, "question") };
  }
  if (kind !== "revision") throw new Error("kind must be revision or needs_input");
  const summary = requiredString(parsed.summary, "summary");
  if ("draft" in parsed && "operation" in parsed) throw new Error("revision must contain either draft or operation, not both");
  if ("draft" in parsed) {
    exactSemanticKeys(parsed, ["kind", "summary", "draft"], "$");
    const draft = parseJsonObject(parsed.draft, "draft");
    exactSemanticKeys(draft, REQUIREMENT_TOP_LEVEL_KEYS, "draft");
    const requirements = requiredArray(draft.requirements, "draft.requirements");
    if (requirements.length === 0) throw new Error("draft.requirements must contain at least one requirement");
    return {
      kind,
      summary,
      draft: {
        summary: requiredString(draft.summary, "draft.summary"),
        requirements: requirements.map((value, index) => parseSemanticRequirement(value, index, "draft.requirements")),
        nonGoals: requiredStringArray(draft.nonGoals, "draft.nonGoals"),
        blockingInputs: requiredDecisionArray(draft.blockingInputs, "draft.blockingInputs"),
      },
    };
  }
  exactSemanticKeys(parsed, ["kind", "summary", "operation"], "$");
  return { kind, summary, operation: parseSemanticOperation(parsed.operation) };
}

function parseSemanticOperation(value: unknown): GoalRequirementDraftRevisionOperationSemanticV1 {
  const object = parseJsonObject(value, "operation");
  const kind = requiredString(object.kind, "operation.kind");
  switch (kind) {
    case "update":
      exactSemanticKeys(object, ["kind", "patch"], "operation");
      return { kind, patch: parseSemanticPatch(object.patch, "operation.patch") };
    case "create":
      exactSemanticKeys(object, ["kind", "requirement"], "operation");
      return { kind, requirement: parseSemanticRequirement(object.requirement, 0, "operation.requirement") };
    case "supersede":
    case "restore":
      exactSemanticKeys(object, ["kind"], "operation");
      return { kind };
    case "split": {
      exactSemanticKeys(object, ["kind", "requirements"], "operation");
      const requirements = requiredArray(object.requirements, "operation.requirements");
      if (requirements.length < 2) throw new Error("operation.requirements must contain at least two requirements");
      return { kind, requirements: requirements.map((entry, index) => parseSemanticRequirement(entry, index, "operation.requirements")) };
    }
    case "merge":
      exactSemanticKeys(object, ["kind", "requirement"], "operation");
      return { kind, requirement: parseSemanticRequirement(object.requirement, 0, "operation.requirement") };
    default:
      throw new Error("operation.kind must be update, create, supersede, restore, split, or merge");
  }
}

function parseSemanticPatch(value: unknown, path: string): GoalRequirementDraftSemanticPatchV1 {
  const object = parseJsonObject(value, path);
  exactOptionalKeys(object, REQUIREMENT_SEMANTIC_KEYS, path);
  const patch: GoalRequirementDraftSemanticPatchV1 = {};
  if ("title" in object) patch.title = requiredString(object.title, `${path}.title`);
  if ("statement" in object) patch.statement = requiredString(object.statement, `${path}.statement`);
  if ("semanticTags" in object) patch.semanticTags = requiredStringArray(object.semanticTags, `${path}.semanticTags`);
  if ("source" in object) {
    if (object.source !== "explicit" && object.source !== "inferred") throw new Error(`${path}.source must be explicit or inferred`);
    patch.source = object.source;
  }
  if ("blocking" in object) {
    if (typeof object.blocking !== "boolean") throw new Error(`${path}.blocking must be boolean`);
    patch.blocking = object.blocking;
  }
  for (const key of ["userVisibleBehaviors", "businessRules", "verificationIntent", "assumptions", "openQuestions", "riskTags", "interactionContractRefs"] as const) {
    if (key in object) patch[key] = key === "openQuestions"
      ? requiredDecisionArray(object[key], `${path}.${key}`)
      : requiredStringArray(object[key], `${path}.${key}`);
  }
  if ("acceptanceCriteria" in object) {
    patch.acceptanceCriteria = requiredArray(object.acceptanceCriteria, `${path}.acceptanceCriteria`).map((criterion, index) => {
      const criterionPath = `${path}.acceptanceCriteria.${index}`;
      const criterionObject = parseJsonObject(criterion, criterionPath);
      exactSemanticKeys(criterionObject, REQUIREMENT_CRITERION_KEYS, criterionPath);
      return {
        observableClaim: requiredString(criterionObject.observableClaim, `${criterionPath}.observableClaim`),
        blocking: requiredBoolean(criterionObject.blocking, `${criterionPath}.blocking`),
        verificationIntent: requiredStringArray(criterionObject.verificationIntent, `${criterionPath}.verificationIntent`),
        requiredAssurance: requiredAssurance(criterionObject.requiredAssurance, `${criterionPath}.requiredAssurance`),
      };
    });
  }
  if ("expectedOutcomeArtifacts" in object) {
    patch.expectedOutcomeArtifacts = requiredArray(object.expectedOutcomeArtifacts, `${path}.expectedOutcomeArtifacts`).map((artifact, index) => {
      const artifactPath = `${path}.expectedOutcomeArtifacts.${index}`;
      const artifactObject = parseJsonObject(artifact, artifactPath);
      exactOptionalKeys(artifactObject, REQUIREMENT_ARTIFACT_KEYS, artifactPath);
      return {
        description: requiredString(artifactObject.description, `${artifactPath}.description`),
        ...(artifactObject.mediaType !== undefined ? { mediaType: requiredString(artifactObject.mediaType, `${artifactPath}.mediaType`) } : {}),
      };
    });
  }
  return patch;
}

function parseSemanticRequirement(value: unknown, index: number, prefix = "requirements"): GoalRequirementDraftItemInputV1 {
  const path = `${prefix}.${index}`;
  const object = parseJsonObject(value, path);
  exactSemanticKeys(object, REQUIREMENT_SEMANTIC_KEYS, path);
  const acceptanceCriteria = requiredArray(object.acceptanceCriteria, `${path}.acceptanceCriteria`).map((criterion, criterionIndex) => {
    const criterionPath = `${path}.acceptanceCriteria.${criterionIndex}`;
    const criterionObject = parseJsonObject(criterion, criterionPath);
    exactSemanticKeys(criterionObject, REQUIREMENT_CRITERION_KEYS, criterionPath);
    return {
      observableClaim: requiredString(criterionObject.observableClaim, `${criterionPath}.observableClaim`),
      blocking: requiredBoolean(criterionObject.blocking, `${criterionPath}.blocking`),
      verificationIntent: requiredStringArray(criterionObject.verificationIntent, `${criterionPath}.verificationIntent`),
      requiredAssurance: requiredAssurance(criterionObject.requiredAssurance, `${criterionPath}.requiredAssurance`),
    };
  });
  const artifacts = requiredArray(object.expectedOutcomeArtifacts, `${path}.expectedOutcomeArtifacts`).map((artifact, artifactIndex) => {
    const artifactPath = `${path}.expectedOutcomeArtifacts.${artifactIndex}`;
    const artifactObject = parseJsonObject(artifact, artifactPath);
    exactOptionalKeys(artifactObject, REQUIREMENT_ARTIFACT_KEYS, artifactPath);
    const output: { description: string; mediaType?: string } = {
      description: requiredString(artifactObject.description, `${artifactPath}.description`),
    };
    if (artifactObject.mediaType !== undefined) output.mediaType = requiredString(artifactObject.mediaType, `${artifactPath}.mediaType`);
    return output;
  });
  return {
    title: requiredString(object.title, `${path}.title`),
    statement: requiredString(object.statement, `${path}.statement`),
    semanticTags: requiredStringArray(object.semanticTags, `${path}.semanticTags`),
    source: object.source === "explicit" || object.source === "inferred"
      ? object.source
      : fail(`${path}.source must be explicit or inferred`),
    blocking: typeof object.blocking === "boolean" ? object.blocking : fail(`${path}.blocking must be boolean`),
    userVisibleBehaviors: requiredStringArray(object.userVisibleBehaviors, `${path}.userVisibleBehaviors`),
    businessRules: requiredStringArray(object.businessRules, `${path}.businessRules`),
    acceptanceCriteria,
    expectedOutcomeArtifacts: artifacts,
    verificationIntent: requiredStringArray(object.verificationIntent, `${path}.verificationIntent`),
    assumptions: requiredStringArray(object.assumptions, `${path}.assumptions`),
    openQuestions: requiredDecisionArray(object.openQuestions, `${path}.openQuestions`),
    riskTags: requiredStringArray(object.riskTags, `${path}.riskTags`),
    interactionContractRefs: requiredStringArray(object.interactionContractRefs, `${path}.interactionContractRefs`),
  };
}

function applySemanticRequirementRevision(
  currentDraft: GoalRequirementDraftV1,
  semantic: GoalRequirementDraftSemanticV1,
  selectedRequirementId?: string,
  selectedRequirementIds?: string[],
): GoalRequirementDraftV1 {
  const mappedIds = selectedRequirementIds
    ?? (selectedRequirementId !== undefined ? [selectedRequirementId] : undefined);
  if (!mappedIds || mappedIds.length !== semantic.requirements.length) {
    throw new Error("semantic replacement requires one host-selected requirement id for every edited requirement");
  }
  const existingById = new Map(currentDraft.requirements.map((requirement) => [requirement.id, requirement]));
  const uniqueIds = new Set(mappedIds);
  if (uniqueIds.size !== mappedIds.length) throw new Error("semantic replacement host requirement ids must be unique");
  const missingId = mappedIds.find((id) => !existingById.has(id));
  if (missingId) throw new Error(`unknown selected requirement id: ${missingId}`);
  const materialized = finalizeGoalRequirementDraft({
    goalPrompt: currentDraft.originalPrompt,
    cwd: currentDraft.workspace.cwd,
    ...(currentDraft.workspace.projectRef !== undefined ? { projectRef: currentDraft.workspace.projectRef } : {}),
    ...semantic,
  });
  const requirements = materialized.requirements.map((requirement, index) => {
    const existing = existingById.get(mappedIds[index]!);
    if (!existing) return requirement;
    const semanticInput = toRequirementInput(requirement);
    semanticInput.acceptanceCriteria = reconcileSemanticCriterionIdentities(
      semanticInput.acceptanceCriteria,
      existing.acceptanceCriteria,
    );
    return materializeRequirement(
      semanticInput,
      existing.id,
      existing.status === "superseded" ? "superseded" : undefined,
      existing,
    );
  });
  const included = new Set(requirements.map((requirement) => requirement.id));
  for (const existing of currentDraft.requirements) {
    if (!included.has(existing.id) && existing.source === "explicit") requirements.push(cloneRequirement(existing));
  }
  return finalizeRevision(
    {
      ...currentDraft,
      summary: semantic.summary,
      nonGoals: semantic.nonGoals,
      blockingInputs: semantic.blockingInputs,
    },
    requirements,
  );
}

function reconcileSemanticCriterionIdentities(
  proposed: GoalAcceptanceCriterionDraftInputV1[],
  previous: GoalAcceptanceCriterionDraftV1[],
): GoalAcceptanceCriterionDraftInputV1[] {
  const reconciled: GoalAcceptanceCriterionDraftInputV1[] = proposed.map(({ id: _id, ...criterion }) => criterion);
  const usedPreviousIds = new Set<string>();
  const unmatchedProposedIndexes: number[] = [];

  for (const [index, criterion] of reconciled.entries()) {
    const exact = previous.find((entry) => (
      !usedPreviousIds.has(entry.id)
      && contentHashForPayload(criterionSemantic(entry)) === contentHashForPayload(criterion)
    ));
    const sameClaim = previous.find((entry) => (
      !usedPreviousIds.has(entry.id)
      && normalize(entry.observableClaim) === normalize(criterion.observableClaim)
    ));
    const matched = exact ?? sameClaim;
    if (matched) {
      usedPreviousIds.add(matched.id);
      reconciled[index] = { ...criterion, id: matched.id };
    } else {
      unmatchedProposedIndexes.push(index);
    }
  }

  const unmatchedPrevious = previous.filter((criterion) => !usedPreviousIds.has(criterion.id));
  if (unmatchedProposedIndexes.length > 0 && unmatchedPrevious.length > 0) {
    if (unmatchedProposedIndexes.length === 1 && unmatchedPrevious.length === 1) {
      const index = unmatchedProposedIndexes[0]!;
      reconciled[index] = { ...reconciled[index]!, id: unmatchedPrevious[0]!.id };
    } else {
      throw new Error("ambiguous Criterion revision: revise one unmatched Criterion at a time or preserve its observable claim");
    }
  }

  return reconciled;
}

function applySemanticRequirementOperation(
  draft: GoalRequirementDraftV1,
  operation: GoalRequirementDraftRevisionOperationSemanticV1,
  selectedRequirementId?: string,
  selectedRequirementIds?: string[],
): GoalRequirementDraftV1 {
  switch (operation.kind) {
    case "create":
      return reviseGoalRequirementDraft(draft, { kind: "create", requirement: operation.requirement });
    case "update":
      return reviseGoalRequirementDraft(draft, {
        kind: "update",
        requirementId: requireSelectedRequirementId(selectedRequirementId ?? singleSelectedRequirementId(selectedRequirementIds)),
        patch: operation.patch,
      });
    case "supersede":
      return reviseGoalRequirementDraft(draft, {
        kind: "supersede",
        requirementId: requireSelectedRequirementId(selectedRequirementId ?? singleSelectedRequirementId(selectedRequirementIds)),
      });
    case "restore":
      return reviseGoalRequirementDraft(draft, {
        kind: "restore",
        requirementId: requireSelectedRequirementId(selectedRequirementId ?? singleSelectedRequirementId(selectedRequirementIds)),
      });
    case "split":
      return reviseGoalRequirementDraft(draft, {
        kind: "split",
        requirementId: requireSelectedRequirementId(selectedRequirementId ?? singleSelectedRequirementId(selectedRequirementIds)),
        requirements: operation.requirements,
      });
    case "merge":
      return reviseGoalRequirementDraft(draft, {
        kind: "merge",
        requirementIds: requireSelectedRequirementIds(selectedRequirementIds),
        requirement: operation.requirement,
      });
    default:
      return assertNever(operation);
  }
}

function requireSelectedRequirementId(selectedRequirementId: string | undefined): string {
  if (!selectedRequirementId || selectedRequirementId.trim().length === 0) {
    throw new Error("revision operation requires a selected requirement id supplied by the host");
  }
  return selectedRequirementId;
}

function requireSelectedRequirementIds(selectedRequirementIds: string[] | undefined): string[] {
  if (!selectedRequirementIds || selectedRequirementIds.length < 2) {
    throw new Error("merge revision requires at least two host-selected requirement ids");
  }
  const unique = new Set(selectedRequirementIds);
  if (unique.size !== selectedRequirementIds.length) throw new Error("merge revision host requirement ids must be unique");
  return [...selectedRequirementIds];
}

function singleSelectedRequirementId(selectedRequirementIds: string[] | undefined): string | undefined {
  return selectedRequirementIds?.length === 1 ? selectedRequirementIds[0] : undefined;
}

function revisionSelectionQuestion(
  payload: Exclude<GoalRequirementDraftRevisionPayloadV1, { kind: "needs_input" }>,
  selectedRequirementId: string | undefined,
  selectedRequirementIds: string[] | undefined,
): string | undefined {
  if ("draft" in payload) {
    const mappedIds = selectedRequirementIds ?? (selectedRequirementId === undefined ? undefined : [selectedRequirementId]);
    if (!mappedIds) return "Select one host requirement for each edited requirement before applying a semantic replacement.";
    if (mappedIds.length !== payload.draft.requirements.length) {
      return "Select exactly one host requirement for each edited requirement before applying a semantic replacement.";
    }
    return undefined;
  }
  switch (payload.operation.kind) {
    case "merge":
      if (!selectedRequirementIds || selectedRequirementIds.length < 2) {
        return "Select at least two host requirements before merging them.";
      }
      return undefined;
    case "update":
    case "supersede":
    case "restore":
    case "split":
      if (selectedRequirementId === undefined && singleSelectedRequirementId(selectedRequirementIds) === undefined) {
        return "Select one host requirement before applying this revision operation.";
      }
      return undefined;
    case "create":
      return undefined;
    default:
      return assertNever(payload.operation);
  }
}

function validateHostSelection(
  draft: GoalRequirementDraftV1,
  selectedRequirementId: string | undefined,
  selectedRequirementIds: string[] | undefined,
): string | undefined {
  const known = new Set(draft.requirements.map((requirement) => requirement.id));
  if (selectedRequirementId !== undefined && !known.has(selectedRequirementId)) {
    return `Selected requirement ${selectedRequirementId} is stale; choose an existing requirement before revising.`;
  }
  if (selectedRequirementIds !== undefined) {
    const unique = new Set(selectedRequirementIds);
    if (unique.size !== selectedRequirementIds.length) return "Selected requirements must be unique.";
    const missing = selectedRequirementIds.find((id) => !known.has(id));
    if (missing) return `Selected requirement ${missing} is stale; choose existing requirements before revising.`;
  }
  return undefined;
}

function normalizeHostSelection(
  selectedRequirementId: string | undefined,
  selectedRequirementIds: string[] | undefined,
):
  | { kind: "selection"; selectedRequirementId: string | undefined; selectedRequirementIds: string[] | undefined }
  | { kind: "needs_input"; question: string } {
  if (selectedRequirementId === undefined || selectedRequirementIds === undefined) {
    return { kind: "selection", selectedRequirementId, selectedRequirementIds };
  }
  if (selectedRequirementIds.length === 1 && selectedRequirementIds[0] === selectedRequirementId) {
    return { kind: "selection", selectedRequirementId, selectedRequirementIds: undefined };
  }
  return {
    kind: "needs_input",
    question: "Choose either one requirement or multiple requirements before revising; the current host selections conflict.",
  };
}

function parseJsonObject(text: unknown, label: string): Record<string, unknown> {
  let parsed: unknown = text;
  if (typeof text === "string") {
    try {
      parsed = JSON.parse(text.trim());
    } catch {
      throw new Error(`${label} returned invalid JSON`);
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${label} must be an object`);
  return parsed as Record<string, unknown>;
}

function exactSemanticKeys(object: Record<string, unknown>, keys: readonly string[], path: string): void {
  const actual = Object.keys(object).sort();
  const expected = [...keys].sort();
  const unexpected = actual.filter((key) => !expected.includes(key));
  const missing = expected.filter((key) => !actual.includes(key));
  if (unexpected.length > 0 || missing.length > 0) {
    throw new Error(`${path} has invalid fields; unexpected=${unexpected.join(",")}; missing=${missing.join(",")}`);
  }
}

function exactOptionalKeys(object: Record<string, unknown>, keys: readonly string[], path: string): void {
  const unexpected = Object.keys(object).filter((key) => !keys.includes(key));
  if (unexpected.length > 0) throw new Error(`${path} contains unexpected fields: ${unexpected.join(", ")}`);
}

function requiredArray(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${path} must be an array`);
  return value;
}

function requiredStringArray(value: unknown, path: string): string[] {
  return requiredArray(value, path).map((entry, index) => requiredString(entry, `${path}.${index}`));
}

function requiredDecisionArray(value: unknown, path: string): string[] {
  const values = requiredStringArray(value, path);
  if (!decisionArrayValid(values)) throw new Error(`${path} must use [] when there is no unresolved decision (placeholder strings are invalid decision array entries)`);
  return values;
}

function requiredAssurance(value: unknown, path: string): RequirementValidationMode[] {
  const values = requiredStringArray(value, path);
  if (values.length !== 1) throw new Error(`${path} must contain exactly one assurance class; split compound assurance into separate Criteria`);
  const unsupported = values.filter((item) => !VALID_ASSURANCE_CLASSES.has(item as RequirementValidationMode));
  if (unsupported.length > 0) {
    throw new Error(`${path} contains unsupported assurance classes: ${unsupported.join(", ")}`);
  }
  if (new Set(values).size !== values.length) throw new Error(`${path} must not contain duplicate assurance classes`);
  return values as RequirementValidationMode[];
}

function requiredBoolean(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") throw new Error(`${path} must be a boolean`);
  return value;
}

function assuranceArrayValid(value: unknown): value is RequirementValidationMode[] {
  return stringArrayValid(value)
    && value.length === 1
    && new Set(value).size === value.length
    && value.every((item) => VALID_ASSURANCE_CLASSES.has(item as RequirementValidationMode));
}

function requiredString(value: unknown, path: string): string {
  if (typeof value !== "string" || value.trim().length === 0) throw new Error(`${path} must be a non-empty string`);
  return value;
}

function fail(message: string): never {
  throw new Error(message);
}
