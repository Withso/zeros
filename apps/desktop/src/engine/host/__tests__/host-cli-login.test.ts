import { execFile } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { discoverHostCliLogin } from "../host-cli-login";

vi.mock("node:child_process", { spy: true });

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

it.skipIf(process.platform === "win32")("checks Antigravity usage only on versions that cannot treat it as a prompt", async () => {
  const target = fixture(`
    test "$*" = "usage --json" || exit 3
    echo '{"status":"SUCCESS","num_turns":0,"command":{"name":"usage","data":{"groups":[{"name":"private","buckets":[]}]}}}'
  `);
  const input = { ...target, provider: "antigravity" as const };
  for (const version of ["1.5.21", "unknown", ""]) {
    expect(await discoverHostCliLogin({ ...input, version })).toMatchObject({ status: "unavailable" });
  }
  expect(await discoverHostCliLogin({ ...input, version: "1.5.23" })).toEqual({ provider: "antigravity", status: "signed-in" });
  expect(execFile).toHaveBeenLastCalledWith(target.executable, ["usage", "--json"],
    expect.objectContaining({ timeout: 30_000, maxBuffer: 256 * 1024 }), expect.any(Function));
  for (const [body, status] of [
    ["echo 'Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.' >&2; exit 1", "signed-out"],
    ["echo 'service unavailable' >&2; exit 1", "unverified"],
    [`echo '{"status":"SUCCESS","num_turns":1}'`, "unverified"],
  ] as const) {
    expect(await discoverHostCliLogin({ ...fixture(body), provider: "antigravity", version: "1.5.32" })).toMatchObject({ status });
  }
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

it("uses only the selected Cursor SDK store and returns no identity or credential fields", async () => {
  const { discoverHostCursorLogin } = await import("../host-cli-login");
  const { InMemoryCredentialStore } = await import("@cursor/sdk");
  const store = new InMemoryCredentialStore();
  const other = new InMemoryCredentialStore();
  const record = { version: 1 as const, backendUrl: "https://api2.cursor.sh", apiKey: "synthetic-test-only", createdAtMs: Date.now() };
  await store.save(record);
  expect(await discoverHostCursorLogin(store)).toEqual({ provider: "cursor", status: "configured" });
  expect(await discoverHostCursorLogin(other)).toEqual({ provider: "cursor", status: "not-configured" });
  await store.save({ ...record, apiKeyExpiresAtMs: 1 });
  expect(await discoverHostCursorLogin(store)).toEqual({ provider: "cursor", status: "not-configured" });
  const read = vi.spyOn(store, "load").mockRejectedValue(new Error("private"));
  expect(await discoverHostCursorLogin(store, AbortSignal.abort())).toEqual({ provider: "cursor", status: "unverified" });
  expect(read).not.toHaveBeenCalled();
  expect(await discoverHostCursorLogin(store)).toEqual({ provider: "cursor", status: "unverified" });
});

it("ends a held Cursor probe on cancellation without returning a late account", async () => {
  const { discoverHostCursorLogin } = await import("../host-cli-login");
  const { InMemoryCredentialStore } = await import("@cursor/sdk");
  const store = new InMemoryCredentialStore();
  await store.save({ version: 1, backendUrl: "https://api2.cursor.sh", apiKey: "synthetic-test-only", createdAtMs: Date.now() });
  const load = store.load.bind(store);
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  const called = vi.spyOn(store, "load").mockImplementationOnce(async () => {
    await gate;
    return load();
  });
  const abort = new AbortController();
  const check = discoverHostCursorLogin(store, abort.signal);
  try {
    await vi.waitFor(() => expect(called).toHaveBeenCalledOnce());
    abort.abort();
    expect(await check).toEqual({ provider: "cursor", status: "unverified" });
  } finally {
    release();
  }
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
