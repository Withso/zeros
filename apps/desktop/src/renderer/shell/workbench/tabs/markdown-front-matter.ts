import { parse as parseToml, stringify as stringifyToml, TomlDate } from "smol-toml";

/** One header value, by how the property list draws it. `raw` is a nested
 *  block the list cannot flatten; it keeps its source lines. */
export type FrontMatterValue =
  | { kind: "text"; text: string }
  | { kind: "number"; text: string }
  | { kind: "date"; text: string }
  | { kind: "boolean"; value: boolean }
  | { kind: "list"; items: string[] }
  | { kind: "raw"; text: string };

export interface FrontMatterProperty {
  key: string;
  value: FrontMatterValue;
}

export interface FrontMatter {
  format: "yaml" | "toml";
  /** The header's own lines, without its fences. */
  source: string;
  /** Null when the header can't be read as properties; it shows as code. */
  properties: FrontMatterProperty[] | null;
  /** The Markdown after the closing fence. */
  body: string;
}

const MAX_HEADER_LINES = 400;

/** A leading `---` YAML or `+++` TOML header, cut from the page the way
 *  GitHub and static site generators read it. An unclosed fence, or a `---`
 *  block that isn't `key: value` lines (a thematic break), stays Markdown. */
export function splitFrontMatter(markdown: string): FrontMatter | null {
  const text = markdown.replace(/^\uFEFF/, "");
  const lines = text.split("\n");
  const first = lines[0]?.replace(/\r$/, "").trimEnd();
  if (first !== "---" && first !== "+++") return null;
  const format = first === "---" ? "yaml" : "toml";
  let close = -1;
  for (let index = 1; index < Math.min(lines.length, MAX_HEADER_LINES); index++) {
    const line = lines[index].replace(/\r$/, "").trimEnd();
    if (line === first || (format === "yaml" && line === "...")) {
      close = index;
      break;
    }
  }
  if (close < 0) return null;
  const source = lines.slice(1, close).map(line => line.replace(/\r$/, "")).join("\n");
  const body = lines.slice(close + 1).join("\n");
  if (format === "toml") return { format, source, properties: tomlProperties(source), body };
  const properties = yamlProperties(source);
  // `---` followed by prose is a horizontal rule, not a header.
  if (properties === undefined) return null;
  return { format, source, properties, body };
}

function tomlProperties(source: string): FrontMatterProperty[] | null {
  let parsed: Record<string, unknown>;
  try {
    parsed = parseToml(source);
  } catch {
    return null;
  }
  return Object.entries(parsed).map(([key, value]) => ({ key, value: tomlValue(value) }));
}

function tomlValue(value: unknown): FrontMatterValue {
  if (typeof value === "boolean") return { kind: "boolean", value };
  if (typeof value === "number" || typeof value === "bigint") return { kind: "number", text: String(value) };
  if (value instanceof TomlDate) return { kind: "date", text: value.toISOString() };
  if (typeof value === "string") return { kind: "text", text: value };
  if (Array.isArray(value) && value.every(item => ["string", "number", "bigint", "boolean"].includes(typeof item) || item instanceof TomlDate))
    return { kind: "list", items: value.map(item => item instanceof TomlDate ? item.toISOString() : String(item)) };
  try {
    return { kind: "raw", text: stringifyToml(Array.isArray(value) ? { value } : value as Record<string, unknown>).trim() };
  } catch {
    return { kind: "raw", text: String(value) };
  }
}

const YAML_KEY = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s#'"{[\-?:][^:#]*?|-[^\s:#][^:#]*?)\s*:(?:\s+(.*))?$/;

/** The common front matter shapes: `key: scalar`, flow lists, block lists
 *  and `|`/`>` text. Anything deeper keeps its lines as a raw value. Returns
 *  undefined when the block isn't a mapping at all. */
function yamlProperties(source: string): FrontMatterProperty[] | null | undefined {
  const lines = source.split("\n");
  const properties: FrontMatterProperty[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim() || /^\s*#/.test(line)) {
      index++;
      continue;
    }
    // Every top-level entry starts at column 0.
    if (/^\s/.test(line)) return properties.length ? null : undefined;
    const match = YAML_KEY.exec(line.trimEnd());
    if (!match) return properties.length ? null : undefined;
    const key = unquote(match[1].trim());
    const inline = stripComment(match[2] ?? "").trim();
    index++;
    const nested: string[] = [];
    while (index < lines.length && (lines[index].trim() === "" || /^\s/.test(lines[index]) || /^-(\s|$)/.test(lines[index]))) {
      nested.push(lines[index]);
      index++;
    }
    while (nested.length && !nested[nested.length - 1].trim()) nested.pop();
    properties.push({ key, value: yamlValue(inline, nested) });
  }
  return properties.length ? properties : undefined;
}

function yamlValue(inline: string, nested: string[]): FrontMatterValue {
  if (/^[|>][+-]?\d*$/.test(inline)) {
    const block = dedent(nested);
    return { kind: "text", text: inline.startsWith(">") ? block.replace(/([^\n])\n(?=[^\n])/g, "$1 ") : block };
  }
  if (inline) {
    if (nested.length) return { kind: "text", text: [inline, ...nested.map(line => line.trim())].join(" ").trim() };
    if (inline.startsWith("[")) {
      const items = flowItems(inline);
      return items ? { kind: "list", items } : { kind: "raw", text: inline };
    }
    if (inline.startsWith("{")) return { kind: "raw", text: inline };
    return scalar(inline);
  }
  if (!nested.length) return { kind: "text", text: "" };
  const items = nested.filter(line => line.trim()).map(line => /^\s*-(?:\s+(.*))?$/.exec(line));
  if (items.every(item => item && !/^[[{]|^[^'"]*:\s/.test(item[1] ?? "")))
    return { kind: "list", items: items.map(item => scalarText(stripComment(item![1] ?? "").trim())) };
  return { kind: "raw", text: dedent(nested) };
}

function scalar(text: string): FrontMatterValue {
  if (/^(true|false)$/i.test(text)) return { kind: "boolean", value: text.toLowerCase() === "true" };
  if (/^(null|~)$/i.test(text)) return { kind: "text", text: "" };
  if (/^[-+]?(\d[\d_]*(\.\d*)?|\.\d+)([eE][-+]?\d+)?$/.test(text)) return { kind: "number", text };
  if (/^\d{4}-\d{2}-\d{2}([Tt ][\d:.]+([Zz]|[-+]\d{2}:?\d{2})?)?$/.test(text)) return { kind: "date", text };
  return { kind: "text", text: scalarText(text) };
}

function scalarText(text: string): string {
  if (/^"(?:[^"\\]|\\.)*"$/.test(text)) {
    try {
      return JSON.parse(text) as string;
    } catch {
      return text.slice(1, -1);
    }
  }
  return unquote(text);
}

function unquote(text: string): string {
  if (/^'(?:[^']|'')*'$/.test(text)) return text.slice(1, -1).replace(/''/g, "'");
  if (/^"(?:[^"\\]|\\.)*"$/.test(text)) return scalarText(text);
  return text;
}

/** ` # note` ends a plain scalar; a `#` inside quotes or a word does not. */
function stripComment(text: string): string {
  let quote: string | null = null;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quote) {
      if (char === "\\" && quote === '"') index++;
      else if (char === quote) quote = null;
    } else if (char === '"' || char === "'") quote = char;
    else if (char === "#" && (index === 0 || /\s/.test(text[index - 1]))) return text.slice(0, index);
  }
  return text;
}

/** `[a, "b, c", 'd']` with scalar items only. */
function flowItems(text: string): string[] | null {
  if (!text.endsWith("]")) return null;
  const inner = text.slice(1, -1);
  const items: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (let index = 0; index < inner.length; index++) {
    const char = inner[index];
    if (quote) {
      current += char;
      if (char === "\\" && quote === '"') current += inner[++index] ?? "";
      else if (char === quote) quote = null;
    } else if (char === '"' || char === "'") {
      quote = char;
      current += char;
    } else if (char === "[" || char === "{") return null;
    else if (char === ",") {
      items.push(current.trim());
      current = "";
    } else current += char;
  }
  if (quote) return null;
  if (current.trim()) items.push(current.trim());
  return items.filter(Boolean).map(scalarText);
}

function dedent(lines: string[]): string {
  const indent = Math.min(...lines.filter(line => line.trim()).map(line => /^\s*/.exec(line)![0].length));
  return lines.map(line => line.slice(Number.isFinite(indent) ? indent : 0)).join("\n").trimEnd();
}
