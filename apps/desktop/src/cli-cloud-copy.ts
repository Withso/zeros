import { createHash, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket from "ws";
import { z } from "zod";
import {
  CLIENT_TOKEN_ROLLOVER_PROTOCOL, CloudConnectionAuthFrameSchema, CloudConnectionRenewedFrameSchema,
} from "@zeros/protocol/cloud-v2-relay";
import {
  CliLoginEnded, CliLoginPending, CliRequestRefused, runCliAccount, type CliAccountDependencies, type VerifiedCliAccount,
} from "./cli-account";

type Socket = {
  on(event: "message", listener: (data: unknown, binary: boolean) => void): unknown;
  on(event: "close", listener: (code?: number, reason?: unknown) => void): unknown;
  on(event: "error", listener: () => void): unknown;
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
  state: z.string(), archivedAt: z.string().nullable(), folder: z.null().optional(),
}) });
const ticket = z.object({
  url: z.string(), protocols: z.tuple([z.literal("zeros.cloud.v2"), z.string().regex(/^ticket\.[A-Za-z0-9._-]{1,2048}$/)]),
  expiresAt: z.iso.datetime(),
});
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const baseline = z.strictObject({ confirmed: digest, sending: digest.optional() });
const read = z.object({ kind: z.literal("text"), exactUtf8: z.literal(true), path: z.string(), content: z.string().max(96 * 1024), bytes: z.int().max(96 * 1024) });
const saved = z.object({ kind: z.literal("success"), path: z.string(), bytes: z.int() });
/** A closed connection, a lapsed login or a stopped workspace. A later pass reconnects. `planned`: the relay ended the
 * socket at its token's end, which a later pass replaces without reporting an interruption. */
class Transient extends Error {
  constructor(readonly asleep = false, readonly planned = false) { super("Cloud file unavailable"); }
}
const disconnected = () => new Transient();
const invalid = () => new Error("Cloud file unavailable");
const open: NonNullable<CopyOptions["openEditor"]> = (url, protocols) => new WebSocket(url, protocols, {
  perMessageDeflate: false, followRedirects: false, handshakeTimeout: 10_000, maxPayload: 1024 * 1024,
});

const ROLLOVER_ACK_MS = 10_000, ROLLOVER_RETRY_MS = [1_000, 3_000, 10_000];

async function editor(account: VerifiedCliAccount, workspace: string, deps: CopyOptions, cycle: AbortSignal, signal: AbortSignal) {
  // One instance binds this socket's first ticket and each renewal ticket. A shared workspace's relay renews the
  // socket in place before its login token ends; any other workspace never sends a schedule.
  const instance = randomUUID();
  let presented = 0;
  const target = ticket.parse(await account.editor(workspace, true, cycle, { instance, presented: value => { presented = value; } }));
  cycle.throwIfAborted();
  const now = deps.now ?? Date.now;
  const serverNow = () => account.serverNow?.() ?? now();
  const active = () => !signal.aborted && now() < account.expiresAt - 10_000;
  if (target.url !== account.base.replace(/^https:/, "wss:") + "/v2/cloud/workspaces/" + workspace + "/bridge") throw invalid();
  if (!active() || Date.parse(target.expiresAt) <= now()) throw disconnected();
  const socket = (deps.openEditor ?? open)(target.url, [...target.protocols, "zeros.cloud.v2.explicit-wake", CLIENT_TOKEN_ROLLOVER_PROTOCOL]);
  let closed = false;
  let failure: Error | undefined;
  let pending: { id?: string; resolve(reply: unknown): void; reject(error: Error): void } | undefined;
  let rollover: { timer?: ReturnType<typeof setTimeout>; request?: string; expiresAt: number; retryUntil: number; attempt: number } | undefined;
  const schedule = (value: { expiresAt: number; refreshAt: number; retryUntil: number }) => {
    clearTimeout(rollover?.timer);
    rollover = { expiresAt: value.expiresAt, retryUntil: value.retryUntil, attempt: 0 };
    const current = rollover;
    current.timer = setTimeout(() => void renew(current), Math.max(0, value.refreshAt - serverNow()));
  };
  const retry = (current: NonNullable<typeof rollover>) => {
    const delay = ROLLOVER_RETRY_MS[Math.min(current.attempt++, ROLLOVER_RETRY_MS.length - 1)]!;
    if (closed || rollover !== current || serverNow() + delay >= current.retryUntil) return;
    current.timer = setTimeout(() => void renew(current), delay);
  };
  /** A fresh ticket for the same instance, under a login token newer than the one this socket presented. */
  async function renew(current: NonNullable<typeof rollover>) {
    if (closed || rollover !== current || current.request || serverNow() >= current.retryUntil) return;
    const id = randomUUID();
    current.request = id;
    let next: string;
    try {
      const minted = ticket.parse(await account.editor(workspace, true, signal,
        { instance, notExpiringBefore: Math.max(current.expiresAt, presented) + 1_000, presented: value => { presented = value; } }));
      next = minted.protocols[1].slice("ticket.".length);
      if (closed || rollover !== current || current.request !== id) return;
      socket.send(JSON.stringify({ type: "CLOUD_CONNECTION_RENEW", id, ticket: next }));
    } catch {
      if (rollover === current && current.request === id) { current.request = undefined; retry(current); }
      return;
    }
    current.timer = setTimeout(() => {
      if (rollover !== current || current.request !== id) return;
      current.request = undefined;
      retry(current);
    }, ROLLOVER_ACK_MS);
  }
  /** Relay frames for the socket's own login, never passed to a request. */
  const relayFrame = (frame: { type?: unknown; requestId?: unknown }) => {
    if (frame.type === "CLOUD_CONNECTION_AUTH") {
      const auth = CloudConnectionAuthFrameSchema.safeParse(frame);
      if (auth.success) schedule(auth.data);
      return true;
    }
    if (frame.type !== "CLOUD_CONNECTION_RENEWED") return false;
    const reply = CloudConnectionRenewedFrameSchema.safeParse(frame);
    const current = rollover;
    if (!reply.success || !current || current.request !== reply.data.requestId) return true;
    clearTimeout(current.timer);
    current.request = undefined;
    if (!("error" in reply.data)) schedule(reply.data);
    // A changed binding ends at the token's end; the next pass reconnects.
    else if (reply.data.error.code !== "binding_changed") retry(current);
    return true;
  };
  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(rollover?.timer);
    rollover = undefined;
    signal.removeEventListener("abort", close);
    pending?.reject(failure ?? disconnected());
    pending = undefined;
    socket.terminate();
  }
  // A worker error or malformed frame is not retried.
  const refuse = () => { failure ??= invalid(); close(); };
  function wait(id?: string) {
    if (!active() || closed || pending) throw disconnected();
    return new Promise<unknown>((resolve, reject) => { pending = { id, resolve, reject }; });
  }
  const send = (id: string, frame: Record<string, unknown>) => {
    if (!active() || closed) throw disconnected();
    socket.send(JSON.stringify({ id, source: "browser", timestamp: now(), ...frame }));
  };
  signal.addEventListener("abort", close, { once: true });
  socket.on("error", () => close());
  // Only a socket that lasted is replaced quietly: a relay that ends each new socket at once is a normal
  // interruption, with its backoff, never a silent loop of fresh tickets.
  const opened = now();
  socket.on("close", (code, reason) => {
    if (code === 1013 && String(reason) === "token_expired" && now() - opened >= 30_000) failure ??= new Transient(false, true);
    close();
  });
  socket.on("message", (bytes, binary) => {
    try {
      if (!active()) return close();
      if (binary) return refuse();
      const frame = JSON.parse(String(bytes));
      if (relayFrame(frame ?? {})) return;
      if (!pending) return;
      if (pending.id === undefined) {
        if (frame.type !== "ENGINE_READY") return;
        send(randomUUID(), { type: "CONNECTED", protocolVersion: z.int().nonnegative().parse(frame.protocolVersion), capabilities: [] });
      } else {
        if (pending.id !== frame.requestId) return;
        if (frame.type !== "WORKSPACE_RESPONSE" || frame.error) return refuse();
      }
      pending.resolve(frame.result);
      pending = undefined;
    } catch (error) {
      if (error instanceof Transient) close();
      else refuse();
    }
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
      /** The relay ended this socket at its token's end, as planned when renewal was not possible. */
      planned: () => failure instanceof Transient && failure.planned,
      async read(path: string) {
        const result = read.parse(await request("file.read", { path, exactUtf8: true }));
        if (result.path !== path || result.bytes !== Buffer.byteLength(result.content) ||
            /\0/u.test(result.content)) throw invalid();
        return result.content;
      },
      async write(path: string, content: string, expectedContent: string) {
        const result = saved.parse(await request("file.write", { path, mirrorText: content, expectedContent }));
        if (result.path !== path || result.bytes !== Buffer.byteLength(content)) throw invalid();
      },
    };
  } catch (error) {
    close();
    throw error;
  }
}

class Conflict extends Error {}
class SourceChanged extends Error {}
class AccessChanged extends Error {}
const retryMs = [1_000, 3_000, 10_000, 30_000, 60_000];
const NETWORK = /^(?:EAI_AGAIN|ENETUNREACH|ENETDOWN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET)$/;

function retryable(error: unknown) {
  if (error instanceof Transient || error instanceof CliLoginPending) return true;
  if (error instanceof CliRequestRefused)
    return error.status >= 500 || error.status === 429 || error.status === 409 && error.code === "cloud_workspace_not_running";
  if (error instanceof DOMException) return error.name === "TimeoutError";
  const code = (error as { cause?: { code?: unknown } })?.cause?.code;
  return error instanceof TypeError && typeof code === "string" && NETWORK.test(code);
}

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
        const pause = (ms: number) => deps.wait ? deps.wait(ms) : sleep(ms, undefined, { signal });
        let retries = 0, waiting = false;
        for (;;) {
          signal.throwIfAborted();
          const cycle = AbortSignal.any([signal, AbortSignal.timeout(45_000)]);
          const owner = async (id: string) => {
            const { workspace } = document.parse(await account.editor(id, false, cycle));
            if (workspace.id !== id || workspace.creatorUserId !== account.accountId || workspace.archivedAt !== null)
              throw new AccessChanged();
            // A stopped workspace is never woken. The first pass after it runs again continues.
            if (workspace.state !== "running") throw new Transient(true);
            return workspace.organizationId;
          };
          try {
            const organization = await owner(from);
            if (organization !== await owner(destination)) throw new AccessChanged();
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
                  if (await owner(from) !== organization || await owner(destination) !== organization) throw new AccessChanged();
                  if (!target.live() || !source.live()) throw disconnected();
                  await target.write(file.path, text, current);
                }
                if (await target.read(file.path) !== text) throw new Conflict();
                if (!source.live() || !target.live()) throw disconnected();
                const latest = hash(text);
                if (file.prior?.confirmed !== latest || file.prior.sending) file.binding.write({ confirmed: latest });
                file.prior = { confirmed: latest };
              }
            } finally { cycle.removeEventListener("abort", terminate); }
          } catch (error) {
            signal.throwIfAborted();
            if (once || !retryable(error)) throw error;
            const planned = error instanceof Transient && error.planned || !!source?.planned() || !!target?.planned();
            terminate();
            source = target = undefined;
            if (planned) {
              await pause(1_000);
              continue;
            }
            const asleep = error instanceof Transient && error.asleep ||
              error instanceof CliRequestRefused && error.code === "cloud_workspace_not_running";
            if (asleep ? !waiting : !retries)
              out(asleep ? "A Cloud workspace is not running. Waiting for it to start." : "Cloud file sync interrupted. Retrying.");
            waiting ||= asleep;
            const slow = asleep || error instanceof CliRequestRefused && error.status === 429;
            // A Zeros briefly unavailable or busy says how long to wait (at most five minutes).
            await pause(error instanceof CliRequestRefused && error.retryAfter
              || (slow ? 60_000 : retryMs[Math.min(retries, retryMs.length - 1)]!));
            retries++;
            continue;
          }
          const message = files.length === 1 ? "Cloud file synchronized." : "Cloud files synchronized.";
          if (once) { out(message); return 0; }
          if (!announced) {
            out(message + " Watching for changes until Ctrl+C.");
            announced = true;
          } else if (retries) out("Cloud file sync resumed.");
          retries = 0;
          waiting = false;
          await pause(30_000);
        }
      } finally {
        try { terminate(); } finally { releaseFiles(files); }
      }
    }, { waitForZeros: !once });
  } catch (error) {
    if (signal.aborted) { out("Cloud file sync stopped."); return 0; }
    out(error instanceof SourceChanged ? "Cloud source changed during sync. Check both workspaces and try again."
      : error instanceof Conflict ? "Cloud file differs on the destination. Resolve it before continuing."
      : error instanceof CliLoginEnded ? error.message
      : "Cloud file sync interrupted. Check both workspaces and access before reconnecting.");
    return 1;
  } finally {
    process.off("SIGINT", quit);
    process.off("SIGTERM", quit);
  }
}
