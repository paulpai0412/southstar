# Goal-to-Outcome Cleanup Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the existing Goal → Outcome flow fail closed and remove production fallback, hardcode, fake, mock, and obsolete compatibility paths without adding product features.

**Architecture:** Keep the existing Goal Design package, canonical manifest, TaskEnvelope V2, Postgres history/resources, Tork/Pi execution, evaluator, and outcome seams. Delete duplicate or synthetic contracts; require canonical data at each boundary and persist a blocking diagnostic when it is missing.

**Tech Stack:** Node.js 22, TypeScript/ESM, `node:test`, Postgres, Next.js, Tork/Pi.

## Global Constraints

- Production composition remains LLM-backed and approved-Library-only.
- Missing required data fails closed; no silent alternate selection or synthesized replacement data.
- Test doubles remain under test-owned paths and are not E2E evidence.
- No new dependencies or parallel runtime/UI models.
- Preserve unrelated working-tree changes.
- Do not commit, merge, or push unless the user explicitly asks.

---

### Task 1: Canonical Compose and Validate lifecycle

**Files:**
- Modify: `src/v2/ui-api/postgres-run-api.ts`
- Modify: `src/v2/orchestration/run-goal-service.ts`
- Test: `tests/v2/postgres-run-api.test.ts`

**Interfaces:**
- Consumes: persisted `candidatePacket`, `orchestrationSnapshot.selectedCompositionPlan`, Goal Design package, Goal Contract.
- Produces: `needs_validation` after Compose; `validated` only after successful recompilation; `invalid` plus `composition_needs_regeneration` when compiler inputs are missing.

- [x] **Step 1: Add failing validation tests**

```ts
test("planner draft validation fails closed when canonical compiler inputs are missing", async () => {
  for (const missing of ["candidatePacket", "selectedCompositionPlan"] as const) {
    const draft = await createFixturePlannerDraft(db, `missing ${missing}`);
    const stored = await getResourceByKeyPg(db, "planner_draft", draft.draftId);
    const payload = structuredClone(stored!.payload) as Record<string, any>;
    if (missing === "candidatePacket") delete payload.candidatePacket;
    else delete payload.orchestrationSnapshot.selectedCompositionPlan;
    await persistNeedsValidationDraft(db, stored!, payload);

    const result = await validatePostgresPlannerDraft(db, { draftId: draft.draftId });
    assert.equal(result.status, "invalid");
    assert.ok(result.validationIssues.some((issue) => issue.code === "composition_needs_regeneration"));
  }
});
```

- [x] **Step 2: Run the focused test and verify RED**

Run:

```bash
SOUTHSTAR_TEST_ADMIN_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:55432/postgres \
  node --test --import tsx --test-name-pattern="canonical compiler inputs" tests/v2/postgres-run-api.test.ts
```

Expected: FAIL because missing compiler inputs currently return `issues: []`.

- [x] **Step 3: Return one blocking issue instead of reusing stale compiled values**

```ts
if (!candidatePacket || !composition) {
  const missing = [
    ...(!candidatePacket ? ["candidatePacket"] : []),
    ...(!composition ? ["orchestrationSnapshot.selectedCompositionPlan"] : []),
  ];
  return {
    workflow: input.workflow,
    orchestrationSnapshot: currentSnapshot,
    goalRequirementCoverage: currentCoverage,
    issues: [{
      path: missing.join(","),
      code: "composition_needs_regeneration",
      message: `persisted workflow composition needs regeneration: missing ${missing.join(", ")}`,
    }],
  };
}
```

- [x] **Step 4: Keep Compose in `dag_composed`/`needs_validation` until Validate succeeds**

```ts
const result: RunGoalResult = {
  ...,
  draftStatus: "needs_validation",
  goalDesignPhase: "dag_composed",
};
```

Update the existing test to assert `dag_composed` for both the returned result and source Goal Design read model; Validate then advances the source to `dag_validated`.

- [x] **Step 5: Run focused tests and typecheck**

```bash
SOUTHSTAR_TEST_ADMIN_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:55432/postgres \
  node --test --import tsx --test-name-pattern="canonical compiler inputs|confirmation is idempotent" tests/v2/postgres-run-api.test.ts
npx tsc --noEmit
```

Expected: PASS. Compose persists the canonical candidate packet used by Validate.

---

### Task 2: One canonical runtime execution contract

**Files:**
- Modify: `src/v2/scheduler/runnable-task-scheduler.ts`
- Modify or delete: `src/v2/brain/task-intent.ts`
- Test: `tests/v2/runnable-task-scheduler.test.ts`

**Interfaces:**
- Consumes: `ManagedContextAssembler.buildForTask().taskEnvelope`.
- Produces: persisted/enforced execution intent derived from the same artifact contracts and tool policy as the TaskEnvelope.

- [x] **Step 1: Add a failing scheduler assertion**

```ts
assert.deepEqual(intent.expectedArtifactContracts, envelope.artifactContracts.map((item) => item.artifactRef));
assert.deepEqual(intent.allowedToolNames, envelope.toolProxyPolicy.allowedTools);
assert.equal(intent.toolProxyPolicyRef, envelope.toolProxyPolicy.policyRef);
```

- [x] **Step 2: Run the focused scheduler test and verify RED**

```bash
node --test --import tsx --test-name-pattern="execution intent" tests/v2/runnable-task-scheduler.test.ts
```

Expected: FAIL with `["task_result"]` or `[]`.

- [x] **Step 3: Derive the intent from `assembly.taskEnvelope`**

```ts
const { taskEnvelope } = assembly;
const intent = createDefaultTaskExecutionIntent({
  ...identity,
  expectedArtifactContracts: taskEnvelope.artifactContracts.map((contract) => contract.artifactRef),
  allowedToolNames: taskEnvelope.toolProxyPolicy.allowedTools,
  toolProxyPolicyRef: taskEnvelope.toolProxyPolicy.policyRef,
});
```

Delete the separately synthesized tool-policy ref when the TaskEnvelope already owns it.

- [x] **Step 4: Run focused scheduler tests and typecheck**

```bash
node --test --import tsx tests/v2/runnable-task-scheduler.test.ts
npx tsc --noEmit
```

Expected: PASS.

---

### Task 3: Remove production simulation hooks

**Files:**
- Delete or shrink: `src/v2/brain/pi-brain-provider.ts`
- Modify: `src/v2/server/runtime-server-lifecycle.ts`
- Modify: `src/v2/agent-runner/cli.ts`
- Modify: `src/v2/agent-runner/task-runner.ts`
- Modify: `web/lib/rpc-manager.ts`
- Modify: `web/lib/workflow/session-message.ts`
- Modify: `web/lib/session-reader.ts`
- Test: `tests/v2/container-runner.test.ts`
- Test: `tests/unit/workflow-session-persistence.test.ts`
- Reclassify or delete: `tests/e2e-postgres/cases/10-managed-brain-crash-wake.test.ts`
- Reclassify or delete: `tests/e2e-postgres/cases/26-abnormal-context-session-memory-recovery.test.ts`
- Reclassify or delete: `tests/e2e-postgres/cases/30-runtime-dynamic-repair-node-generation.test.ts`

**Interfaces:**
- Consumes: real Tork attempt/checkpoint/callback state and canonical workflow custom entries.
- Produces: no fabricated Brain state, artifact mutation hook, or assistant/model/usage message.

- [x] **Step 1: Change tests to reject production fault configuration and to expect only a custom workflow entry**

```ts
assert.throws(() => parseAgentRunnerArgs(["--runtime-fault", "{}"], {}), /unknown option|unsupported/);
assert.equal(entries.some((entry) => entry.type === "message" && entry.message.role === "assistant"), false);
```

- [x] **Step 2: Run focused tests and verify RED**

```bash
node --test --import tsx tests/v2/container-runner.test.ts
node --test --import tsx tests/unit/workflow-session-persistence.test.ts
```

- [x] **Step 3: Delete runtime fault input, mutation, event, and recursive field-removal code**

Remove `TaskRunnerRuntimeFault`, `parseRuntimeFault`, `activeRuntimeFault`, `applyRuntimeFault`, `removeFieldsDeep`, `SOUTHSTAR_AGENT_RUNNER_FAULT`, and their call sites.

- [x] **Step 4: Delete the fabricated workflow assistant checkpoint**

Keep only:

```ts
return { entryId };
```

after appending the canonical workflow custom message; delete the matching reader filter and checkpoint constants.

- [x] **Step 5: Remove the unimplemented Brain provider from production wiring**

Use the existing Tork attempt plus persisted checkpoint path as the only recovery mechanism. Remove advertised wake/cancel/steering capabilities that have no external implementation.

- [x] **Step 6: Run focused tests and typechecks**

```bash
node --test --import tsx tests/v2/container-runner.test.ts
node --test --import tsx tests/unit/workflow-session-persistence.test.ts
npx tsc --noEmit
npm --prefix web run build
```

Expected: PASS.

---

### Task 4: Host-attested evaluator evidence

**Files:**
- Modify: `src/v2/artifacts/evidence.ts`
- Modify: `src/v2/evaluators/requirement-evaluator-results.ts`
- Test: `tests/v2/evidence.test.ts`
- Test: `tests/v2/requirement-evaluator-results.test.ts`

**Interfaces:**
- Consumes: accepted artifact refs/blobs, runtime command executions, workspace snapshots, approval resources, and policy decisions.
- Produces: evidence marked present only when backed by a persisted host/provider record.

- [x] **Step 1: Add failing tests for worker-only claims**

```ts
assert.equal(extractEvidence({ commandsRun: ["npm test"] }, emptyHostPacket).present, false);
assert.equal(extractEvidence({ approvals: [{ approved: true }] }, emptyHostPacket).present, false);
```

- [x] **Step 2: Run tests and verify RED**

```bash
node --test --import tsx tests/v2/evidence.test.ts tests/v2/requirement-evaluator-results.test.ts
```

- [x] **Step 3: Require matching persisted evidence**

Worker claims may describe expected evidence but must not create `present: true`. Resolve command, workspace, artifact, approval, and policy evidence only from the existing persisted packet collections; unresolved kinds remain blocking.

- [x] **Step 4: Run focused tests and typecheck**

```bash
node --test --import tsx tests/v2/evidence.test.ts tests/v2/requirement-evaluator-results.test.ts
npx tsc --noEmit
```

Expected: PASS.

---

### Task 5: Remove domain and harness hardcode from Library import

**Files:**
- Delete or shrink: `src/v2/design-library/canonical-domains.ts`
- Modify: `src/v2/design-library/importers/library-llm-import-analyzer.ts`
- Modify: `src/v2/design-library/importers/library-import-candidate-schema.ts`
- Modify: `src/v2/design-library/files/library-file-parser.ts`
- Modify: `src/v2/orchestration/runtime-library-materializer.ts`
- Test: `tests/v2/library-import-drafts.test.ts`

**Interfaces:**
- Consumes: schema-backed LLM JSON and approved Library graph vocabulary.
- Produces: reviewable candidates for any domain; unsupported runtime binding becomes a blocking materialization result rather than a silent candidate drop.

- [x] **Step 1: Add a failing unknown-domain import test**

```ts
const candidates = normalizeLibraryImportCandidates([candidate({ domain: "medical" })], options);
assert.equal(candidates.length, 1);
assert.equal(candidates[0]!.domain, "medical");
```

- [x] **Step 2: Run the focused test and verify RED**

```bash
node --test --import tsx --test-name-pattern="unknown domain" tests/v2/library-import-drafts.test.ts
```

- [x] **Step 3: Delete catalog-based silent filtering**

Preserve a non-empty candidate domain as data. Validate graph approval and executable tool binding at their existing graph/materialization boundaries; do not silently `continue`.

- [x] **Step 4: Narrow `LibraryImportLlmProvider` to the real production return shape**

```ts
export type LibraryImportLlmProvider = (input: LibraryImportLlmInput) => Promise<string>;
```

Delete object/session-id unwrapping until a real production provider returns a typed session envelope. Update test providers to return `JSON.stringify(value)`.

- [x] **Step 5: Run Library tests and typecheck**

```bash
node --test --import tsx tests/v2/library-import-drafts.test.ts
npx tsc --noEmit
```

Expected: PASS.

---

### Task 6: Remove obsolete current-runtime contracts

**Files:**
- Modify: `src/v2/orchestration/run-goal-service.ts`
- Modify: `src/v2/ui-api/postgres-run-api.ts`
- Modify: `src/v2/orchestration/goal-design.ts`
- Modify: `src/v2/manifests/types.ts`
- Modify: `src/v2/orchestration/runtime-library-materializer.ts`
- Shrink: `src/v2/artifacts/validator-results.ts`
- Update affected tests under `tests/v2/` and `tests/e2e-postgres/`.

**Interfaces:**
- Consumes: confirmed Goal Design package, TaskEnvelope V2, `skill_spec.body`, explicit semantic tags.
- Produces: one current v2 contract with no compatibility aliases.

- [x] **Step 1: Remove production `fixedGoalInterpreter` and direct `compositionPlan` request injection**

Planner creation reads the frozen Goal Contract directly from the Goal Design package. Tests that need composition call the compiler/store seam rather than a production request alternate path.

- [x] **Step 2: Remove `per-slice-runs` and `task-envelope-v1`**

```ts
type CompositionMode = "single-run";
type HarnessDefinition = { inputProtocol: "task-envelope-v2"; /* existing fields */ };
```

- [x] **Step 3: Remove `skill_definition`, `state.instructions`, and optional semantic-tag compatibility**

Require the current `skill_spec.body` and current Goal Contract fields; incomplete persisted data fails closed.

- [x] **Step 4: Shrink validator results to its only production caller**

Keep `evidenceValidatorResult`; delete uncalled schema/policy validators and implementation/verification-report regex helpers.

- [x] **Step 5: Run affected tests and typecheck**

```bash
npx tsc --noEmit
npm run test:v2
```

Expected: PASS with Postgres available.

---

### Task 7: Honest verification surface and web build

**Files:**
- Modify: `web/components/ChatWindow.tsx`
- Reuse: `web/lib/workflow/v2-api.ts`
- Modify: `package.json`
- Delete or rename: `tests/e2e-postgres/postgres-real-matrix-static.test.ts`
- Modify: `tests/e2e-postgres/index.test.ts`

**Interfaces:**
- Consumes: one decoded runtime API envelope and explicitly selected real E2E cases.
- Produces: a buildable UI and test commands whose names match their evidence level.

- [x] **Step 1: Add/reuse one envelope decoder and remove the ad hoc union in ChatWindow**

```ts
const orchestration = await getPlannerDraftOrchestration(session.id, controller.signal);
```

The transport adapter owns envelope decoding; the component receives `PlannerDraftOrchestrationView | null`.

- [x] **Step 2: Run web build**

```bash
npm --prefix web run build
```

Expected: PASS.

- [x] **Step 3: Remove the static source aggregate**

Delete the source-only E2E manifest suite and its package script. Real cases remain individually explicit; no source-text aggregate is presented as runtime evidence.

- [x] **Step 4: Run verification**

```bash
npx tsc --noEmit
npm --prefix web run build
git diff --check
```

Expected: PASS.

---

### Task 8: Real Goal → Outcome proof

**Files:**
- Test: `tests/e2e-browser/33-southstar-chat-goal-outcome-browser.test.ts`
- Evidence: `artifacts/case33-southstar-chat/`

**Interfaces:**
- Consumes: running Postgres/Tork/runtime/web/Pi services and an operator-driven workflow.
- Produces: one traceable run covering Requirement → Library → Slice → Compose → Validate → Create Run → Execute → evaluator → persisted Goal Outcome.

- [ ] **Step 1: Restart and verify the real stack**

```bash
npm run southstar:stop
WATCHPACK_POLLING=true npm run southstar:start
npm run southstar:status
```

- [ ] **Step 2: Re-run the failed segment first**

Exercise Requirements/UI contract readiness and verify the read model enables confirmation after persisted contract confirmation.

- [ ] **Step 3: Run fresh case33 head-to-tail**

```bash
SOUTHSTAR_TEST_ADMIN_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:55432/postgres \
COPILOT_GITHUB_TOKEN="$(gh auth token)" \
npm run test:e2e:browser:33
```

Expected: one run reaches terminal `completed` with accepted artifacts, evaluator results, callbacks, history, sessions, and a satisfied persisted Goal Outcome.

---

### Task 9: Remove tests for deleted contracts

**Files:**
- Delete: `tests/v2/brain-provider.test.ts`
- Delete: `tests/v2/hand-provider.test.ts`
- Delete: `tests/v2/managed-docs-static.test.ts`
- Delete: `tests/e2e-postgres/postgres-suite-manifest.test.ts`
- Modify: `tests/v2/index.test.ts`
- Modify: `tests/index.test.ts`
- Modify: `tests/e2e-postgres/index.test.ts`
- Modify: `package.json`
- Modify: `tests/e2e-postgres/README.md`

These tests assert retired provider, documentation, or source-manifest contracts. They must not be kept as gates that force production code to preserve old interfaces or inject test-only values. Retain behavior tests for the current scheduler, Tork adapter, callbacks, evaluators, and Goal → Outcome lifecycle.

- [x] **Step 1: Remove obsolete test entry points and script**
- [x] **Step 2: Confirm no production caller requires the removed test-only contracts**
- [x] **Step 3: Run the remaining v2 suite, typecheck, web build, and diff check**
