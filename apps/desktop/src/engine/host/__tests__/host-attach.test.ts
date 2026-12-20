import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, expect, it } from "vitest";
import { HOST_ATTACH_EXIT, HOST_ATTACH_NOT_RUNNING_LINE } from "../attach-contract";
import { parseHostAttachArgs, runHostAttach } from "../attach";
import { HOST_CLI_EXIT } from "../cli";
import { hostProfileLayout } from "../profile";
import { describeDirectHost } from "./profile-fixtures";

const REPO_ROOT = path.resolve(__dirname, "../../../../../..");
const ENTRY = path.join(REPO_ROOT, "apps/desktop/src/engine/host/attach-entry.ts");
const dirs: string[] = [];
const servers: net.Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise(resolve => server.close(resolve));
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "zat-")));
  dirs.push(dir);
  return dir;
}

/** A profile whose runtime folder is laid out as a running host's would be, without any host. */
function profileWithRuntime(): { profile: string; remoteDir: string; socketPath: string } {
  const profile = path.join(tempDir(), "p");
  fs.mkdirSync(profile, { mode: 0o700 });
  const { runtimeDir } = hostProfileLayout(profile);
  fs.mkdirSync(runtimeDir, { mode: 0o700 });
  const remoteDir = path.join(runtimeDir, "remote");
  return { profile, remoteDir, socketPath: path.join(remoteDir, "controller.sock") };
}

type Connection = { received: Buffer[]; socket: net.Socket };

/** Listens where the host's controller socket would be. Echoes each chunk back reversed, and closes on "bye". */
async function listen(socketPath: string): Promise<{ connections: Connection[] }> {
  const connections: Connection[] = [];
  const server = net.createServer(socket => {
    const connection: Connection = { received: [], socket };
    connections.push(connection);
    socket.on("data", chunk => {
      connection.received.push(chunk);
      if (chunk.toString("latin1").includes("bye")) socket.end(Buffer.from([0xff, 0x00]));
      else socket.write(Buffer.from(chunk).reverse());
    });
    socket.on("error", () => undefined);
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(socketPath, resolve));
  fs.chmodSync(socketPath, 0o600);
  return { connections };
}

function io() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const out: Buffer[] = [];
  stdout.on("data", chunk => out.push(chunk));
  const err: string[] = [];
  return { stdin, stdout, out, err, stderr: { write: (line: string) => err.push(line) } };
}

describeDirectHost("dev attach helper", () => {
  it("takes exactly its own --profile and nothing a controller could add, with zeros host's exit codes", () => {
    expect(HOST_ATTACH_EXIT).toEqual(HOST_CLI_EXIT);
    expect(parseHostAttachArgs(["--profile", "/p"])).toEqual({ profile: "/p" });
    for (const argv of [[], ["--profile"], ["--profile", "p"], ["--profile", "/p", "--profile", "/q"], ["--profile", "/p", "sh"], ["/p"], ["-c", "sh"]])
      expect(parseHostAttachArgs(argv), argv.join(" ")).toBeNull();
  });

  it("relays bytes both ways without parsing them, and exits 0 when the host closes", async () => {
    const p = profileWithRuntime();
    fs.mkdirSync(p.remoteDir, { mode: 0o700 });
    const host = await listen(p.socketPath);
    const streams = io();
    const exit = runHostAttach(["--profile", p.profile], streams);
    // Not a frame: arbitrary bytes, including a NUL and an invalid UTF-8 byte.
    streams.stdin.write(Buffer.from([0x00, 0x01, 0xfe, 0x7b]));
    for (let i = 0; i < 100 && Buffer.concat(streams.out).length < 4; i += 1) await new Promise(resolve => setTimeout(resolve, 10));
    expect(Buffer.concat(streams.out)).toEqual(Buffer.from([0x7b, 0xfe, 0x01, 0x00]));
    streams.stdin.write("bye");
    expect(await exit).toBe(HOST_ATTACH_EXIT.ok);
    expect(Buffer.concat(streams.out)).toEqual(Buffer.from([0x7b, 0xfe, 0x01, 0x00, 0xff, 0x00]));
    expect(Buffer.concat(host.connections[0]!.received).subarray(0, 4)).toEqual(Buffer.from([0x00, 0x01, 0xfe, 0x7b]));
    expect(streams.err).toEqual([]);
  });

  it("reports a host that is not running with exit 3 and one line, for a missing folder, socket or listener", async () => {
    const cases: Array<(p: ReturnType<typeof profileWithRuntime>) => void> = [
      () => undefined,
      p => fs.mkdirSync(p.remoteDir, { mode: 0o700 }),
    ];
    for (const prepare of cases) {
      const p = profileWithRuntime();
      prepare(p);
      const streams = io();
      expect(await runHostAttach(["--profile", p.profile], streams)).toBe(HOST_ATTACH_EXIT.notRunning);
      expect(streams.err).toEqual([`${HOST_ATTACH_NOT_RUNNING_LINE}\n`]);
      expect(streams.out).toEqual([]);
    }
    // A socket left behind by a host that stopped: nothing listens on it.
    const p = profileWithRuntime();
    fs.mkdirSync(p.remoteDir, { mode: 0o700 });
    const stale = net.createServer();
    await new Promise<void>(resolve => stale.listen(p.socketPath, resolve));
    fs.chmodSync(p.socketPath, 0o600);
    // Moved aside while the listener closes, so its file stays behind.
    const kept = path.join(p.remoteDir, "kept.sock");
    fs.renameSync(p.socketPath, kept);
    await new Promise(resolve => stale.close(resolve));
    fs.renameSync(kept, p.socketPath);
    expect(fs.lstatSync(p.socketPath).isSocket()).toBe(true);
    const streams = io();
    expect(await runHostAttach(["--profile", p.profile], streams)).toBe(HOST_ATTACH_EXIT.notRunning);
    expect(streams.err).toEqual([`${HOST_ATTACH_NOT_RUNNING_LINE}\n`]);
  });

  it("connects to nothing but a private socket with one name in a private, unlinked folder of the profile", async () => {
    const elsewhere = profileWithRuntime();
    fs.mkdirSync(elsewhere.remoteDir, { mode: 0o700 });
    const other = await listen(elsewhere.socketPath);
    const cases: Array<[string, (p: ReturnType<typeof profileWithRuntime>) => Promise<void> | void]> = [
      ["the socket folder links to another profile's", p => fs.symlinkSync(elsewhere.remoteDir, p.remoteDir)],
      ["the runtime folder links to another profile's", p => {
        const { runtimeDir } = hostProfileLayout(p.profile);
        fs.rmSync(runtimeDir, { recursive: true });
        fs.symlinkSync(hostProfileLayout(elsewhere.profile).runtimeDir, runtimeDir);
      }],
      ["the socket links to another profile's", p => {
        fs.mkdirSync(p.remoteDir, { mode: 0o700 });
        fs.symlinkSync(elsewhere.socketPath, p.socketPath);
      }],
      ["the socket has a second name", async p => {
        fs.mkdirSync(p.remoteDir, { mode: 0o700 });
        await listen(p.socketPath);
        fs.linkSync(p.socketPath, path.join(p.remoteDir, "second.sock"));
      }],
      ["the socket folder is open to others", async p => {
        fs.mkdirSync(p.remoteDir, { mode: 0o700 });
        await listen(p.socketPath);
        fs.chmodSync(p.remoteDir, 0o755);
      }],
      ["the socket is open to others", async p => {
        fs.mkdirSync(p.remoteDir, { mode: 0o700 });
        await listen(p.socketPath);
        fs.chmodSync(p.socketPath, 0o666);
      }],
      ["a FIFO is in the socket's place", p => {
        fs.mkdirSync(p.remoteDir, { mode: 0o700 });
        execFileSync("mkfifo", ["-m", "600", p.socketPath]);
      }],
      ["a regular file is in the socket's place", p => {
        fs.mkdirSync(p.remoteDir, { mode: 0o700 });
        fs.writeFileSync(p.socketPath, "", { mode: 0o600, flag: "wx" });
      }],
    ];
    for (const [name, prepare] of cases) {
      const p = profileWithRuntime();
      await prepare(p);
      const streams = io();
      expect(await runHostAttach(["--profile", p.profile], streams), name).toBe(HOST_ATTACH_EXIT.failed);
      expect(streams.err.join(""), name).toMatch(/^zeros-attach: /);
      expect(streams.out, name).toEqual([]);
    }
    expect(other.connections).toEqual([]);
  });

  it("checks the folder and socket again once connected, and closes the connection without relaying when any check fails", async () => {
    const cases: Array<[string, (p: ReturnType<typeof profileWithRuntime>) => void]> = [
      ["the socket is opened to others", p => fs.chmodSync(p.socketPath, 0o666)],
      ["the socket folder is opened to others", p => fs.chmodSync(p.remoteDir, 0o755)],
      ["the socket gains a second name", p => fs.linkSync(p.socketPath, path.join(p.remoteDir, "second.sock"))],
      ["the socket is replaced", p => {
        fs.renameSync(p.socketPath, path.join(p.remoteDir, "moved.sock"));
        fs.writeFileSync(p.socketPath, "", { mode: 0o600, flag: "wx" });
      }],
      ["the socket is removed", p => fs.unlinkSync(p.socketPath)],
    ];
    for (const [name, change] of cases) {
      const p = profileWithRuntime();
      fs.mkdirSync(p.remoteDir, { mode: 0o700 });
      const host = await listen(p.socketPath);
      const streams = io();
      streams.stdin.write("must not arrive");
      const exit = await runHostAttach(["--profile", p.profile], streams, { afterConnect: () => change(p) });
      expect(exit, name).toBe(HOST_ATTACH_EXIT.failed);
      expect(streams.err.join(""), name).toBe("zeros-attach: the controller socket changed while connecting.\n");
      expect(streams.out, name).toEqual([]);
      // The host saw one connection, which closed with nothing on it.
      for (let turn = 0; host.connections.length === 0 && turn < 1_000; turn += 1) await new Promise(resolve => setImmediate(resolve));
      expect(host.connections, name).toHaveLength(1);
      const [connection] = host.connections;
      if (!connection!.socket.destroyed) await new Promise(resolve => connection!.socket.once("close", resolve));
      expect(connection!.received, name).toEqual([]);
    }
    // Unchanged, the same sequence relays.
    const p = profileWithRuntime();
    fs.mkdirSync(p.remoteDir, { mode: 0o700 });
    await listen(p.socketPath);
    const streams = io();
    streams.stdin.end("bye");
    expect(await runHostAttach(["--profile", p.profile], streams, { afterConnect: () => undefined })).toBe(HOST_ATTACH_EXIT.ok);
  });

  it("as a forced command, attaches the profile it was given and ignores what the controller asked to run", async () => {
    const chosen = profileWithRuntime();
    fs.mkdirSync(chosen.remoteDir, { mode: 0o700 });
    const host = await listen(chosen.socketPath);
    const asked = profileWithRuntime();
    fs.mkdirSync(asked.remoteDir, { mode: 0o700 });
    const elsewhere = await listen(asked.socketPath);
    const child = spawn(process.execPath, ["--import", "tsx", ENTRY, "--profile", chosen.profile], {
      cwd: REPO_ROOT, stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, SSH_ORIGINAL_COMMAND: `--profile ${asked.profile}` },
    });
    const out: Buffer[] = [];
    child.stdout.on("data", chunk => out.push(chunk));
    const exited = new Promise<number | null>(resolve => child.once("exit", code => resolve(code)));
    child.stdin.write("abc");
    for (let i = 0; i < 500 && Buffer.concat(out).length < 3; i += 1) await new Promise(resolve => setTimeout(resolve, 10));
    expect(Buffer.concat(out).toString()).toBe("cba");
    child.stdin.write("bye");
    expect(await exited).toBe(HOST_ATTACH_EXIT.ok);
    expect(host.connections).toHaveLength(1);
    expect(elsewhere.connections).toEqual([]);

    // Extra arguments are a usage error, never a second profile.
    const usage = spawn(process.execPath, ["--import", "tsx", ENTRY, "--profile", chosen.profile, "--profile", asked.profile], {
      cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"],
    });
    expect(await new Promise(resolve => usage.once("exit", resolve))).toBe(HOST_ATTACH_EXIT.usage);
    expect(elsewhere.connections).toEqual([]);
  }, 30_000);
});
