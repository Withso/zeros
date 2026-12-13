import { z } from "zod";

export const chartKinds = [
  "line", "area", "bar", "stacked", "scatter", "pie", "donut", "funnel", "treemap",
  "heatmap", "histogram", "waterfall", "graph", "sankey", "radar",
] as const;

const label = z.string().trim().min(1).max(100);
const note = z.string().trim().min(1).max(400);
const tone = z.enum(["accent", "green", "violet", "orange", "red", "yellow", "neutral"]).optional();
export const blockKinds = [
  "text", "callout", "metrics", "chart", "table", "mermaid", "canvas", "timeline", "list", "properties", "progress", "code",
] as const;

// Placement is flat: consecutive blocks naming a tab share one tab strip.
const place = {
  width: z.enum(["full", "half", "third", "two-thirds"]).optional(),
  tab: label.optional(), area: z.literal("side").optional(),
};
const metric = z.strictObject({
  column: label.optional(), aggregate: z.enum(["sum", "mean", "last", "change", "min", "max", "count"]).optional(),
  label: label.optional(), unit: label.optional(), value: z.union([label, z.number()]).optional(),
  detail: label.optional(), tone,
}).refine(item => (item.column && item.aggregate && item.value === undefined) ||
  (!item.column && !item.aggregate && item.label && item.value !== undefined),
"Use column with aggregate, or label with value");
const entry = z.strictObject({ label, detail: note.optional(), badge: label.optional(), value: label.optional(), time: label.optional(), tone, active: z.boolean().optional() });
const title = { title: label.optional() };
const block = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("text"), ...place, ...title, text: z.string().min(1).max(4000) }),
  z.strictObject({ kind: z.literal("callout"), ...place, ...title, text: z.string().min(1).max(1000), tone }),
  z.strictObject({ kind: z.literal("metrics"), ...place, items: z.array(metric).min(1).max(6) }),
  z.strictObject({ kind: z.literal("table"), ...place, ...title, columns: z.array(label).min(1).max(32).optional() }),
  z.strictObject({
    kind: z.literal("mermaid"), ...place, ...title,
    source: z.string().trim().min(1).max(12000).refine(
      source => !/(?:^---|%%\s*\{|^[ \t]*click\s|<\/?(?!br\s*\/?>)[a-z]|\b(?:https?|javascript|data):)/im.test(source),
      "Use plain Mermaid syntax without front matter, directives, HTML, links or callbacks",
    ),
  }),
  z.strictObject({
    kind: z.literal("chart"), ...place, chart: z.enum(chartKinds), title: label, unit: label.optional(),
    x: label, y: z.array(label).min(1).max(8), group: label.optional(),
  }),
  z.strictObject({
    kind: z.literal("canvas"), ...place, ...title, direction: z.enum(["right", "down"]).optional(),
    nodes: z.array(z.strictObject({
      id: label, label: label.optional(), detail: note.optional(), group: label.optional(), badge: label.optional(), tone,
    })).max(80).optional(),
    edges: z.array(z.tuple([label, label]).rest(label).refine(edge => edge.length < 4, "Use [from, to] or [from, to, label]")).max(160).optional(),
  }).refine(item => item.nodes?.length || item.edges?.length, "Provide nodes or edges")
    .refine(item => new Set(item.nodes?.map(node => node.id)).size === (item.nodes?.length ?? 0), "Use unique node ids"),
  z.strictObject({ kind: z.literal("timeline"), ...place, ...title, items: z.array(entry).min(1).max(40) }),
  z.strictObject({ kind: z.literal("list"), ...place, ...title, items: z.array(entry).min(1).max(60) }),
  z.strictObject({ kind: z.literal("properties"), ...place, ...title, items: z.array(z.tuple([label, z.union([note, z.number()])])).min(1).max(40) }),
  z.strictObject({
    kind: z.literal("progress"), ...place, ...title,
    items: z.array(z.strictObject({ label, value: z.number().min(0), max: z.number().positive().optional(), tone })).min(1).max(24),
  }),
  z.strictObject({ kind: z.literal("code"), ...place, ...title, text: z.string().min(1).max(8000) }),
]);

const control = z.strictObject({
  label, min: z.number(), max: z.number(), step: z.number().positive(), value: z.number(),
  input: label, output: label, operation: z.enum(["multiply", "divide", "add", "subtract", "percent"]),
}).refine(c => c.min < c.max && c.value >= c.min && c.value <= c.max &&
  (c.operation !== "divide" || c.min > 0 || c.max < 0), "Invalid slider range");

function hasFlowCycle(rows: unknown[][], from: number, to: number) {
  const edges = new Map<string, string[]>();
  const incoming = new Map<string, number>();
  for (const row of rows) {
    const source = String(row[from]);
    const target = String(row[to]);
    if (!edges.has(source)) edges.set(source, []);
    edges.get(source)!.push(target);
    if (!incoming.has(source)) incoming.set(source, 0);
    incoming.set(target, (incoming.get(target) ?? 0) + 1);
  }
  const queue = [...incoming.keys()].filter(name => incoming.get(name) === 0);
  for (const node of queue) {
    for (const target of edges.get(node) ?? []) {
      const count = incoming.get(target)! - 1;
      incoming.set(target, count);
      if (!count) queue.push(target);
    }
  }
  return queue.length !== incoming.size;
}

export const visualizationSchema = z.strictObject({
  version: z.literal(1), title: label, subtitle: z.string().max(400).optional(),
  source: z.string().max(500).optional(), insight: z.string().trim().min(1).max(300).optional(),
  layout: z.enum(["report", "dashboard", "focus"]).optional(),
  columns: z.array(label).max(32),
  rows: z.array(z.array(z.union([z.string().max(2000), z.number(), z.null()])).max(32)).max(2000),
  filter: label.optional(), controls: z.array(control).max(6).optional(),
  blocks: z.array(block).min(1).max(20),
}).superRefine((doc, ctx) => {
  const issue = (message: string) => ctx.addIssue({ code: "custom", message });
  const columns = [...doc.columns];
  if (new Set(columns).size !== columns.length) issue("Use unique columns");
  if (doc.rows.some(row => row.length !== columns.length)) issue("Match each row to the columns");
  if ((!doc.rows.length || !columns.length) && doc.blocks.some(item =>
    item.kind === "chart" || item.kind === "table" || (item.kind === "metrics" && item.items.some(stat => stat.column))))
    issue("Charts, tables and column metrics require columns and data rows");
  if (doc.filter && !columns.includes(doc.filter)) issue("Filter needs a source column");
  const requireColumn = (name: string, numeric = false) => {
    const index = columns.indexOf(name);
    if (index < 0) issue("Unknown column " + name);
    else if (numeric && index < doc.columns.length && doc.rows.some(row => typeof row[index] === "string"))
      issue("Use numbers or null in " + name);
  };
  for (const slider of doc.controls ?? []) {
    requireColumn(slider.input, true);
    if (columns.includes(slider.output)) issue("Use a new output column");
    columns.push(slider.output);
  }
  for (const item of doc.blocks) {
    if (item.kind === "metrics") for (const stat of item.items) if (stat.column) requireColumn(stat.column, stat.aggregate !== "count");
    if (item.kind === "table") for (const name of item.columns ?? []) requireColumn(name);
    if (item.kind !== "chart") continue;
    requireColumn(item.x, item.chart === "scatter");
    for (const name of item.y) requireColumn(name, true);
    if (item.group) requireColumn(item.group);
    if (item.chart === "sankey" && item.group) {
      const from = doc.columns.indexOf(item.x);
      const to = doc.columns.indexOf(item.group);
      if (from < 0 || to < 0) issue("Use source columns for Sankey endpoints");
      else if (hasFlowCycle(doc.rows, from, to)) issue("Remove the Sankey cycle or use a graph");
    }
    if (["heatmap", "graph", "sankey"].includes(item.chart) && !item.group)
      issue("Provide group for the second dimension");
    if (!["bar", "line", "area", "stacked", "radar", "scatter"].includes(item.chart) && item.y.length !== 1)
      issue(item.chart + " takes one measure");
  }
});

export type Visualization = z.infer<typeof visualizationSchema>;
export const visualizationPrefix = "zeros-visualization-v1\n";
export const htmlArtifactPrefix = "zeros-html-artifact-v1\n";
export const visualizationLimit = 48_000;
export const HTML_ARTIFACT_SCHEME = "zeros-artifact";
/** The workspace text reader's limit: a file artifact is read through it. */
export const htmlArtifactFileLimit = 2_000_000;
const artifactPath = z.string().min(1).max(512).refine(path => /\.html?$/i.test(path) && !/^[/~]|^[A-Za-z]:|[\\\0]/.test(path) &&
  path.split("/").every(part => part && part !== "." && part !== ".."), "Use a .html path relative to the workspace folder.");
// Either a small inline document or a file the agent wrote in the workspace.
export const htmlArtifactSchema = z.union([
  z.strictObject({ version: z.literal(1), title: label, html: z.string().min(1).max(44_000) }),
  z.strictObject({ version: z.literal(1), title: label, path: artifactPath }),
]);
export type HtmlArtifact = z.infer<typeof htmlArtifactSchema>;

export function parseVisualization(text: string): Visualization | null {
  if (!text.startsWith(visualizationPrefix) || text.length > visualizationLimit + visualizationPrefix.length) return null;
  try {
    return visualizationSchema.parse(JSON.parse(text.slice(visualizationPrefix.length)));
  } catch {
    return null;
  }
}

export function parseHtmlArtifact(text: string): HtmlArtifact | null {
  if (!text.startsWith(htmlArtifactPrefix) || text.length > visualizationLimit + htmlArtifactPrefix.length) return null;
  try {
    return htmlArtifactSchema.parse(JSON.parse(text.slice(htmlArtifactPrefix.length)));
  } catch {
    return null;
  }
}
