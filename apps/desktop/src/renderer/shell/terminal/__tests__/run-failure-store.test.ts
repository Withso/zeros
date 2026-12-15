import { afterEach, expect, it, vi } from "vitest";
import type { WorkspaceRunActionStatus } from "../../../platform/git";
import {
  acknowledgeRunFailure,
  observeRunStatuses,
  runFailureShown,
  setRunFailureNotifier,
} from "../run-failure-store";

const run = (
  state: WorkspaceRunActionStatus["state"],
  at: number,
  live = true,
): WorkspaceRunActionStatus => ({
  state,
  live,
  oneShot: true,
  startedAt: live ? at - 1 : null,
  endedAt: state === "running" ? null : at,
});
let n = 0;
const folder = (placement: "local" | "cloud") =>
  placement === "local"
    ? `/fixture/run-failure-${++n}`
    : `cloud://11111111-1111-4111-8111-111111111111/${String(++n).padStart(8, "0")}-2222-4222-8222-222222222222`;

afterEach(() => setRunFailureNotifier(null));

it.each(["local", "cloud"] as const)("reports a failure seen after the first read once, until its tab is seen (%s)", (placement) => {
  const key = folder(placement);
  const notify = vi.fn();
  setRunFailureNotifier(notify);
  // A failure already there on the first read is not news, even a live one.
  observeRunStatuses(key, { dev: run("failed", 10) });
  expect(runFailureShown(key)).toBe(false);
  observeRunStatuses(key, { dev: run("running", 20) });
  observeRunStatuses(key, { dev: run("failed", 30) });
  expect(runFailureShown(key)).toBe(true);
  expect(notify).toHaveBeenCalledExactlyOnceWith(key, "dev");
  // Repeat and stale reads neither notify again nor clear it.
  observeRunStatuses(key, { dev: run("failed", 30) });
  observeRunStatuses(key, { dev: run("running", 20) });
  expect(notify).toHaveBeenCalledOnce();
  expect(runFailureShown(key)).toBe(true);
  acknowledgeRunFailure(key, "other");
  expect(runFailureShown(key)).toBe(true);
  acknowledgeRunFailure(key, "dev");
  expect(runFailureShown(key)).toBe(false);
});

it("never treats a stopped run as a failure, and a newer start answers a failure", () => {
  const key = folder("local");
  const notify = vi.fn();
  setRunFailureNotifier(notify);
  observeRunStatuses(key, {});
  observeRunStatuses(key, { dev: run("stopped", 10) });
  expect(runFailureShown(key)).toBe(false);
  observeRunStatuses(key, { dev: run("failed", 20) });
  expect(runFailureShown(key)).toBe(true);
  observeRunStatuses(key, { dev: run("running", 25) });
  expect(runFailureShown(key)).toBe(false);
  expect(notify).toHaveBeenCalledOnce();
});

it("ignores a durable failure of an action first seen after the baseline", () => {
  const key = folder("local");
  observeRunStatuses(key, {});
  observeRunStatuses(key, { old: run("failed", 5, false) });
  expect(runFailureShown(key)).toBe(false);
  observeRunStatuses(key, { fresh: run("failed", 6) });
  expect(runFailureShown(key)).toBe(true);
});
