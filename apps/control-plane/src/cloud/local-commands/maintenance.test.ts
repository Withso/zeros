import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startLocalCommandMaintenance } from "./maintenance.js";
import { WORKER_SAFETY_POLL_MS } from "../../worker-scheduler.js";
import type { CloudLocalCommands } from "./requests.js";
import type { CloudLocalCommandSignals } from "./signals.js";
import { NOTIFICATION_DUE_AT, type CloudNotifyUser } from "../notify-user/store.js";

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(0); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it("keeps an empty device queue quiet for sixty seconds and still responds to a change", async () => {
  vi.spyOn(Math, "random").mockReturnValue(0);
  let notify = () => {}, due = false;
  const requests = { nextDue: vi.fn(async () => due ? 0 : null), sweep: vi.fn(async () => { due = false; return 0; }) };
  const signals = { start: vi.fn(async () => {}), subscribe: (listener: () => void) => { notify = listener; return () => {}; } };
  const stop = startLocalCommandMaintenance(requests as unknown as CloudLocalCommands, signals as unknown as CloudLocalCommandSignals);
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(requests.nextDue).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(59_999);
    expect(requests.nextDue).toHaveBeenCalledOnce();
    expect(requests.sweep).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(requests.nextDue).toHaveBeenCalledTimes(2);
    due = true; notify();
    await vi.advanceTimersByTimeAsync(0);
    expect(requests.sweep).toHaveBeenCalledOnce();
  } finally { await stop(); }
});

it("reads the next local command and notification deadline in one statement per idle tick", async () => {
  vi.spyOn(Math, "random").mockReturnValue(0);
  const requests = { nextDue: vi.fn(async () => null), sweep: vi.fn(async () => 0) };
  const notifications = { nextDue: vi.fn(async () => null), sweep: vi.fn(async () => 0) };
  const signals = { start: vi.fn(async () => {}), subscribe: () => () => {} };
  const stop = startLocalCommandMaintenance(requests as unknown as CloudLocalCommands, signals as unknown as CloudLocalCommandSignals,
    console, notifications as unknown as CloudNotifyUser);
  try {
    await vi.advanceTimersByTimeAsync(60_000);
    expect(requests.nextDue.mock.calls).toEqual([[[NOTIFICATION_DUE_AT]], [[NOTIFICATION_DUE_AT]]]);
    expect(notifications.nextDue).not.toHaveBeenCalled();
    expect(requests.sweep).not.toHaveBeenCalled();
    expect(notifications.sweep).not.toHaveBeenCalled();
  } finally { await stop(); }
});

it("with event scheduling, reads at rest only at the safety interval while LISTEN is up, and each minute once it is lost", async () => {
  vi.spyOn(Math, "random").mockReturnValue(0);
  let notify = () => {}, session = () => {}, healthy = true;
  const requests = { nextDue: vi.fn(async () => null), sweep: vi.fn(async () => 0) };
  const signals = { start: vi.fn(async () => {}), subscribe: (listener: () => void) => { notify = listener; return () => {}; },
    delivering: () => healthy, sessionChanged: (changed: () => void) => { session = changed; return () => {}; } };
  const stop = startLocalCommandMaintenance(requests as unknown as CloudLocalCommands, signals as unknown as CloudLocalCommandSignals,
    console, undefined, true);
  try {
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(WORKER_SAFETY_POLL_MS - 1);
    expect(requests.nextDue).toHaveBeenCalledOnce();
    notify(); await vi.advanceTimersByTimeAsync(0);
    expect(requests.nextDue).toHaveBeenCalledTimes(2);
    healthy = false; session(); await vi.advanceTimersByTimeAsync(0);
    expect(requests.nextDue).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(requests.nextDue).toHaveBeenCalledTimes(4);
  } finally { await stop(); }
});
