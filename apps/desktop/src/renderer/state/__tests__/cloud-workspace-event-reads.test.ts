import { afterEach, expect, it, vi } from "vitest";
import { cloudWorkspaceEventReads } from "../use-cloud-workspace-events";

const scope = { organizationId: "org", workspaceId: "ws" };
afterEach(() => vi.useRealTimers());

function reads() {
  const flights: Array<() => void> = [];
  const detail = vi.fn(() => new Promise<void>(resolve => flights.push(resolve)));
  const history = vi.fn();
  return { flights, detail, history, watch: cloudWorkspaceEventReads(scope, { detail, history }) };
}

// CLOUD_V2_TEAM_CHANGE_PARTS: a history-only change reads no detail.
it("reads only history, once per burst, for history parts", async () => {
  vi.useFakeTimers();
  const r = reads();
  for (let i = 0; i < 5; i++) r.watch.invalidate(["history"]);
  expect(r.history).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(300);
  expect(r.history).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(r.detail).not.toHaveBeenCalled();
  r.watch.stop();
});

it("reads detail at once for a detail part, single-flight with one trailing read", async () => {
  vi.useFakeTimers();
  const r = reads();
  r.watch.invalidate(["detail"]);
  expect(r.detail).toHaveBeenCalledTimes(1);
  for (let i = 0; i < 4; i++) r.watch.invalidate(["detail", "history"]);
  expect(r.detail).toHaveBeenCalledTimes(1);
  r.flights.shift()!();
  await vi.advanceTimersByTimeAsync(0);
  expect(r.detail).toHaveBeenCalledTimes(2);
  r.flights.shift()!();
  await vi.advanceTimersByTimeAsync(300);
  expect(r.detail).toHaveBeenCalledTimes(2);
  expect(r.history).toHaveBeenCalledTimes(1);
  r.watch.stop();
});

it("starts the trailing detail read after a failed one, and none after stop", async () => {
  vi.useFakeTimers();
  const history = vi.fn();
  let fail = true;
  const detail = vi.fn(() => fail ? Promise.reject(new Error("unavailable")) : Promise.resolve());
  const watch = cloudWorkspaceEventReads(scope, { detail, history });
  watch.invalidate(["detail"]); watch.invalidate(["detail"]);
  fail = false;
  await vi.advanceTimersByTimeAsync(0);
  expect(detail).toHaveBeenCalledTimes(2);
  const held = reads();
  held.watch.invalidate(["detail"]); held.watch.invalidate(["detail"]);
  held.watch.stop();
  held.flights.shift()!();
  await vi.advanceTimersByTimeAsync(0);
  expect(held.detail).toHaveBeenCalledTimes(1);
});

it("keeps one coalesced read of both after a short delay for ready or a changed without parts", async () => {
  vi.useFakeTimers();
  const r = reads();
  r.watch.invalidate(); r.watch.invalidate();
  expect(r.detail).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(300);
  expect(r.detail).toHaveBeenCalledTimes(1);
  expect(r.history).toHaveBeenCalledTimes(1);
  r.watch.stop();
});
