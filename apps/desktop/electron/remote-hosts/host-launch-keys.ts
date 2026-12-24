// Headless launch plumbing only. No renderer command, automatic enrollment or
// production environment. The room signer stays with the connector. The host
// unlock key goes only to the owned child on its inherited startup channel.
import { createHash, createPrivateKey, randomBytes, randomUUID } from "node:crypto";
import { linkSync, unlinkSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { windowsLaunchFile } from "./windows-launch-file";
import { z } from "zod";
import { encoded, uuid } from "@zeros/protocol/relay/credentials";
import { isHostRelayEnvironment, type HostRelayEnvironment } from "@zeros/protocol/relay/environments";
import { deviceSigner, generateDeviceKey } from "../../src/engine/host/device-keys";
import {
  accountControllerProfile, changeDirectory, readPrivateFile, writeNewPrivateFile, type DeviceKeySealing,
} from "./controller-identity";

interface LaunchProfile {
  userData: string;
  account: string;
  installation: string;
  environment: HostRelayEnvironment;
  sealing: DeviceKeySealing;
}
const record = z.strictObject({
  version: z.literal(1), subject: encoded(32), room: encoded(48), unlock: encoded(32),
});
const unavailable = () => new Error("host-launch-keys-unavailable");

export async function hostLaunchKeys(profile: LaunchProfile, mode: "provision" | "resume") {
  const { userData, account, installation, environment, sealing } = profile;
  if (!uuid.safeParse(installation).success || !isHostRelayEnvironment(environment) || !account || !await sealing.available())
    throw unavailable();
  const subject = createHash("sha256").update(JSON.stringify(["zeros.host.launch.v1", account, installation, environment])).digest("base64url");
  async function open(text: string | null) {
    try {
      if (!text || text.length > 16384) throw unavailable();
      const sealed = Buffer.from(text, "base64");
      if (sealed.toString("base64") !== text) throw unavailable();
      const { plainText } = await sealing.unseal(sealed);
      const payload = record.parse(JSON.parse(plainText));
      if (payload.subject !== subject) throw unavailable();
      const privateKey = createPrivateKey({ key: Buffer.from(payload.room, "base64url"), format: "der", type: "pkcs8" });
      return { roomKey: deviceSigner(privateKey), unlock: Buffer.from(payload.unlock, "base64url") };
    } catch {
      // Even validation errors may contain input. Never log a raw error here.
      throw unavailable();
    }
  }
  const storage = process.platform === "win32"
    ? windowsLaunchFile(userData, Buffer.from(subject, "base64url").toString("hex"), mode === "provision")
    : unixLaunchFile(userData, account, subject);
  const stored = storage.read();
  if (mode === "resume") return open(stored);
  if (mode !== "provision" || stored !== null) throw unavailable();
  const { privateKey, signer } = generateDeviceKey();
  const room = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url");
  const unlock = randomBytes(32).toString("base64url");
  const text = (await sealing.seal(JSON.stringify({ version: 1, subject, room, unlock }))).toString("base64");
  const checked = await open(text);
  if (checked.roomKey.publicKey !== signer.publicKey || checked.unlock.toString("base64url") !== unlock) throw unavailable();
  storage.publish(text);
  if (storage.read() !== text) throw unavailable();
  return checked;
}

function unixLaunchFile(userData: string, account: string, subject: string) {
  const { keys } = accountControllerProfile(userData, account);
  const file = join(keys, subject + ".launch");
  // A crash between link and unlink may leave the published file with
  // two names. Only remove the matching temporary name of this installation.
  const finalStat = lstatSync(file, { throwIfNoEntry: false });
  if (finalStat?.isFile() && finalStat.nlink === 2) {
    for (const name of readdirSync(keys)) {
      if (!name.startsWith("." + subject + ".") || !name.endsWith(".tmp")) continue;
      const partial = join(keys, name);
      const other = lstatSync(partial, { throwIfNoEntry: false });
      if (other?.isFile() && other.dev === finalStat.dev && other.ino === finalStat.ino) {
        changeDirectory(keys, () => unlinkSync(partial));
        break;
      }
    }
  }
  return {
    read: () => readPrivateFile(file, 16384),
    publish(text: string) {
      const temp = join(keys, "." + subject + "." + randomUUID() + ".tmp");
      writeNewPrivateFile(temp, text);
      try {
        changeDirectory(keys, () => linkSync(temp, file));
      } finally {
        changeDirectory(keys, () => unlinkSync(temp));
      }
    },
  };
}
