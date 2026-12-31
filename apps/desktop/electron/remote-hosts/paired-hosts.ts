import { randomUUID } from "node:crypto";
import { renameSync, unlinkSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import path from "node:path";
import { certificate, encoded } from "@zeros/protocol/relay/credentials";
import { z } from "zod";
import { RemoteDeviceKeySchema, RemoteGrantSummarySchema } from "@zeros/protocol/remote-pairing";
import {
  type DeviceKeySealing, CONTROLLER_FILE_LIMIT, DirectorySyncError, PAIRING_ALIAS, changeDirectory, readPrivateFile, writeNewPrivateFile,
} from "./controller-identity";
import type { Pass } from "@zeros/protocol/relay/passes";
import { RecoveryVault, RelayVault, type RelayCredentials } from "./relay-vault";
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

const alias = z.string().regex(PAIRING_ALIAS);
const ssh = SshSchema.omit({ hostKeyAlias: true }).extend({ sshPin: SshPinSchema });
const passRef = z.strictObject({ passId: encoded(16), exp: z.int().positive() });
const relay = certificate.pick({ environment: true, roomId: true }).extend({ certificate });
const pairedRelay = relay.extend({ session: passRef, reentry: passRef });
const pendingRelay = relay.extend({ invitationId: encoded(16), pairing: passRef });

const identity = {
  hostId: uuid, profileId: uuid, hostKey: RemoteDeviceKeySchema, controllerKey: RemoteDeviceKeySchema,
};
const approved = {
  ...identity, controllerId: uuid, grant: RemoteGrantSummarySchema, pairedAt: time, lastSeen: time.nullable(),
};
const waiting = { ...identity, pairingId: uuid, startedAt: time, expiresAt: time };
const route = {
  pairingAlias: alias,
  label: z.string().min(1).max(253).refine(value => !/\p{Cc}/u.test(value)),
  carrier: z.enum(["ssh", "relay", "local"]),
};

function validRoute(entry: {
  carrier: "ssh" | "relay" | "local";
  carriers: { ssh?: unknown; relay?: z.infer<typeof relay>; local?: true };
}) {
  if (entry.carrier === "local" || entry.carriers.local)
    return entry.carrier === "local" && entry.carriers.local === true && !entry.carriers.ssh && !entry.carriers.relay;
  const r = entry.carriers.relay;
  return !!entry.carriers[entry.carrier] && (!r ||
    (r.environment === r.certificate.environment && r.roomId === r.certificate.roomId));
}

export const PairedHostSchema = z.strictObject({
  ...approved, ...route,
  carriers: z.strictObject({ local: z.literal(true).optional(), ssh: ssh.optional(), relay: pairedRelay.optional() }),
}).refine(validRoute);
export type PairedHost = z.infer<typeof PairedHostSchema>;

export const PendingPairingSchema = z.strictObject({
  ...waiting, ...route,
  carriers: z.strictObject({ local: z.literal(true).optional(), ssh: ssh.optional(), relay: pendingRelay.optional() }),
}).refine(validRoute);
export type PendingPairing = z.infer<typeof PendingPairingSchema>;

/** Until an explicit relay connector is installed, never fall back to a saved SSH route. */
export function selectedSsh(entry: PairedHost | PendingPairing) {
  if (entry.carrier !== "ssh" || !entry.carriers.ssh) throw new PairedHostStoreError("SSH is not selected.");
  const { sshPin, ...target } = entry.carriers.ssh;
  return { ...target, expectedPin: sshPin, hostKeyAlias: entry.pairingAlias };
}

/** How many codes this Mac shows for one computer in ten minutes when its invitation asks for the committed code alone. */
const CODES = 3;
const CODES_MS = 10 * 60_000;
const CodesSchema = z.strictObject({ version: z.literal(1), codes: z.record(uuid, z.array(time).max(CODES)) });

/** What a pairing on this Mac is saved under until its computer's own name is known. */
export const LOCAL_LABEL = "This Mac";

export const PAIRED_HOSTS_LIMIT = 64;
export const PENDING_PAIRINGS_LIMIT = 16;

// Allow every formerly writable SSH file to grow by a label (253 ASCII
// bytes at most) and its carrier fields, including v1 pending records.
export const PAIRED_HOSTS_BYTE_LIMIT = CONTROLLER_FILE_LIMIT + 384 * (PAIRED_HOSTS_LIMIT + PENDING_PAIRINGS_LIMIT);

const legacy = { ssh: SshSchema, sshPin: SshPinSchema };
function fromSSH<T extends { ssh: z.infer<typeof SshSchema>; sshPin: z.infer<typeof SshPinSchema> }>(record: T) {
  const { ssh: { hostKeyAlias, ...target }, sshPin, ...rest } = record;
  return { ...rest, label: target.host, pairingAlias: hostKeyAlias, carrier: "ssh" as const, carriers: { ssh: { ...target, sshPin } } };
}

const LegacyStore = z.strictObject({
  version: z.literal(1),
  hosts: z.array(z.strictObject({ ...approved, ...legacy })).max(PAIRED_HOSTS_LIMIT),
  pending: z.array(z.strictObject({ ...waiting, ...legacy })).max(PENDING_PAIRINGS_LIMIT),
});

const StoreSchema = z.strictObject({
  version: z.literal(2),
  hosts: z.array(PairedHostSchema).max(PAIRED_HOSTS_LIMIT),
  pending: z.array(PendingPairingSchema).max(PENDING_PAIRINGS_LIMIT),
})
  .refine(store => new Set(store.hosts.map(host => host.hostId)).size === store.hosts.length, "A host appears twice")
  .refine(store => {
    const aliases = [...store.hosts, ...store.pending].map(entry => entry.pairingAlias);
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

  // Keep network pairings byte-compatible with clients that predate same-machine attachment.
  private read(): Store {
    const network = this.readNetwork();
    try {
      if ([...network.hosts, ...network.pending].some(h => h.carrier === "local")) throw new Error();
      const text = readPrivateFile(this.file + ".local", PAIRED_HOSTS_BYTE_LIMIT);
      if (text === null) return network;
      const local = StoreSchema.parse(JSON.parse(text));
      if ([...local.hosts, ...local.pending].some(h => h.carrier !== "local")) throw new Error();
      return StoreSchema.parse({
        version: 2, hosts: [...network.hosts, ...local.hosts], pending: [...network.pending, ...local.pending],
      });
    } catch {
      throw new PairedHostStoreError("The local pairings could not be verified.");
    }
  }

  private readNetwork(): Store {
    let text: string | null;
    try {
      text = readPrivateFile(this.file, PAIRED_HOSTS_BYTE_LIMIT);
    } catch (error) {
      throw new PairedHostStoreError((error as Error).message);
    }
    if (text === null) return { version: 2, hosts: [], pending: [] };
    let migrated: Store;
    try {
      const data: unknown = JSON.parse(text);
      if (!data || typeof data !== "object" || !("version" in data) || data.version !== 1)
        return StoreSchema.parse(data);
      if (Buffer.byteLength(text) > CONTROLLER_FILE_LIMIT) throw new Error("Oversized legacy store");
      const old = LegacyStore.parse(data);
      migrated = { version: 2, hosts: old.hosts.map(fromSSH), pending: old.pending.map(fromSSH) };
    } catch {
      throw new PairedHostStoreError("The paired-host records are not in a form this version understands.");
    }
    this.write(migrated);
    return migrated;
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
    return this.pending().find(entry => entry.pairingAlias === alias);
  }

  /** Adds a newly paired host. A host already paired is never overwritten: it must be forgotten first. */
  add(record: PairedHost): void {
    if (record.carriers.relay) throw new PairedHostStoreError("Missing sealed credentials.");
    const store = this.read();
    if (store.hosts.some(host => host.hostId === record.hostId)) throw new PairedHostStoreError("This host is already paired.");
    this.write({ ...store, hosts: [...store.hosts, record] }, record.carrier);
  }

  /**
   * Records a confirmed pairing whose verdict is still to come. Each pending
   * pairing holds a paired-host slot, so an approval the owner gives can
   * always be recorded.
   */
  addPending(entry: PendingPairing): void {
    if (entry.carriers.relay) throw new PairedHostStoreError("Missing sealed credentials.");
    const store = this.read();
    if (store.hosts.length + store.pending.length >= PAIRED_HOSTS_LIMIT)
      throw new PairedHostStoreError("This Mac is already paired with as many hosts as it can keep.");
    this.write({ ...store, pending: [...store.pending, entry] }, entry.carrier);
  }

  /** A pending pairing became a paired host, in one replacement of the file. */
  completePending(alias: string, record: PairedHost): void {
    const store = this.read();
    if (record.carriers.relay || record.pairingAlias !== alias || !store.pending.some(entry => entry.pairingAlias === alias && entry.carrier === record.carrier && !entry.carriers.relay))
      throw new PairedHostStoreError("That pairing is not waiting.");
    if (store.hosts.some(host => host.hostId === record.hostId)) throw new PairedHostStoreError("This host is already paired.");
    this.write({ ...store, pending: store.pending.filter(entry => entry.pairingAlias !== alias), hosts: [...store.hosts, record] }, record.carrier);
  }

  relayDeadline(alias: string, deadline: number) {
    const store = this.read();
    const pending = store.pending.find(row => row.pairingAlias === alias && row.carrier === "relay");
    if (!pending) throw new PairedHostStoreError("That relay pairing is not waiting.");
    if (deadline >= pending.expiresAt) return;
    pending.expiresAt = deadline;
    this.write(store, "relay");
  }

  /** Saved before the code is shown. False: this computer had its last one for now. */
  countCode(hostId: string, now: number): boolean {
    const file = this.file + ".codes";
    const text = readPrivateFile(file);
    const codes: Record<string, number[]> = text === null ? {} : CodesSchema.parse(JSON.parse(text)).codes;
    const recent = Object.fromEntries(Object.entries(codes)
      .map(([id, times]) => [id, times.filter(at => Math.abs(now - at) < CODES_MS)] as const).filter(([, times]) => times.length));
    const mine = recent[hostId] ?? [];
    if (mine.length >= CODES) return false;
    this.replace(file, JSON.stringify(CodesSchema.parse({ version: 1, codes: { ...recent, [hostId]: [...mine, now] } })));
    return true;
  }

  removePending(alias: string): PendingPairing | undefined {
    const store = this.read();
    const removed = store.pending.find(entry => entry.pairingAlias === alias);
    if (removed) this.write({ ...store, pending: store.pending.filter(entry => entry !== removed) }, removed.carrier);
    if (removed?.carriers.relay) this.prune(removed.pairingAlias);
    return removed;
  }

  /** Records what an authenticated welcome confirmed. The pins and identity never change here. */
  seen(hostId: string, update: { lastSeen: number; grant: PairedHost["grant"] }): void {
    const store = this.read();
    const index = store.hosts.findIndex(host => host.hostId === hostId);
    if (index < 0) return;
    const hosts = [...store.hosts];
    hosts[index] = { ...hosts[index]!, lastSeen: update.lastSeen, grant: update.grant };
    this.write({ ...store, hosts }, hosts[index]!.carrier);
  }

  checkpoint(aliases: ReadonlySet<string>, at: number): void {
    const store = this.read();
    let changed = false;
    for (const host of store.hosts) {
      if (host.carrier === "local" || !aliases.has(host.pairingAlias) || host.lastSeen === at) continue;
      host.lastSeen = at;
      changed = true;
    }
    if (changed) this.write(store);
  }

  rename(hostId: string, label: string): void {
    const store = this.read(), host = store.hosts.find(row => row.hostId === hostId);
    if (host) this.write({ ...store, hosts: store.hosts.map(row => row === host ? { ...host, label } : row) }, host.carrier);
  }

  forget(hostId: string): PairedHost | undefined {
    const store = this.read();
    const removed = store.hosts.find(host => host.hostId === hostId);
    if (removed) this.write({ ...store, hosts: store.hosts.filter(host => host !== removed) }, removed.carrier);
    if (removed?.carriers.relay) this.prune(removed.pairingAlias);
    return removed;
  }

  /** Only accept metadata and passes received from an authenticated host or a verified invitation. */
  async saveRelay(
    input: PairedHost | PendingPairing, secrets: RelayCredentials, sealing: DeviceKeySealing,
    now: number, mayCommit: () => boolean,
  ): Promise<void> {
    const record = "controllerId" in input ? PairedHostSchema.parse(input) : PendingPairingSchema.parse(input);
    const alias = record.pairingAlias;
    const previous = this.get(record.hostId);
    const waiting = this.getPending(alias);
    if ("controllerId" in record) {
      if (previous) {
        // A carrier update cannot rewrite the principal, SSH route, grant or selection.
        const expected = { ...previous, carriers: { ...previous.carriers, relay: record.carriers.relay } };
        if (!isDeepStrictEqual(record, expected)) throw new PairedHostStoreError("The pairing changed.");
      } else if (!waiting || waiting.carrier !== "relay" || record.carrier !== "relay" || record.carriers.ssh ||
        waiting.hostId !== record.hostId || waiting.profileId !== record.profileId || waiting.hostKey !== record.hostKey ||
        waiting.controllerKey !== record.controllerKey)
        throw new PairedHostStoreError("That relay pairing is not waiting.");
    } else if (previous || waiting || record.carrier !== "relay" || record.carriers.ssh)
      throw new PairedHostStoreError("A new relay pairing is required.");
    const dir = path.dirname(this.file);
    const publish = await new RelayVault(dir, sealing).prepare(record, secrets, now, previous ?? waiting);
    const store = this.read();
    if (!isDeepStrictEqual(previous, store.hosts.find(h => h.hostId === record.hostId)) ||
      !isDeepStrictEqual(waiting, store.pending.find(p => p.pairingAlias === alias)) || !mayCommit())
      throw new PairedHostStoreError("The pairing changed.");
    if ("controllerId" in record) {
      store.pending = store.pending.filter(p => p.pairingAlias !== alias);
      if (previous) store.hosts = store.hosts.map(h => h.hostId === record.hostId ? record : h);
      else store.hosts.push(record);
    } else {
      if (store.hosts.length + store.pending.length >= PAIRED_HOSTS_LIMIT) throw new PairedHostStoreError("No free pairing slot.");
      store.pending.push(record);
    }
    this.write(store, "relay", publish);
    this.prune(alias, record);
  }

  async relayCredentials(record: PairedHost | PendingPairing, sealing: DeviceKeySealing, mayUse: () => boolean) {
    const snapshot = "controllerId" in record ? PairedHostSchema.parse(record) : PendingPairingSchema.parse(record);
    return new RelayVault(path.dirname(this.file), sealing).read(snapshot, () => {
      const current = "controllerId" in snapshot ? this.get(snapshot.hostId) : this.getPending(snapshot.pairingAlias);
      return isDeepStrictEqual(snapshot, current) && mayUse();
    });
  }

  /**
   * Keeps a recovery pass the authenticated host just gave this pairing, in
   * place of the one before. Only while the pairing is still exactly `input`.
   */
  async saveRecovery(input: PairedHost, pass: Pass, sealing: DeviceKeySealing, now: number, mayCommit: () => boolean): Promise<void> {
    const record = PairedHostSchema.parse(input);
    const publish = await new RecoveryVault(path.dirname(this.file), sealing).prepare(record, pass, now);
    if (!isDeepStrictEqual(record, this.get(record.hostId)) || !mayCommit()) throw new PairedHostStoreError("The pairing changed.");
    try {
      publish();
    } catch (error) {
      if (error instanceof DirectorySyncError) throw new PairedHostStoreError(error.message, true);
      throw error;
    }
  }

  /** This pairing's recovery pass, or null when it holds none it can use. */
  async recoveryPass(input: PairedHost, sealing: DeviceKeySealing, now: number, mayUse: () => boolean): Promise<Pass | null> {
    const record = PairedHostSchema.parse(input);
    return new RecoveryVault(path.dirname(this.file), sealing).read(record, now, () =>
      isDeepStrictEqual(record, this.get(record.hostId)) && mayUse());
  }

  /** Switch explicitly. Do not silently move to the other route on failure. */
  selectCarrier(hostId: string, alias: string, carrier: PairedHost["carrier"]) {
    const store = this.read();
    const record = store.hosts.find(h => h.hostId === hostId && h.pairingAlias === alias);
    if (!record?.carriers[carrier]) throw new PairedHostStoreError("That carrier is not paired.");
    record.carrier = carrier;
    this.write(store, carrier);
  }

  removeRelay(hostId: string, alias: string) {
    const store = this.read();
    const record = store.hosts.find(h => h.hostId === hostId && h.pairingAlias === alias);
    if (!record?.carriers.ssh || record.carrier !== "ssh")
      throw new PairedHostStoreError("Select SSH first or forget this pairing.");
    delete record.carriers.relay;
    this.write(store);
    this.prune(alias);
  }

  private prune(alias: string, keep?: PairedHost | PendingPairing) {
    try {
      RelayVault.prune(path.dirname(this.file), alias, keep);
      RecoveryVault.prune(path.dirname(this.file), alias, keep);
    } catch {
      throw new PairedHostStoreError("The pairing changed but old relay credentials could not be removed.", true);
    }
  }

  private write(next: Store, carrier?: PairedHost["carrier"], publish?: () => void): void {
    const local = carrier === "local";
    const file = local ? this.file + ".local" : this.file;
    const here = (entry: PairedHost | PendingPairing) => (entry.carrier === "local") === local;
    let content: string;
    try {
      const checked = StoreSchema.parse(next);
      content = JSON.stringify({ version: 2, hosts: checked.hosts.filter(here), pending: checked.pending.filter(here) });
    } catch {
      throw new PairedHostStoreError("These paired-host records would not be readable, so they were not written.");
    }
    if (Buffer.byteLength(content, "utf8") > PAIRED_HOSTS_BYTE_LIMIT)
      throw new PairedHostStoreError("These paired-host records would be too large to read, so they were not written.");
    publish?.();
    this.replace(file, content);
  }

  private replace(file: string, content: string): void {
    const dir = path.dirname(this.file);
    const temp = path.join(dir, `.hosts.${randomUUID()}.tmp`);
    try {
      changeDirectory(dir, () => {
        writeNewPrivateFile(temp, content);
        try {
          renameSync(temp, file);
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
