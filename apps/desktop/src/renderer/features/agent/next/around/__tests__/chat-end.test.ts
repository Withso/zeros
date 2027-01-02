// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatTurnsProps } from "../../../chat-turns";
import { FrameHost, FrameProvider } from "../../look";
import { ChatEnd, ChatNotLoaded } from "../chat-end";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const ends: (() => void)[] = [];
afterEach(() => { for (const end of ends.splice(0)) end(); vi.useRealTimers(); });
function draw(node: ReactNode, box = true) {
  const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
  act(() => root.render(createElement(FrameProvider, null, box ? createElement(FrameHost, null, createElement("textarea")) : null, createElement("main", null, node))));
  ends.push(() => { act(() => root.unmount()); host.remove(); });
  return { frame: () => host.querySelector("[data-in-frame]:not(.hidden)"), chat: () => host.querySelector("main")! };
}
const press = (within: Element | null, label: string) => act(async () => { [...within!.querySelectorAll("button")].find((each) => each.textContent === label)!.click(); });

describe("a chat that didn't load", () => {
  it("counts down while it tries again by itself, and then has a button", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const retry = vi.fn(async () => {}), { chat } = draw(createElement(ChatNotLoaded, { error: "Chat history isn’t available yet.", retryAt: 1_015_000, retry }));
    expect(chat().textContent).toBe("Chat not loaded Again in 15s");
    act(() => { vi.advanceTimersByTime(14_000); });
    expect(chat().textContent).toBe("Chat not loaded Again in 1s");
    act(() => { vi.advanceTimersByTime(1_000); });
    expect(chat().textContent).toBe("Chat not loadedTry again");
    await press(chat(), "Try again");
    expect(retry).toHaveBeenCalledOnce();
  });
  it("says that nothing was deleted when it can't be read", () => {
    expect(draw(createElement(ChatNotLoaded, { error: "This chat’s saved history is unreadable. Its data has been retained.", retry: async () => {} })).chat().textContent).toBe("Chat can’t be read Nothing was deletedTry again");
  });
});

describe("a Stop that didn't work", () => {
  const end = (session: object, more: object = {}) => createElement(ChatEnd, { chatId: "c1", chat: null, session, interactive: true, transcriptReadOnly: false, readOnly: false, surfaceActive: true, preparation: null, ...more } as unknown as ChatTurnsProps);
  const folder = "cloud://org/3f0e7c1a-0000-4000-8000-000000000001/3f0e7c1a-0000-4000-8000-000000000002";
  it.each(["unconfirmed", "failed"])("still counts as running: %s", async (state) => {
    const cancel = vi.fn(async () => { throw new Error("offline"); }), { frame } = draw(end({ cwd: folder, cloudStop: { state }, cancel }));
    expect(frame()?.textContent).toBe("Still runningStop again");
    await press(frame(), "Stop again");
    expect(cancel).toHaveBeenCalledOnce();
    expect(frame()?.textContent).toContain("Still running");
  });
  it("says so in the chat where there is no box, and nothing while Stop is on its way", () => {
    expect(draw(end({ cwd: folder, cloudStop: { state: "failed" } }, { interactive: false }), false).chat().textContent).toBe("Still running");
    expect(draw(end({ cwd: folder, cloudStop: { state: "pending" } })).frame()).toBeNull();
  });
});
