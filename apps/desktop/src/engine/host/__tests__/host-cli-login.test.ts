import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { antigravityLoginStatus, discoverHostCliLogin } from "../host-cli-login";

vi.mock("node:child_process", { spy: true });
beforeEach(() => { vi.mocked(execFile).mockClear(); });

function fixture(body: string) {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "zeros-login-"));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const executable = join(home, "trusted cli");
  writeFileSync(executable, "#!/bin/sh\n" + body, { mode: 0o700 });
  return { home, executable };
}

it.skipIf(process.platform === "win32")("checks a trusted CLI in the chosen home and never returns account details", async () => {
  vi.stubEnv("ANTHROPIC_API_KEY", "must-not-be-inherited");
  vi.stubEnv("CODEX_HOME", "must-not-be-inherited");
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const target = fixture(`
    test -z "$ANTHROPIC_API_KEY$CODEX_HOME" && test "$PWD" != "$HOME" || exit 3
    test "$HOME/trusted cli" = "$0" || exit 3
    if [ "$*" = "auth status --json" ]; then
      echo '{"loggedIn":true,"account":"hidden"}'
    elif [ "$*" = "login status" ]; then
      echo "private details" >&2
    else exit 3; fi`);
  for (const provider of ["claude", "codex"] as const) {
    expect(await discoverHostCliLogin({ ...target, provider })).toEqual({ provider, status: "signed-in" });
  }
});

it.skipIf(process.platform === "win32")("distinguishes signed out, invalid output, unavailable and aborted probes", async () => {
  const status = async (body: string) => (await discoverHostCliLogin({ ...fixture(body), provider: "claude" })).status;
  expect(await status(`echo '{"loggedIn":false}'; exit 1`)).toBe("signed-out");
  expect(await status("echo invalid")).toBe("unverified");
  expect(await status(`echo '{"loggedIn":true}'; exit 1`)).toBe("unverified");
  expect(await status("head -c 70000 /dev/zero")).toBe("unverified");
  const target = fixture("echo signed-in");
  expect(await discoverHostCliLogin({ ...target, executable: "codex", provider: "codex" })).toMatchObject({ status: "unavailable" });
  expect(await discoverHostCliLogin({ ...target, provider: "codex" }, AbortSignal.abort())).toMatchObject({ status: "unverified" });
  expect(await discoverHostCliLogin({ ...fixture("echo 'Not logged in' >&2; exit 1"), provider: "codex" })).toMatchObject({ status: "signed-out" });
  expect(await discoverHostCliLogin({ ...fixture("exit 1"), provider: "codex" })).toMatchObject({ status: "unverified" });
});

it.skipIf(process.platform === "win32")("runs an npm launcher with the trusted Node directory but no caller PATH", async () => {
  const target = fixture("");
  writeFileSync(target.executable, `#!/usr/bin/env node
    const { dirname } = require("node:path");
    if (process.argv.slice(2).join(" ") !== "login status" ||
        !process.env.PATH.split(":").includes(dirname(process.execPath)) ||
        process.env.PATH.includes("untrusted")) process.exit(3);
  `);
  vi.stubEnv("PATH", "/untrusted");
  onTestFinished(() => { vi.unstubAllEnvs(); });
  expect(await discoverHostCliLogin({ ...target, provider: "codex" })).toMatchObject({ status: "signed-in" });
});

it.skipIf(process.platform === "win32")("finds Antigravity's sign-in where its sessions here would, starting nothing", async () => {
  const { home } = fixture(""), own = join(home, ".zeros-host", "antigravity", "antigravity-cli"), theirs = join(home, ".gemini", "antigravity-cli");
  const saved = JSON.stringify({ token: { access_token: "made-up" }, auth_method: "consumer" });
  for (const dir of [own, theirs]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(theirs, "antigravity-oauth-token"), saved);
  const keychain = vi.fn(async () => 44), status = (platform: NodeJS.Platform) => antigravityLoginStatus(home, platform, keychain);
  // The account's own file isn't a session's.
  expect([await status("linux"), await status("darwin")]).toEqual(["not-configured", "not-configured"]);
  for (const text of ["", "{", "{}", JSON.stringify({ access_token: "flat" })]) {
    writeFileSync(join(own, "antigravity-oauth-token"), text);
    expect(await status("linux")).toBe("not-configured");
  }
  writeFileSync(join(own, "antigravity-oauth-token"), saved);
  expect(await status("linux")).toBe("configured");
  expect(keychain).toHaveBeenCalledTimes(1);
  for (const [code, said] of [[0, "configured"], [44, "configured"], [36, "unverified"], [-1, "unverified"]] as const) {
    keychain.mockResolvedValueOnce(code);
    expect([code, await status("darwin")]).toEqual([code, said]);
  }
  expect(execFile).not.toHaveBeenCalled();
});

it.skipIf(process.platform === "win32")("asks a Mac's Keychain only whether Antigravity's entry is there", async () => {
  vi.mocked(execFile).mockImplementationOnce(((_file: string, _args: string[], _options: object, done: (error: Error | null) => void) => { done(null); }) as never);
  expect(await antigravityLoginStatus("/nonexistent", "darwin")).toBe("configured");
  expect(vi.mocked(execFile).mock.lastCall?.slice(0, 2)).toEqual(["/usr/bin/security", ["find-generic-password", "-s", "gemini", "-a", "antigravity"]]);
});

it.skipIf(process.platform === "win32")("reports saved OpenCode connections without exporting them or claiming a live login", async () => {
  const { openCodeRuntime } = await import("../../agents/adapters/opencode/runtime");
  const active = [{ id: "openai", name: "Private", connections: [{ type: "credential", id: "id", label: "private", method: "key" }] }];
  for (const [response, status] of [[active, "configured"], [[], "not-configured"], [[{}], "unverified"],
    [[{ connections: [{ type: "unknown" }] }], "unverified"]] as const) {
    const target = fixture(`
      test "$*" = "auth list --format json --standalone" || exit 3
      test "$OPENCODE_DISABLE_MODELS_FETCH$OPENCODE_DISABLE_AUTOUPDATE$OPENCODE_DISABLE_DEFAULT_PLUGINS" = "111" || exit 3
      test -z "$OPENCODE_SERVER_PASSWORD$OPENAI_API_KEY" || exit 3
      echo '${JSON.stringify(response)}'
    `);
    const input = { ...target, provider: "opencode" as const };
    expect(await discoverHostCliLogin({ ...input, version: "0.0.1" })).toMatchObject({ status: "unavailable" });
    expect(await discoverHostCliLogin({ ...input, version: openCodeRuntime.version })).toEqual({ provider: "opencode", status });
  }
});

it.skipIf(process.platform === "win32")("reads the Cursor SDK's own saved login as its SDK would, and returns nothing of it", async () => {
  const { cursorSdkLoginStatus } = await import("../host-cli-login");
  const home = mkdtempSync(join(realpathSync(tmpdir()), "zeros-cursor-login-"));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, ".cursor", "sdk");
  const file = join(dir, "auth.json");
  const saved = { version: 1, backendUrl: "https://api2.cursor.sh/", apiKey: "synthetic-test-only", createdAtMs: 1, apiKeyExpiresAtMs: 2_000 };
  const save = (value: unknown) => writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 });
  // No folder, then no file.
  expect(await cursorSdkLoginStatus(home, 1_000)).toBe("not-configured");
  mkdirSync(dir, { recursive: true });
  expect(await cursorSdkLoginStatus(home, 1_000)).toBe("not-configured");
  save(saved);
  expect(await cursorSdkLoginStatus(home, 1_000)).toBe("configured");
  // Its old API name is the same backend; a key that never expires is fine.
  save({ ...saved, backendUrl: "https://api.cursor.com", apiKeyExpiresAtMs: undefined });
  expect(await cursorSdkLoginStatus(home, 1_000)).toBe("configured");
  // Expired, minted for another backend, the wrong shape, not JSON: what its SDK reads as signed out.
  save(saved);
  expect(await cursorSdkLoginStatus(home, 2_000)).toBe("not-configured");
  expect(await cursorSdkLoginStatus(home, 1_000, "http://127.0.0.1:9")).toBe("not-configured");
  for (const value of [{ ...saved, version: 2 }, { ...saved, apiKey: "" }, { ...saved, createdAtMs: "1" }, "{", "null"]) {
    save(value);
    expect(await cursorSdkLoginStatus(home, 1_000), JSON.stringify(value)).toBe("not-configured");
  }
  // A link to a login elsewhere isn't the store's own file.
  rmSync(file);
  const elsewhere = join(home, "elsewhere.json");
  writeFileSync(elsewhere, JSON.stringify(saved));
  symlinkSync(elsewhere, file);
  expect(await cursorSdkLoginStatus(home, 1_000)).toBe("not-configured");
  // Nor is one reached through a linked folder.
  rmSync(file);
  const moved = join(home, "moved-sdk");
  renameSync(dir, moved);
  writeFileSync(join(moved, "auth.json"), JSON.stringify(saved), { mode: 0o600 });
  symlinkSync(moved, dir);
  expect(await cursorSdkLoginStatus(home, 1_000)).toBe("not-configured");
  rmSync(dir);
  renameSync(moved, dir);
  // A file there that can't be read now is unknown, not signed out.
  rmSync(file);
  save(saved);
  chmodSync(file, 0o000);
  // An account that can read any file (root, or one with that capability) can't test this.
  const unreadable = (() => { try { readFileSync(file); return false; } catch { return true; } })();
  if (unreadable) expect(await cursorSdkLoginStatus(home, 1_000)).toBe("unverified");
  chmodSync(file, 0o600);
  save(" ".repeat(64 * 1024 + 1));
  expect(await cursorSdkLoginStatus(home, 1_000)).toBe("unverified");
});

it("builds a private Windows login environment only for the selected provider's native executable", async () => {
  const { windowsLoginEnvironment } = await import("../host-cli-login");
  const selected = {
    provider: "opencode" as const, version: "2.4.4", home: "C:\\Profiles\\Test Host",
    executable: "C:\\Trusted Bin\\opencode.exe",
  };
  const scratch = "D:\\temp\\empty";
  const system = "C:\\Windows";
  expect(windowsLoginEnvironment(selected, scratch, system)).toEqual({
    PATH: "C:\\Windows\\System32", SystemRoot: system, WINDIR: system, TEMP: scratch, TMP: scratch,
    USERPROFILE: selected.home, APPDATA: selected.home + "\\AppData\\Roaming",
    LOCALAPPDATA: selected.home + "\\AppData\\Local",
  });
  for (const executable of ["opencode.exe", "C:\\opencode.cmd", "C:\\other.exe", "C:\\agy.exe", "\\\\server\\opencode.exe"]) {
    expect(windowsLoginEnvironment({ ...selected, executable }, scratch, system)).toBeUndefined();
  }
  expect(windowsLoginEnvironment({ ...selected, home: "C:relative" }, scratch, system)).toBeUndefined();
  expect(windowsLoginEnvironment(selected, scratch, "")).toBeUndefined();
  expect(windowsLoginEnvironment(selected, "\\\\server\\scratch", system)).toBeUndefined();
});
