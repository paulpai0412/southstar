import type { EvaluatorPipelineDefinition } from "../design-library/runtime-types.ts";
import type { ContextPacket } from "../context/types.ts";

type BrowserCliEvidenceInput = {
  artifact: Record<string, unknown>;
  expectedEvidenceKinds: Iterable<string>;
  /**
   * Commands explicitly claimed by the Criterion's evidenceRefs. Exploratory
   * commands may fail after the required proof has already been captured; a
   * failure is blocking only when that command is itself claimed as evidence.
   */
  claimedCommandRefs?: ReadonlySet<string>;
};

type RuntimeCommandExecution = {
  command: string;
  status?: string;
  ok?: boolean;
};

export function browserEvidenceExecutionOwner(input: {
  taskId: string;
  context?: ContextPacket["goalRequirementContext"];
  pipeline?: EvaluatorPipelineDefinition;
}): boolean {
  const requirements = input.context?.requirements ?? [];
  if (requirements.some((requirement) => (
    requirement.evidenceTaskIds?.includes(input.taskId)
    && requirement.requiredEvidenceKinds.some((kind) => kind === "url" || kind === "screenshot")
  ))) return true;

  const browserEvaluators = (input.pipeline?.evaluators ?? []).filter((evaluator) => (
    isRecord(evaluator.config) && evaluator.config.verificationMode === "browser_interaction"
  ));
  if (browserEvaluators.length === 0) return false;
  return browserEvaluators.some((evaluator) => {
    const requirementId = isRecord(evaluator.config) && typeof evaluator.config.requirementId === "string"
      ? evaluator.config.requirementId
      : undefined;
    const criterionId = isRecord(evaluator.config) && typeof evaluator.config.criterionId === "string"
      ? evaluator.config.criterionId
      : undefined;
    const requirement = requirements.find((candidate) => (
      (requirementId ? candidate.id === requirementId : false)
      || (criterionId ? candidate.criterionIds.includes(criterionId) : false)
    ));
    return Boolean(requirement) && !requirement.evidenceTaskIds?.some((taskId) => taskId !== input.taskId);
  });
}

export function hasUpstreamBrowserEvidenceOwner(input: {
  taskId: string;
  context?: ContextPacket["goalRequirementContext"];
  pipeline?: EvaluatorPipelineDefinition;
}): boolean {
  const browserEvaluators = (input.pipeline?.evaluators ?? []).filter((evaluator) => (
    isRecord(evaluator.config) && evaluator.config.verificationMode === "browser_interaction"
  ));
  if (browserEvaluators.length === 0) return false;
  const requirements = input.context?.requirements ?? [];
  return browserEvaluators.every((evaluator) => {
    const requirementId = isRecord(evaluator.config) && typeof evaluator.config.requirementId === "string"
      ? evaluator.config.requirementId
      : undefined;
    const criterionId = isRecord(evaluator.config) && typeof evaluator.config.criterionId === "string"
      ? evaluator.config.criterionId
      : undefined;
    const requirement = requirements.find((candidate) => (
      (requirementId ? candidate.id === requirementId : false)
      || (criterionId ? candidate.criterionIds.includes(criterionId) : false)
    ));
    return Boolean(requirement?.evidenceTaskIds?.some((taskId) => taskId !== input.taskId));
  });
}

export function browserEvidenceExpectedKinds(input: {
  taskId: string;
  context?: ContextPacket["goalRequirementContext"];
  pipeline?: EvaluatorPipelineDefinition;
}): string[] {
  const contextKinds = (input.context?.requirements ?? [])
    .filter((requirement) => requirement.evidenceTaskIds?.includes(input.taskId))
    .flatMap((requirement) => requirement.requiredEvidenceKinds);
  const pipelineKinds = (input.pipeline?.evaluators ?? [])
    .filter((evaluator) => isRecord(evaluator.config) && evaluator.config.verificationMode === "browser_interaction")
    .flatMap((evaluator) => {
      const config = evaluator.config as Record<string, unknown>;
      return Array.isArray(config.expectedEvidenceKinds)
        ? config.expectedEvidenceKinds.filter((kind): kind is string => typeof kind === "string" && kind.trim().length > 0)
        : [];
    });
  return [...new Set([...contextKinds, ...pipelineKinds])];
}

const NAVIGATION_COMMANDS = new Set(["open", "goto"]);
const OBSERVATION_COMMANDS = new Set([
  "snapshot",
  "find",
  "eval",
  "run-code",
  "screenshot",
  "console",
]);

export function browserCliEvidenceFindings(input: BrowserCliEvidenceInput): string[] {
  const executions = runtimeCommandExecutions(input.artifact);
  const directExecutions = executions.flatMap((execution) => {
    const cliCommand = directPlaywrightCliCommand(execution.command);
    return cliCommand ? [{ ...execution, cliCommand }] : [];
  });
  const successfulCommands = new Set(directExecutions
    .filter((execution) => execution.ok === true && execution.status === "passed")
    .map((execution) => execution.cliCommand));
  const findings: string[] = [];

  if (![...NAVIGATION_COMMANDS].some((command) => successfulCommands.has(command))) {
    findings.push("browser interaction requires a successful direct playwright-cli navigation command");
  }
  if (![...OBSERVATION_COMMANDS].some((command) => successfulCommands.has(command))) {
    findings.push("browser interaction requires a successful direct playwright-cli observation command");
  }
  if (
    new Set(input.expectedEvidenceKinds).has("screenshot")
    && !successfulCommands.has("screenshot")
  ) {
    findings.push("browser interaction requires a successful direct playwright-cli screenshot command");
  }
  for (const execution of executions) {
    if (
      !directPlaywrightCliCommand(execution.command)
      && containsPlaywrightCliInvocation(execution.command)
    ) {
      findings.push(`playwright-cli command must be direct and unchained: ${execution.command}`);
    }
  }
  for (const execution of directExecutions) {
    if (
      (execution.ok === false || execution.status === "failed")
      && (!input.claimedCommandRefs || input.claimedCommandRefs.has(execution.command))
    ) {
      findings.push(`playwright-cli command failed: ${execution.command}`);
    }
  }
  return findings;
}

export function claimedBrowserCommandRefs(
  artifact: Record<string, unknown>,
  evidenceRefs: Iterable<string>,
): ReadonlySet<string> {
  const claimed = new Set(evidenceRefs);
  const commands = new Set<string>();
  if (!Array.isArray(artifact.evidenceRecords)) return commands;
  for (const value of artifact.evidenceRecords) {
    if (!isRecord(value)) continue;
    if (typeof value.id !== "string" || !claimed.has(value.id)) continue;
    if (value.evidenceKind !== "command-output" || typeof value.command !== "string") continue;
    const command = value.command.trim();
    if (command.length > 0) commands.add(command);
  }
  return commands;
}

function runtimeCommandExecutions(artifact: Record<string, unknown>): RuntimeCommandExecution[] {
  if (!Array.isArray(artifact.runtimeCommandExecutions)) return [];
  return artifact.runtimeCommandExecutions.flatMap((value) => {
    if (!isRecord(value) || typeof value.command !== "string") return [];
    return [{
      command: value.command.trim(),
      status: typeof value.status === "string" ? value.status : undefined,
      ok: typeof value.ok === "boolean" ? value.ok : undefined,
    }];
  });
}

function directPlaywrightCliCommand(command: string): string | undefined {
  if (
    command.includes("\n")
    || command.includes("\r")
    || command.includes("&&")
    || command.includes("||")
    || command.includes(";")
    || command.includes("|")
    || command.includes("`")
    || command.includes("$(")
  ) {
    return undefined;
  }
  const normalized = command.trim()
    .replace(/\s+\d>&\d\s*$/, "")
    .replace(/\s+(?:\d?>{1,2}|\d?<<?)\s+(?:"[^"]*"|'[^']*'|\S+)\s*$/, "")
    .replace(/^(?:(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+))\s+)+/, "")
    .trim();
  const tokens = normalized.split(/\s+/).filter(Boolean);
  if (tokens.shift() !== "playwright-cli") return undefined;

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token === "--help" || token === "-h" || token === "--version" || token === "-v") {
      return undefined;
    }
    if (token === "-s" || token === "--session" || token === "-b" || token === "--browser") {
      index += 1;
      continue;
    }
    if (token.startsWith("-")) continue;
    return token.match(/^[a-z][a-z0-9-]*$/)?.[0];
  }
  return undefined;
}

function containsPlaywrightCliInvocation(command: string): boolean {
  return /(?:^|&&|\|\||;|\|)[ \t]*(?:\/[^\s]+\/)?playwright-cli(?:\s|$)/m.test(command);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
