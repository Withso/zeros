import type { Action, ChatThread } from "../../state/store";
import { newChatId } from "../../state/chat-id";
import type { DispatcherCreatePayload } from "./dispatcher-composer";
import { defaultPlanPermission } from "../../features/agent/new-chat-defaults";

/** The cloud Create composer hides mode controls, so the Settings "Start in
 * plan mode" switch decides whether the new cloud chat starts in Plan. */
export function cloudDispatcherPayload(
  payload: DispatcherCreatePayload,
  folder: string,
): DispatcherCreatePayload {
  const plan = defaultPlanPermission(payload.selection.agentId, folder);
  return plan
    ? { ...payload, permissionMode: plan.permissionMode, lastModeId: plan.lastModeId ?? null }
    : payload;
}

/** Publish the selected chat configuration and its destination together. The
 * draft must exist before the chat mounts; AgentChat consumes the send intent
 * once its session is ready, and a held prompt stays an unsent draft. Direct folder chats have no checkout to wait for. */
export function createDispatcherChat({
  dispatch,
  repoRoot,
  folder,
  payload,
  validationPending = false,
  open = true,
}: {
  dispatch: (action: Action) => void;
  repoRoot: string;
  folder: string;
  payload: DispatcherCreatePayload;
  validationPending?: boolean;
  /** False: add the chat beside whatever the person is viewing now; it sends once opened. */
  open?: boolean;
}): string {
  const chatId = newChatId(folder);
  const chat: ChatThread = {
    id: chatId,
    folder,
    agentId: payload.selection.agentId,
    agentName: payload.selection.agentName,
    model: payload.selection.model,
    effort: payload.effort,
    permissionMode: payload.permissionMode,
    // Carry the EXACT native mode the user picked so bind restores it
    // losslessly (e.g. Claude "Accept Edits" doesn't collapse to "Auto").
    ...(payload.lastModeId ? { lastModeId: payload.lastModeId } : {}),
    ...(payload.fast ? { fast: true } : {}),
    ...(payload.speed ? { speed: payload.speed } : {}),
    ...(payload.additionalDirectories.length > 0
      ? { additionalDirectories: payload.additionalDirectories }
      : {}),
    title: "Untitled",
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  if (payload.serialized) {
    dispatch({
      type: "SET_CHAT_DRAFT",
      chatId,
      draft: {
        text: payload.serialized.displayText,
        attachments: payload.serialized.attachments,
        json: payload.serialized.json,
      },
    });
  }
  if (open) {
    dispatch({
      type: "ADD_CHAT",
      chat,
      recordWorkspaceActivity: true,
      openWorkspace: {
        repoRoot,
        validationPending,
      },
    });
  } else {
    dispatch({ type: "MERGE_CHATS", chats: [chat] });
  }
  if (payload.serialized && !payload.holdPrompt) {
    dispatch({ type: "REQUEST_AUTO_SEND", chatId });
  }

  return chatId;
}
