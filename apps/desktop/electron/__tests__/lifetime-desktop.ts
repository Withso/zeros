import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { vi } from "vitest";
import { WebSocket } from "ws";
import { inspectProfileOwner } from "../../src/engine/profile-owner";
import { lifetimeStore } from "../local-engine-lifetime";

export interface Launched {
  args: string[];
  child: ChildProcess;
  /** When this engine was asked to end, and how often it answered that it works. */
  asked: number[];
  busy: number;
}

/** The real engine program under a private profile, started the way the window starts it. */
export class LifetimeDesktop {
  readonly directory = fs.mkdtempSync("/tmp/zl-");
  readonly cli = join(this.directory, "cli.cjs");
  /** The same program from a release before the last change of the attachment protocol, or after the next schema. */
  readonly earlierCli = join(this.directory, "earlier.cjs");
  readonly newerCli = join(this.directory, "newer.cjs");
  /** While it exists, an engine answers that it still works, and notes here that it was asked. */
  readonly working = join(this.directory, "working");
  readonly hardware = randomUUID();
  readonly launched: Launched[] = [];
  data = "";
  port = "";
  /** The program for the next launches; null starts one that ends at once. */
  program: (args: string[]) => string | null = () => this.cli;
  onLaunch: (args: string[]) => void = () => {};
  /** Runs before an engine is asked to end. False loses the question on the way. */
  onAsk: (child: ChildProcess) => boolean | void = () => {};
  /** Runs before the window hears that an engine still works. */
  onBusy: () => void = () => {};

  async build(): Promise<void> {
    const probe = createServer().listen(0, "127.0.0.1");
    await once(probe, "listening");
    this.port = String((probe.address() as AddressInfo).port);
    await new Promise<void>(done => probe.close(() => done()));
    fs.symlinkSync(resolve("node_modules"), join(this.directory, "node_modules"));
    const edit = (path: string, from: string, to: string) => {
      const source = fs.readFileSync(path, "utf8");
      if (!source.includes(from)) throw new Error("The engine source changed: " + from);
      return { contents: source.replace(from, () => to), loader: "ts" as const };
    };
    await build({
      entryPoints: ["apps/desktop/src/cli.ts"], outfile: this.cli, bundle: true, platform: "node", format: "cjs",
      external: ["bun:sqlite", "better-sqlite3", "node-pty", "@cursor/sdk", "playwright-core"],
      alias: { "jsonc-parser": "jsonc-parser/lib/esm/main.js" }, logLevel: "silent",
      define: { "import.meta.url": "entryUrl" },
      banner: { js: 'const entryUrl = require("node:url").pathToFileURL(__filename).href;' },
      plugins: [{ name: "fixture", setup: builder => {
        builder.onLoad({ filter: /local-lifetime\.ts$/ }, ({ path }) => edit(path, "process.platform", '"darwin"'));
        builder.onLoad({ filter: /zeros-engine\.ts$/ }, ({ path }) => edit(path, "static isIdleForHandoff(engine: ZerosEngine): boolean {",
          `static isIdleForHandoff(engine: ZerosEngine): boolean {
            if (require("node:fs").existsSync(${JSON.stringify(this.working)})) {
              require("node:fs").appendFileSync(${JSON.stringify(this.working)}, ".");
              return false;
            }`));
      } }],
    });
    const program = fs.readFileSync(this.cli, "utf8");
    const release = (path: string, from: RegExp, to: (match: string, number: string) => string) => {
      if (program.match(from)?.length !== 2) throw new Error("The engine program changed: " + from.source);
      fs.writeFileSync(path, program.replace(from, to));
    };
    release(this.earlierCli, /PROFILE_PROTOCOL_VERSION = (\d+);/, (match, number) => match.replace(number, String(Number(number) - 1)));
    release(this.newerCli, /protocol: PROFILE_PROTOCOL_VERSION,\s*schema: (latestSchemaVersion\(\))/, (match, schema) => match.replace(schema, schema + " + 1"));
  }

  env(): Record<string, string> {
    return {
      PATH: "/usr/bin:/bin", HOME: this.directory, CI: "true", ZEROS_DATA_DIR: this.data,
      ZEROS_CHANNEL: "dev", ZEROS_DEV: "1", ZEROS_LOCAL_DEVELOPMENT: "1", ZEROS_INSTANCE: "1234567890abcdef",
      ZEROS_CONTROL_FD: "3", ZEROS_PARENT_PID: String(process.pid), ZEROS_REQUIRE_ACCOUNT: "0",
    };
  }

  get store() { return lifetimeStore(this.data, () => this.hardware); }
  get owner() { return inspectProfileOwner(this.data); }
  get latest() { return this.launched.at(-1)!; }
  get kinds() { return this.launched.map(({ args }) => args.slice(0, args[0] === "engine" ? 2 : 1).join(" ")); }

  work(): void { fs.writeFileSync(this.working, ""); }
  finish(): void { fs.rmSync(this.working); }
  get questions(): number { return fs.statSync(this.working).size; }

  /** A new profile, and the environment of an unpackaged Local window on a Mac. */
  reset(control: string | undefined): void {
    this.data = fs.mkdtempSync(join(this.directory, "data-"));
    this.launched.length = 0;
    this.program = () => this.cli;
    this.onLaunch = this.onAsk = this.onBusy = () => {};
    fs.rmSync(this.working, { force: true });
    for (const [key, value] of Object.entries(this.env())) vi.stubEnv(key, value);
    vi.stubEnv("LOCAL_ENGINE_LIFETIME_CONTROL", control);
    vi.stubEnv("ZEROS_INDEPENDENT_ENGINE", undefined);
    vi.stubEnv("ZEROS_ENGINE_BASE_PORT", this.port);
    vi.stubEnv("ZEROS_SHARED_SECRETS_DIR", this.data);
    vi.stubEnv("ZEROS_NO_ENGINE_HMR", "1");
  }

  start(args: string[]): ChildProcess {
    const program = this.program(args);
    const child = spawn(process.execPath, program ? [program, ...args, "--allow-user-file"] : ["-e", "process.exit(1)"], {
      cwd: args[args.indexOf("--root") + 1], env: this.env(), stdio: ["pipe", "ignore", "ignore", "pipe"], detached: true,
    });
    const launched: Launched = { args, child, asked: [], busy: 0 };
    const input = child.stdin!, write = input.write.bind(input);
    input.write = ((line: string) => {
      if (line.includes("host.changeLifetime")) {
        launched.asked.push(Date.now());
        if (this.onAsk(child) === false) return true;
      }
      return write(line);
    }) as typeof input.write;
    child.stdio[3]!.on("data", chunk => {
      if (!String(chunk).includes("engine.lifetimeBusy")) return;
      launched.busy++;
      this.onBusy();
    });
    this.launched.push(launched);
    this.onLaunch(args);
    return child;
  }

  async command(...args: string[]): Promise<number | null> {
    const child = spawn(process.execPath, [this.cli, ...args, "--allow-user-file"], { env: this.env(), stdio: "ignore" });
    return (await once(child, "exit"))[0] as number | null;
  }

  /** A service that no window started. Resolves to its boot once it answers. */
  async service(root: string, program = this.cli): Promise<string> {
    spawn(process.execPath, [program, "engine", "start", "--root", root, "--port", this.port, "--port-start", this.port,
      "--port-span", "10", "--local-lifetime", "--allow-user-file"], { env: this.env(), stdio: "ignore", detached: true }).unref();
    return vi.waitFor(async () => {
      const owner = this.owner;
      if (!owner || await this.command("engine", "status", "--root", root) !== 0) throw new Error("No service answers");
      return owner.bootId;
    }, { timeout: 15_000 });
  }

  /** One request over the connection that the page uses. */
  async ask(port: number, token: string, op: string, params: object): Promise<Record<string, unknown>> {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(token)}`);
    try {
      return await new Promise((resolve, reject) => {
        const request = randomUUID();
        socket.on("error", reject);
        socket.on("close", () => reject(new Error("The engine closed the connection")));
        socket.on("message", frame => {
          const message = JSON.parse(frame.toString());
          const send = (fields: object) => socket.send(JSON.stringify({ timestamp: Date.now(), source: "browser", ...fields }));
          if (message.type === "ENGINE_READY") {
            send({ id: randomUUID(), type: "CONNECTED", capabilities: [], protocolVersion: 3 });
            send({ id: request, type: "WORKSPACE_REQUEST", op, params });
          }
          if (message.requestId === request) {
            if (message.type === "WORKSPACE_RESPONSE") resolve(message.result);
            else reject(new Error(JSON.stringify(message)));
          }
        });
      });
    } finally { socket.terminate(); }
  }

  /** Ends whatever this profile still runs. */
  async clear(root: string): Promise<void> {
    fs.rmSync(this.working, { force: true });
    const owner = this.owner;
    if (owner?.mode === "service" && owner.pid !== process.pid && await this.command("engine", "stop", "--root", root) !== 0)
      process.kill(owner.pid, "SIGKILL");
    for (const { child } of this.launched) if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await once(child, "exit");
    }
    await vi.waitFor(() => { if (this.owner) throw new Error("An engine still owns the profile"); }, { timeout: 10_000 });
  }

  remove(): void { fs.rmSync(this.directory, { recursive: true, force: true }); }
}
