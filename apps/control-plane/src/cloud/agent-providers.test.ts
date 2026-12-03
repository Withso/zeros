import { beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { CLOUD_V2_AGENTS, CloudV2AgentSchema, cloudV2AgentRecord } from "./agent-providers.js";

let protocolCloudAgents: readonly string[];
let protocolRecord: (value: z.ZodType) => z.ZodType;
beforeAll(async () => {
  // Isolated CP worktrees use the worker's actual source before integration;
  // no production import couples the standalone deployments.
  const root = new URL(process.env.CLOUD_API_TEST_PROTOCOL_ROOT ?? "../../../../packages/protocol/src/", import.meta.url);
  const protocol = await import(new URL("agent-providers.ts", root).href);
  protocolCloudAgents = protocol.CLOUD_AGENT_PROVIDER_IDS;
  protocolRecord = protocol.cloudAgentProviderRecord;
});

it("accepts exactly the protocol's cloud agent providers", () => {
  expect([...CLOUD_V2_AGENTS].sort()).toEqual([...protocolCloudAgents].sort());
  for (const agent of protocolCloudAgents) expect(CloudV2AgentSchema.safeParse(agent).success).toBe(true);
  expect(CloudV2AgentSchema.safeParse("unknown-agent").success).toBe(false);
});

it("parses per-agent records exactly like the protocol copy", () => {
  const control = cloudV2AgentRecord(z.literal(true)), protocol = protocolRecord(z.literal(true));
  for (const value of [{}, { cursor: true, codex: true, claude: true }, { claude: true }, { claude: false }, { "unknown-agent": true }]) {
    const a = control.safeParse(value), b = protocol.safeParse(value);
    expect(a.success).toBe(b.success);
    if (a.success && b.success) expect(JSON.stringify(a.data)).toBe(JSON.stringify(b.data));
  }
});
