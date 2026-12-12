// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const { listChatPrompts } = vi.hoisted(() => ({ listChatPrompts: vi.fn() }));
vi.mock("../agent-history-client", () => ({ listChatPrompts }));

import { invalidateChatPromptIndex, mergePromptIndex, useChatPromptIndex } from "../chat-prompt-index";
import { CheckpointRail, type Checkpoint } from "../checkpoint-rail";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
// jsdom has no CSS.escape; the rail's ids here need no escaping.
if (!globalThis.CSS?.escape) Object.assign(globalThis, { CSS: { escape: (value: string) => value } });
const entry = (msgId: string, text = msgId) => ({ msgId, text, createdAt: 1 });
const loaded = (...ids: string[]): Checkpoint[] => ids.map((id) => ({ id, text: id }));

describe("mergePromptIndex", () => {
  const index = [entry("u1"), entry("u2"), entry("u3"), entry("u4")];

  it("lists the index's older prompts as unloaded before the loaded ones", () => {
    expect(mergePromptIndex(index, loaded("u3", "u4", "u5"))).toEqual([
      { id: "u1", text: "u1", unloaded: true },
      { id: "u2", text: "u2", unloaded: true },
      ...loaded("u3", "u4", "u5"),
    ]);
  });

  it("returns the loaded list itself when the index adds nothing or cannot place the window", () => {
    const fully = loaded("u1", "u2");
    expect(mergePromptIndex(index, fully)).toBe(fully);
    const unplaced = loaded("edited", "u5");
    expect(mergePromptIndex(index, unplaced)).toBe(unplaced);
    const none: Checkpoint[] = [];
    expect(mergePromptIndex(index, none)).toBe(none);
    expect(mergePromptIndex(undefined, unplaced)).toBe(unplaced);
  });

  it("never lists a loaded prompt twice", () => {
    expect(mergePromptIndex([entry("u1"), entry("u3"), entry("u2")], loaded("u2", "u3")).map((c) => c.id))
      .toEqual(["u1", "u2", "u3"]);
  });
});

describe("useChatPromptIndex", () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;
  afterEach(() => {
    act(() => root?.unmount());
    host?.remove();
    root = null;
    host = null;
    listChatPrompts.mockReset();
  });

  function mount(chatId: string) {
    const seen: Array<readonly unknown[] | undefined> = [];
    function Probe({ enabled, first }: { enabled: boolean; first?: string }) {
      seen.push(useChatPromptIndex(chatId, enabled, first));
      return null;
    }
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    const render = async (enabled: boolean, first?: string) => {
      await act(async () => root!.render(createElement(Probe, { enabled, first })));
    };
    return { seen, render };
  }

  it("reads once a chat has older history, and re-reads only when the window's first prompt is missing", async () => {
    listChatPrompts.mockResolvedValueOnce([entry("u1"), entry("u2")]);
    const probe = mount("chat-a");
    await probe.render(false, "u2");
    expect(listChatPrompts).not.toHaveBeenCalled();
    await probe.render(true, "u2");
    expect(listChatPrompts).toHaveBeenCalledExactlyOnceWith("chat-a");
    expect(probe.seen.at(-1)).toEqual([entry("u1"), entry("u2")]);
    await probe.render(true, "u1");
    expect(listChatPrompts).toHaveBeenCalledTimes(1);

    listChatPrompts.mockResolvedValueOnce([entry("u1"), entry("u2"), entry("u3")]);
    await probe.render(true, "u3");
    expect(listChatPrompts).toHaveBeenCalledTimes(2);
    expect(probe.seen.at(-1)).toHaveLength(3);
    await probe.render(true, "missing");
    await probe.render(true, "missing");
    expect(listChatPrompts).toHaveBeenCalledTimes(3);
  });

  it("re-reads an invalidated index and keeps the last one while it does", async () => {
    listChatPrompts.mockResolvedValueOnce([entry("u1"), entry("u2")]);
    const probe = mount("chat-b");
    await probe.render(true, "u2");
    let resolve!: (value: unknown) => void;
    listChatPrompts.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
    await act(async () => invalidateChatPromptIndex("chat-b"));
    expect(listChatPrompts).toHaveBeenCalledTimes(2);
    expect(probe.seen.at(-1)).toEqual([entry("u1"), entry("u2")]);
    await act(async () => resolve([entry("u2")]));
    expect(probe.seen.at(-1)).toEqual([entry("u2")]);
  });

  it("leaves the rail on loaded prompts when the read fails", async () => {
    listChatPrompts.mockRejectedValueOnce(new Error("offline"));
    const probe = mount("chat-c");
    await probe.render(true, "u2");
    expect(probe.seen.at(-1)).toBeUndefined();
  });
});

describe("CheckpointRail with indexed prompts", () => {
  it("asks for an unloaded prompt's history instead of scrolling, and scrolls to a loaded one", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const scrollEl = document.createElement("div");
    const turn = document.createElement("div");
    turn.dataset.checkpointId = "u2";
    scrollEl.append(turn);
    document.body.append(scrollEl);
    const scrollTo = vi.fn();
    scrollEl.scrollTo = scrollTo as typeof scrollEl.scrollTo;
    const onLoadCheckpoint = vi.fn();
    const jumpRef = { current: null as ((id: string) => void) | null };
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(CheckpointRail, {
        scrollEl, bottomSpacerPx: 0, onBottomSpacerChange: () => {}, onLoadCheckpoint, jumpRef,
        checkpoints: [{ id: "u1", text: "first prompt", unloaded: true }, { id: "u2", text: "second prompt" }],
      })));
      const ticks = [...host.querySelectorAll<HTMLButtonElement>("nav button")];
      expect(ticks.map((tick) => tick.getAttribute("aria-label"))).toEqual(["Jump to: first prompt", "Jump to: second prompt"]);
      await act(async () => ticks[0].click());
      expect(onLoadCheckpoint).toHaveBeenCalledExactlyOnceWith("u1");
      expect(scrollTo).not.toHaveBeenCalled();
      expect(ticks[0].getAttribute("aria-current")).toBe("true");
      await act(async () => ticks[1].click());
      expect(onLoadCheckpoint).toHaveBeenCalledTimes(1);
      expect(scrollTo).toHaveBeenCalled();
      expect(jumpRef.current).toBeTypeOf("function");
    } finally {
      act(() => root.unmount());
      host.remove();
      scrollEl.remove();
    }
  });
});
