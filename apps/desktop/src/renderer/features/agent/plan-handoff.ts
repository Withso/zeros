import type { ChatThread } from "../../state/store";
import { loadFullTranscript } from "./agent-history-client";
import type { AgentMessage } from "./use-agent-session";
import { addChildSession, canAddChildSession, type AddChildSessionDeps } from "./add-child-session";
import { deliverTextAttachmentToChat, type LiveTextAttachmentInput } from "./composer-text-attachment-delivery";
import { createForkedChat } from "./fork-chat";
import { isCursorPlan, readPlan } from "./renderers/plan-body";

export const IMPLEMENT_PLAN_PROMPT = "Implement the attached approved plan.";

/** The newest plan in a transcript: Claude's ExitPlanMode or Cursor's
 * createPlan body, or a Codex reply marked plan-ready. */
export function latestPlanText(messages: readonly AgentMessage[]): string | null {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.kind === "tool") {
      if (message.toolKind !== "switch_mode" && !isCursorPlan(message)) continue;
      const plan = readPlan(message.rawInput);
      if (plan) return plan;
    } else if (message.kind === "text" && message.role === "agent" && !message.parentToolId &&
      message.codexPlanReady && !message.retracted && message.text.trim()) {
      return message.text;
    }
  }
  return null;
}

export function planAttachment(sourceChatId: string, text: string): LiveTextAttachmentInput {
  return { sourceKey: `plan:${sourceChatId}`, name: "plan.md", text };
}

/** Read another chat and return its latest plan, or null when it has none. */
export async function loadLatestPlan(
  chatId: string,
  load: (chatId: string) => Promise<{ messages: AgentMessage[] }> = loadFullTranscript,
): Promise<string | null> {
  return latestPlanText((await load(chatId)).messages);
}

export interface ImplementPlanDeps {
  /** Publish the destination, seeded with `draft`, in one store transition. */
  publishChat(chat: ChatThread, draft: string): void;
  /** Send the destination's seeded draft once its composer is ready. */
  send(chatId: string): void;
  deliver?: typeof deliverTextAttachmentToChat;
  addChild?: typeof addChildSession;
  childDeps?: Partial<AddChildSessionDeps>;
}

/** Start a fresh chat that implements `planText`. Local sessions get a child
 * session with the parent's context; cloud chats and side chats, which cannot
 * parent one, get a plain new chat in the same workspace. Either way plan.md
 * is attached and the seeded prompt is sent. `parent` must already carry the
 * mode to implement in, not Plan. */
export function implementPlanInNewChat(
  parent: ChatThread,
  planText: string,
  deps: ImplementPlanDeps,
): ChatThread | null {
  const { deliver = deliverTextAttachmentToChat, addChild = addChildSession } = deps;
  // canAddChildSession is a type guard; keep `parent` un-narrowed below.
  const childSession: boolean = canAddChildSession(parent);
  if (childSession) {
    return addChild(parent, {
      ...deps.childDeps,
      publishChat: chat => deps.publishChat(chat, IMPLEMENT_PLAN_PROMPT),
      approvedPlan: { text: planText, send: deps.send },
    });
  }
  if (parent.kind === "terminal" || parent.archived || !parent.folder) return null;
  const chat = createForkedChat(parent);
  deps.publishChat(chat, IMPLEMENT_PLAN_PROMPT);
  deliver(chat.id, planAttachment(parent.id, planText));
  deps.send(chat.id);
  return chat;
}
