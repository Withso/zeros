import { beforeEach, expect, it } from "vitest";
import { LocalTranscriptCache, type LocalTranscriptWindow } from "../local-transcript-cache";
import type { LocalTranscriptStore } from "../../platform/local-transcript-store";
import type { AgentMessage, AgentTextMessage } from "../../features/agent/use-agent-session";

// A Local restart painted the sidebar about 90 ms before the transcript: the
// cached window came from an IndexedDB read. The active chat's window is kept
// in synchronous storage at quit so the first render paints it; it is the
// same presentation-only copy the disk holds, used once.
const values = new Map<string, string>();
beforeEach(() => {
  values.clear();
  (globalThis as Record<string, unknown>).localStorage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, String(value)),
    removeItem: (key: string) => void values.delete(key),
    clear: () => values.clear(),
  };
});

const emptyStore = (): LocalTranscriptStore => ({
  readIndex: async () => [],
  read: async () => null,
  commit: async () => {},
});
const user = (id: string): AgentTextMessage => ({ id, kind: "text", role: "user", text: `ask ${id}`, createdAt: 1 });
const agent = (id: string, text = id): AgentMessage => ({ id, kind: "text", role: "agent", text, createdAt: 1 });
const win = (messages: AgentMessage[]): LocalTranscriptWindow => ({ messages, leadingPrompt: null });
const launch = () => new LocalTranscriptCache({ store: emptyStore(), schedule: () => () => {} });

it("paints the active chat from the quit snapshot on the next launch's first peek, once", () => {
  const before = launch();
  before.remember("chat-1", "/repo/ws", win([user("u1"), agent("a1")]));
  before.remember("chat-2", "/repo/ws", win([user("u2")]));
  before.saveBootSnapshot("chat-1");

  const next = launch();
  expect(next.peek("chat-2")).toBeNull();
  expect(next.peek("chat-1")?.messages.map((message) => message.id)).toEqual(["u1", "a1"]);
  // Single use: a crash after this launch falls back to the disk copy.
  expect(launch().peek("chat-1")).toBeNull();
});

it("keeps no snapshot for a cloud chat, a window that does not fit, or a forgotten chat", () => {
  const cache = launch();
  cache.remember("chat-big", "/repo/ws", win([user("u"), ...Array.from({ length: 150 }, (_, index) => agent(`a${index}`, "x".repeat(3 * 1024)))]));
  cache.saveBootSnapshot("chat-big");
  expect(launch().peek("chat-big")).toBeNull();
  // At the bottom, the newest rows that fit paint first; older rows fill in above.
  cache.saveBootSnapshot("chat-big", { allowTail: true });
  const tail = launch().peek("chat-big")?.messages ?? [];
  expect(tail.length).toBeGreaterThan(0);
  expect(tail.length).toBeLessThan(151);
  expect(tail.at(-1)?.id).toBe("a149");

  cache.saveBootSnapshot("cloud:11111111-1111-4111-8111-111111111111:22222222-2222-4222-8222-222222222222:chat");
  expect(values.size).toBe(0);

  cache.remember("chat-1", "/repo/ws", win([user("u1")]));
  cache.saveBootSnapshot("chat-1");
  const next = launch();
  next.forget("chat-1");
  expect(next.peek("chat-1")).toBeNull();
});
