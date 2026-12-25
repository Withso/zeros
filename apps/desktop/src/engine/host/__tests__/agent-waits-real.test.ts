// What the real Claude Code does here with work that it would put into its background elsewhere, told by a scripted model, so no
// account, key or paid call takes part. Run with `ZEROS_TEST_AGENT_MODES=1`.
import { describe, expect, it } from "vitest";
import { CLAUDE_HOST_TURN_RULE } from "../../agents/adapters/claude-sdk/host-sandbox";
import { loginHome } from "./git-login-fixture";
import { agent, model, type ToolCall } from "./scripted-agents";

const enabled = process.env.ZEROS_TEST_AGENT_MODES === "1" && process.platform !== "win32";
type Sent = { system?: unknown; tools: { name: string; input_schema: { properties: Record<string, { description?: string }> } }[]; messages: { content: unknown }[] };

describe.runIf(enabled)("a real Claude on somebody's computer", () => {
  it("answers once its helper has ended, and is offered nothing that would start it again later", async () => {
    const asked: Sent[] = [], results: string[] = [];
    const url = await model((text): ToolCall | undefined => {
      const sent = JSON.parse(text) as Sent, said = JSON.stringify(sent.messages), own = JSON.stringify(sent.messages[0]).includes("Look at it for me");
      if (own) return undefined;
      asked.push(sent);
      const ended = /"type":"tool_result".*/.exec(said)?.[0];
      if (ended) { results.push(ended); return undefined; }
      return { tool: "Agent", input: { description: "Look", prompt: "Look at it for me", subagent_type: "general-purpose" } };
    });
    const { sessions, events } = await agent("claude", await loginHome(), url, undefined);
    expect(sessions.start(events.turn("Have a helper look at it."))).toBe(true);
    await events.done();
    // The helper's own words, not a note that it has begun.
    expect(results).toHaveLength(1);
    expect(results[0]).toContain("done");
    expect(results[0]).not.toMatch(/launched|notified when/);
    const { tools, system } = asked[0]!, tool = (name: string) => tools.find(entry => entry.name === name)?.input_schema.properties;
    expect([tool("Bash"), tool("Agent")].map(input => input && "run_in_background" in input)).toEqual([false, false]);
    expect(tool("Bash")!.timeout!.description).toContain("43200000");
    expect(JSON.stringify(asked[0])).not.toMatch(/"name":"(Workflow|Monitor|ScheduleWakeup|Cron[A-Za-z]+)"/);
    expect(JSON.stringify(system)).toContain(JSON.stringify(CLAUDE_HOST_TURN_RULE).slice(1, -1));
  }, 60_000);
});
