import { describe, expect, it } from "vitest";
import { VisualizationTools, expandVisualize, starters } from "../visualize-tools";
import { composerCommandsFor } from "../builtin-commands";
import { chartKinds, parseHtmlArtifact, parseVisualization } from "../visualize";

describe("visualize", () => {
  it.each(chartKinds)("presents %s in one call with the same snapshot as staging", chart => {
    const tools = new VisualizationTools();
    const grouped = ["heatmap", "sankey", "graph"].includes(chart);
    const args = {
      title: "Example", chart,
      columns: grouped ? ["From", "To", "Count"] : ["Week", "Count"],
      rows: grouped ? [["A", "B", 2], ["B", "C", 3]] : [[1, 2], [2, 3], [3, 4]],
    };
    const quick = tools.call("visualize_present", args)!;
    const document = parseVisualization(quick.content[0].text);
    expect(document?.blocks[0]).toMatchObject({ chart, y: ["Count"], ...(grouped && { group: "To" }) });
    const staged = tools.call("visualize_compile", { document })!;
    const { revision } = JSON.parse(staged.content[0].text);
    expect(tools.call("visualize_present", { revision })).toEqual(quick);
  });

  const shown = (args: unknown) => {
    const result = new VisualizationTools().call("visualize_present", args)!;
    return result.isError ? result.content[0].text : parseVisualization(result.content[0].text)!;
  };

  it("draws a node canvas from edges alone", () => {
    expect(shown({ title: "Path", direction: "right", edges: [["Web", "API", "calls"], ["API", "DB"]] })).toMatchObject({
      layout: "focus", blocks: [{ kind: "canvas", direction: "right", edges: [["Web", "API", "calls"], ["API", "DB"]] }],
    });
    expect(shown({ title: "Path", edges: [["A", "B"]], nodes: [{ id: "A" }, { id: "A" }] })).toMatch(/unique node ids/i);
    expect(shown({ title: "Path", edges: [["A", "B", "calls", "extra"]] })).toMatch(/\[from, to, label\]/);
  });

  it("averages rates and totals counts in a one-call dashboard", () => {
    const document = shown({
      title: "Year", chart: "dashboard", columns: ["Month", "Revenue", "Churn (%)"], rows: [["Jan", 10, 3], ["Feb", 20, 1]],
    });
    expect(document).toMatchObject({ layout: "dashboard", blocks: [
      { kind: "metrics", items: [{ column: "Revenue", aggregate: "sum" }, { column: "Churn (%)", aggregate: "mean" }] },
      { kind: "chart", chart: "area", y: ["Revenue"], width: "half" },
      { kind: "chart", chart: "bar", y: ["Churn (%)"], width: "half" },
      { kind: "table" },
    ] });
  });

  it("accepts a layout of static blocks without data and still requires data for charts", () => {
    const document = { version: 1, title: "Status", layout: "dashboard", columns: [], rows: [], blocks: [
      { kind: "list", area: "side", items: [{ label: "Checkout", badge: "Active", tone: "green" }] },
      { kind: "metrics", items: [{ label: "Health", value: "On track" }] },
      { kind: "progress", tab: "Progress", items: [{ label: "Build", value: 45 }] },
      { kind: "timeline", tab: "Activity", items: [{ label: "Shipped", time: "Mon" }] },
    ] };
    expect(shown({ document })).toMatchObject({ title: "Status" });
    expect(shown({ document: { ...document, blocks: [{ kind: "table" }] } })).toMatch(/require columns and data rows/);
  });

  it("splits long rows into one series per category from the shortcut", () => {
    expect(shown({
      title: "Users", chart: "stacked", group: "Plan", filter: "Plan", columns: ["Month", "Plan", "Users"],
      rows: [["Jan", "Free", 4], ["Jan", "Pro", 1], ["Feb", "Free", 5], ["Feb", "Pro", 2]],
    })).toMatchObject({ blocks: [{ kind: "chart", chart: "stacked", x: "Month", y: ["Users"], group: "Plan" }] });
  });

  it("presents a custom layout from blocks in one call without a version or data", () => {
    expect(shown({ title: "Launch", layout: "dashboard", blocks: [
      { kind: "list", area: "side", items: [{ label: "Billing", active: true }] },
      { kind: "callout", text: "Legal is behind.", tone: "orange" },
    ] })).toMatchObject({ version: 1, columns: [], rows: [], layout: "dashboard" });
    expect(shown({ title: "Trend", columns: ["Month", "Users"], rows: [["Jan", 1], ["Feb", 3]], blocks: [
      { kind: "metrics", items: [{ column: "Users", aggregate: "change" }] },
    ] })).toMatchObject({ blocks: [{ items: [{ aggregate: "change" }] }] });
    expect(shown({ document: { title: "Bare", blocks: [{ kind: "text", text: "Hello" }] } })).toMatchObject({ version: 1 });
    expect(shown({ title: "Bad", blocks: [{ kind: "button" }] })).toMatch(/blocks/);
  });

  it("accepts ordinary Mermaid prose and line breaks while rejecting callbacks", () => {
    const mermaid = (source: string) => shown({ title: "Flow", mermaid: source });
    expect(mermaid("sequenceDiagram\n U->>C: Click sign in<br/>then wait\n Note over U,C: Done")).toMatchObject({ title: "Flow" });
    expect(mermaid("flowchart LR\n A-->B\n click A callback")).toMatch(/plain Mermaid/i);
    expect(mermaid("flowchart LR\n A[<img src=x>]-->B")).toMatch(/plain Mermaid/i);
  });

  it("keeps the second dimension of a heatmap shortcut when it is also the filter", () => {
    expect(shown({ title: "Load", chart: "heatmap", filter: "Day", columns: ["Hour", "Day", "Requests"], rows: [["9", "Mon", 4]] }))
      .toMatchObject({ blocks: [{ chart: "heatmap", x: "Hour", group: "Day", y: ["Requests"] }] });
    expect(shown({ title: "Load", chart: "heatmap", filter: "Region", columns: ["Hour", "Day", "Requests", "Region"], rows: [["9", "Mon", 4, "EU"]] }))
      .toMatchObject({ blocks: [{ chart: "heatmap", x: "Hour", group: "Day", y: ["Requests"] }] });
  });

  it("restores line breaks a model escaped twice in Mermaid", () => {
    expect(shown({ title: "Flow", mermaid: "sequenceDiagram\\n A->>B: Hi" })).toMatchObject({
      blocks: [{ kind: "mermaid", source: "sequenceDiagram\n A->>B: Hi" }],
    });
  });

  it("returns an actionable error when a Sankey contains a cycle", () => {
    const result = new VisualizationTools().call("visualize_present", {
      chart: "sankey", title: "Flow", columns: ["From", "To", "Count"], rows: [["A", "B", 1], ["B", "A", 2]],
    })!;
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/cycle/i);
  });

  it("builds a linked report directly from tabular rows", () => {
    const args = { title: "Activity", chart: "report", columns: ["Week", "Team", "Runs"], filter: "Team",
      rows: [["Mon", "Core", 12], ["Tue", "App", 16]] };
    const tools = new VisualizationTools();
    const output = tools.call("visualize_present", args)!;
    const report = parseVisualization(output.content[0].text);
    expect(report?.blocks.map(block => block.kind)).toEqual(["metrics", "chart", "table"]);
    expect(report?.filter).toBe("Team");
    expect(report?.blocks[1]).toMatchObject({ x: "Week", y: ["Runs"] });
    expect(tools.call("visualize_present", { ...args, rows: [["Mon"]] })?.isError).toBe(true);
    expect(tools.call("visualize_present", { ...args, revision: crypto.randomUUID() })?.isError).toBe(true);
  });

  it("accepts plain Mermaid and rejects configuration overrides", () => {
    const tools = new VisualizationTools();
    const show = (mermaid: string) => tools.call("visualize_present", { title: "Flow", mermaid })!;
    expect(parseVisualization(show("flowchart LR\nA --> B").content[0].text)?.blocks[0].kind).toBe("mermaid");
    expect(show("---\nconfig: {}\n---\nflowchart LR\nA --> B").isError).toBe(true);
  });
  it.each(["codex", "claude", "cursor"])("expands the built-in %s skill only at a command boundary", agent => {
    expect(composerCommandsFor(agent)).toContainEqual(expect.objectContaining({ name: "visualize", kind: "skill" }));
    const prompt = [{ type: "text", text: "/visualize revenue" }];
    expect(expandVisualize(prompt)[0].text).toContain("visualize_create");
    expect(prompt[0].text).toBe("/visualize revenue");
    const other = [{ type: "text", text: "/visualizer" }];
    expect(expandVisualize(other)).toBe(other);
  });

  it("teaches inline kit cards and standalone artifacts as separate outputs", () => {
    const prompt = expandVisualize([{ type: "text", text: "/visualize a game map in our design system" }])[0].text;
    expect(prompt).toMatch(/INLINE VISUAL \(default\): visualize_present.*follows theme changes/);
    expect(prompt).toContain("several small cards between paragraphs");
    expect(prompt).toMatch(/HTML ARTIFACT: artifact_present.*does not follow Zeros appearance/);
    expect(prompt).toContain("do not force the kit onto a branded or bespoke request");
  });

  it("presents standalone HTML only through artifact_present", () => {
    const html = "<!doctype html><style>body{background:#111}</style><h1>Map</h1>";
    const tools = new VisualizationTools();
    const shown = tools.call("artifact_present", { title: "Game map", html })!;
    expect(shown.isError).not.toBe(true);
    expect(parseHtmlArtifact(shown.content[0].text)).toEqual({ version: 1, title: "Game map", html });
    expect(parseVisualization(shown.content[0].text)).toBeNull();
    expect(tools.call("visualize_present", { title: "Game map", html })!.isError).toBe(true);
    expect(tools.call("artifact_present", { title: "Game map" })!.isError).toBe(true);
    expect(tools.call("artifact_present", { title: "Big", html: "x".repeat(44_001) })!.isError).toBe(true);
  });

  it("presents a workspace .html file by its relative path", () => {
    const tools = new VisualizationTools();
    const shown = tools.call("artifact_present", { title: "Game map", path: "artifacts/map.html" })!;
    expect(shown.isError).not.toBe(true);
    expect(parseHtmlArtifact(shown.content[0].text)).toEqual({ version: 1, title: "Game map", path: "artifacts/map.html" });
    for (const path of ["/tmp/map.html", "../map.html", "a/../map.html", "~/map.html", "C:\\map.html", "map.txt", "a//map.html"]) {
      expect(tools.call("artifact_present", { title: "Game map", path })!.isError, path).toBe(true);
    }
    expect(tools.call("artifact_present", { title: "Game map", path: "map.html", html: "<h1>Map</h1>" })!.isError).toBe(true);
    expect(expandVisualize([{ type: "text", text: "/visualize a game" }])[0].text).toMatch(/artifact_present \{title,path\}.*Write the \.html file under \.context\/<task>\//);
  });

  it.each(Object.keys(starters))("replays a %s after the execution ends", template => {
    const tools = new VisualizationTools();
    const created = tools.call("visualize_create", { template })!;
    const { document } = JSON.parse(created.content[0].text);
    const result = tools.call("visualize_compile", { document })!;
    expect(result.isError).toBeFalsy();
    const { revision } = JSON.parse(result.content[0].text);
    const present = tools.call("visualize_present", { revision })!;
    expect(parseVisualization(present.content[0].text)).toEqual(document);
    expect(new VisualizationTools().call("visualize_present", { revision })?.isError).toBe(true);
  });

  it("rejects inconsistent data, unknown fields and oversized snapshots", () => {
    const tools = new VisualizationTools();
    for (const document of [
      { ...starters.report, rows: [[2]] },
      { ...starters.report, filter: "missing" },
      { ...starters.report, script: "custom" },
      { ...starters.report, rows: Array(1000).fill(["a".repeat(500), 1, 2]) },
    ]) expect(tools.call("visualize_compile", { document })?.isError).toBe(true);
  });
});
