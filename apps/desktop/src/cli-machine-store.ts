// This computer's paired-machine identity for one Zeros Dev preview: an Ed25519 key and what it is paired with.
//
// It is kept apart from the CLI login on purpose. A login's records are sealed with that login's key, and logout
// removes the login, so a new `zeros login` could never open them; the machine must survive both, because the
// control plane moves it to a new login only with a proof from this key that names the login it leaves. So:
// - the 32-byte key seed is a sealed key of its own (sealed-key-store: Keychain, DPAPI, systemd-creds, or a file
//   only this user can read), file `<lease>.machine-key`;
// - `<lease>.machine.json` (0600) beside it holds the public key, the machine id, the login it is bound to and the
//   approver keys this computer pinned at pairing.
// Both sit in the CLI login folder (vaultRoot). Only `zeros machine forget` removes them.
import { createPrivateKey, createPublicKey, randomBytes, sign } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { vaultRoot } from "./cli-vault";
import { acquireHostProfileLock, HostProfileBusyError } from "./engine/host/profile-lock";
import { hostProfileLayout } from "./engine/host/profile";
import { readPrivateFile, removePrivateFile, writePrivateFile } from "./engine/host/private-file";
import { sealedKeyStore, SealedKeyStoreError, type SealedKeyStorage, type SealedKeyStoreDeps } from "./engine/host/sealed-key-store";

const LEASE_NAME = /^zd-(?:[1-9][0-9]?|[a-z0-9]{8})-[0-9a-f]{12}$/;
const PKCS8_ED25519 = Buffer.from("302e020100300506032b657004220420", "hex");
const SPKI_ED25519 = Buffer.from("302a300506032b6570032100", "hex");
const key43 = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const Approver = z.strictObject({ keyId: z.string().regex(/^[0-9a-f]{64}$/), publicKey: key43, pairingId: z.uuid(),
  workspaceId: z.uuid(), pinnedAt: z.iso.datetime() });
const MachineRecordSchema = z.strictObject({
  version: z.literal(1), lease: z.string().regex(LEASE_NAME), publicKey: key43,
  /** Set once a pairing completed; null while this key has never been paired. */
  machineId: z.uuid().nullable(),
  /** The login (WorkOS session id) the control plane has this machine bound to. A move to a new login names it. */
  boundSessionId: z.string().min(1).max(512).nullable(),
  approvers: z.array(Approver).max(32),
});
export type MachineRecord = z.infer<typeof MachineRecordSchema>;
export type MachineApprover = z.infer<typeof Approver>;
export type MachineSigner = { readonly publicKey: string; sign(message: Uint8Array): string };
export type MachineRead =
  | { kind: "ready"; record: MachineRecord; signer: MachineSigner }
  | { kind: "none" }
  /** One file without the other, or a key that does not match its record. Only forgetting and pairing again helps. */
  | { kind: "damaged"; message: string }
  /** The platform store is not ready yet (a locked Keychain, systemd starting); retrying later may work. */
  | { kind: "retry"; message: string };

/** Another zeros command holds this computer's machine identity: a pairing in progress, or `zeros connect` while it serves. */
export class MachineBusyError extends Error {
  constructor() { super("Another zeros command is using this computer. If zeros connect is running, stop it there with Ctrl-C, then run this again."); }
}

const WORDS = { thing: "machine key", aThing: "a machine key", owner: "paired machine", act: "act as this paired machine",
  storeCommand: "zeros connect <code>" };
const keyStore = (lease: string) => sealedKeyStore({
  file: lease + ".machine-key",
  keychain: { service: "build.zeros.cli-machine", name: "CLI machine key" },
  credential: "zeros-cli-machine-",
  context: "zeros.cli.machine-key.v1",
  field: "machine",
  binding: z.string().regex(LEASE_NAME),
  words: WORDS,
});
const recordFile = (lease: string) => lease + ".machine.json";

function signerOf(seed: Buffer): MachineSigner {
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, seed]), format: "der", type: "pkcs8" });
  const publicKey = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(SPKI_ED25519.length).toString("base64url");
  return { publicKey, sign: message => sign(null, message, privateKey).toString("base64url") };
}

/**
 * This computer's machine identity for `lease` (`zd-<id>-<lease>`), held under its own lock until `release`.
 * `store`: the platform storage of the key seed; tests pass a Linux user-file store.
 */
export function openMachineStore(home: string, lease: string, store: SealedKeyStoreDeps = {}) {
  return machineStoreAt(home, lease, store, true);
}
/** Without the lock, which `zeros connect` holds for as long as it serves. */
export function readMachineIdentity(home: string, lease: string, store: SealedKeyStoreDeps = {}): Promise<MachineRead> {
  return machineStoreAt(home, lease, store, false).read();
}
function machineStoreAt(home: string, lease: string, store: SealedKeyStoreDeps, locked: boolean) {
  if (!LEASE_NAME.test(lease)) throw new Error("Invalid preview");
  const { root, check } = vaultRoot(home);
  let lock: { release(): void } | undefined;
  if (locked) try { lock = acquireHostProfileLock({ ...hostProfileLayout(root), lockFile: join(root, lease + ".machine.lock") }); } catch (error) {
    throw error instanceof HostProfileBusyError ? new MachineBusyError() : error;
  }
  const keys = keyStore(lease);
  const readRecord = (): MachineRecord | null | "damaged" => {
    check();
    let text: string | null;
    try { text = readPrivateFile(root, recordFile(lease), 64 * 1024, store); } catch { return "damaged"; }
    if (text === null) return null;
    try {
      const parsed = MachineRecordSchema.safeParse(JSON.parse(text));
      return parsed.success && parsed.data.lease === lease ? parsed.data : "damaged";
    } catch { return "damaged"; }
  };
  const forgetHint = `Run zeros machine forget --preview ${lease.replace(/-(?=[0-9a-f]{12}$)/, "/")}, then pair again with a new code.`;
  return {
    root,
    async read(): Promise<MachineRead> {
      const record = readRecord();
      let stored: SealedKeyStorage | null;
      try { stored = keys.stored(root, store); } catch { stored = null; if (record === null) return { kind: "damaged", message: `This computer's machine key is damaged. ${forgetHint}` }; }
      if (record === null && !stored) return { kind: "none" };
      if (record === "damaged") return { kind: "damaged", message: `This computer's machine record is damaged. ${forgetHint}` };
      if (!record) return { kind: "damaged", message: `This computer's machine record is missing, so its pairing cannot be used. ${forgetHint}` };
      if (!stored) return { kind: "damaged", message: `This computer's machine key is missing, so its pairing cannot be used. ${forgetHint}` };
      const loaded = await keys.load(root, lease, store);
      if (!loaded.ok) return loaded.kind === "transient" ? { kind: "retry", message: loaded.message }
        : { kind: "damaged", message: `${loaded.message} ${forgetHint}` };
      try {
        const signer = signerOf(loaded.key);
        if (signer.publicKey !== record.publicKey)
          return { kind: "damaged", message: `This computer's machine key does not match its record. ${forgetHint}` };
        return { kind: "ready", record, signer };
      } finally { loaded.key.fill(0); }
    },
    /** A new, unpaired identity. Refused when either file exists. */
    async create(): Promise<{ record: MachineRecord; signer: MachineSigner; storage: SealedKeyStorage }> {
      check();
      if (readRecord() !== null || keys.stored(root, store)) throw new SealedKeyStoreError("exists", "This computer already has a machine identity.");
      const seed = randomBytes(32);
      try {
        const signer = signerOf(seed);
        const record: MachineRecord = { version: 1, lease, publicKey: signer.publicKey, machineId: null, boundSessionId: null, approvers: [] };
        // The record first: a key without its record reads as damaged, never as a usable identity of nothing.
        if (writePrivateFile(root, recordFile(lease), JSON.stringify(record), { exclusive: true }, store) === "exists")
          throw new SealedKeyStoreError("exists", "This computer already has a machine identity.");
        try {
          const storage = await keys.store(root, lease, seed, store);
          return { record, signer, storage };
        } catch (error) {
          try { removePrivateFile(root, recordFile(lease)); } catch { /* read() reports the record without its key */ }
          throw error;
        }
      } finally { seed.fill(0); }
    },
    save(record: MachineRecord): void {
      check();
      writePrivateFile(root, recordFile(lease), JSON.stringify(MachineRecordSchema.parse(record)), { exclusive: false }, store);
    },
    /** Removes the key (and its Keychain item) and the record. `false` when neither existed. */
    forget(): boolean {
      check();
      const key = keys.remove(root, store);
      let record = false;
      try { record = removePrivateFile(root, recordFile(lease)); } catch { throw new Error("This computer's machine record could not be removed."); }
      return key || record;
    },
    /** Which platform storage seals the key, or null. */
    storage(): SealedKeyStorage | null {
      try { return keys.stored(root, store); } catch { return null; }
    },
    protection: keys.protection,
    release: () => lock?.release(),
  };
}
export type MachineStore = ReturnType<typeof openMachineStore>;
