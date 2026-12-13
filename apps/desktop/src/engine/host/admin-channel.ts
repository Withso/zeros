import { randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import path from "node:path";
import { z } from "zod";
import type { RemoteGrant } from "@zeros/protocol/remote-host";
import {
  assertPrivateSocket, encodeRemoteFrame, preparePrivateSocket, RemoteFrameDecoder, removePrivateSocket,
  type ControllerSocketLocation,
} from "../transport/remote-host";
import type { HostAdmin } from "./admin";

/** What `zeros host status` reports about a running host. Paths and ids only: never a credential. */
export interface HostStatus {
  pid: number;
  bootId: string;
  hostId: string;
  profileId: string;
  profileRoot: string;
  startedAt: number;
  controllerSocket: string | null;
  services: Readonly<Record<string, boolean>>;
  controllers: { active: number; revoked: number };
  repositories: { approved: number; retired: number };
}

export type HostAdminResult =
  | { ok: true; status: HostStatus }
  | { ok: true; grants: RemoteGrant[] }
  | { ok: true; grant: RemoteGrant | null }
  | { ok: false; reason: "unknown-controller" | "invalid-request" | "failed" };

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const TOKEN = /^[0-9a-f]{64}$/;
const AdminRequestSchema = z.discriminatedUnion("op", [
  z.object({ type: z.literal("admin"), id: z.string().min(1).max(64), token: z.string().regex(TOKEN), op: z.literal("status") }).strict(),
  z.object({ type: z.literal("admin"), id: z.string().min(1).max(64), token: z.string().regex(TOKEN), op: z.literal("grants.list") }).strict(),
  z.object({ type: z.literal("admin"), id: z.string().min(1).max(64), token: z.string().regex(TOKEN), op: z.literal("grants.revoke"), controllerId: uuid }).strict(),
]);
type AdminRequest = z.infer<typeof AdminRequestSchema>;

const ADMIN_DIR = "admin";
const ADMIN_SOCKET = "admin.sock";
const ADMIN_TOKEN = "token";
const LABEL = "admin socket";
const IDLE_MS = 10_000;

export class HostAdminChannelError extends Error {
  readonly code = "HOST_ADMIN_CHANNEL";
}

/** Where a profile's admin channel lives; the same for the host and the CLI. */
export function hostAdminPaths(runtimeDir: string): { dir: string; socketPath: string; tokenFile: string } {
  const dir = path.join(runtimeDir, ADMIN_DIR);
  return { dir, socketPath: path.join(dir, ADMIN_SOCKET), tokenFile: path.join(dir, ADMIN_TOKEN) };
}

/** Published by rename after an fsync, so a reader sees no token or a whole one. */
function writeToken(file: string, token: string): void {
  const temporary = `${file}.${randomBytes(8).toString("hex")}.tmp`;
  const fd = openSync(temporary, "wx", 0o600);
  try {
    writeSync(fd, token);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/**
 * The host administrator's channel to a running host: status and grants for
 * `zeros host` commands run from another process. It is a second private Unix
 * socket, separate from the controller socket, in an owner-only directory of
 * the profile's runtime folder. Every request carries this run's token, which
 * only the owner can read; a token from an earlier run, a wrong token or a
 * malformed frame closes the connection. No controller frame reaches it.
 */
export class HostAdminChannel {
  private server: Server | null = null;
  private location: ControllerSocketLocation | null = null;
  private token: Buffer | null = null;
  private readonly sockets = new Set<Socket>();

  constructor(private readonly deps: { runtimeDir: string; admin: HostAdmin; status: () => HostStatus }) {}

  get socketPath(): string | null {
    return this.location?.socketPath ?? null;
  }

  async start(): Promise<void> {
    if (this.server) return;
    const location = preparePrivateSocket(this.deps.runtimeDir, ADMIN_DIR, ADMIN_SOCKET, LABEL);
    const { tokenFile } = hostAdminPaths(this.deps.runtimeDir);
    const token = randomBytes(32).toString("hex");
    writeToken(tokenFile, token);
    const server = createServer({ allowHalfOpen: false }, socket => this.accept(socket));
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(location.socketPath, () => {
          server.off("error", reject);
          resolve();
        });
      });
      assertPrivateSocket(location, LABEL);
    } catch (error) {
      await new Promise<void>(resolve => server.close(() => resolve()));
      rmSync(tokenFile, { force: true });
      throw error;
    }
    this.server = server;
    this.location = location;
    this.token = Buffer.from(token, "utf8");
  }

  async stop(): Promise<void> {
    const server = this.server;
    const location = this.location;
    this.server = null;
    this.location = null;
    this.token = null;
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    if (location) {
      removePrivateSocket(location.socketPath);
      rmSync(hostAdminPaths(this.deps.runtimeDir).tokenFile, { force: true });
    }
  }

  private accept(socket: Socket): void {
    if (!this.server) {
      socket.destroy();
      return;
    }
    this.sockets.add(socket);
    socket.on("close", () => this.sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    socket.setTimeout(IDLE_MS, () => socket.destroy());
    const decoder = new RemoteFrameDecoder();
    socket.on("data", (chunk: Buffer) => {
      let frames: unknown[];
      try {
        frames = decoder.push(chunk);
      } catch {
        socket.destroy();
        return;
      }
      for (const frame of frames) {
        const parsed = AdminRequestSchema.safeParse(frame);
        if (!parsed.success || !this.authentic(parsed.data.token)) {
          socket.destroy();
          return;
        }
        socket.write(encodeRemoteFrame({ type: "result", id: parsed.data.id, result: this.handle(parsed.data) }));
      }
    });
  }

  private authentic(token: string): boolean {
    const expected = this.token;
    if (!expected) return false;
    const given = Buffer.from(token, "utf8");
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  private handle(request: AdminRequest): HostAdminResult {
    try {
      switch (request.op) {
        case "status":
          return { ok: true, status: this.deps.status() };
        case "grants.list":
          return { ok: true, grants: this.deps.admin.listControllers() };
        case "grants.revoke": {
          const grant = this.deps.admin.revokeController(request.controllerId);
          return grant ? { ok: true, grant } : { ok: false, reason: "unknown-controller" };
        }
      }
    } catch {
      return { ok: false, reason: "failed" };
    }
  }
}

/** The running host is unreachable: not started, stopped, or its channel was never opened. */
export class HostNotRunningError extends Error {
  readonly code = "HOST_NOT_RUNNING";
}

/**
 * One request to the running host of a profile, from another process of the
 * same user. The token is read fresh each time, so a channel from an earlier
 * run is never trusted.
 */
export async function callHostAdmin(
  runtimeDir: string,
  request: { op: "status" } | { op: "grants.list" } | { op: "grants.revoke"; controllerId: string },
  timeoutMs = 5_000,
): Promise<HostAdminResult> {
  const { dir, socketPath, tokenFile } = hostAdminPaths(runtimeDir);
  const dirStat = lstatSync(dir, { throwIfNoEntry: false });
  if (!dirStat) throw new HostNotRunningError("The host is not running.");
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory() || (dirStat.mode & 0o077) !== 0 ||
    (process.getuid && dirStat.uid !== process.getuid()))
    throw new HostAdminChannelError("The host's admin directory is not private to this user.");
  let token: string;
  try {
    token = readFileSync(tokenFile, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new HostNotRunningError("The host is not running.");
    throw error;
  }
  if (!TOKEN.test(token)) throw new HostAdminChannelError("The host's admin token is unreadable.");
  return await new Promise<HostAdminResult>((resolve, reject) => {
    const socket = createConnection(socketPath);
    const decoder = new RemoteFrameDecoder();
    let settled = false;
    const finish = (error: Error | null, result?: HostAdminResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(result!);
    };
    const timer = setTimeout(() => finish(new HostAdminChannelError("The host did not answer.")), timeoutMs);
    socket.on("error", (error: NodeJS.ErrnoException) =>
      finish(error.code === "ENOENT" || error.code === "ECONNREFUSED" ? new HostNotRunningError("The host is not running.") : error));
    socket.on("close", () => finish(new HostAdminChannelError("The host closed the admin connection.")));
    socket.on("connect", () => socket.write(encodeRemoteFrame({ type: "admin", id: "1", token, ...request })));
    socket.on("data", (chunk: Buffer) => {
      try {
        for (const frame of decoder.push(chunk)) {
          const value = frame as { type?: unknown; id?: unknown; result?: HostAdminResult };
          if (value.type === "result" && value.id === "1" && value.result) finish(null, value.result);
        }
      } catch (error) {
        finish(error as Error);
      }
    });
  });
}
