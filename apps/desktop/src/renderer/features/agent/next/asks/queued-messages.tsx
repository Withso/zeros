import { QueuedMessagesCard, type QueuedMessagesCardProps } from "../../queued-messages-card";

/** The messages that wait in the new agent chat. Today's until the new one is here. */
export function NextQueuedMessages(props: QueuedMessagesCardProps) {
  return <QueuedMessagesCard {...props} />;
}
