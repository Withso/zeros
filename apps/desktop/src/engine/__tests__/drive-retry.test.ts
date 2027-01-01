import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DriveControl } from "../../../electron/drive-control";
import { DrivePipe } from "../drive/pipe";
import { MacDrives } from "../drive/mac";
import { driveRoomsTable } from "../drive/mac-table";
import { openZerosDb } from "../db/database";
import { setStateRootForTesting } from "../git/state";

const room = vi.hoisted(() => ({
  response: 503,
  attempts: new Map<string, number[]>(),
  connections: new Set<(code: number) => void>(),
  welcomes: 0,
  failRenewal: false,
  tickets: new Set<string>(),
}));
const socket = vi.hoisted(() => async () => {
  const { EventEmitter } = await import("node:events");
  class Socket extends EventEmitter {
    static OPEN = 1;
    readyState = 0;
    constructor(url: string, options: { headers: { Authorization: string } }) {
      super();
      const { pathname } = new URL(url);
      const times = room.attempts.get(pathname) ?? [];
      times.push(performance.now());
      room.attempts.set(pathname, times);
      room.tickets.add(options.headers.Authorization);
      queueMicrotask(() => {
        if (room.response < 1000 && room.response !== 200) {
          this.emit("error", Error(room.response ? "Unexpected server response: " + room.response : "No network"));
          this.finish(1006);
          return;
        }
        this.readyState = Socket.OPEN;
        room.connections.add(this.finish);
        this.emit("open");
        if (room.response > 1000) setTimeout(this.finish, 10000, room.response);
      });
    }
    finish = (code: number) => {
      if (this.readyState === 3) return;
      this.readyState = 3;
      room.connections.delete(this.finish);
      this.emit("close", code, Buffer.from(code === 4003 ? "expired" : ""));
    };
    terminate() {
      this.finish(1006);
    }
    ping() {
      this.emit("pong");
    }
    send(raw: string) {
      const { type } = JSON.parse(raw);
      if (type === "hello") room.welcomes++;
      const response =
        type === "hello"
          ? { type: "welcome", counter: 0, sign: "one", compare: false }
          : { type: room.failRenewal ? "unavailable" : "renewed" };
      queueMicrotask(() => this.emit("message", JSON.stringify(response)));
    }
  }
  return { default: Socket, WebSocket: Socket };
});
vi.mock("ws", socket);
// Bun brings its own ws, which vitest counts as a built-in module.
vi.mock("node:ws", socket);

const hour = 3600000;
let root: string, stop: () => Promise<void>;
let requests: number[];
let scan: () => Promise<void>;
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "drive-retry-"));
  setStateRootForTesting(root);
  vi.stubEnv("ZEROS_DATA_DIR", root);
  openZerosDb().exec(driveRoomsTable);
  requests = [];
  room.attempts.clear();
  room.connections.clear();
  room.tickets.clear();
  room.welcomes = 0;
  room.failRenewal = false;
  // Simulate scan completion independently of the virtual clock.
  const { Folder } = await import(new URL("../../../../../packages/drive-machine/src/folder.ts", import.meta.url).href);
  scan = async () => {};
  vi.spyOn(Folder.prototype, "scan").mockImplementation(() => scan());
  vi.useFakeTimers({
    toFake: [
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "setImmediate",
      "clearImmediate",
      "performance",
      "Date",
    ],
  });
});
afterEach(async () => {
  await stop?.();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  setStateRootForTesting(null);
  rmSync(root, { recursive: true, force: true });
});

describe.each(["Mac", "Cloud"])("%s with two Drives", (host) => {
  async function start(response: number, server = 200) {
    room.response = response;
    const project = randomUUID(),
      account = randomUUID();
    const drives = ["project", "private"].map((kind) => ({ kind, project, id: randomUUID() }));
    const issue = async () => {
      requests.push(performance.now());
      if (server !== 200) throw Object.assign(Error("Unavailable"), { status: server });
      return {
        origin: "https://room.invalid",
        expires: Date.now() + hour,
        drives,
        refused: [],
        ticket: Buffer.from(JSON.stringify({ access: {}, n: requests.length })).toString("base64url") + ".test",
      };
    };
    if (host === "Mac") {
      const user = { accountId: account, sessionId: randomUUID(), accessToken: "test" };
      const control = new DriveControl({
        user: () => user,
        session: async () => user,
        base: () => "https://server.invalid",
        fetch: async () => {
          try {
            const grant = await issue();
            return Response.json({
              grant,
              ambiguous: [],
              matches: [
                {
                  index: 0,
                  organization: randomUUID(),
                  organizationName: "Team",
                  project,
                  projectName: "Docs",
                  shared: true,
                },
              ],
            });
          } catch {
            return new Response(null, { status: server });
          }
        },
        write: (line) => {
          pipe.receive(JSON.parse(line));
          return true;
        },
      });
      const pipe = new DrivePipe(account, (line) => void control.receive(JSON.parse(line)));
      const mac = new MacDrives(pipe);
      stop = () => mac.stop();
      void mac["resolve"]({ repository: "123" });
    } else {
      const { CloudDrive } = await import(new URL("../../../../cloud-worker/src/drive.ts", import.meta.url).href);
      const cloud = new CloudDrive(
        { project, private: true },
        { workspaceRoot: root, root: join(root, "repo"), workspace: { id: randomUUID() } },
        join(root, "state"),
        issue,
      );
      stop = () => cloud.stop();
      cloud.start();
      await cloud.refreshing;
    }
    await vi.advanceTimersByTimeAsync(10);
  }
  it.each([429, 503])("backs off the ticket server after HTTP %i", async (code) => {
    await start(200, code);
    await vi.advanceTimersByTimeAsync(hour);
    expect(requests.length).toBeLessThanOrEqual(10);
    expect(requests[1]).toBeGreaterThanOrEqual(60000);
    expect(requests[2] - requests[1]).toBeGreaterThanOrEqual(120000);
  });
  it.each([429, 503, 1011, 1013])("keeps the hourly ticket through room failures (%i)", async (code) => {
    await start(code);
    await vi.advanceTimersByTimeAsync(hour);
    expect(room.attempts.size).toBe(2);
    for (const times of room.attempts.values()) {
      expect(times.length).toBeLessThanOrEqual(25);
      expect(times.length).toBeGreaterThan(10);
      const lifetime = code >= 1000 ? 10000 : 0;
      expect(times[1] - times[0] - lifetime).toBeGreaterThanOrEqual(1000);
      expect(times[1] - times[0] - lifetime).toBeLessThanOrEqual(1500);
      expect(times[2] - times[1] - lifetime).toBeGreaterThanOrEqual(2000);
    }
    await vi.advanceTimersByTimeAsync(310000);
    expect(requests).toHaveLength(2);
    expect(room.tickets.size).toBe(2);
  });
  it("uses the new ticket without asking again if in-room renewal fails", async () => {
    await start(200);
    room.failRenewal = true;
    await vi.advanceTimersByTimeAsync(hour + 60000);
    expect(requests).toHaveLength(2);
    expect(room.tickets.size).toBe(2);
    expect(room.welcomes).toBe(4);
  });
  it("slows down when the room rejects every fresh ticket", async () => {
    await start(401);
    await vi.advanceTimersByTimeAsync(59000);
    expect(requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(hour - 59000);
    expect(requests.length).toBeLessThanOrEqual(7);
    expect(requests.length).toBeGreaterThan(4);
  });
  it("refreshes an old ticket immediately after sleep", async () => {
    await start(200);
    vi.setSystemTime(Date.now() + hour);
    for (const close of room.connections) close(4003);
    await vi.advanceTimersByTimeAsync(500);
    expect(requests).toHaveLength(2);
    expect(room.welcomes).toBe(4);
  });
  it("keeps the retry when the room restarts during the first scan", async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    scan = () => pending;
    await start(200);
    for (const close of room.connections) close(1011);
    await vi.advanceTimersByTimeAsync(2000);
    release();
    await vi.advanceTimersByTimeAsync(100);
    expect(room.welcomes).toBe(4);
    expect(requests).toHaveLength(1);
  });
  it("returns within 30 seconds of network recovery, then within two seconds after one restart", async () => {
    await start(0);
    await vi.advanceTimersByTimeAsync(600000);
    for (const times of room.attempts.values()) expect(times.length).toBeLessThan(30);
    room.response = 200;
    await vi.advanceTimersByTimeAsync(30000);
    expect(room.welcomes).toBe(2);
    await vi.advanceTimersByTimeAsync(61000);
    for (const close of room.connections) close(1011);
    await vi.advanceTimersByTimeAsync(2000);
    expect(room.welcomes).toBe(4);
    expect(requests).toHaveLength(1);
  });
});
