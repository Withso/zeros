import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, realpathSync, unlinkSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { acquireExclusiveLock, leftByPowerCut, LockBusyError, ownerAlive, pidAlive, readRegularFile, writtenBeforeBoot } from "../../../../scripts/exclusive-file-lock.mjs";

const ownerFile = "engine-owner.lock";
const record = z.strictObject({
  kind: z.literal("zeros.engine.owner.v1"),
  mode: z.enum(["sidecar", "service", "host"]),
  directory: z.string().min(1),
  device: z.string().regex(/^\d+$/),
  inode: z.string().regex(/^\d+$/),
  pid: z.int().positive(), at: z.int().positive(), token: z.uuid(), bootId: z.uuid(),
  started: z.string().regex(/^\d+$/).nullable(), machineBoot: z.uuid().nullable(),
});
type OwnerRecord = z.infer<typeof record>;

export class ProfileOwnerError extends Error {
  constructor(readonly reason: "busy" | "unknown" | "changed" | "ambiguous") {
    super(`The engine cannot use this profile (${reason}).`);
  }
}

function identity(directory: string) {
  const st = lstatSync(directory, { bigint: true });
  if (!st.isDirectory()) throw new ProfileOwnerError("ambiguous");
  return { directory, device: String(st.dev), inode: String(st.ino) };
}

function checkedRecord(directory: string, raw: unknown): OwnerRecord {
  const parsed = record.safeParse(raw);
  if (!parsed.success) throw new ProfileOwnerError("unknown");
  const expected = identity(directory);
  if (parsed.data.directory !== directory || parsed.data.inode !== expected.inode)
    throw new ProfileOwnerError("changed");
  // A volume mounted again can get another device number. Only an owner proven
  // to have ended lets the next one in; a running or unknown one never does.
  if (parsed.data.device !== expected.device && ownerAlive(parsed.data)) throw new ProfileOwnerError("changed");
  return parsed.data;
}

export function inspectProfileOwner(data: string) {
  try {
    const directory = realpathSync(data);
    const raw = readRegularFile(path.join(directory, ownerFile));
    if (raw === null || leftByPowerCut(path.join(directory, ownerFile))) return null;
    const owner = checkedRecord(directory, JSON.parse(raw));
    if (!ownerAlive(owner)) return null;
    return { pid: owner.pid, mode: owner.mode, bootId: owner.bootId };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error instanceof ProfileOwnerError ? error : new ProfileOwnerError("unknown");
  }
}

/** Pre-service builds publish per-project discovery files but hold no
 * profile lock. Require positive evidence of exit before first adoption. */
function checkLegacyOwners(data: string, retired?: OwnerRecord): void {
  const engines = path.join(data, "engines");
  const dir = lstatSync(engines, { throwIfNoEntry: false });
  if (!dir) return;
  if (!dir.isDirectory()) throw new Error("Unknown engine discovery directory.");
  for (const item of readdirSync(engines, { withFileTypes: true })) {
    if (item.isSymbolicLink()) throw new Error("Ambiguous engine directory.");
    if (!item.isDirectory()) continue;
    const file = path.join(engines, item.name, "engine.json");
    const raw = readRegularFile(file);
    if (raw === null) continue;
    // Whatever its number names now, no process of this boot wrote it.
    if (writtenBeforeBoot(file)) {
      unlinkSync(file);
      continue;
    }
    const manifest = z.object({ pid: z.int().positive(), ownerBootId: z.uuid().optional() }).parse(JSON.parse(raw));
    // The profile lock can prove a recycled PID, but only for the exact
    // generation that wrote this manifest. Older manifests stay fail-closed.
    if (retired && retired.pid === manifest.pid && retired.bootId === manifest.ownerBootId) {
      if (readRegularFile(file) !== raw) throw new ProfileOwnerError("changed");
      unlinkSync(file);
      continue;
    }
    if (pidAlive(manifest.pid)) throw new ProfileOwnerError("busy");
  }
}

export interface ProfileOwnership {
  bootId: string;
  verify(): void;
  release(): void;
}

/** The legacy host lock protects its administration ledger. This second
 * fence follows zeros.db, so another launch path cannot open that writer. */
export function claimProfile(data: string, mode: OwnerRecord["mode"]): ProfileOwnership {
  mkdirSync(data, { recursive: true, mode: 0o700 });
  const directory = realpathSync(data);
  const initial = identity(directory);
  const bootId = randomUUID();
  let release: () => void;
  let retired: OwnerRecord | undefined;
  try {
    release = acquireExclusiveLock({
      file: path.join(directory, ownerFile),
      record: { kind: "zeros.engine.owner.v1", mode, bootId, ...initial },
      classify: ({ owner }) => {
        const prior = checkedRecord(directory, owner);
        if (ownerAlive(prior)) return "live";
        retired = prior;
        return "stale";
      },
    });
  } catch (error) {
    if (error instanceof ProfileOwnerError) throw error;
    throw new ProfileOwnerError(error instanceof LockBusyError ? "busy" : "unknown");
  }
  const verify = () => {
    const owner = inspectProfileOwner(data);
    if (owner?.bootId !== bootId || owner.pid !== process.pid || owner.mode !== mode)
      throw new ProfileOwnerError("changed");
  };
  try {
    verify();
    checkLegacyOwners(directory, retired);
    for (const name of mode === "host" ? ["zeros.db", "host.db"] : ["zeros.db"]) {
      const file = path.join(directory, name);
      const main = lstatSync(file, { throwIfNoEntry: false });
      if (main && (!main.isFile() || main.nlink !== 1)) throw new ProfileOwnerError("ambiguous");
      for (const suffix of ["-wal", "-shm", "-journal"]) {
        const side = lstatSync(file + suffix, { throwIfNoEntry: false });
        if (side && (!main || !side.isFile() || side.nlink !== 1)) throw new ProfileOwnerError("ambiguous");
      }
    }
    if (mode !== "host" && (lstatSync(path.join(directory, "host.db"), { throwIfNoEntry: false }) ||
        (path.basename(directory) === "data" && lstatSync(path.join(directory, "../runtime/ledger.json"), { throwIfNoEntry: false }))))
      throw new ProfileOwnerError("ambiguous");
    return { bootId, verify, release };
  } catch (error) {
    release();
    throw error;
  }
}
