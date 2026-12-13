import { randomUUID } from "node:crypto";
import { renameSync, unlinkSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { RemoteDeviceKeySchema, RemoteGrantSummarySchema } from "@zeros/protocol/remote-pairing";
import {
  CONTROLLER_FILE_LIMIT, DirectorySyncError, PAIRING_ALIAS, changeDirectory, readPrivateFile, writeNewPrivateFile,
} from "./controller-identity";
import { SSH_PIN_ALGORITHMS, sshHostKeyValid } from "./ssh-carrier";

const uuid = z.uuid().refine(value => value === value.toLowerCase(), "Use the lowercase form of this id");
const time = z.number().int().nonnegative().safe();

const SshSchema = z.object({
  user: z.string().regex(/^[A-Za-z_][A-Za-z0-9._-]{0,63}$/),
  host: z.string().regex(/^(?!-)[A-Za-z0-9.:-]{1,253}$/),
  port: z.number().int().min(1).max(65_535),
  /**
   * The pairing's alias: the name its SSH pin and its device key are recorded
   * under. Made fresh for each pairing and bound to it for good.
   */
  hostKeyAlias: z.string().regex(PAIRING_ALIAS),
  identityFile: z.string().min(1).max(4096).refine(value => path.isAbsolute(value) && !/[\0\n\r"'\\$]/.test(value)),
}).strict();

const SshPinSchema = z.object({ algorithm: z.enum(SSH_PIN_ALGORITHMS), key: z.string() }).strict()
  .refine(pin => sshHostKeyValid(pin.algorithm, pin.key), "not a complete SSH public key of its type");

/**
 * One paired host, as the controller keeps it: who the host is (both pins),
 * how to reach it, the controllerId it issued, the public half of this
 * pairing's own device key and the grant the host confirmed. Nothing from the
 * host's workspaces, chats or files: their content is only ever read from the
 * host.
 */
export const PairedHostSchema = z.object({
  hostId: uuid,
  profileId: uuid,
  /** The Zeros device key pin. */
  hostKey: RemoteDeviceKeySchema,
  controllerId: uuid,
  /** This pairing's device key, as the host registered it. */
  controllerKey: RemoteDeviceKeySchema,
  ssh: SshSchema,
  /** The SSH host key pin the owner confirmed; the pin file must hold exactly this key. */
  sshPin: SshPinSchema,
  /** What the host last confirmed in a signed approval or welcome. */
  grant: RemoteGrantSummarySchema,
  pairedAt: time,
  lastSeen: time.nullable(),
}).strict();
export type PairedHost = z.infer<typeof PairedHostSchema>;

/**
 * A pairing the controller confirmed whose verdict never arrived: the host's
 * owner may have approved it. Kept, with its device key, so the owner can
 * recover it with the controller id the host shows, or abandon it.
 */
export const PendingPairingSchema = z.object({
  hostId: uuid,
  profileId: uuid,
  hostKey: RemoteDeviceKeySchema,
  controllerKey: RemoteDeviceKeySchema,
  pairingId: uuid,
  ssh: SshSchema,
  sshPin: SshPinSchema,
  startedAt: time,
  expiresAt: time,
}).strict();
export type PendingPairing = z.infer<typeof PendingPairingSchema>;

export const PAIRED_HOSTS_LIMIT = 64;
export const PENDING_PAIRINGS_LIMIT = 16;

const StoreSchema = z.object({
  version: z.literal(1),
  hosts: z.array(PairedHostSchema).max(PAIRED_HOSTS_LIMIT),
  pending: z.array(PendingPairingSchema).max(PENDING_PAIRINGS_LIMIT),
}).strict()
  .refine(store => new Set(store.hosts.map(host => host.hostId)).size === store.hosts.length, "A host appears twice")
  .refine(store => {
    const aliases = [...store.hosts, ...store.pending].map(entry => entry.ssh.hostKeyAlias);
    return new Set(aliases).size === aliases.length;
  }, "A pairing alias appears twice");
type Store = z.infer<typeof StoreSchema>;

export class PairedHostStoreError extends Error {
  readonly code = "PAIRED_HOSTS_UNVERIFIABLE";
  /**
   * The new records replaced the old ones and are what every reader sees
   * now, but the folder's sync failed: after a crash the previous records
   * may come back. False when nothing was replaced.
   */
  constructor(message: string, readonly committed = false) {
    super(message);
  }
}

/**
 * The paired-host records in the controller profile. A record file that is
 * not exactly this schema, or not a private file of this user, stops every
 * remote host instead of being reset: forgetting hosts is the owner's choice.
 * Every write is checked whole, against the same schema and size limit the
 * reader applies, before it replaces anything: a write that would make the
 * file unreadable is refused and the previous file stays. Writes go to a new
 * private file that is synced and renamed over the old one, so a reader sees
 * the old records or the new ones, never a mix. A write that replaced the
 * file but could not sync its folder throws with `committed` set: callers
 * act on the records now visible, which are the new ones.
 */
export class PairedHostStore {
  constructor(private readonly file: string) {}

  private read(): Store {
    let text: string | null;
    try {
      text = readPrivateFile(this.file, CONTROLLER_FILE_LIMIT);
    } catch (error) {
      throw new PairedHostStoreError((error as Error).message);
    }
    if (text === null) return { version: 1, hosts: [], pending: [] };
    try {
      return StoreSchema.parse(JSON.parse(text));
    } catch {
      throw new PairedHostStoreError("The paired-host records are not in a form this version understands.");
    }
  }

  list(): PairedHost[] {
    return this.read().hosts;
  }

  get(hostId: string): PairedHost | undefined {
    return this.list().find(host => host.hostId === hostId);
  }

  pending(): PendingPairing[] {
    return this.read().pending;
  }

  getPending(alias: string): PendingPairing | undefined {
    return this.pending().find(entry => entry.ssh.hostKeyAlias === alias);
  }

  /** Adds a newly paired host. A host already paired is never overwritten: it must be forgotten first. */
  add(record: PairedHost): void {
    const store = this.read();
    if (store.hosts.some(host => host.hostId === record.hostId)) throw new PairedHostStoreError("This host is already paired.");
    this.write({ ...store, hosts: [...store.hosts, record] });
  }

  /**
   * Records a confirmed pairing whose verdict is still to come. Each pending
   * pairing holds a paired-host slot, so an approval the owner gives can
   * always be recorded.
   */
  addPending(entry: PendingPairing): void {
    const store = this.read();
    if (store.hosts.length + store.pending.length >= PAIRED_HOSTS_LIMIT)
      throw new PairedHostStoreError("This Mac is already paired with as many hosts as it can keep.");
    this.write({ ...store, pending: [...store.pending, entry] });
  }

  /** A pending pairing became a paired host, in one replacement of the file. */
  completePending(alias: string, record: PairedHost): void {
    const store = this.read();
    if (record.ssh.hostKeyAlias !== alias || !store.pending.some(entry => entry.ssh.hostKeyAlias === alias))
      throw new PairedHostStoreError("That pairing is not waiting.");
    if (store.hosts.some(host => host.hostId === record.hostId)) throw new PairedHostStoreError("This host is already paired.");
    this.write({ ...store, pending: store.pending.filter(entry => entry.ssh.hostKeyAlias !== alias), hosts: [...store.hosts, record] });
  }

  removePending(alias: string): PendingPairing | undefined {
    const store = this.read();
    const removed = store.pending.find(entry => entry.ssh.hostKeyAlias === alias);
    if (removed) this.write({ ...store, pending: store.pending.filter(entry => entry !== removed) });
    return removed;
  }

  /** Records what an authenticated welcome confirmed. The pins and identity never change here. */
  seen(hostId: string, update: { lastSeen: number; grant: PairedHost["grant"] }): void {
    const store = this.read();
    const index = store.hosts.findIndex(host => host.hostId === hostId);
    if (index < 0) return;
    const hosts = [...store.hosts];
    hosts[index] = { ...hosts[index]!, lastSeen: update.lastSeen, grant: update.grant };
    this.write({ ...store, hosts });
  }

  forget(hostId: string): PairedHost | undefined {
    const store = this.read();
    const removed = store.hosts.find(host => host.hostId === hostId);
    if (removed) this.write({ ...store, hosts: store.hosts.filter(host => host !== removed) });
    return removed;
  }

  private write(next: Store): void {
    let content: string;
    try {
      content = JSON.stringify(StoreSchema.parse(next));
    } catch {
      throw new PairedHostStoreError("These paired-host records would not be readable, so they were not written.");
    }
    if (Buffer.byteLength(content, "utf8") > CONTROLLER_FILE_LIMIT)
      throw new PairedHostStoreError("These paired-host records would be too large to read, so they were not written.");
    const dir = path.dirname(this.file);
    const temp = path.join(dir, `.hosts.${randomUUID()}.tmp`);
    try {
      changeDirectory(dir, () => {
        writeNewPrivateFile(temp, content);
        try {
          renameSync(temp, this.file);
        } catch (error) {
          unlinkSync(temp);
          throw error;
        }
      });
    } catch (error) {
      if (error instanceof DirectorySyncError) throw new PairedHostStoreError(error.message, true);
      throw error;
    }
  }
}
