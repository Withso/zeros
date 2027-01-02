import fs from "node:fs";
import { once } from "node:events";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { LifetimeDesktop } from "./lifetime-desktop";

const host = vi.hoisted(() => ({ home: "", emit: vi.fn(), launch: vi.fn(), stop: vi.fn(), hardware: vi.fn(), quit: [] as (() => void)[], platform: process.platform }));
vi.mock("../runtime-mode", () => ({ IS_DEV: true, IS_PACKAGED: false, IS_LOCAL_DEVELOPMENT: true }));
vi.mock("electron", () => ({
  app: { getPath: () => host.home, getVersion: () => "0.2.0", on: vi.fn(), off: vi.fn(),
    once: (event: string, run: () => void) => { if (event === "will-quit") host.quit.push(run); } },
  safeStorage: { isEncryptionAvailable: () => true, encryptString: (value: string) => Buffer.from(value), decryptString: (value: Buffer) => value.toString() },
  BrowserWindow: { getAllWindows: () => [] }, dialog: {},
}));
vi.mock("../ipc/events", () => ({ emitEvent: host.emit }));
vi.mock("node:fs", async importOriginal => {
  const real = await importOriginal<typeof import("node:fs")>();
  return { ...real, existsSync: (path: string) => String(path).includes("binaries/zeros-engine-") || real.existsSync(path) };
});
vi.mock("node:child_process", async importOriginal => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return { ...real,
    execFileSync: (file: string, ...args: unknown[]) => file === "/usr/sbin/ioreg" ? host.hardware() : Reflect.apply(real.execFileSync, real, [file, ...args]),
    execFile: (_file: string, args: string[], _options: unknown, done: (error: Error | null, stdout: string) => void) =>
      args.includes("stop") ? void host.stop(args).then((error: Error | null) => done(error, "")) : done(null, ""),
    spawn: (file: string, ...args: unknown[]) => file === process.execPath ? Reflect.apply(real.spawn, real, [file, ...args]) : host.launch(...args),
  };
});

// The Linux fixture uses private file storage. Never open the login Keychain in CI.
describe.runIf(process.platform === "linux")("Local lifetime recovery", () => {
  let desktop: LifetimeDesktop;
  let sidecar: typeof import("../sidecar");
  let root = "";
  let refresh = vi.fn();
  let warnings: string[] = [];

  const window = async () => {
    vi.resetModules();
    sidecar = await import("../sidecar");
    Object.defineProperty(process, "platform", { value: "darwin" });
    try { sidecar.configureLocalLifetime(refresh); }
    finally { Object.defineProperty(process, "platform", { value: host.platform }); }
    root = sidecar.defaultProjectRoot();
  };
  const service = ([kind]: string[]) => kind === "engine";
  const fake = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  /** This launch has ended. Nothing runs until the next one, so its wait can pass at once. */
  const failedLaunch = async (count: number) => {
    await vi.waitFor(() => expect(desktop.launched.length).toBeGreaterThanOrEqual(count), { timeout: 20_000 });
    const { child } = desktop.launched[count - 1]!;
    if (child.exitCode === null) await once(child, "exit");
    for (const end = performance.now() + 10_000; desktop.launched.length === count && performance.now() < end;) {
      await vi.advanceTimersByTimeAsync(250);
      await new Promise(resolve => setImmediate(resolve));
    }
    expect(desktop.launched.length).toBe(count + 1);
  };
  const ownEngine = () => vi.waitFor(() => {
    expect(desktop.kinds.at(-1)).toBe("serve");
    expect(sidecar.currentPort()).not.toBeNull();
    expect(desktop.owner?.mode).toBe("sidecar");
  }, { timeout: 20_000 });

  beforeAll(async () => {
    desktop = new LifetimeDesktop();
    host.home = desktop.directory;
    host.launch.mockImplementation((args: string[]) => desktop.start(args));
    host.stop.mockImplementation(async (args: string[]) => await desktop.command(...args) === 0 ? null : new Error("Not stopped"));
    host.hardware.mockReturnValue('"IOPlatformUUID" = "' + desktop.hardware + '"');
    await desktop.build();
  }, 30_000);
  afterAll(() => desktop.remove());
  beforeEach(() => {
    refresh = vi.fn();
    warnings = [];
    host.emit.mockClear();
    vi.spyOn(process, "cwd").mockReturnValue(desktop.directory);
    vi.spyOn(console, "warn").mockImplementation((...line: unknown[]) => { warnings.push(line.join(" ")); });
  });
  afterEach(async () => {
    vi.useRealTimers();
    sidecar.shutdown();
    for (const quit of host.quit.splice(0)) quit();
    await desktop.clear(root);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }, 30_000);

  it.each([["with", "1"], ["without", undefined]])("starts no engine again while the app quits completely, %s the control", async (_, control) => {
    desktop.reset(control);
    desktop.store.commit({ independent: true, root: desktop.directory });
    await window();
    await sidecar.spawnEngine(root);
    const { holdQuitForConfirm, installQuitConfirmHost } = await import("../quit-confirm");
    const quit = vi.fn();
    installQuitConfirmHost({
      engine: { remembered: () => "stop", remember: () => {}, stop: sidecar.profileOwnerStop()! },
      ask: async () => ({ quit: false, dontAskAgain: false }), quit, saveAsking: () => {},
    }, true);
    const attached = once(desktop.launched[0]!.child, "exit");
    expect(holdQuitForConfirm({ preventDefault: () => {} })).toBe(true);
    await attached;
    await expect(sidecar.ensureEngineRunning()).rejects.toThrow(/shutting down/);
    await vi.waitFor(() => expect(quit).toHaveBeenCalledOnce(), { timeout: 10_000 });
    expect(desktop.kinds).toEqual(["engine attach"]);
    expect(desktop.owner).toBeNull();
  }, 30_000);

  describe("a service that cannot start", () => {
    it.each([["a live switch", "1"], ["a later launch", undefined]])("gives the window its own engine after three failed starts: %s", async (when, control) => {
      desktop.reset(control);
      if (!control) desktop.store.commit({ independent: true, root: desktop.directory });
      await window();
      if (control) await sidecar.spawnEngine(root);
      desktop.program = args => service(args) ? null : desktop.cli;
      const before = desktop.launched.length;
      fake();
      if (control) process.emit("SIGUSR2");
      else void sidecar.spawnEngine(root).catch(() => {});
      for (const attempt of [1, 2, 3]) await failedLaunch(before + attempt);
      await ownEngine();
      expect(desktop.kinds, when).toEqual([...control ? ["serve"] : [], "engine attach", "engine attach", "engine attach", "serve"]);
      expect(desktop.store.read()).toMatchObject({ independent: false });
      expect(sidecar.profileOwnerStop()).toBeUndefined();
      expect(refresh).toHaveBeenCalled();
      expect(host.emit).toHaveBeenLastCalledWith("engine-restarted", sidecar.currentPort());
      expect(warnings.filter(line => line.includes("service"))).toEqual([
        "[Zeros] The Local engine service failed to start three times. It is switched off, and this window uses its own engine.",
      ]);
    }, 60_000);

    it("gives the window its own engine for this session when the choice cannot be saved", async () => {
      desktop.reset(undefined);
      desktop.store.commit({ independent: true, root: desktop.directory });
      await window();
      desktop.program = args => service(args) ? null : desktop.cli;
      const rename = fs.renameSync;
      vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
        if (to === join(desktop.data, "engine-lifetime.json")) throw new Error("Interrupted preference write");
        rename(from, to);
      });
      fake();
      void sidecar.spawnEngine(root).catch(() => {});
      for (const attempt of [1, 2, 3]) await failedLaunch(attempt);
      await ownEngine();
      vi.useRealTimers();
      expect(desktop.store.read()).toMatchObject({ independent: true });
      expect(warnings.filter(line => line.includes("service"))).toEqual([
        "[Zeros] The Local engine service failed to start three times. This window uses its own engine, but the choice could not be saved.",
      ]);
      expect(sidecar.profileOwnerStop()).toBeUndefined();
      await sidecar.spawnEngine(root);
      expect(desktop.kinds.slice(3)).toEqual(["serve", "serve"]);
    }, 60_000);

    it("never counts a start while somebody holds the profile", async () => {
      desktop.reset(undefined);
      desktop.store.commit({ independent: true, root: desktop.directory });
      await window();
      // The same module graph as the window's, which knows this process as an owner.
      const { claimProfile } = await import("../../src/engine/profile-owner");
      const holder = claimProfile(desktop.data, "service");
      try {
        desktop.program = args => service(args) ? null : desktop.cli;
        fake();
        void sidecar.spawnEngine(root).catch(() => {});
        for (const attempt of [1, 2, 3, 4]) await failedLaunch(attempt);
        holder.verify();
      } finally { holder.release(); }
      await failedLaunch(5);
      await failedLaunch(6);
      expect(new Set(desktop.kinds)).toEqual(new Set(["engine attach"]));
      expect(desktop.store.read()).toMatchObject({ independent: true });
      await failedLaunch(7);
      await ownEngine();
      expect(desktop.launched).toHaveLength(8);
    }, 60_000);

    it("starts counting again once a service was ready", async () => {
      desktop.reset(undefined);
      desktop.store.commit({ independent: true, root: desktop.directory });
      await window();
      desktop.program = () => desktop.launched.length < 2 ? null : desktop.cli;
      fake();
      void sidecar.spawnEngine(root).catch(() => {});
      await failedLaunch(1);
      await failedLaunch(2);
      await vi.waitFor(() => expect(sidecar.currentPort()).not.toBeNull(), { timeout: 20_000 });
      expect(desktop.owner?.mode).toBe("service");
      const { child } = desktop.launched[2]!;
      process.kill(desktop.owner!.pid, "SIGKILL");
      if (child.exitCode === null) await once(child, "exit");
      desktop.program = args => service(args) ? null : desktop.cli;
      void sidecar.spawnEngine(root).catch(() => {});
      await failedLaunch(4);
      await failedLaunch(5);
      expect(new Set(desktop.kinds)).toEqual(new Set(["engine attach"]));
      expect(desktop.store.read()).toMatchObject({ independent: true });
      await failedLaunch(6);
      await ownEngine();
      expect(desktop.launched).toHaveLength(7);
    }, 60_000);
  });
});
