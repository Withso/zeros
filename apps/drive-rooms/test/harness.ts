import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { ed25519 } from "@noble/curves/ed25519.js";
import { createHash, randomUUID } from "node:crypto";
import { encode, type Ticket } from "../src/ticket";
import type { Entry, Version } from "@zeros/protocol/drive/decide";

export const key = ed25519.keygen();
export function ticket(drive: string, machine = "mac", options: Partial<Ticket> = {}) {
  const data: Ticket = {
    drives: [drive],
    machine,
    person: false,
    write: true,
    expires: Date.now() + 3599000,
    organization: false,
    ...options,
  };
  const body = encode(new TextEncoder().encode(JSON.stringify(data)));
  return body + "." + encode(ed25519.sign(new TextEncoder().encode("drive-v1." + body), key.secretKey));
}
export function entry(path: string, text: string, base: string | null = null, saveId: string = randomUUID()) {
  return { path, operation: "save", saveId, text, base, sha256: createHash("sha256").update(text).digest("hex") };
}
export type Inspector = {
  example: (name: string) => Promise<void>;
  stats: () => Promise<{
    counter: number;
    reads: number;
    writes: number;
    size: number;
    alarm: number | null;
    timed: boolean;
  }>;
  setTime: (when: number) => Promise<void>;
  revoke: (machine: string) => Promise<void>;
  trim: (bytes: number) => Promise<{ phase: string; more: boolean; reads: number }>;
  trigger: (when: number) => Promise<void>;
  cleanup: (when: number) => Promise<void>;
  rotate: () => Promise<void>;
  restart: () => Promise<void>;
  seed: (n: number) => Promise<void>;
  many: (path: string, count: number) => Promise<void>;
  audit: () => Promise<string[]>;
  snapshot: (restore: boolean) => Promise<void>;
};
export type Harness = Awaited<ReturnType<typeof start>>;
export async function start(configured = true) {
  const root = mkdtempSync(join(tmpdir(), "drive-rooms-"));
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL("./fixture.ts", import.meta.url))],
    bundle: true,
    write: false,
    platform: "browser",
    format: "esm",
    external: ["cloudflare:workers"],
  });
  const launch = () =>
    new Miniflare({
      host: "127.0.0.1",
      resourcePersistencePath: root,
      unsafeInspectDurableObjects: true,
      logRequests: false,
      telemetry: { enabled: false },
      enableDevRegistry: false,
      workers: [
        {
          config: {
            name: "drive-rooms",
            compatibilityDate: "2026-10-23",
            manifest: {
              mainModule: "worker.mjs",
              modules: { "worker.mjs": { type: "esm", contents: bundle.outputFiles[0].text } },
            },
            env: {
              ROOMS: { type: "durable-object", worker: "drive-rooms", exportName: "Room" },
              ...(configured ? { TICKET_KEY: { type: "text" as const, value: encode(key.publicKey) } } : {}),
            },
            exports: { Room: { type: "durable-object", storage: "sqlite" } },
          },
        },
      ],
    });
  let mf = launch();
  await mf.ready;
  let ns = await mf.getDurableObjectNamespace("ROOMS");
  return {
    replace: async () => {
      await mf.dispose();
      mf = launch();
      await mf.ready;
      ns = await mf.getDurableObjectNamespace("ROOMS");
    },
    upgrade: (drive: string, token: string) =>
      mf.dispatchFetch("http://drive.invalid/" + drive, {
        headers: { Upgrade: "websocket", Authorization: "Bearer " + token },
      }),
    inspect: (drive: string) => ns.get(ns.idFromName(drive)) as unknown as Inspector,
    close: async () => {
      await mf.dispose();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
export interface Reply {
  type: string;
  counter: number;
  sign: string;
  compare: boolean;
  code: string;
  files: (Entry & { text?: string })[];
  answers: { result: string; code?: string; newest: Entry; saved?: string }[];
  next: number | null;
  versions: Version[];
  text: string;
  gatherMs: number;
}
export async function connect(
  h: Harness,
  drive: string,
  machine: string,
  options: Partial<Ticket> = {},
  counter = 0,
  sign?: string,
  token = ticket(drive, machine, options),
  onChanges?: (page: Reply, ack: () => void) => void,
) {
  const response = await h.upgrade(drive, token);
  if (!response.webSocket) throw Error("Connection refused " + response.status);
  const socket = response.webSocket;
  let closing = false;
  const queue: Reply[] = [];
  const wake = new Set<() => void>();
  const closed = new Promise<void>((resolve) =>
    socket.addEventListener("close", () => {
      resolve();
      for (const fn of wake) fn();
    }),
  );
  socket.addEventListener("message", (event) => {
    if (closing) return;
    if (event.data === "pong") queue.push({ type: "pong" } as Reply);
    else {
      const reply = JSON.parse(String(event.data)) as Reply;
      if (onChanges && reply.type === "changes") {
        onChanges(reply, () => send("got", { counter: reply.counter }));
        return;
      }
      queue.push(reply);
    }
    for (const fn of [...wake]) fn();
  });
  socket.accept();
  function next(type: string): Promise<Reply> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        wake.delete(poll);
        reject(Error("No " + type + " reply, received " + queue.map((q) => q.type).join(",")));
      }, 30000);
      function poll() {
        const at = queue.findIndex((q) => q.type === type);
        if (at < 0) return;
        clearTimeout(timer);
        wake.delete(poll);
        resolve(queue.splice(at, 1)[0]);
      }
      wake.add(poll);
      poll();
    });
  }
  function send(type: string, fields: object = {}) {
    socket.send(JSON.stringify({ v: 1, type, ...fields }));
  }
  send("hello", { counter, sign });
  return {
    socket,
    queue,
    next,
    send,
    closed,
    close: () => {
      closing = true;
      socket.close();
    },
    welcome: await next("welcome"),
  };
}
