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
const method = z.enum(["attach", "status", "stop"]);
const value = z.string().max(1024).optional();
const desktop = z.strictObject({
  browserUrl: value, browserToken: value, controlUrl: value, controlToken: value,
  captureUrl: value, captureToken: value, renderer: value, recorder: value,
  vitePort: z.int().min(1).max(65535).optional(),
});
const hello = identity.extend({ method, desktop: desktop.optional() });
const ready = identity.extend({ port: z.int().min(1).max(65535), instance: z.string().min(1).max(128) });
type Identity = z.infer<typeof identity>;
export type DesktopAccess = z.infer<typeof desktop>;
export type ServiceEndpoint = Omit<Identity, "version"> & { path: string; key: Buffer };
export interface DesktopController {
  accept(line: string): void;
  detach(): void;
}
interface ProfileRuntime {
  port: number;
  instance: string;
  attach(write: (line: string) => void, access: DesktopAccess): DesktopController;
  shutdown(): void;
}

function address({ bootId, profile, root, protocol, schema }: ServiceEndpoint): Identity {
  return { version: 1, bootId, profile, root, protocol, schema };
}

function verify(endpoint: ServiceEndpoint, actual: Identity) {
  const expected = address(endpoint);
  for (const field of Object.keys(expected) as (keyof Identity)[])
    if (expected[field] !== actual[field]) throw new Error("Incompatible profile service");
}

function deadline(socket: Socket) {
  const timer = setTimeout(() => socket.destroy(), 10_000);
  socket.once("close", () => clearTimeout(timer));
  return () => clearTimeout(timer);
}

export async function listenForDesktop(endpoint: ServiceEndpoint, ownership: ProfileOwnership, runtime: ProfileRuntime) {
  const sockets = new Set<Socket>();
  let controller: Socket | null = null;
  let stopping = false;
  const serve = async (socket: Socket) => {
    const admitted = deadline(socket);
    const channel = await openProfileChannel(socket, endpoint.key, "owner");
    const request = hello.parse(JSON.parse(await channel.receive()));
    verify(endpoint, request);
    ownership.verify();
    if (stopping || socket.destroyed || ownership.bootId !== endpoint.bootId) return;
    if (request.method === "attach" && controller) return;
    admitted();
    channel.send(JSON.stringify({ ...address(endpoint), port: runtime.port, instance: runtime.instance }));
    if (request.method !== "attach") {
      socket.end();
      if (request.method === "stop") {
        stopping = true;
        runtime.shutdown();
      }
      return;
    }
    controller = socket;
    let lease: DesktopController | undefined;
    try {
      lease = runtime.attach(line => channel.send(line), request.desktop ?? {});
      while (!stopping) {
        const line = await channel.receive();
        if (stopping || controller !== socket || socket.destroyed) break;
        ownership.verify();
        lease.accept(line);
      }
    } finally {
      controller = null;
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
  server.on("error", () => runtime.shutdown());
  return {
    async close() {
      stopping = true;
      const closed = new Promise<void>(resolve => server.close(() => resolve()));
      for (const socket of sockets) socket.destroy();
      await closed;
      endpoint.key.fill(0);
    },
  };
}

export async function connectProfile(endpoint: ServiceEndpoint, action: z.infer<typeof method>, access?: DesktopAccess) {
  const socket = connect(endpoint.path);
  const admitted = deadline(socket);
  try {
    await once(socket, "connect");
    const channel = await openProfileChannel(socket, endpoint.key, "client");
    channel.send(JSON.stringify({ ...address(endpoint), method: action, desktop: access }));
    const response = ready.parse(JSON.parse(await channel.receive()));
    verify(endpoint, response);
    admitted();
    return { ...channel, ready: response, close: () => { socket.destroy(); } };
  } catch (error) {
    socket.destroy();
    throw error;
  }
}
