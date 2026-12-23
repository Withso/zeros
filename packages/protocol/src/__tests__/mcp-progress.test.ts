import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { reportMcpProgress } from "../mcp-progress";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it("reports rising progress under the agent's token until it is stopped", () => {
  const notify = vi.fn(async () => {}), quiet = reportMcpProgress(0, notify);
  vi.advanceTimersByTime(60_000);
  expect(notify.mock.calls).toEqual([1, 2].map(progress => [{ method: "notifications/progress", params: { progressToken: 0, progress } }]));
  quiet(); vi.advanceTimersByTime(60_000);
  expect(notify).toHaveBeenCalledTimes(2);
});

it("stays quiet for an agent that asked for no progress, and survives one that left", async () => {
  const notify = vi.fn(async () => { throw new Error("closed"); });
  reportMcpProgress(undefined, notify)(); vi.advanceTimersByTime(60_000);
  expect(notify).not.toHaveBeenCalled();
  const quiet = reportMcpProgress("token", notify);
  await vi.advanceTimersByTimeAsync(30_000); quiet();
  expect(notify).toHaveBeenCalledOnce();
});
