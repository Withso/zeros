import { createHash, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket from "ws";
import { z } from "zod";
import { runCliAccount, type CliAccountDependencies, type VerifiedCliAccount } from "./cli-account";

type Socket = {
  on(event: "message", listener: (data: unknown, binary: boolean) => void): unknown;
  on(event: "close" | "error", listener: () => void): unknown;
  send(text: string): void;
  terminate(): void;
};
export type CopyOptions = CliAccountDependencies & {
  openEditor?: (url: string, protocols: string[]) => Socket;
  signal?: AbortSignal;
};
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const allowedFile = z.string().min(1).max(512).refine(value => value.split("/").every(part =>
  /^[a-zA-Z0-9_][a-zA-Z0-9 _.-]{0,119}$/.test(part) && !/[ .]$/.test(part) &&
  !/^(?:node_modules|credentials|secrets?|id_rsa|id_ed25519)(?:[.]|$)/i.test(part) &&
  !/\.(?:pem|key|p12|pfx|env)$/i.test(part)));
const document = z.object({ workspace: z.object({
  id: z.uuid(), creatorUserId: z.uuid(), organizationId: z.uuid(), repository: z.string().min(1),
  state: z.literal("running"), archivedAt: z.null(), folder: z.null().optional(),
}) });
const ticket = z.object({
  url: z.string(), protocols: z.tuple([z.literal("zeros.cloud.v2"), z.string().regex(/^ticket\.[A-Za-z0-9._-]{1,2048}$/)]),
  expiresAt: z.iso.datetime(),
});
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const baseline = z.strictObject({ confirmed: digest, sending: digest.optional() });
const read = z.object({ kind: z.literal("text"), exactUtf8: z.literal(true), path: z.string(), content: z.string().max(96 * 1024), bytes: z.int().max(96 * 1024) });
const saved = z.object({ kind: z.literal("success"), path: z.string(), bytes: z.int() });
const disconnected = () => new Error("Cloud file unavailable");
const open: NonNullable<CopyOptions["openEditor"]> = (url, protocols) => new WebSocket(url, protocols, {
  perMessageDeflate: false, followRedirects: false, handshakeTimeout: 10_000, maxPayload: 1024 * 1024,
});

async function editor(account: VerifiedCliAccount, workspace: string, deps: CopyOptions, cycle: AbortSignal, signal: AbortSignal) {
  const target = ticket.parse(await account.editor(workspace, true, cycle));
  cycle.throwIfAborted();
  const now = deps.now ?? Date.now;
  const active = () => !signal.aborted && now() < account.expiresAt - 10_000;
  if (!active() || target.url !== account.base.replace(/^https:/, "wss:") + "/v2/cloud/workspaces/" + workspace + "/bridge" ||
      Date.parse(target.expiresAt) <= now()) throw disconnected();
  const socket = (deps.openEditor ?? open)(target.url, [...target.protocols, "zeros.cloud.v2.explicit-wake"]);
  let closed = false;
  let pending: { id?: string; resolve(reply: unknown): void; reject(error: Error): void } | undefined;
  function close() {
    if (closed) return;
    closed = true;
    signal.removeEventListener("abort", close);
    pending?.reject(disconnected());
    pending = undefined;
    socket.terminate();
  }
  function wait(id?: string) {
    if (!active() || closed || pending) throw disconnected();
    return new Promise<unknown>((resolve, reject) => { pending = { id, resolve, reject }; });
  }
  const send = (id: string, frame: Record<string, unknown>) => {
    if (!active() || closed) throw disconnected();
    socket.send(JSON.stringify({ id, source: "browser", timestamp: now(), ...frame }));
  };
  signal.addEventListener("abort", close, { once: true });
  socket.on("error", close);
  socket.on("close", close);
  socket.on("message", (bytes, binary) => {
    try {
      if (!active() || binary) return close();
      const frame = JSON.parse(String(bytes));
      if (!pending) return;
      if (pending.id === undefined) {
        if (frame.type !== "ENGINE_READY") return;
        send(randomUUID(), { type: "CONNECTED", protocolVersion: z.int().nonnegative().parse(frame.protocolVersion), capabilities: [] });
      } else {
        if (pending.id !== frame.requestId) return;
        if (frame.type !== "WORKSPACE_RESPONSE" || frame.error) return close();
      }
      pending.resolve(frame.result);
      pending = undefined;
    } catch { close(); }
  });
  const request = async (op: "file.read" | "file.write", params: Record<string, string | boolean>) => {
    const id = randomUUID();
    const response = wait(id);
    try { send(id, { type: "WORKSPACE_REQUEST", op, params }); } catch { close(); }
    return response;
  };
  try {
    cycle.addEventListener("abort", close, { once: true });
    try { await wait(); } finally { cycle.removeEventListener("abort", close); }
    return {
      close,
      live: () => !closed && active(),
      async read(path: string) {
        const result = read.parse(await request("file.read", { path, exactUtf8: true }));
        if (result.path !== path || result.bytes !== Buffer.byteLength(result.content) ||
            /\0/u.test(result.content)) throw disconnected();
        return result.content;
      },
      async write(path: string, content: string, expectedContent: string) {
        const result = saved.parse(await request("file.write", { path, mirrorText: content, expectedContent }));
        if (result.path !== path || result.bytes !== Buffer.byteLength(content)) throw disconnected();
      },
    };
  } catch (error) {
    close();
    throw error;
  }
}

class Conflict extends Error {}
class SourceChanged extends Error {}

type MirrorFile = {
  path: string;
  binding: ReturnType<VerifiedCliAccount["mirrorRecord"]>;
  prior?: z.infer<typeof baseline>;
};

function releaseFiles(files: MirrorFile[]) {
  const failures: unknown[] = [];
  for (const file of files) {
    try { file.binding.release(); } catch (error) { failures.push(error); }
  }
  if (failures.length) throw new AggregateError(failures);
}

const MAX_FILES = 8;
function selectedFiles(options: readonly string[]) {
  if (!options.length || options.length > 2 * MAX_FILES || options.length % 2) return;
  const files = new Set<string>();
  for (let i = 0; i < options.length; i += 2) {
    const path = options[i + 1]!;
    if (options[i] !== "--file" || !allowedFile.safeParse(path).success || files.has(path)) return;
    files.add(path);
  }
  return [...files];
}

/** Both workspaces must be live, single-repository workspaces belonging to this creator.
 * Passive device grants cannot open a destination editor. */
export async function runCloudCopy(args: readonly string[], deps: CopyOptions) {
  const [action, flag, a, preview, lease, to, b, ...options] = args;
  const once = options.at(-1) === "--once";
  const paths = selectedFiles(once ? options.slice(0, -1) : options);
  if (action !== "connect" || flag !== "--cloud" || preview !== "--preview" || !lease || to !== "--to-cloud" ||
      !a || !b || !paths || !z.uuid().safeParse(a).success || !z.uuid().safeParse(b).success ||
      a.toLowerCase() === b.toLowerCase()) return 2;
  const from = a.toLowerCase(), destination = b.toLowerCase();
  const out = deps.out ?? console.log;
  const stop = new AbortController();
  const signal = deps.signal ? AbortSignal.any([stop.signal, deps.signal]) : stop.signal;
  const quit = () => stop.abort();
  process.once("SIGINT", quit);
  process.once("SIGTERM", quit);
  try {
    return await runCliAccount(["whoami", preview, lease], deps, async account => {
      const files: MirrorFile[] = [];
      let source: Awaited<ReturnType<typeof editor>> | undefined;
      let target: typeof source;
      const terminate = () => { source?.close(); target?.close(); };
      try {
        let announced = false;
        for (const path of paths) {
          const key = hash(JSON.stringify(["file", account.accountId, from, destination, path]));
          const file: MirrorFile = { path, binding: account.mirrorRecord(key) };
          files.push(file);
          if (file.binding.exists()) file.prior = baseline.parse(file.binding.read());
        }
        for (;;) {
          signal.throwIfAborted();
          const cycle = AbortSignal.any([signal, AbortSignal.timeout(45_000)]);
          const owner = async (id: string) => {
            const { workspace } = document.parse(await account.editor(id, false, cycle));
            if (workspace.id !== id || workspace.creatorUserId !== account.accountId) throw disconnected();
            return workspace.organizationId;
          };
          const organization = await owner(from);
          if (organization !== await owner(destination)) throw disconnected();
          cycle.addEventListener("abort", terminate, { once: true });
          try {
            source ??= await editor(account, from, deps, cycle, signal);
            target ??= await editor(account, destination, deps, cycle, signal);
            // Check every destination before the first write. The worker still
            // compares each file at publication to catch a concurrent edit.
            const plan = [];
            for (const file of files) {
              const current = await target.read(file.path);
              const text = await source.read(file.path);
              if (current !== text && file.prior?.confirmed !== hash(current)) throw new Conflict();
              plan.push({ file, current, text });
            }
            for (const { file, current, text } of plan) {
              if (files.length > 1 && await source.read(file.path) !== text) throw new SourceChanged();
              if (current !== text) {
                if (await owner(from) !== organization || await owner(destination) !== organization ||
                    !target.live() || !source.live()) throw disconnected();
                await target.write(file.path, text, current);
              }
              if (await target.read(file.path) !== text) throw new Conflict();
              if (!source.live() || !target.live()) throw disconnected();
              const latest = hash(text);
              if (file.prior?.confirmed !== latest || file.prior.sending) file.binding.write({ confirmed: latest });
              file.prior = { confirmed: latest };
            }
          } finally { cycle.removeEventListener("abort", terminate); }
          const message = files.length === 1 ? "Cloud file synchronized." : "Cloud files synchronized.";
          if (once) { out(message); return 0; }
          if (!announced) {
            out(message + " Watching for changes until Ctrl+C or a disconnection.");
            announced = true;
          }
          if (deps.wait) await deps.wait(30_000);
          else await sleep(30_000, undefined, { signal });
        }
      } finally {
        try { terminate(); } finally { releaseFiles(files); }
      }
    });
  } catch (error) {
    if (signal.aborted) { out("Cloud file sync stopped."); return 0; }
    out(error instanceof SourceChanged ? "Cloud source changed during sync. Check both workspaces and try again."
      : error instanceof Conflict ? "Cloud file differs on the destination. Resolve it before continuing."
      : "Cloud file sync interrupted. Check both workspaces and access before reconnecting.");
    return 1;
  } finally {
    process.off("SIGINT", quit);
    process.off("SIGTERM", quit);
  }
}
