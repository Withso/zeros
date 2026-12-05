import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { evaluateAuthProbe } from "../../../probes";
import { antigravityProvider } from "../provider";

const fixture = vi.hoisted(() => ({
  home: "",
  execFile: vi.fn(),
}));

vi.mock("node:os", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:os")>(),
  homedir: () => fixture.home,
}));
vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  execFile: fixture.execFile,
}));

const tokenFile = join(".gemini", "antigravity-cli", "antigravity-oauth-token");
const methodFile = join(".gemini", "antigravity-cli", "cache", "acp-auth-state.json");
const keychainArgs = ["find-generic-password", "-s", "gemini", "-a", "antigravity"];

beforeEach(async () => {
  fixture.home = await mkdtemp(join(tmpdir(), "zeros-antigravity-readiness-"));
  fixture.execFile.mockImplementation((_binary, _args, _options, callback) => {
    callback(new Error("No matching keychain item"), "", "");
  });
});

afterEach(async () => {
  await rm(fixture.home, { recursive: true, force: true });
  fixture.execFile.mockReset();
});

async function writeFixture(path: string, contents: string): Promise<void> {
  const file = join(fixture.home, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, contents, { mode: 0o600 });
}

it("finds the native OAuth file without starting a Keychain lookup or the CLI", async () => {
  await writeFixture(tokenFile, "opaque test fixture");

  await expect(evaluateAuthProbe(antigravityProvider.authProbe)).resolves.toBe(true);
  expect(fixture.execFile).not.toHaveBeenCalled();
});

it("keeps readiness false for a saved authentication method without a credential", async () => {
  await writeFixture(methodFile, '{"methodId":"oauth-personal"}');

  await expect(evaluateAuthProbe(antigravityProvider.authProbe)).resolves.toBe(false);
});

it.runIf(process.platform === "darwin")("looks up the macOS item for the Antigravity account when the OAuth file is absent", async () => {
  fixture.execFile.mockImplementation((_binary, args, _options, callback) => {
    const matched = JSON.stringify(args) === JSON.stringify(keychainArgs);
    callback(matched ? null : new Error("No matching keychain item"), "", "");
  });

  await expect(evaluateAuthProbe(antigravityProvider.authProbe)).resolves.toBe(true);
  expect(fixture.execFile).toHaveBeenCalledOnce();
  const [binary, args] = fixture.execFile.mock.calls[0];
  expect(basename(binary)).toBe("security");
  expect(args).toEqual(keychainArgs);
});
