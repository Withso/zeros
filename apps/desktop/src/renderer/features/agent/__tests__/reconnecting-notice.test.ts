// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentMessage, AgentToolMessage } from "../use-agent-session";
import { settledLoaderLine } from "../working-group";
import { RECONNECT_GRACE_MS, RECONNECT_STALE_MS, ReconnectingNoticeRow, reconnectPhase } from "../reconnecting-notice";

// Regression (B15): a provider retry notice ("Reconnecting agent") flashed for a sub-second retry, and lingered for
// minutes as the live tail while the agent kept working (Tester 2, 22:19:07–22:28:37), because nothing newer had reached
// this Mac's transcript.
const notice = (id = "retry-1"): AgentMessage => ({ kind: "error_notice", id, code: "api_retry", severity: "warning",
  recoverable: true, message: "Temporary connection problem — retrying automatically…", createdAt: 1 }) as AgentMessage;

describe("reconnectPhase", () => {
  it("waits out a short retry, shows a real one, then lets it go", () => {
    expect(reconnectPhase(1_000, 1_000)).toBe("grace");
    expect(reconnectPhase(1_000, 1_000 + RECONNECT_GRACE_MS - 1)).toBe("grace");
    expect(reconnectPhase(1_000, 1_000 + RECONNECT_GRACE_MS)).toBe("shown");
    expect(reconnectPhase(1_000, 1_000 + RECONNECT_STALE_MS - 1)).toBe("shown");
    expect(reconnectPhase(1_000, 1_000 + RECONNECT_STALE_MS)).toBe("stale");
  });
});

describe("the loader line's reconnecting status", () => {
  const status = { kind: "status" as const, event: notice() };
  it("shows only while the reconnect is current", () => {
    expect(settledLoaderLine(status, { heldLong: false, pendingCall: null, reconnect: "shown" })).toBe(status);
    expect(settledLoaderLine(status, { heldLong: false, pendingCall: null, reconnect: "grace" })).toEqual({ kind: "timer" });
    expect(settledLoaderLine(status, { heldLong: false, pendingCall: null, reconnect: "stale" })).toEqual({ kind: "timer" });
  });
  it("leaves other subjects alone", () => {
    const call: AgentToolMessage = { kind: "tool", id: "t", toolCallId: "t", title: "Grep", toolKind: "search", status: "in_progress",
      rawInput: {}, createdAt: 1, updatedAt: 1 };
    const usage = { kind: "status" as const, event: { ...notice("usage"), code: "claude-rate-limit:five_hour" } as AgentMessage };
    expect(settledLoaderLine({ kind: "tool", event: call }, { heldLong: false, pendingCall: null, reconnect: "grace" })).toEqual({ kind: "tool", event: call });
    expect(settledLoaderLine(usage, { heldLong: false, pendingCall: null, reconnect: "grace" })).toBe(usage);
  });
});

describe("ReconnectingNoticeRow", () => {
  let root: Root | null = null, host: HTMLElement;
  beforeEach(() => { vi.useFakeTimers(); host = document.body.appendChild(document.createElement("div")); });
  afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; vi.useRealTimers(); });
  const render = (id: string) => act(() => {
    root ??= createRoot(host);
    root.render(createElement(ReconnectingNoticeRow, { message: notice(id), settled: createElement("span", null, "settled record") }));
  });

  it("appears after the grace period and settles once the reconnect is old", async () => {
    render("retry-a");
    expect(host.textContent).toBe("");
    await act(async () => { await vi.advanceTimersByTimeAsync(RECONNECT_GRACE_MS); });
    expect(host.querySelector('[role="status"]')?.textContent).toContain("Reconnecting agent");
    await act(async () => { await vi.advanceTimersByTimeAsync(RECONNECT_STALE_MS - RECONNECT_GRACE_MS); });
    expect(host.textContent).toBe("settled record");
  });

  it("keeps a notice's first sighting across a remount", async () => {
    render("retry-b");
    await act(async () => { await vi.advanceTimersByTimeAsync(RECONNECT_GRACE_MS); });
    act(() => root?.unmount()); root = null;
    render("retry-b");
    expect(host.querySelector('[role="status"]')?.textContent).toContain("Reconnecting agent");
  });
});
