import { expect, it } from "vitest";
import { subscriptionChatId } from "../../../harnesses/subscription-chat-id";
import { createMemoryLocalQueueJournal, restoredLocalQueue } from "../local-queue-journal";
import { groupMessagesIntoTurns } from "../turn-grouping";

it.each([
  ["claude", "queue=claude", "Follow up with new settings", "Still not signed in"],
  ["codex", "queue=codex&cloud-wait", "Edited while waiting", "Please continue with the original request"],
])("keeps the saved %s queue out of the sign-in transcript", async (provider, query, waiting, second) => {
  const journal = createMemoryLocalQueueJournal();
  const queue = subscriptionChatId(provider, new URLSearchParams(query));
  await journal.write(queue, [{ bubbleId: "waiting", text: waiting, createdAt: 1 }]);

  const chat = subscriptionChatId(provider, new URLSearchParams());
  const messages = ["Original message", second].map((text, i) => ({
    id: String(i), kind: "text" as const, role: "user" as const, text, createdAt: i + 2,
  }));
  const { bubbles } = restoredLocalQueue(chat, (await journal.read(chat)).entries, new Set(messages.map(m => m.id)));
  const turns = groupMessagesIntoTurns([...messages, ...bubbles]);
  expect(turns.map(turn => turn.userPrompt?.text)).toEqual(["Original message", second]);

  const reopened = subscriptionChatId(provider, new URLSearchParams(`queue=${provider}`));
  expect((await journal.read(reopened)).entries.map(entry => entry.text)).toEqual([waiting]);
});
