import type { AgentMessage, AgentTextMessage } from "@zeros/protocol/agent-messages";
export type LocalQueuedPrompt = AgentTextMessage & { localBackgroundRestart?: true };

export interface QueuedPromptDispatch {
  bubbleId: string;
  localBackgroundOverride: boolean;
}

export function takeQueuedPromptDispatch(
  dispatches: Map<string, QueuedPromptDispatch>,
  chatId: string,
): QueuedPromptDispatch | undefined {
  const dispatch = dispatches.get(chatId);
  dispatches.delete(chatId);
  return dispatch;
}

export function restoreDeferredLocalPrompt(input: {
  messages: AgentMessage[];
  bubble: AgentTextMessage;
  editable: boolean;
  execution: string;
  currentExecution?: string | null;
  backgroundActive: boolean;
  backgroundReleasedAfterDispatch: boolean;
}): { messages: AgentMessage[]; restartExecution?: string } {
  const restartExecution = input.execution === input.currentExecution &&
    (input.backgroundActive || !input.backgroundReleasedAfterDispatch)
    ? input.execution : undefined;
  const queued: LocalQueuedPrompt = {
    ...input.bubble, queued: true, queuedEditable: input.editable,
    queuedPresentation: undefined, queuedDelivery: undefined,
    localBackgroundRestart: restartExecution ? true : undefined,
  };
  const index = input.messages.findIndex(message => message.id === queued.id);
  const messages = [...input.messages];
  if (index < 0) messages.push(queued);
  else messages[index] = queued;
  return { messages, restartExecution };
}
