import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { base64Bytes } from "../../../shared/remote-checkout-contract";
import { downloadFile, readPiece, readTerminal, sendPiece, TransferPacer, uploadFile, type DownloadCheckpoint, type UploadCheckpoint } from "../checkout-transfer";
import type { RemoteCallResult } from "../controller";

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const destination = { kind: "workspace" as const, hostId: randomUUID(), workspaceId: randomUUID() };
const bytesOf = (size: number) => Buffer.from(Array.from({ length: size }, (_, i) => (i * 7) & 0xff));

/** A host that stages chunks as the real one does, with hooks to lose replies and drop uploads. */
function fakeHost(file = Buffer.alloc(0)) {
  const staged = new Map<string, { declared: string; bytes: Buffer }>();
  const receipts = new Map<string, RemoteCallResult | "unknown">();
  const unsent = new Map<string, unknown>();
  const host = {
    file, written: 0, sends: 0, reads: 0, dropNext: false, changeAfterReads: -1, replacement: Buffer.alloc(0),
    /** Calls the host ran whose reply was lost, calls that never arrived, and calls whose outcome the host can't tell. */
    lose: new Set<number>(), never: new Set<number>(), unknown: new Set<number>(),
  };
  type Upload = { uploadId: string; path: string; size: number; digest: string; offset: number; base64: string };
  const session = {
    async operate(operation: string, _destination: unknown, params: unknown) {
      expect(operation).toBe("checkout.upload");
      const call = ++host.sends;
      const operationId = randomUUID();
      if (host.never.has(call)) {
        unsent.set(operationId, params);
        return { ok: false, reason: "uncertain", operationId };
      }
      const result = receive(params as Upload);
      receipts.set(operationId, host.unknown.has(call) ? "unknown" : result);
      return host.lose.has(call) || host.unknown.has(call) ? { ok: false, reason: "uncertain", operationId } : { ...result, operationId };
    },
    async statusOf(operationId: string) {
      const receipt = receipts.get(operationId);
      if (receipt === "unknown") return { ok: true, result: { state: "unknown" } };
      return receipt ? { ok: true, result: { state: "succeeded", result: receipt.result } }
        : { ok: true, result: { state: "unconfirmed", operationId } };
    },
    async retry(operationId: string) {
      const params = unsent.get(operationId);
      if (!params) return { ok: false, reason: "not-unconfirmed" };
      unsent.delete(operationId);
      const result = receive(params as Upload);
      receipts.set(operationId, result);
      return { ...result, operationId };
    },
    async read(operation: string, _destination: unknown, params: Record<string, unknown>) {
      expect(operation).toBe("checkout.read");
      if (++host.reads === host.changeAfterReads) host.file = host.replacement;
      const { offset, maxBytes } = params as { offset: number; maxBytes: number };
      const chunk = host.file.subarray(offset, offset + maxBytes);
      return { ok: true, result: { path: params.path, digest: sha256(host.file), size: host.file.length, offset, encoding: "base64",
        base64: chunk.toString("base64") } };
    },
  };
  function receive(input: Upload): RemoteCallResult {
    const { uploadId, offset } = input;
    const declared = JSON.stringify([input.path, input.size, input.digest]);
    if (host.dropNext) {
      host.dropNext = false;
      staged.delete(uploadId);
    }
    let entry = staged.get(uploadId);
    if (!entry) {
      if (offset !== 0) return { ok: true, result: { uploadId, state: "restart" } };
      entry = { declared, bytes: Buffer.alloc(0) };
      staged.set(uploadId, entry);
    }
    if (entry.declared !== declared || offset > entry.bytes.length) return { ok: false, reason: "failed", error: { code: "x", message: "x" } };
    const data = Buffer.from(input.base64, "base64");
    const next = Buffer.alloc(Math.max(entry.bytes.length, offset + data.length));
    entry.bytes.copy(next);
    data.copy(next, offset);
    entry.bytes = next;
    if (next.length < input.size) return { ok: true, result: { uploadId, state: "receiving", received: next.length } };
    staged.delete(uploadId);
    if (sha256(next) !== input.digest) return { ok: true, result: { uploadId, state: "restart" } };
    host.file = next;
    host.written++;
    return { ok: true, result: { uploadId, state: "written", path: input.path, digest: input.digest } };
  }
  return { host, session };
}

describe("resumable checkout transfers", () => {
  it("uploads in chunks, looks up lost replies, resends only what never arrived, and resumes from a checkpoint", async () => {
    const bytes = bytesOf(10_000);
    const { host, session } = fakeHost();
    host.lose.add(2);
    host.never.add(3);
    host.unknown.add(4);
    const seen: UploadCheckpoint[] = [];
    const first = await uploadFile(session, destination, { path: "a.bin", bytes }, { chunkBytes: 3000, onProgress: c => seen.push(c) });
    expect(first).toMatchObject({ ok: false, reason: "uncertain", checkpoint: { received: 9000 } });
    expect(seen.map(c => c.received)).toEqual([3000, 6000, 9000]);
    // The host did place the file; only the reply to the last chunk was lost.
    expect(host.written).toBe(1);
    if (first.ok || !first.checkpoint) throw new Error("expected a checkpoint");
    const resumed = await uploadFile(session, destination, { path: "a.bin", bytes }, { chunkBytes: 3000, checkpoint: first.checkpoint });
    expect(resumed).toEqual({ ok: true, path: "a.bin", digest: sha256(bytes) });
    expect(host.file.equals(bytes)).toBe(true);
    expect(host.written).toBe(1);
    expect(host.sends).toBe(5);
    expect(await uploadFile(session, destination, { path: "a.bin", bytes: bytesOf(9) }, { checkpoint: first.checkpoint }))
      .toEqual({ ok: false, reason: "checkpoint-mismatch" });
  });

  it("starts over once the host dropped the upload, and accepts a file a lost final reply already placed", async () => {
    const bytes = bytesOf(5000);
    const dropped = fakeHost();
    const progress: number[] = [];
    let sends = 0;
    const original = dropped.session.operate;
    dropped.session.operate = async (...args) => {
      if (++sends === 2) dropped.host.dropNext = true;
      return original(...args);
    };
    expect(await uploadFile(dropped.session, destination, { path: "b.bin", bytes }, { chunkBytes: 2000, onProgress: c => progress.push(c.received) }))
      .toEqual({ ok: true, path: "b.bin", digest: sha256(bytes) });
    expect(progress).toEqual([2000, 0, 2000, 4000]);

    const placed = fakeHost(bytes);
    const checkpoint: UploadCheckpoint = { uploadId: randomUUID(), path: "b.bin", size: bytes.length, digest: sha256(bytes), expectedDigest: null,
      received: 4000 };
    expect(await uploadFile(placed.session, destination, { path: "b.bin", bytes }, { chunkBytes: 2000, checkpoint }))
      .toEqual({ ok: true, path: "b.bin", digest: sha256(bytes) });
    expect(placed.host.written).toBe(0);
  });

  it("refuses an empty or oversized file and an invalid chunk size", async () => {
    const { session } = fakeHost();
    expect(await uploadFile(session, destination, { path: "c.bin", bytes: Buffer.alloc(0) })).toMatchObject({ ok: false, reason: "invalid-params" });
    expect(await uploadFile(session, destination, { path: "c.bin", bytes: bytesOf(4) }, { chunkBytes: 3 * 1024 * 1024 }))
      .toMatchObject({ ok: false, reason: "invalid-params" });
    expect(await downloadFile(session, destination, "c.bin", { chunkBytes: 0 })).toMatchObject({ ok: false, reason: "invalid-params" });
  });

  it("downloads one version in chunks, resumes from a checkpoint and starts over when the file changes", async () => {
    const bytes = bytesOf(7000);
    const { host, session } = fakeHost(bytes);
    const seen: DownloadCheckpoint[] = [];
    expect(await downloadFile(session, destination, "d.bin", { chunkBytes: 3000, onProgress: c => seen.push(c) }))
      .toEqual({ ok: true, bytes, digest: sha256(bytes) });
    expect(seen.map(c => c.received)).toEqual([3000, 6000]);

    host.reads = 0;
    expect(await downloadFile(session, destination, "d.bin", { chunkBytes: 3000, checkpoint: seen[0] }))
      .toEqual({ ok: true, bytes, digest: sha256(bytes) });
    expect(host.reads).toBe(2);

    host.reads = 0;
    host.changeAfterReads = 2;
    host.replacement = bytesOf(4000).reverse();
    expect(await downloadFile(session, destination, "d.bin", { chunkBytes: 3000 }))
      .toEqual({ ok: true, bytes: host.replacement, digest: sha256(host.replacement) });
    expect(await downloadFile(session, destination, "d.bin", { checkpoint: { ...seen[0]!, received: 1 } }))
      .toMatchObject({ ok: false, reason: "invalid-params" });
  });

  it("paces from an empty bucket at its rate and saves at most its burst", async () => {
    let now = 0;
    const waits: number[] = [];
    const pacer = new TransferPacer({ bytesPerSecond: 1000, burstBytes: 4000 }, () => now, async ms => { waits.push(ms); now += ms; });
    await pacer.take(1000);
    expect(waits).toEqual([1000]);
    now += 10_000;
    await Promise.all([pacer.take(4000), pacer.take(1000)]);
    expect(waits).toEqual([1000, 1000]);
    await pacer.take(9000);
    expect(waits).toEqual([1000, 1000, 4000]);
  });

  it("sends and reads one piece at the pace of a relayed line, and looks up a lost answer", async () => {
    vi.useFakeTimers();
    try {
      const bytes = bytesOf(3 * 1024 * 1024), { host, session } = fakeHost(bytes), at: number[] = [], began = Date.now();
      const piece = (offset: number) => ({ uploadId: "u", path: "a.bin", size: bytes.length, digest: sha256(bytes), offset, base64: bytes.subarray(offset, offset + 1024 * 1024).toString("base64") });
      const relayed = { ...session, host: { carrier: "relay" }, operate: (...sent: Parameters<typeof session.operate>) => { at.push(Date.now() - began); return session.operate(...sent); } };
      host.lose.add(2);
      const answers = [];
      for (const offset of [0, 1024 * 1024]) {
        const sent = sendPiece(relayed, "checkout.upload", destination, piece(offset));
        await vi.advanceTimersByTimeAsync(600);
        expect(at).toHaveLength(answers.length);
        await vi.advanceTimersByTimeAsync(1_400);
        answers.push(await sent);
      }
      expect(answers).toMatchObject([{ ok: true, result: { received: 1024 * 1024 } }, { ok: true, result: { received: 2 * 1024 * 1024 } }]);
      // 1 MiB is 1.33 MiB on the line, which takes 1.33 seconds, those between two pieces among them.
      expect(at.map(ms => Math.round(ms / 100))).toEqual([13, 27]);
      const read = readPiece(relayed, "checkout.read", destination, { path: "a.bin", offset: 0, maxBytes: 1024 * 1024 } as { maxBytes: number });
      await vi.advanceTimersByTimeAsync(0);
      expect(host.reads).toBe(0);
      await vi.advanceTimersByTimeAsync(1_400);
      expect(await read).toMatchObject({ ok: true });
      // Without the Relay nothing waits.
      expect(await sendPiece(session, "checkout.upload", destination, piece(2 * 1024 * 1024))).toMatchObject({ ok: true, result: { state: "written" } });
    } finally { vi.useRealTimers(); }
  });

  it("reads an empty file", async () => {
    const { session } = fakeHost(Buffer.alloc(0));
    expect(await downloadFile(session, destination, "e.bin")).toEqual({ ok: true, bytes: Buffer.alloc(0), digest: sha256(Buffer.alloc(0)) });
    expect(base64Bytes("")).toBe(0);
  });
});

it("shares the slower transfer bucket across both directions and restores normal throughput", async () => {
  vi.useFakeTimers();
  try {
    const host = { carrier: "relay" }, read = vi.fn(async () => ({ ok: true })), operate = vi.fn(async () => ({ ok: true }));
    const session = { host, read, operate, slow: true } as unknown as Parameters<typeof readPiece>[0] & { slow: boolean };
    const upload = sendPiece(session, "chats.attach", destination, { base64: Buffer.alloc(192 * 1024).toString("base64") });
    const download = readPiece(session, "chats.attachment", destination, { maxBytes: 192 * 1024 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(operate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(operate).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    await Promise.all([upload, download]);
    session.slow = false;
    const fast = readPiece(session, "chats.attachment", destination, { maxBytes: 192 * 1024 });
    await vi.advanceTimersByTimeAsync(300);
    await fast;
    expect(read).toHaveBeenCalledTimes(2);
  } finally { vi.useRealTimers(); }
});

it("moves ten MiB intact each way while the Relay asks for slow transfers", async () => {
  vi.useFakeTimers();
  try {
    const bytes = Buffer.alloc(10 * 1024 * 1024, "File with several pieces");
    const { session } = fakeHost();
    const relayed = { ...session, host: { carrier: "relay" }, slow: true };
    const up = uploadFile(relayed, destination, { path: "large", bytes });
    await vi.advanceTimersByTimeAsync(55_000);
    expect(await up).toMatchObject({ ok: true, digest: sha256(bytes) });
    const down = downloadFile(relayed, destination, "large");
    await vi.advanceTimersByTimeAsync(55_000);
    const received = await down;
    expect(received.ok && received.bytes.equals(bytes)).toBe(true);
  } finally { vi.useRealTimers(); }
});

it("charges full terminal pages as JSON on the same pacer as files and only delays the next read of that shell", async () => {
  const terminalId = randomUUID(), other = randomUUID();
  const page = { output: "\x1b".repeat(32_768), next: 32_768, gap: false, terminalId };
  const read = vi.fn().mockResolvedValue({ ok: true, result: { output: "$ " } })
    .mockResolvedValueOnce({ ok: true, result: page });
  const session = { ...fakeHost().session, read, host: { carrier: "relay" } };
  let release!: () => void;
  const take = vi.spyOn(TransferPacer.prototype, "take").mockResolvedValue(undefined)
    .mockReturnValueOnce(new Promise<void>(resolve => { release = resolve; }));
  try {
    await readTerminal(session, destination, { terminalId, after: 0 });
    expect(take).toHaveBeenCalledWith(Buffer.byteLength(JSON.stringify(page)), "read-ahead");
    const pending = readTerminal(session, destination, { terminalId, after: page.next });
    await readTerminal(session, destination, { terminalId: other, after: 0 });
    await readTerminal(session, destination, {});
    expect(read).toHaveBeenCalledTimes(3);
    expect(take).toHaveBeenCalledOnce();
    await readPiece(session, "checkout.read", destination, { maxBytes: 100 });
    expect(take.mock.contexts[1]).toBe(take.mock.contexts[0]);
    release();
    await pending;
    expect(read).toHaveBeenCalledTimes(5);
    await readTerminal({ ...session, host: { carrier: "direct" } }, destination, { terminalId });
    expect(take).toHaveBeenCalledTimes(2);
  } finally { release(); take.mockRestore(); }
});

it("keeps reading from an older slow computer at least as often as the old 50 ms loop", async () => {
  vi.useFakeTimers();
  try {
    const terminalId = randomUUID();
    const read = vi.fn().mockResolvedValue({ ok: true, result: { output: "x".repeat(32_768) } });
    const session = { ...fakeHost().session, read, slow: true, host: { carrier: "relay" } };
    await readTerminal(session, destination, { terminalId, after: 0 });
    const next = readTerminal(session, destination, { terminalId, after: 32_768 });
    await vi.advanceTimersByTimeAsync(50);
    expect(read).toHaveBeenCalledTimes(2);
    await next;
    await vi.runAllTimersAsync();
  } finally { vi.useRealTimers(); }
});
