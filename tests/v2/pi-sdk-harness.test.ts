import test from "node:test";
import assert from "node:assert/strict";
import { createPiSdkAgentHarness } from "../../src/v2/harness/pi-sdk-harness.ts";
import type { TaskEnvelopeV2 } from "../../src/v2/agent-runner/task-envelope.ts";

test("Pi SDK agent harness sends the v2 task prompt and parses assistant artifact JSON", async () => {
  const prompts: string[] = [];
  const deltas: string[] = [];
  const listeners: Array<(event: unknown) => void> = [];
  const harness = createPiSdkAgentHarness({
    onDelta: (text) => {
      deltas.push(text);
    },
    createSession: async () => ({
      subscribe: (listener: (event: unknown) => void) => {
        listeners.push(listener);
        return () => undefined;
      },
      prompt: async (prompt: string) => {
        prompts.push(prompt);
        listeners.forEach((listener) => listener({
          type: "agent_end",
          messages: [{
            role: "assistant",
            content: [{ type: "text", text: JSON.stringify({
              artifact: { summary: "implemented", commandsRun: ["npm test"], risks: ["low"] },
              progress: ["read repo", "edited cli", "ran tests"],
              metrics: { tokens: 10, costMicrosUsd: 20, toolCalls: 3, retryCount: 0 },
            }) }],
          }],
        }));
      },
    }),
  });

  const result = await harness.run({
    envelope: envelopeV2(),
    attempt: 2,
    repairInstruction: "include commandsRun",
  });

  assert.match(prompts[0], /Rendered prompt from ContextPacket/);
  assert.match(prompts[0], /include commandsRun/);
  assert.deepEqual(result.artifact, { summary: "implemented", commandsRun: ["npm test"], risks: ["low"] });
  assert.deepEqual(result.progress, ["read repo", "edited cli", "ran tests"]);
  assert.equal(result.metrics?.toolCalls, 3);
  assert.equal(deltas.join(""), JSON.stringify({
    artifact: { summary: "implemented", commandsRun: ["npm test"], risks: ["low"] },
    progress: ["read repo", "edited cli", "ran tests"],
    metrics: { tokens: 10, costMicrosUsd: 20, toolCalls: 3, retryCount: 0 },
  }));
});

test("Pi SDK agent harness uses a producer task artifact contract without an evaluator pipeline", async () => {
  const prompts: string[] = [];
  const listeners: Array<(event: unknown) => void> = [];
  const harness = createPiSdkAgentHarness({
    createSession: async () => ({
      subscribe: (listener: (event: unknown) => void) => {
        listeners.push(listener);
        return () => undefined;
      },
      prompt: async (prompt) => {
        prompts.push(prompt);
        listeners.forEach((listener) => listener({
          type: "agent_end",
          messages: [{
            role: "assistant",
            content: [{ type: "text", text: JSON.stringify({ artifact: { summary: "implemented" }, progress: ["done"] }) }],
          }],
        }));
      },
    }),
  });

  const envelope = envelopeV2();
  envelope.evaluatorPipeline = undefined;
  envelope.artifactContracts = [
    ...envelope.artifactContracts,
    { id: "implementation_evidence", artifactType: "implementation-evidence", requiredFields: ["details"], evidenceFields: [] },
  ];
  const result = await harness.run({ envelope, attempt: 1 });

  assert.deepEqual(result.artifact, { summary: "implemented" });
  assert.match(prompts[0] ?? "", /artifact must contain these fields at top level: summary, details/);
});

test("Pi SDK agent harness records browser executions for an evidence owner", async () => {
  const prompts: string[] = [];
  const listeners: Array<(event: unknown) => void> = [];
  const envelope = envelopeV2();
  envelope.contextPacket.goalRequirementContext = {
    schemaVersion: "southstar.task_goal_requirement_context.v1",
    goalContractHash: "a".repeat(64),
    targetRequirementIds: ["req-1"],
    blockingRequirementIds: ["req-1"],
    requirements: [{
      id: "req-1",
      statement: "The browser flow works.",
      blocking: true,
      acceptanceCriteria: ["The page opens."],
      expectedArtifacts: [{ mediaType: "application/json", description: "browser evidence" }],
      producerTaskIds: ["task-producer"],
      evidenceTaskIds: ["task-1"],
      evaluatorTaskIds: ["task-verifier"],
      criterionIds: ["criterion-1"],
      requiredEvidenceKinds: ["url", "screenshot"],
    }],
  };
  const harness = createPiSdkAgentHarness({
    createSession: async () => ({
      subscribe: (listener: (event: unknown) => void) => {
        listeners.push(listener);
        return () => undefined;
      },
      prompt: async (prompt: string) => {
        prompts.push(prompt);
        for (const listener of listeners) {
          listener({
            type: "tool_execution_start",
            toolCallId: "tool-open",
            toolName: "bash",
            args: { command: "playwright-cli open http://127.0.0.1:30141 --browser chromium" },
          });
          listener({
            type: "tool_execution_end",
            toolCallId: "tool-open",
            toolName: "bash",
            isError: false,
          });
          listener({
            type: "agent_end",
            messages: [{
              role: "assistant",
              content: [{ type: "text", text: JSON.stringify({
                artifact: { summary: "browser evidence" },
                progress: ["captured browser evidence"],
              }) }],
            }],
          });
        }
      },
    }),
  });

  const result = await harness.run({ envelope, attempt: 1 });

  assert.deepEqual(result.artifact.runtimeCommandExecutions, [{
    ref: "playwright-cli open http://127.0.0.1:30141 --browser chromium",
    command: "playwright-cli open http://127.0.0.1:30141 --browser chromium",
    status: "passed",
    ok: true,
  }]);
  assert.match(prompts[0] ?? "", /browser evidence owner/);
});

test("Pi SDK agent harness tells an evaluator to consume an upstream browser evidence owner", async () => {
  const prompts: string[] = [];
  const listeners: Array<(event: unknown) => void> = [];
  const envelope = browserEvaluatorEnvelope();
  const browserEvaluatorConfig = envelope.evaluatorPipeline?.evaluators[0]?.config;
  if (browserEvaluatorConfig) browserEvaluatorConfig.requirementId = "req-1";
  envelope.contextPacket.goalRequirementContext = {
    schemaVersion: "southstar.task_goal_requirement_context.v1",
    goalContractHash: "a".repeat(64),
    targetRequirementIds: ["req-1"],
    blockingRequirementIds: ["req-1"],
    requirements: [{
      id: "req-1",
      statement: "The browser flow works.",
      blocking: true,
      acceptanceCriteria: ["The page opens."],
      expectedArtifacts: [{ mediaType: "application/json", description: "browser evidence" }],
      producerTaskIds: ["task-producer"],
      evidenceTaskIds: ["task-collector"],
      evaluatorTaskIds: ["verify-feature"],
      criterionIds: ["criterion-1"],
      requiredEvidenceKinds: ["url", "screenshot"],
    }],
  };
  const harness = createPiSdkAgentHarness({
    createSession: async () => ({
      subscribe: (listener: (event: unknown) => void) => {
        listeners.push(listener);
        return () => undefined;
      },
      prompt: async (prompt: string) => {
        prompts.push(prompt);
        listeners.forEach((listener) => listener({
          type: "agent_end",
          messages: [{
            role: "assistant",
            content: [{ type: "text", text: JSON.stringify({
              artifact: {
                verdict: "passed",
                checks: [],
                evidenceRefs: ["ev-url-1"],
                summary: "verified",
                pass: true,
                safeToSave: true,
                verifiedArtifactRefs: ["artifact_ref:run-1:task-collector:attempt-1:abc"],
                commandsRun: [],
                testResults: [],
                remainingFailures: [],
                evidenceRecords: [{ id: "ev-url-1", evidenceKind: "url", url: "http://127.0.0.1:30141" }],
                criteriaResults: [{ criterionId: "criterion-1", verdict: "passed", evidenceRefs: ["ev-url-1"], findings: [] }],
              },
              progress: ["verified upstream evidence"],
            }) }],
          }],
        }));
      },
    }),
  });

  await harness.run({ envelope, attempt: 1 });

  assert.match(prompts[0] ?? "", /upstream browser evidence collector/);
  assert.doesNotMatch(prompts[0] ?? "", /execute direct playwright-cli commands in this runtime/);
});

test("Pi SDK agent harness keeps semantic browser test results separate from observed executions", async () => {
  const listeners: Array<(event: unknown) => void> = [];
  const harness = createPiSdkAgentHarness({
    createSession: async () => ({
      subscribe: (listener: (event: unknown) => void) => {
        listeners.push(listener);
        return () => undefined;
      },
      prompt: async () => {
        for (const listener of listeners) {
          listener({
            type: "tool_execution_start",
            toolCallId: "tool-open",
            toolName: "bash",
            args: { command: "playwright-cli open http://127.0.0.1:30141 --browser chromium" },
          });
          listener({
            type: "tool_execution_end",
            toolCallId: "tool-open",
            toolName: "bash",
            result: { content: [{ type: "text", text: "Page URL: http://127.0.0.1:30141" }] },
            isError: false,
          });
          listener({
            type: "agent_end",
            messages: [{
              role: "assistant",
              content: [{
                type: "text",
                text: JSON.stringify({
                  artifact: {
                    summary: "browser checked",
                    commandsRun: ["echo not-observed"],
                    testResults: [{ command: "echo not-observed", status: "passed" }],
                  },
                  progress: ["checked browser"],
                }),
              }],
            }],
          });
        }
      },
    }),
  });

  const result = await harness.run({ envelope: browserEvaluatorEnvelope(), attempt: 1 });
  const expected = [{
    ref: "playwright-cli open http://127.0.0.1:30141 --browser chromium",
    command: "playwright-cli open http://127.0.0.1:30141 --browser chromium",
    status: "passed",
    ok: true,
  }];

  assert.deepEqual(result.artifact.runtimeCommandExecutions, expected);
  assert.deepEqual(result.artifact.commandsRun, expected);
  assert.deepEqual(result.artifact.testResults, [{ command: "echo not-observed", status: "passed" }]);
});

test("Pi SDK agent harness preserves only reported evidence metadata attached to observed commands", async () => {
  const listeners: Array<(event: unknown) => void> = [];
  const observedCommand = "HOME=/workspace/repo playwright-cli -s=r1verify snapshot";
  const harness = createPiSdkAgentHarness({
    createSession: async () => ({
      subscribe: (listener: (event: unknown) => void) => {
        listeners.push(listener);
        return () => undefined;
      },
      prompt: async () => {
        listeners.forEach((listener) => {
          listener({
            type: "tool_execution_start",
            toolCallId: "tool-snapshot",
            toolName: "bash",
            args: { command: observedCommand },
          });
          listener({
            type: "tool_execution_end",
            toolCallId: "tool-snapshot",
            toolName: "bash",
            result: { content: [{ type: "text", text: "snapshot" }] },
            isError: false,
          });
          listener({
            type: "agent_end",
            messages: [{
              role: "assistant",
              content: [{
                type: "text",
                text: JSON.stringify({
                  artifact: {
                    summary: "browser checked",
                    commandsRun: [
                      {
                        id: "ev-command-snapshot",
                        evidenceKind: "command-output",
                        command: ["HOME=/workspace/repo", "playwright-cli", "-s=r1verify", "snapshot"],
                        status: "failed",
                        output: "untrusted report status",
                      },
                      {
                        id: "ev-command-not-observed",
                        evidenceKind: "command-output",
                        command: "echo not-observed",
                        status: "passed",
                      },
                    ],
                  },
                }),
              }],
            }],
          });
        });
      },
    }),
  });

  const result = await harness.run({ envelope: browserEvaluatorEnvelope(), attempt: 1 });

  assert.deepEqual(result.artifact.runtimeCommandExecutions, [{
    ref: observedCommand,
    command: observedCommand,
    status: "passed",
    ok: true,
  }]);
  assert.deepEqual(result.artifact.commandsRun, [{
    ref: observedCommand,
    command: observedCommand,
    status: "passed",
    ok: true,
    id: "ev-command-snapshot",
    evidenceKind: "command-output",
  }]);
});

test("Pi SDK agent harness does not turn failed setup commands into browser test results", async () => {
  const listeners: Array<(event: unknown) => void> = [];
  const harness = createPiSdkAgentHarness({
    createSession: async () => ({
      subscribe: (listener: (event: unknown) => void) => {
        listeners.push(listener);
        return () => undefined;
      },
      prompt: async () => {
        listeners.forEach((listener) => {
          listener({
            type: "tool_execution_start",
            toolCallId: "tool-install",
            toolName: "bash",
            args: { command: "playwright-cli install-browser chromium" },
          });
          listener({
            type: "tool_execution_end",
            toolCallId: "tool-install",
            toolName: "bash",
            result: { content: [{ type: "text", text: "browser install failed" }] },
            isError: true,
          });
          listener({
            type: "agent_end",
            messages: [{
              role: "assistant",
              content: [{
                type: "text",
                text: JSON.stringify({
                  artifact: { summary: "browser checked" },
                  progress: ["checked browser"],
                }),
              }],
            }],
          });
        });
      },
    }),
  });

  const result = await harness.run({ envelope: browserEvaluatorEnvelope(), attempt: 1 });

  assert.equal(result.artifact.testResults, undefined);
  assert.deepEqual(result.artifact.commandsRun, [{
    ref: "playwright-cli install-browser chromium",
    command: "playwright-cli install-browser chromium",
    status: "failed",
    ok: false,
  }]);
});

test("Pi SDK agent harness marks runner sessions as internal workflow sessions", async () => {
  const listeners: Array<(event: unknown) => void> = [];
  const metadata: Array<{ customType: string; data: unknown }> = [];
  const harness = createPiSdkAgentHarness({
    createSession: async () => ({
      sessionManager: {
        appendCustomEntry: (customType: string, data: unknown) => metadata.push({ customType, data }),
      },
      subscribe: (listener: (event: unknown) => void) => {
        listeners.push(listener);
        return () => undefined;
      },
      prompt: async () => {
        listeners.forEach((listener) => listener({
          type: "agent_end",
          messages: [{
            role: "assistant",
            content: [{ type: "text", text: JSON.stringify({
              artifact: { summary: "implemented", commandsRun: [], risks: [] },
              progress: ["done"],
            }) }],
          }],
        }));
      },
    }),
  });

  await harness.run({ envelope: envelopeV2(), attempt: 1 });

  assert.deepEqual(metadata, [{
    customType: "southstar.session.kind",
    data: { kind: "workflow", visibility: "internal" },
  }]);
});

test("Pi SDK agent harness disposes SDK sessions after successful runs", async () => {
  const listeners: Array<(event: unknown) => void> = [];
  let disposed = 0;
  const harness = createPiSdkAgentHarness({
    createSession: async () => ({
      subscribe: (listener: (event: unknown) => void) => {
        listeners.push(listener);
        return () => undefined;
      },
      prompt: async () => {
        listeners.forEach((listener) => listener({
          type: "agent_end",
          messages: [{
            role: "assistant",
            content: [{ type: "text", text: JSON.stringify({ artifact: { summary: "done" }, progress: ["ok"] }) }],
          }],
        }));
      },
      dispose: () => {
        disposed += 1;
      },
    }),
  });

  await harness.run({ envelope: envelopeV2(), attempt: 1 });

  assert.equal(disposed, 1);
});

test("Pi SDK agent harness aborts and disposes SDK sessions after failed runs", async () => {
  let aborted = 0;
  let disposed = 0;
  const harness = createPiSdkAgentHarness({
    createSession: async () => ({
      subscribe: () => () => undefined,
      prompt: async () => {
        throw new Error("prompt failed");
      },
      abort: () => {
        aborted += 1;
      },
      dispose: () => {
        disposed += 1;
      },
    }),
  });

  await assert.rejects(
    () => harness.run({ envelope: envelopeV2(), attempt: 1 }),
    /prompt failed/,
  );

  assert.equal(aborted, 1);
  assert.equal(disposed, 1);
});

test("Pi SDK agent harness rejects incidental JSON from prose", async () => {
  const listeners: Array<(event: unknown) => void> = [];
  const harness = createPiSdkAgentHarness({
    createSession: async () => ({
      subscribe: (listener: (event: unknown) => void) => {
        listeners.push(listener);
        return () => undefined;
      },
      prompt: async () => {
        listeners.forEach((listener) => listener({
          type: "agent_end",
          messages: [{
            role: "assistant",
            content: [{ type: "text", text: "I inspected package.json: {\"name\":\"@southstar/runtime\"}. No edits were needed." }],
          }],
        }));
      },
    }),
  });

  await assert.rejects(
    () => harness.run({ envelope: envelopeV2WithImplementationReport(), attempt: 1 }),
    /expected a JSON object with a top-level artifact object/,
  );
});

test("Pi SDK agent harness keeps nested verification payloads outside the top-level contract", async () => {
  const listeners: Array<(event: unknown) => void> = [];
  const harness = createPiSdkAgentHarness({
    createSession: async () => ({
      subscribe: (listener: (event: unknown) => void) => {
        listeners.push(listener);
        return () => undefined;
      },
      prompt: async () => {
        listeners.forEach((listener) => listener({
          type: "agent_end",
          messages: [{
            role: "assistant",
            content: [{ type: "text", text: JSON.stringify({
              artifact: {
                verification_report: {
                  summary: "All blocking checks passed.",
                  pass: true,
                  safeToSave: true,
                  verdict: "passed",
                  checks: [],
                  evidenceRefs: ["artifact://run-1/task-1/implementation_report"],
                  verifiedArtifactRefs: ["artifact://run-1/task-1/implementation_report"],
                  commandsRun: [{ command: "npm test", status: "passed", exitCode: 0, output: "ok" }],
                  testResults: [{ command: "npm test", status: "passed", gating: "blocking" }],
                  remainingFailures: [],
                },
              },
              progress: ["verified"],
            }) }],
          }],
        }));
      },
    }),
  });

  const result = await harness.run({ envelope: envelopeV2WithVerificationReport(), attempt: 1 });

  assert.equal(result.artifact.summary, undefined);
  assert.equal(result.artifact.pass, undefined);
  assert.equal(result.artifact.safeToSave, undefined);
  assert.equal(result.artifact.commandsRun, undefined);
  assert.deepEqual(result.artifact.verification_report, {
    summary: "All blocking checks passed.",
    pass: true,
    safeToSave: true,
    verdict: "passed",
    checks: [],
    evidenceRefs: ["artifact://run-1/task-1/implementation_report"],
    verifiedArtifactRefs: ["artifact://run-1/task-1/implementation_report"],
    commandsRun: [{ command: "npm test", status: "passed", exitCode: 0, output: "ok" }],
    testResults: [{ command: "npm test", status: "passed", gating: "blocking" }],
    remainingFailures: [],
  });
});

test("Pi SDK agent harness preserves the declared dynamic artifact fields", async () => {
  const listeners: Array<(event: unknown) => void> = [];
  const harness = createPiSdkAgentHarness({
    createSession: async () => ({
      subscribe: (listener: (event: unknown) => void) => {
        listeners.push(listener);
        return () => undefined;
      },
      prompt: async () => {
        listeners.forEach((listener) => listener({
          type: "agent_end",
          messages: [{
            role: "assistant",
            content: [{ type: "text", text: JSON.stringify({
              artifact: {
                summary: "Startup checks passed.",
                verdict: "pass",
                checks: [{ name: "startup", status: "pass" }],
                evidenceRefs: ["artifacts/startup.json"],
              },
            }) }],
          }],
        }));
      },
    }),
  });

  const result = await harness.run({ envelope: envelopeV2WithDynamicVerificationReport(), attempt: 1 });

  assert.equal(result.artifact.verdict, "pass");
  assert.deepEqual(result.artifact.checks, [{ name: "startup", status: "pass" }]);
  assert.deepEqual(result.artifact.evidenceRefs, ["artifacts/startup.json"]);
  assert.equal(result.artifact.pass, undefined);
  assert.equal(result.artifact.safeToSave, undefined);
  assert.equal(result.artifact.testResults, undefined);
  assert.equal(result.artifact.artifactEvidence, undefined);
});

test("Pi SDK agent harness prompts verification tasks for top-level artifact fields", async () => {
  const prompts: string[] = [];
  const listeners: Array<(event: unknown) => void> = [];
  const harness = createPiSdkAgentHarness({
    createSession: async () => ({
      subscribe: (listener: (event: unknown) => void) => {
        listeners.push(listener);
        return () => undefined;
      },
      prompt: async (prompt: string) => {
        prompts.push(prompt);
        listeners.forEach((listener) => listener({
          type: "agent_end",
          messages: [{
            role: "assistant",
            content: [{ type: "text", text: JSON.stringify({
              artifact: {
                summary: "All blocking checks passed.",
                pass: true,
                safeToSave: true,
                verdict: "passed",
                checks: [],
                evidenceRefs: ["artifact://run-1/task-1/implementation_report"],
                verifiedArtifactRefs: ["artifact://run-1/task-1/implementation_report"],
                commandsRun: [{ command: "npm test", status: "passed", exitCode: 0, output: "ok" }],
                testResults: [{ command: "npm test", status: "passed", gating: "blocking" }],
                remainingFailures: [],
              },
              progress: ["verified"],
            }) }],
          }],
        }));
      },
    }),
  });

  const envelope = envelopeV2WithVerificationReport();
  envelope.evaluatorPipeline.evaluators = [{
    id: "local-only-policy",
    kind: "checker-agent",
    required: true,
    config: { expectedEvidenceKinds: ["policy-decision"] },
  }];
  await harness.run({ envelope, attempt: 1 });

  assert.match(prompts[0], /Runner output contract:/);
  assert.match(prompts[0], /artifact must contain these fields at top level: verdict, checks, evidenceRefs, summary, pass, safeToSave, verifiedArtifactRefs, commandsRun, testResults, remainingFailures/);
  assert.match(prompts[0], /verifiedArtifactRefs must be an array of exact upstream ArtifactRef values/);
  assert.match(prompts[0], /commandsRun entries must be executed command result objects/);
  assert.match(prompts[0], /include status or exitCode/);
  assert.match(prompts[0], /commandsRun\.status allowed values: passed, failed, blocked/);
  assert.match(prompts[0], /testResults\.status allowed values: passed, failed, failed_non_gating, blocked, not-verified, not-run, skipped, pass_with_environment_gap/);
  assert.match(prompts[0], /gating allowed values: blocking, non-gating/);
  assert.match(prompts[0], /policy-decision evidence records must include allowed: true or status: "passed"/);
  assert.match(prompts[0], /Do not put the report under artifact\.verification_report/);
  assert.match(prompts[0], /Do not return \{"verification_report": \.\.\.\}/);
});

test("Pi SDK agent harness sends TaskEnvelopeV2 rendered agent prompt", async () => {
  const prompts: string[] = [];
  const listeners: Array<(event: unknown) => void> = [];
  const harness = createPiSdkAgentHarness({
    createSession: async () => ({
      subscribe: (listener: (event: unknown) => void) => {
        listeners.push(listener);
        return () => undefined;
      },
      prompt: async (prompt: string) => {
        prompts.push(prompt);
        listeners.forEach((listener) => listener({
          type: "agent_end",
          messages: [{
            role: "assistant",
            content: [{ type: "text", text: JSON.stringify({
              artifact: { summary: "implemented", commandsRun: ["npm test"], risks: [] },
              progress: ["used rendered prompt"],
            }) }],
          }],
        }));
      },
    }),
  });

  await harness.run({ envelope: envelopeV2(), attempt: 1 });

  assert.match(prompts[0], /Rendered prompt from ContextPacket/);
  assert.match(prompts[0], /Implement calc sum from context/);
  assert.doesNotMatch(prompts[0], /"schemaVersion":"southstar.task-envelope.v2"/);
});

test("Pi SDK agent harness configures model and thinking level from TaskEnvelopeV2 agent profile", async () => {
  const sessionInputs: Array<{ cwd: string; model?: { provider: string; modelId: string }; thinkingLevel?: string; tools?: string[] }> = [];
  const sentEvents: unknown[] = [];
  const listeners: Array<(event: unknown) => void> = [];
  const harness = createPiSdkAgentHarness({
    createSession: async (input) => {
      sessionInputs.push(input);
      return {
        send: async (event: unknown) => {
          sentEvents.push(event);
        },
        subscribe: (listener: (event: unknown) => void) => {
          listeners.push(listener);
          return () => undefined;
        },
        prompt: async () => {
          listeners.forEach((listener) => listener({
            type: "agent_end",
            messages: [{
              role: "assistant",
              content: [{ type: "text", text: JSON.stringify({
                artifact: { summary: "implemented", commandsRun: [], risks: [] },
                progress: ["configured session"],
              }) }],
            }],
          }));
        },
      };
    },
  });
  const env = envelopeV2();
  env.agentProfile.provider = "pi";
  env.agentProfile.model = "pi-agent-default";
  env.agentProfile.thinkingLevel = "high";

  await harness.run({ envelope: env, attempt: 1 });

  assert.deepEqual(sessionInputs[0]?.model, { provider: "pi", modelId: "pi-agent-default" });
  assert.equal(sessionInputs[0]?.thinkingLevel, "high");
  assert.deepEqual(sentEvents, [
    { type: "set_model", provider: "pi", modelId: "pi-agent-default" },
    { type: "set_thinking_level", thinkingLevel: "high" },
  ]);
});

test("Pi SDK agent harness passes materialized runtime tool allowlist into session creation", async () => {
  const sessionInputs: Array<{ cwd: string; tools?: string[] }> = [];
  const listeners: Array<(event: unknown) => void> = [];
  const harness = createPiSdkAgentHarness({
    createSession: async (input) => {
      sessionInputs.push(input);
      return {
        subscribe: (listener: (event: unknown) => void) => {
          listeners.push(listener);
          return () => undefined;
        },
        prompt: async () => {
          listeners.forEach((listener) => listener({
            type: "agent_end",
            messages: [{
              role: "assistant",
              content: [{ type: "text", text: JSON.stringify({ artifact: { summary: "done" }, progress: ["done"] }) }],
            }],
          }));
        },
      };
    },
  });
  const env = envelopeV2();
  env.toolProxyPolicy = {
    schemaVersion: "southstar.tool_proxy_policy.v1",
    runId: env.runId,
    sessionId: env.session.sessionId,
    allowedTools: ["write", "read", "bash", "read"],
    requiredProxyTools: [],
    forbiddenDirectEnvKeys: [],
    vaultLeaseRefs: [],
    maxLeaseTtlSeconds: 60,
    redactResultPayloads: true,
    failClosed: true,
  };

  await harness.run({ envelope: env, attempt: 1 });

  assert.deepEqual(sessionInputs[0]?.tools, ["bash", "read", "write"]);
});

test("Pi SDK agent harness rejects Library tools without a Pi SDK runtime binding", async () => {
  let createSessionCalls = 0;
  const harness = createPiSdkAgentHarness({
    createSession: async () => {
      createSessionCalls += 1;
      throw new Error("must not create a session");
    },
  });
  const env = envelopeV2();
  env.toolProxyPolicy = {
    schemaVersion: "southstar.tool_proxy_policy.v1",
    runId: env.runId,
    sessionId: env.session.sessionId,
    allowedTools: ["imaginary-tool"],
    requiredProxyTools: [],
    forbiddenDirectEnvKeys: [],
    vaultLeaseRefs: [],
    maxLeaseTtlSeconds: 60,
    redactResultPayloads: true,
    failClosed: true,
  };

  await assert.rejects(
    () => harness.run({ envelope: env, attempt: 1 }),
    /does not provide selected runtime tools: imaginary-tool/,
  );
  assert.equal(createSessionCalls, 0);
});

test("Pi SDK agent harness runs mounted workspace tasks from /workspace/repo", async () => {
  const prompts: string[] = [];
  const sessionInputs: Array<{ cwd: string }> = [];
  const listeners: Array<(event: unknown) => void> = [];
  const harness = createPiSdkAgentHarness({
    createSession: async (input) => {
      sessionInputs.push(input);
      return {
        subscribe: (listener: (event: unknown) => void) => {
          listeners.push(listener);
          return () => undefined;
        },
        prompt: async (prompt: string) => {
          prompts.push(prompt);
          listeners.forEach((listener) => listener({
            type: "agent_end",
            messages: [{
              role: "assistant",
              content: [{ type: "text", text: JSON.stringify({
                artifact: { summary: "implemented", commandsRun: ["npm test"], risks: [] },
                progress: ["used mounted workspace"],
              }) }],
            }],
          }));
        },
      };
    },
  });

  const env = envelopeV2();
  env.skills = [{
    skillId: "software.calc-cli",
    version: "2026-06-12",
    instructions: "Use the mounted repository.",
    allowedTools: ["shell", "edit"],
    requiredMounts: ["/workspace/repo"],
    mcpRequirements: [],
    artifactContracts: ["implementation_report"],
    contentHash: "hash",
    mountPath: "/southstar/skills/software.calc-cli",
  }];

  await harness.run({ envelope: env, attempt: 1 });

  assert.equal(sessionInputs[0]?.cwd, "/workspace/repo");
  assert.match(prompts[0], /Execution workspace: \/workspace\/repo/);
  assert.match(prompts[0], /starts command execution in \/workspace\/repo/i);
  assert.match(prompts[0], /do not prefix commands with cd \/workspace\/repo &&/i);
  assert.match(prompts[0], /Do not modify \/app/);
  assert.match(prompts[0], /=== SKILL INSTRUCTIONS ===/);
  assert.match(prompts[0], /## software\.calc-cli@2026-06-12/);
  assert.match(prompts[0], /Use the mounted repository\./);
  assert.match(prompts[0], /=== END SKILL INSTRUCTIONS ===/);
});

test("Pi SDK agent harness defaults v2 workspace tasks to /workspace/repo when envelope carries workspace handle", async () => {
  const sessionInputs: Array<{ cwd: string }> = [];
  const listeners: Array<(event: unknown) => void> = [];
  const harness = createPiSdkAgentHarness({
    createSession: async (input) => {
      sessionInputs.push(input);
      return {
        subscribe: (listener: (event: unknown) => void) => {
          listeners.push(listener);
          return () => undefined;
        },
        prompt: async () => {
          listeners.forEach((listener) => listener({
            type: "agent_end",
            messages: [{
              role: "assistant",
              content: [{ type: "text", text: JSON.stringify({ artifact: { summary: "ok" }, progress: ["done"] }) }],
            }],
          }));
        },
      };
    },
  });

  const env = envelopeV2();
  env.workspace = {
    handle: {
      repoRoot: "/tmp/non-mounted-host-path",
      worktreePath: "/tmp/non-mounted-host-path",
    },
  };

  await harness.run({ envelope: env, attempt: 1 });

  assert.equal(sessionInputs[0]?.cwd, "/workspace/repo");
});

test("Pi SDK agent harness bounds session creation with the harness timeout", async () => {
  const harness = createPiSdkAgentHarness({
    timeoutMs: 5,
    createSession: async () => new Promise(() => undefined),
  });

  const outcome = await Promise.race([
    harness.run({ envelope: envelopeV2(), attempt: 1 }).then(
      () => "resolved",
      (error: unknown) => error instanceof Error ? error.message : String(error),
    ),
    new Promise<string>((resolve) => setTimeout(() => resolve("still-pending"), 25)),
  ]);

  assert.equal(outcome, "Pi SDK harness timed out while creating session after 5ms");
});

function envelopeV2(): TaskEnvelopeV2 {
  return {
    schemaVersion: "southstar.task-envelope.v2",
    runId: "run-1",
    workflowId: "workflow-1",
    taskId: "task-1",
    domain: "software",
    intent: "implement_feature",
    role: {
      id: "maker",
      responsibility: "Implement feature",
      defaultAgentProfileRef: "software-maker-pi",
      allowedAgentProfileRefs: ["software-maker-pi"],
      artifactInputs: [],
      artifactOutputs: ["implementation_report"],
      stopAuthority: "none",
    },
    agentProfile: {
      id: "software-maker-pi",
      name: "Maker",
      provider: "pi",
      model: "pi-agent-default",
      harnessRef: "pi",
      agentsMdRefs: [],
      promptTemplateRef: "software-maker",
      skillRefs: [],
      mcpGrantRefs: [],
      memoryScopes: ["software"],
      contextPolicyRef: "policy.software-context-default",
      sessionPolicyRef: "policy.software-session-default",
      toolPolicy: { allowedTools: ["read", "edit"], deniedTools: [], requiresApprovalFor: [] },
      budgetPolicy: { maxInputTokens: 10_000, maxOutputTokens: 2_000 },
    },
    harness: {
      id: "pi",
      kind: "pi-agent",
      entrypoint: "southstar-agent-runner",
      image: "southstar/pi-agent:local",
      capabilities: ["software"],
      inputProtocol: "task-envelope-v2",
      eventProtocol: "southstar-events-v1",
      supportsCheckpoint: true,
      supportsSteering: true,
      supportsProgress: true,
    },
    contextPacket: {
      id: "ctx-1",
      runId: "run-1",
      taskId: "task-1",
      executionAttempt: 1,
      roleRef: "maker",
      agentProfileRef: "software-maker-pi",
      taskGoal: "Implement calc sum",
      roleInstruction: "Implement feature",
      agentsMdBlocks: [],
      artifactContracts: [],
      selectedMemories: [],
      priorArtifacts: [],
      skillInstructions: [],
      mcpGrantSummary: [],
      forbiddenActions: [],
      budget: { maxInputTokens: 10_000, maxOutputTokens: 2_000 },
      tokenEstimate: { total: 1, bySourceType: { prompt: 1 } },
      excludedCandidates: [],
    },
    agentPrompt: "Rendered prompt from ContextPacket\nImplement calc sum from context",
    skills: [],
    mcpGrants: [],
    vaultLeases: [],
    artifactContracts: [{
      id: "implementation_report",
      artifactType: "implementation-report",
      requiredFields: ["summary"],
      evidenceFields: [],
    }],
    evaluatorPipeline: {
      id: "software-feature-quality",
      artifactContractRefs: ["implementation_report"],
      evaluators: [],
      onFailure: { defaultStrategy: "rollback-workspace" },
    },
    session: { sessionId: "session-root" },
  };
}

function envelopeV2WithImplementationReport(): TaskEnvelopeV2 {
  const env = envelopeV2();
  env.artifactContracts = [{
    id: "implementation_report",
    artifactType: "implementation-report",
    requiredFields: ["summary", "filesChanged", "commandsRun", "testResults", "risks", "artifactEvidence"],
    evidenceFields: ["filesChanged", "commandsRun", "testResults", "artifactEvidence"],
  }];
  return env;
}

function envelopeV2WithVerificationReport(): TaskEnvelopeV2 {
  const env = envelopeV2();
  env.taskId = "verify-feature";
  env.role = {
    ...env.role,
    id: "checker",
    responsibility: "Verify feature",
    artifactInputs: ["implementation_report"],
    artifactOutputs: ["verification_report"],
  };
  env.artifactContracts = [{
    id: "verification_report",
    artifactType: "verification_report",
    requiredFields: ["verdict", "checks", "evidenceRefs", "summary", "pass", "safeToSave", "verifiedArtifactRefs", "commandsRun", "testResults", "remainingFailures"],
    evidenceFields: ["checks", "evidenceRefs", "verifiedArtifactRefs", "commandsRun", "testResults"],
  }];
  env.evaluatorPipeline.artifactContractRefs = ["verification_report"];
  return env;
}

function browserEvaluatorEnvelope(): TaskEnvelopeV2 {
  const env = envelopeV2WithVerificationReport();
  env.evaluatorPipeline = {
    id: "browser-quality",
    artifactContractRefs: ["verification_report"],
    evaluators: [{
      id: "criterion-browser",
      kind: "checker-agent",
      required: true,
      config: {
        criterionId: "criterion-1",
        verificationMode: "browser_interaction",
        instruction: "Verify the user journey in a real browser.",
        expectedEvidenceKinds: ["command-output"],
      },
    }],
    onFailure: { defaultStrategy: "rollback-workspace" },
  };
  return env;
}

function envelopeV2WithDynamicVerificationReport(): TaskEnvelopeV2 {
  const env = envelopeV2WithVerificationReport();
  env.artifactContracts = [{
    id: "verification_report",
    artifactType: "verification_report",
    requiredFields: ["verdict", "checks", "evidenceRefs"],
    evidenceFields: ["checks", "evidenceRefs"],
  }];
  env.evaluatorPipeline.artifactContractRefs = ["verification_report"];
  return env;
}
