# Southstar Domain-Neutral Task Result And Observation Contract Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 以一份 frozen executable TaskResultContract 統一 LLM submission、Host observation、Artifact acceptance、Criterion decision 與 Goal outcome，移除 browser/domain hardcode、raw JSON fallback 與 v1 Library contracts。

**Architecture:** 深化既有 `Library -> composer -> compiler -> manifest -> ContextPacket -> TaskEnvelope -> Pi/Tork -> callback -> requirement evaluator -> completion gate`，不建立第二套 runtime。Approved Library v2 提供 artifact payload schema、tool observation schema refs 與 evaluator accepted refs；compiler 凍結 exact bindings；Pi custom tool 約束 LLM values；Host observation 與 callback acceptance 產生 immutable refs。

**Tech Stack:** Node.js `>=22.22.2`, TypeScript ESM, `tsx`, Node `node:test`, Postgres `southstar.runtime_resources`, existing Pi SDK custom tools, existing Tork callback, TypeBox `1.1.38` promoted from Pi's installed dependency for one shared JSON Schema validator.

## Global Constraints

- No hardcode, fake, fixture, mock, smoke, fallback, compatibility reader, synthesized field, alternate template, or test-only production path.
- Do not branch on domain, task type, agent name, `software`, `Playwright`, `browser_interaction`, or evidence kind.
- LLM may provide only schema-allowed payload values, frozen binding/criterion ids, verdicts, visible refs, and findings.
- Host alone creates identities, hashes, timestamps, execution outcomes, metrics, ArtifactRefs, ObservationRefs, lineage, acceptance, and lifecycle states.
- Existing Postgres runtime resources/history, TaskEnvelope, Tork callback, completion gate, Workflow UI and Library graph remain the only runtime/persistence/UI seams.
- v1 Artifact/Evaluator/Tool Library files become invalid after migration; do not dual-read or translate them at runtime.
- Use one shared JSON Schema validator. Do not retain `requiredFields`, `evidenceFields`, fixed `evidenceKinds`, or handwritten parallel field validation.
- Each task has at most one output binding. Composer must split independent outputs into tasks.
- Missing structured output, owner, capability, schema, observation, upstream ref, or lineage fails closed with a persisted diagnostic.
- Same-task repair may change values only and must retain the exact frozen contract hash.
- Preserve the current dirty Case 33 changes and artifact evidence. Do not commit, merge, push, stash, reset, or discard them in this task.
- Do not add UI features. Update UI/read-model types only if required by the canonical backend contract.
- Tests must target the new deep interfaces. Delete shallow tests that only protect removed implementation details.
- Real E2E order is segmented Case 33 verifier recovery, fresh Case 33 full run, then Case 32 article proof.

---

## File structure

### New deep modules

- `src/v2/design-library/json-schema.ts` — validate self-contained JSON Schema and values with one implementation.
- `src/v2/agent-runner/task-result-contract.ts` — compile universal submission schema and accept schema-bound LLM output against frozen bindings.
- `src/v2/agent-runner/host-observation.ts` — capture and validate Host-attested tool execution observations.

### Primary existing seams

- `src/v2/design-library/runtime-types.ts`
- `src/v2/design-library/files/library-file-parser.ts`
- `src/v2/design-library/files/library-file-store.ts`
- `src/v2/design-library/importers/library-import-candidate-schema.ts`
- `src/v2/design-library/importers/library-llm-import-analyzer.ts`
- `src/v2/orchestration/goal-validation-resolver.ts`
- `src/v2/orchestration/composition-validator.ts`
- `src/v2/orchestration/composition-compiler.ts`
- `src/v2/manifests/types.ts`
- `src/v2/context/types.ts`
- `src/v2/context/managed-context-assembler.ts`
- `src/v2/agent-runner/task-envelope.ts`
- `src/v2/harness/types.ts`
- `src/v2/harness/pi-sdk-harness.ts`
- `src/v2/agent-runner/task-result-contract.ts`
- `src/v2/agent-runner/host-observation.ts`
- `src/v2/agent-runner/task-runner.ts`
- `src/v2/agent-runner/cli.ts`
- `src/v2/executor/postgres-tork-callback.ts`
- `src/v2/artifacts/types.ts`
- `src/v2/artifacts/evidence.ts`
- `src/v2/evaluators/requirement-evaluator-results.ts`
- `src/v2/evaluators/completion-gate.ts`

### Contracts to migrate

- `library/artifacts/*.artifact.yaml`
- `library/evaluators/*.evaluator.yaml`
- `library/tools/*.tool.yaml`

### Focused interface tests

- `tests/v2/task-result-contract.test.ts`
- `tests/v2/host-observation.test.ts`
- `tests/v2/task-envelope-v2.test.ts`
- `tests/v2/agent-runner-cli.test.ts`

---

### Task 1: Executable Library schemas and frozen TaskResultContract

**Files:**

- Create: `src/v2/design-library/json-schema.ts`
- Create: `src/v2/agent-runner/task-result-contract.ts`
- Modify: `package.json`
- Modify: `package-lock.json`
- Modify: `src/v2/design-library/runtime-types.ts`
- Modify: `src/v2/manifests/types.ts`
- Modify: `src/v2/agent-runner/task-envelope.ts`
- Test: `tests/v2/task-result-contract.test.ts`
- Test: `tests/v2/task-envelope-v2.test.ts`
- Modify: `tests/v2/index.test.ts`

**Interfaces:**

- Produces `JsonSchema`, `assertJsonSchema()`, `assertJsonSchemaValue()`.
- Produces `FrozenTaskResultContract`, `TaskResultSubmission`, `compileTaskSubmissionSchema()`, `acceptTaskResult()`.
- `TaskEnvelopeV2.resultContract` is required.

- [ ] **Step 1: Add the failing deep-interface tests**

Cover one output-only task, one decision-only task, one verifier task with output + decisions, schema-invalid payload, unknown/duplicate/missing decision, unavailable ref, and contract-hash mismatch.

```ts
test("acceptTaskResult accepts only frozen bindings and visible refs", () => {
  const contract = contractForTest({
    outputBinding: {
      id: "output:artifact.article",
      ownerTaskId: "write",
      artifactContractRef: "artifact.article",
      artifactContractVersionRef: "artifact.article@v1",
      schemaRef: "schema.article.v1",
      payloadSchema: {
        type: "object",
        required: ["title"],
        properties: { title: { type: "string", minLength: 1 } },
        additionalProperties: false,
      },
    },
    decisionBindings: [],
  });

  assert.deepEqual(acceptTaskResult({
    contract,
    submission: {
      output: { bindingId: "output:artifact.article", payload: { title: "A" } },
      decisions: [],
    },
    availableEvidenceRefs: [],
  }).output?.payload, { title: "A" });
});

test("acceptTaskResult rejects invented evidence refs", () => {
  const contract = verifierContractForTest();
  assert.throws(() => acceptTaskResult({
    contract,
    submission: {
      decisions: [{
        bindingId: "decision:criterion-1",
        criterionId: "criterion-1",
        verdict: "passed",
        evidenceRefs: ["observation-invented"],
        findings: [],
      }],
    },
    availableEvidenceRefs: [],
  }), /unavailable evidence ref/);
});
```

- [ ] **Step 2: Run red**

Run:

```bash
npx tsx tests/v2/task-result-contract.test.ts
```

Expected: FAIL because the module/types do not exist.

- [ ] **Step 3: Promote the already-used TypeBox version and implement the two-function seams**

Add direct dependency:

```json
"typebox": "1.1.38"
```

Use its schema/value compiler; do not write a JSON Schema walker. Reject external `$ref` and non-object root schemas. `compileTaskSubmissionSchema()` embeds Library payload schema and exact enums. `acceptTaskResult()` validates once, then checks exact set/uniqueness/ref visibility.

- [ ] **Step 4: Require `TaskEnvelopeV2.resultContract` and remove prompt-derived field contracts**

The envelope renders a bounded description of output/decision bindings; it does not render a second hand-written schema.

- [ ] **Step 5: Run green**

Run:

```bash
npx tsx tests/v2/task-result-contract.test.ts
npx tsx tests/v2/task-envelope-v2.test.ts
npx tsc --noEmit
```

Expected: PASS.

---

### Task 2: Clean-cut Library v2 migration and compile-time closure

**Files:**

- Modify: `src/v2/design-library/files/library-file-parser.ts`
- Modify: `src/v2/design-library/files/library-file-store.ts`
- Modify: `src/v2/design-library/importers/library-candidate-extractor.ts`
- Modify: `src/v2/design-library/importers/library-import-candidate-schema.ts`
- Modify: `src/v2/design-library/importers/library-import-draft-store.ts`
- Modify: `src/v2/design-library/importers/library-llm-import-analyzer.ts`
- Modify: `src/v2/orchestration/goal-validation-llm-adapter.ts`
- Modify: `src/v2/orchestration/goal-validation-resolver.ts`
- Modify: `src/v2/orchestration/composition-validator.ts`
- Modify: `src/v2/orchestration/composition-compiler.ts`
- Modify: `library/artifacts/*.artifact.yaml`
- Modify: `library/evaluators/*.evaluator.yaml`
- Modify: `library/tools/*.tool.yaml`
- Test: `tests/v2/library-file-parser.test.ts`
- Test: `tests/v2/goal-validation-resolver.test.ts`
- Test: `tests/v2/workflow-composition-compiler.test.ts`

**Interfaces:**

- Artifact file v2 requires `schemaRef`, `payloadSchema`, `mediaTypes`, `provenanceRequirements`.
- Tool file v2 requires `runtimeToolNames`, `observationSchemaRefs`.
- Evaluator file v2 procedures require `acceptedArtifactContractRefs`, `acceptedObservationSchemaRefs`.
- Compiler produces one exact `FrozenTaskResultContract` per manifest task.

- [ ] **Step 1: Write failing v2 parser and closure tests**

Tests must prove:

- v1 files are rejected;
- malformed/non-self-contained payload schemas are rejected;
- evaluator-required observation schema without an explicit owner/tool emitter blocks composition;
- producer, observation owner, and evaluator independence are checked from frozen task ids, not task type;
- a finance/article task uses the same validator without domain branches.

- [ ] **Step 2: Run red**

Run:

```bash
npx tsx tests/v2/library-file-parser.test.ts
npx tsx tests/v2/goal-validation-resolver.test.ts
npx tsx tests/v2/workflow-composition-compiler.test.ts
```

Expected: FAIL on missing v2 fields and closure.

- [ ] **Step 3: Replace v1 parser/import/graph contracts**

Remove normalization of:

- `requiredFields`
- `evidenceFields`
- artifact/evaluator `evidenceKinds`
- `allowedEvidenceKinds`

The Library LLM return schema must require actual JSON Schema objects and observation schema refs. Import validation fails closed; it does not synthesize schemas from field names.

- [ ] **Step 4: Migrate every approved file**

Each Artifact Contract receives an explicit object payload schema with:

- exact required field list;
- concrete field types/cardinality where the approved contract already states them;
- `additionalProperties: false` unless the artifact intentionally permits domain extension;
- no placeholder, empty catch-all, or schema generated at runtime.

Each evaluator procedure references artifact contracts and `southstar.observation.tool_execution.v1` or an existing Host lifecycle observation schema as actually required. Each tool declares only schemas its current adapter emits.

- [ ] **Step 5: Compile and freeze TaskResultContract**

Use existing Goal Design validation bindings, coverage producer/evidence/evaluator task ids, selected tool refs, Library object versions and manifest dependencies. Do not inspect domain, task type, agent name, tool command text, or verification mode for ownership.

- [ ] **Step 6: Delete v1 fixtures/tests and run green**

Delete only tests/fixtures whose sole contract is the removed v1 shape. Update surviving interface tests to v2.

Run:

```bash
npx tsx tests/v2/library-file-parser.test.ts
npx tsx tests/v2/goal-validation-resolver.test.ts
npx tsx tests/v2/workflow-composition-compiler.test.ts
npx tsc --noEmit
```

Expected: PASS.

---

### Task 3: Mandatory structured submission and generic Host observations

**Files:**

- Create: `src/v2/agent-runner/host-observation.ts`
- Modify: `src/v2/harness/types.ts`
- Modify: `src/v2/harness/pi-sdk-harness.ts`
- Modify: `src/v2/agent-runner/task-runner.ts`
- Modify: `src/v2/agent-runner/cli.ts`
- Delete: `src/v2/evaluators/browser-cli-evidence.ts`
- Test: `tests/v2/task-result-contract.test.ts`
- Test: `tests/v2/host-observation.test.ts`
- Test: `tests/v2/agent-runner-cli.test.ts`
- Obsolete browser-result tests removed with the retired parser.

**Interfaces:**

- Pi session input carries `submissionSchema`.
- `HarnessRunResult` contains `submission` and Host-created `observations`; it does not contain LLM-created `artifact`, `commandsRun`, or metrics.
- `TaskRunResult` carries the accepted submission and observations to callback.

- [ ] **Step 1: Write failing Pi structured-output tests**

Use a test-owned in-memory Pi session event stream, not a production fake provider. Prove:

- valid `submit_task_result` tool details are accepted;
- raw assistant JSON with no tool invocation is rejected;
- tool start/end events create deterministic Host observations;
- unknown/ungranted tool observations are rejected;
- no browser/task/domain strings are consulted.

- [ ] **Step 2: Run red**

Run:

```bash
npx tsx tests/v2/task-result-contract.test.ts
npx tsx tests/v2/host-observation.test.ts
npx tsx tests/v2/agent-runner-cli.test.ts
```

Expected: FAIL because the harness still parses assistant JSON.

- [ ] **Step 3: Reuse Planner's structured tool pattern**

Move the small reusable custom-tool constructor if needed; do not duplicate two implementations. `submit_task_result` uses the frozen submission schema and terminates the agent session. Result collection accepts schema-bound tool arguments only.

Streaming assistant text remains `onDelta`; an empty assistant message is valid if the structured tool was captured.

- [ ] **Step 4: Capture generic tool observations**

Pair `tool_execution_start` and `tool_execution_end` by tool call id. Include bounded/redacted input/result and actual success/failure. Validate the tool name and emitted observation schema against the frozen task contract.

Do not parse command text, infer tests, inspect Playwright syntax, or merge Host values into LLM payload.

- [ ] **Step 5: Remove manual/browser result validation**

Delete:

- `parseHarnessResult()` raw JSON path;
- `runnerOutputContractDirective()` field-by-field schema prose;
- `outputSchemaForEnvelope()` duplicate schema;
- `evidenceRequirementErrors()`;
- browser ownership and direct command parser;
- shallow tests protecting those helpers.

Task-local repair uses `acceptTaskResult()` validation paths.

- [ ] **Step 6: Make HTTP harness capability-safe**

HTTP harness result must use `TaskResultSubmission` and cannot submit Host observations. Dispatch blocks any HTTP task whose frozen contract has observation bindings unless a real attested adapter is configured.

- [ ] **Step 7: Run green**

Run:

```bash
npx tsx tests/v2/task-result-contract.test.ts
npx tsx tests/v2/host-observation.test.ts
npx tsx tests/v2/agent-runner-cli.test.ts
npx tsc --noEmit
```

Expected: PASS.

---

### Task 4: Persist observations and accept decisions through one callback seam

**Files:**

- Modify: `src/v2/context/types.ts`
- Modify: `src/v2/context/managed-context-assembler.ts`
- Modify: `src/v2/ui-api/postgres-task-envelope.ts`
- Modify: `src/v2/executor/postgres-tork-callback.ts`
- Modify: `src/v2/artifacts/types.ts`
- Modify: `src/v2/artifacts/evidence.ts`
- Modify: `src/v2/artifacts/artifact-ref-store.ts`
- Modify: `src/v2/evaluators/requirement-evaluator-results.ts`
- Modify: `src/v2/evaluators/completion-gate.ts`
- Modify: `src/v2/read-models/workflow-ui.ts` only if canonical projection types require it
- Test: `tests/v2/host-observation.test.ts`

**Interfaces:**

- Runtime resource `host_observation` stores `HostObservationV1`.
- `ContextPacket.priorObservations` supplies accepted upstream observations to a decision owner.
- EvidencePacket v2 stores accepted refs + schema refs + exact lineage.
- Completion gate reads accepted Criterion decisions and EvidencePacket v2 only.

- [ ] **Step 1: Write failing callback transaction tests**

Prove:

- observation resources are persisted before output/evaluator acceptance;
- callback rejects observation identity/tool/schema not in the frozen envelope;
- verifier can cite only accepted upstream ArtifactRefs/ObservationRefs visible through dependencies;
- worker-authored evidence records/commands/tests/approval claims do not satisfy acceptance;
- missing required observation schema blocks Criterion pass;
- exact lineage reaches completion gate.

- [ ] **Step 2: Run red**

Run:

```bash
npx tsx tests/v2/host-observation.test.ts
```

Expected: FAIL on missing observation persistence/ref closure.

- [ ] **Step 3: Persist Host observations in the existing transaction**

Load the exact persisted TaskEnvelope, validate contract hash and observation bindings, then upsert immutable `host_observation` resources. Idempotency key is the Host observation ref.

Do not accept observations from `submission`, artifact payload or HTTP harness.

- [ ] **Step 4: Build prior observation context**

For a runnable task, load only observations produced by accepted upstream dependency tasks and Host lifecycle resources explicitly allowed by its decision bindings. Render bounded payload/ref/schema/lineage blocks.

- [ ] **Step 5: Replace evidence-kind packet with EvidencePacket v2**

Remove fixed `EVIDENCE_KINDS`, `evidenceByKind()` and worker-claim extraction. Build packet completeness from exact required schema refs and resolved persisted refs. Keep the existing lineage checks and make them schema-ref based.

- [ ] **Step 6: Route callback through `acceptTaskResult()`**

Persist:

- output ArtifactRef from accepted output binding payload;
- Requirement evaluator results from accepted decisions;
- EvidencePacket v2 from cited refs.

No task completes from LLM `passed` text, generic `ok`, or artifact field presence.

- [ ] **Step 7: Run green**

Run:

```bash
npx tsx tests/v2/host-observation.test.ts
npx tsc --noEmit
```

Expected: PASS.

---

### Task 5: Delete obsolete paths and verify the canonical flow

**Files:**

- Modify or delete every remaining production/test reference found by the exact scans below.
- Update: `AGENTS.md` only if the new invariant is not already covered.

**Interfaces:**

- No new interface; this task proves the old one is gone.

- [x] **Step 1: Scan for removed contracts**

Run:

```bash
rg -n '\brequiredFields\b|\bevidenceFields\b|\bevidenceKinds\b|allowedEvidenceKinds|evidenceRecords|runtimeCommandExecutions|browserEvidenceExecutionOwner|hasUpstreamBrowserEvidenceOwner|parseHarnessResult' src/v2 library tests/v2
```

Expected: no production hits; only deliberate migration assertions may remain in tests.

- [x] **Step 2: Scan for forbidden runtime branching**

Run:

```bash
rg -n 'Playwright|playwright-cli|browser_interaction|domain ===|task\.type ===|agentProfile\.id ===' src/v2/agent-runner src/v2/harness src/v2/evaluators src/v2/executor
```

Expected: no ownership/capability/result branching. Assurance labels may remain as data/type values outside execution branching.

- [x] **Step 3: Run focused and v2 gates**

Run:

```bash
npx tsc --noEmit
npm run test:v2
npm --prefix web run build
git diff --check
```

Expected: PASS.

- [ ] **Step 4: Rerun the failed Case 33 verifier segment**

Use the preserved real workspace and run evidence if the isolated DB/run still exists. Otherwise start the real services and reconstruct only the failed collector → verifier segment through canonical routes; do not seed fake artifacts or bypass callback.

Verify persisted:

- collector accepted ArtifactRef;
- collector Host observations;
- verifier has no new browser/tool observation unless explicitly bound;
- verifier decisions cite exact upstream refs;
- blocking criteria pass with EvidencePacket v2.

- [ ] **Step 5: Run fresh Case 33 head-to-tail**

Run:

```bash
npm run test:e2e:browser:33
```

Expected: one fresh bookkeeping run reaches persisted `goal_outcome.status = satisfied`, with every stage gated in the visible UI and DB/history/resource/artifact/session/callback lineage.

- [ ] **Step 6: Run Case 32 cross-domain proof**

Run:

```bash
npm run test:e2e:browser:32
```

Expected: article Goal → Outcome succeeds through the same result/observation/decision contract with no software/browser ownership branch.

- [ ] **Step 7: Final verification**

Run:

```bash
npx tsc --noEmit
npm run test:v2
npm --prefix web run build
git diff --check
git status --short
```

Expected: all checks pass; status contains only intentional design/implementation/E2E artifact changes plus the preserved pre-existing Case 33 baseline.
