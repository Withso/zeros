// What one step says: what was done and what with, in the same plain words for
// all agents. How it ended never stands on the line. A step that failed keeps
// its name and has a red sign, and why comes on pointing at it.

import {
  Bell, Brain, CircleStop, FileEdit, FileSearch, FileText, GitCompare, GitPullRequest, Globe, Hourglass,
  ListChecks, MessageSquareText, PenTool, Plug, Search, Sparkles, Terminal, Wrench,
} from "lucide-react";
import { DESIGN_MCP_SERVER } from "@zeros/protocol/composer-mode";
import type { LocalLinkScheme } from "@zeros/protocol/local-orchestration";
import type { AgentMessage, AgentToolMessage } from "../../../use-agent-session";
import { metaForEvent } from "../../../renderers/event-meta";
import { mcpToolCall } from "../../../renderers/mcp-tool-presentation";
import { nativeAgentWait, toolRecord } from "../../../renderers/native-tool-presentation";
import { isAcpTaskList, isClaudeTodoList } from "../../../renderers/task-tool-record";
import { isCursorPlan } from "../../../renderers/plan-body";
import { generatedImagePath, isImageGenerationTool } from "../../../renderers/tool-artifacts";
import { productToolCall, workspaceToolCall } from "../../../renderers/workspace-tool-presentation";
import { visualizationLabel } from "../../../renderers/visualization-result";
import { pullRequestMeta } from "../../../renderers/pull-request-presentation";
import { placeholderTitle } from "../../../renderers/tool-readiness";
import { address, commandOf, editedPath, field, folderOf, oneLine, purposeOf, readFiles, searchOf } from "./step-input";
import { stepEnd, type StepEnd, type StepState } from "./step-end";
import { say, type StepIs, type StepLook, type StepSign, type Verb } from "./step-is";
import { placeWords } from "./step-places";

const READ: Verb = ["Read", "Reading", "Read"];
const LOOK_AT: Verb = ["Looked at", "Looking at", "Look at"];

export interface StepWordsOptions {
  live?: boolean;
  /** For the line that says what runs now: as if it still did, so its name doesn't change before the next step comes. */
  now?: boolean;
  /** The scheme of this app's own links, where it has chats to lead to. */
  scheme?: LocalLinkScheme | null;
  /** What a background task is called, by its id. */
  taskName?: (id: string) => string | undefined;
}

/** What a thought's line says. The thought itself is its words. */
export function thoughtWords(message: AgentMessage, options: { streaming?: boolean } = {}): StepIs {
  const state: StepState = options.streaming ? "works" : "done";
  return { Icon: Brain, name: say(["Thought", "Thinking", "Think"], state), what: metaForEvent(message, options).target, state };
}

export function stepWords(tool: AgentToolMessage, options: StepWordsOptions = {}): StepIs {
  const end: StepEnd = options.now ? { state: "works" } : stepEnd(tool, options.live ?? true);
  const is = (Icon: StepSign, verb: Verb | string, more: Partial<StepIs> = {}): StepIs =>
    ({ Icon, name: typeof verb === "string" ? verb : say(verb, end.state), ...more, ...end });
  const input = toolRecord(tool.rawInput);

  const place = placeWords(tool, end.state, options.scheme);
  if (place) return { ...end, ...place };
  return agentsOwn(tool, input, is, options)
    ?? zerosOwn(tool, is)
    ?? byKind(tool, input, is);
}

type Is = (Icon: StepSign, verb: Verb | string, more?: Partial<StepIs>) => StepIs;

/** The tools an agent has for itself: its plan, its helpers, its tasks in the background. */
function agentsOwn(tool: AgentToolMessage, input: Record<string, unknown>, is: Is, { taskName }: StepWordsOptions): StepIs | null {
  if (isAcpTaskList(tool) || isClaudeTodoList(tool) || tool.toolKind === "task_create" || tool.toolKind === "task_update")
    return is(ListChecks, "Plan", { plan: true });
  // A plan to read has its own card. Without words there is only the line.
  if (isCursorPlan(tool) || (tool.toolKind === "switch_mode" && /^ExitPlanMode$/i.test(tool.title))) return is(ListChecks, "Plan");

  const wait = nativeAgentWait(tool);
  if (wait) {
    const count = Array.isArray(input.receiverThreadIds) ? input.receiverThreadIds.length : 0;
    return is(Hourglass, count > 1 ? [`Waited for ${count} agents`, `Waiting for ${count} agents`, `Wait for ${count} agents`]
      : ["Waited for an agent", "Waiting for an agent", "Wait for an agent"]);
  }

  const claude = tool.title === "SendMessage";
  if (claude || (tool.toolKind === "other" && (input.tool === "sendMessage" || input.tool === "sendInput"))) {
    const several = Array.isArray(input.receiverThreadIds) ? input.receiverThreadIds.length : 0;
    const name = claude && input.type === "broadcast" ? "all agents" : field(input, "recipient", "to") ?? (several > 1 ? `${several} agents` : "a helper");
    return is(MessageSquareText, ["Message sent to", "Sending a message to", "Send a message to"], {
      refs: [{ kind: "helper", name: oneLine(name, 80) }],
      what: oneLine(field(input, "message", "content", "prompt")),
    });
  }

  if (tool.title === "Chrome setup" || tool.title === "OfferChromeSetup") return is(Globe, "Chrome needs your sign-in");

  if (tool.toolKind === "background_task")
    return is(Terminal, "Started in the background", { what: oneLine(field(input, "name", "description", "command", "prompt")) });

  if (tool.toolKind === "skill") {
    const name = field(input, "skill", "command", "name"), args = oneLine(field(input, "args"), 120);
    const called = name ? `/${name.replace(/^\//, "")}${args ? ` ${args}` : ""}` : placeholderTitle(tool.title) ? undefined : tool.title;
    return is(Sparkles, ["Used", "Using", "Use"], { what: called });
  }

  if (tool.toolKind === "tool_search") {
    const query = field(input, "query") ?? "";
    const names = query.startsWith("select:") ? query.slice("select:".length).split(",").map((name) => name.trim()).filter(Boolean) : [];
    const what = names.length === 1 ? `the tool ${names[0]}` : names.length > 1 ? `${names.length} tools` : "tools";
    return is(Plug, names.length ? [`Loaded ${what}`, `Loading ${what}`, `Load ${what}`] : ["Found tools", "Finding tools", "Find tools"], { itself: true });
  }

  if (tool.toolKind !== undefined && tool.toolKind !== "other") return null;
  const task = (...names: string[]) => {
    const id = field(input, ...names);
    return id ? oneLine(taskName?.(id), 120) : undefined;
  };
  switch (tool.title) {
    case "Monitor":
      return is(Terminal, LOOK_AT, { what: oneLine(field(input, "description")) ?? task("task_id", "shell_id") ?? "the background" });
    case "TaskOutput":
    case "BashOutput":
      return is(Terminal, LOOK_AT, { what: task("task_id", "bash_id", "shell_id") ?? "the background" });
    case "TaskStop":
    case "KillShell":
    case "KillBash":
      return is(CircleStop, ["Stopped", "Stopping", "Stop"], { what: task("task_id", "shell_id") ?? "a background task" });
    case "TaskList":
      return is(ListChecks, ["Looked at the tasks", "Looking at the tasks", "Look at the tasks"], { itself: true });
    case "TaskGet":
      return is(ListChecks, ["Looked at a task", "Looking at a task", "Look at a task"], { itself: true });
    case "ListMcpResourcesTool":
    case "ListMcpResources":
      return is(Plug, ["Looked for data", "Looking for data", "Look for data"], { itself: true });
    case "NotebookEdit": {
      const path = field(input, "notebook_path");
      return is(FileEdit, ["Changed", "Changing", "Change"], path ? { files: [path] } : {});
    }
    default:
      return null;
  }
}

const DESIGN_CHANGES: Record<string, Verb> = {
  design_transaction_apply: ["Changed a frame", "Changing a frame", "Change a frame"],
  design_history_undo: ["Undid a change", "Undoing a change", "Undo a change"],
  design_history_redo: ["Made a change again", "Making a change again", "Make a change again"],
  design_frame_create: ["Made a frame", "Making a frame", "Make a frame"],
  design_frame_rename: ["Renamed a frame", "Renaming a frame", "Rename a frame"],
  design_frame_duplicate: ["Copied a frame", "Copying a frame", "Copy a frame"],
  design_frame_delete: ["Deleted a frame", "Deleting a frame", "Delete a frame"],
};
const DESIGN_LOOKS = new Set([
  "design_capabilities", "design_mode_set", "design_document_list", "design_document_open", "design_source_read", "design_projection_read",
  "design_foundation_read", "design_provenance_read", "design_lint", "design_render", "design_capture", "design_request_status", "design_request_list",
]);

/** The tools Zeros gives every agent in this workspace. */
function zerosOwn(tool: AgentToolMessage, is: Is): StepIs | null {
  const pullRequest = pullRequestMeta(tool);
  if (pullRequest) {
    const again = pullRequest.label.startsWith("Updated");
    return is(GitPullRequest, [again ? "Updated pull request" : "Opened pull request", "Opening a pull request", "Open a pull request"],
      pullRequest.link ? { link: pullRequest.link } : {});
  }
  const chart = visualizationLabel(tool);
  if (chart) return chart === "Show HTML artifact"
    ? is(PenTool, ["Made a page", "Making a page", "Make a page"], { chart: true })
    : is(PenTool, ["Drew a chart", "Drawing a chart", "Draw a chart"], { chart: true });

  const own = workspaceToolCall(tool);
  if (own?.name === "NotifyUser")
    return is(Bell, ["Notified you", "Notifying you", "Notify you"], { what: oneLine(field(own.args, "title"), 120) });
  if (own?.name === "GetTerminalOutput") {
    const source = field(own.args, "source");
    return is(Terminal, ["Read the terminal", "Reading the terminal", "Read the terminal"], {
      look: "terminal", what: oneLine(field(own.args, "terminalId") ?? (source && source !== "auto" ? source.replace(/_/g, " ") : undefined), 120),
    });
  }
  if (own?.name === "GetWorkspaceDiff") {
    const file = field(own.args, "file");
    return is(GitCompare, ["Looked at the changes", "Looking at the changes", "Look at the changes"], { look: "changes", ...(file ? { files: [file] } : {}) });
  }

  const product = productToolCall(tool, DESIGN_MCP_SERVER);
  if (!product) return null;
  const change = DESIGN_CHANGES[product.name];
  if (change) return is(PenTool, change);
  if (DESIGN_LOOKS.has(product.name)) return is(PenTool, ["Looked at the design", "Looking at the design", "Look at the design"], { look: "design" });
  switch (product.name) {
    case "code_review_list":
      return is(MessageSquareText, ["Read the comments", "Reading the comments", "Read the comments"], { look: "comments" });
    case "code_review_create": {
      const path = field(toolRecord(product.args.anchor), "path", "filePath") ?? field(product.args, "path", "filePath");
      return is(MessageSquareText, path ? ["Commented on", "Commenting on", "Comment on"] : ["Left a comment", "Leaving a comment", "Leave a comment"], path ? { files: [path] } : {});
    }
    case "code_review_reply":
      return is(MessageSquareText, ["Answered a comment", "Answering a comment", "Answer a comment"]);
    case "code_review_set_resolved":
      return is(MessageSquareText, product.args.resolved === false ? ["Opened a comment again", "Opening a comment again", "Open a comment again"]
        : ["Closed a comment", "Closing a comment", "Close a comment"]);
    default:
      return null;
  }
}

function byKind(tool: AgentToolMessage, input: Record<string, unknown>, is: Is): StepIs {
  const titled = placeholderTitle(tool.title) ? undefined : oneLine(tool.title, 160);
  if (isImageGenerationTool(tool)) {
    const path = generatedImagePath(tool);
    return is(Sparkles, ["Made a picture", "Making a picture", "Make a picture"], path ? { files: [path] } : {});
  }
  switch (tool.toolKind) {
    case "read": {
      const files = readFiles(tool);
      return is(FileText, READ, files.length ? { files, look: "read" } : { what: titled, look: "read" });
    }
    case "execute": {
      const files = readFiles(tool);
      if (files.length > 1) return is(FileText, READ, { files });
      const command = oneLine(commandOf(tool)), purpose = purposeOf(tool);
      if (purpose) return is(Terminal, purpose, { what: command });
      const behind = input.run_in_background === true || input.background === true;
      return is(Terminal, behind ? ["Started in the background", "Starting in the background", "Start in the background"] : ["Ran", "Running", "Run"], { what: command });
    }
    case "search": {
      if (/web.?search/i.test(tool.title)) return web(input, is, titled);
      const { files, words } = searchOf(tool);
      return files ? is(Search, ["Looked for files", "Looking for files", "Look for files"], { what: words, look: "files" })
        : is(Search, ["Searched", "Searching", "Search"], { what: words, look: "search" });
    }
    case "list": {
      const folder = folderOf(tool);
      return folder ? is(FileSearch, ["Looked in", "Looking in", "Look in"], { folder, look: "folder" })
        : is(FileSearch, ["Looked for files", "Looking for files", "Look for files"], { look: "files" });
    }
    case "web_search":
      return web(input, is, titled);
    case "fetch": {
      const url = field(input, "url");
      return is(Globe, READ, { what: url ? oneLine(address(url)) : titled, look: "page" });
    }
    // A change with its numbers, and one line for each file: step-edit.ts.
    case "edit": {
      const path = editedPath(tool);
      return is(FileEdit, ["Changed", "Changing", "Change"], path ? { files: [path] } : {});
    }
    case "delete":
      return is(FileEdit, ["Deleted", "Deleting", "Delete"], fileOr(tool, titled));
    case "move":
      return is(FileEdit, ["Moved", "Moving", "Move"], fileOr(tool, titled));
    case "mcp":
      return connection(tool, is) ?? is(Plug, titled ?? "Tool");
    default: {
      const review = toolRecord(tool.rawOutput).zerosSafetyReview !== undefined;
      return is(Wrench, review ? titled ?? "Safety check" : readable(tool.title) ?? "Tool");
    }
  }
}

function fileOr(tool: AgentToolMessage, titled: string | undefined): Partial<StepIs> {
  const path = field(tool.rawInput, "file_path", "path", "filePath") ?? tool.locations?.[0]?.path;
  return path ? { files: [path] } : { what: titled };
}

function web(input: Record<string, unknown>, is: Is, titled: string | undefined): StepIs {
  const action = toolRecord(input.action), url = field(action, "url");
  if (action.type === "open_page") return is(Globe, READ, { what: url ? oneLine(address(url)) : undefined, look: "page" });
  if (action.type === "find_in_page")
    return is(Globe, ["Searched a page", "Searching a page", "Search a page"],
      { what: oneLine([field(action, "pattern"), url && address(url)].filter(Boolean).join(" · ")), look: "in-page" });
  const queries = Array.isArray(action.queries) ? action.queries.filter((query): query is string => typeof query === "string").join("; ") : undefined;
  return is(Globe, ["Searched the web", "Searching the web", "Search the web"],
    { what: oneLine(field(input, "query", "q") ?? field(action, "query") ?? queries ?? titled), look: "web" });
}

/** The value that says the most about a call: its title or its question, before an id. */
const SAYS_MOST = ["title", "name", "subject", "query", "q", "question", "text", "message", "url", "path", "id"];
/** Never on a line that stands there for everybody who looks. */
const KEPT_BACK = /token|secret|password|passphrase|credential|authorization|cookie|api.?key/i;

/** "Issues · Create issue", and behind it the first thing that was sent. */
function connection(tool: AgentToolMessage, is: Is): StepIs | null {
  const call = mcpToolCall(tool);
  const input = toolRecord(tool.rawInput);
  const sent = toolRecord(input.arguments ?? input.args ?? (call && !("server" in input) && !("toolName" in input) ? input : undefined));
  const what = oneLine(field(sent, ...SAYS_MOST) ?? Object.entries(sent).find(([key, value]) => typeof value === "string" && !!value.trim() && !KEPT_BACK.test(key))?.[1] as string | undefined, 160);
  const app = field(toolRecord(input.appContext), "appName") ?? field(toolRecord(input._zerosToolArtwork), "name");
  const action = field(toolRecord(input.appContext), "actionName");
  if (!call && !app) return null;
  const name = capital(app ?? call!.serverLabel), doing = capital(action ?? call?.toolLabel ?? tool.title);
  return is(Plug, `${name} · ${doing}`, { what, connection: { server: call?.server ?? name, name, tool: doing } });
}

export const capital = (words: string): string => words.charAt(0).toUpperCase() + words.slice(1);

/** A tool without words of its own: "ScheduleWakeup" reads "Schedule wakeup". */
function readable(title: string | undefined): string | undefined {
  const name = oneLine(title, 160);
  if (!name || /\s/.test(name)) return name;
  return capital(name.replace(/^mcp__/, "").replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").toLowerCase());
}

const TIMES: Record<StepLook, (count: number) => Verb> = {
  read: (n) => [`Read ${n} files`, `Reading ${n} files`, `Read ${n} files`],
  folder: (n) => [`Looked in ${n} folders`, `Looking in ${n} folders`, `Look in ${n} folders`],
  files: (n) => [`Looked for files ${n} times`, `Looking for files ${n} times`, `Look for files ${n} times`],
  search: (n) => [`Searched ${n} times`, `Searching ${n} times`, `Search ${n} times`],
  web: (n) => [`Searched the web ${n} times`, `Searching the web ${n} times`, `Search the web ${n} times`],
  page: (n) => [`Read ${n} pages`, `Reading ${n} pages`, `Read ${n} pages`],
  "in-page": (n) => [`Searched a page ${n} times`, `Searching a page ${n} times`, `Search a page ${n} times`],
  design: (n) => [`Looked at the design ${n} times`, `Looking at the design ${n} times`, `Look at the design ${n} times`],
  terminal: (n) => [`Read the terminal ${n} times`, `Reading the terminal ${n} times`, `Read the terminal ${n} times`],
  changes: (n) => [`Looked at the changes ${n} times`, `Looking at the changes ${n} times`, `Look at the changes ${n} times`],
  comments: (n) => [`Read the comments ${n} times`, `Reading the comments ${n} times`, `Read the comments ${n} times`],
};

/** The one line of several looks. */
export const looksName = (look: StepLook, count: number, state: StepState): string => say(TIMES[look](count), state);
