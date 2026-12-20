// This app's approver key for one signed-in account: the Ed25519 key a paired device pins when the person pairs it from
// a Cloud chat, and later trusts to approve that device's commands. The control plane holds only its public half, so it
// can show and revoke the key but never sign as it.
//
// One key per account on this install, sealed by the OS (safeStorage) in a private folder of the Electron profile, never
// in zeros.db. A key that will not unseal or match its record is never replaced silently: devices pinned it, so the
// person removes it (forget) and pairs those devices again.
import { createHash, createPrivateKey, generateKeyPairSync, randomUUID } from "node:crypto";
import { linkSync, unlinkSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { RemoteDeviceKeySchema, type RemoteDeviceSigner } from "@zeros/protocol/remote-pairing";
import { deviceSigner } from "../../src/engine/host/device-keys";
import {
  ControllerIdentityError, changeDirectory, ensurePrivateDirectory, readPrivateFileWithIdentity, writeNewPrivateFile, type DeviceKeySealing,
} from "../remote-hosts/controller-identity";

const RecordSchema = z.object({
  version: z.literal(1),
  publicKey: RemoteDeviceKeySchema,
  sealed: z.string().min(1).max(64 * 1024).regex(/^[A-Za-z0-9+/]+={0,2}$/),
}).strict();

const KEY_FILE = "approver-key.json";

/** The account's private folder for its approver key, named by a digest so the account id is not written in a path. */
function accountFolder(userData: string, accountId: string): string {
  if (!accountId) throw new ControllerIdentityError("unsafe-profile", "An approver key needs an account.");
  const accounts = ensurePrivateDirectory(path.join(ensurePrivateDirectory(path.join(userData, "device-approver")), "accounts"));
  const name = createHash("sha256").update(`zeros-device-approver-account:${accountId}`).digest("hex").slice(0, 32);
  return ensurePrivateDirectory(path.join(accounts, name));
}

async function requireSealing(sealing: DeviceKeySealing): Promise<void> {
  if (!(await sealing.available()))
    throw new ControllerIdentityError("encryption-unavailable", "This computer can't protect a Zeros approver key right now, so pairing is unavailable.");
}

async function unsealed(text: string, sealing: DeviceKeySealing): Promise<RemoteDeviceSigner> {
  let record: z.infer<typeof RecordSchema>;
  try { record = RecordSchema.parse(JSON.parse(text)); } catch {
    throw new ControllerIdentityError("unverifiable", "The approver key record is damaged.");
  }
  let signer: RemoteDeviceSigner;
  try {
    const { plainText } = await sealing.unseal(Buffer.from(record.sealed, "base64"));
    signer = deviceSigner(createPrivateKey({ key: plainText, format: "pem" }));
  } catch {
    throw new ControllerIdentityError("sealed-key-rejected", "The approver key could not be unsealed by this computer's keychain.");
  }
  if (signer.publicKey !== record.publicKey)
    throw new ControllerIdentityError("unverifiable", "The approver key does not match its recorded public key.");
  return signer;
}

export interface ApproverKeys {
  /** The account's key, or null when it has none yet. */
  load(accountId: string): Promise<RemoteDeviceSigner | null>;
  /** The account's key, made on first use. */
  loadOrCreate(accountId: string): Promise<RemoteDeviceSigner>;
  /** Removes the account's key. Devices that pinned it stop trusting this app until paired again. */
  forget(accountId: string): void;
}

export function sealedApproverKeys(userData: string, sealing: DeviceKeySealing): ApproverKeys {
  const load = async (accountId: string) => {
    await requireSealing(sealing);
    const read = readPrivateFileWithIdentity(path.join(accountFolder(userData, accountId), KEY_FILE));
    return read === null ? null : unsealed(read.text, sealing);
  };
  return {
    load,
    async loadOrCreate(accountId) {
      const existing = await load(accountId);
      if (existing) return existing;
      const folder = accountFolder(userData, accountId), file = path.join(folder, KEY_FILE);
      const { privateKey } = generateKeyPairSync("ed25519");
      const signer = deviceSigner(privateKey);
      const pem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
      const record = JSON.stringify({ version: 1, publicKey: signer.publicKey, sealed: (await sealing.seal(pem)).toString("base64") });
      // A record that would not load again is never published.
      if ((await unsealed(record, sealing)).publicKey !== signer.publicKey)
        throw new ControllerIdentityError("unverifiable", "The sealed approver key does not match.");
      const temp = path.join(folder, `.key.${randomUUID()}.tmp`);
      writeNewPrivateFile(temp, record);
      try {
        changeDirectory(folder, () => linkSync(temp, file));
      } catch (error) {
        // Another window made the key first: that one is the account's key.
        if ((error as NodeJS.ErrnoException).code === "EEXIST") return (await load(accountId))!;
        throw error;
      } finally {
        unlinkSync(temp);
      }
      return signer;
    },
    forget(accountId) {
      const folder = accountFolder(userData, accountId);
      changeDirectory(folder, () => {
        try { unlinkSync(path.join(folder, KEY_FILE)); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      });
    },
  };
}
