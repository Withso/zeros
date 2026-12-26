import { describe, expect, it, vi } from "vitest";

import { FIND_PAGES_PER_SEARCH, FindHistory, type FindHistoryHost } from "../find/find-history";
import type { AgentMessage } from "../use-agent-session";

const PAGE = 10;
const text = (index: number) => ({ id: `m${index}`, kind: "text", role: "agent", text: `row ${index}`, createdAt: index }) as AgentMessage;

/** A chat of `total` messages with only the newest page loaded. */
function chat(total: number, { cached = null as object | null, start = 0 } = {}) {
  const state = { oldest: total - PAGE, source: 1, busy: false, reads: [] as string[], published: [] as string[][], failing: false };
  const host: FindHistoryHost<object> = {
    loaded: () => ({ oldestId: `m${state.oldest}`, source: state.source }),
    read: async (before) => {
      state.reads.push(before);
      await Promise.resolve();
      if (state.failing) return null;
      const end = Number(before.slice(1)), from = Math.max(start, end - PAGE);
      return { messages: Array.from({ length: Math.max(0, end - from) }, (_, index) => text(from + index)), cached };
    },
    busy: () => state.busy,
    publish: (messages) => {
      state.published.push(messages.map(({ id }) => id));
      state.oldest = Number(messages[0].id.slice(1));
    },
  };
  const history = new FindHistory(host);
  const find = (index: number, isWanted = () => true) => {
    const onLoad = vi.fn();
    return history.through({ holds: (page) => page.some(({ id }) => id === `m${index}`), isWanted, onLoad })
      .then((outcome) => ({ outcome, loads: onLoad.mock.calls.length }));
  };
  return { state, history, find };
}

describe("a chat's older messages, for find", () => {
  it("loads through the nearest page with a match, and nothing before", async () => {
    const { state, find } = chat(100);
    expect(await find(65)).toEqual({ outcome: "found", loads: 1 });
    expect(state.published).toEqual([Array.from({ length: 30 }, (_, index) => `m${60 + index}`)]);
  });

  it("loads nothing for a word that is nowhere, and does not read it all again for the next", async () => {
    const { state, history, find } = chat(100);
    expect(history.isComplete()).toBe(false);
    expect(await find(-1)).toEqual({ outcome: "none", loads: 0 });
    expect(history.isComplete()).toBe(true);
    const reads = state.reads.length;
    expect((await find(5)).outcome).toBe("found");
    expect(state.reads).toHaveLength(reads);
    expect(state.published.flat()).toHaveLength(90);
  });

  it("goes past short pages, which are no sign of the start", async () => {
    const { state, history } = chat(100);
    const host = { ...(history as unknown as { host: FindHistoryHost<object> }).host };
    const short = new FindHistory({ ...host, read: async (before) => {
      const page = await host.read(before);
      return page && { ...page, messages: page.messages.slice(-5) };
    } });
    expect(await short.through({ holds: (page) => page.some(({ id }) => id === "m2"), isWanted: () => true, onLoad: () => {} })).toBe("found");
    expect(state.oldest).toBeLessThanOrEqual(2);
  });

  it("stops after its share of pages and goes on from there", async () => {
    const { state, find } = chat(PAGE * (FIND_PAGES_PER_SEARCH + 5));
    expect((await find(0)).outcome).toBe("paused");
    expect(state.reads).toHaveLength(FIND_PAGES_PER_SEARCH);
    expect((await find(0)).outcome).toBe("found");
    expect(new Set(state.reads).size).toBe(state.reads.length);
  });

  it("does not take the end of this Mac's copy for the start of the chat", async () => {
    const { history, find } = chat(100, { cached: {}, start: 40 });
    expect((await find(5)).outcome).toBe("failed");
    expect(history.isComplete()).toBe(false);
  });

  it("tries a failed read again on the next step", async () => {
    const { state, find } = chat(100);
    state.failing = true;
    expect((await find(65)).outcome).toBe("failed");
    state.failing = false;
    expect((await find(65)).outcome).toBe("found");
  });

  it("keeps what it read while the person scrolls up", async () => {
    const { state, find } = chat(100);
    await find(-1);
    const reads = state.reads.length;
    state.oldest = 75;
    expect((await find(5)).outcome).toBe("found");
    expect(state.reads).toHaveLength(reads);
    expect(state.published[0].at(-1)).toBe("m74");
  });

  it("starts over once the chat reads from somewhere else or dropped its oldest messages", async () => {
    for (const change of ["source", "oldest"] as const) {
      const { state, history, find } = chat(100);
      await find(-1);
      state[change] += change === "source" ? 1 : 5;
      expect(history.isComplete()).toBe(false);
      expect((await find(5)).outcome).toBe("found");
      expect(state.published[0].at(-1)).toBe(`m${change === "source" ? 89 : 94}`);
    }
  });

  it("drops a page that arrives after the chat changed, and reads it again", async () => {
    const { state, find } = chat(100);
    const search = find(85);
    state.source = 2;
    expect((await search).outcome).toBe("found");
    expect(state.reads).toEqual(["m90", "m90"]);
  });

  it("waits for a page that scrolling asked for, and stops waiting when no one wants it", async () => {
    vi.useFakeTimers();
    try {
      const { state, find } = chat(100);
      state.busy = true;
      let wanted = true;
      const search = find(85, () => wanted);
      await vi.advanceTimersByTimeAsync(500);
      expect(state.published).toEqual([]);
      state.busy = false;
      await vi.advanceTimersByTimeAsync(100);
      expect((await search).outcome).toBe("found");
      state.busy = true;
      const unwanted = find(65, () => wanted);
      await vi.advanceTimersByTimeAsync(100);
      wanted = false;
      await vi.advanceTimersByTimeAsync(100);
      expect((await unwanted).outcome).toBe("failed");
      expect(state.published).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
