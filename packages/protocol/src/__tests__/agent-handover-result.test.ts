import { describe, expect, it } from "vitest";
import { agentHandoverOver, readAgentHandoverOver, type AgentHandoverOver } from "../agent-handover-result";

describe("the message that work elsewhere is over", () => {
  const work: AgentHandoverOver[] = [{ sessionId: "host/workspace/one", ended: "completed" }, { sessionId: "host/workspace/two", ended: "failed" }];

  it("names every session, how it ended and where the answer is, and is read back", () => {
    const text = agentHandoverOver(work);
    expect(text).toBe("[Zeros] Work you handed on is over:\n- host/workspace/one: completed\n- host/workspace/two: failed\n\nRead the answer with message.list and its sessionId.");
    expect(readAgentHandoverOver(text)).toEqual(work);
    // A place may say more behind the sessions.
    expect(readAgentHandoverOver(`${text}\n- host/workspace/three: completed`)).toEqual(work);
  });

  it("reads nothing out of any other text", () => {
    for (const text of ["", "Work you handed on is over:\n- a: completed", `Look: ${agentHandoverOver(work)}`, agentHandoverOver([]),
      "[Zeros] Work you handed on is over:\n- a: done", "[Zeros] Work you handed on is over:\n- two words: completed"]) expect(readAgentHandoverOver(text), text).toBeNull();
  });
});
