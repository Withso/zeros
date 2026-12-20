import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { applyDirenvChanges, loadDirenv } from "../direnv";

let root: string;
let bin: string;
let workspace: string;

/** A stand-in for direnv that records its arguments and replays a canned reply. */
function installDirenv(body: string): void {
  fs.writeFileSync(
    path.join(bin, "direnv"),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> "${root}/calls"\n${body}\n`,
    { mode: 0o755 },
  );
}

function calls(): string[] {
  const file = path.join(root, "calls");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : [];
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-direnv-"));
  bin = path.join(root, "bin");
  workspace = path.join(root, "repo");
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(workspace, "packages", "app"), { recursive: true });
  fs.writeFileSync(path.join(workspace, ".envrc"), "export ZEROS_PROBE=1\n");
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const env = () => ({ PATH: `${bin}:/usr/bin:/bin`, HOSTNAME: "box" });

describe.skipIf(process.platform === "win32")("loadDirenv", () => {
  it("returns an allowed .envrc's changes, evaluated in the workspace folder", async () => {
    installDirenv(`printf '{"ZEROS_PROBE":"1","ZEROS_PWD":"%s","HOSTNAME":null}' "$PWD"`);
    const cwd = path.join(workspace, "packages", "app");
    await expect(loadDirenv(cwd, env())).resolves.toEqual({
      kind: "loaded",
      changes: { ZEROS_PROBE: "1", ZEROS_PWD: fs.realpathSync(cwd), HOSTNAME: null },
    });
    expect(calls()).toEqual(["export json"]);
  });

  it("reports a blocked .envrc and never allows it", async () => {
    installDirenv(
      `printf '{"DIRENV_DIR":"-%s"}' "$PWD"\n` +
        "printf '\\033[31mdirenv: error %s/.envrc is blocked. Run `direnv allow` to approve its content\\033[0m\\n' \"$PWD\" >&2\nexit 1",
    );
    await expect(loadDirenv(workspace, env())).resolves.toEqual({ kind: "blocked" });
    expect(calls()).toEqual(["export json"]);
  });

  it("keeps what a failing .envrc exported, as the shell hook does", async () => {
    installDirenv(`printf '{"ZEROS_PROBE":"1"}'\nprintf 'direnv: error exit status 3\\n' >&2\nexit 1`);
    await expect(loadDirenv(workspace, env())).resolves.toEqual({
      kind: "loaded",
      changes: { ZEROS_PROBE: "1" },
    });
  });

  it("skips direnv without an .envrc, without direnv, or with unreadable output", async () => {
    installDirenv(`printf '{"ZEROS_PROBE":"1"}'`);
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-direnv-plain-"));
    try {
      await expect(loadDirenv(plain, env())).resolves.toEqual({ kind: "none" });
      expect(calls()).toEqual([]);
    } finally {
      fs.rmSync(plain, { recursive: true, force: true });
    }
    await expect(loadDirenv(workspace, { PATH: "/usr/bin:/bin" })).resolves.toEqual({ kind: "none" });
    installDirenv("printf 'not json'");
    await expect(loadDirenv(workspace, env())).resolves.toEqual({ kind: "none" });
  });

  it("does not wait for a helper the .envrc left running", async () => {
    installDirenv(`sleep 30 &\nprintf '{"ZEROS_PROBE":"1"}'`);
    const started = Date.now();
    await expect(loadDirenv(workspace, env(), { timeoutMs: 10_000 })).resolves.toEqual({
      kind: "loaded",
      changes: { ZEROS_PROBE: "1" },
    });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("gives up on an .envrc that does not finish", async () => {
    installDirenv("exec sleep 30");
    const started = Date.now();
    await expect(loadDirenv(workspace, env(), { timeoutMs: 200 })).resolves.toEqual({ kind: "none" });
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe("applyDirenvChanges", () => {
  it("sets and unsets names, keeping explicitly chosen values", () => {
    expect(
      applyDirenvChanges(
        { PATH: "/bin", HOSTNAME: "box", API_URL: "chosen" },
        { PATH: "/repo/bin:/bin", HOSTNAME: null, API_URL: "from-envrc", ZEROS_PROBE: "1" },
        new Set(["API_URL"]),
      ),
    ).toEqual({ PATH: "/repo/bin:/bin", API_URL: "chosen", ZEROS_PROBE: "1" });
  });
});
