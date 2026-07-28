import type { PlannerDraftTaskSummary, WorkflowDag } from "./types.ts";

type WorkflowCompositionPlanTask = {
  id?: unknown;
  name?: unknown;
  dependsOn?: unknown;
  agentDefinitionRef?: unknown;
  agentProfileRef?: unknown;
};

type WorkflowCompositionPlanLike = {
  schemaVersion?: unknown;
  title?: unknown;
  selectedWorkflowTemplateRef?: unknown;
  tasks?: unknown;
};

export type WorkflowCompositionPlanDisplay = {
  dag: WorkflowDag;
  formattedText: string;
};

export function buildWorkflowDagFromCompositionPlanText(text: string): WorkflowDag | null {
  return buildWorkflowCompositionPlanDisplay(text)?.dag ?? null;
}

export function buildWorkflowCompositionPlanDisplay(text: string): WorkflowCompositionPlanDisplay | null {
  const parsed = parseJsonObject(text);
  if (!isWorkflowCompositionPlan(parsed)) return null;

  const tasks = parsed.tasks
    .filter(isWorkflowCompositionPlanTask)
    .map((task) => ({
      id: task.id,
      name: task.name,
      dependsOn: task.dependsOn,
      agentDefinitionRef: task.agentDefinitionRef,
      agentProfileRef: task.agentProfileRef,
    }));
  if (tasks.length === 0) return null;
  const titleSlug = stableSlug(parsed.title);
  if (!titleSlug) return null;
  const dag = buildDraftWorkflowDag({
    id: `composition-${titleSlug}`,
    compositionPlan: parsed,
    ...(parsed.selectedWorkflowTemplateRef ? { templateId: parsed.selectedWorkflowTemplateRef } : {}),
    templateTitle: parsed.title,
    prompt: parsed.title,
    tasks,
  });
  return {
    dag,
    formattedText: `\`\`\`json\n${JSON.stringify(parsed, null, 2)}\n\`\`\``,
  };
}

export function buildWorkflowDagFromPlannerDraft(input: {
  draftId: string;
  draftStatus: string;
  goalPrompt: string;
  taskSummaries: PlannerDraftTaskSummary[];
}): WorkflowDag | null {
  if (!input.draftId || !input.goalPrompt.trim() || input.taskSummaries.length === 0) return null;
  const tasks = input.taskSummaries.map((task) => ({
    id: task.taskId,
    name: task.taskName,
    dependsOn: task.dependsOn,
    agentDefinitionRef: task.agentRef,
    agentProfileRef: task.agentProfileRef,
  }));
  if (tasks.some((task) => !task.id || !task.name || task.dependsOn.some((dependency) => !dependency))) return null;
  return buildDraftWorkflowDag({
    id: input.draftId,
    draftId: input.draftId,
    draftStatus: input.draftStatus,
    templateTitle: input.goalPrompt,
    prompt: input.goalPrompt,
    tasks,
  });
}

type DraftWorkflowTask = {
  id: string;
  name: string;
  dependsOn: string[];
  agentDefinitionRef?: string;
  agentProfileRef?: string;
};

function buildDraftWorkflowDag(input: {
  id: string;
  draftId?: string;
  draftStatus?: string;
  templateTitle: string;
  prompt: string;
  tasks: DraftWorkflowTask[];
  compositionPlan?: unknown;
  templateId?: string;
}): WorkflowDag {
  const levels = dependencyLevels(input.tasks);
  const hasUnboundTask = input.tasks.some((task) => !task.agentDefinitionRef || !task.agentProfileRef);
  return {
    id: input.id,
    ...(input.draftId ? { draftId: input.draftId } : {}),
    ...(input.draftStatus ? { draftStatus: input.draftStatus } : {}),
    mode: "draft",
    ...(input.compositionPlan !== undefined ? { compositionPlan: input.compositionPlan } : {}),
    ...(input.templateId ? { templateId: input.templateId } : {}),
    templateTitle: input.templateTitle,
    prompt: input.prompt,
    expandedByDefault: true,
    readiness: hasUnboundTask ? "blocked" : "ready",
    nodes: input.tasks.map((task, index) => {
      const profileRef = task.agentProfileRef;
      const profileResourcePath = profileRef ? profileResourcePathFromRef(profileRef) : undefined;
      return {
        id: task.id,
        taskId: task.id,
        mode: "draft",
        label: task.name,
        ...(task.agentDefinitionRef ? { agentRef: task.agentDefinitionRef } : {}),
        ...(profileRef ? {
          profileRef,
          ...(profileResourcePath ? { profileResourcePath } : {}),
        } : {}),
        level: levels.get(task.id) ?? index,
        state: task.agentDefinitionRef && task.agentProfileRef ? "ready" : "blocked",
      };
    }),
    edges: input.tasks.flatMap((task) => task.dependsOn.map((dependency) => ({ from: dependency, to: task.id }))),
    createdAt: new Date().toISOString(),
  };
}

function parseJsonObject(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
    if (fenced?.[1]) {
      try {
        return JSON.parse(fenced[1].trim());
      } catch {
        return null;
      }
    }
    const first = trimmed.indexOf("{");
    const last = trimmed.lastIndexOf("}");
    if (first < 0 || last <= first) return null;
    try {
      return JSON.parse(trimmed.slice(first, last + 1));
    } catch {
      return null;
    }
  }
}

function isWorkflowCompositionPlan(value: unknown): value is {
  title: string;
  selectedWorkflowTemplateRef?: string;
  tasks: WorkflowCompositionPlanTask[];
} {
  if (!value || typeof value !== "object") return false;
  const plan = value as WorkflowCompositionPlanLike;
  return plan.schemaVersion === "southstar.workflow_composition_plan.v1" &&
    typeof plan.title === "string" &&
    (plan.selectedWorkflowTemplateRef === undefined || typeof plan.selectedWorkflowTemplateRef === "string") &&
    Array.isArray(plan.tasks);
}

function isWorkflowCompositionPlanTask(value: unknown): value is {
  id: string;
  name: string;
  dependsOn: string[];
  agentDefinitionRef?: string;
  agentProfileRef?: string;
} {
  if (!value || typeof value !== "object") return false;
  const task = value as WorkflowCompositionPlanTask;
  return typeof task.id === "string" &&
    typeof task.name === "string" &&
    Array.isArray(task.dependsOn) &&
    task.dependsOn.every((dependency) => typeof dependency === "string") &&
    (task.agentDefinitionRef === undefined || typeof task.agentDefinitionRef === "string") &&
    (task.agentProfileRef === undefined || typeof task.agentProfileRef === "string");
}

function dependencyLevels(tasks: Array<{ id: string; dependsOn: string[] }>): Map<string, number> {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const levels = new Map<string, number>();
  const visiting = new Set<string>();

  const levelFor = (taskId: string): number => {
    const cached = levels.get(taskId);
    if (cached !== undefined) return cached;
    if (visiting.has(taskId)) return 0;
    const task = byId.get(taskId);
    if (!task) return 0;
    visiting.add(taskId);
    const knownDependencies = task.dependsOn.filter((dependency) => byId.has(dependency));
    const level = knownDependencies.length === 0 ? 0 : Math.max(...knownDependencies.map(levelFor)) + 1;
    visiting.delete(taskId);
    levels.set(taskId, level);
    return level;
  };

  for (const task of tasks) levelFor(task.id);
  return levels;
}

function profileResourcePathFromRef(profileRef: string): string | undefined {
  const segment = profileRef
    .replace(/^profile\./, "")
    .replace(/[^a-zA-Z0-9._-]+/g, "-");
  return segment ? `profiles/${segment}.yaml` : undefined;
}

function stableSlug(value: string): string | undefined {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || undefined;
}
