// A chat's messages → copyable Markdown for "Copy full transcript" and "Copy
// concise transcript". Pure and React-free, so it unit-tests without a DOM.
// Full mode is every visible message in order; concise alternates each prompt
// with its turn's concluding answer, using partitionTurn's boundary so it
// matches a collapsed turn. Handoff sits between them: every prompt, thinking
// block, in-between message and answer, the chat's latest tool calls with the
// end of their output, and one "Files changed" list per turn. Visibility
// mirrors agent-chat.tsx's `visibleMessages`, and volume follows what the user
// saw: prose is generous, while tool payloads are bounded and say what they
// dropped.

import {
  readQuestionStamp,
  type AgentMessage,
  type AgentTextMessage,
  type AgentToolMessage,
  type QuestionRecordStamp,
} from "@zeros/protocol/agent-messages";
import type { ContentBlock, ToolCallContent } from "@zeros/protocol/agent-events";
import { isQuietTranscriptNotice } from "@zeros/protocol/provider-notice-policy";
import { redactLogSecrets, sanitizeProviderDisplayText } from "@zeros/protocol/scrub";

import { partitionTurn } from "./turn-partition";
import { groupMessagesIntoTurns, isProviderTurnTail } from "./turn-grouping";
import { readableTextFromArray } from "./renderers/raw-output";
import { workOver } from "./renderers/handover-presentation";
import { fallbackProse } from "./model-fallback";
import { wakeupDisplayText } from "./wakeup-notice";
import { toolPresentationReady, withoutRedundantAgentTasks } from "./renderers/tool-readiness";
import { pendingChecksMessage } from "./renderers/tool-pending-checks";
import { isLegacyAuthenticationNotice, isUsageNotice, usageStatusChanges } from "./transcript-notices";
import { isTurnFailureNotice, latestTerminalNotice, legacyTerminalProse, turnFailureForCard } from "./turn-failure";
import { HARNESS_SWITCH_TOOL_KIND } from "./harness-switch";
import { authenticationTurn, authenticationTurnOutput, authenticationTurnState, latestAuthenticationRecoveryTurn } from "./auth-prompt-recovery";

export type TranscriptMode = "full" | "concise" | "handoff";

export interface TranscriptMeta {
  /** Chat tab title. Falls back to "Untitled chat". */
  title?: string | null;
  /** Project folder the chat is rooted at; omitted from the header when "". */
  folder?: string | null;
  /** Epoch ms stamped into the header. Omitted → no timestamp line (keeps the
   *  formatter pure: the caller supplies the clock, tests pass a fixed one). */
  exportedAt?: number;
}

export interface FormattedTranscript {
  text: string;
  /** Messages rendered (full) or turns rendered (concise, handoff). */
  count: number;
  /** True when TRANSCRIPT_TOTAL_MAX cut the document short. */
  truncated: boolean;
}

/** Per-message cap for one PROSE body — a prompt, an answer, a reasoning
 *  block. Generous on purpose: the prose is the transcript. */
export const TRANSCRIPT_TEXT_MAX = 20_000;

/** Per-payload caps for one tool input or output block, far tighter than the
 *  prose cap: a full transcript records what the agent did, not a copy of every
 *  file it read (one shared 20k cap once exported 116 KB, 70% file dumps).
 *  Looser than the reference's 10 lines / 500 chars so typical command output
 *  fits whole. A cut always leaves a marker; an unmarked cut makes a truncated
 *  test run read as the whole run. */
export const TRANSCRIPT_PAYLOAD_LINES = 40;
export const TRANSCRIPT_PAYLOAD_MAX = 2_000;

/** A handoff keeps only the chat's latest tool calls, so the next agent sees
 *  where the work stood without the whole command history. Their output keeps
 *  its END, where a command reports its result. */
export const HANDOFF_TOOL_CALLS = 20;
export const HANDOFF_TOOL_OUTPUT_MAX = 2_000;

/** Whole-document cap. A pathological chat (20k messages × large tool
 *  payloads) would otherwise build a string big enough to stall the renderer
 *  and blow up the clipboard write. */
export const TRANSCRIPT_TOTAL_MAX = 2_000_000;

/** Same guard asDisplayString uses — never splat base64 image/blob data into
 *  a transcript. */
const BASE64_BLOB = /"(?:data|blob|base64)"\s*:\s*"[A-Za-z0-9+/=\\]{200,}"/;

interface VisibleMessages {
  /** Top-level timeline, in order. */
  top: AgentMessage[];
  /** Sub-agent children keyed by their parent tool-call id. */
  children: Map<string, AgentMessage[]>;
}

/** Split messages into the top-level timeline plus sub-agent children,
 *  dropping the rows the chat itself never renders. An ORPHANED child (its
 *  parent tool call isn't in this window) stays top-level rather than
 *  vanishing — the same guard agent-chat.tsx applies via `presentToolIds`. */
function selectVisible(messages: AgentMessage[], includeQuiet: boolean): VisibleMessages {
  if (!includeQuiet) messages = messages.filter(m => !isQuietTranscriptNotice(m));
  messages = withoutRedundantAgentTasks(messages);
  messages = messages.filter((m) => !(m.kind === "text" && m.retracted)).map((m) =>
    includeQuiet && isQuietTranscriptNotice(m) ? m : fallbackProse(m) ?? m)
    .filter((m) => m.kind !== "tool" || (includeQuiet && isQuietTranscriptNotice(m)) || toolPresentationReady(m));
  const toolIds = new Set<string>();
  for (const m of messages) {
    if (m.kind === "tool") toolIds.add(m.toolCallId);
  }
  const top: AgentMessage[] = [];
  const children = new Map<string, AgentMessage[]>();
  for (const m of messages) {
    // Legacy rows agent-chat filters out of the timeline.
    if (m.kind === "mode_switch") continue;
    if (m.kind === "text") {
      // Queued sends were never dispatched; resume notices are invisible by
      // spec (older builds persisted them).
      if (m.queued || m.resumeBoundary) continue;
    }
    const parent = (m as { parentToolId?: string }).parentToolId;
    if (parent && toolIds.has(parent)) {
      const bucket = children.get(parent);
      if (bucket) bucket.push(m);
      else children.set(parent, [m]);
      continue;
    }
    top.push(m);
  }
  return { top, children };
}

/** A fence longer than any backtick run inside `body`, so a tool output that
 *  itself contains ``` can't terminate the block early. */
function fenceFor(body: string): string {
  let longest = 0;
  for (const run of body.matchAll(/`+/g)) {
    longest = Math.max(longest, run[0].length);
  }
  return "`".repeat(Math.max(3, longest + 1));
}

/** Prefix of `s` at most `max` code units, never splitting a surrogate pair (a
 *  lone surrogate becomes U+FFFD on the clipboard). Exported so the pill label
 *  shares it. */
export function sliceSafe(s: string, max: number): string {
  if (s.length <= max) return s;
  const c = s.charCodeAt(max - 1);
  return s.slice(0, c >= 0xd800 && c <= 0xdbff ? max - 1 : max);
}

/** Cap one PROSE body. Char-only: an answer's line count is not a useful
 *  budget, and clipping a reply mid-paragraph is already the last resort. */
function clipField(s: string): string {
  if (s.length <= TRANSCRIPT_TEXT_MAX) return s;
  const head = sliceSafe(s, TRANSCRIPT_TEXT_MAX);
  return `${head}\n… (${s.length - head.length} more characters)`;
}

function questionOutcome(stamp: QuestionRecordStamp): string {
  return stamp.stopped ? "Question not answered: the agent was stopped." : `Question ${stamp.outcome}.`;
}

/** Cap one TOOL PAYLOAD: first N lines or M chars, whichever trips first,
 *  always with a marker naming what was dropped. */
function clipPayload(s: string): string {
  const lines = s.split("\n");
  if (
    lines.length <= TRANSCRIPT_PAYLOAD_LINES &&
    s.length <= TRANSCRIPT_PAYLOAD_MAX
  ) {
    return s;
  }
  const kept: string[] = [];
  let used = 0;
  let cutMidLine = false;
  for (const line of lines) {
    if (kept.length >= TRANSCRIPT_PAYLOAD_LINES) break;
    if (used + line.length + 1 > TRANSCRIPT_PAYLOAD_MAX) {
      // One line alone busts the budget (a minified bundle, a long base64
      // run that dodged BASE64_BLOB). Keep a prefix — a block holding only a
      // marker tells the reader nothing about what the tool returned.
      if (kept.length === 0) {
        kept.push(sliceSafe(line, TRANSCRIPT_PAYLOAD_MAX));
        cutMidLine = true;
      }
      break;
    }
    kept.push(line);
    used += line.length + 1;
  }
  const head = kept.join("\n");
  // Chars when the cut landed inside a line (a line count would be a lie
  // about a partial line); lines otherwise, matching what the reader sees.
  const missing = cutMidLine
    ? `${s.length - head.length} more characters`
    : `${lines.length - kept.length} more lines`;
  return `${head}\n… (${missing})`;
}

/** The last `max` code units of `s`, marking what was dropped above them. */
function clipTail(s: string, max: number): string {
  if (s.length <= max) return s;
  let start = s.length - max;
  const c = s.charCodeAt(start);
  if (c >= 0xdc00 && c <= 0xdfff) start += 1;
  return `… (${start} earlier characters)\n${s.slice(start)}`;
}

/** Fenced code block for a tool payload, or "" when there's nothing to show. */
function block(body: string, lang = "", clip: (s: string) => string = clipPayload): string {
  const trimmed = clip(body).trimEnd();
  if (!trimmed) return "";
  const f = fenceFor(trimmed);
  return `${f}${lang}\n${trimmed}\n${f}`;
}

/** Nesting level: 0 = the chat's own timeline, 1 = inside a sub-agent block,
 *  2 = a sub-agent's own sub-agent. Headings are emitted at the right level
 *  directly rather than rewritten afterwards — post-processing would have to
 *  distinguish a heading we wrote from a `#` line that is FILE CONTENT inside
 *  a tool's output. */
type Depth = number;

/** Stop descending here. Nesting this deep is already unusual; the cap's real
 *  job is to terminate if malformed data ever forms a parentToolId CYCLE,
 *  which would otherwise recurse forever. */
const MAX_DEPTH = 3;

/** `##` at the top level, one more `#` per level in. Markdown stops at 6. */
function h(base: 2 | 3, depth: Depth): string {
  return "#".repeat(Math.min(6, base + depth));
}

/** True when payloadText will render this value as pretty-printed JSON, so
 *  the fence can be tagged `json`. Arrays go through readableTextFromArray
 *  (plain text), so they are deliberately excluded. */
function isJsonObject(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** rawOutput without the internal `zerosQuestion` envelope. renderTool prints
 *  that stamp as prose; dumping the raw object too would put Zeros' own field
 *  names next to a duplicate of the same Q&A in the user's clipboard. */
function exportedToolOutput(rawOutput: unknown): unknown {
  if (!isJsonObject(rawOutput)) return rawOutput;
  const o = rawOutput as Record<string, unknown>;
  if (o._zerosToolCompletion === "stopped") return "Stopped";
  if (!("zerosQuestion" in o || "_zerosToolCompletion" in o)) return rawOutput;
  const { zerosQuestion: _drop, _zerosToolCompletion: _completion, ...rest } = o;
  return rest;
}

/** Coerce a tool payload to text for EXPORT. Mirrors asDisplayString's
 *  binary safety (never splat base64) but keeps oversized values — clipField
 *  truncates them with a marker, where asDisplayString drops them entirely. */
function payloadText(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (Array.isArray(value)) return readableTextFromArray(value);
  if (typeof value === "object") {
    let s: string;
    try {
      s = JSON.stringify(value, null, 2);
    } catch {
      return "";
    }
    if (!s || s === "{}" || s === "null") return "";
    if (BASE64_BLOB.test(s)) return "[binary payload omitted]";
    return s;
  }
  return "";
}

/** Readable text for one content block. Image/audio never contribute their
 *  base64 body — just a type/mime note. */
function textFromBlock(b: ContentBlock): string {
  switch (b.type) {
    case "text":
      return b.text;
    case "resource_link":
      return `[${b.name}](${b.uri})`;
    case "resource": {
      const r = b.resource;
      return "text" in r ? r.text : `[binary resource ${r.uri}]`;
    }
    case "image":
    case "audio":
      return `[${b.type}: ${b.mimeType}]`;
    default:
      return "";
  }
}

/** Harness plumbing an agent SDK writes into a tool result: `<system-reminder>`
 *  envelopes and the async-subagent launch receipt (an internal id, a private
 *  temp path and instructions addressed to the model). The launched work
 *  renders below under `Sub-agent:`, so stripping it loses nothing and keeps
 *  private ids and paths out of a shared document. */
const INTERNAL_NOISE_LINE =
  /^(?:Async agent launched successfully\b|agentId:|output_file:|The agent is working in the background\b|Do not duplicate this agent's work\b|Do NOT Read or tail this file\b)/m;

function stripInternalNoise(s: string): string {
  let out = s.includes("<system-reminder>")
    ? s.replace(/<system-reminder>[\s\S]*?(?:<\/system-reminder>|$)/g, "")
    : s;
  if (INTERNAL_NOISE_LINE.test(out)) {
    out = out
      .split("\n")
      .filter((l) => !INTERNAL_NOISE_LINE.test(l))
      .join("\n");
  }
  return out.trim();
}

/** The canonical tool result, in the renderer's own precedence: content
 *  blocks first, then rawOutput. Terminal blocks carry no inline text, so
 *  they fall through to rawOutput exactly as the card does. */
function toolOutputText(tool: AgentToolMessage): string {
  // The summary an agent wrote while compacting repeats the chat above it.
  if (tool.toolKind === "compaction" && tool.status === "completed" && !tool.rawOutput) return "";
  const parts: string[] = [];
  for (const c of (tool.content ?? []) as ToolCallContent[]) {
    if (c.type === "content") {
      const t = textFromBlock(c.content);
      if (t) parts.push(t);
    } else if (c.type === "diff") {
      parts.push(`--- ${c.path}\n${c.newText}`);
    } else if (
      // A FLAT (un-wrapped) text block from a non-conformant adapter. The
      // translators normalize these, but edge shapes still land here and the
      // card surfaces them (event-row-renderer) — don't drop them silently.
      (c as { type?: string; text?: unknown }).type === "text" &&
      typeof (c as { text?: unknown }).text === "string"
    ) {
      parts.push((c as unknown as { text: string }).text);
    }
  }
  const fromContent = stripInternalNoise(parts.join("\n"));
  const output = [fromContent || stripInternalNoise(payloadText(exportedToolOutput(tool.rawOutput)))];
  for (const link of tool.resourceLinks ?? []) {
    const text = textFromBlock(link);
    if (!parts.includes(text) && !output.includes(text)) output.push(text);
  }
  return output.filter(Boolean).join("\n");
}

interface Ctx {
  /** Sub-agent messages keyed by their parent tool-call id. */
  children: Map<string, AgentMessage[]> | undefined;
  /** The chat's folder, so a tool title can name a repo-relative path. */
  root?: string;
  includeProviderDetail?: boolean;
}

/** True when an Input block would only restate the heading — a `Read` whose
 *  entire input is the `file_path` already shown in "Reading /a/b.ts".
 *
 *  Information-preserving BY CONSTRUCTION: every value must appear verbatim
 *  in the title, so a `Read` that also carried `offset: 500` keeps its block
 *  (a number never qualifies). The 8-char floor stops a short value from
 *  matching incidentally — without it `{file_path: "a"}` is "redundant" with
 *  the title "Read", because "Read" contains an "a". */
function inputIsRedundant(rawInput: unknown, title: string): boolean {
  if (!isJsonObject(rawInput)) return false;
  const values = Object.values(rawInput as Record<string, unknown>);
  return (
    values.length > 0 &&
    values.every(
      (v) => typeof v === "string" && v.length >= 8 && title.includes(v),
    )
  );
}

/** Tool titles embed absolute paths (`Reading /Users/me/…/src/app/x.tsx`).
 *  Across one session's tool calls that is the same 90-character prefix on
 *  every heading, pushing the part that identifies the file off the edge.
 *  Fold the chat's own folder away, as the UI's file tags already do. */
function relativize(s: string, root: string | undefined): string {
  if (!root) return s;
  const base = root.endsWith("/") ? root.slice(0, -1) : root;
  if (!base || !s.includes(base)) return s;
  // split/join, not RegExp — a path is not a safe pattern.
  return s.split(`${base}/`).join("").split(base).join(".");
}

function renderUser(m: AgentTextMessage, depth: Depth = 0): string {
  const head = `${h(2, depth)} User`;
  // Zeros Local CLI rows carry engine-stamped provenance: another agent's
  // message or a note are not the user's words.
  const over = workOver(m) !== null;
  const lines = [
    m.localNote || over
      ? `${h(2, depth)} Zeros note`
      : m.localFrom
        ? `${h(2, depth)} Agent message · from "${m.localFrom.title}" (${m.localFrom.link})`
        : m.autoAction ? `${head} · sent by Zeros (${m.autoAction})` : head,
    "",
    clipField((over && m.retryText || m.text).trimEnd()) || "_(empty message)_",
  ];
  if (m.attachments?.length) {
    const names = m.attachments
      .map((a) => `${a.name} (${a.mimeType})`)
      .join(", ");
    lines.push("", `Attachments: ${clipField(names)}`);
  }
  return lines.join("\n");
}

function renderText(m: AgentTextMessage, depth: Depth): string {
  if (m.role === "user") return renderUser(m, depth);
  if (m.wakeupNotice) return `${h(2, depth)} Status\n\n${clipField(wakeupDisplayText(m.wakeupNotice))}`;
  if (m.role === "thought") {
    const body = m.redacted
      ? "_(redacted by the model)_"
      : clipField(m.text.trimEnd()) || "_(empty)_";
    return `${h(3, depth)} Thinking\n\n${body}`;
  }
  const heading = `${h(2, depth)} ${m.role === "system" ? "System" : "Assistant"}`;
  return `${heading}\n\n${clipField(m.text.trimEnd()) || "_(empty message)_"}`;
}

function renderTool(tool: AgentToolMessage, ctx: Ctx, depth: Depth): string {
  const pendingChecks = pendingChecksMessage(tool);
  const rawTitle = tool.title || tool.toolKind || "tool";
  const name = relativize(rawTitle, ctx.root);
  // Only a status that ISN'T "completed" carries information. Suffixing the
  // other ~95% of rows with "— completed" is noise on every heading.
  const status =
    pendingChecks ? " — checks pending" : tool.status === "completed" ? "" : ` — ${tool.status.replace("_", " ")}`;
  const out: string[] = [`${h(3, depth)} Tool · ${name}${status}`];

  const input = inputIsRedundant(tool.rawInput, rawTitle)
    ? ""
    : payloadText(tool.rawInput).trim();
  if (input) {
    const b = block(input, isJsonObject(tool.rawInput) ? "json" : "");
    if (b) out.push("", "Input:", b);
  }

  const result = toolOutputText(tool);
  if (result) {
    const b = block(result);
    if (b) out.push("", "Output:", b);
  }
  if (pendingChecks) out.push("", pendingChecks);

  // The user's reply to a native ask-tool lives ONLY on the durable stamp —
  // there is no user text row for it, so a transcript without this loses the
  // Q&A entirely.
  const stamp = readQuestionStamp(tool.rawOutput);
  if (stamp) {
    out.push("", questionOutcome(stamp));
    for (const a of stamp.answers ?? []) {
      out.push(`- ${clipField(a.prompt)} → ${clipField(a.value)}`);
    }
  }

  const children = ctx.children?.get(tool.toolCallId);
  if (children?.length && depth >= MAX_DEPTH) {
    // Say so rather than dropping them. Every other cut in this file leaves a
    // marker; a silent one here would read as "the sub-agent did nothing".
    out.push("", `_(${children.length} nested sub-agent messages omitted)_`);
  } else if (children?.length) {
    // Children render one level deeper (headings already account for it), so
    // the sub-agent's work never reads as the parent chat's own turn. The map
    // is passed DOWN so a sub-agent's own sub-agent still renders — those
    // grandchildren are bucketed under the child tool and are not in `top`,
    // so dropping the map here would lose them silently.
    const nested = children
      .map((c) => safeRender(c, ctx, depth + 1))
      .filter(Boolean)
      .join("\n\n");
    if (nested) {
      // Indent the sub-agent's own transcript so it reads as nested work.
      const indented = nested
        .split("\n")
        .map((l) => (l ? `> ${l}` : ">"))
        .join("\n");
      out.push("", "Sub-agent:", "", indented);
    }
  }
  return out.join("\n");
}

/** renderMessage, but a malformed row can't take the whole copy down with it.
 *  Payloads come off SQLite exactly as some older build wrote them and
 *  fromPersistedMessage only validates that they're JSON, not their shape — so
 *  a missing `text`/`questions` would otherwise throw mid-transcript and lose
 *  every other message too. */
function safeRender(m: AgentMessage, ctx: Ctx, depth: Depth = 0): string {
  try {
    return renderMessage(m, ctx, depth);
  } catch {
    return `_(unreadable ${m?.kind ?? "message"} skipped)_`;
  }
}

/** The same guarantee for the concise path, which assembles sections by hand
 *  and so missed safeRender: one malformed legacy row once threw away the whole
 *  transcript on the default click path. Per part rather than per turn, so a
 *  bad answer doesn't swallow its prompt. */
function safeSection(render: () => string, what: string): string {
  try {
    return render();
  } catch {
    return `_(unreadable ${what} skipped)_`;
  }
}

/** One top-level message → a Markdown section, or "" to skip it. */
function renderMessage(m: AgentMessage, ctx: Ctx, depth: Depth): string {
  if (isQuietTranscriptNotice(m)) {
    const heading = `${h(3, depth)} Provider notice`;
    if (m.kind === "tool") {
      // Explicitly quiet native calls (such as Cloud Chrome setup) still export as tools.
      if (m.display === "quiet" && m.nativeToolCallId) return renderTool(m, ctx, depth);
      // Older translators projected diagnostic envelopes as tools.
      const detail = [m.title, payloadText(m.rawInput), payloadText(exportedToolOutput(m.rawOutput))].filter(Boolean).join("\n\n");
      return `${heading}\n\n${block(redactLogSecrets(detail), "", clipField)}`;
    }
    if (m.kind === "error_notice" || m.kind === "text") {
      const detail = m.kind === "error_notice" ? m.rawMessage ?? m.message : fallbackProse(m)?.text ?? m.text;
      return `${heading}\n\n${clipField(redactLogSecrets(detail))}`;
    }
  }
  switch (m.kind) {
    case "text":
      return renderText(m, depth);
    case "tool":
      return renderTool(m, ctx, depth);
    case "thinking": {
      const body = m.redacted
        ? "_(redacted by the model)_"
        : clipField(m.text.trimEnd()) || "_(empty)_";
      return `${h(3, depth)} Thinking\n\n${body}`;
    }
    case "error_notice": {
      const clean = m.code === "model_safety_buffering" ? "Verifying response…" :
        sanitizeProviderDisplayText(m.message) || "The provider reported an error.";
      const raw = redactLogSecrets(m.rawMessage ?? m.message);
      const section = `${h(3, depth)} ${m.severity === "warning" ? "Warning" : "Error"}\n\n${clipField(clean)}`;
      return !ctx.includeProviderDetail || raw === clean ? section :
        `${section}\n\nProvider detail:\n${block(raw, "", clipField)}`;
    }
    case "question": {
      const qs = m.questions
        .map((q) => {
          // Map option ids back to their labels — the ids are opaque ("o0"),
          // and what the transcript needs to record is what the user CLICKED.
          const picked = (q.answer?.selectedOptionIds ?? []).map(
            (id) => q.options?.find((o) => o.id === id)?.label ?? id,
          );
          const answer = clipField(
            [...picked, q.answer?.freeText ?? ""].filter(Boolean).join(", "),
          );
          const prompt = clipField(q.prompt);
          return answer ? `- ${prompt} → ${answer}` : `- ${prompt}`;
        })
        .join("\n");
      return `${h(3, depth)} Question\n\n${qs}`;
    }
    case "subagent":
      // Boundary markers only — the work itself rides on the parent tool.
      return "";
    default:
      return "";
  }
}

// A failed tool changed nothing worth reporting.
function changedPaths(tool: AgentToolMessage): string[] {
  if (tool.status === "failed") return [];
  const diffs = ((tool.content ?? []) as ToolCallContent[])
    .flatMap((c) => (c.type === "diff" && typeof c.path === "string" && c.path ? [c.path] : []));
  if (diffs.length) return diffs;
  if (tool.toolKind !== "edit" && tool.toolKind !== "delete" && tool.toolKind !== "move") return [];
  const located = (tool.locations ?? []).flatMap((l) => (typeof l?.path === "string" && l.path ? [l.path] : []));
  if (located.length) return located;
  // Codex apply_patch carries its paths only in rawInput.changes[].
  const changes = (tool.rawInput as { changes?: unknown } | null | undefined)?.changes;
  return Array.isArray(changes)
    ? changes.flatMap((c) => (typeof c?.path === "string" && c.path ? [c.path as string] : []))
    : [];
}

/** Prose the model or user wrote in a turn's feed. Zeros and runtime notices
 *  (usage, sign-in, wake-ups) are status, not conversation. */
function handoffProse(m: AgentMessage): boolean {
  if (m.kind === "thinking") return true;
  if (m.kind !== "text" || m.wakeupNotice || m.parentToolId) return false;
  if (m.role === "user") return Boolean(m.localNote || m.localFrom);
  if (m.role === "system" || isUsageNotice(m) || isLegacyAuthenticationNotice(m)) return false;
  return m.redacted === true || (typeof m.text === "string" && m.text.trim().length > 0);
}

/** A tool call the agent ran, as opposed to a Zeros row that only looks like one. */
function handoffToolCall(m: AgentMessage): m is AgentToolMessage {
  return m.kind === "tool" && !m.parentToolId && m.toolKind !== HARNESS_SWITCH_TOOL_KIND &&
    !readQuestionStamp(m.rawOutput);
}

function handoffTool(tool: AgentToolMessage, root: string | undefined): string {
  const rawTitle = tool.title || tool.toolKind || "tool";
  const status = tool.status === "completed" ? "" : ` — ${tool.status.replace("_", " ")}`;
  const out = [`### Tool · ${relativize(rawTitle, root)}${status}`];
  const input = inputIsRedundant(tool.rawInput, rawTitle) ? "" : payloadText(tool.rawInput).trim();
  const inputBlock = input ? block(input, isJsonObject(tool.rawInput) ? "json" : "") : "";
  if (inputBlock) out.push("", "Input:", inputBlock);
  const outputBlock = block(toolOutputText(tool), "", (s) => clipTail(s, HANDOFF_TOOL_OUTPUT_MAX));
  if (outputBlock) out.push("", "Output:", outputBlock);
  return out.join("\n");
}

function handoffTurn(
  prompt: AgentTextMessage | null,
  events: AgentMessage[],
  root: string | undefined,
  keptTools: ReadonlySet<string>,
): string {
  const parts: string[] = [];
  if (prompt) parts.push(safeSection(() => renderUser(prompt), "prompt"));
  const files = new Set<string>();
  for (const m of events) {
    if (m.kind === "tool") {
      if (m.parentToolId) continue;
      for (const path of changedPaths(m)) files.add(relativize(path, root));
      if (keptTools.has(m.toolCallId)) {
        const section = safeSection(() => handoffTool(m, root), "tool");
        if (section) parts.push(section);
      }
      // A native ask-tool's answers exist only on its stamp.
      const stamp = readQuestionStamp(m.rawOutput);
      if (stamp) {
        parts.push(["### Question", "", questionOutcome(stamp),
          ...(stamp.answers ?? []).map((a) => `- ${clipField(a.prompt)} → ${clipField(a.value)}`)].join("\n"));
      }
    } else if (m.kind === "question" || handoffProse(m)) {
      const section = safeSection(() => renderMessage(m, { children: undefined, root }, 0), "message");
      if (section) parts.push(section);
    }
  }
  if (parts.length === 0 && files.size === 0) return "";
  if (files.size) parts.push(["### Files changed", "", ...[...files].map((f) => `- ${f}`)].join("\n"));
  return parts.join("\n\n");
}

/** Markdown for handing a conversation to another agent, model or harness:
 *  the reasoning and conversation, and only the latest tool calls. */
export function formatHandoffTranscript(
  messages: AgentMessage[],
  meta?: TranscriptMeta,
): FormattedTranscript {
  return formatTranscript(messages, "handoff", meta);
}

/** `2026-07-29T22:26Z`, or "" for a missing/unrepresentable stamp. UTC and
 *  minute-precision on purpose: unambiguous in a pasted document and stable
 *  to assert in tests. Date#toISOString THROWS outside ±8.64e15 ms, so the
 *  range check is load-bearing, not defensive noise. */
function isoMinute(ms: number | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "";
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.toISOString().slice(0, 16)}Z`;
}

function header(
  mode: TranscriptMode,
  meta: TranscriptMeta | undefined,
): string {
  const lines = [`# ${meta?.title?.trim() || "Untitled chat"}`, ""];
  const detail: string[] = [];
  if (meta?.folder) detail.push(meta.folder);
  const stamp = isoMinute(meta?.exportedAt);
  if (stamp) detail.push(stamp);
  detail.push(`${mode} transcript`);
  lines.push(detail.join(" · "), "", "---");
  return lines.join("\n");
}

/** Join sections under the whole-document cap, reporting whether it cut.
 *
 *  Fills from the NEWEST section backwards. A transcript that has to be cut
 *  should keep the conversation the user just had — dropping the tail would
 *  hand them a document that ends before the work they meant to share — so
 *  the elision marker sits at the TOP, where the missing history was. */
function assemble(
  head: string,
  sections: string[],
): { text: string; truncated: boolean; used: number } {
  const kept: string[] = [];
  let total = head.length;
  for (let i = sections.length - 1; i >= 0; i--) {
    const s = sections[i];
    if (total + s.length + 2 > TRANSCRIPT_TOTAL_MAX) {
      // The newest section alone busting the budget must still yield a
      // transcript. Returning zero sections here made the caller's
      // `count === 0` branch fire — "Nothing to copy in this chat." and no
      // clipboard write at all, on the largest chats in the app.
      if (kept.length === 0) {
        kept.push(
          `${sliceSafe(s, TRANSCRIPT_TOTAL_MAX - head.length - 128)}\n…`,
        );
      }
      return {
        text: [
          head,
          "_… earlier messages omitted (transcript too large to copy in full)._",
          ...kept,
        ].join("\n\n"),
        truncated: true,
        used: kept.length,
      };
    }
    kept.unshift(s);
    total += s.length + 2;
  }
  return {
    text: [head, ...kept].join("\n\n"),
    truncated: false,
    used: kept.length,
  };
}

/** Render a chat's messages as copyable Markdown. `messages` should be the
 *  chat's full persisted transcript in chronological order. */
export function formatTranscript(
  messages: AgentMessage[],
  mode: TranscriptMode,
  meta?: TranscriptMeta,
  { includeProviderDetail = true } = {},
): FormattedTranscript {
  const includeQuiet = mode === "full" && includeProviderDetail;
  const { top, children } = selectVisible(messages, includeQuiet);
  const head = header(mode, meta);
  const turns = groupMessagesIntoTurns(top, { includeQuiet });
  const duplicateFor = (turn: typeof turns[number]) => {
    const terminal = turn.recordedTurnId && latestTerminalNotice(turn.providerEvents, turn.recordedTurnId);
    return terminal ? legacyTerminalProse(turn.providerEvents, terminal) : undefined;
  };

  if (mode === "handoff") {
    const root = meta?.folder?.trim() || undefined;
    const keptTools = new Set(top.filter(handoffToolCall).slice(-HANDOFF_TOOL_CALLS).map((m) => m.toolCallId));
    const sections = turns
      .map(turn => {
        const duplicate = duplicateFor(turn);
        return handoffTurn(turn.userPrompt, duplicate ? turn.events.filter(event => event !== duplicate) : turn.events, root, keptTools);
      })
      .filter((s) => s.length > 0);
    const { text, truncated, used } = assemble(head, sections);
    return { text: `${text}\n`, count: used, truncated };
  }

  if (mode === "concise") {
    const sections: string[] = [];
    for (const turn of turns) {
      const parts: string[] = [];
      const prompt = turn.userPrompt;
      if (prompt) parts.push(safeSection(() => renderUser(prompt), "prompt"));
      // Settled semantics on purpose: even the streaming turn should
      // contribute whatever answer it has already produced. Each message
      // renders through renderText so a role:"system" row keeps its own
      // heading — partitionTurn admits system text as output, and hard-coding
      // "## Assistant" would attribute app-generated text to the model.
      const events = authenticationTurn(turn.events) || prompt?.authRecovery
        ? authenticationTurnOutput(turn.events) : turn.events;
      const duplicate = duplicateFor(turn);
      const answer = partitionTurn(duplicate ? events.filter(event => event !== duplicate) : events)
        .finalOutput.filter(
          (m): m is AgentTextMessage =>
            m.kind === "text" &&
            typeof m.text === "string" &&
            m.text.trim().length > 0,
        )
        .map((m) => safeSection(() => renderText(m, 0), "message"))
        .join("\n\n");
      if (answer) parts.push(answer);
      if (parts.length === 0) continue;
      sections.push(parts.join("\n\n"));
    }
    const { text, truncated, used } = assemble(head, sections);
    return { text: `${text}\n`, count: used, truncated };
  }

  const ctx: Ctx = { children, root: meta?.folder?.trim() || undefined, includeProviderDetail };
  // Match the product's inline usage status. Native retry receipts stay
  // stored, but copying a recovered turn must not resurrect its obsolete error
  // UI or attribute provider usage feedback to the assistant.
  const recoveredAt = latestAuthenticationRecoveryTurn(turns);
  // A provider turn's tail segment holds every steer segment's events.
  const usage = new Map(turns.flatMap((turn, index) =>
    isProviderTurnTail(turns, index) ? [...usageStatusChanges(turn.providerEvents)] : []));
  const projected = turns.flatMap((turn, index) => {
    const turnId = turn.recordedTurnId;
    const ownsTail = isProviderTurnTail(turns, index);
    const auth = authenticationTurnState({ userPrompt: turn.userPrompt, events: turn.events,
      isTail: index === turns.length - 1, inFlight: false, recovered: recoveredAt > index });
    const authStatus: AgentTextMessage | null = auth ? {
      id: `authentication-status-${turnId ?? index}`, kind: "text", role: "system",
      createdAt: turn.recordedStartedAt, text: auth === "signed-in" ? "Signed in" : "Sign-in required",
    } : null;
    const failure = ownsTail && turnId && (!auth || includeQuiet) ? turnFailureForCard({ events: turn.providerEvents, turnId }) : null;
    const terminal = turnId ? latestTerminalNotice(turn.providerEvents, turnId) : undefined;
    const duplicate = terminal && legacyTerminalProse(turn.providerEvents, terminal);
    const authOutput = auth ? new Set(authenticationTurnOutput(turn.events)) : undefined;
    const events = authOutput ? turn.events.filter(event => authOutput.has(event) || isQuietTranscriptNotice(event) ||
      (includeQuiet && event === duplicate)) : turn.events;
    return [
      ...(turn.userPrompt ? [turn.userPrompt] : []),
      ...events.flatMap(event => {
        if (terminal && event === duplicate) {
          return includeQuiet ? [{ ...terminal, id: event.id, createdAt: event.createdAt,
            display: "quiet" as const, message: event.text, rawMessage: event.text }] : [];
        }
        const row = isUsageNotice(event) ? usage.get(event.id) : event;
        if (isQuietTranscriptNotice(event)) return [event];
        return !row || (turnId && isTurnFailureNotice(row, turnId)) ? [] : [row];
      }),
      ...(authStatus && !failure ? [authStatus] : []),
      ...(failure && terminal?.kind === "error_notice" ?
        [{ ...terminal, rawMessage: terminal.rawMessage ?? terminal.message,
          message: [failure.title, failure.message].filter(Boolean).join("\n") }] : []),
    ];
  });
  const sections = projected
    .map((m) => safeRender(m, ctx))
    .filter((s) => s.length > 0);
  const { text, truncated, used } = assemble(head, sections);
  return { text: `${text}\n`, count: used, truncated };
}
