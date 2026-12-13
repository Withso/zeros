import { randomUUID } from "node:crypto";
import { renameSync, unlinkSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { RemoteDeviceKeySchema, RemoteGrantSummarySchema } from "@zeros/protocol/remote-pairing";
import { readPrivateFile, syncDirectory, writeNewPrivateFile } from "./controller-identity";
import { SSH_PIN_ALGORITHMS, sshHostKeyValid } from "./ssh-carrier";

const uuid = z.uuid().refine(value => value === value.toLowerCase(), "Use the lowercase form of this id");
const time = z.number().int().nonnegative().safe();

/**
 * One paired host, as the controller keeps it: who the host is (both pins),
 * how to reach it, the controllerId it issued and the grant it confirmed.
 * Nothing from the host's workspaces, chats or files: their content is only
 * ever read from the host.
 */
export const PairedHostSchema = z.object({
  hostId: uuid,
  profileId: uuid,
  /** The Zeros device key pin. */
  hostKey: RemoteDeviceKeySchema,
  controllerId: uuid,
  ssh: z.object({
    user: z.string().regex(/^[A-Za-z_][A-Za-z0-9._-]{0,63}$/),
    host: z.string().regex(/^(?!-)[A-Za-z0-9.:-]{1,253}$/),
    port: z.number().int().min(1).max(65_535),
    /** The name this host's SSH pin file is recorded under. */
    hostKeyAlias: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,127}$/),
    identityFile: z.string().min(1).max(4096).refine(value => path.isAbsolute(value) && !/[\0\n\r"'\\]/.test(value)),
  }).strict(),
  /** The SSH host key pin the owner confirmed; the pin file must hold exactly this key. */
  sshPin: z.object({ algorithm: z.enum(SSH_PIN_ALGORITHMS), key: z.string() }).strict()
    .refine(pin => sshHostKeyValid(pin.algorithm, pin.key), "not a complete SSH public key of its type"),
  /** What the host last confirmed in a signed approval or welcome. */
  grant: RemoteGrantSummarySchema,
  pairedAt: time,
  lastSeen: time.nullable(),
}).strict();
export type PairedHost = z.infer<typeof PairedHostSchema>;

const StoreSchema = z.object({ version: z.literal(1), hosts: z.array(PairedHostSchema).max(64) }).strict()
  .refine(store => new Set(store.hosts.map(host => host.hostId)).size === store.hosts.length, "A host appears twice")
  .refine(store => new Set(store.hosts.map(host => host.ssh.hostKeyAlias)).size === store.hosts.length, "An SSH pin name appears twice");

export class PairedHostStoreError extends Error {
  readonly code = "PAIRED_HOSTS_UNVERIFIABLE";
}

/**
 * The paired-host records in the controller profile. A record file that is
 * not exactly this schema, or not a private file of this user, stops every
 * remote host instead of being reset: forgetting hosts is the owner's choice.
 * Writes go to a new private file that is synced and renamed over the old
 * one, so a reader sees the old records or the new ones, never a mix.
 */
export class PairedHostStore {
  constructor(private readonly file: string) {}

  list(): PairedHost[] {
    let text: string | null;
    try {
      text = readPrivateFile(this.file);
    } catch (error) {
      throw new PairedHostStoreError((error as Error).message);
    }
    if (text === null) return [];
    let parsed: z.infer<typeof StoreSchema>;
    try {
      parsed = StoreSchema.parse(JSON.parse(text));
    } catch {
      throw new PairedHostStoreError("The paired-host records are not in a form this version understands.");
    }
    return parsed.hosts;
  }

  get(hostId: string): PairedHost | undefined {
    return this.list().find(host => host.hostId === hostId);
  }

  /** Adds a newly paired host. A host already paired is never overwritten: it must be forgotten first. */
  add(record: PairedHost): void {
    const checked = PairedHostSchema.parse(record);
    const hosts = this.list();
    if (hosts.some(host => host.hostId === checked.hostId || host.ssh.hostKeyAlias === checked.ssh.hostKeyAlias))
      throw new PairedHostStoreError("This host is already paired.");
    this.write([...hosts, checked]);
  }

  /** Records what an authenticated welcome confirmed. The pins and identity never change here. */
  seen(hostId: string, update: { lastSeen: number; grant: PairedHost["grant"] }): void {
    const hosts = this.list();
    const index = hosts.findIndex(host => host.hostId === hostId);
    if (index < 0) return;
    hosts[index] = PairedHostSchema.parse({ ...hosts[index], lastSeen: update.lastSeen, grant: update.grant });
    this.write(hosts);
  }

  forget(hostId: string): PairedHost | undefined {
    const hosts = this.list();
    const removed = hosts.find(host => host.hostId === hostId);
    if (removed) this.write(hosts.filter(host => host !== removed));
    return removed;
  }

  private write(hosts: PairedHost[]): void {
    const dir = path.dirname(this.file);
    const temp = path.join(dir, `.hosts.${randomUUID()}.tmp`);
    writeNewPrivateFile(temp, JSON.stringify({ version: 1, hosts }));
    try {
      renameSync(temp, this.file);
    } catch (error) {
      unlinkSync(temp);
      throw error;
    }
    syncDirectory(dir);
  }
}
