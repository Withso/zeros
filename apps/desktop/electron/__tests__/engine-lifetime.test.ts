import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { once } from "node:events";
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { WebSocket } from "ws";
import Database from "better-sqlite3";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { MIGRATIONS, latestSchemaVersion } from "../../src/engine/db/migrations";
import { MCP_VAULT_ACCOUNT } from "../../src/engine/agents/gateway/vault-persist";
import { lifetimeStore } from "../local-engine-lifetime";
import { claimProfile, inspectProfileOwner } from "../../src/engine/profile-owner";

const host = vi.hoisted(() => ({
  rotationSaved: false, home: "", emit: vi.fn(), quit: vi.fn(), runs: [] as string[], platform: process.platform,
  launch: vi.fn(), hardware: vi.fn(), mode: { IS_DEV: true, IS_PACKAGED: false, IS_LOCAL_DEVELOPMENT: true },
}));
vi.mock("../runtime-mode", () => host.mode);
vi.mock("electron", () => ({
  app: { getPath: () => host.home, getVersion: () => "0.2.0", on: vi.fn(), once: (_event: string, fn: () => void) => { if (_event === "will-quit") host.quit = vi.fn(fn); } },
  safeStorage: { isEncryptionAvailable: () => true, encryptString: (value: string) => {
    if (value.includes("detached-rotation")) host.rotationSaved = true;
    return Buffer.from(value);
  }, decryptString: (value: Buffer) => value.toString() }, BrowserWindow: { getAllWindows: () => [] }, dialog: {},
}));
vi.mock("../ipc/events", () => ({ emitEvent: host.emit }));
vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, existsSync: (p: string) => String(p).includes("binaries/zeros-engine-") || fs.existsSync(p) };
});
vi.mock("node:child_process", async importOriginal => {
  const cp = await importOriginal<typeof import("node:child_process")>();
  return { ...cp,
    execFileSync: (file: string, ...args: unknown[]) => file === "/usr/sbin/ioreg" ? host.hardware() : Reflect.apply(cp.execFileSync, cp, [file, ...args]),
    execFile: (_cmd: string, _args: string[], _options: unknown, done: (error: null, stdout: string) => void) => done(null, ""),
    spawn: (cmd: string, ...args: unknown[]) => cmd === process.execPath
      ? Reflect.apply(cp.spawn, cp, [cmd, ...args]) : host.launch(...args),
  };
});

const directory = process.platform === "linux" ? mkdtempSync("/tmp/zl-") : "";
let port: string;
const cli = join(directory, "cli.cjs");
const data = join(directory, "data");
const project = join(directory, "project");
const env = {
  PATH: "/usr/bin:/bin", HOME: directory, CI: "true", ZEROS_DATA_DIR: data,
  ZEROS_CHANNEL: "dev", ZEROS_DEV: "1", ZEROS_LOCAL_DEVELOPMENT: "1", ZEROS_INSTANCE: "1234567890abcdef",
  ZEROS_CONTROL_FD: "3", ZEROS_PARENT_PID: String(process.pid), ZEROS_REQUIRE_ACCOUNT: "0",
};

function populate() {
  const db = new Database(join(data, "zeros.db"));
  db.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL DEFAULT (datetime('now')))");
  for (const m of MIGRATIONS.filter(m => m.version <= 53)) {
    if (m.version !== 22 && m.up) db.exec(m.up);
    db.prepare("INSERT INTO schema_migrations(version,name) VALUES (?,?)").run(m.version, m.name);
  }
  db.transaction(() => {
    for (let i = 1; i <= 90; ++i) {
      const placement = i % 3 === 0 ? "cloud" : "local";
      const folder = placement === "cloud" ? "cloud://org/" + i : join(project, String(i));
      db.prepare(`INSERT INTO workspaces(id,canonical_id,repo_slug,repo_root,base_branch,status,created_at,branch,path,organization_id,placement)
        VALUES(?,?,'test',?,'main','in-progress',1,?,?,?,?)`).run(String(i), randomUUID(), project, String(i), folder, i % 3 === 1 ? null : "org", placement);
      db.prepare("INSERT INTO chats(id,folder,workspace_id,kind,title,agent_id) VALUES (?,?,?,'chat',?,'claude')")
        .run(String(i), folder, String(i), "chat-" + i);
      db.prepare("INSERT INTO chat_messages(chat_id,msg_id,ord,kind,payload,content,created_at,rev) VALUES (?,?,1,'text',?,?,1,?)")
        .run(String(i), String(i), JSON.stringify({ text: "saved-" + i }), "saved-" + i, i);
    }
  })();
  db.close();
}

async function writeChat(sidecar: typeof import("../sidecar"), id: string) {
  const socket = new WebSocket(`ws://127.0.0.1:${sidecar.currentPort()}/ws?token=${encodeURIComponent(sidecar.currentLocalToken())}`);
  try {
    const accepted = await new Promise<boolean>(resolve => {
      const request = randomUUID();
      const timer = setTimeout(() => resolve(false), 5000);
      const done = (ok: boolean) => { clearTimeout(timer); resolve(ok); };
      socket.on("error", () => done(false));
      socket.on("message", frame => {
        const msg = JSON.parse(frame.toString());
        if (msg.type === "ENGINE_READY") {
          const send = (fields: object) => socket.send(JSON.stringify({ timestamp: Date.now(), source: "browser", ...fields }));
          send({ id: randomUUID(), type: "CONNECTED", capabilities: [], protocolVersion: 3 });
          send({ id: request, type: "WORKSPACE_REQUEST", op: "chats.upsert",
            params: { chat: { id, folder: project, title: id, createdAt: 5, updatedAt: 5 } } });
        }
        if (msg.requestId === request) done(msg.type === "WORKSPACE_RESPONSE" && msg.result?.ok);
      });
    });
    expect(accepted).toBe(true);
  } finally { socket.terminate(); }
}

function verifyRows(live: string[] = []) {
  const db = new Database(join(data, "zeros.db"), { readonly: true });
  try {
    for (const id of live) expect(db.prepare("SELECT title FROM chats WHERE id=?").pluck().get(id)).toBe(id);
    expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
    expect(db.prepare("SELECT max(version) FROM schema_migrations").pluck().get()).toBe(latestSchemaVersion());
    expect(db.prepare(`SELECT w.organization_id, w.placement, c.title, m.content, m.payload FROM workspaces w
      JOIN chats c ON c.workspace_id=w.id JOIN chat_messages m ON m.chat_id=c.id ORDER BY cast(w.id AS integer)`).raw().all())
      .toEqual(Array.from({ length: 90 }, (_, index) => {
        const i = index + 1;
        return [i % 3 === 1 ? null : "org", i % 3 === 0 ? "cloud" : "local", "chat-" + i, "saved-" + i, JSON.stringify({ text: "saved-" + i })];
      }));
  } finally { db.close(); }
}

// The Linux fixture uses private file storage. Never open the login Keychain in CI.
describe.runIf(process.platform === "linux")("Local lifetime", () => {
  beforeAll(async () => {
    const probe = createServer().listen(0, "127.0.0.1");
    await once(probe, "listening");
    port = String((probe.address() as import("node:net").AddressInfo).port);
    await new Promise<void>(resolve => probe.close(() => resolve()));
    mkdirSync(data);
    mkdirSync(project);
    symlinkSync(resolve("node_modules"), join(directory, "node_modules"));
    populate();
    await build({
      entryPoints: ["apps/desktop/src/cli.ts"], outfile: cli, bundle: true, platform: "node", format: "cjs",
      external: ["bun:sqlite", "better-sqlite3", "node-pty", "@cursor/sdk", "playwright-core"],
      alias: { "jsonc-parser": "jsonc-parser/lib/esm/main.js" }, logLevel: "silent",
      plugins: [{ name: "simulate-mac-admission", setup(builder) {
        builder.onLoad({ filter: /local-lifetime\.ts$/ }, ({ path }) => ({
          contents: readFileSync(path, "utf8").replace("process.platform", '"darwin"'), loader: "ts",
        }));
        // Simulate a provider rotating its entry with no desktop to confirm the write.
        builder.onLoad({ filter: /zeros-engine\.ts$/ }, ({ path }) => ({
          contents: readFileSync(path, "utf8").replace("this.desktopWrite = undefined;", `
            this.desktopWrite = undefined;
            if (require("node:fs").existsSync(${JSON.stringify(join(project, "rotate"))}))
              this.ensureMcpVault().replaceEntry("detached-rotation", {});
          `), loader: "ts",
        }));
      } }],
      define: { "import.meta.url": "entryUrl" },
      banner: { js: 'const entryUrl = require("node:url").pathToFileURL(__filename).href;' },
    });
  }, 30000);
  afterAll(() => rmSync(directory, { recursive: true, force: true }));
  afterEach(() => vi.unstubAllEnvs());

  it("hands the populated profile to the service and back over the live desktop pipes", async () => {
    for (const mode of ["sidecar", "service", "sidecar"] as const) {
      const command = mode === "service" ? ["engine", "attach", "--allow-user-file"] : ["serve"];
      const child = spawn(process.execPath, [cli, ...command, "--root", project, "--local-lifetime", "--port", port], {
        cwd: project, env, stdio: ["pipe", "ignore", "ignore", "pipe"],
      });
      const received = new Set<string>();
      let verifiedBoot: string | undefined;
      createInterface({ input: child.stdio[3] as Readable }).on("line", line => {
        const msg = JSON.parse(line);
        received.add(msg.type);
        if (msg.type === "engine.profileReady") verifiedBoot = msg.bootId;
        if (msg.type === "engine.lifetimeVault")
          child.stdin!.write(JSON.stringify({ type: "host.lifetimeVault", id: msg.id, clean: true }) + "\n");
        if (msg.type === "mcp.vault" && msg.requestId)
          child.stdin!.write(JSON.stringify({ type: "host.mcpVaultPersisted", requestId: msg.requestId, ok: true }) + "\n");
      });
      const exited = once(child, "exit");
      child.stdin!.write('{"type":"host.mcpVault","data":{}}\n');
      try {
        await vi.waitFor(() => expect(received.has("engine.localAuthority")).toBe(true), { timeout: 10000 });
        await vi.waitFor(() => expect(received.has("engine.lifetimeReady")).toBe(true), { timeout: 5000 });
        expect(inspectProfileOwner(data)?.mode).toBe(mode);
        if (mode === "service") expect(verifiedBoot === inspectProfileOwner(data)?.bootId).toBe(true);
        expect(() => claimProfile(data, "sidecar")).toThrow(/busy/);
        child.stdin!.write('{"type":"host.changeLifetime"}\n');
        await vi.waitFor(() => expect(received.has("engine.lifetimeStopped")).toBe(true), { timeout: 5000 });
        expect((await exited)[0]).toBe(0);
        if (mode === "sidecar") expect(received.has("mcp.vault")).toBe(false);
        expect(inspectProfileOwner(data)).toBeNull();
        verifyRows();
      } finally {
        if (child.exitCode === null) child.kill();
        await exited;
        if (inspectProfileOwner(data)?.mode === "service")
          await once(spawn(process.execPath, [cli, "engine", "stop", "--allow-user-file", "--root", project], { env, stdio: "ignore" }), "exit");
      }
    }
  }, 60000);

  it("ignores injected flags and a valid on-disk choice outside trusted Mac Local", async () => {
    const hardware = randomUUID();
    host.hardware.mockReturnValue('"IOPlatformUUID" = "' + hardware + '"');
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    vi.stubEnv("LOCAL_ENGINE_LIFETIME_CONTROL", "1");
    vi.stubEnv("ZEROS_INDEPENDENT_ENGINE", "1");
    const store = lifetimeStore(data, () => hardware);
    store.commit({ independent: true, root: project });
    const before = process.listenerCount("SIGUSR2");
    try {
      for (const channel of ["alpha", "stable", "dev"]) {
        vi.resetModules();
        vi.stubEnv("ZEROS_CHANNEL", channel);
        Object.assign(host.mode, { IS_DEV: false, IS_PACKAGED: true, IS_LOCAL_DEVELOPMENT: false });
        const sidecar = await import("../sidecar");
        Object.defineProperty(process, "platform", { value: "darwin" });
        sidecar.configureLocalLifetime(vi.fn());
        expect(sidecar.profileOwnerStop()).toBeUndefined();
        expect(process.listenerCount("SIGUSR2")).toBe(before);
      }
      expect(host.hardware).not.toHaveBeenCalled();
      Object.assign(host.mode, { IS_DEV: true, IS_PACKAGED: false, IS_LOCAL_DEVELOPMENT: true });
      vi.stubEnv("LOCAL_ENGINE_LIFETIME_CONTROL", undefined);
      vi.stubEnv("ZEROS_INDEPENDENT_ENGINE", undefined);
      vi.resetModules();
      const local = await import("../sidecar");
      const trustedRoot = local.defaultProjectRoot();
      local.configureLocalLifetime(vi.fn());
      expect(local.profileOwnerStop()).toBeDefined();
      expect(local.defaultProjectRoot()).toBe(trustedRoot);
      expect(process.listenerCount("SIGUSR2")).toBe(before);
      expect(host.hardware).toHaveBeenCalledOnce();
      store.commit({ independent: false, root: project });
      expect(local.profileOwnerStop()).toBeDefined();
      vi.stubEnv("ZEROS_INDEPENDENT_ENGINE", "1");
      vi.resetModules();
      const forced = await import("../sidecar");
      forced.configureLocalLifetime(vi.fn());
      expect(forced.profileOwnerStop()).toBeDefined();
      expect(host.hardware).toHaveBeenCalledOnce();
    } finally {
      Object.defineProperty(process, "platform", { value: host.platform });
      Object.assign(host.mode, { IS_DEV: true, IS_PACKAGED: false, IS_LOCAL_DEVELOPMENT: true });
      vi.resetModules();
      host.hardware.mockReset();
      rmSync(join(data, "engine-lifetime.json"), { force: true });
    }
  }, 30000);

  it.each(["round trip", "busy cancellation", "successor", "last request", "timeout", "pending spawn", "cold restart", "clean vault", "saved vault", "dirty vault", "conflict", "late service", "late sidecar", "late disconnect", "unverified"])("serializes desktop signals and spawns: %s", async scenario => {
    vi.resetModules();
    host.runs.length = 0;
    host.emit.mockClear();
    rmSync(join(data, "engine-lifetime.json"), { force: true });
    const cp = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    host.home = directory;
    const hardware = randomUUID();
    host.hardware.mockReturnValue('"IOPlatformUUID" = "' + hardware + '"');
    let stoppedServiceRequests = 0;
    let deliver: (() => void) | undefined;
    let foreign: ReturnType<typeof claimProfile> | undefined;
    let owned: import("node:child_process").ChildProcess | undefined;
    let attachment: import("node:child_process").ChildProcess | undefined;
    host.launch.mockImplementation((args: string[]) => {
      host.runs.push(args[0]!);
      if (scenario === "unverified" && args[0] === "engine") {
        foreign = claimProfile(data, "service");
        process.emit("SIGURG");
        return cp.spawn(process.execPath, ["-e", "process.exit(1)"], {
          cwd: project, env, stdio: ["pipe", "ignore", "ignore", "pipe"], detached: true,
        });
      }
      const child = cp.spawn(process.execPath, [cli, ...args, "--allow-user-file"], {
        cwd: args[args.indexOf("--root") + 1], env, stdio: ["pipe", "ignore", "ignore", "pipe"], detached: true,
      });
      if (args[0] === "engine") attachment = child;
      else owned = child;
      if (scenario.startsWith("late ") && (scenario === "late sidecar") === (args[0] === "serve") && !deliver) {
        const input = child.stdin!;
        const write = input.write.bind(input);
        input.write = ((line: string) => {
          if (!line.includes("host.changeLifetime")) return write(line);
          if (!deliver) deliver = () => write(line);
          return true;
        }) as typeof input.write;
      }
      if (args[0] === "engine" && (scenario === "last request" || scenario === "timeout")) {
        const input = child.stdin!;
        const write = input.write.bind(input);
        input.write = ((line: string) => {
          if (line.includes("host.changeLifetime") && ++stoppedServiceRequests === 1 && scenario === "timeout") return true;
          return write(line);
        }) as typeof input.write;
      }
      if (host.runs.length === 1 && (scenario === "busy cancellation" || scenario === "last request")) {
        const input = child.stdin!;
        const write = input.write.bind(input);
        let busy = true;
        input.write = ((line: string) => {
          if (busy && line.includes("host.changeLifetime")) {
            busy = false;
            child.stdio[3]!.emit("data", '{"type":"engine.lifetimeBusy"}\n');
            process.emit("SIGURG");
            if (scenario === "last request") process.emit("SIGUSR2");
            return true;
          }
          return write(line);
        }) as typeof input.write;
      }
      return child;
    });
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    vi.stubEnv("LOCAL_ENGINE_LIFETIME_CONTROL", "1");
    vi.stubEnv("ZEROS_ENGINE_BASE_PORT", port);
    vi.stubEnv("ZEROS_SHARED_SECRETS_DIR", directory);
    vi.stubEnv("ZEROS_NO_ENGINE_HMR", "1");
    let sidecar = await import("../sidecar");
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(directory);
    const root = sidecar.defaultProjectRoot();
    const refresh = vi.fn();
    try {
      Object.defineProperty(process, "platform", { value: "darwin" });
      sidecar.configureLocalLifetime(refresh);
      Object.defineProperty(process, "platform", { value: host.platform });
      if (scenario === "cold restart") {
        expect(root).not.toBe(project);
        await sidecar.spawnEngine(project);
        process.emit("SIGUSR2");
        await sidecar.spawnEngine(project);
        const boot = inspectProfileOwner(data)?.bootId;
        expect(sidecar.currentRoot()).toBe(root);
        const closed = once(attachment!, "close");
        sidecar.shutdown();
        host.quit();
        await closed;
        vi.resetModules();
        sidecar = await import("../sidecar");
        Object.defineProperty(process, "platform", { value: "darwin" });
        sidecar.configureLocalLifetime(refresh);
        Object.defineProperty(process, "platform", { value: host.platform });
        await sidecar.spawnEngine(sidecar.defaultProjectRoot());
        expect(inspectProfileOwner(data)?.bootId === boot).toBe(true);
        process.emit("SIGURG");
        await sidecar.spawnEngine(root);
        expect(inspectProfileOwner(data)?.mode).toBe("sidecar");
        return;
      }
      const secrets = await import("../secret-store");
      const shared = scenario.endsWith("vault") || scenario === "conflict";
      if (shared) secrets.setSecret(MCP_VAULT_ACCOUNT, JSON.stringify({ initial: {} }));
      await sidecar.spawnEngine(root);
      expect(sidecar.profileOwnerStop()).toBeUndefined();
      if (scenario === "unverified") {
        process.emit("SIGUSR2");
        await expect(sidecar.spawnEngine(root)).rejects.toThrow();
        foreign!.verify();
        const choice = lifetimeStore(data, () => hardware).read();
        expect(choice?.independent).toBe(false);
        expect(choice?.revoked).toBeUndefined();
        return;
      }
      if (shared) {
        const changed = { changed: {} };
        const newer = JSON.stringify({ newer: {} });
        if (scenario !== "clean vault")
          owned!.stdin!.write(JSON.stringify({ type: "host.mcpVault", data: changed }) + "\n");
        if (scenario === "saved vault") {
          owned!.stdio[3]!.emit("data", JSON.stringify({ type: "mcp.vault", data: changed }) + "\n");
          expect(secrets.getSecret(MCP_VAULT_ACCOUNT) === JSON.stringify(changed)).toBe(true);
        }
        if (scenario !== "dirty vault") secrets.setSecret(MCP_VAULT_ACCOUNT, newer);
        if (scenario === "conflict") {
          process.emit("SIGUSR2");
          await expect(sidecar.spawnEngine(root)).rejects.toThrow(/confirm/);
          expect(inspectProfileOwner(data)?.mode).toBe("sidecar");
          owned!.stdio[3]!.emit("data", JSON.stringify({ type: "mcp.vault", data: { changed: {} } }) + "\n");
          expect(secrets.getSecret(MCP_VAULT_ACCOUNT) === newer).toBe(true);
          return;
        }
        process.emit("SIGUSR2");
        await sidecar.spawnEngine(root);
        const expected = scenario === "dirty vault" ? JSON.stringify(changed) : newer;
        expect(secrets.getSecret(MCP_VAULT_ACCOUNT) === expected).toBe(true);
        return;
      }
      if (scenario.startsWith("late ")) {
        const service = scenario !== "late sidecar";
        if (service) {
          process.emit("SIGUSR2");
          await sidecar.spawnEngine(root);
        }
        const old = service ? attachment! : owned!;
        const exited = once(old, "close");
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
          process.emit(service ? "SIGURG" : "SIGUSR2");
          const failed = expect(sidecar.spawnEngine(root)).rejects.toThrow(/confirm/);
          await vi.advanceTimersByTimeAsync(30_000);
          await failed;
        } finally { vi.useRealTimers(); }
        process.emit(service ? "SIGUSR2" : "SIGURG");
        let resolved = false;
        const replacement = sidecar.spawnEngine(root).then(port => { resolved = true; return port; });
        await new Promise(resolve => setImmediate(resolve));
        const premature = resolved;
        if (scenario === "late disconnect") old.kill("SIGKILL");
        else deliver!();
        await exited;
        const port = await replacement;
        expect(premature).toBe(false);
        expect(sidecar.currentPort()).toBe(port);
        expect(inspectProfileOwner(data)?.mode).toBe(service ? "service" : "sidecar");
        expect(sidecar.profileOwnerStop() !== undefined).toBe(service);
        expect(host.emit).toHaveBeenLastCalledWith("engine-restarted", port);
        return;
      }
      if (scenario !== "round trip") {
        process.emit("SIGUSR2");
        await sidecar.spawnEngine(root);
        if (scenario === "busy cancellation") {
          expect(host.runs).toEqual(["serve"]);
          expect(refresh).not.toHaveBeenCalled();
          return;
        }
        if (scenario === "last request") {
          await new Promise(resolve => setImmediate(resolve));
          expect(stoppedServiceRequests).toBe(0);
          expect(host.runs).toEqual(["serve", "engine"]);
          return;
        }
        const original = inspectProfileOwner(data);
        if (scenario === "pending spawn") {
          let release!: () => void;
          sidecar.setEngineSpawnBarrier(new Promise<void>(resolve => { release = resolve; }));
          const pending = sidecar.spawnEngine(root);
          await new Promise(resolve => setImmediate(resolve));
          process.emit("SIGURG");
          release();
          const result = await Promise.all([pending, sidecar.spawnEngine(root)]);
          expect(result).toEqual([sidecar.currentPort(), sidecar.currentPort()]);
          expect(host.runs).toEqual(["serve", "engine", "serve"]);
          return;
        }
        if (scenario === "timeout") {
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
          try {
            process.emit("SIGURG");
            const failed = expect(sidecar.spawnEngine(root)).rejects.toThrow(/confirm/);
            await vi.advanceTimersByTimeAsync(30_000);
            await failed;
            const choice = lifetimeStore(data, () => hardware).read();
            expect(choice?.independent).toBe(false);
            expect(choice?.revoked === original?.bootId).toBe(true);
            expect(inspectProfileOwner(data)?.bootId === original?.bootId).toBe(true);
            vi.advanceTimersByTime(5000);
          } finally { vi.useRealTimers(); }
          await vi.waitFor(() => expect(inspectProfileOwner(data)?.mode).toBe("sidecar"), { timeout: 10000 });
          await sidecar.ensureEngineRunning();
          expect(stoppedServiceRequests).toBe(2);
          expect(host.runs).toEqual(["serve", "engine", "serve"]);
          return;
        }
        const closed = once(attachment!, "close");
        attachment!.kill("SIGKILL");
        await closed;
        await once(spawn(process.execPath, [cli, "engine", "stop", "--allow-user-file", "--root", root], { env, stdio: "ignore" }), "exit");
        const successor = claimProfile(data, "service");
        try {
          process.emit("SIGURG");
          await expect(sidecar.spawnEngine(root)).rejects.toThrow();
          successor.verify();
          const choice = lifetimeStore(data, () => hardware).read();
          expect(choice?.independent).toBe(false);
          expect(choice?.revoked === original?.bootId).toBe(true);
        } finally { successor.release(); }
        return;
      }
      const live: string[] = [];
      for (const [signal, mode] of [["SIGUSR2", "service"], ["SIGURG", "sidecar"]] as const) {
        live.push("live-" + mode);
        await writeChat(sidecar, live.at(-1)!);
        process.emit(signal);
        process.emit(signal);
        const replacement = await sidecar.spawnEngine(root);
        expect(sidecar.currentPort()).toBe(replacement);
        expect(sidecar.currentRoot()).toBe(root);
        expect(host.emit).toHaveBeenLastCalledWith("engine-restarted", replacement);
        expect(inspectProfileOwner(data)?.mode).toBe(mode);
        verifyRows(live);
        expect(!!sidecar.profileOwnerStop()).toBe(mode === "service");
      }
      expect(host.runs).toEqual(["serve", "engine", "serve"]);
      expect(refresh).toHaveBeenCalledTimes(2);

      process.emit("SIGUSR2");
      await sidecar.spawnEngine(root);
      fs.writeFileSync(join(project, "rotate"), "");
      const service = inspectProfileOwner(data);
      expect(service?.mode).toBe("service");
      const closed = once(attachment!, "close");
      attachment!.kill("SIGKILL");
      await closed;
      expect(inspectProfileOwner(data)).toEqual(service);
      process.emit("SIGURG");
      await sidecar.spawnEngine(root);
      expect(inspectProfileOwner(data)?.mode).toBe("sidecar");
      expect(host.runs).toEqual(["serve", "engine", "serve", "engine", "engine", "serve"]);
      expect(host.rotationSaved).toBe(true);

      const rename = fs.renameSync;
      const fault = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
        if (to === join(data, "engine-lifetime.json")) throw new Error("Interrupted preference write");
        rename(from, to);
      });
      try {
        process.emit("SIGUSR2");
        await expect(sidecar.spawnEngine(root)).rejects.toThrow(/previous/);
        expect(fault).toHaveBeenCalled();
        expect(inspectProfileOwner(data)?.mode).toBe("sidecar");
        expect(sidecar.profileOwnerStop()).toBeUndefined();
      } finally { fault.mockRestore(); }
      live.push("before-crash");
      await writeChat(sidecar, "before-crash");
      const crashed = once(owned!, "close");
      owned!.kill("SIGKILL");
      await crashed;
      await sidecar.spawnEngine(root);
      verifyRows(live);
    } finally {
      foreign?.release();
      cwd.mockRestore();
      rmSync(join(project, "rotate"), { force: true });
      Object.defineProperty(process, "platform", { value: host.platform });
      sidecar.shutdown();
      host.quit();
      vi.unstubAllEnvs();
      if (inspectProfileOwner(data)?.mode === "service")
        for (const target of [project, root]) await once(spawn(process.execPath, [cli, "engine", "stop", "--allow-user-file", "--root", target], { env, stdio: "ignore" }), "exit");
      await vi.waitFor(() => expect(inspectProfileOwner(data)).toBeNull(), { timeout: 10000 });
    }
  }, 60000);

  for (const independent of [true, false]) {
    it("recovers the real lock and populated database at each interruption toward " + independent, async () => {
      vi.stubEnv("ZEROS_INSTANCE", env.ZEROS_INSTANCE);
      const store = lifetimeStore(data, () => "fixture");
      const committed = ["renamed", "committed", "launch", "reconnect"];
      for (const step of ["waiting", "flush", "shutdown", "sealed", "released", "partial", "rename", ...committed]) {
        const child = spawn(process.execPath, ["--import", "tsx", "apps/desktop/electron/__tests__/lifetime-crash.ts",
          data, project, independent ? "on" : "off", step], { env, stdio: "ignore" });
        expect((await once(child, "exit"))[1], step).toBe("SIGKILL");
        const enabled = committed.includes(step) ? independent : !independent;
        expect(store.read(), step).toMatchObject({ independent: enabled, root: project });
        const owner = claimProfile(data, enabled ? "service" : "sidecar");
        try {
          expect(() => claimProfile(data, enabled ? "sidecar" : "service")).toThrow(/busy/);
          verifyRows();
        } finally { owner.release(); }
      }
    }, 60000);
  }
});
