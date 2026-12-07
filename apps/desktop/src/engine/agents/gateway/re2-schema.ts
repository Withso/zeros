import type { McpToolLike } from "./aggregate";

// Antigravity validates every tool schema at the start of every turn and fails
// the whole turn when one does not load: Go RE2 compiles each `pattern`, every
// `$ref` must resolve, and Gemini function declarations take only object
// inputs. This view only widens a schema or leaves a tool out; the owning MCP
// server still validates the arguments it receives.

const MAX_RE2_REPEAT = 1000;
const RE2_LETTER_ESCAPES = new Set("dDwWsSbBfnrtvpPx");

/** An RE2-compatible pattern accepting at least what `pattern` accepts, or
 *  undefined when none can be derived. */
export function re2Pattern(pattern: string): string | undefined {
  let out = "";
  let depth = 0;
  for (let i = 0; i < pattern.length;) {
    const c = pattern[i]!;
    if (c === "\\") {
      const escape = re2Escape(pattern, i);
      if (!escape) return undefined;
      out += escape.text;
      i = escape.end;
    } else if (c === "[") {
      const end = classEnd(pattern, i);
      if (end === undefined) return undefined;
      let text = "[";
      for (let j = i + 1; j < end;) {
        if (pattern[j] !== "\\") { text += pattern[j]; j++; continue; }
        const escape = re2Escape(pattern, j);
        if (!escape) return undefined;
        text += escape.text;
        j = escape.end;
      }
      out += text + "]";
      i = end + 1;
    } else if (c === "(") {
      depth++;
      if (pattern[i + 1] !== "?") { out += c; i++; continue; }
      if (pattern[i + 2] === ":") { out += "(?:"; i += 3; continue; }
      if (pattern[i + 2] === "<" && /[A-Za-z_]/.test(pattern[i + 3] ?? "")) { out += "(?P<"; i += 3; continue; }
      return undefined;
    } else if (c === ")") {
      if (--depth < 0) return undefined;
      out += c;
      i++;
    } else if (c === "{") {
      const match = /^\{(\d+)(,(\d*))?\}/.exec(pattern.slice(i));
      if (!match) { out += c; i++; continue; }
      const min = Number(match[1]);
      const max = match[3] ? Number(match[3]) : undefined;
      out += min > MAX_RE2_REPEAT || (max ?? 0) > MAX_RE2_REPEAT ? (min > 0 ? "+" : "*") : match[0];
      i += match[0].length;
    } else {
      out += c;
      i++;
    }
  }
  return depth === 0 ? out : undefined;
}

function re2Escape(pattern: string, at: number): { text: string; end: number } | undefined {
  const next = pattern[at + 1];
  if (next === undefined) return undefined;
  if (next === "u") {
    const hex = /^[0-9A-Fa-f]{4}/.exec(pattern.slice(at + 2))?.[0];
    return hex ? { text: `\\x{${hex}}`, end: at + 6 } : undefined;
  }
  if (next === "p" || next === "P") {
    const property = /^\{([A-Za-z_]+)\}/.exec(pattern.slice(at + 2));
    return property ? { text: pattern.slice(at, at + 2 + property[0].length), end: at + 2 + property[0].length } : undefined;
  }
  if (/[1-9]/.test(next)) return undefined;
  if (/[A-Za-z]/.test(next) && !RE2_LETTER_ESCAPES.has(next)) return undefined;
  return { text: `\\${next}`, end: at + 2 };
}

/** Index of the `]` closing the class opened at `at`. */
function classEnd(pattern: string, at: number): number | undefined {
  let i = at + 1;
  if (pattern[i] === "^") i++;
  // ECMAScript reads `[]` and `[^]` as empty classes; RE2 reads `]` as a member.
  if (pattern[i] === "]") return undefined;
  for (; i < pattern.length; i++) {
    if (pattern[i] === "\\") i++;
    else if (pattern[i] === "]") return i;
  }
  return undefined;
}

type Schema = Record<string, unknown>;
const isSchema = (value: unknown): value is Schema =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const SCHEMA_MAPS = ["properties", "$defs", "definitions", "dependentSchemas", "dependencies"];
const SCHEMA_LISTS = ["allOf", "anyOf", "oneOf", "prefixItems"];
const SCHEMA_VALUES = ["items", "additionalItems", "additionalProperties", "unevaluatedItems",
  "unevaluatedProperties", "contains", "propertyNames", "not", "if", "then", "else"];

/** Whether a `$ref` resolves to a location inside `root`. */
function resolves(root: unknown, ref: string): boolean {
  if (!ref.startsWith("#")) return false;
  const pointer = ref.slice(1);
  if (pointer === "") return true;
  if (!pointer.startsWith("/")) return false;
  let node = root;
  for (const raw of pointer.slice(1).split("/")) {
    let segment: string;
    try { segment = decodeURIComponent(raw).replaceAll("~1", "/").replaceAll("~0", "~"); } catch { return false; }
    if (Array.isArray(node) ? !/^(0|[1-9][0-9]*)$/.test(segment) || Number(segment) >= node.length
      : !isSchema(node) || !Object.hasOwn(node, segment)) return false;
    node = (node as Record<string, unknown>)[segment];
  }
  return true;
}

function re2Schema(schema: unknown, root: unknown): unknown {
  if (!isSchema(schema)) return schema;
  let copy: Schema | undefined;
  const set = (key: string, value: unknown) => {
    if (value === schema[key]) return;
    copy ??= { ...schema };
    if (value === undefined) delete copy[key];
    else copy[key] = value;
  };
  if (typeof schema.$ref === "string" && !resolves(root, schema.$ref)) set("$ref", undefined);
  if (typeof schema.pattern === "string") set("pattern", re2Pattern(schema.pattern));
  if (isSchema(schema.patternProperties)) {
    const entries = Object.entries(schema.patternProperties);
    const kept = entries.flatMap(([key, value]) => {
      const pattern = re2Pattern(key);
      return pattern === undefined ? [] : [[pattern, re2Schema(value, root)] as const];
    });
    const changed = kept.length !== entries.length ||
      kept.some(([key, value], index) => key !== entries[index]![0] || value !== entries[index]![1]);
    if (changed) set("patternProperties", Object.fromEntries(kept));
    // A property only the dropped key allowed must not become an error.
    if (kept.length !== entries.length) {
      set("additionalProperties", undefined);
      set("unevaluatedProperties", undefined);
    }
  }
  for (const key of SCHEMA_MAPS) {
    const map = schema[key];
    if (!isSchema(map)) continue;
    let next: Schema | undefined;
    for (const [name, value] of Object.entries(map)) {
      const converted = re2Schema(value, root);
      if (converted !== value) (next ??= { ...map })[name] = converted;
    }
    if (next) set(key, next);
  }
  for (const key of [...SCHEMA_LISTS, ...SCHEMA_VALUES]) {
    const value = schema[key];
    if (Array.isArray(value)) {
      const converted = value.map(item => re2Schema(item, root));
      if (converted.some((item, index) => item !== value[index])) set(key, converted);
    } else if (value !== undefined && (copy === undefined || key in copy)) {
      set(key, re2Schema(value, root));
    }
  }
  return copy ?? schema;
}

/** The tool list for Antigravity's schema loader. A tool whose input is not an
 *  object cannot be declared to Gemini; it is left out and reported. */
export function re2CompatibleTools(tools: readonly McpToolLike[], onOmit?: (name: string) => void): McpToolLike[] {
  return tools.flatMap(tool => {
    const declared = tool.inputSchema;
    const input = declared === undefined ? { type: "object" }
      : isSchema(declared) && declared.type === undefined ? { ...declared, type: "object" } : declared;
    if (!isSchema(input) || input.type !== "object") {
      onOmit?.(tool.name);
      return [];
    }
    const inputSchema = re2Schema(input, input);
    const outputSchema = re2Schema(tool.outputSchema, tool.outputSchema);
    if (inputSchema === declared && outputSchema === tool.outputSchema) return [tool];
    return [{ ...tool, inputSchema, ...(outputSchema === undefined ? {} : { outputSchema }) }];
  });
}
