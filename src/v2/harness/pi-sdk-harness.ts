import type { TaskEnvelopeV2 } from "../agent-runner/task-envelope.ts";
import {
  browserEvidenceExecutionOwner,
  hasUpstreamBrowserEvidenceOwner,
} from "../evaluators/browser-cli-evidence.ts";
import type {
  AgentHarness,
  HarnessCommandExecution,
  HarnessRunInput,
  HarnessRunResult,
} from "./types.ts";
import { unsupportedPiRuntimeToolNames } from "./pi-runtime-tools.ts";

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
      const timeoutMs = options.timeoutMs ?? 180_000;
      const cwd = harnessCwd(input.envelope);
      const sessionInput = sessionInputFromEnvelope(input.envelope, cwd);
      let session: PiSdkHarnessSession | undefined;
      let completed = false;
      try {
        session = await createSessionWithTimeout(
          options.createSession ?? createDefaultPiSdkSession,
          sessionInput,
          timeoutMs,
        );
        session.sessionManager?.appendCustomEntry("southstar.session.kind", { kind: "workflow", visibility: "internal" });
        await configurePiSdkSession(session, sessionInput);
        const observed = await runPromptAndCollectAssistantText(
          session,
          buildHarnessPrompt(input, cwd),
          timeoutMs,
          options.onDelta,
        );
        completed = true;
        const result = parseHarnessResult(observed.text);
        const attachObservedCommandExecutions = browserEvidenceExecutionOwner({
          taskId: input.envelope.taskId,
          context: input.envelope.contextPacket.goalRequirementContext,
          pipeline: input.envelope.evaluatorPipeline,
        })
          || commandOutputEvidenceRequired(input.envelope);
        if (!attachObservedCommandExecutions) {
          return {
            ...result,
            commandExecutions: observed.commandExecutions,
          };
        }
        return {
          ...result,
          artifact: {
            ...result.artifact,
            runtimeCommandExecutions: observed.commandExecutions,
            commandsRun: mergeObservedCommandEvidence(
              observed.commandExecutions,
              result.artifact.commandsRun,
            ),
          },
          commandExecutions: observed.commandExecutions,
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

function sessionInputFromEnvelope(envelope: TaskEnvelopeV2, cwd: string): PiSdkHarnessSessionInput {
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
  const contract = primaryArtifactContract(envelope);
  const contractId = contract?.id;
  if (!contract) return [];
  const fields = contract?.requiredFields ?? [];
  const fieldSet = new Set(fields);
  const expectedEvidenceKinds = expectedEvidenceKindsFromEnvelope(envelope);
  const browserEvidenceOwner = browserEvidenceExecutionOwner({
    taskId: envelope.taskId,
    context: envelope.contextPacket.goalRequirementContext,
    pipeline: envelope.evaluatorPipeline,
  });
  const upstreamBrowserEvidence = hasUpstreamBrowserEvidenceOwner({
    taskId: envelope.taskId,
    context: envelope.contextPacket.goalRequirementContext,
    pipeline: envelope.evaluatorPipeline,
  });
  const outputSchema = expectedEvidenceKinds.size > 0
    ? JSON.stringify(outputSchemaForEnvelope(envelope, fields, expectedEvidenceKinds))
    : undefined;
  const evaluatorHasCriteria = (envelope.evaluatorPipeline?.evaluators ?? []).some((evaluator) => {
    const config = evaluator.config;
    return isRecord(config) && typeof config.criterionId === "string" && config.criterionId.trim().length > 0;
  });
  return [
    "Runner output contract:",
    "Return exactly one JSON object. Do not wrap it in markdown.",
    `Top-level shape: {"artifact": {...}, "progress": string[], "metrics": object}.`,
    `artifact must contain these fields at top level: ${fields.join(", ")}.`,
    ...(fieldSet.has("pass") || fieldSet.has("safeToSave")
      ? ["pass and safeToSave, when required by this contract, must be booleans: true or false."]
      : []),
    ...(fieldSet.has("commandsRun")
      ? [
        "commandsRun entries must be executed command result objects, not bare strings.",
        "commandsRun.status allowed values: passed, failed, blocked.",
        `commandsRun item schema: {"command": "npm test" or ["npm","test"], "status": "passed", "exitCode": 0, "output": "bounded relevant output"}.`,
        "Each commandsRun item must include status or exitCode; command records without an outcome do not satisfy command-output evidence.",
        "exitCode must be an integer; use 0 for success and non-zero for failed command execution.",
      ]
      : []),
    ...(fieldSet.has("testResults")
      ? [
        "testResults.status allowed values: passed, failed, failed_non_gating, blocked, not-verified, not-run, skipped, pass_with_environment_gap.",
        "gating allowed values: blocking, non-gating.",
        `testResults item schema: {"name": "check name", "command": "npm test", "status": "passed", "gating": "blocking", "details": "bounded evidence"}.`,
      ]
      : []),
    ...(fieldSet.has("verifiedArtifactRefs")
      ? ["verifiedArtifactRefs must be an array of exact upstream ArtifactRef values evaluated by this verifier."]
      : []),
    ...(evaluatorHasCriteria && !fieldSet.has("verifiedArtifactRefs")
      ? ["This evaluator must return top-level verifiedArtifactRefs: an array of exact upstream ArtifactRef values evaluated by this verifier."]
      : []),
    ...(fieldSet.has("remainingFailures")
      ? ["remainingFailures must be an array; use [] only when every blocking check passed."]
      : []),
    ...(expectedEvidenceKinds.has("policy-decision")
      ? [
        `Policy evidence item schema: {"id":"ev-policy-1","evidenceKind":"policy-decision","allowed":true,"decision":"bounded explanation"}.`,
        `policy-decision evidence records must include allowed: true or status: "passed"; a descriptive decision string alone is not valid evidence.`,
      ]
      : []),
    ...(outputSchema
      ? [
        "This verifier has a strict return schema. Return evidenceRecords and criteriaResults in the artifact; the host will reject any criterion reference that does not resolve to a record id in that same artifact.",
        "Do not invent, alias, or infer evidence ids. If an expected evidence kind was not actually observed, return the criterion as blocked and cite only records that exist.",
        `Return JSON Schema (the artifact must conform; do not return the schema itself): ${outputSchema}`,
      ]
      : []),
    ...(browserEvidenceOwner
      ? [
        "This task is the browser evidence owner for the frozen requirement. Execute the browser flow and let the host populate artifact.runtimeCommandExecutions from observed bash calls; never invent or copy that field.",
        "Every playwright-cli invocation must be one direct bash tool call. Do not wrap it in a shell script, shell chain, pipeline, command substitution, or background process.",
      ]
      : upstreamBrowserEvidence
        ? [
          "This evaluator consumes an upstream browser evidence collector; do not execute browser commands again.",
          "Return top-level verifiedArtifactRefs and cite only evidence records that exist in the accepted upstream artifact. Missing upstream evidence is blocked, never inferred.",
        ]
        : []),
    ...(contractId
      ? [
        `Do not put the report under artifact.${contractId}.`,
        `Do not return {"${contractId}": ...} as the primary artifact shape.`,
      ]
      : []),
  ];
}

function outputSchemaForEnvelope(
  envelope: TaskEnvelopeV2,
  requiredFields: string[],
  expectedEvidenceKinds: Set<string>,
): Record<string, unknown> {
  const criterionIds = (envelope.evaluatorPipeline?.evaluators ?? [])
    .map((evaluator) => isRecord(evaluator.config) ? evaluator.config.criterionId : undefined)
    .filter((criterionId): criterionId is string => typeof criterionId === "string" && criterionId.trim().length > 0);
  const recordSchema = {
    type: "object",
    required: ["id", "evidenceKind"],
    properties: {
      id: { type: "string", minLength: 1 },
      evidenceKind: { type: "string", enum: [...expectedEvidenceKinds] },
    },
    additionalProperties: true,
  };
  const criterionSchema = {
    type: "object",
    required: ["criterionId", "verdict", "evidenceRefs", "findings"],
    properties: {
      criterionId: { type: "string", minLength: 1 },
      verdict: { type: "string", enum: ["passed", "failed", "blocked"] },
      evidenceRefs: { type: "array", items: { type: "string", minLength: 1 } },
      findings: { type: "array", items: { type: "string" } },
    },
    additionalProperties: true,
  };
  return {
    type: "object",
    required: ["artifact", "progress", "metrics"],
    properties: {
      artifact: {
        type: "object",
        required: [...new Set([
          ...requiredFields,
          ...(criterionIds.length > 0 ? ["verifiedArtifactRefs"] : []),
          "evidenceRecords",
          "criteriaResults",
        ])],
        properties: {
          verifiedArtifactRefs: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
          evidenceRecords: { type: "array", minItems: expectedEvidenceKinds.size, items: recordSchema },
          criteriaResults: { type: "array", minItems: criterionIds.length, items: criterionSchema },
        },
        additionalProperties: true,
      },
      progress: { type: "array", items: { type: "string" } },
      metrics: { type: "object" },
    },
    additionalProperties: false,
  };
}

function expectedEvidenceKindsFromEnvelope(envelope: TaskEnvelopeV2): Set<string> {
  return new Set(envelope.evaluatorPipeline?.evaluators.flatMap((evaluator) => {
    const config = isRecord(evaluator.config) ? evaluator.config : {};
    return Array.isArray(config.expectedEvidenceKinds)
      ? config.expectedEvidenceKinds.filter((kind): kind is string => typeof kind === "string")
      : [];
  }) ?? []);
}

function commandOutputEvidenceRequired(envelope: TaskEnvelopeV2): boolean {
  if (expectedEvidenceKindsFromEnvelope(envelope).has("command-output")) return true;
  return envelope.artifactContracts.some((contract) => contract.evidenceKinds?.includes("command-output"));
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

  const requiredMounts = envelope.skills.flatMap((skill) => skill.requiredMounts);
  if (requiredMounts.includes("/workspace/repo")) return "/workspace/repo";
  const mountedWorkspace = requiredMounts.find((mount) => mount.startsWith("/workspace/"));
  if (mountedWorkspace) return mountedWorkspace;

  if (workspaceHandle) return "/workspace/repo";
  return process.cwd();
}

function workspaceDirective(cwd: string, envelope: TaskEnvelopeV2): string[] {
  if (!cwd.startsWith("/workspace/")) return [];
  const browserSession = browserCliSessionName(envelope);
  const browserProfile = `${cwd}/.playwright-profile-${browserSession}`;
  return [
    `Execution workspace: ${cwd}`,
    `The harness starts command execution in ${cwd}; use that working directory directly. Do not prefix commands with cd ${cwd} && or any other shell chain.`,
    `Edit and test only the mounted target repository under ${cwd}. Do not modify /app; /app is the Southstar runner image, not the target repository.`,
    `For browser verification, this task's isolated Playwright session is ${browserSession}. Set HOME=${cwd} on every playwright-cli command and include -s=${browserSession} on every command; open with --persistent --profile ${browserProfile}. Never use the shared default session, a shared profile, or playwright-cli close-all; close only this task's -s=${browserSession} session.`,
    `Issue each playwright-cli command as one direct command and do not first run an unprefixed command and retry it.`,
  ];
}

function browserCliSessionName(envelope: TaskEnvelopeV2): string {
  const identity = `${envelope.runId}-${envelope.taskId}`
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `southstar-${identity.slice(-96)}`;
}

async function createDefaultPiSdkSession(input: PiSdkHarnessSessionInput): Promise<PiSdkHarnessSession> {
  const pi = await import("@earendil-works/pi-coding-agent");
  const result = await pi.createAgentSession({
    cwd: input.cwd,
    ...(input.tools !== undefined
      ? input.tools.length > 0
        ? { tools: input.tools }
        : { noTools: "all" as const }
      : {}),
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

async function runPromptAndCollectAssistantText(
  session: PiSdkHarnessSession,
  prompt: string,
  timeoutMs: number,
  onDelta?: (text: string) => void | Promise<void>,
): Promise<{ text: string; commandExecutions: HarnessCommandExecution[] }> {
  let finalText = "";
  let lastStreamedText = "";
  const pendingBashCommands = new Map<string, string>();
  const commandExecutions: HarnessCommandExecution[] = [];
  let unsubscribe: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const done = new Promise<string>((resolve, reject) => {
    const listener = (event: unknown) => {
      captureBashExecutionEvent(event, pendingBashCommands, commandExecutions);
      const text = assistantTextFromEvent(event);
      if (text) {
        finalText = text;
        const delta = text.startsWith(lastStreamedText) ? text.slice(lastStreamedText.length) : text;
        if (delta) void onDelta?.(delta);
        lastStreamedText = text;
      }
      if (isRecord(event) && event.type === "agent_end") {
        resolve(finalText);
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
    const text = await Promise.race([promptAndDone, timeout]);
    if (!text.trim()) throw new Error("Pi SDK harness returned empty assistant text");
    return { text, commandExecutions };
  } finally {
    if (timer) clearTimeout(timer);
    promptAndDone.catch(() => undefined);
    unsubscribe?.();
  }
}

function captureBashExecutionEvent(
  event: unknown,
  pendingBashCommands: Map<string, string>,
  commandExecutions: HarnessCommandExecution[],
): void {
  if (!isRecord(event)) return;
  const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : undefined;
  if (!toolCallId) return;

  if (event.type === "tool_execution_start" && event.toolName === "bash" && isRecord(event.args)) {
    const command = typeof event.args.command === "string" ? event.args.command.trim() : "";
    if (command) pendingBashCommands.set(toolCallId, command);
    return;
  }

  if (event.type !== "tool_execution_end") return;
  const command = pendingBashCommands.get(toolCallId);
  if (!command) return;
  const ok = event.isError !== true;
  commandExecutions.push({
    ref: command,
    command,
    status: ok ? "passed" : "failed",
    ok,
  });
  pendingBashCommands.delete(toolCallId);
}

function mergeObservedCommandEvidence(
  observed: HarnessCommandExecution[],
  reported: unknown,
): Array<HarnessCommandExecution | Record<string, unknown>> {
  const reportedCommands = Array.isArray(reported)
    ? reported.filter((item): item is Record<string, unknown> => isRecord(item))
    : [];
  if (reportedCommands.length === 0) return observed;

  return observed.map((execution) => {
    const report = reportedCommands.find((item) => commandText(item.command) === execution.command);
    if (!report) return execution;
    const metadata = reportedCommandEvidenceMetadata(report);
    return Object.keys(metadata).length > 0 ? { ...execution, ...metadata } : execution;
  });
}

function reportedCommandEvidenceMetadata(report: Record<string, unknown>): Record<string, unknown> {
  const metadata: Record<string, unknown> = {};
  for (const key of ["id", "evidenceRef", "artifactRef", "resourceKey", "path", "url"]) {
    const value = report[key];
    if (typeof value === "string" && value.trim()) metadata[key] = value.trim();
  }
  if (report.evidenceKind === "command-output") metadata.evidenceKind = report.evidenceKind;
  return metadata;
}

function commandText(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (Array.isArray(value) && value.every((part): part is string => typeof part === "string" && part.length > 0)) {
    return value.join(" ");
  }
  return undefined;
}

function parseHarnessResult(raw: string): HarnessRunResult {
  const parsed = parseAssistantJson(raw);
  if (!isRecord(parsed) || !isRecord(parsed.artifact)) {
    throw new Error("Pi agent returned invalid result: expected a JSON object with a top-level artifact object");
  }
  return {
    artifact: parsed.artifact,
    progress: progressArray(parsed.progress),
    metrics: metricsFrom(parsed.metrics),
  };
}

function parseAssistantJson(raw: string): unknown {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  const candidate = fenced?.[1]?.trim() ?? (trimmed.startsWith("{") && trimmed.endsWith("}") ? trimmed : undefined);
  if (!candidate) return undefined;
  try {
    return JSON.parse(candidate);
  } catch {
    return undefined;
  }
}

function primaryArtifactContract(envelope: TaskEnvelopeV2): { id?: string; requiredFields: string[] } | undefined {
  const preferredRef = envelope.evaluatorPipeline?.artifactContractRefs?.[0];
  if (preferredRef) {
    const contract = envelope.artifactContracts.find((item) => item.id === preferredRef || item.libraryObjectRef === preferredRef);
    if (!contract) throw new Error(`evaluator pipeline artifact contract not found: ${preferredRef}`);
    return { id: contract.id, requiredFields: contract.requiredFields };
  }
  if (envelope.artifactContracts.length === 0) return undefined;
  return {
    requiredFields: [...new Set(envelope.artifactContracts.flatMap((contract) => contract.requiredFields))],
  };
}

function progressArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  if (typeof value === "string" && value.trim()) return [value.trim()];
  return [];
}

function metricsFrom(value: unknown): HarnessRunResult["metrics"] {
  if (!isRecord(value)) return undefined;
  return {
    durationMs: numberOrUndefined(value.durationMs),
    toolCalls: numberOrUndefined(value.toolCalls),
    retryCount: numberOrUndefined(value.retryCount),
    tokens: numberOrUndefined(value.tokens),
    costMicrosUsd: numberOrUndefined(value.costMicrosUsd),
  };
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

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
