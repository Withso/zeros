import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentMessage } from "@zeros/protocol/agent-messages";
import { RemoteSavedChats, savedMessages, savedPage } from "../remote-saved-chats";

const said = (id: string, text = id, more: object = {}): AgentMessage => ({ id, kind: "text", role: "agent", text, createdAt: 1, ...more });

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it("keeps the interruption with its prompt in a text-only offline copy", () => {
  const page = savedPage([said("a", "go", { role: "user", turnSummary: { remoteInterruption: "restart-saved" } }), said("b")]);
  expect(savedMessages(page)).toMatchObject([
    { id: "a", text: "go", turnSummary: { remoteInterruption: "restart-saved" } },
    { id: "b", text: "b" },
  ]);
});

it("keeps a Send Now prompt in its interrupted reply in an offline copy", () => {
  const rows = savedMessages(savedPage([
    said("a", "go", { role: "user", turnSummary: { remoteInterruption: "restart" } }), said("b"),
    said("c", "also this", { role: "user", steeredTurnId: "a" }), said("d"),
  ]));
  expect(rows).toMatchObject([{ turnSummary: { remoteInterruption: "restart" } }, { id: "b" }, { steeredTurnId: "a" }, { id: "d" }]);
});

it("never puts an older interruption behind another reply whose opening is missing", () => {
  const prompt = said("a", "go", { role: "user", turnSummary: { remoteInterruption: "restart" } });
  const rows = savedMessages(savedPage([prompt, said("b"), said("c", "", { role: "user", attachments: [{ name: "file" }] }), said("d")]));
  expect(rows?.[0]).not.toHaveProperty("turnSummary");
  const long = savedMessages(savedPage([prompt, ...Array.from({ length: 101 }, (_, n) => said(String(n)))]));
  expect(long?.some(row => "turnSummary" in row)).toBe(false);
});

it("keeps the newest of what was said, within a page", () => {
  const many = Array.from({ length: 130 }, (_, index) => said(`m${index}`));
  expect(savedPage(many)).toMatchObject({ messages: { length: 100 }, before: "0", shown: { 0: { msgId: "m30" } } });
  const page = savedPage([said("a"), said("waiting", "later", { queued: true }), { ...said("t"), kind: "thought" } as unknown as AgentMessage, said("b", "x".repeat(31_999) + "🙂")]);
  expect(page.shown.map(row => row.msgId)).toEqual(["a", "b"]);
  expect(page.messages[1]!.text).toBe("x".repeat(31_999) + "…");
  expect(page.before).toBeNull();
  const wide = savedPage(Array.from({ length: 60 }, (_, index) => said(`m${index}`, "字".repeat(20_000))));
  expect(JSON.stringify(wide).length * 3).toBeLessThan(1_600_000);
  expect(new TextEncoder().encode(JSON.stringify(wide)).byteLength).toBeLessThan(520_000);
  expect(savedMessages(wide)!.at(-1)).toMatchObject({ id: "m59", kind: "text", role: "agent", createdAt: 1 });
});

it("saves the first state at once and then only the newest, one at a time", async () => {
  const pages: string[] = [];
  let finish!: (ok: boolean) => void;
  const chats = new RemoteSavedChats((_key, page) => new Promise(resolve => { pages.push(page.shown.at(-1)!.msgId); finish = resolve; }));
  const last = [said("c")];
  chats.keep("k", [said("a")]);
  chats.keep("k", [said("b")]);
  chats.keep("k", last);
  expect(pages).toEqual(["a"]);
  finish(true);
  await vi.advanceTimersByTimeAsync(1_999);
  expect(pages).toEqual(["a"]);
  await vi.advanceTimersByTimeAsync(1);
  expect(pages).toEqual(["a", "c"]);
  finish(true);
  await vi.advanceTimersByTimeAsync(2_000);
  chats.keep("k", last);
  expect(pages).toHaveLength(2);
});

it("tries what failed again when it is read again, and saves nothing that was forgotten", async () => {
  const save = vi.fn(async () => false);
  const chats = new RemoteSavedChats(save), messages = [said("a")];
  chats.keep("remote:h:w:k", messages);
  await vi.advanceTimersByTimeAsync(2_000);
  chats.keep("remote:h:w:k", messages);
  expect(save).toHaveBeenCalledTimes(2);
  chats.keep("remote:h:w:k", [said("b")]);
  chats.forget("remote:h:w:");
  await vi.advanceTimersByTimeAsync(10_000);
  expect(save).toHaveBeenCalledTimes(2);
});
