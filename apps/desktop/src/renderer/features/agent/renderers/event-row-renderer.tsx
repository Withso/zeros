import * as notes from "../next/around/chat-note-words";
import { sayInChat } from "../next/around/chat-notes";
import { ToolResourceLink } from "./tool-resource-link";
import { embeddedMarkdownResource, ToolMarkdownResource } from "./tool-markdown-resource";
import { handoverRow } from "./handover-presentation";
import { HandoverEventRow } from "./handover-row";
import { localCommandCall, localCommandReason } from "./workspace-tool-presentation";
import { useLocalCommandMeta } from "./use-local-command-meta";
import { CLAUDE_AUTO_UNCHECKED_CODE } from "@zeros/protocol/claude-auto-mode";
import { nextNotice } from "../next/around/notice-line";
import { CLOUD_MCP_REMOVED_CODE, CLOUD_MCP_SIGN_IN_WAIT_CODE, CLOUD_MCP_TOOL_CALL_CODE, CloudMcpFailureSchema } from "@zeros/protocol/cloud-v2-relay";
import { modelRejectionDisplayText } from "@zeros/protocol/model-rejection";
import { isQuietTranscriptNotice } from "@zeros/protocol/provider-notice-policy";
import { generatedImageInputPaths, generatedImagePath, isCodexImageGenerationTool, isImageGenerationTool } from "./tool-artifacts";
import { FileTag } from "./file-tag";
import { filePillPath, openFilePill, warmFilePill } from "@/renderer/shell/workbench/file-pill-navigation";
import { fileRefPath } from "../markdown-file-path";
import { cursorSearchOutput } from "./search-output";
// ──────────────────────────────────────────────────────────
// EventRowRenderer — adapter from registry's Renderer<M> to EventRow
// ──────────────────────────────────────────────────────────
//
// The registry expects a Renderer<M>
// component shape. EventRow doesn't quite fit (it accepts an
// optional meta override + detail). This adapter is the thin
// glue: takes the message + ctx, computes the detail body for
// its kind, and hands them to EventRow.
//
// Every tool kind except subagent + question routes here. The
// subagent has its own renderer (threaded body); the question
// has its own EventRow-based record (QuestionRecordCard).
// ──────────────────────────────────────────────────────────

import { memo, useMemo, useState } from "react";
import { useTurnDisclosure } from "../turn-disclosures";
import {
  FileText,
  Globe2,
  Settings,
  Smartphone,
  SquareMousePointer,
} from "lucide-react";

import { ReconnectingNoticeRow } from "../reconnecting-notice";
import { Button } from "@/renderer/shared/ui";
import { toast } from "@/renderer/shared/ui/primitives/elements";
import type { AgentMessage, AgentToolMessage } from "../use-agent-session";
import { commandReadActions, type CommandReadAction } from "./tool-command";
import { EventRow, WORKING_FEED_GAP } from "./event-row";
import { streamingThoughtReady } from "../working-group";
import { cn } from "@/renderer/shared/ui/cn";
import { ToolIdentityIcon } from "./tool-identity-icon";
import { useNativeAppName } from "@/renderer/platform/native-app-artwork";
import { isImagePath, nativeCodexBrowserPresentation } from "./event-meta";
import {
  cachedBrowserFavicon,
  useConversationBrowserActivity,
} from "../../browser/browser-session-activity-store";
import {
  browserToolActivity,
  browserActivityUsesWebsiteIcon,
  type BrowserToolActivity,
} from "../../browser/browser-tool-activity";
import { CodeWithGutter, HighlightedCode } from "./highlighted-code";
import { comparisonCommand, printedFile, splitCommandOutput } from "./command-output";
import { DiffHoverPreview } from "./diff-hover-preview";
import { parseReadBody } from "./read-lines";
import { readLabel, readLineCount, readToolText } from "./read-output";
import {
  asDisplayString,
  commandResultOutput,
  toolCompletionUnreported,
} from "./raw-output";
import { nativeAgentWait, toolRecord } from "./native-tool-presentation";
import { pendingChecksMessage } from "./tool-pending-checks";
import { toolPresentationReady } from "./tool-readiness";
import { isTransientConnectionNotice } from "../transcript-notices";
import { AgentNotice, AgentNoticeText } from "../agent-notice";
import { getLang } from "./syntax";
import {
  capturedOutputText,
  cleanCommandOutput,
  operationText,
  readPathOf,
  structuredResultText,
  toolContentTexts,
} from "./tool-detail-text";
import { findPartKey } from "../find/find-text";
import type { Renderer, RendererContext } from "./types";

/** Pick a shiki language for a tool's expandable output. We syntax-highlight
 *  ONLY actual code — Read/Edit, by the file's language — because that's where
 *  coloring genuinely helps. Shell/terminal output (Bash/Grep/Glob/ls) returns
 *  `text` and renders plain fg1: command listings, paths and counts aren't
 *  source code, and `bash`-coloring them reads as noisy. */
function langForTool(tool: AgentToolMessage): string {
  const kind = tool.toolKind;
  if (tool.status === "failed") return "text";
  if (kind === "execute") {
    const printed = printedFile(tool.rawInput);
    return printed ? getLang(printed.path) : "text";
  }
  if (kind !== "read" && kind !== "edit") return "text";
  const input = (
    tool.rawInput && typeof tool.rawInput === "object" ? tool.rawInput : {}
  ) as Record<string, unknown>;
  for (const v of [
    input.file_path,
    input.path,
    input.filePath,
    input.target_file,
  ]) {
    if (typeof v === "string" && v) return getLang(v);
  }
  return "text";
}

// Shared chrome for an expandable output body: the surrounding card + a wrapping,
// monospace, fg1 code surface (shiki tokens override fg1 when highlighted).
// The one code style in chat: 13/20 mono, as in markdown blocks and Read.
const OUTPUT_CLASS =
  "px-3 py-2 font-code text-xs leading-5 text-fg1 [&_pre]:whitespace-pre-wrap [&_pre]:break-words";

/** A failed MCP call of the agent's own, one waiting for sign-in (D36) or a call
 * to a removed server shows once as the chat's toast above the composer
 * (mcp-chat-toasts.tsx), not again in the transcript. */
export function shownAsMcpToast(message: AgentMessage): boolean {
  return message.kind === "error_notice" && (message.code === CLOUD_MCP_TOOL_CALL_CODE ||
    message.code === CLOUD_MCP_SIGN_IN_WAIT_CODE || message.code === CLOUD_MCP_REMOVED_CODE);
}

export const EventRowRenderer: Renderer<AgentMessage> = memo(
  function EventRowRenderer({ message, ctx }) {
    if (isQuietTranscriptNotice(message)) return null;
    if (message.kind === "error_notice" && message.code === "claude-background-recovered") return null;
    if (shownAsMcpToast(message)) return null;
    const notice = nextNotice(message, ctx);
    if (notice !== undefined) return notice;
    if (message.kind === "tool" && !toolPresentationReady(message)) return null;
    // A streaming thought appears as one unit, name and description together,
    // once its opening line has settled (or when it finishes).
    if (message.kind === "text" && message.role === "thought" && ctx.isStreaming &&
        ctx.lastMessageId === message.id && !streamingThoughtReady(message)) return null;
    // A LIVE api_retry notice (the CLI is mid-backoff, this row is the
    // streaming tail) renders as a shimmer + "Reconnecting agent" — an
    // active state, not a warning — once past its grace period and until it
    // is a minute old (reconnecting-notice.tsx). The moment the stream resumes
    // past it (or the turn settles) it falls through to the static compact
    // row from event-meta, so a settled transcript never shimmers.
    if (
      isTransientConnectionNotice(message) &&
      ctx.isStreaming && !ctx.offline &&
      ctx.lastMessageId === message.id
    ) {
      return <ReconnectingNoticeRow message={message} settled={<EventRowRenderer message={message} ctx={{ ...ctx, isStreaming: false }} />} />;
    }
    if (message.kind === "error_notice" && !isTransientConnectionNotice(message)) {
      const usage = message.code?.startsWith("claude-rate-limit:");
      const chromeSetup = message.code === "claude-chrome-setup";
      const uncheckedAuto = message.code === CLAUDE_AUTO_UNCHECKED_CODE;
      const mcp = CloudMcpFailureSchema.safeParse(message.cloud);
      // A provider can pause a recoverable turn for an explicit review.
      // Keep that gate and terminal root failures prominent; optional setup,
      // automatic recovery and child notices remain plain status everywhere.
      const blocksChat = !message.parentToolId && (
        (message.severity === "error" && !message.recoverable) || message.code === "strict_safety_review"
      );
      if (!blocksChat || usage)
        return <div role="status" className="text-fg2 py-1 text-reading leading-5" data-provider-notice="" data-find-row={message.id}
          data-provider-usage-notice={usage ? "" : undefined}
          data-chrome-setup-notice={chromeSetup ? "" : undefined}>
          <AgentNoticeText message={message.code === "model_safety_buffering" ? "Verifying response…" : message.message} />
          {chromeSetup && ctx.openBrowserSettings ? <Button type="button" variant="ghost" className="-mx-1.5 mt-1" onClick={ctx.openBrowserSettings}>
            <Settings className="size-3.5" aria-hidden="true" /> Open Settings
          </Button> : null}
          {uncheckedAuto && ctx.setMode && !ctx.transcriptReadOnly ? <Button type="button" variant="ghost"
            className="text-accent-text mt-1 h-auto bg-transparent p-0 hover:bg-transparent hover:underline"
            onClick={() => ctx.setMode?.("default")}>
            Switch to Manual
          </Button> : null}
          {mcp.success && ctx.openMcpConnection && !ctx.transcriptReadOnly ? <Button type="button" variant="ghost" className="-mx-1.5 mt-1"
            onClick={() => ctx.openMcpConnection?.(mcp.data)}>
            {mcp.data.reason === "sign-in-required" || mcp.data.reason === "sign-in-refused" ? "Connect" : "Retry"}
          </Button> : null}
        </div>;
      return <AgentNotice data-find-row={message.id} message={message.message} />;
    }
    if (message.kind === "tool") {
      const reads = commandReadActions(message);
      if (reads.length > 1) return <CommandReadRows tool={message} reads={reads} ctx={ctx} />;
      const safetyReview = readSafetyReview(message as AgentToolMessage);
      if (safetyReview) {
        const retryId = ctx.safetyReviewRetries?.[message.toolCallId];
        return (
          <EventRow
            message={message}
            ctx={ctx}
            detail={
              <SafetyReviewDetail
                review={{ ...safetyReview, ...(retryId ? { retryId } : {}) }}
                ctx={ctx}
              />
            }
          />
        );
      }
      const activity = browserToolActivity(message as AgentToolMessage);
      if (activity) {
        return (
          <NativeBrowserToolRow
            tool={message as AgentToolMessage}
            ctx={ctx}
            browserActivity={activity}
          />
        );
      }
    }
    const detail = renderDetail(message, ctx);
    if (message.kind === "tool" && localCommandCall(message as AgentToolMessage))
      return <LocalCommandEventRow tool={message as AgentToolMessage} ctx={ctx} detail={detail} />;
    const handover = message.kind === "tool" ? handoverRow(message as AgentToolMessage) : null;
    if (handover) return <HandoverEventRow tool={message as AgentToolMessage} row={handover} ctx={ctx} detail={detail} />;
    return <EventRow message={message} ctx={ctx} detail={detail} />;
  },
);

function LocalCommandEventRow({ tool, ctx, detail }: { tool: AgentToolMessage; ctx: RendererContext; detail: React.ReactNode }) {
  const meta = useLocalCommandMeta(tool, ctx.chatId, !ctx.isStreaming && !ctx.transcriptReadOnly) ?? undefined;
  const reason = localCommandReason(tool);
  const row = <EventRow message={tool} ctx={ctx} detail={detail} meta={meta} />;
  return reason ? (
    <div className="flex min-w-0 flex-col gap-0.5">
      <p className="text-fg3 min-w-0 truncate text-xs leading-4.5" data-local-command-reason="">{reason}</p>
      {row}
    </div>
  ) : row;
}

/** Every file action stays visible, but only one shared execution result can
 * be open. The SDK does not provide output boundaries for a batched command. */
function CommandReadRows({ tool, reads, ctx }: {
  tool: AgentToolMessage;
  reads: CommandReadAction[];
  ctx: RendererContext;
}) {
  const [expanded, setExpanded] = useTurnDisclosure<string | null>(tool.id, "command-read", null);
  const label = readLabel(readLineCount(tool), true);
  const detail = (
    <>
      <div className="text-fg2 px-3 pt-2 text-xs" data-find-skip="">One command reading {reads.length} files; the result below belongs to the whole command.</div>
      {renderDetail(tool, ctx)}
    </>
  );
  // One event → several rows: repeat the feed's gap so these rows space
  // exactly like independent tool calls around them.
  return (
    <div className={cn("flex flex-col", WORKING_FEED_GAP)}>
      {reads.map((read, index) => (
        <EventRow
          key={read.key}
          findKey={findPartKey(tool.id, index)}
          message={tool}
          ctx={ctx}
          meta={{ Icon: FileText, label, target: read.path, filePath: read.path, targetFile: true, targetKind: "file", expandable: true }}
          open={expanded === read.key}
          onOpenChange={(open) => setExpanded(open ? read.key : null)}
          detail={detail}
        />
      ))}
    </div>
  );
}

interface SafetyReviewView {
  status: string;
  actionType?: string;
  riskLevel?: string;
  rationale?: string;
  retryId?: string;
  retried?: boolean;
}

export function readSafetyReview(tool: AgentToolMessage): SafetyReviewView | null {
  if (!tool.rawOutput || typeof tool.rawOutput !== "object") return null;
  const value = (tool.rawOutput as Record<string, unknown>).zerosSafetyReview;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const review = value as Record<string, unknown>;
  if (typeof review.status !== "string") return null;
  return {
    status: review.status,
    ...(typeof review.actionType === "string"
      ? { actionType: review.actionType }
      : {}),
    ...(typeof review.riskLevel === "string"
      ? { riskLevel: review.riskLevel }
      : {}),
    ...(typeof review.rationale === "string"
      ? { rationale: review.rationale }
      : {}),
    ...(review.retried === true ? { retried: true } : {}),
  };
}

export function SafetyReviewDetail({
  review,
  ctx,
}: {
  review: SafetyReviewView;
  ctx: RendererContext;
}) {
  const [busy, setBusy] = useState(false);
  const retry = async () => {
    if (!review.retryId || busy) return;
    setBusy(true);
    try {
      await ctx.retrySafetyReview(review.retryId);
      // Codex only notes it. A turn that still runs goes on with it by itself.
      if (!ctx.isStreaming) sayInChat(ctx.chatId, notes.ALLOWED_ONCE, () => toast.info("Approved once", { description: "Codex can try it again when you send a message." }));
    } catch (error) {
      sayInChat(ctx.chatId, notes.notAllowed(error), () => toast.error("Couldn't retry the denied action", {
        description: error instanceof Error ? error.message : String(error),
      }));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="text-fg2 space-y-2 text-xs">
      <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
        <span data-find-part="">Status: {review.retried ? "Retried" : review.status}</span>
        {review.actionType ? <span data-find-part="">Action: {review.actionType}</span> : null}
        {review.riskLevel ? <span data-find-part="">Risk: {review.riskLevel}</span> : null}
      </div>
      {review.rationale ? (
        <p className="whitespace-pre-wrap">{review.rationale}</p>
      ) : null}
      {review.status === "denied" && review.retryId ? (
        <Button
          type="button"
          variant="secondary"
          disabled={busy}
          onClick={() => void retry()}
        >
          Approve and retry once
        </Button>
      ) : null}
    </div>
  );
}

/** Provider-native Browser calls remain ordinary, expandable tool calls, but
 * their leading glyph and copy describe the page action instead of MCP/REPL
 * plumbing. Grouped URL-less actions receive the last recorded page URL so a
 * settled transcript never depends on whichever live tab is active now. */
export function NativeBrowserToolRow({
  tool,
  ctx,
  inheritedUrl,
  browserActivity: browserActivityOverride,
}: {
  tool: AgentToolMessage;
  ctx: RendererContext;
  inheritedUrl?: string;
  browserActivity?: BrowserToolActivity;
}) {
  const session = useConversationBrowserActivity(ctx.chatId ?? undefined);
  const activity = browserActivityOverride ?? browserToolActivity(tool);
  const active = ctx.attachmentImagesActive !== false;
  const targetBundleId =
    activity?.rowTarget && activity.rowTarget === activity.appId
      ? activity.appId
      : undefined;
  const appName = useNativeAppName(targetBundleId, active);
  const presentation = nativeCodexBrowserPresentation(
    tool,
    activity?.external ? undefined : session?.url,
    activity,
  );
  const meta = appName ? { ...presentation, target: appName } : presentation;
  const usesWebsiteIcon = Boolean(
    activity && browserActivityUsesWebsiteIcon(activity),
  );
  const pageUrl =
    activity?.url ?? (!activity?.external ? inheritedUrl : undefined);
  const faviconDataUrl = usesWebsiteIcon
    ? ((!activity?.external && meta.faviconMatchesLivePage
        ? session?.faviconDataUrl
        : undefined) ?? cachedBrowserFavicon(pageUrl))
    : undefined;
  const siteIcon = usesWebsiteIcon
    ? (faviconDataUrl ??
      activity?.faviconUrl ??
      (activity?.external && pageUrl
        ? new URL("/favicon.ico", pageUrl).href
        : undefined))
    : undefined;
  const NativeIcon = () => (
    <ToolIdentityIcon
      appId={activity?.appId}
      faviconUrl={siteIcon}
      fallback={
        usesWebsiteIcon
          ? Globe2
          : activity?.surface === "simulator"
            ? Smartphone
            : SquareMousePointer
      }
      active={active}
      className="size-3"
    />
  );
  return (
    <EventRow
      message={tool}
      ctx={ctx}
      meta={{ ...meta, Icon: NativeIcon }}
      detail={renderDetail(tool, ctx)}
    />
  );
}

export function renderDetail(
  message: AgentMessage,
  ctx: RendererContext,
): React.ReactNode {
  if (message.kind === "tool") return <ToolDetail tool={message} ctx={ctx} />;
  if (message.kind === "text" && message.role === "thought") {
    // Provider boundary/paragraph blanks must not become full-height empty
    // lines. Keep the native text intact; preserve single breaks and indentation.
    const paragraphs = message.text
      .replace(/\r\n?/g, "\n")
      .replace(/^(?:[ \t]*\n)+|(?:\n[ \t]*)+$/g, "")
      .split(/\n(?:[ \t]*\n)+/)
      .filter((paragraph) => paragraph.trim());
    if (paragraphs.length === 0) return null;
    return (
      // On the row label's 20px column, in the reading size's 22px lines.
      <div className="text-fg2 flex select-text flex-col gap-2 pr-3 pl-5 text-reading">
        {paragraphs.map((paragraph, index) => (
          <p key={index} className="m-0 wrap-anywhere whitespace-pre-wrap">
            {paragraph}
          </p>
        ))}
      </div>
    );
  }
  if (message.kind === "error_notice") {
    // The collapsed row shows a truncated preview (event-meta caps it);
    // expanding reveals the full notice text.
    const m = message as { message?: string };
    if (!m.message) return null;
    return (
      <div className="text-fg2 px-3 py-2 text-xs whitespace-pre-wrap">{modelRejectionDisplayText(m.message)}</div>
    );
  }
  return null;
}

/** Mounted only while expanded. One operation and its actual result share the
 * surrounding detail surface; no status/JSON-envelope panels or nested scroll. */
function ToolDetail({ tool, ctx }: { tool: AgentToolMessage; ctx: RendererContext }) {
  const wait = nativeAgentWait(tool);
  if (wait) return wait.result ? <HighlightedCode code={wait.result} lang="text" className={OUTPUT_CLASS} /> : null;
  const input = operationText(tool);
  const output = toolRecord(commandResultOutput(tool.rawOutput));
  const unreported = toolCompletionUnreported(tool.rawOutput);
  const pendingChecks = pendingChecksMessage(tool);
  const nativeEnding = typeof output.status === "string" && ["cancelled", "declined", "interrupted"].includes(output.status)
    ? output.status : null;
  const body = renderToolOutput(tool, ctx);
  return (
    <div className="min-w-0">
      {input && (
        <HighlightedCode
          code={tool.toolKind === "execute" ? `$ ${asDisplayString(input)}` : input}
          lang={tool.toolKind === "execute" ? "shellscript" : "text"}
          className={`${OUTPUT_CLASS} ${body ? "border-border1 border-b" : ""}`}
        />
      )}
      {unreported && <div className="text-fg2 px-3 py-2 text-xs" data-find-skip="">Completion not reported. The provider did not report whether this tool completed.</div>}
      {nativeEnding && <div className="text-fg2 px-3 py-2 text-xs" data-find-skip="">The tool was {nativeEnding}.</div>}
      {body ?? (!unreported && !nativeEnding && !pendingChecks && (
        <div className="text-fg2 px-3 py-2 text-xs italic" data-find-skip="">
          {tool.status === "failed"
            ? typeof output.exitCode === "number" && output.exitCode !== 0
              ? `Exited with code ${output.exitCode}. No output.`
              : "The tool failed without an explanation."
            : tool.status === "pending" || tool.status === "in_progress"
              ? "Waiting for output."
              : tool.toolKind === "web_search"
                ? Array.isArray(output.results)
                  ? "No search results were returned."
                  : "results" in output
                    ? "The provider did not include search results."
                    : "No search results were captured for this call."
                : "No output was captured."}
        </div>
      ))}
      {pendingChecks && <div className="text-fg2 px-3 py-2 text-xs" data-find-skip="">{pendingChecks}</div>}
    </div>
  );
}

function renderToolOutput(tool: AgentToolMessage, ctx: RendererContext): React.ReactNode {
  const resources = new Map<string, { label: string; description?: string }>();
  const markdown = new Map<string, string>();
  const path = generatedImagePath(tool);
  const sources = generatedImageInputPaths(tool);
  for (const block of tool.content ?? []) {
    if (block.type !== "content") continue;
    const content = block.content;
    if (content.type === "resource_link") resources.set(content.uri, { label: content.title ?? content.name, description: content.description });
    else if (content.type === "resource") {
      const embedded = embeddedMarkdownResource(content);
      if (embedded) markdown.set(embedded.uri, embedded.text);
      if (!resources.has(content.resource.uri)) {
        resources.set(content.resource.uri, { label: embedded ? embedded.uri.split("/").at(-1) || "Plan" : content.resource.uri });
      }
    }
  }
  for (const link of tool.resourceLinks ?? []) resources.set(link.uri, { label: link.title ?? link.name, description: link.description });
  if (path && ![...resources.keys()].some(uri => fileRefPath(uri, true) === path)) resources.set(path, { label: path.split("/").pop() ?? path });
  const structured = structuredResultText(tool);
  const body = renderToolBody(tool, ctx, !!structured || markdown.size > 0);
  if (!resources.size && !structured && !sources.length) return body;
  return <div className="min-w-0">
    {resources.size > 0 && <div className="zeros-agent-md space-y-1 px-3 py-2">{[...resources].map(([uri, resource]) => (
      <div key={uri}>{markdown.has(uri)
        ? <ToolMarkdownResource label={resource.label} text={markdown.get(uri)!} active={ctx.attachmentImagesActive !== false} />
        : <ToolResourceLink uri={uri} label={resource.label} ctx={ctx} />}
        {resource.description && <p>{resource.description}</p>}
      </div>
    ))}</div>}
    {body}
    {sources.length > 0 && <div data-generated-image-sources="" className="flex flex-wrap items-center gap-1.5 px-3 py-2 text-xs text-fg3">
      <span data-find-skip="">Edited from</span>
      {sources.map((source) => {
        const active = ctx.attachmentImagesActive !== false && !!filePillPath(ctx.attachmentCwd, source);
        const warm = () => { if (active) warmFilePill(ctx.attachmentCwd, source); };
        return <FileTag key={source} name={source} data-file-path={source} title={source}
          aria-label={`Open ${source.split("/").pop()}`} aria-disabled={!active || undefined}
          onPointerEnter={warm} onFocus={warm}
          onClick={() => { if (active) openFilePill(ctx.attachmentCwd, source); }} />;
      })}
    </div>}
    {structured && <HighlightedCode code={structured} lang="json" className={OUTPUT_CLASS} />}
  </div>;
}

function GeneratedImagePlaceholder({ codex = true }: { codex?: boolean }) {
  return <p data-generated-image-placeholder="" data-find-skip="" className="px-3 py-2 text-xs text-fg3">{codex ? "Image saved by Codex" : "Image preview unavailable"}</p>;
}

function GeneratedImagePreview({ src, codex }: { src: string; codex: boolean }) {
  const [load, setLoad] = useState({ src, failed: false });
  // Reset synchronously for a replacement source; a late error from the old
  // image cannot suppress its replacement or retain an older payload forever.
  if (load.src !== src) setLoad({ src, failed: false });
  if (load.src === src && load.failed) return <GeneratedImagePlaceholder codex={codex} />;
  return <img src={src} alt="tool output"
    className="border-border1 mb-2 max-h-[320px] max-w-full rounded-md border"
    onError={() => setLoad({ src, failed: true })} />;
}

function renderToolBody(
  tool: AgentToolMessage,
  ctx: RendererContext,
  hasStructuredOutput: boolean,
): React.ReactNode {
  if (tool.toolKind === "search") {
    const text = cursorSearchOutput(tool.rawOutput);
    if (text !== null)
      return (
        <HighlightedCode code={text} lang="text" className={OUTPUT_CLASS} />
      );
  }
  // READ of a text file → a line-numbered, syntax-highlighted code view with
  // the ACTUAL lines read (e.g. 1222–1280, not 1–60). Image reads fall through
  // to the generic content handler below (which renders the <img>).
  if (tool.toolKind === "read" && tool.status !== "failed" && !isImagePath(readPathOf(tool))) {
    const text = readToolText(tool);
    if (text === "" && tool.status === "completed")
      return <div data-find-skip="" className="text-fg2 px-3 py-2 text-xs">No lines returned.</div>;
    if (text && text.length > 0) {
      const { code, startLine } = parseReadBody(text, tool.rawInput);
      return (
        <CodeWithGutter
          code={code}
          lang={langForTool(tool)}
          startLine={startLine}
        />
      );
    }
  }


  if (tool.content && tool.content.length > 0) {
    const texts = toolContentTexts(tool);
    const images: string[] = [];
    const audio: string[] = [];
    for (const block of tool.content) {
      if (block.type !== "content") continue;
      const c = block.content as any;
      if (c?.type === "image" && typeof c.data === "string" && c.data.length > 0 && typeof c.mimeType === "string") {
        // A tool returning an image (screenshot, MCP image result).
        images.push(`data:${c.mimeType};base64,${c.data}`);
      } else if (c?.type === "image" && typeof c.uri === "string") {
        images.push(c.uri);
      } else if (
        c?.type === "audio" &&
        typeof c.data === "string" && c.data.length > 0 &&
        typeof c.mimeType === "string" &&
        c.mimeType.startsWith("audio/")
      ) {
        audio.push(`data:${c.mimeType};base64,${c.data}`);
      }
    }
    if (texts.length > 0 || images.length > 0 || audio.length > 0) {
      if (isImageGenerationTool(tool) && !images.length && texts.length === 1 && texts[0] === "Image saved by Codex")
        return <GeneratedImagePlaceholder />;
      return (
        <div className="min-w-0">
          {ctx.attachmentImagesActive !== false &&
            images.map((src, i) => isImageGenerationTool(tool) ? <GeneratedImagePreview key={i} src={src} codex={isCodexImageGenerationTool(tool)} /> : (
              <img
                key={i}
                src={src}
                alt="tool output"
                className="border-border1 mb-2 max-h-[320px] max-w-full rounded-md border"
              />
            ))}
          {ctx.attachmentImagesActive !== false &&
            audio.map((src, index) => (
              <audio
                key={index}
                controls
                preload="none"
                src={src}
                aria-label="Tool audio output"
                className="mb-2 max-w-full"
              />
            ))}
          {texts.length > 0 && <ToolText tool={tool} text={texts.join("\n")} />}
        </div>
      );
    }
  }
  // Older Codex records may have only saved-path metadata. Missing bytes
  // remain a quiet saved-image status, never a guessed URL or empty preview.
  if (isCodexImageGenerationTool(tool) && tool.status === "completed")
    return <GeneratedImagePlaceholder />;
  if (hasStructuredOutput) return null;
  // Fall back to captured OUTPUT before raw input — fixes adapters that
  // populate `rawOutput` (or emit only a terminal block) instead of
  // canonical content blocks. The renderer never read rawOutput before,
  // so shell/terminal output silently vanished for some agents.
  const outStr = capturedOutputText(tool);
  if (outStr) return <ToolText tool={tool} text={outStr} />;
  return null;
}

/** Diffs come first: a print of a .diff or .patch file reads better as the
 *  diff it contains than highlighted as patch text. */
function ToolText({ tool, text: rawText }: { tool: AgentToolMessage; text: string }) {
  const execute = tool.toolKind === "execute";
  const text = useMemo(() => execute ? cleanCommandOutput(rawText) : rawText, [execute, rawText]);
  const command = execute && tool.status !== "failed";
  const comparison =
    tool.toolKind === "execute" &&
    tool.status === "failed" &&
    toolRecord(commandResultOutput(tool.rawOutput)).exitCode === 1 &&
    comparisonCommand(tool.rawInput);
  const parts = useMemo(
    () => (command || comparison ? splitCommandOutput(text) : null),
    [command, comparison, text],
  );
  if (parts?.some((part) => part.kind === "diff"))
    return (
      <div className="min-w-0">
        {parts.map((part, index) =>
          part.kind === "diff" ? (
            <DiffHoverPreview key={index} path={part.path} patch={part.patch} showPath embedded />
          ) : (
            <HighlightedCode key={index} code={part.text} lang="text" className={OUTPUT_CLASS} />
          ),
        )}
      </div>
    );
  const printed = command ? printedFile(tool.rawInput) : null;
  const lang = langForTool(tool);
  if (printed?.startLine != null)
    return <CodeWithGutter code={text} lang={lang} startLine={printed.startLine} />;
  return <HighlightedCode code={text} lang={lang} className={OUTPUT_CLASS} />;
}
