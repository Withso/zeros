import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  FrameLeaveAsks,
  LEAVE_PASS_MS,
  TAB_CLOSE_WAIT_MS,
  parseFrameLeaveReport,
  type FrameLeaveReport,
} from "../browser/frame-leave-asks";

const A = "zeros-browser-a";
const B = "zeros-browser-b";
const link: FrameLeaveReport = { kind: "link", url: "https://b.example/next", active: true };

function setup() {
  const present = new Set([A, B]);
  const frozen = new Set<string>();
  const onAsk = vi.fn();
  const onSettled = vi.fn();
  const asks = new FrameLeaveAsks({
    present: (name) => present.has(name),
    ping: (name) =>
      frozen.has(name) ? new Promise<boolean>(() => undefined) : Promise.resolve(present.has(name)),
    onAsk,
    onSettled,
  });
  return { asks, present, frozen, onAsk, onSettled };
}
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("a toolbar action the page holds back", () => {
  it("asks in the tab the person used, with the action to repeat", async () => {
    const { asks, onAsk } = setup();
    asks.started(A, { action: "navigate", url: "https://a.example/other" });
    expect(asks.asked()).toBe(false);
    await settle();
    expect(onAsk.mock.calls).toEqual([[A, { action: "navigate", url: "https://a.example/other" }]]);
  });

  it("shows nothing when the page didn't ask", async () => {
    const { asks, onAsk } = setup();
    asks.started(A, { action: "reload" });
    asks.navigationStarted(A);
    await settle();
    expect(onAsk).not.toHaveBeenCalled();
  });

  it("isn't blamed for another tab's question", async () => {
    const { asks, onAsk } = setup();
    asks.started(A, { action: "reload" });
    // B's page asks while A is on its way out; A's navigation starts before its page answers main.
    asks.asked();
    asks.navigationStarted(A);
    await settle();
    expect(onAsk).not.toHaveBeenCalled();
  });

  it("forgets an action that led nowhere, so a later question elsewhere can't revive it", async () => {
    const { asks, onAsk } = setup();
    asks.started(A, { action: "back" });
    await vi.advanceTimersByTimeAsync(6_000);
    asks.asked();
    await settle();
    expect(onAsk).not.toHaveBeenCalled();
    asks.started(A, { action: "back" });
    asks.movedInPage(A);
    asks.asked();
    await settle();
    expect(onAsk).not.toHaveBeenCalled();
  });

  it("doesn't ask twice when the page reports the same question", async () => {
    const { asks, onAsk } = setup();
    asks.started(A, { action: "navigate", url: "https://a.example/other" });
    asks.asked();
    asks.reported(A, link);
    await settle();
    asks.reported(A, link);
    expect(onAsk).toHaveBeenCalledTimes(1);
  });

  it("ends the card once the page goes", async () => {
    const { asks, onSettled } = setup();
    asks.started(A, { action: "reload" });
    asks.asked();
    await settle();
    asks.navigationStarted(B);
    expect(onSettled).not.toHaveBeenCalled();
    asks.navigationStarted(A);
    expect(onSettled.mock.calls).toEqual([[A]]);
  });
});

describe("Leave", () => {
  it("lets the page go once, and a later action asks again", async () => {
    const { asks, onAsk } = setup();
    const left = asks.leaving(A);
    expect(asks.asked()).toBe(true);
    asks.navigationStarted(A);
    expect(await left).toBe(true);

    asks.started(A, { action: "reload" });
    expect(asks.asked()).toBe(false);
    await settle();
    expect(onAsk).toHaveBeenCalledTimes(1);
  });

  it("isn't answered with the card again by the page that is leaving", async () => {
    const { asks, onAsk } = setup();
    asks.asked();
    asks.reported(A, link);
    void asks.leaving(A);
    asks.asked();
    asks.reported(A, link);
    asks.navigationStarted(A);
    asks.reported(A, link);
    await settle();
    expect(onAsk).toHaveBeenCalledTimes(1);
  });

  it("lets only one page go", () => {
    const { asks } = setup();
    void asks.leaving(A);
    expect(asks.asked()).toBe(true);
    expect(asks.asked()).toBe(false);
  });

  it("ends by itself after a few seconds and says the page is still there", async () => {
    const { asks } = setup();
    const left = asks.leaving(A);
    await vi.advanceTimersByTimeAsync(LEAVE_PASS_MS);
    expect(await left).toBe(false);
    expect(asks.asked()).toBe(false);
  });

  it("ends with its tab", () => {
    const { asks, present } = setup();
    void asks.leaving(A);
    present.delete(A);
    expect(asks.asked()).toBe(false);
  });

  it("never lets another tab the person is using go silently", async () => {
    const { asks, onAsk } = setup();
    void asks.leaving(A);
    asks.started(B, { action: "reload" });
    expect(asks.asked()).toBe(false);
    await settle();
    expect(onAsk.mock.calls).toEqual([[B, { action: "reload" }]]);
  });

  it("hands out a held form once, so a double click can't send it twice", () => {
    const { asks } = setup();
    asks.asked();
    asks.reported(A, { kind: "form", url: "https://a.example/save", active: true }, "again-1");
    expect(asks.takeForm(B)).toBeNull();
    expect(asks.takeForm(A)).toBe("again-1");
    expect(asks.takeForm(A)).toBeNull();
  });
});

describe("a page that leaves by itself", () => {
  it("asks for a link, its own reload, a step through its history and a form", () => {
    const { asks, onAsk } = setup();
    const say = (report: FrameLeaveReport) => {
      asks.asked();
      asks.reported(B, report, "again");
    };
    say(link);
    say({ kind: "reload", active: true });
    say({ kind: "history", active: true, back: true, forward: false });
    say({ kind: "form", url: "https://b.example/save", active: true });
    expect(onAsk.mock.calls.map(([name, ask]) => [name, ask.action, ask.url])).toEqual([
      [B, "navigate", "https://b.example/next"],
      [B, "reload", undefined],
      [B, "history", undefined],
      [B, "form", "https://b.example/save"],
    ]);
    // Which way it went is not known here, only which ways there are.
    expect(onAsk.mock.calls[2]![1]).toEqual({ action: "history", back: true, forward: false, fromPage: true });
  });

  it("needs a fresh click or key press, so Stay ends it", () => {
    const { asks, onAsk } = setup();
    asks.asked();
    asks.reported(B, { ...link, active: false });
    expect(onAsk).not.toHaveBeenCalled();
  });

  it("can't ask without the browser's own question, or long after it", async () => {
    const { asks, onAsk } = setup();
    asks.reported(B, link);
    asks.asked();
    await vi.advanceTimersByTimeAsync(3_000);
    asks.reported(B, link);
    expect(onAsk).not.toHaveBeenCalled();
  });

  it("can't claim a question that already has its tab", async () => {
    const { asks, onAsk } = setup();
    asks.started(A, { action: "reload" });
    asks.asked();
    await settle();
    asks.reported(B, link);
    expect(onAsk.mock.calls).toEqual([[A, { action: "reload" }]]);
  });

  it("can't flood its tab", () => {
    const { asks, onAsk } = setup();
    for (let i = 0; i < 50; i += 1) {
      asks.asked();
      asks.reported(B, link);
    }
    expect(onAsk.mock.calls.length).toBeLessThanOrEqual(5);
  });
});

describe("closing a tab", () => {
  it("closes when the page goes, isn't there, or doesn't answer", async () => {
    const { asks, present, frozen } = setup();
    const going = asks.closing(A);
    asks.navigationStarted(A);
    expect(await going).toBe(true);

    frozen.add(A);
    const stuck = asks.closing(A);
    asks.asked();
    await vi.advanceTimersByTimeAsync(TAB_CLOSE_WAIT_MS);
    expect(await stuck).toBe(true);

    present.delete(B);
    expect(await asks.closing(B)).toBe(true);
  });

  it("keeps the tab and asks when the page wants to stay", async () => {
    const { asks, onAsk } = setup();
    const answer = asks.closing(A);
    asks.asked();
    expect(await answer).toBe(false);
    expect(onAsk.mock.calls).toEqual([[A, { action: "close" }]]);
  });

  it("answers every waiting close and Leave when the window goes", async () => {
    const { asks } = setup();
    const closing = asks.closing(A), leaving = asks.leaving(B);
    asks.dispose();
    expect(await closing).toBe(true);
    expect(await leaving).toBe(false);
  });
});

describe("what a page reports", () => {
  it("is limited to its own web addresses and fixed words", () => {
    expect(parseFrameLeaveReport({ kind: "link", url: "https://a.example/x", active: true })).toEqual({
      kind: "link", url: "https://a.example/x", active: true,
    });
    expect(parseFrameLeaveReport({ kind: "history", active: 1, back: "yes", forward: true })).toEqual({
      kind: "history", active: false, back: false, forward: true,
    });
    for (const bad of [
      null, undefined, "link", {}, { kind: "close", active: true },
      { kind: "link", active: true },
      { kind: "link", url: "javascript:alert(1)", active: true },
      { kind: "form", url: "file:///etc/hosts", active: true },
      { kind: "link", url: `https://a.example/${"x".repeat(9_000)}`, active: true },
    ]) expect(parseFrameLeaveReport(bad)).toBeNull();
    // Never credentials in an address.
    expect(parseFrameLeaveReport({ kind: "link", url: "https://me:pw@a.example/", active: true })?.url)
      .toBe("https://a.example/");
  });
});
