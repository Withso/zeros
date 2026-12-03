import { z } from "zod";

// The control plane deploys without @zeros/protocol. agent-providers.test.ts
// keeps this list equal to the protocol's cloud agent providers.
export const CLOUD_V2_AGENTS = ["codex", "claude", "cursor"] as const;
export const CloudV2AgentSchema = z.enum(CLOUD_V2_AGENTS);
export type CloudV2Agent = z.infer<typeof CloudV2AgentSchema>;

/** A strict object with one optional `value` per cloud agent. Keys are sorted so
 * parsed output matches the protocol's copy byte for byte. */
export function cloudV2AgentRecord<S extends z.ZodType>(value: S) {
  const shape = Object.fromEntries([...CLOUD_V2_AGENTS].sort().map((id) => [id, value.optional()]));
  return z.object(shape as { [K in CloudV2Agent]: z.ZodOptional<S> }).strict();
}
