import { expect, it, vi } from "vitest";
import { createRunningChatAdoption } from "../adopt-running-chats";

type Chat = { id: string; agentId: string | null; archived?: boolean };
function window(...known: Chat[]) {
  const chats = new Map(known.map(chat => [chat.id, chat])), attached = new Set<string>(), retries: (() => void)[] = [];
  const adopt = vi.fn(async (chat: Chat) => { attached.add(chat.id); return true; });
  const adoption = createRunningChatAdoption<Chat>({ attached: id => attached.has(id), chat: id => chats.get(id) ?? null, adopt, later: retry => { retries.push(retry); } });
  return { attached, retries, adopt, adoption, learn: (chat: Chat) => { chats.set(chat.id, chat); adoption.chatsChanged(); } };
}
const tick = () => new Promise(resolve => setTimeout(resolve));

it("attaches once to a chat that works, and not to one that has its session here", async () => {
  const w = window({ id: "a", agentId: "codex" }, { id: "b", agentId: "codex" });
  w.attached.add("b");
  for (const id of ["a", "b", "a"]) w.adoption.turn(id, "codex", "e", "running");
  await tick();
  expect(w.adopt.mock.calls.map(([chat]) => chat.id)).toEqual(["a"]);
});

it("waits for a chat that this window doesn't know yet, and lets go of one whose turn is over by then", async () => {
  const w = window();
  w.adoption.turn("a", "codex", "e1", "running");
  w.adoption.turn("b", "codex", "e2", "running");
  w.adoption.turn("b", "codex", "e2", "completed");
  w.adoption.chatsChanged();
  expect(w.adopt).not.toHaveBeenCalled();
  w.learn({ id: "b", agentId: "codex" });
  w.learn({ id: "a", agentId: "codex" });
  await tick();
  expect(w.adopt.mock.calls.map(([chat]) => chat.id)).toEqual(["a"]);
});

it("leaves an archived chat alone, and one that has another agent here", async () => {
  const w = window({ id: "a", agentId: "codex", archived: true }, { id: "b", agentId: "claude" });
  for (const id of ["a", "b"]) w.adoption.turn(id, "codex", "e", "running");
  await tick();
  expect(w.adopt).not.toHaveBeenCalled();
});

it("tries again while a window is still getting ready, five times at most and never for a turn that is over", async () => {
  const w = window({ id: "a", agentId: "codex" }), refuse = async () => { throw Error("Agent settings are still connecting."); };
  w.adopt.mockImplementation(refuse);
  w.adoption.turn("a", "codex", "e", "running");
  for (let round = 0; round < 8; round++) { await tick(); w.retries.shift()?.(); }
  expect(w.adopt).toHaveBeenCalledTimes(5);
  w.adoption.turn("a", "codex", "e2", "running");
  await tick();
  w.adoption.turn("a", "codex", "e2", "failed");
  w.retries.shift()!();
  await tick();
  expect(w.adopt).toHaveBeenCalledTimes(6);
});
