import { isQuietTranscriptNotice } from "@zeros/protocol/provider-notice-policy";
import { sanitizeProviderDisplayText } from "@zeros/protocol/scrub";

import { Lexer, type Token } from "marked";
import { readParkedCloudPlan } from "../features/agent/cloud-plan-review";
import { questionPromptsFromToolInput } from "../features/agent/pending-question-tools";
import type { ChatAwaitingKind } from "../features/agent/sessions-store";
import { isCursorPlan, readPlan } from "../features/agent/renderers/plan-body";
import { readQuestionStamp, type AgentMessage, type AgentSessionState, type AgentToolMessage } from "../features/agent/use-agent-session";
import { toolPresentationReady } from "../features/agent/renderers/tool-readiness";
import { nativeToolTitle } from "../features/agent/renderers/native-tool-presentation";
import { hasUntitledChatName } from "../features/agent/pristine-chat";
import { parseCloudWorkspaceKey } from "../platform/bridge/cloud-workspace-key";
import type { Workspace } from "../platform/git";
import type { ChatThread } from "../state/store";
import { folderIsWithinRoot } from "../state/workspace-resolution";
import { workspaceNumberName } from "../shared/lib/workspace-name";

/** The sidebar already assigns nested chats to their most-specific workspace.
 * Keep that membership and recheck the folder before displaying a preview.
 * `skipUntitled` follows the row's activity clock, which ignores Untitled chats. */
export function sidebarPreviewChat(
  workspace: Workspace,
  chatIds: readonly string[],
  chats: readonly ChatThread[],
  { skipUntitled = false, waitingId }: { skipUntitled?: boolean; waitingId?: string | null } = {},
): ChatThread | null {
  let latest: ChatThread | null = null;
  for (const chat of chats) {
    if (chat.archived || chat.kind === "terminal" || !chatIds.includes(chat.id) ||
        !folderIsWithinRoot(chat.folder, workspace.path)) continue;
    if (chat.id === waitingId) return chat;
    if (skipUntitled && hasUntitledChatName(chat)) continue;
    if (!latest || chat.updatedAt > latest.updatedAt) latest = chat;
  }
  return latest;
}

function plainTokens(tokens: Token[]): string {
  return tokens.map(token => {
    if ("tokens" in token && token.tokens) return plainTokens(token.tokens);
    return "text" in token ? token.text : " ";
  }).join("");
}

function planTitle(plan: string): string {
  const blocks = Lexer.lex(plan);
  const heading = blocks.find(block => block.type === "heading");
  if (heading) return plainTokens([heading]);
  for (const block of blocks) {
    const text = plainTokens(block.type === "list" ? block.items.slice(0, 1) : [block]).trim();
    if (text) return text.split("\n", 1)[0];
  }
  return "";
}

function oneLine(text: string): string {
  return text.trim().replace(/\s+/g, " ").slice(0, 400);
}

function questionText(tool: AgentToolMessage): string {
  const input = tool.rawInput as { questions?: { presentation?: unknown }[] } | null;
  if (input?.questions?.[0]?.presentation === "one_click_approval") return "";
  const prompt = questionPromptsFromToolInput(tool.rawInput)[0] ?? readQuestionStamp(tool.rawOutput)?.answers?.[0]?.prompt;
  return typeof prompt === "string" ? prompt : "";
}

function toolPreview(tool: AgentToolMessage): string {
  if (tool.toolKind === "question") {
    const prompt = questionText(tool);
    if (prompt || /^(AskUserQuestion|request_user_input)$/i.test(tool.title)) return prompt;
  }
  if (tool.toolKind === "switch_mode" || isCursorPlan(tool)) {
    const plan = readPlan(tool.rawInput);
    if (plan) return planTitle(plan);
    if (/^ExitPlanMode$/i.test(tool.title)) return "";
  }
  return nativeToolTitle(tool) ?? tool.title;
}

export function sidebarSessionPreview(
  slot: AgentSessionState,
  path: string,
  { kind, settled, cloudWaiting }: { kind: ChatAwaitingKind; settled: boolean; cloudWaiting: boolean },
): string {
  if (kind === "approval") {
    // An async question can also be the newest saved message.
    const title = slot.pendingPermission?.request.toolCall.title;
    if (slot.pendingQuestions?.length && title) return oneLine(title);
    return sidebarPreviewText(slot.messages, { settled });
  }
  if (kind === "input") {
    for (const { request } of slot.pendingQuestions) {
      const question = request.questions.find(q => q.presentation !== "one_click_approval" && q.prompt.trim());
      if (question) return oneLine(question.prompt);
    }
  }
  if (kind === "plan") {
    const plan = readPlan(slot.pendingPermission?.request.toolCall.rawInput);
    if (plan) return oneLine(planTitle(plan));
  }
  // Only a live wait for this chat distinguishes a cold question from a stopped call.
  if (cloudWaiting && !slot.pendingPermission) {
    let first = "";
    let plan: string | null = null;
    for (let i = slot.messages.length - 1; i >= 0; i--) {
      const message = slot.messages[i];
      if (message.kind === "text" && message.role === "user" && !message.queued) break;
      if (message.kind !== "tool" || message.parentToolId ||
          (message.status !== "pending" && message.status !== "in_progress")) continue;
      if (message.toolKind === "switch_mode") plan ??= readPlan(message.rawInput);
      if (message.toolKind !== "question" || readQuestionStamp(message.rawOutput)) continue;
      const prompt = questionText(message);
      if (prompt) first = prompt;
    }
    if (first) return oneLine(first);
    if (plan) return oneLine(planTitle(plan));
  }
  const parked = readParkedCloudPlan(path, slot.messages);
  if (parked) return oneLine(planTitle(parked.text));
  return sidebarPreviewText(slot.messages, { settled });
}

/** Plain, bounded text only: never mount a transcript or render provider HTML
 * for a one-line preview. Returning a string also keeps the selector stable.
 * `settled`: no turn runs, so a pending or in-progress call was cut off (a stop
 * leaves it unfinished for good) and its present-tense title is not activity. */
export function sidebarPreviewText(
  messages: readonly AgentMessage[],
  { settled = false }: { settled?: boolean } = {},
): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (isQuietTranscriptNotice(message) ||
        (message.kind === "error_notice" &&
          (message.code === "claude-background-recovered" || message.code === "model_safety_buffering"))) continue;
    if ("parentToolId" in message && message.parentToolId) continue;
    let text = "";
    if (message.kind === "text" && !message.retracted && !message.queued &&
        (message.role === "agent" || message.role === "user")) {
      text = message.text;
    } else if (message.kind === "tool" && toolPresentationReady(message) &&
        !(settled && (message.status === "pending" || message.status === "in_progress"))) {
      text = toolPreview(message);
    } else if (message.kind === "error_notice") {
      text = sanitizeProviderDisplayText(message.message);
    }
    const preview = oneLine(text);
    if (preview) return preview;
  }
  return "";
}

export function sidebarWorkspaceDisplayId(workspace: Workspace): string {
  const number = workspaceNumberName(workspace);
  if (number) return number;
  const id = parseCloudWorkspaceKey(workspace.path)?.workspaceId ?? workspace.id;
  return id.length > 12 ? id.slice(0, 8) : id;
}
