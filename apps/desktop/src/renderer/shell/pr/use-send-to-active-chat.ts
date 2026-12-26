// ──────────────────────────────────────────────────────────
// useSendToActiveChat — fire a prompt at the active chat from anywhere
// ──────────────────────────────────────────────────────────
//
// The header "Create PR" button and the PR status island both need to drop a
// prompt into the chat the user is currently looking at, without being mounted
// inside a chat view. Prepare the chat just as the composer does: hydrate its
// history and bind its selected agent before calling the provider sender.
// The provider can recover an existing slot, but cannot start an unbound one.
//
// `text` is what the agent receives; `displayText` + `bubbleAttachments` +
// `segments` + `autoAction` shape the user bubble (so "Create a PR" shows as
// a tidy auto-sent label + icon while the agent gets the full brief).
// ──────────────────────────────────────────────────────────

import { useCallback } from "react";
import { legacyProviderBinding } from "@zeros/protocol/identities";

import { useOptionalAgentSessions } from "../../features/agent/sessions-hooks";
import { envForChat } from "../../features/agent/model-catalog";
import type { AutoActionKind } from "../../features/agent/auto-action";
import { capturePrActionDraft } from "../../features/agent/pr-action-draft";
import { cloudQueuedPrompt } from "../../features/agent/cloud-queued-prompt";
import type { ComposerAttachment } from "../../features/agent/composer-attachments";
import { prepareDesignFrameAttachments } from "../../features/agent/design-frame-attachment";
import { encodeAttachments, type EncodedAttachments } from "../../features/agent/encode-attachments";
import { toMessageSegments } from "../../features/agent/composer-editor/serialize";
import { sendToRemoteChat } from "../../features/remote-hosts/send-to-remote-chat";
import { isRemoteDestinationValue } from "../../state/remote-destination";
import { useBridge } from "../../platform/bridge/use-bridge";
import { WorkspaceRuntimeClient } from "../../platform/bridge/workspace-runtime-client";
import { isCloudWorkspace, parseCloudWorkspaceKey } from "../../platform/bridge/cloud-workspace-key";
import { useCloudWorkspaceAccountAccess } from "../../features/team/cloud-workspace-account-access";
import type {
  AgentTextMessageAttachment,
  MessageContentSegment,
} from "../../features/agent/use-agent-session";
import {
  recordWorkspaceActivity,
  useActiveChatId,
  useWorkspaceStore,
} from "../../state/store";
import { aboutRepository, chatFolderFor, repositoryFolderOf } from "../../state/workspace-repositories";
import { folderIsWithinRoot } from "../../state/workspace-resolution";
import { toast } from "../../shared/ui/primitives/elements";

export interface SendToActiveChatArgs {
  /** Wire text — what the agent receives. */
  text: string;
  /** Bubble text — defaults to `text` when omitted. */
  displayText?: string;
  bubbleAttachments?: AgentTextMessageAttachment[];
  segments?: MessageContentSegment[];
  /** Auto-sent action kind (PR island / Create PR buttons). Renders the
   *  bubble with the "sent by Zeros" treatment — icon + blue bubble,
   *  copy-only. Typed as the canonical union so producers can't stamp a kind
   *  the icon registry doesn't know. See AgentTextMessage.autoAction. */
  autoAction?: AutoActionKind;
  /** Called when the accepted send finishes or fails. Action surfaces use it
   *  to retain their synchronous single-flight claim for the whole turn. On
   *  another computer the message is only accepted then: its turn gates the
   *  controls by itself. */
  onSettled?: () => void;
}

export function useSendToActiveChat(
  workspacePath: string,
  /** Background workspace controls pin their own chat instead of the selected one. */
  targetChatId?: string | null,
): (args: SendToActiveChatArgs) => boolean {
  // Capture the click's chat across PR preflight awaits. Reading the global
  // active id when those finish would redirect the action after navigation.
  const activeChatId = useActiveChatId();
  const chatId = targetChatId === undefined ? activeChatId : targetChatId;
  const sendToChat = useSendToChat(workspacePath);
  return useCallback(
    (args: SendToActiveChatArgs) => sendToChat(chatId, args),
    [chatId, sendToChat],
  );
}

/** Send to one exact chat in this workspace, for actions that open a chat of
 * their own (Design's "Ask agent to sync") as well as the active one. */
export function useSendToChat(
  workspacePath: string,
): (chatId: string | null, args: SendToActiveChatArgs) => boolean {
  const maybeSessions = useOptionalAgentSessions();
  const bridge = useBridge();
  const cloudComputerV2 = useCloudWorkspaceAccountAccess(parseCloudWorkspaceKey(workspacePath)?.organizationId);
  const chatFolder = chatFolderFor(workspacePath);

  return useCallback(
    (
      activeChatId: string | null,
      {
        text: request,
        displayText: label,
        bubbleAttachments,
        segments,
        autoAction,
        onSettled,
      }: SendToActiveChatArgs,
    ) => {
      const repository = repositoryFolderOf(workspacePath), text = aboutRepository(workspacePath, request);
      const displayText = repository && label ? `${label} in ${repository}` : label;
      const targetChat = (preparing = false) => {
        const chat = useWorkspaceStore
          .getState()
          .chats.find((chat) => chat.id === activeChatId);
        if (
          !chat ||
          chat.archived ||
          !folderIsWithinRoot(chat.folder, chatFolder)
        ) {
          throw new Error("Open or start a chat in this workspace first.");
        }
        if (chat.kind === "terminal") {
          throw new Error("Open an agent chat to send this action.");
        }
        if (!chat.agentId) {
          throw new Error("Choose an agent for this chat first.");
        }
        const connectionStatus = bridge instanceof WorkspaceRuntimeClient
          ? bridge.statusForWorkspace(chat.folder)
          : bridge?.status;
        if (connectionStatus !== "connected" && !(preparing && cloudComputerV2 && isCloudWorkspace(chat.folder))) {
          throw new Error(
            "The engine is reconnecting. Try again once connected.",
          );
        }
        return { ...chat, agentId: chat.agentId };
      };
      const reportError = (error: unknown) => {
        toast.error("Couldn't send to agent", {
          description: error instanceof Error ? error.message : String(error),
        });
      };
      if (isRemoteDestinationValue(workspacePath)) {
        void sendToRemoteChat(activeChatId, workspacePath, text, chatId => void maybeSessions?.hydrateChat(chatId).catch(() => {}))
          .catch(reportError).finally(() => onSettled?.());
        return true;
      }
      const sessions = maybeSessions;
      if (!sessions) {
        reportError(new Error("Agent chats are unavailable here."));
        return false;
      }
      let draft: ReturnType<typeof capturePrActionDraft>;
      let clickFolder: string;
      try {
        const chat = targetChat(true);
        clickFolder = chat.folder;
        draft = capturePrActionDraft(chat, autoAction);
      } catch (error) {
        reportError(error);
        return false;
      }
      recordWorkspaceActivity(chatFolder);
      void (async () => {
        let chat = targetChat(true);
        const wakeIntent = cloudComputerV2 && isCloudWorkspace(chat.folder) ? { id: crypto.randomUUID() } : undefined;
        const preparation = sessions.prepareForSend(chat.id, ...(wakeIntent ? [wakeIntent] : []));
        if (preparation) await preparation;
        chat = targetChat();
        if (sessions.getSession(chat.id)?.transcriptState !== "resident") {
          await sessions.hydrateChat(chat.id);
          chat = targetChat();
          if (sessions.getSession(chat.id)?.transcriptState !== "resident") {
            throw new Error(
              "Couldn't load this chat. Try again once it reconnects.",
            );
          }
        }
        const slot = sessions.getSession(chat.id);
        if (slot?.agentId !== chat.agentId) {
          const options = {
            agentName: chat.agentName ?? chat.agentId,
            cwd: chat.folder,
            env: envForChat(chat, slot?.initialize),
          };
          const binding =
            (chat.providerBinding?.providerId === chat.agentId
              ? chat.providerBinding
              : undefined) ??
            (chat.sessionId
              ? legacyProviderBinding(chat.agentId, chat.sessionId)
              : undefined);
          // A cold existing conversation must re-adopt its provider thread,
          // including when only the engine still knows its resume identity.
          const adopted =
            binding || slot?.hasTranscript
              ? await sessions.loadIntoChat(
                  chat.id,
                  chat.agentId,
                  binding ?? null,
                  options,
                )
              : false;
          targetChat();
          if (!adopted)
            await sessions.ensureSession(chat.id, chat.agentId, options);
          const ready = sessions.getSession(chat.id);
          if (!ready?.sessionId || ready.agentId !== chat.agentId) {
            throw new Error(
              ready?.error ?? "Couldn't start this chat's agent. Try again.",
            );
          }
        }
        if (targetChat().agentId !== chat.agentId) {
          throw new Error(
            "This chat's agent changed. Try the action again.",
          );
        }
        const sendArgs: Parameters<typeof sessions.sendPrompt> = [
          chat.id,
          text,
          displayText,
          undefined,
          bubbleAttachments,
          segments,
          autoAction,
        ];
        if (wakeIntent) sendArgs[9] = wakeIntent;
        if (draft) {
          const { snapshot, consume, designFrame } = draft;
          let attachments = snapshot.attachments;
          let designAttachments: ComposerAttachment[] = [];
          let encoded: EncodedAttachments | undefined;
          if (!wakeIntent && (snapshot.attachments.length || designFrame) && draft.isCurrent()) {
            try {
              if (designFrame) {
                if (chat.folder !== clickFolder) throw new Error("This chat's workspace changed. Try the action again.");
                if (!bridge) throw new Error("The frame context connection is unavailable.");
                designAttachments = await prepareDesignFrameAttachments(bridge, designFrame);
                attachments = [...attachments, ...designAttachments];
              }
              if (draft.isCurrent()) {
                encoded = await encodeAttachments(attachments, {
                  cwd: chat.folder, chatId: chat.id, agentId: chat.agentId,
                  supportsImage: sessions.getSession(chat.id)?.initialize?.agentCapabilities?.promptCapabilities?.image !== false,
                });
              }
            } catch (error) {
              if (draft.isCurrent()) throw error;
            }
          }
          const ready = targetChat();
          if (ready.agentId !== chat.agentId) {
            throw new Error("This chat's agent changed. Try the action again.");
          }
          if (designFrame && ready.folder !== clickFolder) {
            throw new Error("This chat's workspace changed. Try the action again.");
          }
          // The composer can change while Local attachment I/O is in flight too.
          const attachmentsReady = wakeIntent || encoded || (!snapshot.attachments.length && !designFrame);
          if (attachmentsReady && draft.isCurrent()) {
            if (encoded?.skipped.length) {
              throw new Error(encoded.skipped.map(file => `${file.name}: ${file.reason}`).join("; "));
            }
            const forwardedText = snapshot.displayText.trim();
            sendArgs[1] = forwardedText ? `${text}\n\nUser's draft for this action:\n${forwardedText}` : text;
            sendArgs[2] = displayText ?? text;
            if (wakeIntent && snapshot.attachments.length) {
              const queued = cloudQueuedPrompt({
                cwd: chat.folder, chatId: chat.id, agentId: chat.agentId,
                text: sendArgs[1], displayText: sendArgs[2], snapshot,
              });
              sendArgs[4] = queued.bubbleAttachments;
              sendArgs[5] = queued.segments;
              sendArgs[8] = queued.cloudQueue;
            } else {
              sendArgs[3] = encoded?.blocks;
              sendArgs[4] = encoded?.bubbleAttachments;
              const frameSegments = designAttachments.map(({ id, name, mimeType, kind }) => ({
                type: "attachment" as const, attachmentId: id, name, mimeType, kind,
              }));
              sendArgs[5] = toMessageSegments([...snapshot.segments, ...frameSegments], attachments, encoded?.bubbleAttachmentById);
            }
            // The FIFO has only an acceptance callback. A durable outbox save can consume the draft sooner.
            sendArgs[7] = consume;
            if (wakeIntent) sendArgs[11] = consume;
          }
        }
        await sessions.sendPrompt(...sendArgs);
      })()
        .catch(reportError)
        .finally(() => onSettled?.());
      return true;
    },
    [maybeSessions, bridge, workspacePath, chatFolder, cloudComputerV2],
  );
}
