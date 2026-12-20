// The Dev approver's identity for one Zeros Dev preview (`zeros machine approver`): an Ed25519 approver key, which a
// paired computer pins at pairing as it pins the Zeros app's, and the command registration the control plane knows it
// by. A test harness for approvals before the app's approval surface exists; Dev previews only.
// - the 32-byte key seed is a sealed key of its own (sealed-key-store), file `<lease>.approver-key`;
// - `<lease>.approver.json` (0600) beside it holds the public key, the account it belongs to and its registration.
// Both sit in the CLI login folder (vaultRoot). Only `zeros machine approver forget` removes them.
import { createPrivateKey, createPublicKey, randomBytes, sign } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { vaultRoot } from "./cli-vault";
import { acquireHostProfileLock, HostProfileBusyError } from "./engine/host/profile-lock";
import { hostProfileLayout } from "./engine/host/profile";
import { readPrivateFile, removePrivateFile, writePrivateFile } from "./engine/host/private-file";
import { sealedKeyStore, SealedKeyStoreError, type SealedKeyStoreDeps } from "./engine/host/sealed-key-store";

const LEASE_NAME = /^zd-(?:[1-9][0-9]?|[a-z0-9]{8})-[0-9a-f]{12}$/;
const PKCS8_ED25519 = Buffer.from("302e020100300506032b657004220420", "hex");
const SPKI_ED25519 = Buffer.from("302a300506032b6570032100", "hex");
const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const ApproverRecordSchema = z.strictObject({
  version: z.literal(1), lease: z.string().regex(LEASE_NAME), publicKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  /** The Zeros account whose approvals this key signs; another login's never use it. */
  accountId: z.string().min(1).max(256),
  /** This approver's command registration, once it has one: what the control plane checks it by. */
  device: z.strictObject({ deviceId: uuid, registrationId: uuid, instanceId: uuid }).nullable(),
});
export type ApproverRecord = z.infer<typeof ApproverRecordSchema>;
export type ApproverSigner = { readonly publicKey: string; sign(message: Uint8Array): string };
export type ApproverRead =
  | { kind: "ready"; record: ApproverRecord; signer: ApproverSigner }
  | { kind: "none" }
  | { kind: "damaged" | "retry"; message: string };

/** Another `zeros machine approver` command holds this preview's approver. */
export class ApproverBusyError extends Error {
  constructor() { super("Another zeros machine approver command is running for this preview. Let it finish, then retry."); }
}

const keyStore = (lease: string) => sealedKeyStore({
  file: lease + ".approver-key",
  keychain: { service: "build.zeros.cli-approver", name: "CLI Dev approver key" },
  credential: "zeros-cli-approver-",
  context: "zeros.cli.approver-key.v1",
  field: "approver",
  binding: z.string().regex(LEASE_NAME),
  words: { thing: "approver key", aThing: "an approver key", owner: "Dev approver", act: "approve commands on computers paired with it",
    storeCommand: "zeros machine approver pair" },
});
const recordFile = (lease: string) => lease + ".approver.json";

function signerOf(seed: Buffer): ApproverSigner {
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, seed]), format: "der", type: "pkcs8" });
  const publicKey = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(SPKI_ED25519.length).toString("base64url");
  return { publicKey, sign: message => sign(null, message, privateKey).toString("base64url") };
}

/** The Dev approver for `lease`, held under its own lock until `release`. `store`: tests pass a Linux user-file store. */
export function openApproverStore(home: string, lease: string, store: SealedKeyStoreDeps = {}) {
  if (!LEASE_NAME.test(lease)) throw new Error("Invalid preview");
  const { root, check } = vaultRoot(home);
  let lock: { release(): void };
  try { lock = acquireHostProfileLock({ ...hostProfileLayout(root), lockFile: join(root, lease + ".approver.lock") }); } catch (error) {
    throw error instanceof HostProfileBusyError ? new ApproverBusyError() : error;
  }
  const keys = keyStore(lease);
  const forgetHint = `Run zeros machine approver forget --preview ${lease.replace(/-(?=[0-9a-f]{12}$)/, "/")}, then pair again.`;
  const readRecord = (): ApproverRecord | null | "damaged" => {
    check();
    let text: string | null;
    try { text = readPrivateFile(root, recordFile(lease), 16 * 1024, store); } catch { return "damaged"; }
    if (text === null) return null;
    try {
      const parsed = ApproverRecordSchema.safeParse(JSON.parse(text));
      return parsed.success && parsed.data.lease === lease ? parsed.data : "damaged";
    } catch { return "damaged"; }
  };
  return {
    async read(): Promise<ApproverRead> {
      const record = readRecord();
      let stored: boolean;
      try { stored = !!keys.stored(root, store); } catch { stored = false; }
      if (record === null && !stored) return { kind: "none" };
      if (record === "damaged" || !record || !stored) return { kind: "damaged", message: `This preview's Dev approver is damaged. ${forgetHint}` };
      const loaded = await keys.load(root, lease, store);
      if (!loaded.ok) return loaded.kind === "transient" ? { kind: "retry", message: loaded.message } : { kind: "damaged", message: `${loaded.message} ${forgetHint}` };
      try {
        const signer = signerOf(loaded.key);
        if (signer.publicKey !== record.publicKey) return { kind: "damaged", message: `This preview's approver key does not match its record. ${forgetHint}` };
        return { kind: "ready", record, signer };
      } finally { loaded.key.fill(0); }
    },
    /** A new approver for `accountId`, not yet registered. Refused when either file exists. */
    async create(accountId: string): Promise<{ record: ApproverRecord; signer: ApproverSigner }> {
      check();
      if (readRecord() !== null || keys.stored(root, store)) throw new SealedKeyStoreError("exists", "This preview already has a Dev approver.");
      const seed = randomBytes(32);
      try {
        const signer = signerOf(seed);
        const record: ApproverRecord = { version: 1, lease, publicKey: signer.publicKey, accountId, device: null };
        if (writePrivateFile(root, recordFile(lease), JSON.stringify(record), { exclusive: true }, store) === "exists")
          throw new SealedKeyStoreError("exists", "This preview already has a Dev approver.");
        try {
          await keys.store(root, lease, seed, store);
          return { record, signer };
        } catch (error) {
          try { removePrivateFile(root, recordFile(lease)); } catch { /* read() reports the record without its key */ }
          throw error;
        }
      } finally { seed.fill(0); }
    },
    save(record: ApproverRecord): void {
      check();
      writePrivateFile(root, recordFile(lease), JSON.stringify(ApproverRecordSchema.parse(record)), { exclusive: false }, store);
    },
    /** Removes the key and the record. `false` when neither existed. */
    forget(): boolean {
      check();
      const key = keys.remove(root, store);
      let record = false;
      try { record = removePrivateFile(root, recordFile(lease)); } catch { throw new Error("This preview's Dev approver record could not be removed."); }
      return key || record;
    },
    release: () => lock.release(),
  };
}
export type ApproverStore = ReturnType<typeof openApproverStore>;
