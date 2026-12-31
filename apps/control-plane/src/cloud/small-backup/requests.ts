import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { z } from "zod";
import type { CloudAgentCredentialKeys } from "../../agent-credentials/agent-credential-envelope.js";
import { presignCloudStorage, type StaticCloudStorage } from "../storage-credentials.js";
import { withinBudget } from "./deadline.js";
import { check } from "./git.js";
import { issueKey, unlockKey, type Envelope } from "./keys.js";
import type { MachineTicket } from "./machine.js";
import type { Address } from "./object.js";
import { GRANT_SECONDS, type SmallBackupStops } from "./stop-store.js";
import { validate, type Pointer } from "./storage.js";

// Long enough for the whole recovery limit and its second attempt.
const RESTORE_SECONDS = 120;

export function signedObjects(storage: StaticCloudStorage) {
  // The bytes do not exist at signing time. The SDK default signs the
  // checksum of an empty PUT, which is wrong for every sealed archive.
  const { bucket: Bucket, endpoint, accessKeyId, secretAccessKey } = storage;
  const client = new S3Client({ region: "auto", endpoint, forcePathStyle: true, maxAttempts: 1,
    requestChecksumCalculation: "WHEN_REQUIRED", credentials: { accessKeyId, secretAccessKey } });
  return {
    put: (Key: string) => presignCloudStorage(client, new PutObjectCommand({ Bucket, Key, IfNoneMatch: "*" }), GRANT_SECONDS, storage),
    range: (Key: string, size: number) => presignCloudStorage(client,
      new GetObjectCommand({ Bucket, Key, Range: `bytes=0-${size - 1}` }), GRANT_SECONDS, storage),
    whole: (Key: string) => presignCloudStorage(client, new GetObjectCommand({ Bucket, Key }), RESTORE_SECONDS, storage),
    async head(Key: string, signal: AbortSignal) {
      return (await client.send(new HeadObjectCommand({ Bucket, Key }), { abortSignal: signal })).ContentLength;
    },
  };
}

const bytes = (count: number) => z.base64url().max(64).transform(s => Buffer.from(s, "base64url")).refine(b => b.length === count);
const receipt = z.strictObject({ size: z.int(), listBytes: z.int(), digest: z.string().regex(/^[a-f0-9]{64}$/),
  keep: z.enum(["latest", "older"]).optional(),
  envelope: z.strictObject({ keyVersion: z.int().positive(), ciphertext: bytes(32), nonce: bytes(12), authTag: bytes(16) }) });
const request = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("ticket"), id: z.uuid() }),
  z.strictObject({ op: z.literal("finish"), id: z.uuid(), lastUse: z.int(), upload: receipt.optional() }),
]);

function encoded(address: Address, envelope: Envelope, keys: CloudAgentCredentialKeys) {
  const key = unlockKey(address, envelope, keys);
  try { return key.toString("base64url"); } finally { key.fill(0); }
}

export async function wholeGrant(saved: Pointer, storage: Pick<ReturnType<typeof signedObjects>, "whole">, keys: CloudAgentCredentialKeys) {
  validate(saved);
  const { object, version, workspace, madeAt, size, digest } = saved;
  return { address: { object, version, workspace, madeAt }, size, digest, url: await storage.whole(object), key: encoded(saved, saved.envelope, keys) };
}

// The helper can ask any replica. Only the database selects objects and checks
// the current boot. Never put a URL, key or machine output in the command.
export function smallBackupRequests(store: Pick<SmallBackupStops, "open" | "ticket" | "finish">, storage: Omit<ReturnType<typeof signedObjects>, "whole">,
  keys: CloudAgentCredentialKeys) {
  async function prior(slot?: Pointer) {
    if (!slot) return;
    try {
      validate(slot);
      const { object, version, workspace, madeAt, size, listBytes } = slot;
      return { address: { object, version, workspace, madeAt }, size, listBytes,
        url: await storage.range(object, listBytes), key: encoded(slot, slot.envelope, keys) };
    } catch { return; } // An unreadable list cannot prevent the next save.
  }
  return async (token: string, body: unknown, signal: AbortSignal): Promise<MachineTicket | { ok: true }> => {
    const started = performance.now();
    // Include time already spent reaching and waiting for the database.
    const left = (ms: number) => Math.max(0, Math.floor(ms - (performance.now() - started)));
    const input = request.parse(body);
    const auth = { token, id: input.id };

    signal.throwIfAborted();
    if (input.op === "ticket") {
      const { address, snapshot, latest, older, plan, remainingMs } = await store.open(auth);
      check(left(remainingMs) > 0);
      signal.throwIfAborted();
      const [url, first, second] = await Promise.all([storage.put(address.object), prior(latest), prior(older)]);
      const envelope = issueKey(address, keys);
      signal.throwIfAborted();
      return { remainingMs: left(remainingMs), address, snapshot, plan, url, latest: first, older: second, key: encoded(address, envelope, keys),
        envelope: { keyVersion: envelope.keyVersion, ciphertext: envelope.ciphertext.toString("base64url"),
          nonce: envelope.nonce.toString("base64url"), authTag: envelope.authTag.toString("base64url") } };
    }
    const { address, snapshot, remainingMs } = await store.ticket(auth);
    check(snapshot.lastUse === input.lastUse);
    if (input.upload) {
      const { keep, ...receipt } = input.upload;
      validate(receipt);
      check(!keep || snapshot[keep]);
      // Reopen the server-issued envelope against this exact object before
      // accepting a receipt. R2 confirms length, recovery checks all bytes.
      unlockKey(address, receipt.envelope, keys).fill(0);
      const size = await withinBudget(signal, budget => storage.head(address.object, budget.signal), left(remainingMs));
      check(size === receipt.size);
      signal.throwIfAborted();
      await store.finish(auth, snapshot, { ...address, ...receipt }, keep && snapshot[keep]);
    } else await store.finish(auth, snapshot);
    return { ok: true as const };
  };
}
