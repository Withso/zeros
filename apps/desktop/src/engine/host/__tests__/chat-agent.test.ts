import { REMOTE_CHAT_AGENT_LIMITS as LIMIT } from "@zeros/protocol/remote-chat-agent";
import { describe, expect, it } from "vitest";
import { agentCommands, agentContext } from "../chat-agent";

describe("what an agent says of itself", () => {
  it("shows its commands, each once and within what an app reads", () => {
    const long = "x".repeat(5_000);
    expect(agentCommands([
      { name: "review", description: " Review the changes ", input: { hint: "path" }, kind: "command" }, { name: "review", description: "Again" }, { name: "pdf", description: long, kind: "skill" },
      { name: "two words", description: "" }, { name: "", description: "" }, { name: long, description: "" }, { name: "plain", description: "", input: { hint: "  " } },
    ])).toEqual([
      { name: "review", description: "Review the changes", hint: "path", kind: "command" }, { name: "pdf", description: `${"x".repeat(LIMIT.description - 1)}\u2026`, kind: "skill" }, { name: "plain", description: "" },
    ]);
    expect(agentCommands(Array.from({ length: 900 }, (_, n) => ({ name: `c${n}`, description: "" })))).toHaveLength(LIMIT.commands);
  });

  it("keeps what an update of the context leaves out, and shows nothing without a size", () => {
    const usage = (change: object) => ({ sessionUpdate: "usage_update" as const, ...change });
    expect(agentContext(null, usage({ used: 10 }))).toBeNull();
    const first = agentContext(null, usage({ used: 10, size: 200, autoCompactAt: 180, categories: [{ name: "Messages", tokens: 8, kind: "used" }, { name: " ", tokens: 1 }, { name: "Bad", tokens: -1 }] }));
    expect(first).toEqual({ used: 10, size: 200, autoCompactAt: 180, categories: [{ name: "Messages", tokens: 8, kind: "used" }] });
    expect(agentContext(first, usage({ used: 20 }))).toEqual({ ...first, used: 20 });
    expect(agentContext(first, usage({ size: 0, autoCompactAt: null, categories: [] }))).toEqual({ used: 10, size: 200, autoCompactAt: null });
  });
});
