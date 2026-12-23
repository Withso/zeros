import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { AgentInstallError, installAgent, type InstallFailure } from "../agent-install";
import * as pins from "../agent-releases";
import { HostInstalls } from "../host-installs";

const HOUR = 60 * 60_000;
const program = (version: string) => `#!/bin/sh\necho "${version} (Claude Code)"\n`;
const release = (version: string): pins.AgentRelease => {
  const sha = createHash("sha256").update(program(version)).digest("hex");
  return { version, system: "here", url: `https://maker.invalid/${version}`, bytes: program(version).length, digest: ["sha256", sha], unpackedBytes: 0, executable: "claude", executableSha256: sha, hosts: ["maker.invalid"] };
};

describe.skipIf(process.platform === "win32")("Zeros' own copies following the versions it comes with", () => {
  /** A computer whose Zeros installed Claude 1.0.0 and now comes with `newest`. */
  async function prepare(newest = "2.0.0") {
    const home = mkdtempSync(join(realpathSync(tmpdir()), "zeros-host-installs-"));
    onTestFinished(() => { execFileSync("chmod", ["-R", "u+rwX", home]); rmSync(home, { recursive: true, force: true }); });
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async url => new Response(program(String(url).split("/").at(-1)!)));
    let known = [release("1.0.0")];
    const releases = vi.spyOn(pins, "agentReleases").mockImplementation(provider => provider === "claude" ? known : []);
    onTestFinished(() => { fetch.mockRestore(); releases.mockRestore(); });
    await installAgent("claude", { home });
    known = [release(newest), release("1.0.0")];
    const state = { source: "managed" as string, allowed: true, works: false, now: 0, fails: null as InstallFailure | null };
    const install = vi.fn(async (provider: "claude", options: Parameters<typeof installAgent>[1]) => {
      if (state.fails) throw new AgentInstallError(state.fails);
      return installAgent(provider, options);
    });
    const inventory = { home, invalidate: vi.fn(), ownerAllows: () => state.allowed, list: async () => ({ checkedAt: 0, agents: [{ provider: "claude", runtime: { source: state.source, version: "1.0.0", supported: true } }] }) };
    const open = () => new HostInstalls(inventory as never, { install: install as never, now: () => state.now, log: () => {} });
    const installs = open(), row = async (from = installs) => from.shown((await inventory.list()).agents[0] as never);
    return { home, state, install, installs, open, row, idle: (from = installs) => from.updateIdle(() => state.works), has: (version: string) => existsSync(join(home, ".zeros-host/agent-runtimes/claude", version)) };
  }

  it("updates its own copy by itself, says nothing about it, and keeps the version before", async () => {
    const { idle, row, has, install, installs } = await prepare();
    expect(await row()).toEqual({ installable: "2.0.0", newer: "2.0.0" });
    await idle();
    expect([has("1.0.0"), has("2.0.0"), await row(), installs.activeForUpdate]).toEqual([true, true, { installable: "2.0.0" }, false]);
    await idle();
    expect(install).toHaveBeenCalledTimes(1);
  });

  it.each<[string, object]>([["works on something", { works: true }], ["isn't allowed here", { allowed: false }], ["is the owner's own", { source: "installed" }], ["was chosen by hand", { source: "override" }]])(
    "leaves an agent alone that %s", async (_, change) => {
      const { state, idle, install } = await prepare();
      Object.assign(state, change);
      await idle();
      expect(install).not.toHaveBeenCalled();
    });

  it("tries a failed download again after a day or a restart, and not before", async () => {
    const { state, idle, open, install, has } = await prepare();
    state.fails = "download-failed";
    await idle();
    state.now = 23 * HOUR;
    await idle();
    expect(install).toHaveBeenCalledTimes(1);
    state.now = 24 * HOUR;
    await idle();
    expect(install).toHaveBeenCalledTimes(2);
    state.fails = null;
    await idle(open());
    expect([install.mock.calls.length, has("2.0.0")]).toEqual([3, true]);
  });

  it("doesn't try a version again by itself that couldn't take over, also after a restart, but does when asked", async () => {
    const { state, idle, open, install, row, has } = await prepare();
    state.fails = "not-started";
    await idle();
    const again = open();
    state.now = 48 * HOUR;
    await idle(again);
    expect(install).toHaveBeenCalledTimes(1);
    expect(await row(again)).toEqual({ installable: "2.0.0", newer: "2.0.0" });
    expect(again.start("claude", () => true)).toBe(true);
    await vi.waitFor(async () => expect((await row(again)).lastInstall).toEqual({ outcome: "not-started", at: 48 * HOUR }));
    state.fails = null;
    again.start("claude", () => true);
    await vi.waitFor(async () => expect((await row(again)).lastInstall?.outcome).toBe("updated"));
    expect(has("2.0.0")).toBe(true);
  });

  it("installs when asked again while the cancelled one is still ending", async () => {
    const { installs, install, row, has } = await prepare();
    let ended = () => {};
    install.mockImplementationOnce((_, { signal }) => new Promise((_done, fail) => { ended = () => fail(new AgentInstallError(signal!.aborted ? "cancelled" : "failed")); }));
    installs.start("claude", () => true);
    installs.cancel("claude");
    installs.start("claude", () => true);
    expect(await row()).toMatchObject({ installing: { percent: null } });
    expect(install).toHaveBeenCalledTimes(1);
    ended();
    await vi.waitFor(async () => expect(await row()).toMatchObject({ lastInstall: { outcome: "updated" } }));
    expect([has("2.0.0"), installs.activeForUpdate]).toEqual([true, false]);
  });

  it("stops with the computer, and starts nothing afterwards", async () => {
    const { installs, install, state, idle } = await prepare();
    let signal!: AbortSignal;
    install.mockImplementationOnce(async (_, options) => {
      signal = options.signal!;
      await new Promise((_done, fail) => signal.addEventListener("abort", () => fail(new AgentInstallError("cancelled"))));
      throw new Error("unreachable");
    });
    installs.start("claude", () => true);
    expect(installs.activeForUpdate).toBe(true);
    await installs.stop();
    expect([signal.aborted, installs.activeForUpdate, installs.start("claude", () => true)]).toEqual([true, false, false]);
    state.now = 48 * HOUR;
    await idle();
    expect(install).toHaveBeenCalledTimes(1);
  });
});
