// ──────────────────────────────────────────────────────────
// MessageView — the single dispatch component
// ──────────────────────────────────────────────────────────
//
// Replaces the old inline MessageView that lived in agent-chat.
// Looks up the renderer for `message` in the registry and
// passes the shared `ctx`.
//
// Memoized at the dispatcher level so a parent render during streaming only
// re-renders the message whose content changed, not its siblings.
//
// ──────────────────────────────────────────────────────────

import { Component, memo, useCallback, useMemo, useSyncExternalStore, type ReactNode } from "react";
import { observeLiveAgentText, observeLiveToolOutput } from "../local-live-text";
import type { AgentMessage } from "../use-agent-session";
import type { RendererContext, RendererRegistry } from "./types";
import { defaultRegistry, resolveRenderer } from "./registry";
import { UnknownMessage } from "./unknown-message";
import { localCommandCall } from "./workspace-tool-presentation";
import { useNextChat } from "../next/next-chat";
import { nextRegistry } from "../next/chat/next-registry";

interface MessageViewProps {
  message: AgentMessage;
  ctx: RendererContext;
  registry?: RendererRegistry;
}

const noSubscription = () => () => {};

type BoundaryProps = Pick<MessageViewProps, "message" | "ctx"> & { children: ReactNode };
type BoundaryState = { message: AgentMessage; failed: boolean };

class MessageRowBoundary extends Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = { message: this.props.message, failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  static getDerivedStateFromProps({ message }: BoundaryProps, state: BoundaryState) {
    return state.message === message ? null : { message, failed: false };
  }

  render() {
    const { message, ctx, children } = this.props;
    if (!this.state.failed) return children;
    return <UnknownMessage ctx={ctx} message={
      message.kind === "unknown" ? message : {
        kind: "unknown", id: message.id, createdAt: message.createdAt, rawPayload: message,
      }
    } />;
  }
}

function MessageRow({
  message: suppliedMessage,
  ctx,
  registry: given,
}: MessageViewProps) {
  const next = useNextChat();
  const registry = given ?? (next ? nextRegistry() : defaultRegistry);
  const source = ctx.attachmentImagesActive !== false && ctx.isStreaming &&
    ((ctx.lastMessageId === suppliedMessage.id && suppliedMessage.kind === "text" &&
      (suppliedMessage.role === "agent" || suppliedMessage.role === "thought")) ||
     (suppliedMessage.kind === "tool" && suppliedMessage.toolKind === "execute" &&
      suppliedMessage.status === "in_progress" && typeof suppliedMessage.rawOutput === "string"))
    ? ctx.liveTextSource : undefined;
  const observation = useMemo(() => {
    if (!source) return undefined;
    if (suppliedMessage.kind === "tool") return observeLiveToolOutput(source, suppliedMessage);
    if (suppliedMessage.kind === "text") return observeLiveAgentText(source, suppliedMessage);
    return undefined;
  }, [source, suppliedMessage]);
  const fallback = useMemo(() => ({ message: suppliedMessage, pending: false }), [suppliedMessage]);
  const read = useCallback(() => observation?.getSnapshot() ?? fallback, [observation, fallback]);
  const snapshot = useSyncExternalStore(observation?.subscribe ?? noSubscription, read, read);
  const message = snapshot.message;
  const { Component } = resolveRenderer(message, registry);
  return <Component message={message} ctx={ctx} />;
}

/** What every row reads of its context. Images and native artwork belong to the
 * visible conversation/host: retained tool rows must receive deactivation even
 * if their events did not change, so hidden transcripts release decoded
 * screenshots. */
export const sameContext = (prev: RendererContext, next: RendererContext): boolean =>
  prev.attachmentImagesActive === next.attachmentImagesActive &&
  prev.openChild === next.openChild &&
  prev.transcriptReadOnly === next.transcriptReadOnly &&
  prev.offline === next.offline &&
  prev.attachmentCwd === next.attachmentCwd &&
  prev.runsCommands === next.runsCommands &&
  prev.chatId === next.chatId &&
  prev.liveTextSource === next.liveTextSource &&
  prev.openSideChat === next.openSideChat &&
  prev.implementPlanInNewChat === next.implementPlanInNewChat;

export const MessageView = memo(
  function MessageView(props: MessageViewProps) {
    return <MessageRowBoundary message={props.message} ctx={props.ctx}>
      <MessageRow {...props} />
    </MessageRowBoundary>;
  },
  // Re-render only when the message itself or its slice of ctx changed.
  (prev, next) => {
    if (prev.message !== next.message) return false;
    if (prev.registry !== next.registry) return false;
    if (!sameContext(prev.ctx, next.ctx)) return false;
    if (prev.ctx.liveTextSource && prev.ctx.isStreaming !== next.ctx.isStreaming) return false;
    // Agent text shows its hover actions only once its turn stops streaming.
    if (prev.message.kind === "text" && prev.message.role === "agent" && prev.ctx.isStreaming !== next.ctx.isStreaming) return false;
    if (prev.message.kind === "text" && (prev.message.role === "agent" || prev.message.role === "thought")) {
      const wasStreaming = prev.ctx.isStreaming && prev.ctx.lastMessageId === prev.message.id;
      const isStreaming = next.ctx.isStreaming && next.ctx.lastMessageId === next.message.id;
      if (wasStreaming !== isStreaming) return false;
    }
    if (prev.message.kind === "tool") {
      const id = prev.message.toolCallId;
      // A command's row says when its turn stopped under it.
      if (prev.ctx.isStreaming !== next.ctx.isStreaming && localCommandCall(prev.message)) return false;
      // Re-render when this card's inline permission cluster
      // appears or disappears. Match the toolCallId against pendingPermission
      // on both sides.
      const prevMatched =
        prev.ctx.pendingPermission?.request.toolCall.toolCallId === id;
      const nextMatched =
        next.ctx.pendingPermission?.request.toolCall.toolCallId === id;
      if (prevMatched !== nextMatched) return false;
      // Permission request object identity changes ≈ a new permission
      // arrived for the same toolCallId (rare). Bail and re-render.
      if (
        nextMatched &&
        prev.ctx.pendingPermission !== next.ctx.pendingPermission
      ) {
        return false;
      }
      // SubagentCard reads ctx.subagentChildren.get(id)
      // to render its nested transcript. New child events arriving while
      // the subagent is in flight need to re-render the card. Compare
      // the bucket arrays by reference; subagentChildren is rebuilt
      // only when session.messages changes, so reference equality is safe.
      if (
        prev.ctx.subagentChildren.get(id) !== next.ctx.subagentChildren.get(id)
      ) {
        return false;
      }
      return true;
    }
    return true;
  },
);
