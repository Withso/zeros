import { createHash, randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { PROTOCOL_VERSION } from "@zeros/protocol/version";
import { pidAlive, readRegularFile } from "../../../../scripts/exclusive-file-lock.mjs";
import { latestSchemaVersion } from "./db/migrations";
import { zerosDataDir, zerosDesignWorkspacesRoot, zerosStateRoot, zerosWorkspacesRoot } from "./db/paths";
import { sealedKeyStore } from "./host/sealed-key-store";
import type { ProfileOwnership } from "./profile-owner";
import type { ServiceEndpoint } from "./profile-service";
import { channel, isLocalDevelopmentRuntime } from "./runtime";

const keys = sealedKeyStore({
  file: "desktop.key", keychain: { service: "build.zeros.engine-service", name: "engine attachment key" },
  credential: "zeros-engine-", context: "zeros.engine.attachment.v1", field: "profile",
  binding: z.string().regex(/^[0-9a-f]{64}$/),
  words: { thing: "attachment key", aThing: "an attachment key", owner: "profile", act: "connect to this engine", storeCommand: "zeros engine start" },
});
const digest = (inputs: string[]) => createHash("sha256").update(JSON.stringify(inputs)).digest("hex");

function privateDirectory(directory: string) {
  try { mkdirSync(directory, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const st = lstatSync(directory);
  if (!st.isDirectory() || st.uid !== process.getuid?.() || (st.mode & 0o077))
    throw new Error("The engine needs a private directory.");
  return directory;
}

/** Pre-service builds publish per-project discovery files but hold no
 * profile lock. Require positive evidence of exit before first adoption. */
export function checkLegacyOwners(data: string): void {
  const engines = path.join(data, "engines");
  const dir = lstatSync(engines, { throwIfNoEntry: false });
  if (!dir) return;
  if (!dir.isDirectory()) throw new Error("Unknown engine discovery directory.");
  for (const item of readdirSync(engines, { withFileTypes: true })) {
    if (item.isSymbolicLink()) throw new Error("Ambiguous engine directory.");
    if (!item.isDirectory()) continue;
    const raw = readRegularFile(path.join(engines, item.name, "engine.json"));
    if (raw === null) continue;
    const manifest = z.object({ pid: z.int().positive() }).parse(JSON.parse(raw));
    if (pidAlive(manifest.pid)) throw new Error("Quit the previous engine before adopting this profile.");
  }
}

export function requireProfileRuntime(): void {
  if (!isLocalDevelopmentRuntime() || process.env.ZEROS_HOST_PROFILE ||
      (process.platform !== "darwin" && process.platform !== "linux"))
    throw new Error("The profile service is available only in Local development.");
}

export async function discoverProfile(
  project: string, bootId: string, allowUserFile: boolean, ownership?: ProfileOwnership,
): Promise<ServiceEndpoint> {
  requireProfileRuntime();
  ownership?.verify();
  const data = realpathSync(zerosDataDir());
  const st = lstatSync(data, { bigint: true });
  const profile = digest([
    data, String(st.dev), String(st.ino), channel(), process.env.ZEROS_INSTANCE ?? "",
    path.resolve(zerosStateRoot()), path.resolve(zerosWorkspacesRoot()), path.resolve(zerosDesignWorkspacesRoot()),
    path.resolve(process.env.ZEROS_USER_SETTINGS_DIR ?? zerosStateRoot()),
  ]);
  const dir = privateDirectory(path.join(data, "engine-service"));
  // A short per-user socket directory also works with long Application Support paths.
  const socketDir = privateDirectory(path.join(realpathSync("/tmp"), `zeros-${process.getuid?.()}-${profile.slice(0, 24)}`));
  const location = path.join(socketDir, `${bootId}.sock`);
  const binding = { bootId, path: location, profile, root: digest([realpathSync(project)]),
    protocol: PROTOCOL_VERSION, schema: latestSchemaVersion() };
  const existing = await keys.load(dir, profile);
  if (existing.ok) {
    if (existing.storage === "user-file" && !allowUserFile) throw new Error("Private file storage requires explicit consent.");
    return { ...binding, key: existing.key };
  }
  if (!ownership || existing.reason !== "none") throw new Error("The engine attachment key is unavailable.");
  if (!allowUserFile && keys.storage() === "user-file") throw new Error("No secure system storage is available.");
  ownership.verify();
  const key = randomBytes(32);
  await keys.store(dir, profile, key);
  return { ...binding, key };
}
