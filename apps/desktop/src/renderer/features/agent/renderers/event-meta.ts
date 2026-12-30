import { sanitizeProviderDisplayText } from "@zeros/protocol/scrub";
import { HARNESS_SWITCH_TOOL_KIND } from "../harness-switch";
import { permissionModeLabel } from "../model-catalog";
import { placeholderTitle } from "./tool-readiness";
import { generatedImagePath, isImageGenerationTool } from "./tool-artifacts";
import { modelRejectionDisplayText } from "@zeros/protocol/model-rejection";
import { designToolLabel } from "./design-tool-presentation";
import { visualizationLabel } from "./visualization-result";
import { remoteMachines } from "../../remote-hosts/remote-workspaces-sync";
import { handoverRow, placeName } from "./handover-presentation";
import { CLOUD } from "../../../../../shared/agent-handover";
import { workspaceToolMeta } from "./workspace-tool-presentation";
import { pullRequestMeta } from "./pull-request-presentation";
import { thoughtPreview } from "./thought-preview";
import { mcpErrorLine, mcpToolCall, type McpToolCall } from "./mcp-tool-presentation";
import { ChromeIcon } from "@/renderer/shared/ui/chrome-icon";
import { formatWorkingElapsed } from "@/renderer/shared/ui/loading/live-duration";
// ──────────────────────────────────────────────────────────
// event-meta — pure label/meta extractors per event kind
// ──────────────────────────────────────────────────────────
//
// Replaces the per-tool variant headers (tool-read, tool-edit,
// tool-shell, …) with one
// shared extractor. EventRow consumes these to render its
// `[label] [target] [meta] [status]` shape.
//
// Pure — no JSX, no hooks. Just the strings + icons each
// event kind needs. Caller decides how to lay them out.
// ──────────────────────────────────────────────────────────

import {
  nativeToolSurface,
  nativeToolTitle,
  nativeAgentWait,
  toolRecord,
} from "./native-tool-presentation";
import {
  Bot,
  Hourglass,
  Brain,
  FileEdit,
  FileText,
  FileSearch,
  Globe,
  Plug,
  PenTool,
  RefreshCw,
  Search as SearchIcon,
  Cloud,
  Server,
  Shield,
  SquareMousePointer,
  Sparkles,
  Terminal,
  TriangleAlert,
  Wrench,
  ArrowLeftRight,
  CircleStop,
  SquareCheckBig,
} from "lucide-react";

import type { ComponentType } from "react";

import type { AgentMessage, AgentToolMessage } from "../use-agent-session";
import { displayCommand } from "./tool-command";
import { readLabel, readLineCount } from "./read-output";
import { toolCompletionUnreported } from "./raw-output";
import { isTransientConnectionNotice } from "../transcript-notices";
import {
  browserToolActivity,
  type BrowserToolActivity,
} from "../../browser/browser-tool-activity";

export interface EventMeta {
  /** Leading icon for the row — a Lucide glyph, or any component taking a
   *  className (e.g. the compaction row's live ZerosSpinner wrapper). */
  Icon: ComponentType<{ className?: string }>;
  /** A second glyph beside the first (a local command: laptop, then prompt). */
  SecondIcon?: ComponentType<{ className?: string }>;
  /** Optional className applied to the leading icon. */
  iconClassName?: string;
  /** Primary label — usually the tool's display name ("Read 42 lines",
   *  "Read image", "Bash", "Grep", "Edit", "Thinking", "Agent"). */
  label: string;
  /** Optional target — the path / pattern / command preview. Renders
   *  in mono font, truncated. */
  target?: string;
  targetTone?: "neutral";
  /** When true, render `target` as a file/image TAG (FileTypeIcon + the
   *  bg1/border3 pill) instead of the plain command pill. */
  targetFile?: boolean;
  /** Exact native path, kept separately from the concise displayed target. */
  filePath?: string;
  /** Tag glyph kind when `targetFile` — file vs folder. */
  targetKind?: "file" | "folder";
  /** A page the row leads to, beside its label. */
  link?: { url: string; text: string };
  /** Optional trailing meta — line count, +/- diff numbers, duration
   *  hint, etc. Renders in mono font, muted, tabular. */
  trailing?: string;
  /** Whether this event has detail content worth expanding inline.
   *  When false, EventRow renders without a hover +/- affordance. */
  expandable: boolean;
  /** Overrides the status tone, e.g. a local command's ending told in words on a neutral row. */
  tone?: "ok" | "fail" | "run" | "pending";
  /** A generic MCP call: consecutive calls to one server fold together. */
  mcp?: McpToolCall;
}

// Image extensions a Read can return — drives the "Read image" label (no line
// count) and the image glyph on the tag. Cross-adapter: detected from the path.
const IMAGE_EXT = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "svg",
  "bmp",
  "ico",
  "avif",
  "heic",
  "heif",
]);

export function isImagePath(p: string | null | undefined): boolean {
  if (!p) return false;
  const ext = p.toLowerCase().split(".").pop() ?? "";
  return IMAGE_EXT.has(ext);
}

/** Provider transports may cap tool arguments/results before Zeros receives
 * them. Adapters preserve that fact in a provider-neutral marker so the
 * collapsed common row can disclose an incomplete payload without learning a
 * Cursor event type. */
export function hasTransportTruncation(tool: AgentToolMessage): boolean {
  const truncated = (value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const transport = (value as Record<string, unknown>).zerosTransport;
    return (
      !!transport &&
      typeof transport === "object" &&
      !Array.isArray(transport) &&
      (transport as Record<string, unknown>).truncated === true
    );
  };
  return truncated(tool.rawInput) || truncated(tool.rawOutput);
}

function basename(p: string): string {
  const cleaned = p.replace(/\/+$/, "");
  const i = cleaned.lastIndexOf("/");
  return i === -1 ? cleaned : cleaned.slice(i + 1);
}

const computerName = (hostId: string | null) => placeName(hostId, remoteMachines().find(machine => machine.hostId === hostId)?.name);

/** Map any AgentMessage to its EventRow shape. `streaming`: the event is the
 * live turn's growing tail; a thought's description then waits until its
 * opening line is settled. */
export function metaForEvent(message: AgentMessage, options: { streaming?: boolean } = {}): EventMeta {
  if (message.kind === "tool") {
    const meta = metaForTool(message);
    if (message.status === "completed" && objectRecord(message.rawOutput)._zerosToolCompletion === "stopped") {
      return { ...meta, ...(message.toolKind === "execute" && pickString(objectRecord(message.rawInput).description)?.trim() ? { target: undefined } : {}), trailing: "Stopped" };
    }
    return meta;
  }
  if (message.kind === "text" && (message as any).role === "thought") {
    const text = (message as any).text as string;
    const chars = text?.length ?? 0;
    return {
      Icon: Brain,
      label: "Thinking",
      // The thought's opening line as the collapsed-row preview, so a Thinking
      // row reads like any other tool row (icon · label · preview). It is set
      // once and never re-flows per delta; the body streams when opened.
      target: text ? thoughtPreview(text, !options.streaming) : undefined,
      // Char count intentionally omitted from the right edge. The thought text
      // is still inspectable via expand.
      //
      trailing: undefined,
      expandable: chars > 0,
    };
  }
  if (message.kind === "error_notice") {
    // Adapter-level transient notice (retry attempt, transport warning, API
    // rejection) — ONE compact row per event, the same shape as a tool row,
    // so a retry burst reads as a quiet stack of rows instead of prose glued
    // into the agent's answer.
    const m = message as any;
    const text = modelRejectionDisplayText(sanitizeProviderDisplayText((m.message as string) ?? ""));
    // An api_retry burst reads as "Reconnecting agent", not a warning. While
    // live it renders as a shimmer row (see
    // EventRowRenderer); once settled this is its static record. The
    // technical message stays inspectable via expand.
    if (isTransientConnectionNotice(message)) {
      return {
        Icon: RefreshCw,
        label: "Reconnecting agent",
        target: undefined,
        trailing: undefined,
        expandable: text.length > 0,
      };
    }
    return {
      Icon: TriangleAlert,
      label: m.severity === "error" ? "Error" : "Warning",
      target: text
        ? truncate(text.replace(/\s+/g, " ").trim(), 200)
        : undefined,
      trailing: undefined,
      expandable: text.length > 0,
    };
  }
  // Plan / question / subagent boundary / error — fall through to a
  // generic Wrench icon. These are usually handled by their own
  // renderers above the EventRow path, but if they slip through we
  // surface them rather than dropping silently.
  return {
    Icon: Wrench,
    label: message.kind,
    target: undefined,
    trailing: undefined,
    expandable: false,
  };
}

function metaForTool(tool: AgentToolMessage): EventMeta {
  const kind = tool.toolKind;
  const input = (
    tool.rawInput && typeof tool.rawInput === "object"
      ? (tool.rawInput as Record<string, unknown>)
      : {}
  ) as Record<string, unknown>;

  // The provider's title as a description, unless it is only a placeholder
  // ("Editing file") given before the input was known: then the name alone.
  const described = placeholderTitle(tool.title) ? undefined : tool.title;

  if (kind === HARNESS_SWITCH_TOOL_KIND) {
    const mode = typeof input.provider === "string" && typeof input.toModeId === "string"
      ? permissionModeLabel(input.provider, input.toModeId) : null;
    return { Icon: ArrowLeftRight, label: mode ? `Switched to ${mode}` : tool.title, expandable: false };
  }

  const pullRequest = pullRequestMeta(tool);
  if (pullRequest) return pullRequest;

  const wait = nativeAgentWait(tool);
  if (wait) return { Icon: Hourglass, label: wait.label, expandable: !!wait.result };

  const claudeMessage = tool.title === "SendMessage";
  const codexMessage = kind === "other" && (input.tool === "sendMessage" || input.tool === "sendInput");
  if (claudeMessage || codexMessage) {
    const recipient = pickString(input.recipient, input.to);
    const targets = Array.isArray(input.receiverThreadIds) ? input.receiverThreadIds.length : 0;
    const name = recipient ?? (targets > 1 ? `${targets} agents` : "a subagent");
    const label = claudeMessage && input.type === "broadcast" ? "Broadcast message" : `Message to ${name}`;
    const message = pickString(input.message, input.content, input.prompt);
    return { Icon: Wrench, label, target: message?.replace(/\s+/g, " ").slice(0, 120), expandable: true };
  }

  if (tool.title === "Chrome setup" || tool.title === "OfferChromeSetup") {
    return { Icon: ChromeIcon, label: "Chrome setup", target: pickString(input.reason) ?? undefined,
      expandable: tool.status === "failed" || toolCompletionUnreported(tool.rawOutput) };
  }

  const claudeTask = claudeTaskToolMeta(tool, input);
  if (claudeTask) return claudeTask;

  if (isImageGenerationTool(tool)) {
    const path = generatedImagePath(tool);
    // Input-image provenance belongs below the row, never in its title/count.
    return { Icon: Sparkles, label: "Generate", target: path ? basename(path) : undefined, filePath: path ?? undefined, targetFile: !!path, targetKind: "file", trailing: undefined, expandable: true };
  }

  if (kind === "read") {
    const path = pickString(
      input.file_path,
      input.path,
      input.filePath,
      input.target_file,
    );
    const image = isImagePath(path);
    const lineCount =
      image || tool.status === "failed" ? null : readLineCount(tool);
    // Count in the LABEL ("Read 403 lines" / "Read image"), filename as the
    // tag. Consistent across all adapters.
    return {
      Icon: FileText,
      label: image
        ? "Read image"
        : readLabel(lineCount),
      target: path ? basename(path) : described,
      filePath: path ?? undefined,
      targetFile: !!path,
      targetKind: "file",
      trailing: undefined,
      // The shared row also exposes the input path when image bytes are absent.
      expandable: true,
    };
  }

  if (kind === "edit") {
    // NOTE: edits route to EditCard (registry), which builds its own row via
    // EventRow. This branch is the defensive EventRow fallback (and the
    // loader line's label). Codex names its files in `changes`.
    const changed = Array.isArray(input.changes)
      ? input.changes.map((change) => pickString(objectRecord(change).path)).filter((path): path is string => !!path)
      : [];
    const path = pickString(
      input.file_path,
      input.path,
      input.filePath,
      input.target_file,
    ) ?? (changed.length === 1 ? changed[0] : null);
    const diff = editDiffNumbers(tool);
    return {
      Icon: FileEdit,
      label: "Edit",
      target: path ? basename(path) : changed.length > 1 ? `${changed.length} files` : described,
      filePath: path ?? undefined,
      targetFile: !!path,
      targetKind: "file",
      trailing: diff ?? undefined,
      expandable: true,
    };
  }

  if (kind === "execute") {
    const cmd = displayCommand(input) ?? described;
    return {
      Icon: Terminal,
      label: pickString(input.description)?.replace(/\s+/g, " ").trim() || "Bash",
      target: cmd ? truncate(cmd.replace(/\s+/g, " ").trim(), 300) : undefined,
      trailing: undefined,
      expandable: true,
    };
  }

  if (kind === "search") {
    const glob = typeof input.globPattern === "string" || /^Glob(?:\s|$)/i.test(tool.title) || /^Searching for /.test(tool.title);
    const pattern = pickString(input.globPattern, input.pattern, input.query, input.regex);
    const matches = glob ? null : searchMatchCount(tool);
    return {
      Icon: SearchIcon,
      label: glob
        ? "Glob"
        : /^Search(?:\s|$)/.test(tool.title) &&
            typeof input.query === "string" &&
            !input.pattern
          ? "Search"
          : "Grep",
      target: pattern ? truncate(pattern, 60) : described,
      trailing: matches != null ? `${matches} matches` : undefined,
      expandable: !glob || tool.status === "failed" || toolCompletionUnreported(tool.rawOutput),
    };
  }

  if (kind === "list") {
    // Directory listing (Codex `ls`/`listFiles`, Claude `LS`). The path is the
    // listed directory; the listing itself is the expandable detail body.
    const path = pickString(
      input.path,
      input.dir,
      input.directory,
      input.file_path,
    );
    return {
      Icon: FileSearch,
      label: "List",
      target: path ? basename(path) : described,
      targetFile: !!path,
      targetKind: "folder",
      trailing: undefined,
      expandable: true,
    };
  }

  if (kind === "web_search") {
    const action = toolRecord(input.action);
    const queries = Array.isArray(action.queries) ? action.queries.filter((q) => typeof q === "string").join("; ") : undefined;
    const query = pickString(input.query, input.q, action.query, queries);
    const url = pickString(action.url);
    const pattern = pickString(action.pattern);
    return {
      Icon: Globe,
      label: action.type === "open_page" ? "Open page" : action.type === "find_in_page" ? "Find in page" : "Web search",
      target: action.type === "find_in_page" ? [pattern, url].filter(Boolean).join(" · ") : url ?? (query ? `"${truncate(query, 60)}"` : described),
      trailing: undefined,
      expandable: true,
    };
  }

  if (kind === "fetch") {
    const url = pickString(input.url, input.URL);
    return {
      Icon: Globe,
      label: "Fetch",
      target: url ? truncate(url, 80) : described,
      trailing: undefined,
      expandable: true,
    };
  }

  if (kind === "subagent") {
    const desc = pickString(
      input.description,
      input.prompt,
      input.task,
      input.subagent_type,
    );
    return {
      Icon: Bot,
      label: "Agent",
      target: desc ? truncate(desc, 80) : described,
      trailing: undefined,
      expandable: true,
    };
  }

  // Cursor's raw task card normally renders via CursorTaskCard; this is the
  // defensive fall-through (e.g. a persisted task surfaced through EventRow).
  if (kind === "task") {
    const desc = pickString(
      input.description,
      input.prompt,
      input.task,
      input.subagent_type,
    );
    return {
      Icon: Bot,
      label: "Task",
      target: desc ? truncate(desc, 80) : described,
      trailing: undefined,
      expandable: true,
    };
  }

  if (kind === "mcp") {
    const visualization = visualizationLabel(tool);
    if (visualization) return { Icon: PenTool, label: visualization, expandable: true };
    const handover = handoverRow(tool);
    if (handover) return { Icon: handover.computer === CLOUD ? Cloud : Server, label: handover.label(computerName(handover.computer)), tone: "ok", expandable: true };
    const workspace = workspaceToolMeta(tool);
    if (workspace) return workspace;
    const designLabel = designToolLabel(tool);
    if (designLabel) return { Icon: PenTool, label: designLabel, expandable: true };
    const nativeTitle = nativeToolTitle(tool);
    if (
      nativeToolSurface(tool)?.kind === "computer" ||
      (input.server === "cua_repl" && !browserToolActivity(tool))
    ) {
      return {
        Icon: SquareMousePointer,
        label: nativeTitle ?? "Use computer",
        target: undefined,
        trailing: undefined,
        expandable: true,
      };
    }
    if (isNativeCodexBrowserToolCall(tool)) {
      const args = objectRecord(input.arguments);
      const title = pickString(args.title);
      return {
        Icon: SquareMousePointer,
        label: title
          ? truncate(title.replace(/\s+/g, " ").trim(), 160)
          : tool.title || "Using browser",
        target: undefined,
        trailing: undefined,
        // The semantic BrowserActivityCard owns expansion. Never expose the
        // official node_repl implementation payload as a second raw JSON/code
        // disclosure when this defensive single-row renderer is reached.
        expandable: false,
      };
    }
    const app = toolRecord(input.appContext);
    const artwork = toolRecord(input._zerosToolArtwork);
    const appName = pickString(app.appName, artwork.name);
    const actionName = pickString(app.actionName);
    const call = appName ? null : mcpToolCall(tool);
    if (call) {
      // A failed row reads "Error", so its target keeps the server and tool.
      const failed = tool.status === "failed";
      return {
        Icon: Plug,
        label: `${call.serverLabel} · ${call.toolLabel}`,
        target: failed ? `${call.serverLabel} · ${call.toolLabel}` : call.description,
        trailing: mcpErrorLine(tool) ?? undefined,
        expandable: true,
        mcp: call,
      };
    }
    return {
      Icon: Plug,
      label: appName ?? "MCP",
      target: actionName ?? tool.title,
      trailing: undefined,
      expandable: true,
    };
  }

  if (kind === "skill") {
    // Claude's Skill tool — slash-command execution. Rendered like the
    // command the user would have typed (`/pdf`, `/code-review high`) so a
    // skill invocation reads as intent, not as an opaque tool with JSON args.
    const name = pickString(input.skill, input.command, input.name);
    const args = pickString(input.args);
    return {
      Icon: Sparkles,
      label: "Skill",
      target: name
        ? args
          ? `/${name} ${truncate(args, 60)}`
          : `/${name}`
        : described,
      trailing: undefined,
      expandable: true,
    };
  }

  if (kind === "tool_search") {
    // Claude's ToolSearch — loads a deferred tool's schema before calling it
    // (e.g. `select:ExitPlanMode` right before exiting plan mode). Routine
    // harness mechanics: render a quiet "Loading tool: X" one-liner so it
    // doesn't read as a failure or an opaque JSON blob.
    const query = pickString(input.query) ?? "";
    const selected = query.startsWith("select:")
      ? query
          .slice("select:".length)
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : null;
    return {
      Icon: Wrench,
      label: selected
        ? selected.length > 1
          ? "Loading tools"
          : "Loading tool"
        : "Finding tools",
      target: selected
        ? selected.join(", ")
        : query
          ? `"${truncate(query, 60)}"`
          : described,
      trailing: undefined,
      expandable: true,
    };
  }

  if (kind === "switch_mode") {
    return {
      Icon: Shield,
      label: "Switch mode",
      target: tool.title,
      trailing: undefined,
      expandable: true,
    };
  }

  return {
    Icon: Wrench,
    label: tool.title || "Tool",
    target: undefined,
    trailing: undefined,
    expandable: true,
  };
}

/** Claude's background-task and to-do tools. Both Claude translators title a
 *  tool they don't describe with its native name; KillShell and KillBash are
 *  TaskStop's older names. */
function claudeTaskToolMeta(tool: AgentToolMessage, input: Record<string, unknown>): EventMeta | null {
  if (tool.toolKind !== "other" && tool.toolKind !== undefined) return null;
  switch (tool.title) {
    case "Monitor":
      return { Icon: Terminal, label: "Watching task output", target: pickString(input.description) ?? undefined, expandable: true };
    case "TaskStop":
    case "KillShell":
    case "KillBash":
      return { Icon: CircleStop, label: "Stopped task", target: pickString(input.task_id, input.shell_id) ?? undefined, expandable: true };
    case "TaskList":
      return { Icon: SquareCheckBig, label: "Listed tasks", expandable: true };
    case "TaskGet":
      return { Icon: SquareCheckBig, label: "Checked task", target: pickString(input.taskId) ?? undefined, expandable: true };
    case "Updating plan":
    case "TodoWrite":
      return Array.isArray(input.todos) ? { Icon: SquareCheckBig, label: "Plan updated", expandable: true } : null;
    default:
      return null;
  }
}

/** Detect the official Codex Browser plugin's batched Node REPL calls without
 * treating unrelated Node REPL work as browser activity. Pending calls are
 * identified from their code; completed calls can additionally carry Codex's
 * native `codex/browserUse` result metadata. */
export function isNativeCodexBrowserToolCall(tool: AgentToolMessage): boolean {
  const activity = browserToolActivity(tool);
  const input = objectRecord(tool.rawInput);
  return Boolean(
    activity &&
    ["node_repl", "cua_repl"].includes(String(input.server)) &&
    input.tool === "js",
  );
}

export interface NativeCodexBrowserPresentation extends EventMeta {
  host: string | null;
  faviconMatchesLivePage: boolean;
}

/** Present one official batched node_repl Browser action. The
 * provider-authored title is the row label; implementation vocabulary stays
 * hidden. Persisted rows prefer their recorded URL over a newer live tab. */
export function nativeCodexBrowserPresentation(
  tool: AgentToolMessage,
  liveUrl?: string,
  browserActivityOverride?: BrowserToolActivity | null,
): NativeCodexBrowserPresentation {
  const base = metaForEvent(tool);
  const input = objectRecord(tool.rawInput);
  const args = objectRecord(input.arguments);
  const operationTitle =
    browserActivityOverride?.label ?? pickString(args.title);
  const liveHost = browserHostname(liveUrl);
  const recordedHost =
    browserHostname(browserActivityOverride?.url) ??
    browserHostname(nativeBrowserResultUrl(tool)) ??
    browserHostname(firstBrowserUrlInCode(args.code));
  const running =
    tool.status === "pending" || tool.status === "in_progress";
  const host = running ? (liveHost ?? recordedHost) : (recordedHost ?? liveHost);
  const label = operationTitle
    ? truncate(operationTitle.replace(/\s+/g, " ").trim(), 160)
    : tool.status === "failed"
      ? "Browser action failed"
      : running
        ? "Browsing"
        : "Used the browser";
  const durationMs = browserActivityOverride?.durationMs;
  return {
    ...base,
    label,
    target: browserActivityOverride?.rowTarget,
    trailing:
      durationMs === undefined ? undefined : formatToolDuration(durationMs),
    host,
    faviconMatchesLivePage: Boolean(host && liveHost === host),
  };
}

/** Sub-second commands keep milliseconds, the speed users compare; longer
 * ones use the working timer's format. */
export function formatToolDuration(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)}ms` : formatWorkingElapsed(ms);
}

function nativeBrowserResultUrl(tool: AgentToolMessage): string | undefined {
  for (const candidate of nativeBrowserOutputCandidates(tool)) {
    const meta = objectRecord(candidate._meta);
    const browserUse = objectRecord(meta.browser_use ?? meta.browserUse);
    if (typeof browserUse.url === "string") return browserUse.url;
  }
  return undefined;
}

/** App-server protocol generations have exposed MCP results as either the
 * result itself, `{ result }`, or a provider-raw payload nested under either
 * envelope. Keep the candidates bounded and explicit; this is metadata only,
 * never an unbounded recursive walk through arbitrary tool output. */
function nativeBrowserOutputCandidates(
  tool: AgentToolMessage,
): Record<string, unknown>[] {
  const output = objectRecord(tool.rawOutput);
  const result = objectRecord(output.result);
  return [output, result, objectRecord(output.raw), objectRecord(result.raw)];
}

function firstBrowserUrlInCode(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  for (const candidate of value.match(/https?:\/\/[^\s"'`<>\\)]+/giu) ?? []) {
    try {
      const url = new URL(candidate);
      if (url.protocol === "http:" || url.protocol === "https:") {
        return url.href;
      }
    } catch {
      // Keep looking for another complete literal in the native code batch.
    }
  }
  return undefined;
}

function browserHostname(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:"
      ? url.hostname
      : null;
  } catch {
    return null;
  }
}

export function statusTone(
  status: AgentToolMessage["status"],
): "ok" | "fail" | "run" | "pending" {
  if (status === "completed") return "ok";
  if (status === "failed") return "fail";
  if (status === "in_progress") return "run";
  return "pending";
}

// ── helpers ──────────────────────────────────────────────

function pickString(...values: unknown[]): string | null {
  for (const v of values) {
    if (typeof v === "string" && v.length > 0) return v;
  }
  return null;
}

function objectRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function truncate(s: string, n: number): string {
  if (s.length <= n) return s;
  return s.slice(0, n - 1) + "…";
}

function editDiffNumbers(tool: AgentToolMessage): string | null {
  // Try the translator's metadata first (added/removed counts).
  const meta = (tool as any).meta ?? (tool as any).diff ?? null;
  if (meta && typeof meta === "object") {
    const added = (meta as any).added ?? (meta as any).addedLines;
    const removed = (meta as any).removed ?? (meta as any).removedLines;
    if (typeof added === "number" && typeof removed === "number") {
      return `+${added} −${removed}`;
    }
  }
  // Fall back: walk content for diff blocks.
  if (tool.content) {
    let added = 0;
    let removed = 0;
    for (const block of tool.content) {
      if (block.type === "diff") {
        const a = (block as any).added ?? 0;
        const r = (block as any).removed ?? 0;
        added += typeof a === "number" ? a : 0;
        removed += typeof r === "number" ? r : 0;
      }
    }
    if (added + removed > 0) return `+${added} −${removed}`;
  }
  return null;
}

function searchMatchCount(tool: AgentToolMessage): number | null {
  if (!tool.content) return null;
  for (const block of tool.content) {
    if (block.type === "content" && (block as any).content?.type === "text") {
      const text = (block as any).content.text as string;
      if (typeof text === "string") {
        // "47 matches across 12 files" or "No matches found"
        const m = text.match(/(\d+)\s+match/i);
        if (m) return parseInt(m[1], 10);
        if (/no matches/i.test(text)) return 0;
      }
    }
  }
  return null;
}
