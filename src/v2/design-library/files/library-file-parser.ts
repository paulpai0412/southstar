import { createHash } from "node:crypto";
import { unsupportedPiRuntimeToolNames } from "../../harness/pi-runtime-tools.ts";
import type { LibraryDefinitionKind } from "../types.ts";
import type {
  LibraryFileKind,
  LibraryFileParseResult,
  LibraryFileRecord,
  LibraryFileValidationIssue,
} from "./library-file-types.ts";
import {
  normalizeLibraryImportCandidateKindFields,
} from "../importers/library-import-candidate-schema.ts";
import { assertJsonSchema } from "../json-schema.ts";

type ParsedContent =
  | { ok: true; data: Record<string, unknown>; body: string }
  | { ok: false; issues: LibraryFileValidationIssue[] };

const OBJECT_ARRAY_KEYS = new Set(["nodes", "edges"]);

const FILE_FORMATS: Array<{
  suffix: string;
  kind: LibraryFileKind;
  objectKind: LibraryDefinitionKind;
  schemaVersion: string;
}> = [
  {
    suffix: ".agent.md",
    kind: "agent",
    objectKind: "agent_definition",
    schemaVersion: "southstar.library.agent_definition_file.v1",
  },
  {
    suffix: ".skill.md",
    kind: "skill",
    objectKind: "skill_spec",
    schemaVersion: "southstar.library.skill_spec_file.v1",
  },
  {
    suffix: ".tool.yaml",
    kind: "tool",
    objectKind: "tool_definition",
    schemaVersion: "southstar.library.tool_definition_file.v2",
  },
  {
    suffix: ".mcp.yaml",
    kind: "mcp",
    objectKind: "mcp_tool_grant",
    schemaVersion: "southstar.library.mcp_grant_file.v1",
  },
  {
    suffix: ".vault.yaml",
    kind: "vault",
    objectKind: "vault_lease_policy",
    schemaVersion: "southstar.library.vault_lease_policy_file.v1",
  },
  {
    suffix: ".profile.yaml",
    kind: "generated_profile",
    objectKind: "agent_profile",
    schemaVersion: "southstar.library.generated_agent_profile_file.v1",
  },
  {
    suffix: ".workflow.yaml",
    kind: "workflow_template",
    objectKind: "workflow_template",
    schemaVersion: "southstar.library.workflow_template_file.v1",
  },
  {
    suffix: ".capability.yaml",
    kind: "capability",
    objectKind: "capability_spec",
    schemaVersion: "southstar.library.capability_spec_file.v1",
  },
  {
    suffix: ".artifact.yaml",
    kind: "artifact",
    objectKind: "artifact_contract",
    schemaVersion: "southstar.library.artifact_contract_file.v2",
  },
  {
    suffix: ".domain.yaml",
    kind: "domain",
    objectKind: "domain_taxonomy",
    schemaVersion: "southstar.library.domain_taxonomy_file.v1",
  },
  {
    suffix: ".evaluator.yaml",
    kind: "evaluator",
    objectKind: "evaluator_profile",
    schemaVersion: "southstar.library.evaluator_profile_file.v2",
  },
  {
    suffix: ".policy.yaml",
    kind: "policy",
    objectKind: "policy_bundle",
    schemaVersion: "southstar.library.policy_bundle_file.v1",
  },
];

const VALID_STATUSES = new Set<LibraryFileRecord["status"]>(["draft", "approved", "deprecated", "blocked", "invalid"]);

export function parseLibraryFileContent(input: { path: string; content: string }): LibraryFileParseResult {
  const format = FILE_FORMATS.find((candidate) => input.path.endsWith(candidate.suffix));
  if (!format) {
    return { ok: false, issues: [error("path", `unsupported library file path: ${input.path}`, "unsupported_file_type")] };
  }

  const parsed = input.path.endsWith(".md")
    ? parseMarkdownWithFrontmatter(input.content)
    : parseSimpleYaml(input.content);
  if (!parsed.ok) return parsed;

  const issues: LibraryFileValidationIssue[] = [];
  const schemaVersion = stringValue(parsed.data.schemaVersion);
  const id = stringValue(parsed.data.id);
  const title = stringValue(parsed.data.title);
  const scope = stringValue(parsed.data.scope);
  const status = stringValue(parsed.data.status);

  if (!schemaVersion) {
    issues.push(error("schemaVersion", "schemaVersion is required", "schema_required"));
  } else if (schemaVersion !== format.schemaVersion) {
    issues.push(error("schemaVersion", `schemaVersion must be ${format.schemaVersion}`, "schema_unsupported"));
  }

  if (!id) issues.push(error("id", "id is required", "id_required"));
  if (!title) issues.push(error("title", "title is required", "title_required"));
  if (!scope) issues.push(error("scope", "scope is required", "scope_required"));
  if (!status) {
    issues.push(error("status", "status is required", "status_required"));
  } else if (!VALID_STATUSES.has(status as LibraryFileRecord["status"])) {
    issues.push(error("status", `status is not supported: ${status}`, "status_unsupported"));
  }

  if (format.kind === "tool") {
    const runtimeToolNames = parsed.data.runtimeToolNames;
    if (
      !Array.isArray(runtimeToolNames)
      || runtimeToolNames.length === 0
      || runtimeToolNames.some((value) => typeof value !== "string" || value.trim().length === 0)
    ) {
      issues.push(error(
        "runtimeToolNames",
        "runtimeToolNames must contain at least one executable harness tool name",
        "runtime_tool_binding_required",
      ));
    } else {
      const unsupportedRuntimeToolNames = unsupportedPiRuntimeToolNames(runtimeToolNames);
      if (unsupportedRuntimeToolNames.length > 0) {
        issues.push(error(
          "runtimeToolNames",
          `runtimeToolNames contains tools unsupported by the Pi harness: ${unsupportedRuntimeToolNames.join(", ")}`,
          "runtime_tool_binding_unsupported",
        ));
      }
    }
    const observationSchemaRefs = parsed.data.observationSchemaRefs;
    if (!Array.isArray(observationSchemaRefs) || observationSchemaRefs.length === 0
      || observationSchemaRefs.some((value) => typeof value !== "string" || value.trim().length === 0)) {
      issues.push(error("observationSchemaRefs", "observationSchemaRefs must contain at least one schema ref", "observation_schema_ref_required"));
    }
  }

  if (format.kind === "artifact") {
    try {
      assertJsonSchema(parsed.data.payloadSchema, "payloadSchema");
    } catch (cause) {
      issues.push(error("payloadSchema", cause instanceof Error ? cause.message : String(cause), "payload_schema_invalid"));
    }
    for (const key of ["mediaTypes", "provenanceRequirements"]) {
      if (!isNonEmptyStringArray(parsed.data[key])) issues.push(error(key, `${key} must be a non-empty string array`, "artifact_contract_field_invalid"));
    }
  }

  if (format.kind === "evaluator") {
    if (!isNonEmptyStringArray(parsed.data.validatesArtifactRefs)) {
      issues.push(error("validatesArtifactRefs", "validatesArtifactRefs must be a non-empty string array", "evaluator_contract_field_invalid"));
    }
    if (!Array.isArray(parsed.data.verificationProcedures) || parsed.data.verificationProcedures.length === 0) {
      issues.push(error("verificationProcedures", "verificationProcedures must be a non-empty array", "evaluator_contract_field_invalid"));
    }
  }

  if (format.kind === "policy") {
    validatePolicyDefinition(parsed.data, issues);
  }

  if (id && (format.kind === "artifact" || format.kind === "evaluator")) {
    try {
      const candidateDefinition: Record<string, unknown> = {
        objectKey: id,
        kind: format.kind,
        title: title ?? id,
        scope: scope ?? "invalid",
      };
      const hostOwnedFields = new Set([
        "schemaVersion", "id", "title", "scope", "status",
        "importDraftId", "importCandidateKey", "importSourcePath",
      ]);
      for (const [key, value] of Object.entries(parsed.data)) {
        if (!hostOwnedFields.has(key)) candidateDefinition[key] = value;
      }
      normalizeLibraryImportCandidateKindFields(candidateDefinition, format.kind, id, { surface: "library_file" });
    } catch (cause) {
      issues.push(error(
        format.kind,
        cause instanceof Error ? cause.message : String(cause),
        `${format.kind}_contract_invalid`,
      ));
    }
  }

  const metadata = {
    status: VALID_STATUSES.has(status as LibraryFileRecord["status"])
      ? status as LibraryFileRecord["status"]
      : undefined,
    objectKey: id || undefined,
  };

  if (issues.some((issue) => issue.severity === "error")) return { ok: false, issues, metadata };

  const definition = { ...parsed.data };
  const file: LibraryFileRecord = {
    path: input.path,
    kind: format.kind,
    objectKey: id!,
    objectKind: format.objectKind,
    id: id!,
    title: title!,
    scope: scope!,
    status: status! as LibraryFileRecord["status"],
    schemaVersion: schemaVersion!,
    frontmatter: parsed.data,
    definition,
    body: parsed.body,
    sourceHash: hash(input.content),
  };

  return { ok: true, file, issues, metadata };
}

function parseMarkdownWithFrontmatter(content: string): ParsedContent {
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(content);
  if (!match) {
    return {
      ok: false,
      issues: [error("$", "markdown library file must start with YAML frontmatter", "frontmatter_required")],
    };
  }

  const frontmatter = match[1] ?? "";
  const parsed = parseSimpleYamlObject(frontmatter);
  if (parsed.issues.length > 0) return { ok: false, issues: parsed.issues };

  return {
    ok: true,
    data: parsed.data,
    body: content.slice(match[0].length),
  };
}

function parseSimpleYaml(content: string): ParsedContent {
  const parsed = parseSimpleYamlObject(content);
  if (parsed.issues.length > 0) return { ok: false, issues: parsed.issues };
  return { ok: true, data: parsed.data, body: "" };
}

function parseSimpleYamlObject(content: string): { data: Record<string, unknown>; issues: LibraryFileValidationIssue[] } {
  const root: Record<string, unknown> = {};
  const issues: LibraryFileValidationIssue[] = [];
  const lines = content.split(/\r?\n/);
  let currentArrayKey: string | null = null;
  let currentArrayObject: Record<string, unknown> | null = null;
  let currentObjectKey: string | null = null;
  let currentNestedArrayKey: string | null = null;

  for (let index = 0; index < lines.length; index++) {
    const rawLine = lines[index]!;
    const line = rawLine.trimEnd();
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    if (line.startsWith("      - ") && currentArrayObject && currentNestedArrayKey) {
      const nested = currentArrayObject[currentNestedArrayKey];
      if (Array.isArray(nested)) nested.push(scalar(line.slice(8).trim()));
      continue;
    }

    if (line.startsWith("  - ") && currentArrayKey) {
      const item = line.slice(4).trim();
      const entry = parseKeyValue(item);
      if (entry) {
        currentArrayObject = { [entry.key]: scalar(entry.value) };
        (root[currentArrayKey] as Array<unknown>).push(currentArrayObject);
      } else if (OBJECT_ARRAY_KEYS.has(currentArrayKey)) {
        currentArrayObject = null;
        issues.push(error(currentArrayKey, `${currentArrayKey} list items must be key/value objects`, "yaml_object_array_item_invalid"));
      } else {
        currentArrayObject = null;
        (root[currentArrayKey] as Array<unknown>).push(scalar(item));
      }
      continue;
    }

    if (line.startsWith("    ") && currentArrayKey && currentArrayObject) {
      const entry = parseKeyValue(trimmed);
      if (!entry) continue;
      if (entry.value === "" && nextContentLine(lines, index)?.startsWith("      - ")) {
        currentNestedArrayKey = entry.key;
        currentArrayObject[entry.key] = [];
        continue;
      }
      currentNestedArrayKey = null;
      currentArrayObject[entry.key] = scalar(entry.value);
      continue;
    }

    if (line.startsWith("  ") && currentObjectKey) {
      const entry = parseKeyValue(trimmed);
      if (!entry) continue;
      (root[currentObjectKey] as Record<string, unknown>)[entry.key] = scalar(entry.value);
      continue;
    }

    const entry = parseKeyValue(line);
    if (!entry) continue;

    currentArrayKey = null;
    currentArrayObject = null;
    currentObjectKey = null;
    currentNestedArrayKey = null;

    if (entry.value === "") {
      const nextLine = nextContentLine(lines, index)?.trimStart();
      if (nextLine === "[]") {
        root[entry.key] = [];
      } else if (nextLine?.startsWith("- ")) {
        root[entry.key] = [];
        currentArrayKey = entry.key;
      } else {
        root[entry.key] = {};
        currentObjectKey = entry.key;
      }
      continue;
    }

    root[entry.key] = scalar(entry.value);
  }

  return { data: root, issues };
}

function nextContentLine(lines: string[], currentIndex: number): string | undefined {
  for (let index = currentIndex + 1; index < lines.length; index++) {
    const line = lines[index]!;
    if (line.trim() && !line.trimStart().startsWith("#")) return line;
  }
  return undefined;
}

function parseKeyValue(line: string): { key: string; value: string } | undefined {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let separatorIndex = -1;
  for (let index = 0; index < line.length; index++) {
    const character = line[index]!;
    if (quote === '"') {
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === '"') {
        quote = null;
      }
      continue;
    }
    if (quote === "'") {
      if (character === "'") {
        if (line[index + 1] === "'") index++;
        else quote = null;
      }
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
    } else if (character === ":") {
      separatorIndex = index;
      break;
    }
  }
  if (separatorIndex === -1) return undefined;
  const key = line.slice(0, separatorIndex).trim();
  if (!key) return undefined;
  return { key, value: line.slice(separatorIndex + 1).trim() };
}

function scalar(value: string): unknown {
  if (value === "[]") return [];
  if (value === "true") return true;
  if (value === "false") return false;
  if (/^-?(?:\d+|\d*\.\d+)(?:e[+-]?\d+)?$/i.test(value)) return Number(value);
  const normalized = value.replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1");
  if (normalized.startsWith("{") && normalized.endsWith("}")) {
    try {
      return JSON.parse(normalized) as Record<string, unknown>;
    } catch {
      // Keep malformed flow values as strings so contract validation reports the field path.
    }
  }
  return normalized;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function validatePolicyDefinition(
  value: Record<string, unknown>,
  issues: LibraryFileValidationIssue[],
): void {
  const policyKind = stringValue(value.policyKind);
  if (!policyKind || !["context", "session", "memory", "workspace"].includes(policyKind)) {
    issues.push(error("policyKind", "policyKind must be context, session, memory, or workspace", "policy_kind_required"));
    return;
  }
  const requiredKeysByPolicy: Record<string, string[]> = {
    context: ["maxInputTokens", "memoryPolicyRef", "includeAgentsMd", "includeWorkspaceSummary"],
    session: ["checkpointOn", "allowFork", "allowReset", "allowRollback"],
    memory: ["providerRef", "scopes", "maxInjectedTokens", "maxCandidates", "requireWriteApproval", "allowedKinds", "ranking", "compression"],
    workspace: ["provider", "snapshotAtTaskStart", "snapshotAtAcceptedArtifact", "forkOnCheckerReject", "rollbackOnTestFailure"],
  };
  for (const field of requiredKeysByPolicy[policyKind]!) {
    if (value[field] === undefined) issues.push(error(field, `${field} is required for ${policyKind} policy`, "policy_field_required"));
  }
  if (policyKind === "context" && typeof value.memoryPolicyRef !== "string") {
    issues.push(error("memoryPolicyRef", "memoryPolicyRef must be a non-empty string", "policy_ref_invalid"));
  }
  if (policyKind === "memory") {
    if (!isNonEmptyStringArray(value.allowedKinds)) issues.push(error("allowedKinds", "allowedKinds must be a non-empty string array", "policy_array_invalid"));
    if (!isNonEmptyStringArray(value.scopes, true)) issues.push(error("scopes", "scopes must be a string array", "policy_array_invalid"));
    if (!isRecord(value.ranking)) issues.push(error("ranking", "ranking must be an object", "policy_object_invalid"));
    if (!isRecord(value.compression)) issues.push(error("compression", "compression must be an object", "policy_object_invalid"));
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyStringArray(value: unknown, allowEmpty = false): value is string[] {
  return Array.isArray(value)
    && (allowEmpty || value.length > 0)
    && value.every((item) => typeof item === "string" && item.trim().length > 0);
}

function error(path: string, message: string, code: string): LibraryFileValidationIssue {
  return { severity: "error", path, message, code };
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
