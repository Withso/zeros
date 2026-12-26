import { createHash, randomUUID } from "node:crypto";
import type { RemoteDestination } from "@zeros/protocol/remote-host";
import { base64Bytes, DEFAULT_BINARY_READ_BYTES, MAX_RESUMABLE_BYTES, MAX_TRANSFER_BYTES } from "../../shared/remote-checkout-contract";
import type { RemoteCallResult, RemoteHostSession } from "./controller";

type TransferSession = Pick<RemoteHostSession, "operate" | "read" | "statusOf" | "retry"> & { readonly host?: { readonly carrier: string } };
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
// A host drops an upload after a day without chunks, or its bytes not matching. Starting over more often means it can't progress.
const RESTARTS = 2;

/**
 * The Relay meters each host's room at 2 MiB/s with an 8 MiB burst, across
 * every peer and both directions, and ends a stream that overspends. Its
 * bucket may be nearly empty when a transfer starts, so transfers on one
 * connection start with nothing saved and earn at half its rate, up to half
 * its burst: they never overtake the Relay's refill.
 */
export const RELAY_TRANSFER_PACE = Object.freeze({ bytesPerSecond: 1024 * 1024, burstBytes: 4 * 1024 * 1024 });

/** A token bucket of wire bytes, empty at first. `take` resolves once the bytes fit. */
export class TransferPacer {
  private tokens = 0;
  private at: number;
  private queue: Promise<void> = Promise.resolve();
  constructor(private readonly pace: { bytesPerSecond: number; burstBytes: number },
    private readonly now: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms))) {
    this.at = now();
  }

  take(bytes: number): Promise<void> {
    const turn = this.queue.then(async () => {
      const cost = Math.min(bytes, this.pace.burstBytes);
      this.refill();
      if (this.tokens < cost) {
        await this.sleep(Math.ceil((cost - this.tokens) / this.pace.bytesPerSecond * 1000));
        this.refill();
      }
      this.tokens -= cost;
    });
    this.queue = turn.catch(() => {});
    return turn;
  }

  private refill() {
    const now = this.now();
    this.tokens = Math.min(this.pace.burstBytes, this.tokens + Math.max(0, now - this.at) / 1000 * this.pace.bytesPerSecond);
    this.at = now;
  }
}

const pacers = new WeakMap<object, TransferPacer>();
/** What a chunk costs on the wire: its base64 text and room for the envelope and records around it. */
const wireBytes = (chunk: number) => Math.ceil(chunk / 3) * 4 + 4096;
function pacerFor(session: TransferSession): TransferPacer | null {
  if (session.host?.carrier !== "relay") return null;
  let pacer = pacers.get(session);
  if (!pacer) pacers.set(session, pacer = new TransferPacer(RELAY_TRANSFER_PACE));
  return pacer;
}

/** Where an interrupted upload stands. Keep it, then call `uploadFile` again with a new session and the same bytes. */
export type UploadCheckpoint = Readonly<{
  uploadId: string; path: string; size: number; digest: string; expectedDigest: string | null; received: number;
}>;

/** Where an interrupted download stands: the chunks so far, of the file version `digest`. */
export type DownloadCheckpoint = Readonly<{ path: string; digest: string; size: number; received: number; chunks: readonly Buffer[] }>;

export type UploadResult =
  | { ok: true; path: string; digest: string }
  | { ok: false; reason: string; checkpoint?: UploadCheckpoint };

export type DownloadResult =
  | { ok: true; bytes: Buffer; digest: string }
  | { ok: false; reason: string; checkpoint?: DownloadCheckpoint };

type Options<C> = { chunkBytes?: number; checkpoint?: C; onProgress?: (checkpoint: C) => void };

/** One piece of a file whose sender asks for the next one itself. It waits for its turn on the line, and a lost answer is looked up. */
export async function sendPiece(session: TransferSession, operation: string, destination: RemoteDestination, piece: { base64: string }): Promise<RemoteCallResult & { operationId?: string }> {
  await pacerFor(session)?.take(wireBytes(base64Bytes(piece.base64)));
  const sent = await session.operate(operation, destination, piece);
  return { ...await settled(session, sent), ...(sent.operationId && { operationId: sent.operationId }) };
}

/** One piece of a file there. What it may cost is taken before it is asked for. */
export async function readPiece(session: TransferSession, operation: string, destination: RemoteDestination, asked: { maxBytes: number }): Promise<RemoteCallResult> {
  await pacerFor(session)?.take(wireBytes(asked.maxBytes));
  return session.read(operation, destination, asked);
}

/**
 * Sends a file of up to MAX_RESUMABLE_BYTES in chunks: a new file, or with
 * `expectedDigest` a replacement of that tracked file. The host places it only
 * once every byte arrived and matches. A lost reply is looked up and, when the
 * host never received the chunk, sent again under its id; when the host may
 * have, the call returns a checkpoint to continue from on a new connection.
 */
export async function uploadFile(session: TransferSession, destination: RemoteDestination,
  file: { path: string; bytes: Buffer; expectedDigest?: string }, options: Options<UploadCheckpoint> = {}): Promise<UploadResult> {
  const { path, bytes } = file;
  const chunkBytes = chunkSize(options.chunkBytes);
  if (!bytes.length || bytes.length > MAX_RESUMABLE_BYTES || chunkBytes === null) return { ok: false, reason: "invalid-params" };
  const whole = sha256(bytes);
  const fresh = (): UploadCheckpoint => ({
    uploadId: randomUUID(), path, size: bytes.length, digest: whole, expectedDigest: file.expectedDigest ?? null, received: 0,
  });
  let checkpoint = fresh();
  const earlier = options.checkpoint;
  if (earlier) {
    if (earlier.path !== path || earlier.size !== checkpoint.size || earlier.digest !== checkpoint.digest ||
        earlier.expectedDigest !== checkpoint.expectedDigest || earlier.received >= earlier.size)
      return { ok: false, reason: "checkpoint-mismatch" };
    checkpoint = earlier;
  }
  const pacer = pacerFor(session);
  for (let restarts = 0; ;) {
    const { uploadId, size, digest, expectedDigest, received } = checkpoint;
    const chunk = bytes.subarray(received, received + chunkBytes);
    await pacer?.take(wireBytes(chunk.length));
    const params = {
      uploadId, path, size, digest, ...(expectedDigest ? { expectedDigest } : {}), offset: received,
      encoding: "base64", base64: chunk.toString("base64"),
    };
    const answer = await settled(session, await session.operate("checkout.upload", destination, params));
    if (!answer.ok) return { ok: false, reason: answer.reason ?? "failed", checkpoint };
    const report = answer.result as { state: "receiving"; received: number } | { state: "written"; path: string; digest: string } |
      { state: "restart" };
    if (report.state === "written") return { ok: true, path: report.path, digest: report.digest };
    if (report.state === "receiving") {
      checkpoint = { ...checkpoint, received: report.received };
      options.onProgress?.(checkpoint);
      continue;
    }
    // The host no longer stages this upload. After a lost final reply, the file may already be in place.
    if (received > 0 && (await currentDigest(session, destination, path)) === digest) return { ok: true, path, digest };
    if (++restarts > RESTARTS) return { ok: false, reason: "restarted", checkpoint };
    checkpoint = fresh();
    options.onProgress?.(checkpoint);
  }
}

/**
 * Reads a tracked file of up to MAX_RESUMABLE_BYTES in chunks, all of one
 * version. A file that changes meanwhile is read again from the start; the
 * bytes are returned only when they match the digest the host reported.
 */
export async function downloadFile(session: TransferSession, destination: RemoteDestination, path: string,
  options: Options<DownloadCheckpoint> = {}): Promise<DownloadResult> {
  const chunkBytes = chunkSize(options.chunkBytes);
  const earlier = options.checkpoint;
  if (chunkBytes === null || (earlier && (earlier.path !== path ||
      earlier.received !== earlier.chunks.reduce((sum, chunk) => sum + chunk.length, 0) || earlier.received >= earlier.size)))
    return { ok: false, reason: "invalid-params" };
  let state = earlier ? { digest: earlier.digest, size: earlier.size, received: earlier.received, chunks: [...earlier.chunks] } : null;
  const checkpoint = (): DownloadCheckpoint | undefined => state ? { path, ...state, chunks: [...state.chunks] } : undefined;
  const pacer = pacerFor(session);
  for (let restarts = 0; ;) {
    await pacer?.take(wireBytes(state ? Math.min(chunkBytes, state.size - state.received) : chunkBytes));
    const answer = await session.read("checkout.read", destination, { path, encoding: "base64", offset: state?.received ?? 0, maxBytes: chunkBytes });
    if (!answer.ok) return { ok: false, reason: answer.reason ?? "failed", ...(state ? { checkpoint: checkpoint() } : {}) };
    const chunk = answer.result as { digest: string; size: number; base64: string };
    if (state && (chunk.digest !== state.digest || chunk.size !== state.size)) {
      // Another version: what arrived so far belongs to the old one.
      if (++restarts > RESTARTS) return { ok: false, reason: "changed" };
      state = null;
      continue;
    }
    const data = Buffer.from(chunk.base64, "base64");
    state ??= { digest: chunk.digest, size: chunk.size, received: 0, chunks: [] };
    state.chunks.push(data);
    state.received += data.length;
    if (state.received < state.size) {
      options.onProgress?.(checkpoint()!);
      continue;
    }
    const bytes = Buffer.concat(state.chunks, state.size);
    if (sha256(bytes) === state.digest) return { ok: true, bytes, digest: state.digest };
    if (++restarts > RESTARTS) return { ok: false, reason: "changed" };
    state = null;
  }
}

function chunkSize(requested: number | undefined): number | null {
  const size = requested ?? DEFAULT_BINARY_READ_BYTES;
  return Number.isSafeInteger(size) && size > 0 && size <= MAX_TRANSFER_BYTES ? size : null;
}

/** A send with no conclusive answer: asks the host, and resends under its id only what the host never received. */
async function settled(session: TransferSession, sent: RemoteCallResult & { operationId?: string }): Promise<RemoteCallResult> {
  if (sent.ok || sent.reason !== "uncertain" || !sent.operationId) return sent;
  const status = await session.statusOf(sent.operationId);
  if (!status.ok) return { ok: false, reason: "uncertain" };
  const found = status.result as { state: string; result?: unknown; error?: RemoteCallResult["error"] };
  if (found.state === "succeeded") return { ok: true, result: found.result };
  if (found.state === "failed") return { ok: false, reason: "failed", ...(found.error ? { error: found.error } : {}) };
  if (found.state === "unconfirmed") return session.retry(sent.operationId);
  return { ok: false, reason: "uncertain" };
}

async function currentDigest(session: TransferSession, destination: RemoteDestination, path: string): Promise<string | null> {
  const answer = await session.read("checkout.read", destination, { path, encoding: "base64", offset: 0, maxBytes: 1 });
  return answer.ok ? (answer.result as { digest: string }).digest : null;
}
