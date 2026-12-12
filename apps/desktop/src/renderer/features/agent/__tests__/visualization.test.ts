import { describe, expect, it } from "vitest";
import { parseVisualization, visualizationPrefix } from "@zeros/protocol/visualize";
import { starters } from "@zeros/protocol/visualize-tools";
import type { AgentToolMessage } from "../use-agent-session";
import { partitionTurn } from "../turn-partition";
import { isVisualization, visualizationSnapshot } from "../renderers/visualization-result";
import { visualizationHtml } from "../../../shared/visualize/html";

const text = visualizationPrefix + JSON.stringify(starters.report);
const call = (rawInput: unknown, title: string) => ({
  kind: "tool", id: "result", toolCallId: "result", title, toolKind: "mcp", status: "completed", rawInput,
  content: [{ type: "content", content: { type: "text", text } }],
} as AgentToolMessage);

describe("visualization transcript", () => {
  it.each(["design-draft", "zeros_workspace"])("keeps %s results inline through replay", server => {
    const tool = "visualize_present";
    for (const event of [
      call({ server, tool }, server + ":" + tool),
      call({}, "mcp__" + server + "__" + tool),
      call({ providerIdentifier: server, toolName: tool }, "MCP " + tool),
    ]) {
      const replay = JSON.parse(JSON.stringify(event));
      expect(partitionTurn([replay], { live: true }).finalOutput).toEqual([event]);
      expect(partitionTurn([replay], { live: false }).finalOutput).toEqual([event]);
      expect(parseVisualization(visualizationSnapshot(replay))).toEqual(starters.report);
      expect(isVisualization({ ...event, status: "failed" })).toBe(false);
      expect(isVisualization({ ...event, resultRetracted: true })).toBe(false);
    }
  });

  it("respects explicit foreign server identity", () => {
    expect(isVisualization(call({ server: "foreign", tool: "visualize_present" }, "mcp__zeros_workspace__visualize_present"))).toBe(false);
  });

  it("packages only the required libraries and keeps snapshot text inert", async () => {
    const title = "</script><b>report</b>";
    const html = await visualizationHtml({ version: 1, title, rows: [], columns: [], blocks: [{ kind: "text", text: title }] });
    expect(html).not.toContain(title);
    expect(html).toContain("connect-src 'none'");
    expect(html).toContain('data-theme="dark"');
    expect(html).toContain('data-theme="light"');
    expect(html.length).toBeLessThan(100_000);
  });
});
