import { execFile } from "node:child_process";
import { expect, it, vi } from "vitest";
import { readKeychainItem } from "../credential-sources";

vi.mock("node:child_process", async original => ({ ...await original<typeof import("node:child_process")>(), execFile: vi.fn() }));

it.skipIf(process.platform === "win32")("looks in the Keychain of the home the host runs in", async () => {
  vi.stubEnv("HOME", "/made-up/home");
  vi.mocked(execFile).mockImplementation(((_file: string, _args: string[], _options: object, done: (error: null, stdout: string) => void) => { done(null, "found\n"); }) as never);
  expect(await readKeychainItem("a service")).toBe("found");
  expect(vi.mocked(execFile).mock.calls[0]![2]).toMatchObject({ env: { HOME: "/made-up/home" } });
});
