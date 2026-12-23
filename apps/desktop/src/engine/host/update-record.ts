// The record of an unfinished update in an installation's folder: written by its updater, read by its hosts.
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { readPrivateFile } from "./private-file";

export const PENDING_UPDATE = "pending-update";
export const UPDATE_ID = "pending-update-id";
/** In a profile: the update whose new version has done nothing for anybody here yet. Written before it opens a database. */
export const UPDATE_WAIT = "update-wait";
export const MAX_UPDATE_RECORD = 1024 * 1024;
export const HOST_SERVICE_PREFIX = "build.zeros.host.";

/** The copy prepareMigrationBackup (engine/db/migration-backup.ts) writes before it migrates `<name>.db`. */
const COPY = /^([A-Za-z0-9_-]+\.db)\.pre-migration-v\d+-([0-9A-Za-z]+)\.bak$/;
export const isMigrationCopy = (name: string) => COPY.test(name);
export function migrationCopy(name: string) {
  const [, database, made] = COPY.exec(name) ?? [];
  return database && made ? { name, database, made } : undefined;
}

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const release = z.strictObject({ version: z.int().positive(), digest });
export type UpdateBuild = z.infer<typeof release>;
const inode = z.string().regex(/^\d+$/);
const pendingUpdate = z.strictObject({
  format: z.literal(2), id: z.uuid(), installation: digest, from: release, to: release,
  // "starting": every service opened its databases, and now makes its whole start. "restoring": databases are being
  // written back, so no version may open them.
  phase: z.enum(["stopping", "publishing", "starting", "rollback", "restoring"]),
  services: z.array(z.strictObject({
    label: z.string().min(1), identity: digest, copies: z.array(z.string().refine(isMigrationCopy)), manual: z.boolean(),
    /** Which copy becomes which database. Moved into place, it keeps its inode. */
    restore: z.array(z.strictObject({ database: z.string(), copy: z.string().refine(isMigrationCopy), inode })).optional(),
  })).min(1),
});
export type PendingUpdate = z.infer<typeof pendingUpdate>;
export type RestoreStep = NonNullable<PendingUpdate["services"][number]["restore"]>[number];

/** The record can't be used. `older`: an earlier updater wrote it. */
export class UpdateRecordError extends Error {
  constructor(readonly older = false) { super("The record of the unfinished update cannot be used."); }
}

export const recordHash = (text: string) => createHash("sha256").update(text).digest("hex");

export function inodeOf(file: string, directory: boolean): string {
  const info = lstatSync(file, { bigint: true });
  if (!(directory ? info.isDirectory() : info.isFile())) throw new UpdateRecordError();
  // A reboot can renumber the volume without changing the registered paths or their inodes.
  return String(info.ino);
}

export const installationIdentity = (root: string) =>
  recordHash(JSON.stringify([root, inodeOf(root, true), inodeOf(join(root, "zeros.cjs"), false)]));

export function loadPendingUpdate(root: string): PendingUpdate | null {
  try {
    const text = readPrivateFile(root, PENDING_UPDATE, MAX_UPDATE_RECORD);
    if (text === null) return null;
    const data = JSON.parse(text);
    if (data?.record?.format === 1) throw new UpdateRecordError(true);
    const { record, checksum } = z.strictObject({ record: pendingUpdate, checksum: digest }).parse(data);
    if (record.id !== readPrivateFile(root, UPDATE_ID, 128) || recordHash(JSON.stringify(record)) !== checksum || record.installation !== installationIdentity(root) ||
        record.from.version >= record.to.version || new Set(record.services.map(item => item.label)).size !== record.services.length)
      throw new UpdateRecordError();
    return record;
  } catch (error) { throw error instanceof UpdateRecordError ? error : new UpdateRecordError(); }
}
