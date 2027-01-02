import { NextQueuedMessages } from "./next/asks/queued-messages";
import { QueuedMessagesCard as CardToday } from "./queued-messages-card";
import { twoSides } from "./two-sides";

/** The messages that wait. ChatBox draws them between its places, so they stand apart from chat-places.tsx. */
export const QueuedMessagesCard = twoSides(CardToday, NextQueuedMessages);
