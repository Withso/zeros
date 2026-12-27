import { execFile } from "node:child_process";
import { afterEach, expect, it, vi } from "vitest";
import { ownSignIn } from "../own-git";

vi.mock("node:child_process", () => ({ execFile: vi.fn() }));
vi.mock("../../git/git-exec", () => ({ accountGitConnections: async () => [], engineGitBinary: () => "git" }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it.each(["darwin", "win32"])("does not probe the session bus on %s", async platform => {
  vi.stubGlobal("process", { ...process, platform });
  vi.stubEnv("DBUS_SESSION_BUS_ADDRESS", "unix:path=/fixture/bus");
  const { env } = await ownSignIn(".", "https://example.invalid/project.git");
  expect(execFile).not.toHaveBeenCalled();
  expect(env.DBUS_SESSION_BUS_ADDRESS).toBe("unix:path=/fixture/bus");
});
