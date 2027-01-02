import { z } from "zod";
import { automationOperations, type AutomationOperation } from "./automations";

/** Takes an agent's calls. Set only where Automations are on: nobody else's agent reads of these operations. */
export type AutomationTools = (operation: AutomationOperation, input: unknown, signal?: AbortSignal) => Promise<unknown>;

/** The nine as the catalog lists them, with their schemas when one is asked for by name. */
export function describeAutomations(host: { automations?: AutomationTools | undefined; writable: boolean }, filter?: string) {
  if (!host.automations) return [];
  return (Object.keys(automationOperations) as AutomationOperation[]).filter(name => !filter || filter === name).map(name => {
    const { description, effect, input, output } = automationOperations[name], writable = effect !== "read";
    return { name, description, presentation: "automation" as const, writable, available: !writable || host.writable, requestId: effect === "receipt",
      ...(filter ? { inputSchema: z.toJSONSchema(input, { io: "input" }), outputSchema: z.toJSONSchema(output) } : {}) };
  });
}
