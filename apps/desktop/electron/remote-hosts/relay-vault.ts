import { createHash, randomUUID } from "node:crypto";
import { readdirSync, renameSync, unlinkSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { encoded, verifyCertificate } from "@zeros/protocol/relay/credentials";
import { passSchema, type Pass } from "@zeros/protocol/relay/passes";
import { changeDirectory, type DeviceKeySealing, PAIRING_ALIAS, readPrivateFile, writeNewPrivateFile } from "./controller-identity";
import type { PairedHost, PendingPairing } from "./paired-hosts";

type RecordWithRelay = PairedHost | PendingPairing;
const credentials = z.union([
  z.strictObject({ session: passSchema, reentry: passSchema }),
  z.strictObject({ pairing: passSchema, secret: encoded(32) }),
]);
export type RelayCredentials = z.infer<typeof credentials>;
const MAX_SEALED_BYTES = 16_384;
const unavailable = () => new Error("relay-credentials-unavailable");

// This binding is sealed *inside* the record. Substituting another pairing's
// file, or restoring an old pass alongside current metadata, must fail.
function binding(record: RecordWithRelay) {
  const { pairingAlias, hostId, profileId, hostKey, controllerKey, carriers } = record;
  const principal = "controllerId" in record ? record.controllerId : record.pairingId;
  if (!PAIRING_ALIAS.test(pairingAlias) || !carriers.relay) throw unavailable();
  return createHash("sha256").update(JSON.stringify([
    "zeros.remote.credentials.v1", pairingAlias, hostId, profileId, hostKey, controllerKey, principal, carriers.relay,
  ])).digest("hex");
}

function checked(record: RecordWithRelay, data: unknown) {
  const r = record.carriers.relay;
  const parsed = credentials.safeParse(data);
  if (!r || !parsed.success) throw unavailable();
  const secret = parsed.data;
  const matches = (key: "session" | "reentry" | "pairing", ref: { passId: string; exp: number }) => {
    const pass = key === "pairing" ? ("pairing" in secret && secret.pairing) : ("session" in secret && secret[key]);
    return pass && pass.scope === key && pass.roomId === r.roomId && pass.passId === ref.passId && pass.exp === ref.exp;
  };
  if ("pairing" in r ? !matches("pairing", r.pairing) :
    !matches("session", r.session) || !matches("reentry", r.reentry) || r.session.passId === r.reentry.passId)
    throw unavailable();
  return secret;
}

async function encrypt(sealing: DeviceKeySealing, id: string, data: RelayCredentials | Pass) {
  try {
    if (!await sealing.available()) throw unavailable();
    const text = JSON.stringify({ id, data });
    const encrypted = await sealing.seal(text);
    const value = encrypted.toString("base64");
    if (!value || value.length > MAX_SEALED_BYTES || (await sealing.unseal(encrypted)).plainText !== text) throw unavailable();
    return value;
  } catch {
    // The keychain implementation and schema errors may include sensitive input.
    throw unavailable();
  }
}

function replace(file: string, value: string) {
  const dir = path.dirname(file);
  const temp = path.join(dir, `.relay-${randomUUID()}.tmp`);
  changeDirectory(dir, () => {
    writeNewPrivateFile(temp, value);
    try {
      renameSync(temp, file);
    } catch (error) {
      unlinkSync(temp);
      throw error;
    }
  });
}

/**
 * One private sidecar per credential generation. Only the current reference
 * in hosts.json is usable. Publish the synced ciphertext before the metadata,
 * and prune older generations only after the metadata replacement is durable.
 */
export class RelayVault {
  constructor(private readonly root: string, private readonly sealing: DeviceKeySealing) {}

  private file(record: RecordWithRelay) {
    return path.join(this.root, `relay-${record.pairingAlias}-${binding(record)}.sealed`);
  }

  async prepare(record: RecordWithRelay, data: RelayCredentials, now: number, previous?: RecordWithRelay) {
    const r = record.carriers.relay;
    if (!r) throw unavailable();
    const prior = previous?.carriers.relay;
    if (prior && (r.environment !== prior.environment || r.roomId !== prior.roomId)) throw unavailable();
    verifyCertificate(record, r, r.certificate, now, prior?.certificate);
    const id = binding(record);
    const value = await encrypt(this.sealing, id, checked(record, data));
    // Publication is synchronous so the caller can recheck ownership after sealing.
    return () => {
      if (binding(record) !== id) throw unavailable();
      replace(this.file(record), value);
    };
  }

  async read(record: RecordWithRelay, current: () => boolean): Promise<RelayCredentials> {
    const file = this.file(record);
    const id = binding(record);
    try {
      const value = readPrivateFile(file, MAX_SEALED_BYTES);
      if (!value || !await this.sealing.available()) throw unavailable();
      const bytes = Buffer.from(value, "base64");
      if (bytes.toString("base64") !== value) throw unavailable();
      const { plainText, shouldReEncrypt } = await this.sealing.unseal(bytes);
      const envelope = z.strictObject({ id: z.literal(id), data: credentials }).parse(JSON.parse(plainText));
      const data = checked(record, envelope.data);
      const rotated = shouldReEncrypt ? await encrypt(this.sealing, id, data) : null;
      if (!current() || binding(record) !== id || readPrivateFile(file, MAX_SEALED_BYTES) !== value) throw unavailable();
      if (rotated) replace(file, rotated);
      return data;
    } catch {
      throw unavailable();
    }
  }

  static prune(root: string, alias: string, keep?: RecordWithRelay) {
    if (!PAIRING_ALIAS.test(alias)) throw unavailable();
    const prefix = `relay-${alias}-`;
    const retained = keep?.carriers.relay ? `${prefix}${binding(keep)}.sealed` : undefined;
    const stale = readdirSync(root).filter(name =>
      name.startsWith(prefix) && name !== retained && /^[0-9a-f]{64}\.sealed$/.test(name.slice(prefix.length)));
    if (stale.length) changeDirectory(root, () => {
      for (const name of stale) unlinkSync(path.join(root, name));
    });
  }
}

// A recovery pass outlives many welcomes, so its binding leaves out the pair
// references and certificate that each welcome replaces: it names only the
// pairing, its principal and the room.
function recoveryBinding(record: PairedHost) {
  const { pairingAlias, hostId, profileId, hostKey, controllerKey, controllerId, carriers } = record;
  if (!PAIRING_ALIAS.test(pairingAlias) || !carriers.relay) throw unavailable();
  const { environment, roomId } = carriers.relay;
  return createHash("sha256").update(JSON.stringify([
    "zeros.remote.recovery.v1", pairingAlias, hostId, profileId, hostKey, controllerKey, controllerId, environment, roomId,
  ])).digest("hex");
}

const recoveryPass = passSchema.refine(pass => pass.scope === "recovery");

/**
 * The pairing's one Relay recovery pass, in its own sealed file beside the
 * pair, so an app that predates recovery passes still reads its credentials.
 * Replaced whole by each new pass, removed with the pairing's Relay carrier,
 * and read as none when it is missing, unreadable, expired or another room's.
 */
export class RecoveryVault {
  constructor(private readonly root: string, private readonly sealing: DeviceKeySealing) {}

  private file(record: PairedHost) {
    return path.join(this.root, `recovery-${record.pairingAlias}-${recoveryBinding(record)}.sealed`);
  }

  private static valid(record: PairedHost, pass: unknown, now: number) {
    const parsed = recoveryPass.safeParse(pass);
    return parsed.success && parsed.data.roomId === record.carriers.relay?.roomId && now < parsed.data.exp ? parsed.data : null;
  }

  /** Seals the pass and returns its synchronous publication, so the caller can recheck the pairing after sealing. */
  async prepare(record: PairedHost, pass: Pass, now: number) {
    const id = recoveryBinding(record);
    const valid = RecoveryVault.valid(record, pass, now);
    if (!valid) throw unavailable();
    const value = await encrypt(this.sealing, id, valid);
    return () => {
      if (recoveryBinding(record) !== id) throw unavailable();
      replace(this.file(record), value);
    };
  }

  async read(record: PairedHost, now: number, current: () => boolean): Promise<Pass | null> {
    try {
      const file = this.file(record);
      const id = recoveryBinding(record);
      const value = readPrivateFile(file, MAX_SEALED_BYTES);
      if (!value || !await this.sealing.available()) return null;
      const bytes = Buffer.from(value, "base64");
      if (bytes.toString("base64") !== value) return null;
      const { plainText, shouldReEncrypt } = await this.sealing.unseal(bytes);
      const envelope = z.strictObject({ id: z.literal(id), data: z.unknown() }).parse(JSON.parse(plainText));
      const pass = RecoveryVault.valid(record, envelope.data, now);
      if (!pass || !current() || readPrivateFile(file, MAX_SEALED_BYTES) !== value) return null;
      if (shouldReEncrypt) replace(file, await encrypt(this.sealing, id, pass));
      return pass;
    } catch {
      return null;
    }
  }

  /** Removes the alias's recovery files, except the one bound to `keep`. */
  static prune(root: string, alias: string, keep?: RecordWithRelay) {
    if (!PAIRING_ALIAS.test(alias)) throw unavailable();
    const prefix = `recovery-${alias}-`;
    const retained = keep && "controllerId" in keep && keep.carriers.relay ? `${prefix}${recoveryBinding(keep)}.sealed` : undefined;
    const stale = readdirSync(root).filter(name =>
      name.startsWith(prefix) && name !== retained && /^[0-9a-f]{64}\.sealed$/.test(name.slice(prefix.length)));
    if (stale.length) changeDirectory(root, () => {
      for (const name of stale) unlinkSync(path.join(root, name));
    });
  }
}
