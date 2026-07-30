import type {
  WorkflowCompositionTask,
  WorkflowNodePromptSpec,
} from "../design-library/types.ts";

export function classifyWorkflowCompositionTask(
  task: WorkflowCompositionTask,
): WorkflowNodePromptSpec["nodeType"] | undefined {
  return task.nodePromptSpec?.nodeType;
}

export function isExplicitCoverageExceptionTask(task: WorkflowCompositionTask): boolean {
  if (task.nodePromptSpec?.nodeType === "summary") return true;
  if (task.nodePromptSpec?.nodeType !== "general") return false;
  return task.templateSlotRef === "coordination" || task.templateSlotRef.endsWith(".coordination");
}

export function isEvidenceTask(task: WorkflowCompositionTask): boolean {
  return classifyWorkflowCompositionTask(task) === "evidence";
}
