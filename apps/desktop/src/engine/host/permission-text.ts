import type { RequestPermissionRequest } from "@zeros/protocol/agent-events";

/**
 * What a remote approver reads before allowing a provider's action: the
 * action itself, taken from the tool call's input, never from text the model
 * wrote about it. The exact command for a command, the paths for a file
 * change, the URL for a fetch, the pattern and folder for a search, and the
 * whole input otherwise. Text the provider or model supplied comes last,
 * labeled. Commands, patterns, URLs and the input shown whole appear verbatim;
 * only values known to be paths (file paths, locations, the command's folder
 * and the search folder) show the checkout as `.` and the home folder as `~`.
 * Every field is escaped before the lines are joined, so no value can add a
 * line, move the cursor or reorder the text, and the result is cut last.
 * `plan`: the agent's own request to leave planning.
 */
export function permissionText(
  request: RequestPermissionRequest,
  roots: { checkout: string; home: string; platform?: NodeJS.Platform },
  max: number,
  plan = false,
): string {
  const project = hostPathProjector(roots);
  const { toolCall } = request;
  const raw = record(toolCall.rawInput);
  const title = toolCall.title?.trim() ?? "";
  // A bare tool name ("Bash", "mcp__server__tool") names the tool; any other title may be the model's own words.
  const toolName = /^[A-Za-z][\w.-]{0,63}$/.test(title) ? title : null;
  const kind = actionKind(toolCall.kind ?? null, toolName);
  const label = visible(request.mcpTool ? `${request.mcpTool.server} · ${request.mcpTool.tool}` : toolName ?? KIND_LABEL[kind] ?? "Tool");

  // A finished plan reads as such, and not as the tool's input. The chat shows it too (agent-updates.ts).
  const action = plan && string(raw?.plan)?.trim() || describe(kind, raw, toolCall.locations ?? [], project);
  const first = action ? `${label}: ${visible(action)}` : raw && Object.keys(raw).length ? `${label}: ${visible(stableJson(raw))}` : label;

  const details: string[] = [];
  const cwd = commandFolder(raw);
  if (cwd && kind === "execute") details.push(`In: ${visible(project(cwd))}`);
  // Built by the provider adapter from the native request: network hosts and extra file access.
  for (const item of request.contextItems ?? []) if (item.trim()) details.push(visible(item.trim()));
  const said = new Set<string>();
  for (const text of [request.title, string(raw?.description), string(raw?.reason), toolName ? undefined : title]) {
    const value = text?.trim();
    if (!value || said.has(value) || restates(value, action)) continue;
    said.add(value);
    details.push(`Agent's description: ${visible(value)}`);
  }
  const rest = bounded(details.join("\n"), Math.min(1024, Math.floor(max / 4)));
  // An app shows what begins like this as a plan to approve. A title or a server's name can be anybody's words.
  const shown = plan || !first.startsWith("ExitPlanMode") ? first : `Tool ${first}`;
  return rest ? `${bounded(shown, max - rest.length - 1)}\n${rest}` : bounded(shown, max);
}

/** A label that only repeats the action, such as Codex's "Run: <command, shortened>". */
function restates(text: string, action: string | null): boolean {
  if (!action) return false;
  const core = text.replace(/^[A-Za-z ]{1,24}:\s*/, "").replace(/(?:…|\.\.\.)$/, "").trim();
  return !!core && action.startsWith(core);
}

type Kind = "execute" | "edit" | "delete" | "move" | "read" | "fetch" | "web_search" | "search" | "list" | "other";

const KIND_LABEL: Partial<Record<Kind, string>> = {
  execute: "Run command", edit: "Edit", delete: "Delete", move: "Move", read: "Read", fetch: "Fetch",
  web_search: "Web search", search: "Search", list: "List",
};

/** Claude reports every tool as kind `other` and names it instead. */
const CLAUDE_TOOLS: Record<string, Kind> = {
  Bash: "execute", BashOutput: "read", Edit: "edit", MultiEdit: "edit", Write: "edit", NotebookEdit: "edit",
  Read: "read", WebFetch: "fetch", WebSearch: "web_search", Grep: "search", Glob: "search", LS: "list",
};

function actionKind(kind: string | null, toolName: string | null): Kind {
  if (kind && kind !== "other" && kind in KIND_LABEL) return kind as Kind;
  const named = toolName ? CLAUDE_TOOLS[toolName] ?? CLAUDE_TOOLS[toolName[0]!.toUpperCase() + toolName.slice(1)] : undefined;
  return named ?? "other";
}

function describe(kind: Kind, raw: Record<string, unknown> | null, locations: Array<{ path: string }>, project: (text: string) => string): string | null {
  // A command is shown exactly as it runs: `~` or `.` inside one would mean something else.
  const command = commandText(raw?.argv) ?? commandText(raw?.command) ?? commandText(raw?.cmd);
  if (command) return command;
  const paths = [
    raw?.file_path, raw?.filePath, raw?.notebook_path, raw?.source, raw?.destination, raw?.old_path, raw?.new_path,
    ...(Array.isArray(raw?.filePaths) ? raw.filePaths : []), ...(kind === "search" ? [] : [raw?.path]),
    ...locations.map(location => location?.path),
  ].flatMap(value => string(value)?.trim() ? [project(string(value)!.trim())] : []);
  const unique = [...new Set(paths)];
  const url = string(raw?.url);
  if (url) return url;
  if (kind === "search" || string(raw?.pattern)) {
    const pattern = string(raw?.pattern) ?? string(raw?.query);
    if (pattern) {
      const where = string(raw?.path) ?? string(raw?.glob);
      return where ? `${pattern} in ${project(where)}` : pattern;
    }
  }
  if (kind === "web_search" && string(raw?.query)) return string(raw?.query)!;
  return unique.length ? unique.join(", ") : null;
}

/** Where a command runs. OpenCode names a folder the model chose `workdir`, and its own one `cwd`. */
export const commandFolder = (raw: Record<string, unknown> | null): string | undefined => string(raw?.workdir) ?? string(raw?.cwd);

/** A command string as given, or an argument vector quoted so each argument reads unambiguously. */
function commandText(value: unknown): string | null {
  if (typeof value === "string") return value.trim() ? value : null;
  if (!Array.isArray(value) || !value.length || !value.every(part => typeof part === "string")) return null;
  return (value as string[]).map(part => /^[\w@%+=:,./-]+$/.test(part) ? part : `'${part.replaceAll("'", "'\\''")}'`).join(" ");
}

/** `root` becomes `.` and `home` becomes `~` where a whole path segment starts with them. */
export function hostPathProjector({ checkout, home, platform = process.platform }: { checkout: string; home: string; platform?: NodeJS.Platform }) {
  const windows = platform === "win32";
  const separators = windows ? "[\\\\/]" : "/";
  const replacements = [[checkout, "."], [home, "~"]]
    .filter(([root]) => root && root.length > 1)
    .map(([root, short]) => {
      const trimmed = root!.replace(windows ? /[\\/]+$/ : /\/+$/, "");
      const escape = (part: string) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const escaped = windows ? trimmed.split(/[\\/]/).map(escape).join(separators) : escape(trimmed);
      return [new RegExp(`${escaped}(?=${separators}|$|[\\s"'\`;:,)\\]}|&<>])`, windows ? "gi" : "g"), short!] as const;
    });
  return (text: string) => replacements.reduce((current, [pattern, short]) => current.replace(pattern, short), text);
}

/**
 * Text as an approver must see it: C0 controls (line breaks and tabs
 * included) as their Control Pictures, DEL as ␡, and C1 controls, format
 * characters (bidi overrides, zero-width marks, BOM) and the Unicode line and
 * paragraph separators as `<U+XXXX>`.
 */
export function visible(text: string): string {
  // eslint-disable-next-line no-control-regex -- intentional: every control character is replaced with a visible form
  return text.replace(/[\u0000-\u001F\u007F]|[\u0080-\u009F\u2028\u2029]|\p{Cf}/gu, character => {
    const code = character.codePointAt(0)!;
    if (code < 0x20) return String.fromCodePoint(0x2400 + code);
    if (code === 0x7f) return "\u2421";
    return `<U+${code.toString(16).toUpperCase().padStart(4, "0")}>`;
  });
}

/** At most `max` UTF-16 units; a cut says how much it left out and never ends in half a surrogate pair. */
export function bounded(text: string, max: number): string {
  if (text.length <= max) return text;
  const marker = (hidden: number) => ` … (${hidden} more characters not shown)`;
  let keep = max;
  for (let pass = 0; pass < 4; pass++) keep = Math.max(0, max - marker(text.length - keep).length);
  let head = text.slice(0, keep);
  while (head && (/[\uD800-\uDBFF]$/.test(head) || head.length + marker(text.length - head.length).length > max)) head = head.slice(0, -1);
  return `${head}${marker(text.length - head.length)}`.slice(0, max);
}

/** JSON with keys sorted at every level, so the same input always reads the same. */
function stableJson(value: unknown, depth = 0): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (depth > 6) return '"…"';
  if (Array.isArray(value)) return `[${value.slice(0, 64).map(item => stableJson(item, depth + 1)).join(",")}${value.length > 64 ? ',"…"' : ""}]`;
  const keys = Object.keys(value).sort();
  const entries = keys.slice(0, 64)
    .map(key => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key], depth + 1)}`);
  if (keys.length > 64) entries.push(`"…":"<${keys.length - 64} more keys>"`);
  return `{${entries.join(",")}}`;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function string(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
