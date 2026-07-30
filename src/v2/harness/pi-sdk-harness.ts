import type { TaskEnvelopeV2 } from "../agent-runner/task-envelope.ts";
import { TaskResultSubmissionRequiredError } from "./types.ts";
import { Type } from "typebox";
import type {
  AgentHarness,
  HarnessRunInput,
  HarnessRunResult,
} from "./types.ts";
import { unsupportedPiRuntimeToolNames } from "./pi-runtime-tools.ts";
import type { FrozenTaskResultContract, TaskResultSubmission } from "../agent-runner/task-result-contract.ts";
import { captureToolObservation, type HostObservationV1 } from "../agent-runner/host-observation.ts";

export type PiSdkHarnessSession = {
  send?: (event: unknown) => Promise<void>;
  prompt(text: string): Promise<void>;
  subscribe?: (listener: (event: unknown) => void) => () => void;
  on?: (listener: (event: unknown) => void) => () => void;
  sessionManager?: {
    appendCustomEntry(customType: string, data?: unknown): unknown;
  };
  abort?: () => void | Promise<void>;
  dispose?: () => void | Promise<void>;
};

type PiSdkHarnessSessionInput = {
  cwd: string;
  model?: { provider: string; modelId: string };
  thinkingLevel?: string;
  tools?: string[];
  resultContract: FrozenTaskResultContract;
  resultCapture: { submission?: TaskResultSubmission };
};

export type PiSdkAgentHarnessOptions = {
  createSession?: (input: PiSdkHarnessSessionInput) => Promise<PiSdkHarnessSession>;
  onDelta?: (text: string) => void | Promise<void>;
  timeoutMs?: number;
};

export function createPiSdkAgentHarness(options: PiSdkAgentHarnessOptions = {}): AgentHarness {
  return {
    id: "pi-sdk-harness",
    async run(input: HarnessRunInput): Promise<HarnessRunResult> {
      const timeoutMs = options.timeoutMs ?? taskTimeoutMs(input.envelope);
      const deadline = Date.now() + timeoutMs;
      const cwd = harnessCwd(input.envelope);
      const resultContract = input.envelope.resultContract;
      const resultCapture: { submission?: TaskResultSubmission } = {};
      const sessionInput = sessionInputFromEnvelope(input.envelope, cwd, resultContract, resultCapture);
      let session: PiSdkHarnessSession | undefined;
      let completed = false;
      try {
        session = await createSessionWithTimeout(
          options.createSession ?? createDefaultPiSdkSession,
          sessionInput,
          remainingTaskTimeoutMs(deadline, input.envelope.taskId),
        );
        session.sessionManager?.appendCustomEntry("southstar.session.kind", { kind: "workflow", visibility: "internal" });
        await configurePiSdkSession(session, sessionInput);
        const observations: HostObservationV1[] = [];
        const progress: string[] = [];
        await collectTaskTurn({
          session,
          prompt: buildHarnessPrompt(input, cwd),
          timeoutMs: remainingTaskTimeoutMs(deadline, input.envelope.taskId),
          onDelta: options.onDelta,
          identity: { runId: input.envelope.runId, taskId: input.envelope.taskId, attemptId: input.attemptId },
          observations,
          progress,
        });
        for (let repairAttempt = 1; !resultCapture.submission && repairAttempt <= input.envelope.session.maxRepairAttempts; repairAttempt += 1) {
          await collectTaskTurn({
            session,
            prompt: submissionRequiredDirective(input.envelope, repairAttempt),
            timeoutMs: remainingTaskTimeoutMs(deadline, input.envelope.taskId),
            onDelta: options.onDelta,
            identity: { runId: input.envelope.runId, taskId: input.envelope.taskId, attemptId: input.attemptId },
            observations,
            progress,
          });
        }
        if (!resultCapture.submission) {
          throw new TaskResultSubmissionRequiredError(
            `Pi agent ended without submit_task_result for task ${input.envelope.taskId} after ${input.envelope.session.maxRepairAttempts} contract repair attempt(s)`,
          );
        }
        completed = true;
        return {
          submission: resultCapture.submission,
          observations,
          progress,
        };
      } finally {
        await cleanupPiSdkSession(session, { abort: !completed });
      }
    },
  };
}

async function cleanupPiSdkSession(session: PiSdkHarnessSession | undefined, options: { abort: boolean }): Promise<void> {
  if (!session) return;
  if (options.abort && session.abort) {
    await bestEffortCleanup(() => session.abort?.());
  }
  if (session.dispose) {
    await bestEffortCleanup(() => session.dispose?.());
  }
}

async function bestEffortCleanup(cleanup: () => void | Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve().then(cleanup),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 2_000);
        timer.unref?.();
      }),
    ]);
  } catch {
    // Cleanup must not turn an otherwise valid task result into a failed task.
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function createSessionWithTimeout(
  createSession: (input: PiSdkHarnessSessionInput) => Promise<PiSdkHarnessSession>,
  input: PiSdkHarnessSessionInput,
  timeoutMs: number,
): Promise<PiSdkHarnessSession> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Pi SDK harness timed out while creating session after ${timeoutMs}ms`)),
      timeoutMs,
    );
  });
  try {
    return await Promise.race([createSession(input), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function sessionInputFromEnvelope(
  envelope: TaskEnvelopeV2,
  cwd: string,
  resultContract: FrozenTaskResultContract,
  resultCapture: { submission?: TaskResultSubmission },
): PiSdkHarnessSessionInput {
  const provider = envelope.agentProfile.provider?.trim();
  const modelId = envelope.agentProfile.model?.trim();
  const thinkingLevel = envelope.agentProfile.thinkingLevel?.trim();
  const tools = [...new Set(envelope.toolProxyPolicy?.allowedTools ?? [])].sort();
  const unsupportedTools = unsupportedPiRuntimeToolNames(tools);
  if (unsupportedTools.length > 0) {
    throw new Error(`Pi SDK harness does not provide selected runtime tools: ${unsupportedTools.join(", ")}`);
  }
  return {
    cwd,
    tools,
    resultContract,
    resultCapture,
    ...(provider && modelId ? { model: { provider, modelId } } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
  };
}

async function configurePiSdkSession(
  session: PiSdkHarnessSession,
  input: PiSdkHarnessSessionInput,
): Promise<void> {
  if (!session.send) return;
  if (input.model) {
    await session.send({ type: "set_model", provider: input.model.provider, modelId: input.model.modelId });
  }
  if (input.thinkingLevel) {
    await session.send({ type: "set_thinking_level", thinkingLevel: input.thinkingLevel });
  }
}

function buildHarnessPrompt(input: HarnessRunInput, cwd: string): string {
  return [
    input.envelope.agentPrompt,
    ...resolvedSkillInstructions(input.envelope.skills),
    "",
    ...runnerOutputContractDirective(input.envelope),
    "",
    ...workspaceDirective(cwd, input.envelope),
    `Attempt: ${input.attempt}`,
    input.repairInstruction ? `Repair instruction: ${input.repairInstruction}` : "",
  ].filter(Boolean).join("\n");
}

function runnerOutputContractDirective(envelope: HarnessRunInput["envelope"]): string[] {
  const contract = envelope.resultContract;
  return [
    "Task result contract:",
    `Contract schema version: ${contract.schemaVersion}`,
    `Contract hash: ${contract.contractHash}`,
    `Submission schema: ${JSON.stringify(contract.submissionSchema)}`,
    "Call submit_task_result exactly once as the final action.",
    "Do not return a task result JSON object in assistant text; the host only accepts the structured tool call.",
  ];
}

function resolvedSkillInstructions(skills: Array<{ skillId: string; version?: string; instructions: string }>): string[] {
  if (skills.length === 0) return [];
  return [
    "",
    "=== SKILL INSTRUCTIONS ===",
    ...skills.map((skill) => [
      `## ${skill.skillId}${skill.version ? `@${skill.version}` : ""}`,
      skill.instructions.trim(),
    ].join("\n\n")),
    "=== END SKILL INSTRUCTIONS ===",
    "",
  ];
}

function harnessCwd(envelope: TaskEnvelopeV2): string {
  const workspaceHandle = envelope.workspace?.handle;
  if (workspaceHandle?.worktreePath?.startsWith("/workspace/")) return workspaceHandle.worktreePath;
  if (workspaceHandle?.repoRoot?.startsWith("/workspace/")) return workspaceHandle.repoRoot;

  return process.cwd();
}

function taskTimeoutMs(envelope: TaskEnvelopeV2): number {
  const seconds = envelope.agentProfile.budgetPolicy.maxWallTimeSeconds;
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) {
    throw new Error(`task ${envelope.taskId} requires a positive maxWallTimeSeconds policy`);
  }
  return seconds * 1000;
}

function remainingTaskTimeoutMs(deadline: number, taskId: string): number {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error(`Pi SDK harness timed out before task ${taskId} completed`);
  return remaining;
}

function submissionRequiredDirective(envelope: TaskEnvelopeV2, repairAttempt: number): string {
  return [
    "The prior agent turn ended without submitting a task result.",
    `This is contract repair attempt ${repairAttempt} of ${envelope.session.maxRepairAttempts} for the same task session.`,
    "The host has accepted no result. Review the work already performed and continue only as needed to satisfy the frozen contract truthfully.",
    "Do not invent evidence or return task-result JSON in assistant text.",
    ...runnerOutputContractDirective(envelope),
  ].join("\n");
}

function workspaceDirective(cwd: string, envelope: TaskEnvelopeV2): string[] {
  if (!cwd.startsWith("/workspace/")) return [];
  return [
    `Execution workspace: ${cwd}`,
    `The harness starts command execution in ${cwd}; use that working directory directly. Do not prefix commands with cd ${cwd} && or any other shell chain.`,
    `Edit and test only the mounted target repository under ${cwd}. Do not modify /app; /app is the Southstar runner image, not the target repository.`,
  ];
}

async function createDefaultPiSdkSession(input: PiSdkHarnessSessionInput): Promise<PiSdkHarnessSession> {
  const pi = await import("@earendil-works/pi-coding-agent");
  const submitTaskResult = createSubmitTaskResultTool(pi, input.resultContract, input.resultCapture);
  // The SDK applies its `tools` allowlist to custom tools as well as built-ins.
  // Keep the host-owned result protocol active without granting any additional
  // runtime capability from the task policy.
  const activeTools = [...new Set([...input.tools ?? [], submitTaskResult.name])];
  const result = await pi.createAgentSession({
    cwd: input.cwd,
    ...(activeTools.length > 0
      ? { tools: activeTools }
      : { noTools: "all" as const }
    ),
    customTools: [submitTaskResult],
    sessionStartEvent: {
      mode: "sdk",
      source: "southstar-agent-runner",
      cwd: input.cwd,
      model: input.model,
      thinkingLevel: input.thinkingLevel,
    } as never,
  });
  return result.session as unknown as PiSdkHarnessSession;
}

function createSubmitTaskResultTool(
  pi: typeof import("@earendil-works/pi-coding-agent"),
  contract: FrozenTaskResultContract,
  capture: { submission?: TaskResultSubmission },
) {
  return pi.defineTool({
    name: "submit_task_result",
    label: "Submit task result",
    description: "Submit the task result using the frozen host contract.",
    promptSnippet: "Call submit_task_result exactly once as the final action.",
    promptGuidelines: [
      "Use submit_task_result as the final action; do not return a raw JSON result in assistant text.",
      "The arguments must satisfy the frozen task result schema exactly.",
    ],
    parameters: Type.Unsafe(contract.submissionSchema as never),
    async execute(_toolCallId: string, params: unknown) {
      capture.submission = params as TaskResultSubmission;
      return {
        content: [{ type: "text", text: "Task result accepted by the host submission tool." }],
        details: { contractHash: contract.contractHash },
        terminate: true,
      };
    },
  });
}

async function runPromptAndCollectAssistantText(
  session: PiSdkHarnessSession,
  prompt: string,
  timeoutMs: number,
  onDelta?: (text: string) => void | Promise<void>,
  identity?: { runId: string; taskId: string; attemptId: string },
): Promise<{ observations: HostObservationV1[]; progress: string[] }> {
  let lastStreamedText = "";
  const pendingTools = new Map<string, { toolName: string; input: unknown }>();
  const observations: HostObservationV1[] = [];
  let unsubscribe: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const done = new Promise<void>((resolve, reject) => {
    const listener = (event: unknown) => {
      captureToolExecutionEvent(event, pendingTools, observations, identity);
      const text = assistantTextFromEvent(event);
      if (text) {
        const delta = text.startsWith(lastStreamedText) ? text.slice(lastStreamedText.length) : text;
        if (delta) void onDelta?.(delta);
        lastStreamedText = text;
      }
      if (isRecord(event) && event.type === "agent_end") {
        resolve();
      }
    };
    unsubscribe = session.subscribe?.(listener) ?? session.on?.(listener);
    if (!unsubscribe) {
      reject(new Error("Pi SDK AgentSession must expose subscribe(listener)"));
    }
  });
  const promptAndDone = (async () => {
    await session.prompt(prompt);
    return done;
  })();
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Pi SDK harness timed out after ${timeoutMs}ms`)), timeoutMs);
  });
  try {
    await Promise.race([promptAndDone, timeout]);
    return { observations, progress: [] };
  } finally {
    if (timer) clearTimeout(timer);
    promptAndDone.catch(() => undefined);
    unsubscribe?.();
  }
}

async function collectTaskTurn(input: {
  session: PiSdkHarnessSession;
  prompt: string;
  timeoutMs: number;
  onDelta?: (text: string) => void | Promise<void>;
  identity: { runId: string; taskId: string; attemptId: string };
  observations: HostObservationV1[];
  progress: string[];
}): Promise<void> {
  const observed = await runPromptAndCollectAssistantText(
    input.session,
    input.prompt,
    input.timeoutMs,
    input.onDelta,
    input.identity,
  );
  input.observations.push(...observed.observations);
  input.progress.push(...observed.progress);
}

function captureToolExecutionEvent(
  event: unknown,
  pendingTools: Map<string, { toolName: string; input: unknown }>,
  observations: HostObservationV1[],
  identity?: { runId: string; taskId: string; attemptId: string },
): void {
  if (!isRecord(event)) return;
  const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : undefined;
  if (!toolCallId) return;

  if (event.type === "tool_execution_start" && typeof event.toolName === "string") {
    if (event.toolName !== "submit_task_result") {
      pendingTools.set(toolCallId, { toolName: event.toolName, input: event.args ?? null });
    }
    return;
  }

  if (event.type !== "tool_execution_end") return;
  const pending = pendingTools.get(toolCallId);
  if (!pending || !identity) return;
  observations.push(captureToolObservation({
    runId: identity.runId,
    taskId: identity.taskId,
    attemptId: identity.attemptId,
    sourceEventRef: toolCallId,
    toolName: pending.toolName,
    input: pending.input,
    result: event.result ?? event.content ?? event.error ?? null,
    status: event.isError === true ? "failed" : "succeeded",
    adapterId: "pi-sdk-harness",
  }));
  pendingTools.delete(toolCallId);
}

function assistantTextFromEvent(event: unknown): string | undefined {
  if (!isRecord(event)) return undefined;
  if (Array.isArray(event.messages)) {
    const assistant = [...event.messages].reverse().find((message) =>
      isRecord(message) && message.role === "assistant"
    );
    return textFromMessage(assistant);
  }
  return textFromMessage(event.message);
}

function textFromMessage(message: unknown): string | undefined {
  if (!isRecord(message)) return undefined;
  if (typeof message.text === "string") return message.text;
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return undefined;
  return message.content
    .map((part) => isRecord(part) && typeof part.text === "string" ? part.text : "")
    .join("")
    .trim() || undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
