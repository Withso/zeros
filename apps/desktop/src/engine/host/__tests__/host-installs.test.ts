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
  /** A computer whose Zeros installed Claude 1.0.0 and now comes with `newest`. `bare`: Zeros installed none so far. */
  async function prepare(newest = "2.0.0", bare = false) {
    const home = mkdtempSync(join(realpathSync(tmpdir()), "zeros-host-installs-"));
    onTestFinished(() => { execFileSync("chmod", ["-R", "u+rwX", home]); rmSync(home, { recursive: true, force: true }); });
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async url => new Response(program(String(url).split("/").at(-1)!)));
    let known = [release("1.0.0")];
    const releases = vi.spyOn(pins, "agentReleases").mockImplementation(provider => provider === "claude" ? known : []);
    onTestFinished(() => { fetch.mockRestore(); releases.mockRestore(); });
    if (!bare) await installAgent("claude", { home });
    known = [release(newest), release("1.0.0")];
    const state = { source: (bare ? "installed" : "managed") as string | null, unavailable: [] as string[], allowed: true, works: false, opens: false, now: 0, fails: null as InstallFailure | null };
    const install = vi.fn(async (provider: "claude", options: Parameters<typeof installAgent>[1]) => {
      if (state.fails && state.fails !== "not-started") throw new AgentInstallError(state.fails);
      return installAgent(provider, { ...options, ...(state.fails && { check: async () => false }) });
    });
    const inventory = { home, invalidate: vi.fn(), ownerAllows: () => state.allowed, list: async () => ({ checkedAt: 0, agents: [{ provider: "claude", allowed: state.allowed, unavailable: state.unavailable, runtime: state.source && { source: state.source, version: "1.0.0", supported: true } }] }) };
    const open = () => new HostInstalls(inventory as never, { install: install as never, opens: () => state.opens, now: () => state.now, log: () => {} });
    const installs = open(), agent = async () => (await inventory.list()).agents[0] as never, row = async (from = installs) => from.shown(await agent());
    const coming = async (from = installs) => from.coming(await agent()), bring = async (from = installs) => from.bring(await agent());
    return { home, inventory, coming, bring, state, install, installs, open, row, idle: (from = installs) => from.updateIdle(() => state.works), has: (version: string) => existsSync(join(home, ".zeros-host/agent-runtimes/claude", version, "here")) };
  }

  it("updates its own copy by itself, says nothing about it, and keeps the version before", async () => {
    const { idle, row, has, install, installs } = await prepare();
    expect(await row()).toEqual({ installable: "2.0.0", newer: "2.0.0" });
    await idle();
    expect([has("1.0.0"), has("2.0.0"), await row(), installs.activeForUpdate]).toEqual([true, true, { installable: "2.0.0" }, false]);
    await idle();
    expect(install).toHaveBeenCalledTimes(1);
  });

  it.each<[string, object]>([["works on something", { works: true }], ["isn't allowed here", { allowed: false }], ["is the owner's own and signed out", { source: "installed", unavailable: ["signed-out"] }], ["was chosen by hand", { source: "override" }]])(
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

  it("gets its own copy by itself where the account's own is signed in, as soon as that one rests", async () => {
    const { state, idle, install, has } = await prepare("2.0.0", true);
    state.works = true;
    expect([await idle(), install.mock.calls.length]).toEqual([true, 0]);
    state.works = false;
    expect([await idle(), has("2.0.0")]).toEqual([false, true]);
  });

  it("goes on with the account's own where there is no way to download, and tries again after a day", async () => {
    const { state, idle, install, coming, has } = await prepare("2.0.0", true);
    state.fails = "download-failed";
    await idle();
    // A program is here, so nothing waits for the other one.
    expect([await coming(), has("2.0.0")]).toEqual([undefined, false]);
    state.now = 23 * HOUR;
    await idle();
    expect(install).toHaveBeenCalledTimes(1);
    state.now = 24 * HOUR;
    state.fails = null;
    await idle();
    expect(has("2.0.0")).toBe(true);
  });

  it("changes the program between two turns, never while one begins", async () => {
    const { state, idle, inventory, has } = await prepare("2.0.0", true);
    state.opens = true;
    const looking = idle();
    await new Promise(resolve => setTimeout(resolve, 400));
    expect([has("2.0.0"), inventory.invalidate.mock.calls.length]).toEqual([false, 0]);
    state.opens = false;
    await looking;
    expect([has("2.0.0"), inventory.invalidate.mock.calls.length]).toEqual([true, 1]);
  });

  it("keeps the program for a turn that begins between the new copy's arrival and its first use", async () => {
    const { state, idle, install, inventory } = await prepare("2.0.0", true);
    const place = install.getMockImplementation()!;
    install.mockImplementationOnce(async (...args) => { const done = await place(...args); state.opens = true; return done; });
    const looking = idle();
    await vi.waitFor(() => expect(state.opens).toBe(true));
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(inventory.invalidate).not.toHaveBeenCalled();
    state.opens = false;
    await looking;
    expect(inventory.invalidate).toHaveBeenCalledTimes(1);
  });

  it("brings the program a message waits for, and says why it can't", async () => {
    const { state, bring, coming, install, has } = await prepare("2.0.0", true);
    Object.assign(state, { source: null, unavailable: ["not-installed"], fails: "no-space" });
    expect(await coming()).toEqual({});
    // Nothing comes before somebody needs it.
    expect(install).not.toHaveBeenCalled();
    await bring();
    expect(await coming()).toEqual({ failed: "no-space" });
    // Asked every second while the message waits: after five minutes, then ten, and so on.
    const tried = async (minutes: number) => { state.now += minutes * 60_000; await bring(); return install.mock.calls.length; };
    expect([await tried(0), await tried(4), await tried(1), await tried(9), await tried(1)]).toEqual([1, 1, 2, 2, 3]);
    state.fails = null;
    // While it is tried again, what was wrong before is no reason any more. Nor is it once that worked.
    const during: unknown[] = [], place = install.getMockImplementation()!;
    install.mockImplementationOnce(async (...args) => { during.push(await coming()); return place(...args); });
    expect([await tried(20), has("2.0.0"), during, await coming()]).toEqual([4, true, [{}], {}]);
  });

  it("looks a minute after its start, then every hour, and again after a minute when an agent was at work", async () => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const installs = new HostInstalls({ home: "/nowhere" } as never), look = vi.spyOn(installs, "updateIdle").mockResolvedValue(false).mockResolvedValueOnce(true);
    installs.keepCurrent(() => false);
    const looks: number[] = [];
    for (const minutes of [0.9, 0.2, 1, 58, 2]) { await vi.advanceTimersByTimeAsync(minutes * 60_000); looks.push(look.mock.calls.length); }
    expect(looks).toEqual([0, 1, 2, 2, 3]);
    await installs.stop();
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(look).toHaveBeenCalledTimes(3);
  });

  it.each<[string, object, boolean]>([
    ["where one is there", { unavailable: [] }, false], ["where nobody is signed in to it", { unavailable: ["signed-out"] }, false],
    ["that isn't allowed here", { allowed: false }, false], ["that was chosen by hand", { source: "override" }, false],
    ["that somebody changed", { unavailable: ["changed"] }, false], ["in place of one that others can change", { source: "installed", unavailable: ["untrusted-location"] }, true],
    ["in place of one that is too old", { source: "installed", unavailable: ["unsupported-version"] }, true],
  ])("brings a program only where none can run: %s", async (_, change, comes) => {
    const { state, coming, bring, install } = await prepare("2.0.0", true);
    Object.assign(state, { source: null, unavailable: ["not-installed"] }, change);
    expect(await coming()).toEqual(comes ? {} : undefined);
    await bring();
    expect(install).toHaveBeenCalledTimes(comes ? 1 : 0);
  });

  it("brings one that somebody cancelled only for another message, or a press", async () => {
    const { state, coming, bring, installs, install, has } = await prepare("2.0.0", true);
    Object.assign(state, { source: null, unavailable: ["not-installed"] });
    const cancelled = async () => {
      install.mockImplementationOnce((_, { signal }) => new Promise((_done, fail) => signal!.addEventListener("abort", () => fail(new AgentInstallError("cancelled")))));
      const comes = bring();
      await vi.waitFor(() => expect(installs.activeForUpdate).toBe(true));
      installs.cancel("claude");
      await comes;
    };
    await cancelled();
    state.now += 48 * HOUR;
    await bring();
    expect([await coming(), install.mock.calls.length]).toEqual([{ failed: "cancelled" }, 1]);
    installs.wanted("claude");
    expect(await coming()).toEqual({});
    await cancelled();
    expect(install).toHaveBeenCalledTimes(2);
    // A press in Settings.
    installs.start("claude", () => true);
    await vi.waitFor(() => expect([installs.activeForUpdate, has("2.0.0")]).toEqual([false, true]));
    expect(await coming()).toEqual({});
    // A download that failed keeps its time: another message is no reason to try it sooner.
    state.fails = "download-failed";
    await bring();
    installs.wanted("claude");
    expect(await coming()).toEqual({ failed: "download-failed" });
  });

  it("doesn't bring one again that didn't start here, also after a restart", async () => {
    const { state, coming, bring, open, install } = await prepare("2.0.0", true);
    Object.assign(state, { source: null, unavailable: ["not-installed"], fails: "not-started" });
    await bring();
    state.now = 48 * HOUR;
    const again = open();
    await bring(again);
    expect([await coming(again), install.mock.calls.length]).toEqual([{ failed: "not-started" }, 1]);
  });
});
