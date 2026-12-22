import { afterEach, expect, it, vi } from "vitest";
import { engineRestart } from "../app";

const launch = vi.hoisted(() => ({
  installed: false, root: vi.fn((): string | null => "/project"),
  spawn: vi.fn(async () => 31300), emit: vi.fn(),
}));
vi.mock("electron", () => ({ app: {} }));
vi.mock("../../../runtime-mode", () => ({ IS_DEV: false, IS_LOCAL_DEVELOPMENT: false }));
vi.mock("../../../../shared/installed-dev-profile", () => ({ installedDevProfile: () => launch.installed }));
vi.mock("../../../sidecar", () => ({ currentRoot: launch.root, spawnEngine: launch.spawn }));
vi.mock("../../events", () => ({ emitEvent: launch.emit }));
afterEach(() => { launch.installed = false; vi.clearAllMocks(); });

const restart = () => engineRestart({}, {} as Parameters<typeof engineRestart>[1]);
it("does not signal a restart when the installed owner still holds the profile", async () => {
  launch.installed = true;
  await expect(restart()).rejects.toThrow(/engine stop/);
  expect(launch.spawn).not.toHaveBeenCalled();
  expect(launch.emit).not.toHaveBeenCalled();
});

it("returns the new port only after a desktop-owned engine restarts", async () => {
  expect(await restart()).toBe(31300);
  expect(launch.spawn).toHaveBeenCalledWith("/project");
  expect(launch.emit).toHaveBeenCalledWith("engine-restarted", 31300);
});

it("does not start an engine without a bound root", async () => {
  launch.root.mockReturnValueOnce(null);
  expect(await restart()).toBeNull();
  expect(launch.spawn).not.toHaveBeenCalled();
  expect(launch.emit).not.toHaveBeenCalled();
});
