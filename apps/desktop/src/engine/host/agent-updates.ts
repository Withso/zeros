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
 * no remote form are left out; titles show the folders as `.` and `~`. Each
 * field is cut to its limit with a stated count, a diff too large to send is
 * named rather than cut, and a plan's or to-do list's items travel with the
 * tool call that set them. Text replies are published separately, in pieces.
 */
export function remoteToolUpdate(update: SessionUpdate, roots: HostPathRoots): RemoteAgentUpdate | null {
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
  if (Array.isArray(update.locations)) {
    const locations = update.locations.flatMap(location => {
      const path = typeof location?.path === "string" ? remotePath(location.path, roots) : null;
      if (!path) return [];
      return [Number.isSafeInteger(location.line) && location.line! > 0 ? { path, line: location.line! } : { path }];
    }).slice(0, MAX_LOCATIONS);
    if (locations.length) fields.locations = locations;
  }
  if (Array.isArray(update.content)) {
    const content = update.content.flatMap((item): ToolContent[] => {
      if (item?.type === "content" && item.content?.type === "text" && typeof item.content.text === "string")
        return [{ type: "text", text: bounded(item.content.text, REMOTE_AGENT_TEXT_LIMITS.toolText) }];
      if (item?.type !== "diff" || typeof item.path !== "string" || typeof item.newText !== "string") return [];
      const path = remotePath(item.path, roots);
      if (!path) return [];
      const oldText = typeof item.oldText === "string" ? item.oldText : undefined;
      if (item.newText.length > REMOTE_AGENT_TEXT_LIMITS.diff || (oldText?.length ?? 0) > REMOTE_AGENT_TEXT_LIMITS.diff)
        return [{ type: "text", text: `The changes to ${path} are too large to show here.` }];
      return [{ type: "diff", path, ...(oldText === undefined ? {} : { oldText }), newText: item.newText }];
    });
    if (content.length) fields.content = content.length <= MAX_CONTENT ? content
      : [...content.slice(0, MAX_CONTENT - 1), { type: "text", text: `${content.length - MAX_CONTENT + 1} more results not shown.` }];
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
