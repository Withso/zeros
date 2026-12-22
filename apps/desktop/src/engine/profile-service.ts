import { once } from "node:events";
import { chmodSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { z } from "zod";
import { openProfileChannel } from "./profile-channel";
import type { ProfileOwnership } from "./profile-owner";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const identity = z.strictObject({
  version: z.literal(1), bootId: z.uuid(), profile: hash, root: hash,
  protocol: z.int().positive(), schema: z.int().positive(),
});
const value = z.string().max(1024).optional();
const desktop = z.strictObject({
  browserUrl: value, browserToken: value, controlUrl: value, controlToken: value,
  captureUrl: value, captureToken: value, renderer: value, recorder: value,
  vitePort: z.int().min(1).max(65535).optional(),
});
const attachment = identity.extend({ method: z.literal("attach"), deployment: hash.optional(), desktop: desktop.optional() });
// Compatibility contract: an owner outlives the app that started it, so every
// later release must be able to inspect and stop it. These requests bind the
// profile and boot, never the protocol or schema, and tolerate unknown fields.
const lifecycle = identity.strip().extend({ method: z.enum(["status", "stop", "retire"]) });
const hello = z.union([attachment, lifecycle]);
const ready = identity.extend({ port: z.int().min(1).max(65535), instance: z.string().min(1).max(128) });
const boundFields = ["version", "bootId", "profile", "root"] as const;
type Action = z.infer<typeof hello>["method"];
type Identity = z.infer<typeof identity>;
export type DesktopAccess = z.infer<typeof desktop>;
export type ServiceEndpoint = Omit<Identity, "version"> & { path: string; key: Buffer; deployment?: string; cleanup?: () => void };
export interface DesktopController {
  accept(line: string): void;
  detach(): void;
}
interface ProfileRuntime {
  port: number;
  instance: string;
  attach(write: (line: string) => void, access: DesktopAccess): DesktopController;
  prepareShutdown?(): Promise<void>;
  /** Without it the owner is treated as busy. */
  isIdle?(): boolean;
  shutdown(): void | Promise<void>;
  finished?(clean: boolean): void;
}

function address({ bootId, profile, root, protocol, schema }: ServiceEndpoint): Identity {
  return { version: 1, bootId, profile, root, protocol, schema };
}

function verify(endpoint: ServiceEndpoint, actual: Identity, action: Action) {
  const expected = address(endpoint);
  for (const field of action === "attach" ? Object.keys(expected) as (keyof Identity)[] : boundFields)
    if (expected[field] !== actual[field]) throw new Error("Incompatible profile service");
}

function deadline(socket: Socket, timeout = 10_000) {
  const timer = setTimeout(() => socket.destroy(), timeout);
  socket.once("close", () => clearTimeout(timer));
  return () => clearTimeout(timer);
}

export async function listenForDesktop(endpoint: ServiceEndpoint, ownership: ProfileOwnership, runtime: ProfileRuntime) {
  const sockets = new Set<Socket>();
  let controller: Socket | null = null;
  let retire: (() => void) | undefined;
  let stopping = false;
  let draining = false;
  const idle = () => !controller && runtime.isIdle?.() === true;
  const serve = async (socket: Socket) => {
    const admitted = deadline(socket);
    const channel = await openProfileChannel(socket, endpoint.key, "owner");
    const request = hello.parse(JSON.parse(await channel.receive()));
    verify(endpoint, request, request.method);
    ownership.verify();
    if (stopping || draining || socket.destroyed || ownership.bootId !== endpoint.bootId) return;
    // A replacement desktop may stop a previous owner, but it must never attach
    // account services to an engine launched for a different preview.
    if (request.method === "attach" && (controller || request.deployment !== endpoint.deployment)) return;
    admitted();
    const ready = () => channel.send(JSON.stringify({ ...address(endpoint), port: runtime.port, instance: runtime.instance }));
    if (request.method !== "attach") {
      if (request.method === "stop") await shutdown(socket, ready);
      else if (request.method === "retire") {
        if (idle()) await shutdown(socket, ready, idle);
      } else {
        ready();
        socket.end();
      }
      return;
    }
    controller = socket;
    retire = () => channel.send(JSON.stringify({ type: "engine.profileStopping" }) + "\n");
    let lease: DesktopController | undefined;
    try {
      // Attachment can synchronously publish the private loopback bearer.
      // Buffer it until the entire attachment succeeds.
      const initial: string[] = [];
      lease = runtime.attach(line => lease ? channel.send(line) : initial.push(line), request.desktop ?? {});
      ready();
      for (const line of initial) channel.send(line);
      while (!stopping) {
        const line = await channel.receive();
        if (stopping || controller !== socket || socket.destroyed) break;
        ownership.verify();
        lease.accept(line);
      }
    } finally {
      controller = null;
      retire = undefined;
      lease?.detach();
    }
  };
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => sockets.delete(socket));
    void serve(socket).then(() => {
      if (!socket.writableEnded) socket.destroy();
    }, () => socket.destroy());
  });
  server.maxConnections = 8;
  ownership.verify();
  server.listen(endpoint.path);
  await once(server, "listening");
  try {
    chmodSync(endpoint.path, 0o600);
    ownership.verify();
  } catch (error) {
    server.close();
    for (const socket of sockets) socket.destroy();
    throw error;
  }
  function close(except?: Socket, orderly = false) {
    stopping = true;
    const closed = new Promise<void>(resolve => server.close(() => {
      endpoint.cleanup?.();
      resolve();
    }));
    for (const socket of sockets) {
      if (socket === except) continue;
      if (orderly && socket === controller && retire) {
        try {
          retire();
          socket.setTimeout(1000, () => socket.destroy());
          socket.end(() => socket.destroy());
          continue;
        } catch { /* a disconnected desktop already lost its grant */ }
      }
      socket.destroy();
    }
    endpoint.key.fill(0);
    return closed;
  }

  async function shutdown(caller?: Socket, confirm?: () => void, allowed?: () => boolean) {
    if (stopping || draining) return;
    draining = true;
    try {
      await runtime.prepareShutdown?.();
      if (allowed?.() === false) throw new Error("Work arrived");
    } catch {
      // Keep the writer and its private channel available for a retry.
      draining = false;
      if (!caller) console.warn("Shutdown postponed. Reconnect Local, finish pending saves and retry engine stop.");
      caller?.destroy();
      return;
    }
    let clean = false;
    try {
      await runtime.shutdown();
      clean = true;
    } catch {
      caller?.destroy();
    }
    const closed = close(caller, clean);
    try {
      // Never acknowledge a failed flush, failed close or timeout.
      if (clean && caller && confirm && !caller.destroyed) {
        confirm();
        caller.end();
      }
    } catch {
      caller?.destroy();
    } finally {
      await closed;
      runtime.finished?.(clean);
    }
  }
  server.on("error", () => void shutdown());
  return { close: () => close(), shutdown: () => shutdown() };
}

export async function connectProfile(endpoint: ServiceEndpoint, action: Action, access?: DesktopAccess) {
  const socket = connect(endpoint.path);
  const admitted = deadline(socket, action === "stop" || action === "retire" ? 25_000 : 10_000);
  try {
    await once(socket, "connect");
    const channel = await openProfileChannel(socket, endpoint.key, "client");
    channel.send(JSON.stringify({
      ...address(endpoint), method: action,
      ...(action === "attach" ? { desktop: access, deployment: endpoint.deployment } : {}),
    }));
    const response = (action === "attach" ? ready : ready.strip()).parse(JSON.parse(await channel.receive()));
    verify(endpoint, response, action);
    admitted();
    return { ...channel, ready: response, close: () => { socket.destroy(); } };
  } catch (error) {
    socket.destroy();
    throw error;
  }
}
