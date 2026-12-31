// @vitest-environment jsdom
// A cloud message the running workspace has not begun: the live line says it waits on the cloud computer once the wait
// is long, instead of a working timer. The clock runs only while the line is visible in a foreground window.

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const activity = vi.hoisted(() => ({ foreground: true, listeners: new Map<Element, (active: boolean) => void>() }));
vi.mock("dompurify", () => ({
  default: { addHook: vi.fn(), sanitize: (value: string) => value },
}));
// The shared visibility watch, driven by hand: jsdom has no layout or window focus.
vi.mock("@/renderer/shared/lib/element-activity", () => ({
  documentIsForeground: () => activity.foreground,
  observeForeground: () => () => {},
  observeElementActivity: (element: Element, changed: (active: boolean) => void) => {
    activity.listeners.set(element, changed); changed(activity.foreground);
    return () => { if (activity.listeners.get(element) === changed) activity.listeners.delete(element); };
  },
}));

import { setInstallProgress, waitForInstall } from "../agent-install-progress";
import { TurnEventList } from "../turn-event-list";
import { CLOUD_COMPUTER_WAIT_MS } from "../cloud-prompt-presentation";
import { LOADER_TICK_DWELL_MS } from "@/renderer/shared/ui/loading/loader-ticker";
import type { RendererContext } from "../renderers";

const ctx = {
  isStreaming: true, lastMessageId: null, activeTurnStartedAt: 1, editBaselines: new Map(), respondToQuestion: () => {},
  pendingPermission: null, pendingQuestionToolCallIds: new Set(), respondToPermission: () => {}, retrySafetyReview: async () => {},
  recordPolicy: () => {}, chatId: null, setMode: null, subagentChildren: new Map(), editAndResubmit: () => {},
} as unknown as RendererContext;

let host: HTMLDivElement, root: Root;
const render = (cloudWaitingSince?: number) => act(async () => root.render(createElement(TurnEventList, {
  events: [], isActive: true, isStreaming: true, activityStartedAt: cloudWaitingSince ?? 1, ctx, cloudWaitingSince, surfaceActive: true,
})));
// The spinner's accessible name changes at once; the visible line hands over after its dwell.
const waiting = () => host.querySelector('[aria-label="Waiting for cloud computer"]') !== null;
const shown = () => host.textContent?.includes("Waiting for cloud computer") ?? false;
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const setForeground = (value: boolean) => act(async () => {
  activity.foreground = value;
  for (const changed of [...activity.listeners.values()]) changed(value);
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
  vi.setSystemTime(1_000_000);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  // jsdom has no Web Animations: the line's motion finishes at once.
  Element.prototype.animate = () => ({ cancel() {}, finish() {}, onfinish: null, finished: Promise.resolve() }) as unknown as Animation;
  Element.prototype.getAnimations = () => [];
  activity.foreground = true; activity.listeners.clear();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount()); host.remove();
  vi.useRealTimers(); vi.unstubAllGlobals();
});

it("names the wait for the cloud computer at the threshold, and announces it instead of the agent working", async () => {
  const sentAt = Date.now();
  await render(sentAt);
  expect(waiting()).toBe(false);
  expect(host.innerHTML).toContain("Agent working");
  await advance(CLOUD_COMPUTER_WAIT_MS - 1);
  expect(waiting()).toBe(false);
  await advance(1);
  expect(waiting()).toBe(true);
  expect(host.innerHTML).not.toContain("Agent working");
  await advance(LOADER_TICK_DWELL_MS);
  expect(shown()).toBe(true);
});

it("runs no clock while hidden, and recomputes from the send time on reveal", async () => {
  const sentAt = Date.now();
  await render(sentAt);
  await advance(10_000);
  await setForeground(false);
  await advance(CLOUD_COMPUTER_WAIT_MS);
  expect(waiting()).toBe(false);
  await setForeground(true);
  expect(waiting()).toBe(true);
});

it("clears at once when the worker begins the message", async () => {
  await render(Date.now() - CLOUD_COMPUTER_WAIT_MS);
  expect(waiting()).toBe(true);
  await render(undefined);
  expect(waiting()).toBe(false);
  expect(host.innerHTML).toContain("Agent working");
  await advance(CLOUD_COMPUTER_WAIT_MS);
  expect(waiting()).toBe(false);
});

it("answers from each message's own send time when the waiting message changes", async () => {
  await render(Date.now() - CLOUD_COMPUTER_WAIT_MS);
  expect(waiting()).toBe(true);
  // The next message was sent just now: it is not yet a long wait, and becomes one on its own clock.
  const next = Date.now();
  await render(next);
  expect(waiting()).toBe(false);
  await advance(CLOUD_COMPUTER_WAIT_MS - 1);
  expect(waiting()).toBe(false);
  await advance(1);
  expect(waiting()).toBe(true);
  // And back to an older message already past the threshold: due at once.
  await render(next - 5_000);
  expect(waiting()).toBe(true);
});

it("gives only waiting chats the live download count, replacing the timer through installation", async () => {
  const done = waitForInstall("first", "opencode");
  setInstallProgress("opencode", 60);
  const joined = waitForInstall("second", "opencode");
  const show = (chatId: string) => act(async () => root.render(createElement(TurnEventList, {
    events: [], isActive: true, isStreaming: true, activityStartedAt: 1, ctx: { ...ctx, chatId }, surfaceActive: true,
  })));
  try {
    for (const id of ["first", "second"]) {
      await show(id);
      expect(host.textContent).toContain("Downloading OpenCode… 60%");
    }
    await act(async () => setInstallProgress("opencode", 72));
    expect(host.textContent).toContain("Downloading OpenCode… 72%");
    await act(async () => setInstallProgress("opencode", "installing"));
    expect(host.textContent).toContain("Installing OpenCode…");
    expect(host.textContent).not.toContain("%");
    await show("unrelated");
    await advance(LOADER_TICK_DWELL_MS);
    expect(host.textContent).not.toContain("OpenCode");
  } finally { await act(async () => { done(); joined(); setInstallProgress("opencode", null); }); }
});
