import test from "node:test";
import assert from "node:assert/strict";
import { evaluateArtifactGate } from "../../src/v2/agent-runner/root-session.ts";

test("passes artifact when all required fields are present", () => {
  const result = evaluateArtifactGate({
    artifact: { summary: "changed CLI", commandsRun: ["npm test"], risks: [] },
    requiredFields: ["summary", "commandsRun", "risks"],
    attempt: 1,
    maxRepairAttempts: 2,
  });

  assert.equal(result.ok, true);
  assert.equal(result.decision, "pass");
  assert.deepEqual(result.missingFields, []);
  assert.deepEqual(result.normalizedArtifact, { summary: "changed CLI", commandsRun: ["npm test"], risks: [] });
});

test("does not unwrap nested artifact payloads", () => {
  const result = evaluateArtifactGate({
    artifact: { verification_report: { summary: "ok", commandsRun: ["npm test"], testResults: ["pass"], checkerFindings: [], risks: [] } },
    requiredFields: ["summary", "commandsRun", "testResults", "checkerFindings", "risks"],
    attempt: 1,
    maxRepairAttempts: 2,
  });

  assert.equal(result.ok, false);
  assert.equal(result.decision, "repair");
  assert.deepEqual(result.missingFields, ["summary", "commandsRun", "testResults", "checkerFindings", "risks"]);
  assert.deepEqual(result.normalizedArtifact, { verification_report: { summary: "ok", commandsRun: ["npm test"], testResults: ["pass"], checkerFindings: [], risks: [] } });
});

test("requests repair when required artifact fields are missing", () => {
  const result = evaluateArtifactGate({
    artifact: { summary: "changed CLI" },
    requiredFields: ["summary", "commandsRun", "risks"],
    attempt: 1,
    maxRepairAttempts: 2,
  });

  assert.equal(result.ok, false);
  assert.equal(result.decision, "repair");
  assert.deepEqual(result.missingFields, ["commandsRun", "risks"]);
  assert.match(result.repairInstruction ?? "", /commandsRun, risks/);
});

test("fails gate when repair attempts are exhausted", () => {
  const result = evaluateArtifactGate({
    artifact: {},
    requiredFields: ["summary"],
    attempt: 2,
    maxRepairAttempts: 2,
  });

  assert.equal(result.ok, false);
  assert.equal(result.decision, "fail");
});

test("validates repeated evidence item paths instead of treating them as literal keys", () => {
  const result = evaluateArtifactGate({
    artifact: {
      summary: "verified",
      evidenceItems: [
        {
          kind: "command-output",
          locator: "artifacts/health.log",
          criterionRefs: ["criterion-health"],
          capturedAt: "2026-07-14T17:44:12Z",
        },
        {
          kind: "url",
          locator: "http://127.0.0.1:3000/health",
          criterionRefs: ["criterion-health"],
          capturedAt: "2026-07-14T17:44:12Z",
        },
      ],
    },
    requiredFields: [
      "summary",
      "evidenceItems[].kind",
      "evidenceItems[].locator",
      "evidenceItems[].criterionRefs",
      "evidenceItems[].capturedAt",
    ],
    attempt: 1,
    maxRepairAttempts: 2,
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.missingFields, []);
});

test("reports missing repeated evidence fields when one item is incomplete", () => {
  const result = evaluateArtifactGate({
    artifact: {
      evidenceItems: [
        { kind: "command-output", locator: "health.log", criterionRefs: ["criterion-health"], capturedAt: "now" },
        { kind: "url", locator: "http://127.0.0.1:3000/health", criterionRefs: [] },
      ],
    },
    requiredFields: [
      "evidenceItems[].kind",
      "evidenceItems[].locator",
      "evidenceItems[].criterionRefs",
      "evidenceItems[].capturedAt",
    ],
    attempt: 1,
    maxRepairAttempts: 2,
  });

  assert.equal(result.ok, false);
  assert.deepEqual(result.missingFields, ["evidenceItems[].capturedAt"]);
});

test("requires verifier criteria to cite observed evidence record ids", () => {
  const result = evaluateArtifactGate({
    artifact: {
      records: [{ word: "hola", translation: "hello", example: "Hola" }],
      commandsRun: [{ command: "npm test", status: "passed", exitCode: 0 }],
      criteriaResults: [{
        criterionId: "criterion-create-list",
        verdict: "passed",
        evidenceRefs: ["ev-command-1"],
        findings: [],
      }],
    },
    requiredFields: ["records"],
    evidenceRequirements: [{ criterionId: "criterion-create-list", expectedEvidenceKinds: ["command-output"] }],
    attempt: 1,
    maxRepairAttempts: 2,
  });

  assert.equal(result.ok, false);
  assert.equal(result.decision, "repair");
  assert.deepEqual(result.missingFields, [
    "evidenceRecords",
    "criteriaResults[criterion-create-list].evidenceRefs(command-output)",
  ]);
  assert.match(result.repairInstruction ?? "", /evidenceRecords/);
});

test("accepts a verifier artifact when every criterion cites a matching evidence record", () => {
  const result = evaluateArtifactGate({
    artifact: {
      records: [{ word: "hola", translation: "hello", example: "Hola" }],
      evidenceRecords: [{
        id: "cmd-test",
        evidenceKind: "command-output",
        command: "npm test",
        status: "passed",
        exitCode: 0,
        output: "2 passed",
      }],
      criteriaResults: [{
        criterionId: "criterion-create-list",
        verdict: "passed",
        evidenceRefs: ["cmd-test"],
        findings: [],
      }],
    },
    requiredFields: ["records"],
    evidenceRequirements: [{ criterionId: "criterion-create-list", expectedEvidenceKinds: ["command-output"] }],
    attempt: 1,
    maxRepairAttempts: 2,
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.missingFields, []);
});
