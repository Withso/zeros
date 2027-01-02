import fs from "node:fs";
import type { ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MCP_VAULT_ACCOUNT } from "../../src/engine/agents/gateway/vault-persist";
import { id, message } from "../../src/engine/host/__tests__/fixtures/prompt-writes";
import { openMacLedger } from "../../src/engine/host/mac-ledger";
import { promptQueueKey } from "../../src/engine/host/prompt-queue";
import { SqlitePromptStore } from "../../src/engine/host/prompt-store";
import { HostReceiptLedger } from "../../src/engine/host/receipt-ledger";
import { changeLifetime } from "../../src/engine/local-lifetime";
import { claimProfile } from "../../src/engine/profile-owner";
import { lifetimeChannel } from "../local-engine-lifetime";
import { LifetimeDesktop } from "./lifetime-desktop";

const host = vi.hoisted(() => ({ home: "", emit: vi.fn(), launch: vi.fn(), stop: vi.fn(), hardware: vi.fn(), encrypt: vi.fn(), quit: [] as (() => void)[], platform: process.platform }));
vi.mock("../runtime-mode", () => ({ IS_DEV: true, IS_PACKAGED: false, IS_LOCAL_DEVELOPMENT: true }));
vi.mock("electron", () => ({
  app: { getPath: () => host.home, getVersion: () => "0.2.0", on: vi.fn(), off: vi.fn(),
    once: (event: string, run: () => void) => { if (event === "will-quit") host.quit.push(run); } },
  safeStorage: { isEncryptionAvailable: () => true, encryptString: host.encrypt, decryptString: (value: Buffer) => value.toString() },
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
  const request = {} as Parameters<import("../ipc/router").CommandHandler>[1];
  const restart = async () => (await import("../ipc/commands/app")).engineRestart({}, request);
  const ask = (op: string, params: object) => desktop.ask(sidecar.currentPort()!, sidecar.currentLocalToken(), op, params);
  const attached = async (control: string | undefined) => {
    desktop.reset(control);
    desktop.store.commit({ independent: true, root: desktop.directory });
    await window();
    // Loaded now, so that a restart takes its turn at once.
    await import("../ipc/commands/app");
    await sidecar.spawnEngine(root);
    return desktop.owner!.bootId;
  };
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
  /** Lets time pass without waiting for it, for as long as the check fails. */
  const passUntil = async (check: () => boolean) => {
    for (const end = performance.now() + 15_000; !check() && performance.now() < end;) {
      await vi.advanceTimersByTimeAsync(500);
      await new Promise(resolve => setImmediate(resolve));
    }
    expect(check()).toBe(true);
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
    host.hardware.mockReturnValue('"IOPlatformUUID" = "' + desktop.hardware + '"');
    await desktop.build();
  }, 30_000);
  afterAll(() => desktop.remove());
  beforeEach(() => {
    refresh = vi.fn();
    warnings = [];
    host.emit.mockClear();
    host.stop.mockReset().mockImplementation(async (args: string[]) => await desktop.command(...args) === 0 ? null : new Error("Not stopped"));
    host.encrypt.mockReset().mockImplementation((value: string) => Buffer.from(value));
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

  it("keeps the messages that other devices left waiting, in both directions", async () => {
    desktop.reset("1");
    await window();
    const key = Buffer.alloc(32, 7), account = id(60);
    const messages = [message(1), message(2), message(3), { ...message(4), chatId: id(32) }]
      .map((sent, index) => ({ ...sent, prompt: `First line ${index}\n\t“second” 😀  ` }));
    const read = (db: Database.Database) => {
      const store = new SqlitePromptStore(db), receipts = new HostReceiptLedger(db, id(50));
      return {
        chats: store.load(),
        states: messages.map(({ sender }) => store.status(sender.operationId)),
        receipts: messages.map(({ sender }) => receipts.get(sender.operationId)),
      };
    };
    const open = async <T>(run: (ledger: ReturnType<typeof openMacLedger>) => T): Promise<T> => {
      const owner = claimProfile(desktop.data, "service");
      try {
        const ledger = openMacLedger(desktop.data, account, key);
        try { return run(ledger); } finally { ledger.close(); }
      } finally { owner.release(); }
    };
    const { file, sent } = await open(ledger => {
      const receipts = new HostReceiptLedger(ledger.db, ledger.bootId), store = new SqlitePromptStore(ledger.db);
      const { hostId, profileId } = ledger.identity;
      for (const { sender: { operationId, controllerId }, target } of messages) {
        receipts.claim({ hostId, profileId, operationId, controllerId, payloadDigest: "a".repeat(64), target, state: "accepted", recordedAt: 1 });
        receipts.settle(operationId, "succeeded", 2);
      }
      for (const chat of [messages.slice(0, 3), messages.slice(3)]) {
        const { workspaceId, chatId, target } = chat[0]!;
        store.save(promptQueueKey(chat[0]!), { workspaceId, chatId, target, waiting: chat },
          chat.map(({ sender }) => ({ sender, state: "queued", turnId: null })));
      }
      return { file: ledger.db.name, sent: read(ledger.db) };
    });
    expect(sent.chats.map(({ waiting }) => waiting)).toEqual([messages.slice(0, 3), messages.slice(3)]);
    expect(sent.states).toEqual(messages.map(({ sender }) => ({ sender, state: "queued", turnId: null })));
    expect(sent.receipts.map(receipt => receipt?.state)).toEqual(messages.map(() => "succeeded"));
    await sidecar.spawnEngine(root);
    for (const [signal, mode] of [["SIGUSR2", "service"], ["SIGURG", "sidecar"]] as const) {
      process.emit(signal);
      await sidecar.spawnEngine(root);
      expect(desktop.owner?.mode).toBe(mode);
      const db = new Database(file, { readonly: true });
      try { expect(read(db)).toEqual(sent); } finally { db.close(); }
    }
    sidecar.shutdown();
    await vi.waitFor(() => expect(desktop.owner).toBeNull(), { timeout: 15_000 });
    expect(await open(ledger => read(ledger.db))).toEqual(sent);
  }, 60_000);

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

    it("keeps the watchdog, which replaces an engine that has ended before the next question", async () => {
      await waitForWork(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] }));
      const { child, asked } = desktop.latest;
      /** The clock stands still until this holds, so nothing else becomes due. */
      const meanwhile = async (check: () => boolean) => {
        for (const end = performance.now() + 15_000; !check() && performance.now() < end;)
          await new Promise(resolve => setImmediate(resolve));
        expect(check()).toBe(true);
        await new Promise(resolve => setImmediate(resolve));
      };
      const question = async (after: number) => {
        const { busy } = desktop.latest;
        vi.advanceTimersByTime(after);
        await meanwhile(() => desktop.latest.busy > busy);
      };
      await question(1_000);
      vi.advanceTimersByTime(500);
      sidecar.startWatchdog();
      await question(500);
      await question(1_000);
      await question(1_000);
      const before = asked.length;
      process.kill(child.pid!, "SIGKILL");
      await once(child, "exit");
      // The watchdog looks every three seconds, half a second before the next question.
      vi.advanceTimersByTime(500);
      await meanwhile(() => desktop.launched.length > 1);
      expect(asked).toHaveLength(before);
      await vi.waitFor(() => expect(sidecar.currentPort()).not.toBeNull(), { timeout: 20_000 });
      desktop.finish();
      await switched("service");
      expect(desktop.kinds).toEqual(["serve", "serve", "engine attach"]);
    }, 60_000);

    it("keeps the watchdog, which replaces an engine that no longer answers", async () => {
      await waitForWork(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] }));
      sidecar.startWatchdog();
      const { child } = desktop.latest;
      process.kill(child.pid!, "SIGSTOP");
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

    it.each([["while it is asked", 0], ["after it was asked in vain", 31_000]])("restarts an engine that no longer answers, %s, and keeps the request", async (_, later) => {
      await waitForWork(fake);
      process.kill(desktop.latest.child.pid!, "SIGSTOP");
      await passUntil(() => desktop.latest.asked.length > 1);
      await vi.advanceTimersByTimeAsync(later);
      const first = restart();
      first.catch(() => {});
      await passUntil(() => desktop.launched.length > 1);
      expect(await settled(first)).toBe(sidecar.currentPort());
      expect(sidecar.getEnginePid()).toBe(desktop.latest.child.pid);
      expect(await settled(restart())).toBe(sidecar.currentPort());
      expect(desktop.kinds).toEqual(["serve", "serve", "serve"]);
      expect(desktop.store.read()).toBeNull();
      await answersBusy();
      desktop.finish();
      await switched("service");
      expect(desktop.kinds).toEqual(["serve", "serve", "serve", "engine attach"]);
    }, 60_000);

    it.each([["SIGUSR2", "serve", "engine attach", "service"], ["SIGURG", "engine attach", "serve", "sidecar"]] as const)("leaves a restart to the switch once the engine said that it stops: %s", async (signal, before, after, mode) => {
      if (signal === "SIGURG") await attached("1");
      else {
        desktop.reset("1");
        await window();
        await sidecar.spawnEngine(root);
      }
      let restarted: ReturnType<typeof restart> | undefined;
      desktop.latest.child.stdio[3]!.on("data", chunk => {
        if (String(chunk).includes("engine.lifetimeDraining")) restarted = restart();
      });
      process.emit(signal);
      await switched(mode);
      expect(await restarted).toBe(sidecar.currentPort());
      expect(desktop.kinds).toEqual([before, after]);
      expect(host.stop).not.toHaveBeenCalled();
    }, 60_000);

    it.each([["SIGUSR2", "serve", "service"], ["SIGURG", "engine recover", "sidecar"]] as const)("gives up after three engines that ended when asked: %s", async (signal, next, wanted) => {
      if (signal === "SIGURG") await attached("1");
      else {
        desktop.reset("1");
        await window();
        await sidecar.spawnEngine(root);
      }
      const [first] = desktop.kinds;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const ready: number[] = [];
      host.emit.mockImplementation((name: string) => { if (name === "engine-restarted") ready.push(Date.now()); });
      desktop.onAsk = child => { process.kill(child.pid!, "SIGKILL"); };
      process.emit(signal);
      await vi.waitFor(() => expect(ready).toHaveLength(3), { timeout: 25_000 });
      await vi.advanceTimersByTimeAsync(60_000);
      await new Promise(resolve => setImmediate(resolve));
      expect(desktop.kinds).toEqual([first, next, next, next]);
      expect(desktop.launched.map(({ asked }) => asked.length)).toEqual([1, 1, 1, 0]);
      for (const index of [1, 2]) expect(desktop.launched[index]!.asked[0]! - ready[index - 1]!).toBeGreaterThanOrEqual(1_000);
      expect(desktop.latest.child).toMatchObject({ exitCode: null, signalCode: null });
      expect(sidecar.currentPort()).not.toBeNull();
      expect(warnings.filter(line => line.includes("lifetime"))).toEqual([
        "[Zeros] The Local engine ended three times when it was asked to stop. The lifetime switch waits for a new request.",
      ]);
      desktop.onAsk = () => {};
      process.emit(signal);
      await switched(wanted);
      expect(desktop.launched).toHaveLength(5);
    }, 60_000);

    it("counts only engines in a row that ended when asked", async () => {
      desktop.reset("1");
      await window();
      await sidecar.spawnEngine(root);
      fake();
      const answers = ["ends", "ends", "busy", "ends", "ends"];
      desktop.onAsk = child => {
        const answer = answers.shift();
        if (answer === "ends") process.kill(child.pid!, "SIGKILL");
        else if (answer) desktop.work();
      };
      desktop.onBusy = () => { if (fs.existsSync(desktop.working)) desktop.finish(); };
      process.emit("SIGUSR2");
      await vi.waitFor(() => expect(desktop.launched).toHaveLength(6), { timeout: 30_000 });
      await switched("service");
      expect(desktop.kinds).toEqual(["serve", "serve", "serve", "serve", "serve", "engine attach"]);
      expect(warnings.filter(line => line.includes("lifetime"))).toEqual([]);
    }, 60_000);

    it.each([["the window's engine", "SIGUSR2", "sidecar"], ["the service", "SIGURG", "service"]] as const)("says once that %s refused, also after a wait", async (_, signal, mode) => {
      if (signal === "SIGUSR2") await waitForWork(fake);
      else {
        await attached("1");
        fake();
        desktop.work();
        process.emit(signal);
        await answersBusy();
      }
      host.encrypt.mockImplementation(() => { throw new Error("No storage"); });
      await ask("mcp.gateway.setHeaderSecret", { url: "https://mcp.invalid/one", headerName: "X-Fixture", value: "kept" });
      desktop.finish();
      const incomplete = () => warnings.filter(line => line === "[Zeros] Local lifetime switch incomplete.").length;
      await vi.waitFor(() => expect(incomplete()).toBe(1), { timeout: 15_000 });
      const { asked } = desktop.latest, before = asked.length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(asked).toHaveLength(before);
      expect(incomplete()).toBe(1);
      process.emit(signal);
      process.emit(signal);
      await vi.waitFor(() => expect(incomplete()).toBeGreaterThan(1), { timeout: 15_000 });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(incomplete()).toBe(2);
      expect(asked).toHaveLength(before + 1);
      expect(desktop.launched).toHaveLength(1);
      expect(desktop.owner?.mode).toBe(mode);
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

  describe("a window that uses the service", () => {
    /** The guards refuse temporary folders, so this one is in the checkout. Nothing starts an engine in it. */
    const project = resolve("packages/protocol");
    const open = async (path: string) => (await import("../ipc/commands/sidecar")).openProjectFolderPath({ path }, request);
    const attachesAgain = async () => {
      await failedLaunch(desktop.launched.length);
      await vi.waitFor(() => expect(sidecar.currentPort()).not.toBeNull(), { timeout: 20_000 });
    };
    const controls = [["with", "1"], ["without", undefined]] as const;

    it.each(controls)("opens another project on it, %s the control", async (_, control) => {
      const boot = await attached(control);
      const port = sidecar.currentPort(), token = sidecar.currentLocalToken();
      expect(await open(project)).toEqual({ root: project, port });
      const projects = () => host.emit.mock.calls.filter(([name]) => String(name).startsWith("project-"));
      expect(projects()).toEqual([["project-opening", { root: project }], ["project-changed", { root: project, port }]]);
      expect(sidecar.currentRoot()).toBe(root);
      expect(sidecar.currentLocalToken() === token).toBe(true);
      expect(await ask("project.upsert", { repoRoot: project })).toMatchObject({ ok: true, project: { repoRoot: project } });
      expect(await sidecar.spawnEngine(root)).toBe(port);
      expect(desktop.owner!.bootId).toBe(boot);
      expect(desktop.launched).toHaveLength(1);
      await expect(open("/etc")).rejects.toThrow(/system directory/);
      await expect(open(resolve(project, ".."))).rejects.toThrow(/not a project/);
      await expect(open(join(project, "absent"))).rejects.toThrow(/does not exist/);
      expect(projects()).toHaveLength(2);
    }, 60_000);

    it("opens another project while it starts", async () => {
      desktop.reset(undefined);
      desktop.store.commit({ independent: true, root: desktop.directory });
      await window();
      const started = sidecar.spawnEngine(root);
      const [port, opened] = await Promise.all([started, open(project)]);
      expect(opened).toEqual({ root: project, port });
      expect(desktop.kinds).toEqual(["engine attach"]);
    }, 60_000);

    it("opens another project in the last step of a switch to it", async () => {
      desktop.reset("1");
      await window();
      await sidecar.spawnEngine(root);
      let opened: ReturnType<typeof open> | undefined;
      desktop.onLaunch = () => {
        desktop.onLaunch = () => {};
        opened = open(project);
        opened.catch(() => {});
      };
      process.emit("SIGUSR2");
      await vi.waitFor(() => expect(opened).toBeDefined(), { timeout: 15_000 });
      expect(await opened).toEqual({ root: project, port: sidecar.currentPort() });
      expect(desktop.kinds).toEqual(["serve", "engine attach"]);
      expect(desktop.owner?.mode).toBe("service");
    }, 60_000);

    it.each(controls)("restarts it with its saves, %s the control", async (_, control) => {
      const boot = await attached(control);
      const databases = () => fs.readdirSync(desktop.data).filter(name => name.startsWith("zeros.db")).sort();
      const secrets = await import("../secret-store");
      expect(databases()).toContain("zeros.db-wal");
      await ask("project.upsert", { repoRoot: project, name: "Kept" });
      await ask("mcp.gateway.setHeaderSecret", { url: "https://mcp.invalid/one", headerName: "X-Fixture", value: "kept" });
      let found: unknown;
      desktop.onLaunch = () => {
        found = { owner: desktop.owner, databases: databases(), saved: secrets.getSecret(MCP_VAULT_ACCOUNT)?.includes("kept") };
      };
      const port = await restart();
      expect(found).toEqual({ owner: null, databases: ["zeros.db"], saved: true });
      expect(port).toBe(sidecar.currentPort());
      expect(host.emit).toHaveBeenLastCalledWith("engine-restarted", port);
      expect(desktop.owner).toMatchObject({ mode: "service" });
      expect(desktop.owner!.bootId).not.toBe(boot);
      expect(sidecar.currentRoot()).toBe(root);
      expect(desktop.kinds).toEqual(["engine attach", "engine attach"]);
      expect(await ask("project.list", {})).toMatchObject({ projects: [expect.objectContaining({ repoRoot: project, name: "Kept" })] });
      expect(desktop.store.read()).toMatchObject({ independent: true });
    }, 60_000);

    it("starts one service for a restart, a project and a page that ask together", async () => {
      const boot = await attached(undefined);
      const restarted = restart();
      restarted.catch(() => {});
      await vi.waitFor(() => expect(host.stop).toHaveBeenCalled());
      const answers = await Promise.all([restarted, restart(), sidecar.spawnEngine(project), sidecar.ensureEngineRunning()]);
      expect(answers[0]).toBe(sidecar.currentPort());
      expect(answers[1]).toBe(answers[0]);
      expect(answers[2]).toBe(answers[0]);
      expect(desktop.owner!.bootId).not.toBe(boot);
      expect(host.stop).toHaveBeenCalledOnce();
      expect(desktop.launched).toHaveLength(2);
    }, 60_000);

    it("stays attached when a save cannot be confirmed", async () => {
      const boot = await attached(undefined);
      const pid = sidecar.getEnginePid(), port = sidecar.currentPort();
      host.encrypt.mockImplementation(() => { throw new Error("No storage"); });
      await ask("mcp.gateway.setHeaderSecret", { url: "https://mcp.invalid/one", headerName: "X-Fixture", value: "kept" });
      await expect(restart()).rejects.toThrow("The engine did not confirm that it stopped.");
      expect(host.emit).not.toHaveBeenCalledWith("engine-restarted", expect.anything());
      expect(desktop.owner!.bootId).toBe(boot);
      expect(sidecar.getEnginePid()).toBe(pid);
      expect(sidecar.currentPort()).toBe(port);
      expect(await ask("project.list", {})).toMatchObject({ projects: [] });
      host.encrypt.mockImplementation((value: string) => Buffer.from(value));
      await restart();
      expect(desktop.owner!.bootId).not.toBe(boot);
      expect((await import("../secret-store")).getSecret(MCP_VAULT_ACCOUNT)).toContain("kept");
    }, 60_000);

    it("attaches again when it ends without a confirmation", async () => {
      const boot = await attached(undefined);
      const { child } = desktop.latest;
      fake();
      host.stop.mockImplementationOnce(async () => {
        process.kill(desktop.owner!.pid, "SIGKILL");
        if (child.exitCode === null) await once(child, "exit");
        return new Error("Not stopped");
      });
      await expect(restart()).rejects.toThrow("The engine did not confirm that it stopped.");
      await attachesAgain();
      expect(desktop.kinds).toEqual(["engine attach", "engine attach"]);
      expect(desktop.owner).toMatchObject({ mode: "service" });
      expect(desktop.owner!.bootId).not.toBe(boot);
      expect(host.emit).toHaveBeenLastCalledWith("engine-restarted", sidecar.currentPort());
    }, 60_000);

    it("never stops a service that followed the one it knows", async () => {
      const boot = await attached(undefined);
      let successor = "", exit: number | null = null;
      fake();
      host.stop.mockImplementationOnce(async (args: string[]) => {
        expect(await desktop.command("engine", "stop", "--root", root)).toBe(0);
        successor = await desktop.service(root);
        exit = await desktop.command(...args);
        return new Error("Not stopped");
      });
      await expect(restart()).rejects.toThrow("The engine did not confirm that it stopped.");
      expect(exit).not.toBe(0);
      expect(successor).not.toBe(boot);
      expect(desktop.owner!.bootId).toBe(successor);
      await attachesAgain();
      expect(desktop.owner!.bootId).toBe(successor);
    }, 60_000);

    it("restarts it although a switch waits for its work", async () => {
      const boot = await attached("1");
      desktop.work();
      process.emit("SIGURG");
      await vi.waitFor(() => expect(desktop.latest.busy).toBeGreaterThan(0), { timeout: 15_000 });
      await restart();
      expect(desktop.owner).toMatchObject({ mode: "service" });
      expect(desktop.owner!.bootId).not.toBe(boot);
      desktop.finish();
      await vi.waitFor(() => expect(desktop.owner?.mode).toBe("sidecar"), { timeout: 20_000 });
      const own = desktop.owner!.bootId;
      await sidecar.ensureEngineRunning();
      await restart();
      expect(desktop.owner).toMatchObject({ mode: "sidecar" });
      expect(desktop.owner!.bootId).not.toBe(own);
      expect(desktop.kinds).toEqual(["engine attach", "engine attach", "serve", "serve"]);
      expect(host.stop).toHaveBeenCalledOnce();
    }, 60_000);

    it("restarts it once its answer to a switch is overdue, and keeps the request", async () => {
      let boot = await attached("1");
      const restarted = async () => {
        let port: number | undefined;
        restart().then(started => { port = started as number; }, () => {});
        if (!host.stop.mock.calls.length) await passUntil(() => host.stop.mock.calls.length > 0);
        await vi.waitFor(() => expect(port).toBe(sidecar.currentPort()), { timeout: 20_000 });
        expect(desktop.owner).toMatchObject({ mode: "service" });
        expect(desktop.owner!.bootId).not.toBe(boot);
        boot = desktop.owner!.bootId;
      };
      desktop.work();
      desktop.onAsk = () => false;
      fake();
      process.emit("SIGURG");
      await vi.waitFor(() => expect(desktop.latest.asked).toHaveLength(1));
      desktop.onAsk = () => {};
      await restarted();
      await restarted();
      expect(host.stop).toHaveBeenCalledTimes(2);
      expect(desktop.kinds).toEqual(["engine attach", "engine attach", "engine attach"]);
      desktop.finish();
      await ownEngine();
    }, 60_000);

    /** A service that was asked to end and has not answered yet. Until then it refuses everything else. */
    const asked = async () => {
      const boot = await attached("1");
      desktop.onAsk = () => false;
      process.emit("SIGURG");
      await vi.waitFor(() => expect(desktop.latest.asked).toHaveLength(1));
      desktop.onAsk = () => {};
      let answering = true;
      host.stop.mockImplementationOnce(async (args: string[]) =>
        !answering && await desktop.command(...args) === 0 ? null : new Error("Not stopped"));
      return { boot, answer: () => {
        answering = false;
        desktop.latest.child.stdin!.write(changeLifetime + "\n");
      } };
    };
    /** Everything that needs no answer from the service has happened. */
    const settle = async () => { for (let turn = 0; turn < 50; turn++) await new Promise(resolve => setImmediate(resolve)); };

    it("stops it once for restarts that arrive while it answers a switch", async () => {
      const { boot, answer } = await asked();
      desktop.work();
      const restarts = Promise.allSettled([restart(), restart()]);
      await settle();
      answer();
      const results = await restarts, port = sidecar.currentPort();
      expect(results).toEqual([{ status: "fulfilled", value: port }, { status: "fulfilled", value: port }]);
      expect(host.stop).toHaveBeenCalledOnce();
      expect(desktop.owner).toMatchObject({ mode: "service" });
      expect(desktop.owner!.bootId).not.toBe(boot);
      expect(desktop.kinds).toEqual(["engine attach", "engine attach"]);
    }, 60_000);

    it("restarts it also when the switch is taken back before its answer", async () => {
      const { boot, answer } = await asked();
      desktop.work();
      const restarted = restart();
      await settle();
      process.emit("SIGUSR2");
      answer();
      expect(await restarted).toBe(sidecar.currentPort());
      expect(desktop.owner!.bootId).not.toBe(boot);
      expect(host.stop).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(desktop.store.read()).toMatchObject({ independent: true }), { timeout: 15_000 });
      expect(desktop.kinds).toEqual(["engine attach", "engine attach"]);
    }, 60_000);

    it("leaves the next start to the switch when it answers that it stops", async () => {
      const { answer } = await asked();
      const restarts = Promise.all([restart(), restart()]);
      await settle();
      answer();
      const [first, second] = await restarts;
      expect([first, second]).toEqual([sidecar.currentPort(), sidecar.currentPort()]);
      expect(desktop.owner?.mode).toBe("sidecar");
      expect(desktop.kinds).toEqual(["engine attach", "serve"]);
      expect(host.stop).not.toHaveBeenCalled();
    }, 60_000);

    it("reports a refused stop, and never repeats it while the switch asks on", async () => {
      const boot = await attached("1");
      desktop.work();
      fake();
      process.emit("SIGURG");
      await vi.waitFor(() => expect(desktop.latest.busy).toBeGreaterThan(0), { timeout: 15_000 });
      host.encrypt.mockImplementation(() => { throw new Error("No storage"); });
      await ask("mcp.gateway.setHeaderSecret", { url: "https://mcp.invalid/one", headerName: "X-Fixture", value: "kept" });
      const stop = host.stop.getMockImplementation()!;
      host.stop.mockImplementation(async (args: string[]) => {
        const refused = await stop(args);
        // Long enough for the next question to become due.
        await vi.advanceTimersByTimeAsync(1_500);
        return refused;
      });
      let refused: Error | undefined;
      restart().catch((error: Error) => { refused = error; });
      await vi.waitFor(() => expect(refused || host.stop.mock.calls.length > 1).toBeTruthy(), { timeout: 20_000 });
      expect(refused?.message).toBe("The engine did not confirm that it stopped.");
      host.encrypt.mockImplementation((value: string) => Buffer.from(value));
      const { busy } = desktop.latest;
      await vi.waitFor(() => expect(desktop.latest.busy).toBeGreaterThan(busy + 1), { timeout: 20_000 });
      expect(host.stop).toHaveBeenCalledOnce();
      expect(desktop.owner!.bootId).toBe(boot);
      expect(desktop.kinds).toEqual(["engine attach"]);
      desktop.finish();
      await ownEngine();
    }, 60_000);

    it("keeps running when the app quits before it answered", async () => {
      const { boot } = await asked();
      desktop.work();
      const refused = expect(restart()).rejects.toThrow();
      await settle();
      const { child } = desktop.latest;
      sidecar.shutdown();
      if (child.exitCode === null && child.signalCode === null) await once(child, "exit");
      await refused;
      await settle();
      expect(host.stop).not.toHaveBeenCalled();
      expect(desktop.owner!.bootId).toBe(boot);
      expect(desktop.kinds).toEqual(["engine attach"]);
    }, 60_000);

    it("stays attached when it answers neither a switch nor a restart", async () => {
      const boot = await attached("1");
      const pid = sidecar.getEnginePid();
      desktop.onAsk = () => false;
      fake();
      process.emit("SIGURG");
      await vi.waitFor(() => expect(desktop.latest.asked).toHaveLength(1));
      host.stop.mockResolvedValueOnce(new Error("Not stopped"));
      let refused: Error | undefined;
      restart().catch((error: Error) => { refused = error; });
      await passUntil(() => refused !== undefined);
      expect(refused!.message).toBe("The engine did not confirm that it stopped.");
      expect(desktop.owner!.bootId).toBe(boot);
      expect(sidecar.getEnginePid()).toBe(pid);
      expect(desktop.store.read()).toMatchObject({ independent: false, revoked: boot });
      const again = restart();
      again.catch(() => {});
      await passUntil(() => desktop.launched.length > 1);
      await ownEngine();
      expect(await again).toBe(sidecar.currentPort());
      expect(desktop.kinds).toEqual(["engine attach", "serve"]);
    }, 60_000);

    it("leaves a window alone that never used it", async () => {
      desktop.reset(undefined);
      await window();
      await sidecar.spawnEngine(root);
      await restart();
      expect(desktop.kinds).toEqual(["serve", "serve"]);
      expect(host.stop).not.toHaveBeenCalled();
    }, 60_000);
  });

  describe("a service that did not confirm its end and runs an earlier version", () => {
    const left = async (program = desktop.earlierCli) => {
      desktop.reset(undefined);
      await window();
      const boot = await desktop.service(root, program);
      desktop.store.commit({ independent: false, root, revoked: boot });
      await window();
      return boot;
    };
    const recover = async (boot: string) => {
      const child = desktop.start(["engine", "recover", "--owner-boot", boot, "--root", root, "--port", desktop.port, "--local-lifetime"]);
      return (await once(child, "exit"))[0] as number | null;
    };

    it("is ended when idle, and the window gets its own engine", async () => {
      await left();
      expect(await sidecar.spawnEngine(root)).toBe(sidecar.currentPort());
      expect(desktop.kinds).toEqual(["engine recover", "serve"]);
      expect(desktop.owner?.mode).toBe("sidecar");
      expect(sidecar.profileOwnerStop()).toBeUndefined();
      expect(desktop.store.read()).toEqual({ independent: false, root, revoked: undefined });
    }, 60_000);

    it("keeps its work, and ends once that is done", async () => {
      const boot = await left();
      desktop.work();
      const started = sidecar.spawnEngine(root);
      await vi.waitFor(() => expect(desktop.questions).toBeGreaterThan(1), { timeout: 15_000 });
      expect(desktop.owner!.bootId).toBe(boot);
      desktop.finish();
      expect(await started).toBe(sidecar.currentPort());
      expect(desktop.kinds).toEqual(["engine recover", "serve"]);
      expect(desktop.owner?.mode).toBe("sidecar");
    }, 60_000);

    it("is asked by the next try when its work takes longer than one", async () => {
      const boot = await left();
      desktop.work();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      void sidecar.spawnEngine(root).catch(() => {});
      await vi.waitFor(() => expect(desktop.questions).toBeGreaterThan(0), { timeout: 15_000 });
      await passUntil(() => desktop.launched.length === 2);
      const before = desktop.questions;
      await vi.waitFor(() => expect(desktop.questions).toBeGreaterThan(before), { timeout: 15_000 });
      expect(desktop.owner!.bootId).toBe(boot);
      desktop.finish();
      await ownEngine();
      expect(desktop.kinds).toEqual(["engine recover", "engine recover", "serve"]);
      expect(desktop.store.read()).toEqual({ independent: false, root, revoked: undefined });
    }, 60_000);

    it("is the only one that is ended, and nothing takes its place", async () => {
      const boot = await left();
      expect(await recover("00000000-0000-4000-8000-000000000000")).not.toBe(0);
      expect(desktop.owner!.bootId).toBe(boot);
      desktop.store.commit({ independent: false, root, revoked: "00000000-0000-4000-8000-000000000000" });
      await window();
      desktop.launched.length = 0;
      await expect(sidecar.spawnEngine(root)).rejects.toThrow(/Another owner/);
      expect(desktop.launched).toHaveLength(0);
      expect(desktop.owner!.bootId).toBe(boot);
      expect(await recover(boot)).toBe(0);
      expect(desktop.owner).toBeNull();
    }, 60_000);

    it("stays when it wrote a newer database or a window uses it", async () => {
      const boot = await left(desktop.newerCli);
      expect(await recover(boot)).not.toBe(0);
      expect(desktop.owner!.bootId).toBe(boot);
      await desktop.clear(root);
      desktop.reset(undefined);
      desktop.store.commit({ independent: true, root });
      await window();
      const port = await sidecar.spawnEngine(root);
      const used = desktop.owner!.bootId;
      expect(await recover(used)).not.toBe(0);
      expect(desktop.owner!.bootId).toBe(used);
      expect(sidecar.currentPort()).toBe(port);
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

    it("starts counting again for a new request", async () => {
      desktop.reset("1");
      await window();
      await sidecar.spawnEngine(root);
      desktop.program = args => service(args) ? null : desktop.cli;
      fake();
      process.emit("SIGUSR2");
      await failedLaunch(2);
      process.emit("SIGURG");
      await failedLaunch(3);
      await ownEngine();
      process.emit("SIGUSR2");
      await vi.waitFor(() => expect(desktop.launched).toHaveLength(5), { timeout: 20_000 });
      await failedLaunch(5);
      expect(desktop.kinds.at(-1)).toBe("engine attach");
      await failedLaunch(6);
      await failedLaunch(7);
      await ownEngine();
      expect(desktop.kinds).toEqual(["serve", "engine attach", "engine attach", "serve",
        "engine attach", "engine attach", "engine attach", "serve"]);
      expect(warnings.filter(line => line.includes("failed to start three times"))).toHaveLength(1);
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
