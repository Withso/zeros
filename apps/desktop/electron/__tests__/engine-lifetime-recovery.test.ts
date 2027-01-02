import fs from "node:fs";
import type { ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { lifetimeChannel } from "../local-engine-lifetime";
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

it("asks an engine later that is in use but not listening yet", async () => {
  const child = Object.assign(new EventEmitter(), { stdin: { writable: true }, exitCode: null as number | null, signalCode: null });
  const own = lifetimeChannel(child as unknown as ChildProcess, true);
  expect(await own.stop()).toBe("busy");
  expect(await lifetimeChannel(child as unknown as ChildProcess).stop()).toBe("lost");
  const clock = vi.spyOn(performance, "now").mockReturnValue(performance.now() + 31_000);
  expect(await own.stop()).toBe("lost");
  clock.mockRestore();
  child.exitCode = 0;
  expect(await own.stop()).toBe("lost");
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

  describe("a switch that waits for work to end", () => {
    const folder = (name: string) => {
      const path = join(desktop.data, name);
      fs.mkdirSync(path);
      return path;
    };
    const settled = async <T>(promise: Promise<T>): Promise<T> => {
      let done = false;
      const end = () => { done = true; };
      promise.then(end, end);
      await vi.waitFor(() => expect(done).toBe(true), { timeout: 15_000 });
      return promise;
    };
    /** Lets time pass without waiting for it, for as long as the check fails. */
    const passUntil = async (check: () => boolean) => {
      for (const end = performance.now() + 15_000; !check() && performance.now() < end;) {
        await vi.advanceTimersByTimeAsync(500);
        await new Promise(resolve => setImmediate(resolve));
      }
      expect(check()).toBe(true);
    };
    const answersBusy = (engine = desktop.latest, more = 0) =>
      vi.waitFor(() => expect(engine.busy).toBeGreaterThan(more), { timeout: 15_000 });
    const switched = (mode: string) => vi.waitFor(() => {
      expect(desktop.owner?.mode).toBe(mode);
      expect(sidecar.currentPort()).not.toBeNull();
      expect(!!sidecar.profileOwnerStop()).toBe(mode === "service");
    }, { timeout: 20_000 });
    const waitForWork = async (clock = () => {}) => {
      desktop.reset("1");
      await window();
      await sidecar.spawnEngine(root);
      clock();
      desktop.work();
      process.emit("SIGUSR2");
      await answersBusy();
    };

    it.each([["has ended", "SIGKILL"], ["no longer answers", "SIGSTOP"]] as const)("keeps the watchdog, which replaces an engine that %s", async (_, signal) => {
      await waitForWork(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] }));
      sidecar.startWatchdog();
      const { child } = desktop.latest;
      process.kill(child.pid!, signal);
      if (signal === "SIGKILL") await once(child, "exit");
      await passUntil(() => desktop.launched.length > 1);
      await vi.waitFor(() => expect(sidecar.currentPort()).not.toBeNull(), { timeout: 20_000 });
      expect(desktop.kinds).toEqual(["serve", "serve"]);
      expect(sidecar.getEnginePid()).toBe(desktop.latest.child.pid);
      await answersBusy();
      desktop.finish();
      await switched("service");
      expect(desktop.kinds).toEqual(["serve", "serve", "engine attach"]);
    }, 60_000);

    it("restarts the engine and opens another folder as before", async () => {
      await waitForWork();
      const first = desktop.owner!.bootId;
      await settled(sidecar.spawnEngine(root));
      expect(desktop.kinds).toEqual(["serve", "serve"]);
      expect(desktop.owner!.bootId).not.toBe(first);
      await answersBusy();
      const other = folder("other");
      expect(await settled(sidecar.spawnEngine(other))).toBe(sidecar.currentPort());
      expect(desktop.kinds).toEqual(["serve", "serve", "serve"]);
      expect(sidecar.currentRoot()).toBe(other);
      expect(desktop.store.read()).toBeNull();
      await answersBusy();
      desktop.finish();
      await switched("service");
      expect(desktop.launched).toHaveLength(4);
    }, 60_000);

    it("follows the newest request", async () => {
      await waitForWork(fake);
      process.emit("SIGURG");
      await new Promise(resolve => setImmediate(resolve));
      const asked = desktop.latest.asked.length;
      for (let second = 0; second < 5; second++) {
        await vi.advanceTimersByTimeAsync(1_000);
        await new Promise(resolve => setImmediate(resolve));
      }
      expect(desktop.latest.asked).toHaveLength(asked);
      expect(desktop.owner?.mode).toBe("sidecar");
      process.emit("SIGUSR2");
      await answersBusy(desktop.latest, desktop.latest.busy);
      desktop.finish();
      await switched("service");
      expect(desktop.kinds).toEqual(["serve", "engine attach"]);
    }, 60_000);

    it("keeps the request when the engine ends instead of answering", async () => {
      desktop.reset("1");
      await window();
      await sidecar.spawnEngine(root);
      desktop.onAsk = child => {
        desktop.onAsk = () => {};
        process.kill(child.pid!, "SIGKILL");
      };
      process.emit("SIGUSR2");
      await switched("service");
      expect(desktop.kinds).toEqual(["serve", "serve", "engine attach"]);
    }, 60_000);

    it("asks again at once for a request that came with the answer", async () => {
      desktop.reset("1");
      await window();
      await sidecar.spawnEngine(root);
      desktop.work();
      fake();
      desktop.onBusy = () => {
        desktop.onBusy = () => {};
        desktop.finish();
        process.emit("SIGURG");
        process.emit("SIGUSR2");
      };
      process.emit("SIGUSR2");
      // The clock stands still, so a wait of any length would never end.
      for (const end = performance.now() + 5_000; desktop.latest.asked.length < 2 && performance.now() < end;)
        await new Promise(resolve => setImmediate(resolve));
      expect(desktop.launched[0]!.asked).toHaveLength(2);
      await switched("service");
      expect(desktop.kinds).toEqual(["serve", "engine attach"]);
    }, 60_000);

    it("honours a request from the last step right after it", async () => {
      desktop.reset("1");
      await window();
      await sidecar.spawnEngine(root);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      desktop.onLaunch = () => {
        desktop.onLaunch = () => {};
        process.emit("SIGURG");
      };
      let ready = Infinity;
      host.emit.mockImplementationOnce(() => { ready = Date.now(); });
      process.emit("SIGUSR2");
      await vi.waitFor(() => expect(desktop.launched).toHaveLength(3), { timeout: 20_000 });
      expect(desktop.launched[1]!.asked).toHaveLength(1);
      expect(desktop.launched[1]!.asked[0]! - ready).toBeLessThan(500);
      await switched("sidecar");
      expect(desktop.kinds).toEqual(["serve", "engine attach", "serve"]);
    }, 60_000);

    it("opens another folder after the last step", async () => {
      desktop.reset("1");
      desktop.store.commit({ independent: true, root: desktop.directory });
      await window();
      await sidecar.spawnEngine(root);
      const other = folder("other");
      let opened: Promise<number> | undefined;
      desktop.onLaunch = () => {
        desktop.onLaunch = () => {};
        opened = sidecar.spawnEngine(other);
        opened.catch(() => {});
      };
      process.emit("SIGURG");
      await vi.waitFor(() => expect(opened).toBeDefined(), { timeout: 15_000 });
      expect(await settled(opened!)).toBe(sidecar.currentPort());
      expect(sidecar.currentRoot()).toBe(other);
      expect(desktop.kinds).toEqual(["engine attach", "serve", "serve"]);
      expect(desktop.store.read()).toMatchObject({ independent: false });
    }, 60_000);

    it("leaves no timer and no engine behind when the app quits", async () => {
      await waitForWork(fake);
      const { child, asked } = desktop.latest, before = asked.length;
      sidecar.shutdown();
      await once(child, "exit");
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(asked).toHaveLength(before);
      expect(desktop.launched).toHaveLength(1);
      expect(desktop.owner).toBeNull();
    }, 60_000);
  });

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
