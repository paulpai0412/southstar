# Southstar Domain-Neutral Task Result And Observation Contract Design

**Date:** 2026-07-28

**Status:** Implementation basis

**Decision:** LLM 只提交 schema-bound domain values 與 criterion decisions；ArtifactRef、ObservationRef、執行狀態、lineage、hash、timestamp 與 acceptance 一律由 Host 產生

**First regression proof:** Case 33 bookkeeping web app

**Cross-domain proof:** Case 32 article workflow

## 1. 摘要

Southstar 現在最大的執行問題不是 prompt 不夠詳細，而是同一份 task result 同時混合三種不同信任來源：

1. LLM 產出的 domain artifact；
2. Host 實際觀察到的 tool／workspace／approval effects；
3. evaluator 對 frozen Criterion 做出的 decision。

目前 `src/v2/harness/pi-sdk-harness.ts` 只把 JSON Schema 印在 prompt，最終仍由 `parseHarnessResult()` 解析任意 assistant JSON；`src/v2/agent-runner/root-session.ts` 再手寫一份欄位檢查；`src/v2/evaluators/requirement-evaluator-results.ts` 與 `src/v2/artifacts/evidence.ts` 又用另一套固定 evidence kind 規則判定 acceptance。三套規則不是同一個 executable contract，所以只要換 artifact、evaluator 或 domain，就會出現：

- LLM 少一個欄位；
- collector 自報的 evidence 無法成為 Host evidence；
- verifier 被要求重跑 collector 已做過的 browser command；
- browser-specific 分支被逐步補進通用 runtime；
- repair loop 只知道缺字串欄位，不知道真正缺的是 contract、owner、Host observation 或 lineage。

本設計把資料流收斂為一個 frozen `TaskResultContract`、一個 Host observation protocol，以及一個 result acceptance seam。它不新增第二套 workflow engine、Library、scheduler、UI 或 persistence model。

## 2. 現況根因

### 2.1 Library Artifact Contract 不是 executable schema

`src/v2/design-library/runtime-types.ts` 的 `ArtifactContract` 同時保存：

- `requiredFields`
- `evidenceFields`
- `validationRules`
- `evidenceKinds`
- `schemaRef`

但 `schemaRef` 只是名稱，沒有對應可執行 schema；其他欄位則由多個 parser、prompt builder 與 validator 各自解讀。這些欄位形成平行 truth。

### 2.2 Pi harness 的 schema 只是 prompt

`runnerOutputContractDirective()` 與 `outputSchemaForEnvelope()` 會產生 schema 文字，但 `createDefaultPiSdkSession()` 沒有註冊 result tool，`parseHarnessResult()` 仍接受 raw assistant JSON。

相反地，`src/v2/planner/pi-planner.ts` 已有 `createStructuredOutputTool()`：它把 JSON Schema 交給 Pi custom tool，並以 tool arguments 作為結構化結果。執行 runtime 應重用同一模式。

### 2.3 Host observation 被塞回 LLM artifact

Pi harness 目前只觀察 `bash`，然後把 `runtimeCommandExecutions` 與 `commandsRun` 塞回 LLM artifact。這使 artifact 同時包含 LLM claims 與 Host claims，而且 HTTP harness 只能靠禁止特定欄位來避免偽造。

### 2.4 Producer／collector／verifier ownership 由 runtime 推測

`browserEvidenceExecutionOwner()` 與 `hasUpstreamBrowserEvidenceOwner()` 依：

- task id 是否位於 `evidenceTaskIds`；
- evidence kind 是否為 `url` 或 `screenshot`；
- evaluator `verificationMode` 是否為 `browser_interaction`；
- 是否找得到其他 evidence task；

來推測誰應執行 browser。這是 software/browser-specific runtime branching，也包含「找不到 collector 就讓 verifier 執行」的隱性 fallback。

### 2.5 Completion evidence 有兩套互不相容的驗證

`root-session.ts` 驗證 LLM 回傳的 `evidenceRecords` 與 `criteriaResults`；callback 之後再由 `buildEvidencePacket()`、`loadHostAttestedEvidencePg()` 與 `evaluateEntry()` 驗證 Host evidence。前者通過不代表後者可以接受。

Case 33 的實際失敗正是：

- collector 真實執行 browser 與 tests；
- verifier LLM 回傳 `passed` 與 evidence records；
- Host 只能找到部分 command observation；
- completion gate 因缺少完整、同 lineage 的 accepted evidence 而 fail closed。

Host 的拒絕是正確的；錯誤在上游 contract 沒有讓 LLM、tool adapter、callback 與 evaluator 共用同一份 frozen schema。

## 3. 設計目標

1. 同一套 protocol 可執行 software、article、data analysis、finance 與未來 domain。
2. LLM response 必須由真正的 structured-output tool 約束，不再解析 raw assistant JSON。
3. LLM 不得建立或宣稱 Host identity、execution outcome、lineage 或 acceptance。
4. tool、MCP、workspace、approval effects 由 Host adapter 產生 immutable ObservationRef。
5. producer、observation owner、decision owner 在 Create Run 前凍結；runtime 不推測、不接手。
6. DAG validation 在執行前證明 schema closure、capability closure、evidence closure 與 independence closure。
7. callback 只通過一個 result acceptance seam，completion gate 只讀 accepted refs 與 frozen lineage。
8. 刪除舊 contract、browser-specific ownership、manual field validator 與 compatibility fallback。
9. 不新增產品功能或平行 UI；UI 繼續使用現有 Validate → Create Run → Execute → Outcome。

## 4. 非目標

- 不建立通用 schema registry server。
- 不讓 LLM 在 runtime 新增 schema、criterion、tool 或 owner。
- 不替未安裝、未核准或未綁定的 capability 選預設工具。
- 不把 shell command string 解析成 domain semantics。
- 不因現有 E2E 需要而保留 v1 contract 或雙讀邏輯。
- 不把 worker 自報的 screenshot、test、approval 或 URL 當成 Host observation。
- 不要求 verifier 一律重跑 collector effects。

## 5. 核心不變量

### 5.1 Schema ownership

| 層級 | Owner | 可決定內容 |
|---|---|---|
| Runtime protocol | Code | lifecycle enum、verdict enum、ArtifactRef、ObservationRef、CriterionDecision 與 universal submission shape |
| Approved Library | Human-approved Library object/version | artifact payload JSON Schema、tool 可 emit 的 observation schema refs、evaluator 可接受的 artifact/observation refs、procedure instruction |
| Frozen run | Compiler + persisted Goal Design/manifest | exact binding ids、task owners、criterion ids、object/version refs、schema hashes、independence |
| Runtime values | LLM | schema 允許的 domain payload、既有 binding id、既有 criterion id、verdict、既有 evidence refs、findings |
| Runtime facts | Host | run/task/attempt ids、tool status、timestamps、hashes、ArtifactRef、ObservationRef、lineage、acceptance、metrics |

### 5.2 LLM 禁止填寫的值

LLM response schema 不包含下列欄位：

- run id、task id、attempt id、session id；
- timestamp、hash、version ref；
- ArtifactRef、ObservationRef identity；
- tool exit status、Host execution status；
- lifecycle status、accepted、completed；
- provenance、lineage、metrics；
- envelope 中不存在的 binding、criterion、artifact 或 observation ref。

### 5.3 Owner 唯一

- 每個 output binding 恰有一個 producer task。
- 每個 required observation schema 恰有明確 owner task 或 Host lifecycle owner。
- 每個 Criterion decision binding 恰有一個 evaluator task。
- `independence = independent` 時，decision owner 不得等於相關 output producer 或 observation owner。
- 缺 owner 是 invalid DAG，不是 runtime fallback。

## 6. Canonical contracts

### 6.1 JSON Schema

Library 與 frozen task contract 使用 self-contained JSON Schema object。`schemaRef` 是 immutable identity，不是 resolver URL。初版禁止外部 `$ref`；若未來需要跨 schema reuse，再以 Library versioned object 增加，不在本次預先建 registry。

Host 必須用同一個 JSON Schema validator：

```ts
export type JsonSchema = Record<string, unknown>;

export function assertJsonSchema(schema: unknown, label: string): asserts schema is JsonSchema;

export function assertJsonSchemaValue(
  schema: JsonSchema,
  value: unknown,
  label: string,
): void;
```

這是信任邊界，不能以手寫 `requiredFields` loop 代替。

### 6.2 Artifact Contract v2

```ts
export type ArtifactContract = {
  id: string;
  artifactType: string;
  schemaRef: string;
  payloadSchema: JsonSchema;
  mediaTypes: string[];
  provenanceRequirements: string[];
  libraryObjectRef: string;
  libraryVersionRef: string;
};
```

刪除：

- `requiredFields`
- `evidenceFields`
- `evidenceKinds`
- executable use of prose `validationRules`

欄位 required/type/enum/pattern/array cardinality 只存在於 `payloadSchema`。語意判讀只存在於 evaluator procedure，不再同時放在 artifact parser。

Library file bump 為：

```yaml
schemaVersion: southstar.library.artifact_contract_file.v2
schemaRef: southstar.artifact.example.v1
payloadSchema: {"type":"object","required":["items"],"properties":{"items":{"type":"array"}},"additionalProperties":false}
```

現有 v1 file 一律 invalid；不雙讀。

### 6.3 Tool Definition v2

Tool Definition 只宣告目前 runtime adapter 真正能提供的能力：

```ts
export type ToolObservationContract = {
  runtimeToolNames: string[];
  observationSchemaRefs: string[];
};
```

Library file bump 為：

```yaml
schemaVersion: southstar.library.tool_definition_file.v2
runtimeToolNames:
  - bash
observationSchemaRefs:
  - southstar.observation.tool_execution.v1
```

初版只需要一個通用、Host-owned tool execution observation。它包含實際 tool name、bounded/redacted input、bounded/redacted result、status 與 source event identity。它不把 `bash` 自動分類為 test、browser、content 或 finance。

### 6.4 Evaluator Profile v2

每個 procedure 明確宣告它可使用的 Host observation schema：

```ts
export type EvaluatorProcedureContract = {
  id: string;
  checkKind: string;
  instruction: string;
  acceptedArtifactContractRefs: string[];
  acceptedObservationSchemaRefs: string[];
};
```

`checkKind` 是 Library data，runtime 不依其值分支。`browser_interaction`、`deterministic`、`semantic_review` 只描述 assurance semantics；是否能執行取決於 frozen binding 與 capability closure。

刪除固定 `evidenceKinds` 與 `allowedEvidenceKinds`。現有 v1 evaluator file 一律 invalid；不雙讀。

### 6.5 Frozen TaskResultContract

Compiler 對每個 task 產生並凍結：

```ts
export type FrozenTaskResultContract = {
  schemaVersion: "southstar.task_result_contract.v1";
  contractHash: string;
  outputBinding?: {
    id: string;
    ownerTaskId: string;
    artifactContractRef: string;
    artifactContractVersionRef: string;
    schemaRef: string;
    payloadSchema: JsonSchema;
  };
  observationBindings: Array<{
    id: string;
    ownerTaskId: string;
    sourceToolRefs: string[];
    observationSchemaRef: string;
  }>;
  decisionBindings: Array<{
    id: string;
    ownerTaskId: string;
    requirementId: string;
    criterionId: string;
    criterionVersion: number;
    acceptedArtifactContractRefs: string[];
    acceptedObservationSchemaRefs: string[];
    independence: "independent";
  }>;
  submissionSchema: JsonSchema;
};
```

`TaskEnvelopeV2` 必須包含 `resultContract`。它是 dispatch 的 frozen truth；harness、task runner 與 callback 不再各自重建 schema。

每個 task 初版只允許零或一個 output binding。需要多個獨立 artifacts 時，composer 應拆成多個 DAG tasks；不為尚未存在的 multi-output runtime 增加另一層 aggregate artifact。

### 6.6 Universal LLM submission

LLM 最後只能呼叫 `submit_task_result`：

```ts
export type TaskResultSubmission = {
  output?: {
    bindingId: string;
    payload: Record<string, unknown>;
  };
  decisions: Array<{
    bindingId: string;
    criterionId: string;
    verdict: "passed" | "failed" | "blocked";
    evidenceRefs: string[];
    findings: string[];
  }>;
};
```

`submissionSchema` 由 frozen bindings 編譯：

- `bindingId` 與 `criterionId` 使用 exact enum；
- `payload` 直接嵌入 approved Artifact Contract `payloadSchema`；
- `decisions` 的 min/max 與 expected binding count 相同；
- universal object layer `additionalProperties: false`；
- artifact payload 的 `additionalProperties` 由 Library schema 決定。

沒有 output binding 的 task 不得提交 output；沒有 decision binding 的 task 必須提交 `decisions: []`。

### 6.7 Host Observation v1

```ts
export type HostObservationV1 = {
  schemaVersion: "southstar.host_observation.v1";
  ref: string;
  schemaRef: string;
  runId: string;
  taskId: string;
  attemptId: string;
  sourceEventRef: string;
  attestor: {
    kind: "harness" | "workspace" | "approval" | "policy" | "artifact-store";
    adapterId: string;
  };
  status: "succeeded" | "failed";
  payload: Record<string, unknown>;
  payloadHash: string;
  capturedAt: string;
};
```

Pi harness 從 `tool_execution_start`／`tool_execution_end` 事件建立 observation。LLM 看不到 identity constructor，也不能把 observation 放進 submission。

HTTP harness 不是 Host attestor。它可以執行不需要 observation binding 的 task；若 task contract 要求 Host observation，dispatch 必須在執行前 block，除非日後提供真正的 attested HTTP adapter。

### 6.8 EvidencePacket v2

保留 completion gate 已使用的 EvidencePacket seam，但 payload 改為任意 schema refs，不再固定 evidence kinds：

```ts
export type EvidencePacketV2 = {
  schemaVersion: "southstar.runtime.evidence_packet.v2";
  id: string;
  runId: string;
  evaluatorTaskId: string;
  evaluatorAttemptId: string;
  evaluatorArtifactRef: string;
  refs: Array<{
    ref: string;
    refType: "artifact" | "observation" | "approval" | "policy";
    schemaRef: string;
    sourceTaskId: string;
    status: "accepted";
  }>;
  missingSchemaRefs: string[];
  lineage: EvidencePacketLineage;
};
```

Host 只接受：

- accepted upstream ArtifactRef；
- persisted HostObservation；
- persisted approval/policy resource；
- frozen binding 允許的 exact ref；
- exact run/task/attempt/version lineage。

LLM artifact 內的 `evidenceRecords` 不再具有 acceptance 權限，並從 protocol 移除。

## 7. Producer／collector／verifier R&R

角色不是固定 node type；它是 frozen bindings 的結果。同一 task 可以同時擁有 output 與 decision binding，但 independence policy 可能禁止該組合。

| 責任 | 由誰產生 | Host 如何判定 |
|---|---|---|
| Domain artifact payload | output binding owner 的 LLM | `payloadSchema` 驗證 |
| Tool/MCP effect | observation binding owner 使用 approved capability | harness adapter 捕捉 event 並建立 ObservationRef |
| Workspace/approval/policy fact | Host lifecycle owner | persisted runtime resource |
| Criterion verdict | decision binding owner | exact criterion/binding membership 與 EvidenceRef closure |
| ArtifactRef | Host callback | payload schema、contract version、producer lineage |
| EvidencePacket | Host callback | cited refs、schema refs、lineage、independence |
| Goal outcome | completion gate | frozen blocking criteria 均有 accepted decision + EvidencePacket |

對 Case 33：

- implement task 只擁有 implementation output binding；
- collector task 擁有 bookkeeping evidence output binding 與 tool observation bindings；
- verifier task 擁有 Criterion decision bindings，讀 accepted collector ArtifactRef 與 Host observations；
- verifier 不重跑 browser，因為它沒有 observation binding；
-若 DAG 沒有 collector，compiler 必須明確把 observation binding 指派給 verifier，否則 DAG invalid。runtime 不接手。

對 article 或 data analysis：

- 相同 protocol；
- artifact payload schema、tool grants、observation schema refs 與 evaluator procedures 由 해당 approved Library objects 提供；
- runtime 不出現 `software`、`Playwright`、`browser_interaction`、agent name 或 task type 分支。

## 8. Create Run 前的 closure validation

Composition validation 必須在 `validated` 前證明：

```text
每個 task output ref
  -> 恰有一個 approved + version-pinned Artifact Contract v2
  -> payloadSchema 是有效、self-contained JSON Schema

每個 required Criterion decision
  -> 恰有一個 decision owner
  -> evaluator procedure 的 accepted artifact refs 都存在於 upstream closure
  -> accepted observation schema refs 都能由明確 upstream observation owner emit

每個 observation owner
  -> 擁有 approved + version-pinned Tool Definition v2
  -> runtimeToolNames 是 selected harness 真正支援的 tools
  -> observationSchemaRefs 覆蓋 required schema refs

每個 independent decision
  -> evaluator owner != relevant artifact producer
  -> evaluator owner != relevant observation owner
```

任何缺口產生 persisted validation issue；不得：

- 改用另一個 artifact/evaluator/tool；
- 補空 array；
- 從 task type 推測 owner；
- 讓 verifier 自動接手；
- 在 repair loop 修改 frozen schema。

## 9. 執行資料流

```mermaid
flowchart TD
  A["Approved Library v2 contracts"] --> B["Compose DAG"]
  B --> C["Validate binding and schema closure"]
  C --> D["Freeze TaskResultContract in manifest and TaskEnvelope"]
  D --> E["Pi SDK session registers submit_task_result"]
  E --> F["LLM uses approved tools"]
  F --> G["Host captures tool events as ObservationRefs"]
  E --> H["LLM calls submit_task_result"]
  H --> I["TaskResultAcceptor validates frozen schema and ref membership"]
  G --> I
  I --> J["Host persists ArtifactRef / EvidencePacket / Criterion results"]
  J --> K["Completion gate evaluates frozen blocking criteria"]
  K --> L["Persisted Goal Outcome"]
```

### 9.1 Harness

1. `createDefaultPiSdkSession()` receives the frozen submission schema.
2. It registers `submit_task_result` as a Pi custom tool.
3. Agent completion without that tool is an invalid result.
4. Plain assistant JSON is never parsed as result.
5. `tool_execution_*` events are captured generically; no command-text semantics.
6. Streaming text remains UI commentary only and never becomes result truth.

### 9.2 Bounded repair

Schema/ref failure may use the existing bounded same-task repair loop：

- Host returns exact validation paths；
- retry uses the same frozen contract hash；
- retry may change values only；
- schema、binding、owner、criterion、capability 不得改變；
- exhausted attempts return blocked/failed result。

需要改 schema 或 DAG 時必須回到 revision/compose/validate lifecycle，不是 task-local repair。

### 9.3 Callback acceptance

Callback transaction order:

1. verify callback identity/idempotency；
2. load exact persisted TaskEnvelope and frozen result contract；
3. validate and persist Host observations；
4. validate LLM submission through `TaskResultAcceptor`；
5. persist output ArtifactRef；
6. resolve cited upstream ArtifactRefs/ObservationRefs；
7. persist evaluator Criterion results and EvidencePacket v2；
8. update task/binding/workspace lifecycle；
9. run completion gate。

若任何一步失敗，後續 acceptance 不得發生。

## 10. Deep modules and seams

只新增兩個需要存在的 deep modules：

### 10.1 `src/v2/agent-runner/task-result-contract.ts`

Small interface:

```ts
compileTaskSubmissionSchema(input): JsonSchema
acceptTaskResult(input: {
  contract: FrozenTaskResultContract;
  submission: TaskResultSubmission;
  availableEvidenceRefs: AvailableEvidenceRef[];
}): AcceptedTaskResult
```

它隱藏：

- JSON Schema validation；
- exact binding membership；
- missing/duplicate decision checks；
- ref visibility；
- independence；
- normalized acceptance output。

Harness、task runner、callback 與 tests 都只能跨這個 interface。

### 10.2 `src/v2/agent-runner/host-observation.ts`

Small interface:

```ts
captureToolObservation(startEvent, endEvent, identity): HostObservationV1
validateHostObservation(contract, observation): void
```

Postgres persistence 留在既有 callback/store seam，不建立 repository interface 或第二套 store。

JSON Schema validation helper放在 `src/v2/design-library/json-schema.ts`，因為 Library import、composition compile 與 runtime acceptance 都需要同一實作。

## 11. Clean-cut migration and deletion

### 11.1 Migrate

- 40 個 `library/artifacts/*.artifact.yaml` → v2 + `payloadSchema`
- 35 個 `library/evaluators/*.evaluator.yaml` → v2 procedure observation refs
- 3 個 `library/tools/*.tool.yaml` → v2 observation schema refs
- Library import return schema、candidate normalizer、file parser、file writer、graph projection
- run Library snapshot 與 compiler
- manifest、ContextPacket、TaskEnvelope
- Pi harness、task runner、callback、completion gate、read model

### 11.2 Delete

- `requiredFields` / `evidenceFields` executable contract
- artifact/evaluator fixed `evidenceKinds`
- raw assistant JSON result parser
- `evidenceRequirementErrors()`
- LLM-owned `evidenceRecords`
- LLM-owned `commandsRun` / `testResults` 作為 Host evidence 的路徑
- `browserEvidenceExecutionOwner()`
- `hasUpstreamBrowserEvidenceOwner()`
- direct `playwright-cli` command parser與 browser-specific verifier ownership
- HTTP harness 對特定偽造欄位的黑名單；改由 contract capability fail closed
- v1 Library contract parser/normalizer/fixtures/tests
- 只保護上述舊 implementation detail 的 shallow tests

`verificationMode` 可保留在 Goal Contract/Library 作 assurance semantics，但 runtime 不依值決定工具或 owner。

## 12. 驗證策略

### 12.1 Interface tests

只保留會在新 deep interface 壞掉時失敗的最小 tests：

1. Artifact Contract v2 parser 接受 executable schema、拒絕 v1/malformed schema。
2. `compileTaskSubmissionSchema()` 產生 exact binding/criterion enums。
3. `acceptTaskResult()` 拒絕：
   - raw/missing structured result；
   - schema-invalid payload；
   - unknown/duplicate/missing decisions；
   - unknown/unavailable evidence ref；
   - independence violation。
4. Pi harness 只接受 `submit_task_result` tool event並捕捉 generic Host observations。
5. HTTP harness 對需要 Host observation 的 task 在 dispatch 前 fail closed。
6. callback persists observations before ArtifactRef/EvidencePacket acceptance。
7. completion gate 只接受 exact schema refs + lineage。

刪除測試 private helper、prompt 字串或舊 `requiredFields` loop 的 tests。

### 12.2 Real E2E

依既定 recovery 原則：

1. 先用保留的 Case 33 workspace/run evidence重跑 verifier segment，證明 collector observations 可被同 run verifier引用；
2. 再由全新 session 執行 Case 33 Goal → Requirements → Library → Slice → DAG → Validate → Create Run → Execute → Outcome；
3. Case 33 必須證明 implement tasks 沒有 browser observations、collector 有、verifier 沒有重跑且引用 accepted upstream refs；
4. 再執行 Case 32 article flow，證明 runtime 沒有 software/browser branch；
5. DB/history/resource/artifact/session/callback/goal outcome 全部可追溯。

不以 fixture、mock、fake、static token 或 generated file presence 代替上述 E2E。

## 13. Acceptance criteria

本設計完成只有在以下條件全部成立時：

- Production LLM task result 只能經 `submit_task_result`。
- Library payload validation 使用 actual JSON Schema。
- LLM response 不含 Host-owned identity、status、metrics 或 lineage。
- Host tool events 以 persisted ObservationRef 提供 downstream。
- DAG 在 execution 前證明 explicit owner 與 observation/schema closure。
- verifier 沒有 implicit browser execution fallback。
- fixed evidence-kind ownership logic與舊 contract已刪除。
- Case 33 segmented verifier rerun成功。
- fresh Case 33 full E2E Outcome satisfied。
- non-software Case 32 full E2E Outcome satisfied。
- TypeScript、focused interface tests、`npm run test:v2`、web build（若 read model/UI type受影響）與 `git diff --check`通過。

## 14. Rejected alternatives

### 14.1 再補 prompt

Prompt 無法提供 Host attestation，也無法讓三套 validator 成為同一 truth。

### 14.2 保留 raw JSON 當 fallback

這會讓 schema-bound tool 只成為提示；provider/tool 問題被掩蓋。缺 structured result 必須 fail closed。

### 14.3 在 validator 放寬 evidence

Case 33 的 Host rejection 是正確的。放寬會把 worker claims 當實證。

### 14.4 寫死 collector 使用 Playwright、verifier 禁止 Playwright

這只適用 software browser domain。正確規則是 frozen observation owner 與 capability closure；Playwright 只是某個 approved tool adapter。

### 14.5 新增 schema registry

目前只需要 Library inline schema + frozen copy/hash。Registry 是尚未出現的 reuse 問題。
