import { expect, it } from "vitest";
import type { AgentTextMessage } from "../agent-messages";
import { isConversationReplayPreamble, synthesizeReplayPrompt } from "../conversation-replay";

const chat = (count: number, length: number): AgentTextMessage[] => Array.from({ length: count }, (_, at) =>
  ({ id: `${at}`, kind: "text", role: at % 2 ? "agent" : "user", text: `turn ${at} ${"x".repeat(length)}`, createdAt: at }));
const kept = (text: string) => [...text.matchAll(/turn (\d+)/g)].map(match => Number(match[1]));

it("hands on the newest part of a long chat, in order, and says that older messages are missing", () => {
  const { text, truncated, messageCount } = synthesizeReplayPrompt(chat(40, 900)), turns = kept(text);
  expect(turns.at(-1)).toBe(39);
  expect(turns).toEqual(Array.from({ length: messageCount }, (_, at) => 40 - messageCount + at));
  expect([truncated, messageCount > 10, text.length < 17_000]).toEqual([true, true, true]);
  expect(text).toContain("Older messages omitted"); expect(isConversationReplayPreamble(text)).toBe(true);
});

it("keeps the newest after the agent's last summary, and all of a short chat", () => {
  const messages = chat(40, 900); messages[5] = { ...messages[5]!, text: "SUMMARY", summaryBoundary: true } as AgentTextMessage;
  const long = synthesizeReplayPrompt(messages);
  expect([long.text.includes("SUMMARY"), kept(long.text).at(-1)]).toEqual([true, 39]);
  const short = synthesizeReplayPrompt(chat(4, 10));
  expect([kept(short.text), short.truncated]).toEqual([[0, 1, 2, 3], false]);
});
