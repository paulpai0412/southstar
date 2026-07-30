import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import type { SouthstarDb } from "../../src/v2/db/postgres.ts";
import {
  runChatGoalOutcomeE2E,
  type ChatGoalOutcomeE2EOptions,
} from "./33-southstar-chat-goal-outcome-browser.test.ts";

const TODO_GOAL = "Build a small local Todo web app in this workspace. Use one local user, no authentication, no external services, and no network integrations. Keep the confirmed Goal Contract to exactly one blocking requirement and exactly one Goal Design slice: users can create, list, edit, complete, and delete todos with a title, due date, and priority, and the todo records, completion state, and open/completed counts persist after browser refresh and application restart. Do not split this requirement or slice into separate CRUD, summary, or infrastructure slices. The UI must be usable from the generated local startup URL and the implementation must include bounded deterministic tests. Use one implementation path and one evidence path for this requirement; do not create parallel browser collectors that compete for a shared local startup resource. Implementation nodes own source changes and deterministic tests. The evidence node owns the real UI startup, todo interactions, refresh/restart checks, and screenshots. The verify node consumes only the accepted evidence artifact and must not run observation or browser commands itself. Every command must have a bounded timeout and must clean up child processes. This run is a recovery-repair exercise: do not add a repair node to the initial DAG, and the first implementation pass must leave completion-state persistence incomplete while honestly reporting that gap. The collector must execute the real UI and capture the failed behavior, the verifier must return a failed decision from that accepted evidence, and Southstar dynamic recovery must append a bounded repair task followed by reverify. The repair must change the real workspace implementation and rerun the relevant deterministic tests; it must not fabricate, copy, or manually assert evidence. The final outcome is accepted only after the appended repair and reverify pass and the completion gate records a satisfied outcome.";

const OPTIONS: ChatGoalOutcomeE2EOptions = {
  testName: "34 Chat /southstar executes a real Todo webapp recovery-repair Goal-to-Outcome workflow",
  logLabel: "case34-todo-recovery",
  goal: TODO_GOAL,
  artifactDirectory: "case34-southstar-chat-todo-recovery",
  materializationPrefix: "case34-todo-recovery-materialization-",
  workspacePrefix: "southstar-chat-todo-recovery-workspace-",
  workspaceReadme: "# Southstar Todo recovery E2E workspace\n",
  assertWorkspace: assertTodoWorkspace,
  assertRecovery: assertTodoRecovery,
};

test(OPTIONS.testName, { timeout: 60 * 60 * 1000 }, async () => {
  await runChatGoalOutcomeE2E(OPTIONS);
});

async function assertTodoWorkspace(root: string, workspaceFiles: readonly string[]): Promise<void> {
  const sourceFiles = workspaceFiles.filter((file) => /\.(?:m?js|ts|html|css)$/i.test(file));
  assert.ok(sourceFiles.length > 0, "generated Todo source/UI is required");
  const sourceText = (await Promise.all(sourceFiles.map((file) => readFile(`${root}/${file}`, "utf8")))).join("\n");
  assert.match(sourceText, /todo/i, "generated source must model Todo records");
  assert.match(sourceText, /complete|completed/i, "generated source must model completion state");
  assert.match(sourceText, /localStorage|persist|storage|json/i, "generated source must model local persistence");
  const testFiles = workspaceFiles.filter((file) => (
    /(^|\/)(?:tests?|__tests__)\/.*\.(?:m?js|ts)$/i.test(file)
    || /\.(?:test|spec)\.(?:m?js|ts)$/i.test(file)
  ));
  assert.ok(testFiles.length > 0, "generated Todo deterministic tests are required");
}

async function assertTodoRecovery(
  db: SouthstarDb,
  runId: string,
): Promise<void> {
  const revisions = await db.query<{ resource_key: string; status: string; payload_json: { newTaskIds?: unknown } }>(
    `select resource_key, status, payload_json
       from southstar.runtime_resources
      where run_id = $1 and resource_type = 'workflow_dynamic_repair_revision'
      order by created_at`,
    [runId],
  );
  if (revisions.rows.length === 0) {
    const diagnostics = await db.query<{ event_type: string; payload_json: unknown }>(
      `select event_type, payload_json
         from southstar.workflow_history
        where run_id = $1 and event_type like 'workflow.dynamic_repair%'
        order by sequence`,
      [runId],
    );
    assert.fail(`dynamic repair must persist a workflow revision; evaluation history=${JSON.stringify(diagnostics.rows)}`);
  }
  const applied = revisions.rows.filter((row) => row.status === "applied");
  assert.ok(applied.length > 0, `dynamic repair revision must be applied: ${JSON.stringify(revisions.rows)}`);
  const newTaskIds = applied.flatMap((row) => Array.isArray(row.payload_json.newTaskIds)
    ? row.payload_json.newTaskIds.filter((id): id is string => typeof id === "string")
    : []);
  assert.ok(newTaskIds.length >= 2, "dynamic repair must append repair and reverify tasks");

  const history = await db.query<{ event_type: string; task_id: string | null }>(
    `select event_type, task_id
       from southstar.workflow_history
      where run_id = $1
      order by sequence`,
    [runId],
  );
  const historyTypes = new Set(history.rows.map((row) => row.event_type));
  assert.equal(historyTypes.has("artifact.rejected"), true, "the initial verifier failure must reject an artifact");
  assert.equal(historyTypes.has("workflow.dynamic_repair_revision_evaluated"), true, "the callback must evaluate dynamic repair");
  assert.equal(historyTypes.has("workflow.dynamic_repair_revision_applied"), true, "the runtime must apply dynamic repair");
  const run = await db.one<{ workflow_manifest_json: { tasks: Array<{ id: string; nodePromptSpec?: { nodeType?: string }; promptInputs?: { nodePromptSpec?: { nodeType?: string } }; dependsOn: string[] }> } }>(
    "select workflow_manifest_json from southstar.workflow_runs where id = $1",
    [runId],
  );
  const appended = run.workflow_manifest_json.tasks.filter((task) => newTaskIds.includes(task.id));
  assert.equal(appended.length, newTaskIds.length, "all persisted repair task ids must be in the current manifest");
  assert.ok(appended.some((task) => ["repair", "implement", "evidence"].includes(persistedNodeType(task) ?? "")), "repair revision must append a repair-capable node");
  assert.ok(appended.some((task) => ["verify", "review"].includes(persistedNodeType(task) ?? "")), "repair revision must append a reverify node");
  assert.ok(appended.some((task) => task.dependsOn.some((dependency) => newTaskIds.includes(dependency))), "reverify must depend on the appended repair task");

  const verifierObservationRows = await db.query<{ task_id: string }>(
    `select distinct task_id
       from southstar.runtime_resources
      where run_id = $1 and resource_type = 'task_observation' and task_id is not null`,
    [runId],
  );
  const verifierTaskIds = new Set(run.workflow_manifest_json.tasks
    .filter((task) => ["verify", "review"].includes(persistedNodeType(task) ?? ""))
    .map((task) => task.id));
  assert.equal(verifierObservationRows.rows.some((row) => verifierTaskIds.has(row.task_id)), false, "verifiers must not own host observations");
}

function persistedNodeType(task: {
  nodePromptSpec?: { nodeType?: string };
  promptInputs?: { nodePromptSpec?: { nodeType?: string } };
}): string | undefined {
  return task.nodePromptSpec?.nodeType ?? task.promptInputs?.nodePromptSpec?.nodeType;
}
