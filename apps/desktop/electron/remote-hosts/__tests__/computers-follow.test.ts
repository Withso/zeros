import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HostUpdate } from "@zeros/protocol/remote-host-update";
import { isVersionNewer } from "../../updater";
import { ComputersFollow } from "../computers-follow";

vi.mock("electron", () => ({ app: { getVersion: () => "0.4.2", isPackaged: false, on: () => {}, getPath: () => "/nowhere" }, BrowserWindow: class {}, powerMonitor: { on: () => {} } }));

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

const HOUR = 60 * 60_000;
function app(version: string, there: HostUpdate | null) {
  const world = { there, connected: ["studio"] }, asked: string[] = [];
  const show = vi.fn(async () => world.there);
  const follow = new ComputersFollow({ hosts: { connected: () => world.connected, show, follow: async hostId => { asked.push(hostId); } }, app: () => version, newer: isVersionNewer });
  return { world, asked, show, follow };
}

it("asks a computer that is older than this app to update by itself, when it connects and every hour", async () => {
  const a = app("0.4.2", { version: "0.4.1", available: "0.4.2", state: "idle" });
  await a.follow.connected("studio");
  expect(a.asked).toEqual(["studio"]);
  await vi.advanceTimersByTimeAsync(2 * HOUR);
  expect(a.asked).toHaveLength(3);
  a.world.connected = [];
  await vi.advanceTimersByTimeAsync(2 * HOUR);
  expect(a.asked).toHaveLength(3);
});

it.each([
  ["is as new as this app", "0.4.2", { version: "0.4.2", available: "0.4.3", state: "idle" }],
  ["is newer than this app", "0.4.2", { version: "0.4.3", state: "idle" }],
  ["waits for its update already", "0.4.2", { version: "0.4.1", available: "0.4.2", state: "waiting" }],
  ["has nobody there who installs updates", "0.4.2", { version: "0.4.1", available: "0.4.2", state: "by-hand" }],
  ["has a build without a version", "0.4.2", { version: "Build 41", available: "0.4.2", state: "idle" }],
  ["isn't the person's own", "0.4.2", null],
] as const)("asks nothing of one that %s", async (_, version, there) => {
  const a = app(version, there);
  await a.follow.connected("studio");
  await vi.advanceTimersByTimeAsync(HOUR);
  expect(a.asked).toEqual([]);
});

it("tells an older computer also while it knows of nothing new, which it looks for then", async () => {
  const a = app("0.1.0-alpha.20", { version: "0.1.0-alpha.19", state: "idle" });
  await a.follow.connected("studio");
  expect(a.asked).toEqual(["studio"]);
  a.show.mockRejectedValueOnce(new Error("The line is gone."));
  await vi.advanceTimersByTimeAsync(HOUR);
  await vi.advanceTimersByTimeAsync(HOUR);
  expect(a.asked).toHaveLength(2);
});
