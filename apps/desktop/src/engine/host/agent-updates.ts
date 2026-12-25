import type { SessionUpdate } from "@zeros/protocol/agent-events";
import {
  REMOTE_AGENT_TEXT_LIMITS, REMOTE_AGENT_TODOS_MAX, RemoteAgentModeIdSchema, RemoteAgentPathSchema, RemoteAgentUpdateSchema,
  RemoteToolKindSchema, RemoteToolStatusSchema, type RemoteAgentUpdate,
} from "@zeros/protocol/remote-agents";
import { bounded, hostPathProjector } from "./permission-text";

/** The folders a host shows by name: the session's checkout, as `.`, and the host account's home, as `~`. */
export interface HostPathRoots { checkout: string; home: string; platform?: NodeJS.Platform }

type ToolUpdate = Extract<RemoteAgentUpdate, { sessionUpdate: "tool_call" | "tool_call_update" }>;
type ToolContent = NonNullable<ToolUpdate["content"]>[number];

const MAX_LOCATIONS = 32;
const MAX_CONTENT = 16;
/**
 * The most a tool's output and diffs take in one update, in UTF-16 units. An
 * update is kept in the host transcript for good, so this, not the output's
 * size, bounds what one tool step adds to it.
 */
export const HOST_TOOL_CONTENT_BUDGET = 64 * 1024;
/** Output with less room than this left is counted as not shown rather than cut to a stub. */
const MIN_TOOL_TEXT = 256;
/** The most of one output a running tool's update carries: its completion carries the whole bounded output. */
export const HOST_RUNNING_TOOL_TEXT = 4 * 1024;
const TODO_TEXT = 1024;
const TODO_STATUSES = new Set(["pending", "in_progress", "completed"]);

/**
 * A path as a controller may see it: relative to the checkout, or `~/…`
 * inside the host account's home. A relative path is the session's own,
 * inside the checkout. Every other path, and any that climbs with `..`, has
 * no remote form. On Windows the folders match without regard to case and
 * with either slash, and the result always uses `/`.
 */
export function remotePath(value: string, roots: HostPathRoots): string | null {
  const windows = (roots.platform ?? process.platform) === "win32";
  if (!value || value.includes("\0")) return null;
  const slashed = windows ? value.replaceAll("\\", "/") : value;
  const key = (text: string) => windows ? text.toLowerCase() : text;
  const under = (root: string) => {
    const base = (windows ? root.replaceAll("\\", "/") : root).replace(/\/+$/, "");
    if (base.length < 2) return null;
    if (key(slashed) === key(base)) return "";
    return key(slashed).startsWith(`${key(base)}/`) ? slashed.slice(base.length + 1) : null;
  };
  const absolute = slashed.startsWith("/") || (windows && /^[A-Za-z]:/.test(slashed));
  let prefix = "";
  let relative = under(roots.checkout);
  if (relative === null) {
    relative = under(roots.home);
    prefix = "~/";
  }
  if (relative === null) {
    if (absolute) return null;
    relative = slashed;
    prefix = "";
  }
  const segments = relative.split("/").filter(segment => segment !== "" && segment !== ".");
  if (!segments.length || segments.includes("..")) return null;
  const result = prefix + segments.join("/");
  return RemoteAgentPathSchema.safeParse(result).success ? result : null;
}

/**
 * The version 4 form of a provider's tool activity or mode change, or null
 * when it has none. Paths become checkout- or home-relative, and those with
 * no remote form are left out; titles show the folders as `.` and `~`. A
 * tool's output keeps its start and end within the content budget, less
 * while the tool is `running`, a diff too large to send is named rather than
 * cut, and a plan's or to-do list's items travel with the tool call that set
 * them. `plans`: the agent has a tool of its own that shows a finished plan.
 * Text replies are published separately, in pieces.
 */
export function remoteToolUpdate(update: SessionUpdate, roots: HostPathRoots, options: { running?: boolean; plans?: boolean } = {}): RemoteAgentUpdate | null {
  if (update.sessionUpdate === "current_mode_update") {
    const mode = RemoteAgentModeIdSchema.safeParse(update.currentModeId);
    return mode.success ? { sessionUpdate: "current_mode_update", currentModeId: mode.data } : null;
  }
  if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return null;
  if (typeof update.toolCallId !== "string" || !update.toolCallId || update.toolCallId.length > 128) return null;
  const project = hostPathProjector(roots);
  const fields: Record<string, unknown> = {};
  if (typeof update.title === "string") fields.title = bounded(project(update.title), REMOTE_AGENT_TEXT_LIMITS.title);
  else if (update.sessionUpdate === "tool_call") fields.title = "";
  const kind = RemoteToolKindSchema.safeParse(update.kind);
  if (kind.success) fields.kind = kind.data;
  const status = RemoteToolStatusSchema.safeParse(update.status);
  if (status.success) fields.status = status.data;
  const named = update.locations?.length ? update.locations : fields.kind === "read" ? readFile(update.rawInput) : null;
  if (Array.isArray(named)) {
    const locations = named.flatMap(location => {
      const path = typeof location?.path === "string" ? remotePath(location.path, roots) : null;
      if (!path) return [];
      return [Number.isSafeInteger(location.line) && location.line! > 0 ? { path, line: location.line! } : { path }];
    }).slice(0, MAX_LOCATIONS);
    if (locations.length) fields.locations = locations;
  }
  const plan = options.plans ? planText(update) : null;
  if (plan !== null) {
    // An app knows it by the tool's name, which a change alone may leave out.
    if (update.kind === "switch_mode") fields.title = "ExitPlanMode";
    fields.content = toolContent([{ type: "content", content: { type: "text", text: plan } }], roots, REMOTE_AGENT_TEXT_LIMITS.toolText);
  } else if (Array.isArray(update.content)) {
    const content = toolContent(update.content, roots, options.running ? HOST_RUNNING_TOOL_TEXT : REMOTE_AGENT_TEXT_LIMITS.toolText);
    if (content.length) fields.content = content;
  }
  const parent = (update as { parentToolId?: unknown }).parentToolId;
  if (typeof parent === "string" && parent && parent.length <= 128) fields.parentToolId = parent;
  const todos = todoItems(update.rawInput);
  if (todos) fields.todos = todos;
  const shaped = { sessionUpdate: update.sessionUpdate, toolCallId: update.toolCallId, ...fields };
  const parsed = RemoteAgentUpdateSchema.safeParse(shaped);
  if (parsed.success) return parsed.data;
  // Too large as a whole: the tool's output is left out, never cut mid-field.
  const { content: _omitted, ...rest } = shaped as typeof shaped & { content?: unknown };
  const smaller = RemoteAgentUpdateSchema.safeParse(rest);
  return smaller.success ? smaller.data : null;
}

/**
 * At most `max` UTF-16 units: the start and the end of the text, with the
 * exact number of characters left out between them. Never splits a surrogate pair.
 */
export function clipped(text: string, max: number): string {
  if (text.length <= max) return text;
  const marker = (hidden: number) => `\n… (${hidden} more characters not shown) …\n`;
  // The marker for the whole length is at least as long as the final one.
  const keep = Math.max(0, max - marker(text.length).length);
  let head = text.slice(0, Math.ceil(keep / 2));
  let tail = keep > head.length ? text.slice(text.length - (keep - head.length)) : "";
  if (/[\uD800-\uDBFF]$/.test(head)) head = head.slice(0, -1);
  if (/^[\uDC00-\uDFFF]/.test(tail)) tail = tail.slice(1);
  return head + marker(text.length - head.length - tail.length) + tail;
}

/** The file of a read, which most providers name only in the tool's input. */
function readFile(input: unknown): { path: string; line?: number }[] {
  const { file_path, path, filePath, target_file } = (input ?? {}) as Record<string, unknown>;
  const file = [file_path, path, filePath, target_file].find(value => typeof value === "string" && value);
  return typeof file === "string" ? [{ path: file }] : [];
}

const contentSize = (item: ToolContent) => item.type === "text" ? item.text.length : (item.oldText?.length ?? 0) + item.newText.length;

/**
 * A tool's output and diffs within the content budget, in order. Text keeps
 * its start and end; a diff that doesn't fit is named instead; a terminal or
 * an item naming a path with no remote form is left out; whatever no longer
 * fits, and anything past 16 items, is counted in a closing line.
 */
function toolContent(items: unknown[], roots: HostPathRoots, textLimit: number): ToolContent[] {
  const shown: ToolContent[] = [];
  let hidden = 0;
  let remaining = HOST_TOOL_CONTENT_BUDGET;
  for (const value of items) {
    const item = value as { type?: unknown; content?: { type?: unknown; text?: unknown }; path?: unknown; oldText?: unknown; newText?: unknown } | null;
    let next: ToolContent | null = null;
    if (item?.type === "content" && item.content?.type === "text" && typeof item.content.text === "string") {
      if (remaining < MIN_TOOL_TEXT) {
        hidden++;
        continue;
      }
      next = { type: "text", text: clipped(item.content.text, Math.min(textLimit, remaining)) };
    } else if (item?.type === "diff" && typeof item.path === "string" && typeof item.newText === "string") {
      const path = remotePath(item.path, roots);
      if (!path) continue;
      const oldText = typeof item.oldText === "string" ? item.oldText : undefined;
      const diff: ToolContent = { type: "diff", path, ...(oldText === undefined ? {} : { oldText }), newText: item.newText };
      const fits = item.newText.length <= REMOTE_AGENT_TEXT_LIMITS.diff && (oldText?.length ?? 0) <= REMOTE_AGENT_TEXT_LIMITS.diff
        && contentSize(diff) <= remaining;
      next = fits ? diff : { type: "text", text: `The changes to ${path} are too large to show here.` };
      if (!fits && contentSize(next) > remaining) {
        hidden++;
        continue;
      }
    } else continue;
    shown.push(next);
    remaining -= contentSize(next);
  }
  if (!hidden && shown.length <= MAX_CONTENT) return shown;
  const kept = shown.slice(0, MAX_CONTENT - 1);
  return [...kept, { type: "text", text: `${shown.length - kept.length + hidden} more results not shown.` }];
}

/** A finished plan, from the input of the tool that shows it: Claude's, until the person has decided on it, or Cursor's. */
function planText(update: Extract<SessionUpdate, { sessionUpdate: "tool_call" | "tool_call_update" }>): string | null {
  const { plan } = (update.rawInput ?? {}) as { plan?: unknown };
  const shows = update.kind === "switch_mode" ? update.status !== "completed" && update.status !== "failed" : update.title === "Creating plan";
  return shows && typeof plan === "string" && plan.trim() ? plan : null;
}

/** A plan's or to-do list's items, as Local shows them: from `todos` in the tool's input. */
function todoItems(input: unknown): Array<{ content: string; status: "pending" | "in_progress" | "completed" }> | null {
  const todos = input && typeof input === "object" ? (input as { todos?: unknown }).todos : undefined;
  if (!Array.isArray(todos)) return null;
  const items = todos.flatMap(item => {
    const { content, status } = (item ?? {}) as { content?: unknown; status?: unknown };
    if (typeof content !== "string" || typeof status !== "string" || !TODO_STATUSES.has(status)) return [];
    return [{ content: bounded(content, TODO_TEXT), status: status as "pending" | "in_progress" | "completed" }];
  });
  if (items.length <= REMOTE_AGENT_TODOS_MAX) return items;
  const more = items.length - REMOTE_AGENT_TODOS_MAX + 1;
  return [...items.slice(0, REMOTE_AGENT_TODOS_MAX - 1), { content: `${more} more items not shown`, status: "pending" }];
}
