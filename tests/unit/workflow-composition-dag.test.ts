import assert from "node:assert/strict";
import test from "node:test";
import {
  buildWorkflowCompositionPlanDisplay,
  buildWorkflowDagFromCompositionPlanText,
  buildWorkflowDagFromPlannerDraft,
} from "../../web/lib/workflow/composition-plan-dag.ts";

test("buildWorkflowDagFromCompositionPlanText maps composer JSON into a renderable DAG", () => {
  const dag = buildWorkflowDagFromCompositionPlanText(JSON.stringify({
    schemaVersion: "southstar.workflow_composition_plan.v1",
    title: "Todo Workflow",
    selectedWorkflowTemplateRef: "template.software-feature",
    rationale: "Build and verify the feature.",
    tasks: [
      {
        id: "task-understand",
        name: "Understand repo",
        responsibility: "Inspect repository.",
        dependsOn: [],
        templateSlotRef: "understand-repo",
        agentDefinitionRef: "agent.software-explorer",
        agentProfileRef: "profile.software-explorer-codex",
        instructionRefs: [],
        skillRefs: [],
        toolGrantRefs: [],
        mcpGrantRefs: [],
        vaultLeasePolicyRefs: [],
        inputArtifactRefs: [],
        outputArtifactRefs: [],
        evaluatorProfileRef: "evaluator.software-plan-quality",
        recoveryStrategyRefs: [],
        rationale: "Start with context.",
      },
      {
        id: "task-implement",
        name: "Implement feature",
        responsibility: "Change code.",
        dependsOn: ["task-understand"],
        templateSlotRef: "implement-feature",
        agentDefinitionRef: "agent.software-maker",
        agentProfileRef: "profile.software-maker-pi",
        instructionRefs: [],
        skillRefs: [],
        toolGrantRefs: [],
        mcpGrantRefs: [],
        vaultLeasePolicyRefs: [],
        inputArtifactRefs: [],
        outputArtifactRefs: [],
        evaluatorProfileRef: "evaluator.software-feature-quality",
        recoveryStrategyRefs: [],
        rationale: "Make the change.",
      },
    ],
    rejectedCandidates: [],
    generatedComponentProposals: [],
  }));

  assert.ok(dag);
  assert.equal(dag.templateId, "template.software-feature");
  assert.equal(dag.templateTitle, "Todo Workflow");
  assert.equal((dag.compositionPlan as { schemaVersion?: string }).schemaVersion, "southstar.workflow_composition_plan.v1");
  assert.deepEqual(dag.edges, [{ from: "task-understand", to: "task-implement" }]);
  assert.deepEqual(dag.nodes.map((node) => [node.id, node.label, node.role, node.provider, node.level]), [
    ["task-understand", "Understand repo", undefined, undefined, 0],
    ["task-implement", "Implement feature", undefined, undefined, 1],
  ]);
});

test("buildWorkflowCompositionPlanDisplay pretty prints compact composer JSON", () => {
  const display = buildWorkflowCompositionPlanDisplay(`{"schemaVersion":"southstar.workflow_composition_plan.v1","title":"Tiny","selectedWorkflowTemplateRef":"template.software-feature","tasks":[{"id":"task-a","name":"Task A","dependsOn":[],"agentDefinitionRef":"agent.software-maker","agentProfileRef":"profile.software-maker-pi"}]}`);

  assert.ok(display);
  assert.match(display.formattedText, /^```json\n{\n  "schemaVersion": "southstar\.workflow_composition_plan\.v1"/);
  assert.match(display.formattedText, /\n      "id": "task-a"/);
  assert.match(display.formattedText, /\n```\n?$/);
  assert.equal(display.dag.nodes[0]?.label, "Task A");
});

test("buildWorkflowDagFromCompositionPlanText accepts template-free primitive composition plans", () => {
  const dag = buildWorkflowDagFromCompositionPlanText(JSON.stringify({
    schemaVersion: "southstar.workflow_composition_plan.v1",
    title: "Primitive Workflow",
    rationale: "Build from Library primitives without selecting a template.",
    tasks: [{
      id: "task-a",
      name: "Task A",
      dependsOn: [],
      agentDefinitionRef: "agent.software-maker",
      agentProfileRef: "profile.generated.task-a",
    }],
  }));

  assert.ok(dag);
  assert.equal(dag.templateId, undefined);
  assert.equal(dag.templateTitle, "Primitive Workflow");
  assert.equal(dag.nodes[0]?.profileRef, "profile.generated.task-a");
});

test("composition plan display marks missing canonical bindings blocked without inventing refs", () => {
  const dag = buildWorkflowDagFromCompositionPlanText(JSON.stringify({
    schemaVersion: "southstar.workflow_composition_plan.v1",
    title: "Unbound Workflow",
    tasks: [{ id: "task-unbound", name: "Choose a profile", dependsOn: [] }],
  }));

  assert.ok(dag);
  assert.equal(dag.readiness, "blocked");
  assert.equal(dag.nodes[0]?.state, "blocked");
  assert.equal(dag.nodes[0]?.agentRef, undefined);
  assert.equal(dag.nodes[0]?.profileRef, undefined);
  assert.equal(dag.nodes[0]?.role, undefined);
});

test("persisted planner composition summaries restore a lifecycle-ready DAG", () => {
  const dag = buildWorkflowDagFromPlannerDraft({
    draftId: "draft-wf-composed-1",
    draftStatus: "needs_validation",
    goalPrompt: "Create a reminder",
    taskSummaries: [
      { taskId: "task-a", taskName: "Implement", dependsOn: [], agentRef: "agent.software-maker", agentProfileRef: "profile.software-maker-pi" },
      { taskId: "task-b", taskName: "Verify", dependsOn: ["task-a"], agentRef: "agent.software-tester", agentProfileRef: "profile.software-tester-pi" },
    ],
  });

  assert.ok(dag);
  assert.equal(dag.id, "draft-wf-composed-1");
  assert.equal(dag.draftId, "draft-wf-composed-1");
  assert.equal(dag.draftStatus, "needs_validation");
  assert.equal(dag.readiness, "ready");
  assert.deepEqual(dag.edges, [{ from: "task-a", to: "task-b" }]);
});

test("persisted planner composition summaries do not invent an incomplete DAG", () => {
  assert.equal(buildWorkflowDagFromPlannerDraft({
    draftId: "draft-wf-composed-1",
    draftStatus: "needs_validation",
    goalPrompt: "Create a reminder",
    taskSummaries: [],
  }), null);
});
