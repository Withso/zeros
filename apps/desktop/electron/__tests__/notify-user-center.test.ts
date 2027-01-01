import { describe, expect, it, vi } from "vitest";
import { NotifyUserCenter, type NotifyUserArrival } from "../notify-user/center";

const arrival: NotifyUserArrival = { notificationId: "0f0e0d0c-0b0a-4908-8706-050403020100", workspaceId: "11111111-1111-4111-8111-111111111111",
  chatId: "chat-1", workspaceName: "demo", kind: "review" };
function fixture(focused = false) {
  let now = 1_000_000;
  const shown: Array<{ workspaceName: string; body: string; target: unknown }> = [], marked: string[] = [];
  const center = new NotifyUserCenter({ now: () => now, focused: () => focused, show: (target, workspaceName, body) => { shown.push({ target, workspaceName, body }); },
    attention: a => { marked.push(a.notificationId); } });
  return { center, shown, marked, advance: (ms: number) => { now += ms; }, setFocused: (value: boolean) => { focused = value; }, now: () => now };
}

describe("NotifyUserCenter", () => {
  it("shows one fixed notification for both paths and keeps the exact target", () => {
    const f = fixture();
    expect(f.center.receive("app", arrival)).toBe(true);
    expect(f.center.receive("device", { ...arrival, createdAt: f.now() })).toBe(false);
    expect(f.shown).toHaveLength(1);
    expect(f.shown[0]).toEqual({ workspaceName: "demo", body: "Ready for review", target: { workspaceId: arrival.workspaceId, chatId: "chat-1" } });
    expect(f.marked).toEqual([]); // the app path already marked it
  });

  it("marks the chat unread for a device arrival, and shows nothing while that chat is on screen in a focused window", () => {
    const f = fixture(true);
    f.center.setChatsInView([`${arrival.workspaceId}/chat-1`]);
    expect(f.center.receive("device", { ...arrival, createdAt: f.now() })).toBe(true);
    expect(f.marked).toEqual([arrival.notificationId]);
    expect(f.shown).toHaveLength(0);
    // The same chat behind an unfocused window, or another chat, notifies.
    f.setFocused(false);
    f.center.receive("device", { ...arrival, notificationId: "1f0e0d0c-0b0a-4908-8706-050403020100", createdAt: f.now() });
    f.setFocused(true);
    f.center.receive("app", { ...arrival, notificationId: "2f0e0d0c-0b0a-4908-8706-050403020100", chatId: "chat-2" });
    expect(f.shown).toHaveLength(2);
  });

  it("drops a device event older than ten minutes, and forgets ids after their lifetime", () => {
    const f = fixture();
    expect(f.center.receive("device", { ...arrival, createdAt: f.now() - 600_001 })).toBe(false);
    expect(f.shown).toHaveLength(0);
    f.center.receive("app", arrival);
    f.advance(600_000);
    expect(f.center.receive("app", arrival)).toBe(true);
    expect(f.shown).toHaveLength(2);
  });

  it("puts a named chat's title before the fixed copy, and leaves an untitled one out", () => {
    const f = fixture();
    f.center.receive("app", { ...arrival, chatTitle: "Fix login" });
    f.center.receive("app", { ...arrival, notificationId: "3f0e0d0c-0b0a-4908-8706-050403020100", chatTitle: "Untitled" });
    f.center.receive("app", { ...arrival, notificationId: "4f0e0d0c-0b0a-4908-8706-050403020100", chatTitle: `${"x".repeat(100)}\nmore` });
    expect(f.shown.map(row => row.body)).toEqual(["Fix login · Ready for review", "Ready for review", `${"x".repeat(79)}… · Ready for review`]);
  });

  it("uses fixed question copy for blocked requests", () => {
    const f = fixture();
    f.center.receive("app", { ...arrival, kind: "blocked" });
    expect(f.shown[0]!.body).toBe("Has a question");
  });
});

it("a brief visit never counts, and unrelated view changes never restart a continuous visit", () => {
  vi.useFakeTimers();
  try {
    const dismiss = vi.fn();
    const center = new NotifyUserCenter({ now: Date.now, focused: () => true, show: vi.fn(), attention: vi.fn(), dismiss });
    center.setChatsInView(["a", "b"]);
    vi.advanceTimersByTime(400);
    center.setChatsInView(["b"]);
    center.setChatsInView(["a", "b"]);
    vi.advanceTimersByTime(100);
    expect(dismiss.mock.calls).toEqual([["b"]]);
    vi.advanceTimersByTime(399);
    expect(dismiss).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    center.setChatsInView(["a", "b"]);
    vi.advanceTimersByTime(500);
    expect(dismiss.mock.calls).toEqual([["b"], ["a"]]);
  } finally { vi.useRealTimers(); }
});
