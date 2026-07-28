import { randomUUID } from "node:crypto";
import type { HandBinding, HandProvider, ProvisionHandInput } from "../../src/v2/hands/types.ts";

export function createFakeHandProvider(input: { providerId: string }): HandProvider {
  return {
    providerId: input.providerId,
    async provision(provisionInput: ProvisionHandInput): Promise<HandBinding> {
      return {
        id: `hand-${randomUUID()}`,
        providerId: input.providerId,
        runId: provisionInput.runId,
        taskId: provisionInput.taskId,
        handName: provisionInput.handName,
        status: "provisioned",
        createdAt: new Date().toISOString(),
        payload: {
          resourceKeys: Object.keys(provisionInput.resources).sort(),
          ...(provisionInput.recoveryKey ? { recoveryKey: provisionInput.recoveryKey } : {}),
        },
      };
    },
  };
}
