import { assertInstalledDevProfile, installedDevProfile } from "../../shared/installed-dev-profile";
import { createHash, randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, realpathSync, rmdirSync, unlinkSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { latestSchemaVersion } from "./db/migrations";
import { assertLocalAdmission, assertLocalOverrideIsolated } from "./db/local-storage-identity";
import { realProfileRoots, zerosDataDir } from "./db/paths";
import { sealedKeyStore } from "./host/sealed-key-store";
import type { ProfileOwnership } from "./profile-owner";
import type { ServiceEndpoint } from "./profile-service";
import { isLocalDevelopmentRuntime } from "./runtime";
import { profileIdentity } from "./profile-identity";
import { socketPath } from "./env/private-directory";
export { profileIdentity } from "./profile-identity";

// Attachment requires an exact match with a running owner. Only changes
// to the desktop control contract should force that owner to retire.
const PROFILE_PROTOCOL_VERSION = 22;

const keys = sealedKeyStore({
  file: "desktop.key", keychain: { service: "build.zeros.engine-service", name: "engine attachment key" },
  credential: "zeros-engine-", context: "zeros.engine.attachment.v1", field: "profile",
  binding: z.string().regex(/^[0-9a-f]{64}$/),
  words: { thing: "attachment key", aThing: "an attachment key", owner: "profile", act: "connect to this engine", storeCommand: "zeros engine start" },
});
const digest = (inputs: string[]) => createHash("sha256").update(JSON.stringify(inputs)).digest("hex");

function privateDirectory(directory: string, create: boolean) {
  try { if (create) mkdirSync(directory, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const st = lstatSync(directory);
  if (!st.isDirectory() || st.uid !== process.getuid?.() || (st.mode & 0o077))
    throw new Error("The engine needs a private directory.");
  return directory;
}

/** A killed engine cannot remove its socket. Only the profile's owner may call this, before it listens. */
function removeCrashedSockets(directory: string) {
  for (const name of readdirSync(directory)) {
    const file = path.join(directory, name);
    if (name.endsWith(".sock") && z.uuid().safeParse(name.slice(0, -5)).success && lstatSync(file).isSocket()) unlinkSync(file);
  }
}

export function requireProfileRuntime(): void {
  if (installedDevProfile()) return assertInstalledDevProfile();
  if (!isLocalDevelopmentRuntime() || process.env.ZEROS_HOST_PROFILE ||
      (process.platform !== "darwin" && process.platform !== "linux"))
    throw new Error("The profile service is available only in Local development.");
  assertLocalAdmission(process.env.ZEROS_INSTANCE ?? "");
  assertLocalOverrideIsolated(process.env.ZEROS_DATA_DIR, realProfileRoots());
}

export async function discoverProfile(
  project: string, bootId: string, allowUserFile: boolean, ownership?: ProfileOwnership,
): Promise<ServiceEndpoint> {
  requireProfileRuntime();
  ownership?.verify();
  const data = realpathSync(zerosDataDir());
  const st = lstatSync(data, { bigint: true });
  const { profile, storage } = profileIdentity(data, st);
  const dir = privateDirectory(path.join(data, "engine-service"), !!ownership);
  // macOS has a 104-byte sockaddr_un field, including the NUL.
  const filename = z.uuid().parse(bootId) + ".sock";
  const socketDir = Buffer.byteLength(path.join(dir, filename)) < 104 ? dir :
    privateDirectory(path.dirname(socketPath(profile.slice(0, 8), filename)), !!ownership);
  const location = path.join(socketDir, filename);
  if (ownership) removeCrashedSockets(socketDir);
  if (!ownership && !lstatSync(location, { throwIfNoEntry: false })?.isSocket())
    throw Object.assign(new Error("Profile service is not yet listening."), { code: "ENOENT" });
  const deployment = installedDevProfile() ? digest([
    process.env.ZEROS_CONTROL_PLANE_URL ?? "", process.env.ZEROS_ACCOUNT_JWT_ISS ?? "",
    process.env.ZEROS_ACCOUNT_JWT_AUD ?? "", process.env.ZEROS_ACCOUNT_JWT_CLIENT_ID ?? "",
    process.env.ZEROS_ACCOUNT_JWT_JWKS_URL ?? "", process.env.ZEROS_ACCOUNT_JWT_CONTRACT ?? "",
  ]) : undefined;
  const binding = { bootId, path: location, profile, deployment, root: digest([realpathSync(project)]),
    cleanup: socketDir !== dir && ownership ? () => {
      try { rmdirSync(socketDir); } catch { /* never remove any remaining contents */ }
    } : undefined,
    protocol: PROFILE_PROTOCOL_VERSION, schema: latestSchemaVersion() };
  const existing = await keys.load(dir, storage);
  if (existing.ok) {
    if (existing.storage === "user-file" && !allowUserFile) {
      existing.key.fill(0);
      throw new Error("Private file storage requires explicit consent.");
    }
    return { ...binding, key: existing.key };
  }
  if (!ownership || existing.reason !== "none") throw new Error("The engine attachment key is unavailable.");
  ownership.verify();
  const key = randomBytes(32);
  try { await keys.store(dir, storage, key, { allowUserFile }); }
  catch (error) { key.fill(0); throw error; }
  return { ...binding, key };
}
