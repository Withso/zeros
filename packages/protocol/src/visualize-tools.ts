import { z } from "zod";
import {
  chartKinds,
  htmlArtifactPrefix,
  htmlArtifactSchema,
  visualizationLimit,
  visualizationPrefix,
  visualizationSchema,
  type Visualization,
} from "./visualize";

const data = {
  version: 1, title: "Release activity", source: "Example data · 2026",
  columns: ["Month", "Team", "Releases", "Rollbacks"],
  rows: [["Jan", "Web", 24, 2], ["Feb", "Web", 35, 1], ["Mar", "API", 29, 3], ["Apr", "API", 48, 1]],
} as const;

const chart = { kind: "chart", chart: "bar", title: "Releases by month", x: "Month", y: ["Releases"] };
const totals = { kind: "metrics", items: [{ column: "Releases", aggregate: "sum" }, { column: "Rollbacks", aggregate: "sum" }] };
const report = {
  ...data, filter: "Team", insight: "Releases doubled from January to April while rollbacks stayed flat.",
  blocks: [totals, chart, { kind: "table" }],
};
const pipeline = {
  kind: "canvas", title: "Release pipeline", direction: "right",
  nodes: [
    { id: "build", label: "Build", group: "CI", detail: "Compile and package", badge: "4 min" },
    { id: "test", label: "Test", group: "CI", detail: "Unit and integration", tone: "orange", badge: "Slowest" },
    { id: "stage", label: "Staging", group: "Deploy" },
    { id: "prod", label: "Production", group: "Deploy", tone: "green" },
  ],
  edges: [["build", "test"], ["test", "stage", "on green"], ["stage", "prod", "approval"]],
};

export const starters = {
  chart: { ...data, blocks: [chart] },
  report,
  dashboard: {
    ...report, layout: "dashboard",
    blocks: [
      totals, { ...chart, chart: "area", width: "two-thirds" },
      { ...chart, chart: "donut", x: "Team", title: "Share by team", width: "third" },
      { ...chart, chart: "line", y: ["Rollbacks"], title: "Rollbacks", tab: "Quality" },
      { kind: "table", tab: "Rows" },
    ],
  },
  diagram: {
    version: 1, title: "Release pipeline", columns: [], rows: [],
    blocks: [{ kind: "mermaid", source: "sequenceDiagram\n Dev->>CI: Push\n CI-->>Dev: Checks pass\n Dev->>Prod: Deploy" }],
  },
  canvas: { version: 1, title: "Release pipeline", layout: "focus", columns: [], rows: [], blocks: [pipeline] },
  simulation: {
    ...data, title: "Release forecast",
    controls: [{ label: "Growth (%)", min: -50, max: 100, value: 20, step: 5, input: "Releases", output: "Forecast", operation: "percent" }],
    blocks: [
      { kind: "metrics", items: [{ column: "Releases", aggregate: "sum" }, { column: "Forecast", aggregate: "sum" }] },
      { ...chart, chart: "area", y: ["Releases", "Forecast"] }, { kind: "table" },
    ],
  },
  layout: {
    version: 1, title: "Project overview", layout: "dashboard", columns: [], rows: [],
    blocks: [
      { kind: "list", area: "side", title: "Projects", items: [{ label: "Checkout", badge: "Active", tone: "green" }, { label: "Search", detail: "Paused" }] },
      { kind: "properties", area: "side", title: "Details", items: [["Owner", "Platform"], ["Due", "12 May"]] },
      { kind: "metrics", items: [{ label: "Open tasks", value: 18, detail: "4 due this week" }, { label: "Health", value: "On track", tone: "green" }] },
      { kind: "progress", tab: "Progress", items: [{ label: "Design", value: 80, max: 100 }, { label: "Build", value: 45, max: 100, tone: "orange" }] },
      { kind: "timeline", tab: "Activity", items: [{ label: "Spec approved", time: "Mon", tone: "green" }, { label: "Build started", time: "Wed" }] },
      { kind: "callout", tone: "orange", title: "Risk", text: "Build is behind design by two weeks." },
    ],
  },
  blank: { version: 1, title: "Findings", columns: [], rows: [], blocks: [{ kind: "text", text: "Summary" }] },
};

const reference = [
  "BLOCKS, for {title, blocks} or a full document. Document: {title, subtitle?, insight?, source?, layout?, columns?, rows?, filter?, controls?, blocks}; version, columns and rows may be omitted. Limits: 2000 rows, 32 columns, 20 blocks, 48000 JSON characters.",
  "columns are unique names; rows are arrays in column order holding string, number or null, kept in the order given. One shared dataset feeds every data block. filter is the name of one category column.",
  "Every block accepts width (full|half|third|two-thirds; a row is three thirds), tab (consecutive blocks with tab share a tab strip, one block per tab name) and area:'side' (248px left rail; the rest tiles beside it).",
  "Data blocks follow filter and controls:",
  " {kind:'metrics',items:[{column,aggregate,label?,unit?,detail?}]} aggregate sum|mean|min|max|count, last (total for the latest x) or change (percent change from first to last x). Static item {label,value,detail?,tone?} never changes.",
  " {kind:'chart',chart,title,x,y:[measure],group?,unit?} chart: " + chartKinds.join("|") + ". unit is a suffix in tooltips.",
  "   line/area/bar/stacked: several y draw one series each; or long rows with group = category column draw one series per category. Repeated x values are summed. donut/pie/treemap/funnel: x = category, one y. scatter: x numeric. graph/sankey/heatmap: x = from, group = to, y = [weight]; sankey must be acyclic.",
  " {kind:'table',title?,columns?} sortable, searchable; selecting a chart point highlights its rows.",
  "Static blocks:",
  " {kind:'canvas',title?,direction?,edges:[[fromId,toId,label?]],nodes?:[{id,label?,detail?,group?,badge?,tone?}]} edges name node ids; label defaults to id. tone colours the node edge and its badge.",
  " {kind:'mermaid',source,title?} {kind:'text',text,title?} {kind:'callout',text,title?,tone?} {kind:'code',text,title?}",
  " {kind:'list'|'timeline',title?,items:[{label,detail?,badge?,value?,time?,tone?,active?}]} shown in the order given; time is free text; active marks the current rail item.",
  " {kind:'properties',title?,items:[[name,value]]} {kind:'progress',title?,items:[{label,value,max?,tone?}]} max defaults to 100 and renders 'value / max'.",
  "tone: accent|green|violet|orange|red|yellow|neutral. green done or healthy, orange at risk, red failed or blocking, neutral inactive.",
  "controls: [{label,min,max,step,value,input,operation,output}] adds column output from column input and the slider value: multiply|divide|add|subtract, or percent = input × (1 + value/100). Use output in any block. Precompute anything else in rows.",
].join("\n");

export const visualizeSkill = [
  "/visualize: answer with visuals. There are two outputs, and you choose per visual:",
  "- INLINE VISUAL (default): visualize_present draws a card from the Zeros kit at the point in your answer where you call it. It matches the user's Zeros appearance and follows theme changes, and the user can expand it or save it as HTML. One call per visual; you do not need visualize_create or visualize_compile. Write text, call it, write more text, call it again: several small cards between paragraphs usually beat one large document.",
  "- HTML ARTIFACT: artifact_present {title,path} shows a standalone .html document as its own card, where you call it. Write the .html file under .context/<task>/ with your normal file tools, then pass its path relative to the workspace folder; {title,html} passes a document under 44000 characters inline instead. Use it when the user asks for their own or the repository's design system or brand, or the subject needs something the kit cannot express, such as a game, spatial scene or heavily animated interface. The artifact keeps its own design: it does not use the Zeros kit and does not follow Zeros appearance. The document must be complete, self-contained and offline (inline CSS and JS, data: assets, no network, no links to other pages), at most 2 MB.",
  "CHOOSE: charts, diagrams, dashboards, reports and status layouts are inline visuals. Do not put a whole answer in one artifact when inline cards between text would do, and do not force the kit onto a branded or bespoke request. If the choice changes the result and cannot be inferred, ask once whether to use the Zeros kit, their design system or a bespoke design; otherwise use the kit.",
  "PICK THE CALL:",
  "- Numbers by category or time: {title, chart, columns:[x, ...measures], rows}. With long rows add group: columns [x, category, ...measures], group:'category' draws one series per category.",
  "  chart: trend line|area; ranking bar; parts of a whole stacked|donut|treemap; distribution histogram; correlation scatter; stages funnel (shows conversion); volumes between stages sankey; weighted network graph; matrix heatmap; profile radar; running total waterfall.",
  "  chart 'report' = totals + bar + table. 'dashboard' = totals + area of the first measure + bar of the second + table. 'table' = exact values only.",
  "- Structure without quantities (architecture, pipeline, dependencies, org chart, state machine): {title, edges:[[from,to,label?]], nodes?:[{id,label,group,detail,badge,tone}]}. Nodes are draggable and selectable; group draws a frame per tier; arrows point from → to, so say what an arrow means in the title or source. direction 'down' (default) or 'right' is a preference.",
  "- Ordered messages between actors, ER, Gantt, class: {title, mermaid}. Plain Mermaid; Note, alt, opt, loop, autonumber and <br/> are fine; no directives, links or other HTML.",
  "- Anything else (two visuals, tabs, a what-if slider, a status screen or UI mockup): {title, layout, columns?, rows?, filter?, controls?, blocks:[...]} using the blocks below.",
  "LAYOUT: insight is the one-sentence finding, shown first. layout 'report' (default) is one reading column; 'dashboard' is a grid; 'focus' gives one canvas or diagram the full width.",
  "Order: metrics (2–4) → main visual → supporting views → table. Pair a two-thirds chart with a third, or two halves. Put secondary views in tabs. A status or settings screen is a side rail (list with active, properties) beside metrics, progress, timeline and a callout.",
  "DATA: aggregate to under 200 rows. Name units in column labels. Put origin and date in source. With no real data, use plausible values and begin source with 'Sample data'. Never include secrets or personal data.",
  reference,
  "After presenting, add at most one sentence. If the tools are unavailable, answer with a mermaid fence or a table.",
].join("\n");

export function expandVisualize<T extends { type: string }>(content: T[]): T[] {
  const index = content.findIndex(block => block.type === "text" && "text" in block &&
    typeof block.text === "string" && /^\s*\/visualize(?:\s|$)/.test(block.text));
  if (index < 0) return content;
  return content.map((block, position) => position === index && "text" in block
    ? { ...block, text: visualizeSkill + "\n\n" + String(block.text) }
    : block);
}

function definition(name: string, description: string, properties: Record<string, object>, required: string[] = []) {
  return { name, description, inputSchema: { type: "object" as const, additionalProperties: false, required, properties } };
}

const shortcuts = [...chartKinds, "report", "dashboard", "table"] as const;
const documentField = { type: "object", description: "Complete document from visualize_create." };
const nodeField = {
  type: "array", description: "Optional node details. Nodes named only in edges are created automatically.",
  items: {
    type: "object", required: ["id"], additionalProperties: false,
    properties: Object.fromEntries(["id", "label", "detail", "group", "badge", "tone"].map(name => [name, { type: "string" }])),
  },
};

export const visualizeDefinitions = [
  definition("visualize_create", "Get the block reference and a complete example document to adapt. Not needed after /visualize, which already includes the reference.",
    { template: { type: "string", enum: Object.keys(starters) } }, ["template"]),
  definition("visualize_compile", "Check a draft document without showing it. Returns a revision for visualize_present.",
    { document: documentField }, ["document"]),
  definition("visualize_present", "Show a saveable interactive visual inline. It appears where you call it, uses the Zeros kit and follows the user's Zeros appearance. You may call it without /visualize, and more than once in an answer, when a visual would materially improve it. Supply title with one of: chart + columns + rows; edges; mermaid; blocks.", {
    title: { type: "string" },
    chart: { type: "string", enum: shortcuts, description: "report = totals + bar + table. dashboard = totals + area of first measure + bar of second + table. table = rows only." },
    group: { type: "string", description: "Category column that splits a chart into one series per value (long rows)." },
    blocks: { type: "array", items: { type: "object" }, description: "Custom layout: blocks from the /visualize reference, with optional columns, rows, layout, subtitle and controls." },
    layout: { type: "string", enum: ["report", "dashboard", "focus"] },
    subtitle: { type: "string" },
    controls: { type: "array", items: { type: "object" }, description: "What-if sliders." },
    columns: { type: "array", items: { type: "string" }, description: "[x, measure, ...], or [x, category, measure, ...] with group. graph, sankey and heatmap: [from, to, value]." },
    rows: { type: "array", items: { type: "array", items: { type: ["string", "number", "null"] } }, description: "Rows in column order." },
    edges: { type: "array", items: { type: "array", items: { type: "string" } }, description: "Node canvas: [from, to] or [from, to, label]." },
    nodes: nodeField,
    direction: { type: "string", enum: ["right", "down"] },
    mermaid: { type: "string", description: "Plain Mermaid for sequence, ER, Gantt, class or state diagrams." },
    filter: { type: "string", description: "Category column that filters every block." },
    insight: { type: "string", description: "The one-sentence finding shown first." },
    source: { type: "string", description: "Data origin and date." },
    document: documentField, revision: { type: "string", description: "From visualize_compile." },
  }),
  definition("artifact_present", "Show a standalone HTML artifact as a card where you call it. Use for the user's or repository's own design system, or an experience the Zeros kit cannot express. The artifact keeps its own design and does not follow Zeros appearance. For charts, diagrams and reports use visualize_present instead.", {
    title: { type: "string" },
    path: { type: "string", description: "A .html file you wrote, relative to the workspace folder. One complete self-contained offline document: inline CSS and JS, data: assets, no network requests, at most 2 MB." },
    html: { type: "string", maxLength: 44000, description: "Instead of path, a small document passed inline." },
  }, ["title"]),
];

function result(text: string, isError = false) {
  return { content: [{ type: "text" as const, text }], isError };
}

const create = z.strictObject({ template: z.enum(Object.keys(starters) as (keyof typeof starters)[]) });
const compile = z.strictObject({ document: z.unknown() });
const revisionInput = z.strictObject({ revision: z.string().uuid() });
const meta = { title: z.string(), source: z.string().optional(), insight: z.string().optional() };
const quick = z.strictObject({
  ...meta, filter: z.string().optional(),
  group: z.string().optional(),
  chart: z.enum(shortcuts), columns: z.array(z.string()).min(1).max(32), rows: z.array(z.unknown()).min(1).max(2000),
});
const diagram = z.strictObject({ ...meta, mermaid: z.string() });
const graph = z.strictObject({ ...meta, edges: z.unknown(), nodes: z.unknown().optional(), direction: z.unknown().optional() });
const custom = z.strictObject({ title: z.string(), html: z.string().optional(), path: z.string().optional() });

function directDocument(input: unknown): Visualization {
  // A document may leave out what an agent has no reason to type.
  const whole = (value: unknown) => visualizationSchema.parse({ version: 1, columns: [], rows: [], ...(value as object) });
  if (input && typeof input === "object" && "document" in input) return whole(z.strictObject({ document: z.looseObject({}) }).parse(input).document);
  if (input && typeof input === "object" && "blocks" in input) return whole(input);
  if (input && typeof input === "object" && "mermaid" in input) {
    const { mermaid, ...metadata } = diagram.parse(input);
    return visualizationSchema.parse({ version: 1, ...metadata, rows: [], columns: [], // Models often double-escape line breaks, which Mermaid reads as one line.
      blocks: [{ kind: "mermaid", source: mermaid.includes("\n") ? mermaid : mermaid.replaceAll("\\n", "\n") }] });
  }
  if (input && typeof input === "object" && "edges" in input) {
    const { edges, nodes, direction, ...metadata } = graph.parse(input);
    return visualizationSchema.parse({
      version: 1, ...metadata, layout: "focus", rows: [], columns: [],
      blocks: [{ kind: "canvas", edges, ...(nodes ? { nodes } : {}), ...(direction ? { direction } : {}) }],
    });
  }
  const { chart, ...metadata } = quick.parse(input);
  const [x, ...rest] = metadata.columns;
  const grouped = ["graph", "sankey", "heatmap"].includes(chart);
  // The second dimension of a matrix or flow stays even when it is also the filter.
  const measures = rest.filter((name, index) => (grouped && !index || name !== metadata.filter) && name !== metadata.group);
  const series = metadata.group && !["graph", "sankey", "heatmap"].includes(chart) ? { group: metadata.group } : {};
  delete metadata.group;
  const y = grouped ? measures.slice(1) : measures;
  const blocks: Visualization["blocks"] = [];
  const summary = chart === "report" || chart === "dashboard";
  if (summary) {
    // Summing a rate or an average misstates it.
    const items = y.slice(0, 4).map(column => ({
      column, aggregate: /%|\b(rate|ratio|average|avg|mean|median|score|p\d\d)\b/i.test(column) ? "mean" as const : "sum" as const,
    }));
    blocks.push({ kind: "metrics", items });
  }
  const name = (y.length === 1 ? y[0] + " by " + x : "By " + x).slice(0, 100);
  if (chart === "dashboard") blocks.push(
    { kind: "chart", chart: "area", x, y: y.slice(0, 1), ...series, title: (y[0] + " by " + x).slice(0, 100), width: y.length > 1 ? "half" : "full" },
    ...y.slice(1, 2).map(column => ({ kind: "chart" as const, chart: "bar" as const, x, y: [column], ...series, title: (column + " by " + x).slice(0, 100), width: "half" as const })),
  );
  else if (chart !== "table") blocks.push({
    kind: "chart", chart: chart === "report" ? "bar" : chart, x, y, ...series, ...(grouped && { group: measures[0] }), title: name,
  });
  if (summary || chart === "table") blocks.push({ kind: "table" });
  return visualizationSchema.parse({ version: 1, ...metadata, ...(chart === "dashboard" && { layout: "dashboard" }), blocks });
}

/** Scoped to an execution. Only the complete presented snapshot travels with chat history. */
export class VisualizationTools {
  private readonly revisions = new Map<string, string>();

  call(name: string, input: unknown) {
    if (!visualizeDefinitions.some(tool => tool.name === name)) return null;
    try {
      if (name === "visualize_create") {
        const { template } = create.parse(input);
        return result(JSON.stringify({ reference, document: starters[template] }));
      }
      if (name === "visualize_present" && input && typeof input === "object" && "revision" in input) {
        const snapshot = this.revisions.get(revisionInput.parse(input).revision);
        return snapshot ? result(snapshot) : result("Revision unavailable. Compile again.", true);
      }
      if (name === "artifact_present") {
        const given = custom.parse(input);
        if ((given.html === undefined) === (given.path === undefined)) return result("Pass either path or html.", true);
        const artifact = htmlArtifactSchema.parse({ version: 1, ...given });
        const json = JSON.stringify(artifact);
        if (json.length > visualizationLimit) return result("Write the HTML artifact to a file and pass its path.", true);
        return result(htmlArtifactPrefix + json);
      }
      const document = directDocument(name === "visualize_compile" ? compile.parse(input) : input);
      const json = JSON.stringify(document);
      if (json.length > visualizationLimit) return result("Reduce the snapshot to 48000 characters.", true);
      const snapshot = visualizationPrefix + json;
      if (name === "visualize_present") return result(snapshot);
      const revision = crypto.randomUUID();
      if (this.revisions.size >= 8) this.revisions.delete(this.revisions.keys().next().value!);
      this.revisions.set(revision, snapshot);
      return result(JSON.stringify({ revision, title: document.title, blocks: document.blocks.length, rows: document.rows.length }));
    } catch (error) {
      if (!(error instanceof z.ZodError)) throw error;
      return result(error.issues.slice(0, 4).map(issue => issue.path.length
        ? issue.path.join(".") + ": " + issue.message : issue.message).join("\n"), true);
    }
  }
}
