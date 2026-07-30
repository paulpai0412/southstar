import type {
  AgentProfile,
  ArtifactContract,
  ContextPolicyDefinition,
  EvaluatorPipelineDefinition,
  MemoryPolicyDefinition,
  RoleDefinition,
  SessionPolicyDefinition,
  WorkspacePolicyDefinition,
} from "../../../src/v2/design-library/runtime-types.ts";
import { freezeTaskResultContract } from "../../../src/v2/agent-runner/task-result-contract.ts";
import type { FrozenTaskResultContract } from "../../../src/v2/agent-runner/task-result-contract.ts";

export function makerRole(): RoleDefinition {
  return {
    id: "maker",
    responsibility: "Implement the feature with tests and documentation.",
    defaultAgentProfileRef: "software-maker-pi",
    allowedAgentProfileRefs: ["software-maker-pi"],
    artifactInputs: [],
    artifactOutputs: ["implementation_report"],
    stopAuthority: "can-suggest",
  };
}

export function makerAgentProfile(): AgentProfile {
  return {
    id: "software-maker-pi",
    name: "Software Maker",
    provider: "pi",
    model: "pi-agent-default",
    harnessRef: "pi",
    agentsMdRefs: [],
    promptTemplateRef: "software-maker",
    skillRefs: ["skill.software-implementation"],
    mcpGrantRefs: ["mcp.filesystem-workspace"],
    vaultLeasePolicyRefs: [],
    memoryScopes: ["software", "project"],
    contextPolicyRef: "policy.software-context-default",
    sessionPolicyRef: "policy.software-session-default",
    toolPolicy: {
      allowedTools: ["workspace-read", "workspace-write", "shell-command"],
      deniedTools: [],
      requiresApprovalFor: [],
    },
    budgetPolicy: {
      maxInputTokens: 12_000,
      maxOutputTokens: 4_000,
      maxWallTimeSeconds: 600,
    },
  };
}

export function implementationReportContract(): ArtifactContract {
  return {
    id: "implementation_report",
    artifactType: "implementation-report",
    schemaRef: "schema.implementation-report.v1",
    payloadSchema: {
      type: "object",
      required: ["summary"],
      properties: { summary: { type: "string", minLength: 1 } },
      additionalProperties: false,
    },
    mediaTypes: ["application/json"],
    provenanceRequirements: ["task-callback"],
    libraryObjectRef: "artifact.implementation_report",
    libraryVersionRef: "artifact.implementation_report@v1",
  };
}

export function implementationResultContract(ownerTaskId: string): FrozenTaskResultContract {
  const artifact = implementationReportContract();
  return freezeTaskResultContract({
    outputBinding: {
      id: `output:${ownerTaskId}`,
      ownerTaskId,
      artifactContractRef: artifact.id,
      artifactContractVersionRef: artifact.libraryVersionRef,
      schemaRef: artifact.schemaRef,
      payloadSchema: artifact.payloadSchema,
    },
    observationBindings: [],
    decisionBindings: [],
  });
}

export function emptyTaskResultContract(): FrozenTaskResultContract {
  return freezeTaskResultContract({ observationBindings: [], decisionBindings: [] });
}

export function softwareFeatureQualityPipeline(): EvaluatorPipelineDefinition {
  return {
    id: "software-feature-quality",
    evaluators: [],
  };
}

export function contextPolicy(): ContextPolicyDefinition {
  return {
    id: "policy.software-context-default",
    maxInputTokens: 12_000,
    memoryPolicyRef: "policy.software-memory-default",
    includeAgentsMd: true,
    includeWorkspaceSummary: true,
  };
}

export function sessionPolicy(): SessionPolicyDefinition {
  return {
    id: "policy.software-session-default",
    checkpointOn: ["task-start", "artifact-accepted", "before-recovery"],
    allowFork: true,
    allowReset: true,
    allowRollback: true,
  };
}

export function memoryPolicy(): MemoryPolicyDefinition {
  return {
    id: "policy.software-memory-default",
    providerRef: "postgres",
    scopes: ["software", "project"],
    maxInjectedTokens: 1_500,
    maxCandidates: 5,
    requireWriteApproval: true,
    allowedKinds: ["preference", "architecture_decision", "domain_pattern", "failure_lesson", "artifact_summary", "workflow_learning"],
    ranking: {
      relevanceWeight: 0.5,
      recencyWeight: 0.2,
      successWeight: 0.2,
      confidenceWeight: 0.1,
    },
    compression: { strategy: "none", maxTokensPerMemory: 800 },
  };
}

export function workspacePolicy(): WorkspacePolicyDefinition {
  return {
    id: "software-workspace-default",
    provider: "git",
    snapshotAtTaskStart: true,
    snapshotAtAcceptedArtifact: true,
    forkOnCheckerReject: true,
    rollbackOnTestFailure: true,
  };
}
