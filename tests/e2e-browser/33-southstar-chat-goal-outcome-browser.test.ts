import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { chromium, type Browser, type Locator, type Page } from "playwright";
import type { SouthstarWorkflowManifest } from "../../src/v2/manifests/types.ts";
import { getResourceByKeyPg } from "../../src/v2/stores/postgres-runtime-store.ts";
import {
  createInitializedRealPostgresE2E,
  createRealRuntimeServer,
  probeRealPostgresTorkPi,
  startIsolatedRealTork,
  waitForPostgresRunStatus,
} from "../e2e-postgres/postgres-real-harness.ts";

const ROOT = resolve(import.meta.dirname, "../..");
const LIBRARY_ROOT = resolve(ROOT, "library");
const BOOKKEEPING_GOAL = "Build the smallest useful local bookkeeping web app in this workspace. Use a single local user, USD currency, ISO dates, no authentication, and no external services or network integrations. Keep the confirmed requirement list concise: produce exactly two blocking requirements (R1 create, list, edit, and delete income or expense transactions with date, description, and positive amount, persisted in the ledger; R2 display total income, total expense, and balance derived from that ledger, and preserve the same records and summaries after browser refresh and application restart). Do not split these into extra cosmetic or infrastructure requirements. Model the R1 and R2 implementation slices as independent where possible so they can run in parallel over the shared local workspace; each verify slice should depend only on its own implementation. Each requirement must be verifiable with automated tests and a browser-accessible local UI. The product must produce bookkeeping-specific webapp outcome evidence covering startup URL, transaction CRUD, summary reconciliation, and persistence continuity; generic repository implementation or verification reports do not represent that product outcome. Implementation nodes own source changes and bounded deterministic tests only. Evidence nodes own browser commands, startup URL, refresh/restart checks, and screenshots; verify nodes consume only accepted upstream evidence and never rerun browser commands. Every command must have a bounded timeout and must clean up any child process before returning.";
const RUNTIME_BINDING_KEYS = [
  "SOUTHSTAR_AGENT_PROVIDERS",
  "SOUTHSTAR_AGENT_MODELS",
  "SOUTHSTAR_AGENT_HARNESSES",
  "SOUTHSTAR_EXECUTION_ENGINES",
  "SOUTHSTAR_AGENT_IMAGES",
] as const;
type RuntimeBindings = Record<(typeof RUNTIME_BINDING_KEYS)[number], string>;

export type ChatGoalOutcomeE2EOptions = {
  testName: string;
  logLabel: string;
  goal: string;
  artifactDirectory: string;
  materializationPrefix: string;
  workspacePrefix: string;
  workspaceReadme: string;
  assertWorkspace: (root: string, workspaceFiles: readonly string[]) => Promise<void>;
  assertRecovery?: (db: Awaited<ReturnType<typeof createInitializedRealPostgresE2E>>["db"], runId: string) => Promise<void>;
};

const BOOKKEEPING_E2E_OPTIONS: ChatGoalOutcomeE2EOptions = {
  testName: "33 Chat /southstar executes a real bookkeeping webapp Goal-to-Outcome workflow",
  logLabel: "case33-chat",
  goal: BOOKKEEPING_GOAL,
  artifactDirectory: "case33-southstar-chat",
  materializationPrefix: "case33-chat-materialization-",
  workspacePrefix: "southstar-chat-e2e-workspace-",
  workspaceReadme: "# Southstar Chat E2E workspace\n",
  assertWorkspace: assertBookkeepingWorkspace,
};

export async function runChatGoalOutcomeE2E(options: ChatGoalOutcomeE2EOptions): Promise<void> {
  const plannerTimeout = process.env.SOUTHSTAR_PI_PLANNER_TIMEOUT_MS?.trim();
  if (!plannerTimeout) throw new Error("SOUTHSTAR_PI_PLANNER_TIMEOUT_MS must be provided for the real Pi E2E");
  const runtimeBindings = requiredRuntimeBindings();
  const startedAt = Date.now();
  const checkpoint = (message: string) => console.info(`[${options.logLabel} +${Math.round((Date.now() - startedAt) / 1000)}s] ${message}`);
  const env = await createInitializedRealPostgresE2E();
  const libraryFilesBefore = new Set(await listWorkspaceFiles(LIBRARY_ROOT));
  const workspace = await prepareWorkspace(options.workspacePrefix, options.workspaceReadme);
  const materializationRoot = await mkdtemp(`/tmp/${options.materializationPrefix}`);
  const snapshotRoot = join(ROOT, "artifacts", options.artifactDirectory);
  let tork: Awaited<ReturnType<typeof startIsolatedRealTork>> | undefined;
  let runtime: Awaited<ReturnType<typeof createRealRuntimeServer>> | undefined;
  let web: RunningWebApp | undefined;
  let browser: Browser | undefined;
  let passed = false;

  await rm(snapshotRoot, { recursive: true, force: true });
  await mkdir(snapshotRoot, { recursive: true });

  try {
    execFileSync("npm", ["--prefix", "web", "run", "build"], { cwd: ROOT, stdio: "pipe" });
    checkpoint("production web build passed");
    checkpoint(`workspace=${workspace}`);
    tork = await startIsolatedRealTork({
      postgresAdminUrl: env.adminUrl,
      materializationRoot,
      workspace,
      piPlannerEndpoint: process.env.PI_PLANNER_ENDPOINT,
      piHarnessEndpoint: process.env.PI_HARNESS_ENDPOINT,
      callbackHost: process.env.SOUTHSTAR_CALLBACK_HOST,
    });
    await probeRealPostgresTorkPi(tork.infra);
    checkpoint(`real Postgres/Tork/Pi probes passed; tork=${tork.baseUrl}`);

    runtime = await createRealRuntimeServer({
      db: env.db,
      infra: tork.infra,
      runRoot: materializationRoot,
      libraryRoot: resolve(ROOT, "library"),
    });
    web = await startWebApp(runtime.url);
    checkpoint(`runtime=${runtime.url} web=${web.url}`);

    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    page.on("dialog", (dialog) => {
      void dialog.accept();
    });
    page.on("console", (message) => {
      if (message.type() === "error") console.info(`[${options.logLabel}-browser:${message.type()}] ${message.text()}`);
    });
    page.on("pageerror", (error) => console.info(`[${options.logLabel}-browser:pageerror] ${error.message}`));

    await page.goto(web.url, { waitUntil: "domcontentloaded" });
    await page.getByTestId("chat-mode-panel").waitFor({ state: "visible", timeout: 60_000 });
    await chooseChatCwd(page, workspace);
    await selectChatRuntimeModel(page, runtimeBindings);
    await captureSnapshot(page, snapshotRoot, "01-chat-workspace-selected");

    const input = page.getByTestId("chat-mode-panel").locator("textarea").last();
    await input.waitFor({ state: "visible", timeout: 30_000 });
    await input.fill("/south");
    const southstarCommand = page.getByTestId("chat-mode-panel").getByRole("button").filter({ hasText: "/southstar" }).first();
    await southstarCommand.waitFor({ state: "visible", timeout: 60_000 });
    assert.match(await southstarCommand.innerText(), /Goal|Requirements|Library|Slice|DAG|Executor/i);
    await captureSnapshot(page, snapshotRoot, "02-southstar-slash-discovered");
    checkpoint("bundled /southstar discovered from a consumer workspace without .pi resources");

    await southstarCommand.click();
    assert.match(await input.inputValue(), /^\/southstar\s/);
    await input.fill(`/southstar ${options.goal}`);
    await page.getByTestId("chat-mode-panel").getByRole("button", { name: "Send", exact: true }).click();
    checkpoint("submitted /southstar goal through Chat input");

    await waitForOpenSouthstarBox(page, "Southstar · Requirements", 20 * 60 * 1000);
    await captureSnapshot(page, snapshotRoot, "03-requirements-message-box");
    checkpoint("requirements structured message box rendered open");

    await assertNoRequirementClarifications(page, snapshotRoot);

    const requirements = page.getByTestId("goal-requirements-block").last();
    const requirementItems = requirements.locator('[data-testid^="goal-requirement-item-"]');
    const requirementItemCount = await requirementItems.count();
    assert.ok(requirementItemCount > 0, "Requirements UI must render reviewable requirement items");
    let reviewedRequirementCount = 0;
    for (let requirementIndex = 0; requirementIndex < requirementItemCount; requirementIndex += 1) {
      await requirementItems.nth(requirementIndex).click();
      const editor = page.getByTestId("sidecar-shell").getByTestId("goal-requirement-editor");
      await editor.waitFor({ state: "visible", timeout: 30_000 });
      await editor.getByText(new RegExp(`^R${requirementIndex + 1}\\s·`)).waitFor({ state: "visible", timeout: 30_000 });

      const contractButtons = editor.getByTestId("goal-requirement-open-ui-contract");
      const contractCount = await contractButtons.count();
      if (contractCount === 0) {
        assert.match(await editor.innerText(), /No visual contract is linked/);
        checkpoint(`Requirement R${requirementIndex + 1} has no generated visual contract; continued without inventing one`);
      }
      for (let contractIndex = 0; contractIndex < contractCount; contractIndex += 1) {
        if (contractIndex > 0) {
          await requirementItems.nth(requirementIndex).click();
          await editor.waitFor({ state: "visible", timeout: 30_000 });
          await editor.getByText(new RegExp(`^R${requirementIndex + 1}\\s·`)).waitFor({ state: "visible", timeout: 30_000 });
        }
        await editor.getByTestId("goal-requirement-open-ui-contract").nth(contractIndex).click();
        const viewer = page.getByTestId("ui-interaction-contract-viewer");
        await viewer.waitFor({ state: "visible", timeout: 30_000 });
        const confirmVisualContract = viewer.getByTestId("ui-contract-confirm");
        checkpoint(`opened visual contract R${requirementIndex + 1} #${contractIndex + 1}; confirm button count=${await confirmVisualContract.count()}`);
        if (await confirmVisualContract.count() === 0) continue;
        const visualContractResponse = page.waitForResponse((response) => (
          response.url().includes("/ui-contracts/") && response.request().method() === "PATCH"
        ), { timeout: 2 * 60 * 1000 });
        await confirmVisualContract.click();
        const patchResponse = await visualContractResponse;
        assert.equal(patchResponse.status(), 200);
        const patchBody = await patchResponse.text();
        const patchResult = JSON.parse(patchBody) as { result?: { confirmable?: boolean; validationIssues?: Array<{ code?: string; path?: string; message?: string }>; uiInteractionContracts?: Array<{ id?: string; status?: string; revision?: number }> } };
        const patchIssues = Array.isArray(patchResult.result?.validationIssues)
          ? patchResult.result.validationIssues.map((issue) => `${issue.code ?? "issue"}@${issue.path ?? "?"}`).join(",")
          : "?";
        const patchContracts = Array.isArray(patchResult.result?.uiInteractionContracts)
          ? patchResult.result.uiInteractionContracts.map((contract) => `${contract.id ?? "?"}:${contract.status ?? "?"}:r${contract.revision ?? "?"}`).join(",")
          : "?";
        checkpoint(`visual contract R${requirementIndex + 1} #${contractIndex + 1} PATCH ${patchResponse.status()} confirmable=${String(patchResult.result?.confirmable)} issues=${patchIssues || "none"} contracts=${patchContracts}`);
        await confirmVisualContract.waitFor({ state: "detached", timeout: 30_000 });
        await page.waitForTimeout(500);
        checkpoint(`requirements projection after R${requirementIndex + 1} #${contractIndex + 1}: readiness=${await requirements.getByTestId("goal-requirements-readiness-summary").innerText()} confirmDisabled=${await requirements.getByTestId("goal-requirements-confirm").isDisabled().catch(() => true)} needsConfirmation=${await requirements.getByText("Needs confirmation", { exact: true }).count()}`);
      }
      reviewedRequirementCount += 1;
    }
    assert.equal(reviewedRequirementCount, requirementItemCount, "Every requirement item must be opened and reviewed in the Browser UI");
    await page.getByTestId("sidecar-shell").getByRole("button", { name: "Hide sidecar" }).click().catch(() => undefined);
    await captureSnapshot(page, snapshotRoot, "03a-requirements-items-reviewed");
    checkpoint(`reviewed every Requirement item through the visible Browser UI: ${reviewedRequirementCount}/${requirementItemCount}`);

    const confirmRequirements = requirements.getByTestId("goal-requirements-confirm");
    await confirmRequirements.waitFor({ state: "visible", timeout: 30_000 });
    await page.waitForFunction(() => {
      const button = document.querySelector('[data-testid="goal-requirements-confirm"]');
      return button instanceof HTMLButtonElement && !button.disabled;
    }, undefined, { timeout: 30_000 });
    const requirementConfirmation = page.waitForResponse((response) => (
      response.url().includes("/confirm-requirements") && response.request().method() === "POST"
    ), { timeout: 20 * 60 * 1000 });
    await confirmRequirements.click();
    const requirementResponse = await requirementConfirmation;
    await assertResponseOk(requirementResponse, "Requirements confirmation");
    await captureSnapshot(page, snapshotRoot, "03b-requirements-confirmed");
    checkpoint("confirmed Requirements through the visible Browser UI button");

    const approvedLibraryDraftIds = new Set<string>();
    const initial = await waitForSliceOrNewLibraryDraft(page, approvedLibraryDraftIds, 20 * 60 * 1000, requirements);
    let sliceReady = initial.kind === "slice";
    if (initial.kind === "library") {
      let pendingLibraryDraftId = initial.draftId;
      for (let approvalRound = 1; approvalRound <= 6; approvalRound += 1) {
        const pendingCandidateBlock = page.locator(`[data-testid="library-import-candidates"][data-draft-id="${pendingLibraryDraftId}"]`);
        assert.ok(await pendingCandidateBlock.locator('input[type="checkbox"]').count() > 0, "Library review must render selectable candidates");
        await captureSnapshot(page, snapshotRoot, approvalRound === 1 ? "04-library-candidates-message-box" : `04b-library-candidates-round-${approvalRound}`);
        checkpoint(`Library candidates rendered for explicit import consent: ${pendingLibraryDraftId}`);
        approvedLibraryDraftIds.add(pendingLibraryDraftId);
        await installLibraryCandidates(page, pendingCandidateBlock, pendingLibraryDraftId);
        checkpoint(`installed every selected Library candidate in import round ${approvalRound}: ${pendingLibraryDraftId}`);

        const next = await waitForSliceOrNewLibraryDraft(page, approvedLibraryDraftIds, 20 * 60 * 1000);
        if (next.kind === "slice") {
          sliceReady = true;
          break;
        }
        await waitForAgentIdle(page, 5 * 60 * 1000);
        pendingLibraryDraftId = next.draftId;
      }
    }
    assert.equal(sliceReady, true, "Library coverage did not converge to a Slice after six explicit approval rounds");

    await page.getByTestId("goal-slice-plan-block").last().waitFor({ state: "visible", timeout: 20 * 60 * 1000 });
    await page.locator('[data-testid^="goal-slice-plan-item-"]').last().waitFor({ state: "visible", timeout: 20 * 60 * 1000 });
    await captureSnapshot(page, snapshotRoot, "05-slice-plan-message-box");
    checkpoint("non-empty slice plan structured message box rendered open");
    await waitForAgentIdle(page, 5 * 60 * 1000);
    checkpoint("Slice plan stream settled and the visible Compose DAG action became eligible");

    const composeDag = page.getByTestId("goal-design-confirm-compose").last();
    await composeDag.waitFor({ state: "visible", timeout: 30_000 });
    const composeResponsePromise = page.waitForResponse((response) => (
      response.url().includes("/api/workflow/planner-drafts/")
      && response.url().endsWith("/confirm-goal-design/stream")
      && response.request().method() === "POST"
    ), { timeout: 20 * 60 * 1000 });
    await composeDag.click();
    const composeResponse = await composeResponsePromise;
    await assertResponseOk(composeResponse, "DAG composition");
    checkpoint("confirmed the Slice plan through the visible Compose DAG button");

    const compositionProgress = page.getByTestId("workflow-live-progress");
    await page.waitForFunction(() => {
      const progress = document.querySelector('[data-testid="workflow-live-progress"]');
      const body = document.body.innerText;
      return Boolean(progress?.textContent?.trim()) || /Goal design confirmation failed:/.test(body);
    }, undefined, { timeout: 5 * 60 * 1000 });
    const confirmationFailure = page.getByText(/Goal design confirmation failed:/).last();
    if (await confirmationFailure.count() > 0) {
      throw new Error(`DAG composition failed: ${(await confirmationFailure.innerText()).trim()}`);
    }
    assert.ok((await compositionProgress.innerText()).trim().length > 0, "DAG composition must expose non-empty live progress");
    await captureSnapshot(page, snapshotRoot, "05b-composition-live-progress");
    checkpoint(`DAG composition progress appeared after explicit Compose DAG confirmation: ${await compositionProgress.innerText()}`);

    await waitForOpenSouthstarBox(page, "Southstar · Workflow DAG", 20 * 60 * 1000);
    await page.getByTestId("workflow-dag-block").last().waitFor({ state: "visible", timeout: 60_000 });
    assert.ok(await page.locator('[data-testid^="workflow-dag-node-"]').count() > 0, "Chat DAG must contain nodes");
    await captureSnapshot(page, snapshotRoot, "06-dag-message-box");
    checkpoint("DAG structured message box rendered open");

    const dagBlock = page.getByTestId("workflow-dag-block").last();
    await dagBlock.getByRole("button", { name: "Review mode", exact: true }).click();
    const validateDraft = dagBlock.getByTestId("workflow-action-validate");
    await validateDraft.waitFor({ state: "visible", timeout: 30_000 });
    assert.equal(await validateDraft.isEnabled(), true, "current DAG must expose Validate for its persisted draft");
    const validationResponsePromise = page.waitForResponse((response) => (
      response.url().includes("/api/workflow/planner-drafts/")
      && response.url().endsWith("/validate")
      && response.request().method() === "POST"
    ), { timeout: 10 * 60 * 1000 });
    await validateDraft.click();
    const validationResponse = await validationResponsePromise;
    await assertResponseOk(validationResponse, "DAG validation");
    await page.waitForFunction(() => Array.from(document.querySelectorAll('[data-testid="workflow-action-run"]'))
      .some((element) => element instanceof HTMLButtonElement && !element.disabled), undefined, { timeout: 10 * 60 * 1000 });
    checkpoint("validated the persisted planner draft through the visible DAG Review mode");

    const createRun = dagBlock.getByTestId("workflow-action-run");
    assert.equal(await createRun.isEnabled(), true, "validated planner draft must enable Create Run");
    const createRunResponsePromise = page.waitForResponse((response) => (
      response.url().includes("/api/workflow/planner-drafts/")
      && response.url().endsWith("/runs")
      && response.request().method() === "POST"
    ), { timeout: 10 * 60 * 1000 });
    await createRun.click();
    const createRunResponse = await createRunResponsePromise;
    await assertResponseOk(createRunResponse, "Create Run");
    checkpoint("created workflow run rows through the visible DAG Review mode");

    const runId = await waitForOnlyRun(env.db, 5 * 60 * 1000);
    checkpoint(`run created: ${runId}`);
    await assertRunUsesAdvertisedRuntimeBindings(env.db, runId, runtimeBindings);
    await assertVerifierDecisionScope(env.db, runId);
    checkpoint("DAG uses the host-advertised Pi provider, model, harness, engine, and local runner image");

    await page.waitForFunction(() => Array.from(document.querySelectorAll('[data-testid="workflow-action-execute"]'))
      .some((element) => element instanceof HTMLButtonElement && !element.disabled), undefined, { timeout: 5 * 60 * 1000 });
    const executeRun = dagBlock.getByTestId("workflow-action-execute");
    assert.equal(await executeRun.isEnabled(), true, "created workflow run must enable Execute");
    const executeResponsePromise = page.waitForResponse((response) => (
      response.url().includes("/api/workflow/runs/")
      && response.url().endsWith("/execute")
      && response.request().method() === "POST"
    ), { timeout: 5 * 60 * 1000 });
    await executeRun.click();
    const executeResponse = await executeResponsePromise;
    await assertResponseOk(executeResponse, "Execute");
    checkpoint("started run scheduling through the visible DAG Review mode Execute action");

    await page.getByTestId("mode-operator").click();
    const operator = page.getByTestId("operator-workspace");
    await operator.waitFor({ state: "visible", timeout: 60_000 });
    await captureSnapshot(page, snapshotRoot, "06c-operator-review");
    const approveRun = operator.getByRole("button", { name: "Approve", exact: true }).first();
    if (await approveRun.isVisible().catch(() => false)) {
      const approvalResponse = page.waitForResponse((response) => (
        response.url().endsWith("/api/operator/command") && response.request().method() === "POST"
      ), { timeout: 2 * 60 * 1000 });
      await approveRun.click();
      assert.equal((await approvalResponse).status(), 200);
      checkpoint("approved execution from the visible Operator UI");
      await captureSnapshot(page, snapshotRoot, "06d-execution-approved");
    } else {
      checkpoint("Operator UI showed no pending approval; run was already scheduling");
    }
    const liveProgress = operator.getByTestId("operator-workflow-progress");
    await liveProgress.waitFor({ state: "visible", timeout: 10 * 60 * 1000 });
    await page.waitForFunction(() => {
      const text = document.querySelector('[data-testid="operator-workflow-progress"]')?.textContent ?? "";
      return /running|queued|scheduled|completed|verifying/i.test(text);
    }, undefined, { timeout: 10 * 60 * 1000 });
    await captureSnapshot(page, snapshotRoot, "06b-executor-live-progress");
    checkpoint(`Operator UI showed live executor progress: ${(await liveProgress.innerText()).slice(0, 500)}`);
    const terminalStatus = await waitForPostgresRunStatus(env.db, runId, ["completed", "failed"], 40 * 60 * 1000);
    checkpoint(`run terminal: ${terminalStatus}`);
    assert.equal(terminalStatus, "completed");

    const outcome = await waitForGoalOutcome(env.db, runId, 2 * 60 * 1000);
    if (options.assertRecovery) await options.assertRecovery(env.db, runId);
    assert.equal(outcome.status, "satisfied", JSON.stringify(outcome.payload));
    await page.locator('[title="Workflow status: completed"]').first().waitFor({ state: "visible", timeout: 5 * 60 * 1000 });
    await page.getByTestId("operator-run-outcome").filter({ hasText: "outcome satisfied" }).waitFor({ state: "visible", timeout: 5 * 60 * 1000 });
    await captureSnapshot(page, snapshotRoot, "07-goal-outcome-satisfied");

    const bodyText = await page.locator("body").innerText();
    assert.match(bodyText, /satisfied|completed/i);

    const evidence = await collectEvidence(env.db, runId);
    assert.ok(evidence.historyEvents.includes("executor.callback_received"), "real executor callback history is required");
    for (const resourceType of [
      "planner_draft",
      "artifact_ref",
      "hand_execution",
      "session_checkpoint",
      "workspace_snapshot",
      "requirement_evaluator_result",
      "goal_outcome",
    ]) {
      assert.ok(evidence.resourceTypes.includes(resourceType), `missing persisted ${resourceType} evidence`);
    }
    assert.ok(evidence.artifactCount > 0, "accepted artifact refs are required");
    assert.ok(evidence.sessionCount > 0, "managed Pi sessions are required");
    assert.ok(evidence.callbackCount > 0, "executor callbacks are required");
    assert.ok(evidence.evaluatorStatuses.length > 0);
    assert.equal(evidence.evaluatorStatuses.every((status) => status === "passed"), true);

    const workspaceFiles = await listWorkspaceFiles(workspace);
    await options.assertWorkspace(workspace, workspaceFiles);

    await writeFile(join(snapshotRoot, "evidence.json"), JSON.stringify({ runId, workspace, workspaceFiles, evidence }, null, 2), "utf8");
    checkpoint(`real bookkeeping Goal-to-Outcome accepted; artifacts=${evidence.artifactCount} callbacks=${evidence.callbackCount}`);
    passed = true;
  } finally {
    await browser?.close();
    await web?.stop();
    await runtime?.close();
    await tork?.close();
    await env.close();
    await removeNewLibraryFiles(LIBRARY_ROOT, libraryFilesBefore);
    await rm(materializationRoot, { recursive: true, force: true });
    if (passed && process.env.SOUTHSTAR_KEEP_E2E_WORKSPACE !== "1") {
      await rm(workspace, { recursive: true, force: true });
    } else {
      checkpoint(`workspace preserved for diagnosis: ${workspace}`);
    }
  }
}

if (process.argv[1]?.endsWith("33-southstar-chat-goal-outcome-browser.test.ts")) {
  test(BOOKKEEPING_E2E_OPTIONS.testName, { timeout: 60 * 60 * 1000 }, async () => {
    await runChatGoalOutcomeE2E(BOOKKEEPING_E2E_OPTIONS);
  });
}

async function installLibraryCandidates(page: Page, candidateBlock: Locator, draftId: string): Promise<void> {
  const install = candidateBlock.getByRole("button", { name: "Install selected candidates", exact: true });
  await install.waitFor({ state: "visible", timeout: 30_000 });
  assert.equal(await install.isEnabled(), true, `Library import ${draftId} must expose an enabled import action`);
  const responsePromise = page.waitForResponse((response) => (
    response.url().includes(`/api/library/import-drafts/${encodeURIComponent(draftId)}/install/stream`)
      && response.request().method() === "POST"
  ), { timeout: 5 * 60 * 1000 });
  await install.click();
  const response = await responsePromise;
  await assertResponseOk(response, `Library candidate import ${draftId}`);

  const frames = page.getByTestId("library-install-sse-frames").last();
  await frames.waitFor({ state: "visible", timeout: 5 * 60 * 1000 });
  await page.waitForFunction((expectedDraftId) => {
    const blocks = Array.from(document.querySelectorAll('[data-testid="library-install-sse-frames"]'));
    const text = blocks.at(-1)?.textContent ?? "";
    return text.includes(expectedDraftId) && (text.includes("library.db.synced") || text.includes("library.error"));
  }, draftId, { timeout: 10 * 60 * 1000 });
  const errorFrame = frames.getByText("library.error", { exact: true });
  if (await errorFrame.count() > 0) {
    throw new Error(`Library candidate import ${draftId} failed in the visible Browser UI: ${await frames.innerText()}`);
  }
}

async function assertResponseOk(response: { status(): number; text(): Promise<string> }, label: string): Promise<void> {
  const status = response.status();
  if (status === 200) return;
  let body = "<response body unavailable>";
  try {
    body = await response.text();
  } catch (error) {
    body = `<response body unavailable: ${(error as Error).message}>`;
  }
  throw new Error(`${label} failed with HTTP ${status}: ${body}`);
}

async function assertNoRequirementClarifications(page: Page, snapshotRoot: string): Promise<void> {
  const blockerAnswers = page.locator('[data-testid^="goal-requirement-blocker-answer-"]:visible');
  const openQuestionAnswers = page.locator('[data-testid^="goal-requirement-question-answer-"]:visible');
  const blockerCount = await blockerAnswers.count();
  const openQuestionCount = await openQuestionAnswers.count();
  if (blockerCount === 0 && openQuestionCount === 0) return;

  await captureSnapshot(page, snapshotRoot, "03-requirements-clarification-blocked");
  throw new Error(
    `Requirements are not self-contained: ${blockerCount} blocker answer(s), ${openQuestionCount} open question(s). `
    + "Update the accounting Goal contract instead of auto-answering the operator.",
  );
}

async function waitForSliceOrNewLibraryDraft(
  page: Page,
  approvedDraftIds: ReadonlySet<string>,
  timeoutMs: number,
  requirements?: Locator,
): Promise<{ kind: "slice" } | { kind: "library"; draftId: string }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const slice = page.getByTestId("goal-slice-plan-block").last();
    if (await slice.isVisible().catch(() => false)) return { kind: "slice" };

    const blocks = page.getByTestId("library-import-candidates");
    for (let index = (await blocks.count()) - 1; index >= 0; index -= 1) {
      const block = blocks.nth(index);
      const draftId = await block.getAttribute("data-draft-id");
      if (draftId && !approvedDraftIds.has(draftId) && await block.isVisible().catch(() => false)) {
        return { kind: "library", draftId };
      }
    }
    const error = requirements?.locator('[data-testid="goal-validation-progress"][data-state="error"]');
    if (error && await error.isVisible().catch(() => false)) {
      throw new Error(`Requirement confirmation stream failed in the visible Browser UI: ${await error.innerText()}`);
    }
    await page.waitForTimeout(500);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for a Slice or an additional Library import draft`);
}

async function prepareWorkspace(prefix: string, readme: string): Promise<string> {
  const workspace = await mkdtemp(`/tmp/${prefix}`);
  await writeFile(join(workspace, "README.md"), readme, "utf8");
  execFileSync("git", ["init", "-b", "main"], { cwd: workspace, stdio: "pipe" });
  execFileSync("git", ["config", "user.name", "Southstar E2E"], { cwd: workspace, stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "southstar-e2e@example.invalid"], { cwd: workspace, stdio: "pipe" });
  execFileSync("git", ["add", "."], { cwd: workspace, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", "Initialize E2E workspace"], { cwd: workspace, stdio: "pipe" });
  return workspace;
}

function requiredRuntimeBindings(): RuntimeBindings {
  const bindings = Object.fromEntries(RUNTIME_BINDING_KEYS.map((key) => [key, process.env[key]?.trim()])) as Partial<RuntimeBindings>;
  const missing = RUNTIME_BINDING_KEYS.filter((key) => !bindings[key]);
  if (missing.length > 0) throw new Error(`real Pi E2E runtime bindings are missing: ${missing.join(", ")}`);
  return bindings as RuntimeBindings;
}

async function assertRunUsesAdvertisedRuntimeBindings(
  db: Awaited<ReturnType<typeof createInitializedRealPostgresE2E>>["db"],
  runId: string,
  bindings: RuntimeBindings,
): Promise<void> {
  const run = await db.one<{ workflow_manifest_json: SouthstarWorkflowManifest }>(
    "select workflow_manifest_json from southstar.workflow_runs where id = $1",
    [runId],
  );
  assert.ok(run.workflow_manifest_json.tasks.length > 0, "composed DAG must contain executable tasks");
  for (const task of run.workflow_manifest_json.tasks) {
    assert.equal(task.execution.engine, bindings.SOUTHSTAR_EXECUTION_ENGINES, `${task.id} execution engine`);
    assert.equal(task.execution.image, bindings.SOUTHSTAR_AGENT_IMAGES, `${task.id} runner image`);
  }
  assert.ok((run.workflow_manifest_json.agentProfiles?.length ?? 0) > 0, "composed DAG must bind agent profiles");
  for (const profile of run.workflow_manifest_json.agentProfiles ?? []) {
    assert.equal(profile.provider, bindings.SOUTHSTAR_AGENT_PROVIDERS, `${profile.id} provider`);
    assert.equal(profile.model, bindings.SOUTHSTAR_AGENT_MODELS, `${profile.id} model`);
    assert.equal(profile.harnessRef, bindings.SOUTHSTAR_AGENT_HARNESSES, `${profile.id} harness`);
  }
}

async function assertVerifierDecisionScope(
  db: Awaited<ReturnType<typeof createInitializedRealPostgresE2E>>["db"],
  runId: string,
): Promise<void> {
  const run = await db.one<{ workflow_manifest_json: SouthstarWorkflowManifest }>(
    "select workflow_manifest_json from southstar.workflow_runs where id = $1",
    [runId],
  );
  for (const task of run.workflow_manifest_json.tasks) {
    if (!task.evaluatorPipelineRef) continue;
    const requirementIds = new Set(task.promptInputs.requirementIds);
    assert.ok(requirementIds.size > 0, `evaluator task ${task.id} must declare requirement ownership`);
    assert.ok(task.resultContract.decisionBindings.length > 0, `evaluator task ${task.id} must own frozen decisions`);
    assert.equal(
      task.resultContract.decisionBindings.every((binding) => requirementIds.has(binding.requirementId)),
      true,
      `evaluator task ${task.id} must not decide criteria outside its declared requirements`,
    );
  }
}

async function chooseChatCwd(page: Page, workspace: string): Promise<void> {
  const sidebar = page.getByTestId("chat-sidebar-panel");
  const scopeButton = sidebar.getByTestId("chat-project-scope-button");
  await scopeButton.waitFor({ state: "visible", timeout: 60_000 });
  await page.waitForTimeout(1_000);
  await scopeButton.click();
  const customPath = sidebar.getByTestId("chat-project-scope-custom");
  if (!await customPath.isVisible()) {
    await scopeButton.click();
  }
  await customPath.waitFor({ state: "visible", timeout: 30_000 });
  await customPath.click();
  const input = sidebar.getByTestId("chat-project-scope-custom-path");
  await input.fill(workspace);
  const validation = page.waitForResponse((response) => response.url().endsWith("/api/cwd/validate") && response.request().method() === "POST");
  await sidebar.getByTestId("chat-project-scope-open").click();
  const response = await validation;
  await assertResponseOk(response, "Library approval");
  await page.waitForFunction((expected) => {
    const labels = Array.from(document.querySelectorAll('[data-testid="chat-sidebar-panel"] [title]'));
    return labels.some((element) => element.getAttribute("title") === expected);
  }, workspace, { timeout: 30_000 });
}

async function selectChatRuntimeModel(page: Page, bindings: RuntimeBindings): Promise<void> {
  const selector = page.getByRole("button", { name: /^Select model(?:: )?/ }).last();
  await selector.waitFor({ state: "visible", timeout: 30_000 });
  await selector.click();

  const option = page.getByRole("button", {
    name: `${bindings.SOUTHSTAR_AGENT_PROVIDERS}: ${bindings.SOUTHSTAR_AGENT_MODELS}`,
    exact: true,
  });
  await option.waitFor({ state: "visible", timeout: 30_000 });
  await option.click();
  await page.getByRole("button", {
    name: `Select model: ${bindings.SOUTHSTAR_AGENT_PROVIDERS}:${bindings.SOUTHSTAR_AGENT_MODELS}`,
    exact: true,
  }).waitFor({ state: "visible", timeout: 30_000 });
}

async function waitForOpenSouthstarBox(page: Page, title: string, timeout: number): Promise<void> {
  const summary = page.locator("summary").filter({ hasText: title }).last();
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await summary.isVisible().catch(() => false)) break;
    const agentError = page.getByTestId("assistant-message-error").last();
    if (await agentError.isVisible().catch(() => false)) {
      throw new Error(`Chat agent failed before ${title}: ${(await agentError.innerText()).trim()}`);
    }
    const authError = page.getByText(/No API key for provider:/i).last();
    if (await authError.isVisible().catch(() => false)) {
      throw new Error(`Chat Browser session is not authenticated for the selected Pi provider: ${await authError.innerText()}`);
    }
    await page.waitForTimeout(1_000);
  }
  if (!await summary.isVisible().catch(() => false)) {
    throw new Error(`Timed out after ${timeout}ms waiting for visible ${title}`);
  }
  const details = summary.locator("..");
  assert.notEqual(await details.getAttribute("open"), null, `${title} must be open by default`);
}

async function waitForAgentIdle(page: Page, timeout: number): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const input = page.getByTestId("chat-mode-panel").locator("textarea").last();
    const placeholder = await input.getAttribute("placeholder");
    if (placeholder?.startsWith("Message")) return;
    await page.waitForTimeout(1_000);
  }
  throw new Error(`Chat agent did not become idle within ${timeout}ms`);
}

async function waitForOnlyRun(
  db: Awaited<ReturnType<typeof createInitializedRealPostgresE2E>>["db"],
  timeout: number,
): Promise<string> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await db.query<{ id: string }>("select id from southstar.workflow_runs order by created_at");
    if (result.rows.length === 1) return result.rows[0]!.id;
    if (result.rows.length > 1) throw new Error(`expected one Chat-created run, found ${result.rows.length}`);
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 1_000));
  }
  throw new Error(`Chat did not create a workflow run within ${timeout}ms`);
}

async function waitForGoalOutcome(
  db: Awaited<ReturnType<typeof createInitializedRealPostgresE2E>>["db"],
  runId: string,
  timeout: number,
) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const outcome = await getResourceByKeyPg(db, "goal_outcome", `goal-outcome:${runId}`);
    if (outcome) return outcome;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 1_000));
  }
  throw new Error(`goal outcome not persisted for ${runId} within ${timeout}ms`);
}

async function collectEvidence(
  db: Awaited<ReturnType<typeof createInitializedRealPostgresE2E>>["db"],
  runId: string,
) {
  const history = await db.query<{ event_type: string }>(
    "select event_type from southstar.workflow_history where run_id = $1 order by id",
    [runId],
  );
  const resources = await db.query<{ resource_type: string; status: string }>(
    "select resource_type, status from southstar.runtime_resources where run_id = $1 order by created_at",
    [runId],
  );
  const plannerDraft = await db.query<{ resource_type: string; status: string }>(
    `select rr.resource_type, rr.status
       from southstar.workflow_runs wr
       join southstar.runtime_resources rr
         on rr.resource_type = 'planner_draft'
        and rr.resource_key = wr.runtime_context_json ->> 'draftId'
      where wr.id = $1`,
    [runId],
  );
  const persistedResources = [...resources.rows, ...plannerDraft.rows];
  const sessionCount = await db.one<{ count: number }>(
    "select count(distinct session_id)::int as count from southstar.runtime_resources where run_id = $1 and session_id is not null",
    [runId],
  );
  return {
    historyEvents: [...new Set(history.rows.map((row) => row.event_type))],
    resourceTypes: [...new Set(persistedResources.map((row) => row.resource_type))],
    artifactCount: persistedResources.filter((row) => row.resource_type === "artifact_ref" && row.status === "accepted").length,
    sessionCount: Number(sessionCount.count),
    callbackCount: history.rows.filter((row) => row.event_type === "executor.callback_received").length,
    evaluatorStatuses: persistedResources.filter((row) => row.resource_type === "requirement_evaluator_result").map((row) => row.status),
  };
}

async function captureSnapshot(page: Page, root: string, name: string): Promise<void> {
  const text = await page.locator("body").innerText();
  await writeFile(join(root, `${name}.txt`), text, "utf8");
  await page.screenshot({ path: join(root, `${name}.png`), fullPage: true });
}

async function listWorkspaceFiles(root: string, prefix = ""): Promise<string[]> {
  const entries = await readdir(join(root, prefix), { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory() && entry.name !== "node_modules") files.push(...await listWorkspaceFiles(root, relative));
    else if (entry.isFile()) files.push(relative);
  }
  return files.sort();
}

async function assertBookkeepingWorkspace(root: string, workspaceFiles: readonly string[]): Promise<void> {
  const sourceFiles = workspaceFiles.filter((file) => /\.(?:m?js|ts|html|css)$/i.test(file));
  assert.ok(sourceFiles.length > 0, "generated bookkeeping source/UI is required");
  const sourceText = (await Promise.all(sourceFiles.map((file) => readFile(join(root, file), "utf8")))).join("\n");
  assert.match(sourceText, /transaction|ledger/i, "generated source must model bookkeeping records");
  assert.match(sourceText, /income|expense/i, "generated source must model income and expense values");
  assert.match(sourceText, /balance|summary/i, "generated source must expose a bookkeeping summary");

  const testFiles = workspaceFiles.filter((file) => (
    /(^|\/)(?:tests?|__tests__)\/.*\.(?:m?js|ts)$/i.test(file)
    || /\.(?:test|spec)\.(?:m?js|ts)$/i.test(file)
  ));
  assert.ok(testFiles.length > 0, "generated bookkeeping tests are required");
}

async function removeNewLibraryFiles(root: string, before: Set<string>): Promise<void> {
  const after = await listWorkspaceFiles(root);
  await Promise.all(after.filter((file) => !before.has(file)).map((file) => rm(join(root, file), { force: true })));
}

type RunningWebApp = { url: string; stop(): Promise<void> };

async function startWebApp(apiUrl: string): Promise<RunningWebApp> {
  const port = await freeTcpPort();
  const url = `http://127.0.0.1:${port}`;
  const child = spawn("npm", ["--prefix", "web", "run", "start", "--", "--hostname", "127.0.0.1", "-p", String(port)], {
    cwd: ROOT,
    detached: true,
    env: {
      ...process.env,
      SOUTHSTAR_WEB_APP_DIR: resolve(ROOT, "web"),
      NEXT_PUBLIC_SOUTHSTAR_SERVER_URL: apiUrl,
      SOUTHSTAR_SERVER_URL: apiUrl,
      SOUTHSTAR_RUNTIME_URL: apiUrl,
      SOUTHSTAR_V2_API_BASE_URL: apiUrl,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (chunk) => console.info(`[case33-web:stdout] ${String(chunk).trimEnd()}`));
  child.stderr?.on("data", (chunk) => console.info(`[case33-web:stderr] ${String(chunk).trimEnd()}`));
  await waitForHttp(url, child);
  return { url, stop: () => stopChild(child) };
}

async function freeTcpPort(): Promise<number> {
  const net = await import("node:net");
  const server = net.createServer();
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  if (!port) throw new Error("failed to allocate web port");
  return port;
}

async function waitForHttp(url: string, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Next app exited early with ${child.exitCode}`);
    try {
      const response = await fetch(url);
      if (response.status < 500) return;
    } catch {
      // Wait for Next to bind.
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 500));
  }
  throw new Error(`Next app did not become ready at ${url}`);
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    child.kill("SIGTERM");
  }
  await Promise.race([once(child, "exit"), new Promise((resolveDelay) => setTimeout(resolveDelay, 2_000))]);
}
