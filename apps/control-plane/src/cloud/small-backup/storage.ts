import { randomUUID } from "node:crypto";
import type { CloudAgentCredentialKeys } from "../../agent-credentials/agent-credential-envelope.js";
import { FRAME_BYTES, WORKSPACE_LIMIT } from "./format.js";
import type { Budget } from "./deadline.js";
import { check } from "./git.js";
import { issueKey, unlockKey, type Envelope } from "./keys.js";
import { binding, objectFor, ownsObject, type Address } from "./object.js";
import { expiresAfterUse } from "./retention.js";

export type Access = { workspace: string; accessEpoch: string };
export type Stop = { machine: string; generation: string; attempt: string };
export type Receipt = { size: number; listBytes: number; digest: string };
export type Pointer = Address & Receipt & { envelope: Envelope };
type UploadHeaders = { IfNoneMatch: "*"; ChecksumSHA256?: string };
export type Snapshot = { latest: string | undefined; older: string | undefined; lastUse: number };
export type Row = Access & {
  authorized: boolean; deleted?: boolean; wakeWaiting?: boolean; lastUse: number; stop?: Stop;
  pending?: Address; publishedAttempt?: string;
  slots?: { latest: Pointer; older?: Pointer; expiresAt: number };
};

// Only the test has an implementation. atomic must resolve current rights
// and stop state under the same lock as the change and commit synchronously
// with the callback. A pending object is registered before allowing a PUT.
export interface Storage {
  atomic<T>(workspace: string, signal: AbortSignal, use: (row: Row | undefined) => T): Promise<T>;
  // Require both PUT validation and HEAD with a full SHA-256 before opting in.
  signedSha256?: boolean;
  head(object: string, signal: AbortSignal): Promise<{ size: number; checksum?: string }>;
  put(object: string, bytes: Buffer, signal: AbortSignal, signed: UploadHeaders): Promise<void>;
  get(object: string, signal: AbortSignal, prefixBytes?: number): Promise<Buffer>;
  isRetired(workspace: string, object: string): Promise<boolean>;
  remove(object: string): Promise<void>;
}

export function validate({ size, listBytes, digest }: Receipt) {
  check(Number.isInteger(size) && size > FRAME_BYTES && size <= WORKSPACE_LIMIT);
  check(Number.isInteger(listBytes) && listBytes > 72 && listBytes < size - 28);
  check(/^[a-f0-9]{64}$/.test(digest));
}

async function verify(storage: Storage, pointer: Pointer, signal: AbortSignal) {
  const { size, checksum } = await storage.head(pointer.object, signal);
  check(size === pointer.size);
  if (storage.signedSha256 || checksum !== undefined) check(checksum === Buffer.from(pointer.digest, "hex").toString("base64"));
}

// Resuming use after a full idle period must not bring back an object
// that's already expired but still waiting for physical removal.
function active(row: Row) {
  return row.slots && row.lastUse < row.slots.expiresAt ? row.slots : undefined;
}

function current(row: Row, snapshot: Snapshot) {
  const slots = active(row);
  check(slots?.latest.object === snapshot.latest && slots?.older?.object === snapshot.older &&
    row.lastUse === snapshot.lastUse);
}

function addressOf({ workspace, object, version, madeAt }: Address): Address {
  return { workspace, object, version, madeAt };
}

// The get and put closures stand in for scoped machine-to-storage requests.
// The server handles only metadata, key grants and the choice of prior slot.
export function backupService(storage: Storage, keys: CloudAgentCredentialKeys) {
  function session(access: Access, budget: Budget, claim?: Stop) {
    const stop = claim && { ...claim };
    const { workspace, accessEpoch } = access;
    const { signal } = budget;
    function atomic<T>(use: (row: Row) => T) {
      budget.check();
      return storage.atomic(workspace, signal, row => {
        budget.check();
        check(row && row.workspace === workspace && row.authorized && !row.deleted && row.accessEpoch === accessEpoch &&
          Date.now() < expiresAfterUse(row.lastUse));
        if (stop) check(!row.wakeWaiting && row.stop && row.stop.generation === stop.generation && row.stop.attempt === stop.attempt &&
          row.stop.machine === stop.machine && row.publishedAttempt !== stop.attempt);
        return use(row);
      });
    }

    async function load(object: string, listOnly: boolean) {
      const pointer = await atomic(row => {
        const slots = active(row);
        const slot = slots?.latest.object === object ? slots.latest : slots?.older;
        check(slot && slot.object === object && slot.workspace === workspace);
        binding(slot);
        validate(slot);
        return slot;
      });
      budget.check();
      if (listOnly) await verify(storage, pointer, signal);
      budget.check();
      return {
        address: addressOf(pointer), digest: pointer.digest, size: listOnly ? pointer.listBytes : pointer.size,
        get: () => storage.get(object, signal, listOnly ? pointer.listBytes : undefined),
        unlock: () => atomic(row => {
          const slots = active(row);
          check(slots?.latest.object === object || slots?.older?.object === object);
          return unlockKey(pointer, pointer.envelope, keys);
        }),
      };
    }

    async function begin(snapshot: Snapshot) {
      check(stop);
      const address = await atomic(row => {
        current(row, snapshot);
        const address: Address = { version: 2, workspace, object: objectFor(workspace, randomUUID()), madeAt: Date.now() };
        row.pending = address;
        return address;
      });
      budget.check();
      const envelope = issueKey(address, keys);
      return {
        address: addressOf(address), key: unlockKey(address, envelope, keys),
        prepare({ size, listBytes, digest }: Receipt, keep?: string) {
          budget.check();
          const pointer = { ...address, envelope, size, listBytes, digest };
          validate(pointer);
          const signed: UploadHeaders = { IfNoneMatch: "*" };
          if (storage.signedSha256) signed.ChecksumSHA256 = Buffer.from(digest, "hex").toString("base64");
          return {
            put: (bytes: Buffer) => storage.put(address.object, bytes, signal, signed),
            async confirm() {
              budget.check();
              await verify(storage, pointer, signal);
              await atomic(row => {
                current(row, snapshot);
                check(row.pending?.object === pointer.object);
                const slots = active(row);
                const older = keep === snapshot.latest ? slots?.latest : slots?.older;
                check(keep === undefined || (older && keep === older.object));
                row.slots = { latest: pointer, ...(keep && older && { older }), expiresAt: expiresAfterUse(row.lastUse) };
                row.publishedAttempt = stop.attempt;
                delete row.pending;
              });
            },
          };
        },
      };
    }

    return {
      snapshot: (): Promise<Snapshot> => atomic(row => {
        const slots = active(row);
        return { latest: slots?.latest.object, older: slots?.older?.object, lastUse: row.lastUse };
      }),
      load, begin,
      recheck: (snapshot: Snapshot) => atomic(row => current(row, snapshot)),
      finish: (snapshot: Snapshot) => atomic(row => {
        current(row, snapshot);
        if (stop) {
          check(snapshot.latest && row.slots);
          row.slots.expiresAt = expiresAfterUse(row.lastUse);
          row.publishedAttempt = stop.attempt;
          delete row.pending;
        }
      }),
    };
  }
  return session;
}
export type BackupService = ReturnType<typeof backupService>;

// Only for immutable objects already retired by the authority. Never list
// or delete by a shared prefix, even when the workspace itself is gone.
export async function removeRetired(storage: Storage, workspace: string, retired: string[], mode: "report" | "remove" = "report") {
  let eligible = 0, removed = 0;
  try {
    for (const object of new Set(retired)) {
      if (!ownsObject(workspace, object) || !await storage.isRetired(workspace, object)) continue;
      eligible++;
      if (mode === "remove") {
        await storage.remove(object);
        removed++;
      }
    }
    return { eligible, removed };
  } catch { throw new Error("backup_cleanup_failed"); }
}
