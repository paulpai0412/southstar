import type { RuntimeGateVerdicts, RunInspectionCounts } from "./types.ts";

export function evaluateRuntimeInspectionGates(input: {
  counts: RunInspectionCounts;
}): RuntimeGateVerdicts {
  const blockingToolProxyViolations = input.counts.resources.blockingToolProxyViolations;
  const oversized = input.counts.resources.oversizedPayloadRows;
  return {
    blockingToolProxyViolationsZero: {
      verdict: blockingToolProxyViolations === 0 ? "passed" : "failed",
      actual: blockingToolProxyViolations,
      expected: "blocking tool proxy violations == 0",
    },
    payloadSizeWithinLimit: {
      verdict: oversized === 0 ? "passed" : "failed",
      actual: oversized,
      expected: "runtime resource payload_json rows over 50000 bytes == 0",
    },
  };
}

export function allRuntimeGatesPassed(gates: RuntimeGateVerdicts): boolean {
  return Object.values(gates).every((gate) => gate.verdict === "passed");
}
