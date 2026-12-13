import { readdirSync, unlinkSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  ControllerIdentityError, DirectorySyncError, PAIRING_ALIAS, changeDirectory, readPrivateFile, writeNewPrivateFile, type DeviceKeySealing,
} from "./controller-identity";

const uuid = z.uuid().refine(value => value === value.toLowerCase(), "Use the lowercase form of this id");

/**
 * What the controller keeps about a send whose result never arrived, so the
 * owner still learns after a restart that it may have run. Only the pairing,
 * the operation id, the operation's name, when it was sent and what the
 * controller last knew of it: never a prompt, file contents or the request's
 * parameters. Sealed by the OS like the device keys.
 */
export const UncertainNoticeSchema = z.object({
  hostId: uuid,
  alias: z.string().regex(PAIRING_ALIAS),
  controllerId: uuid,
  operationId: uuid,
  operation: z.string().min(1).max(128),
  sentAt: z.number().int().nonnegative().safe(),
  /** The last status the host reported before the notice was kept, if any. */
  lastStatus: z.enum(["sent", "unconfirmed", "accepted", "unknown", "outcome-unknown"]),
}).strict();
export type UncertainNotice = z.infer<typeof UncertainNoticeSchema>;

const RecordSchema = z.object({
  version: z.literal(1),
  sealed: z.string().min(1).max(64 * 1024).regex(/^[A-Za-z0-9+/]+={0,2}$/),
}).strict();

const NOTICE_FILE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$/;

export type StoredNotice =
  | { ok: true; notice: UncertainNotice }
  /** A notice this keychain can't unseal or that is not a notice: shown as unreadable, never dropped silently. */
  | { ok: false; operationId: string };

/** The sealed notices in a controller profile, one file per operation. */
export class UncertainSendStore {
  constructor(private readonly dir: string, private readonly sealing: DeviceKeySealing) {}

  private file(operationId: string): string {
    if (!uuid.safeParse(operationId).success) throw new ControllerIdentityError("unverifiable", "A send notice is named by its operation id.");
    return path.join(this.dir, `${operationId}.json`);
  }

  /** Keeps a notice before the send leaves: a send that can't be noted is never sent. */
  async record(notice: UncertainNotice): Promise<void> {
    const checked = UncertainNoticeSchema.parse(notice);
    if (!(await this.sealing.available()))
      throw new ControllerIdentityError("encryption-unavailable", "This Mac can't protect a send notice right now.");
    const sealed = (await this.sealing.seal(JSON.stringify(checked))).toString("base64");
    const file = this.file(checked.operationId);
    try {
      changeDirectory(this.dir, () => writeNewPrivateFile(file, JSON.stringify({ version: 1, sealed })));
    } catch (error) {
      // The send never leaves, so a notice this attempt made but could not sync must not read as "may have run" later.
      if (error instanceof DirectorySyncError) unlinkSync(file);
      throw error;
    }
  }

  /** Drops a notice once the send's fate is known, or the owner dismissed it. */
  remove(operationId: string): void {
    const file = this.file(operationId);
    changeDirectory(this.dir, () => {
      try {
        unlinkSync(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    });
  }

  async list(): Promise<StoredNotice[]> {
    const out: StoredNotice[] = [];
    for (const name of readdirSync(this.dir).sort()) {
      const match = NOTICE_FILE.exec(name);
      if (!match) continue;
      const operationId = match[1]!;
      try {
        const text = readPrivateFile(path.join(this.dir, name), 128 * 1024);
        if (text === null) continue;
        const record = RecordSchema.parse(JSON.parse(text));
        const { plainText } = await this.sealing.unseal(Buffer.from(record.sealed, "base64"));
        const notice = UncertainNoticeSchema.parse(JSON.parse(plainText));
        out.push(notice.operationId === operationId ? { ok: true, notice } : { ok: false, operationId });
      } catch {
        out.push({ ok: false, operationId });
      }
    }
    return out;
  }
}
