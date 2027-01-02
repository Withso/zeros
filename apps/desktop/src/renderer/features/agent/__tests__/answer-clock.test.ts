// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RequestPermissionRequest } from "../../../platform/bridge/agent-events";
import { ActivityScope } from "../../../shared/ui/loading/activity-scope";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import { PermissionCard } from "../permission-card";

const MINUTE = 60_000;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.useFakeTimers({ now: 1_800_000_000_000 });
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.useRealTimers(); vi.unstubAllGlobals();
});

const asks = (id: string) => ({ sessionId: "chat", toolCall: { toolCallId: id, kind: "execute", title: id, rawInput: { command: id } }, options: [],
  expiresAt: Date.now() + 15 * MINUTE }) as unknown as RequestPermissionRequest;
/** The card as the chat mounts it: one for every request that follows. */
const show = (request: RequestPermissionRequest, shown = true) => act(() => root.render(createElement(ActivityScope.Provider, { value: shown },
  createElement(TooltipProvider, null, createElement(PermissionCard, { request, expiryStops: true, onRespond() {} })))));
const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
const time = () => document.querySelector("[role=timer]")?.textContent ?? null;

it("starts over for the request that waited behind another", () => {
  const first = asks("first");
  show(first);
  wait(12 * MINUTE);
  expect(time()).toBe("Stops in 3:00");
  const second = asks("second");
  show(second);
  expect(time()).toBeNull();
  wait(10 * MINUTE);
  expect(time()).toBe("Stops in 5:00");
  wait(65_000);
  expect(time()).toBe("Stops in 3:55");
});

it("rests while the chat is hidden, and is right when it shows again", () => {
  const request = asks("only");
  show(request);
  wait(12 * MINUTE);
  const before = time();
  show(request, false);
  expect(vi.getTimerCount()).toBe(0);
  wait(MINUTE);
  expect(time()).toBe(before);
  show(request);
  expect(time()).toBe("Stops in 2:00");
  wait(1_000);
  expect(time()).toBe("Stops in 1:59");
});

it("ends with the time", () => {
  show(asks("only"));
  wait(15 * MINUTE);
  expect(time()).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});
