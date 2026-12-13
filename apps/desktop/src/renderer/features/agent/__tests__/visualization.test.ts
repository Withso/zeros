import { describe, expect, it } from "vitest";
import { htmlArtifactPrefix, parseHtmlArtifact, parseVisualization, visualizationPrefix } from "@zeros/protocol/visualize";
import { starters } from "@zeros/protocol/visualize-tools";
import type { AgentToolMessage } from "../use-agent-session";
import { partitionTurn } from "../turn-partition";
import { isHtmlArtifact, isVisualization, visualizationSnapshot } from "../renderers/visualization-result";
import { htmlArtifactHtml, visualizationHtml } from "../../../shared/visualize/html";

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

  it("packages an artifact offline without passing it the Zeros appearance", () => {
    const doc = "<!doctype html><style>h1{color:red}</style><h1>Map</h1><script>window.ready=true</script>";
    const embedded = htmlArtifactHtml(doc, true);
    const saved = htmlArtifactHtml(doc);
    for (const html of [embedded, saved]) {
      expect(html).toContain("connect-src 'none'");
      expect(html).toContain("form-action 'none'");
      expect(html).toContain("<style>h1{color:red}</style><h1>Map</h1><script>window.ready=true</script>");
      expect(html).not.toMatch(/zeros-appearance|data-zeros-theme|data-theme/);
      expect(html.match(/<!doctype/gi)).toHaveLength(1);
    }
    expect(embedded).toContain("zeros-visualization-close");
    expect(saved).not.toContain("zeros-visualization-close");
    const artifact = { version: 1, title: "Map", html: doc };
    expect(parseHtmlArtifact(htmlArtifactPrefix + JSON.stringify(artifact))).toEqual(artifact);
  });

  it("keeps kit cards and artifacts in the order the agent placed them", () => {
    const say = (id: string) => ({ kind: "text", id, role: "agent", text: id, phase: "partial_answer" });
    const tool = (id: string, name: string) => ({ ...call({}, "mcp__zeros_workspace__" + name), id, toolCallId: id });
    const read = { ...tool("read", "GetWorkspaceDiff") };
    const events = [say("a"), tool("chart", "visualize_present"), say("b"), read, tool("page", "artifact_present"),
      say("c"), tool("diagram", "visualize_present")] as never[];
    for (const live of [true, false]) {
      expect(partitionTurn(events, { live }).finalOutput.map(event => event.id))
        .toEqual(["a", "chart", "b", "page", "c", "diagram"]);
    }
    const page = tool("page", "artifact_present");
    expect(isHtmlArtifact(page)).toBe(true);
    expect(isVisualization(page)).toBe(false);
    expect(isHtmlArtifact(tool("chart", "visualize_present"))).toBe(false);
    expect(isHtmlArtifact({ ...page, status: "failed" })).toBe(false);
  });
});
