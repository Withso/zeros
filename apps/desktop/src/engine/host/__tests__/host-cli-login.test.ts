import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { discoverHostCliLogin } from "../host-cli-login";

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
