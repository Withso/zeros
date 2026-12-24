import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { AGENT_CHAIN_LIMITS, AGENT_MESSAGES_PER_HOUR, agentHandOnsAllowed } from "./agent-hand-ons.js";
import { agentChainOf, agentHandoverPrompt } from "./agent-handovers.js";

// The control plane deploys without @zeros/protocol: what it says and counts by itself stays as the computers have it.
type Shared = { agentHandoverPrompt(work: { text: string }): string; agentChainId(chat: object): string; agentHandOnsAllowed(minutes: number): number; AGENT_HANDOVERS_PER_HOUR: number };
let shared: Shared, limits: { WORKSPACE_CHAIN_LIMITS: object };
beforeAll(async () => {
  const root = new URL(process.env.CLOUD_API_TEST_PROTOCOL_ROOT ?? "../../../../packages/protocol/src/", import.meta.url);
  [shared, limits] = await Promise.all(["agent-handover.ts", "workspace-delegation.ts"].map(file => import(new URL(file, root).href))) as [Shared, typeof limits];
});

describe("work handed to Cloud and the computers' rule", () => {
  it("says the same to the agent, and names the chain's start and counts as they do", () => {
    const chat = { at: "computer" as const, computerId: randomUUID(), workspaceId: "ws_lead", chatId: "chat.1" };
    expect(agentHandoverPrompt("Run it")).toBe(shared.agentHandoverPrompt({ text: "Run it" }));
    expect(agentChainOf(chat, "account")).toEqual({ computer: `${shared.agentChainId(chat)}/account` });
    expect(AGENT_CHAIN_LIMITS).toEqual(limits.WORKSPACE_CHAIN_LIMITS);
    expect(AGENT_MESSAGES_PER_HOUR).toBe(shared.AGENT_HANDOVERS_PER_HOUR);
    for (const minutes of [0, 1, 59, 480, 481, 10_000]) expect(agentHandOnsAllowed(minutes)).toBe(shared.agentHandOnsAllowed(minutes));
  });
});
