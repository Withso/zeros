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
export function ticket(drive: string | string[], machine = "mac", options: Partial<Ticket> = {}) {
  const data: Ticket = {
    org: "local",
    limit: null,
    revision: 1,
    machine,
    person: false,
    write: true,
    expires: Date.now() + 3599000,
    organization: false,
    ...options,
  };
  const body = encode(
    new TextEncoder().encode(
      JSON.stringify({
        ...data,
        access: Object.fromEntries([drive].flat().map((id) => [id, [data.org, data.limit, data.organization]])),
      }),
    ),
  );
  return body + "." + encode(ed25519.sign(new TextEncoder().encode("drive-v1." + body), key.secretKey));
}
export function entry(path: string, text: string, base: string | null = null, saveId: string = randomUUID()) {
  return { path, operation: "save", saveId, text, base, sha256: createHash("sha256").update(text).digest("hex") };
}
export type Inspector = {
  exhaustMoves(): Promise<void>;
  remaining(): Promise<{ tables: string[]; keys: string[]; alarm: number | null }>;
  crash(): Promise<void>;
  inject(kind: string): Promise<void>;
  waiting(): Promise<boolean>;
  unblock(): Promise<void>;
  nextPage(now: number): Promise<number | null>;
  checkAll(): Promise<number>;
  getCount(): Promise<number>;
  setPressure(value: boolean): Promise<void>;
  packed(): Promise<number>;
  night(now: number): Promise<void>;
  claimed(): Promise<boolean>;
  reloadUploads(): Promise<void>;
  pauseOutput(): Promise<void>;
  outputWaiting(): Promise<boolean>;
  resumeOutput(): Promise<void>;
  example: (name: string) => Promise<void>;
  stats: () => Promise<{
    aliases: number;
    counter: number;
    keys: { reads: number; rows: number };
    reads: number;
    writes: number;
    size: number;
    alarm: number | null;
    timed: boolean;
  }>;
  miscount: (used: number) => Promise<void>;
  setTime: (when: number) => Promise<void>;
  revoke: (machine: string, revision: number) => Promise<void>;
  trim: (bytes?: number) => Promise<{ phase: string; more: boolean; reads: number }>;
  fireAlarm: (when: number) => Promise<void>;
  trigger: (when: number) => Promise<void>;
  cleanup: (when: number) => Promise<void>;
  rotate: () => Promise<void>;
  restart: () => Promise<void>;
  seed: (n: number, distinct?: boolean) => Promise<void>;
  many: (path: string, count: number) => Promise<void>;
  growHistory: (from: number, count: number) => Promise<void>;
  growReceipts: (from: number, to: number, total: number) => Promise<void>;
  maintenance: (trim: boolean) => Promise<void>;
  audit: (after?: number, drive?: string) => Promise<string[]>;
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
              FILES: { type: "r2", name: "files" },
              ORGANIZATIONS: { type: "durable-object", worker: "drive-rooms", exportName: "Organization" },
              ROOMS: { type: "durable-object", worker: "drive-rooms", exportName: "Room" },
              ...(configured ? { TICKET_KEY: { type: "text" as const, value: encode(key.publicKey) } } : {}),
            },
            exports: {
              Organization: { type: "durable-object", storage: "sqlite" },
              Room: { type: "durable-object", storage: "sqlite" },
            },
          },
        },
      ],
    });
  let mf = launch();
  await mf.ready;
  let groups = await mf.getDurableObjectNamespace("ORGANIZATIONS");
  let ns = await mf.getDurableObjectNamespace("ROOMS");
  return {
    root,
    bucket: () => mf.getR2Bucket("FILES"),
    url: async () => (await mf.ready).href,
    replace: async () => {
      await mf.dispose();
      mf = launch();
      await mf.ready;
      groups = await mf.getDurableObjectNamespace("ORGANIZATIONS");
      ns = await mf.getDurableObjectNamespace("ROOMS");
    },
    upgrade: (drive: string, token: string) =>
      mf.dispatchFetch("http://drive.invalid/" + drive, {
        headers: { Upgrade: "websocket", Authorization: "Bearer " + token },
      }),
    organization: (org: string) =>
      groups.get(groups.idFromName(org)) as unknown as {
        nextReport(): Promise<number | null>;
        historyBudget(drive: string, bytes: number): Promise<number>;
        calls(): Promise<{ n: number; rows: number; reads: number; reports: number }>;
        trigger(
          now: number,
          reject?: boolean | "gone" | string[],
        ): Promise<{ org: string; observed: number; drives: { drive: string; used: number }[] }[]>;
      },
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
  packed?: boolean;
  files: (Entry & { text?: string; packed?: boolean })[];
  answers: {
    upload?: string;
    result: string;
    code?: string;
    newest: Entry;
    saved?: string;
  }[];
  next: number | null;
  versions: Version[];
  text: string;
  gatherMs: number;
  retryMs: number;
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
  return { ...(await bind(response.webSocket, counter, sign, onChanges)), drive, token };
}
export async function bind(
  socket: NonNullable<Awaited<ReturnType<Harness["upgrade"]>>["webSocket"]>,
  counter: number,
  sign: string | undefined,
  onChanges?: (page: Reply, ack: () => void) => void,
  count?: (type: string) => void,
) {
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
  socket.accept?.();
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
    count?.(type);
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
