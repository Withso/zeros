import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statfsSync,
  unlinkSync, writeFileSync, writeSync,
} from "node:fs";
import path from "node:path";
import { z } from "zod";
import { MAX_RESUMABLE_BYTES, UPLOADS_PER_DEVICE } from "../../../shared/remote-checkout-contract";
import { digestAt, fileContent, type CheckoutContent } from "./checkout";
import { noSpaceLeft } from "./file-problem";

/** What an upload delivers and to whom. Its first chunk fixes it; every later chunk must name exactly the same. */
export type UploadDeclaration = {
  uploadId: string;
  controllerId: string;
  workspaceId: string;
  bindingGeneration: number;
  path: string;
  size: number;
  digest: string;
  expectedDigest: string | null;
};

export const UPLOAD_LIMITS = Object.freeze({
  perController: UPLOADS_PER_DEVICE,
  total: 8,
  stagedBytes: 1024 * 1024 * 1024,
  /** Free space left on the volume once every staged upload is complete. */
  reserveBytes: 256 * 1024 * 1024,
  idleMs: 24 * 60 * 60 * 1000,
});

const Declared = z.strictObject({
  uploadId: z.uuid(), controllerId: z.uuid(), workspaceId: z.uuid(), bindingGeneration: z.int().positive(),
  path: z.string().min(1), size: z.int().nonnegative().max(MAX_RESUMABLE_BYTES), digest: z.string().regex(/^[0-9a-f]{64}$/),
  expectedDigest: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
});
const NAME = /^([0-9a-f-]{36})\.json$/;
type Session = z.infer<typeof Declared> | { controllerId: null; size: number; unread: unknown };
type Sessions = Map<string, Session>;

export type UploadReceipt =
  | { state: "receiving"; received: number }
  | { state: "restart" }
  /** Every byte arrived and matches. `content` reads the staged file; `finish` deletes it. */
  | { state: "complete"; content: CheckoutContent; finish(): void };

/**
 * Chunks of uploads in flight, staged in the host profile, never in a checkout,
 * so a partial file is never visible to Git, agents or other controllers.
 * Callers serialize chunks of one workspace. An upload untouched for a day,
 * or over a limit, is deleted; its controller starts again.
 */
export class HostCheckoutUploads {
  constructor(private readonly root: string, private readonly now: () => number = Date.now) {}

  /** Null refuses the chunk: another controller's or workspace's id, a changed declaration, a gap, or too many uploads. A full disk throws. */
  receive(declared: UploadDeclaration, offset: number, bytes: Buffer): UploadReceipt | null {
    if (!this.ensureRoot()) return null;
    const sessions = this.sweep();
    const meta = path.join(this.root, declared.uploadId + ".json");
    const part = path.join(this.root, declared.uploadId + ".part");
    const existing = sessions.get(declared.uploadId);
    if (existing) {
      if ("unread" in existing) throw existing.unread;
      if (JSON.stringify(Declared.parse(declared)) !== JSON.stringify(existing)) return null;
    } else {
      if (offset !== 0) return { state: "restart" };
      const crowded = this.room(declared.size) ? this.crowded(sessions, declared) : "disk";
      if (crowded === "disk") throw Object.assign(new Error("There is no space left for this upload."), { code: "ENOSPC" });
      if (crowded) return null;
      const temporary = meta + ".tmp";
      try {
        writeFileSync(temporary, JSON.stringify(Declared.parse(declared)), { flag: "wx", mode: 0o600 });
        renameSync(temporary, meta);
        closeSync(openSync(part, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600));
        this.syncRoot();
      } catch (error) {
        this.drop(declared.uploadId);
        throw error;
      }
    }
    const fd = openSync(part, constants.O_RDWR | constants.O_NOFOLLOW);
    let outcome: "keep" | "close" | "drop" = "close";
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > declared.size) {
        outcome = "drop";
        return { state: "restart" };
      }
      if (offset > stat.size) return null;
      for (let written = 0; written < bytes.length;) written += writeSync(fd, bytes, written, bytes.length - written, offset + written);
      fsyncSync(fd);
      const received = Math.max(stat.size, offset + bytes.length);
      if (received < declared.size) return { state: "receiving", received };
      let matches = false;
      try { matches = digestAt(fd, declared.size) === declared.digest; } catch { /* a changed staged file never matches */ }
      if (!matches) {
        outcome = "drop";
        return { state: "restart" };
      }
      outcome = "keep";
      let finished = false;
      return {
        state: "complete",
        content: fileContent(fd, declared.size, declared.digest),
        finish: () => {
          if (finished) return;
          finished = true;
          closeSync(fd);
          this.drop(declared.uploadId);
        },
      };
    } catch (error) {
      // It would hold a place, and room that is missing. Its controller begins again once there is some.
      if (!existing || noSpaceLeft(error)) outcome = "drop";
      throw error;
    } finally {
      // Closed before any deletion: Windows may refuse to delete a file that is still open.
      if (outcome !== "keep") closeSync(fd);
      if (outcome === "drop") this.drop(declared.uploadId);
    }
  }

  /** Whose uploads leave no room for this new one: its own device's, or everybody's together. `disk`: they are few enough, but the disk can't hold them all. */
  full(upload: Pick<UploadDeclaration, "uploadId" | "controllerId" | "size">): "theirs" | "all" | "disk" | null {
    const sessions = this.ensureRoot() ? this.sweep() : null;
    return sessions && !sessions.has(upload.uploadId) ? this.crowded(sessions, upload) : null;
  }

  private crowded(sessions: Sessions, { controllerId, size }: Pick<UploadDeclaration, "controllerId" | "size">): "theirs" | "all" | "disk" | null {
    const uploads = [...sessions.values()], staged = uploads.reduce((sum, entry) => sum + entry.size, size);
    if (uploads.filter(entry => entry.controllerId === controllerId).length >= UPLOAD_LIMITS.perController) return "theirs";
    if (uploads.length >= UPLOAD_LIMITS.total || staged > UPLOAD_LIMITS.stagedBytes) return "all";
    return this.room(staged) ? null : "disk";
  }

  /** For an upload whose file nobody wants any more. */
  discard(uploadId: string): void { this.drop(uploadId); }

  /** Every upload of this host, by id. Idle ones and those with a broken note are deleted. */
  private sweep(): Sessions {
    const sessions: Sessions = new Map();
    for (const name of readdirSync(this.root)) {
      const id = NAME.exec(name)?.[1];
      if (!id) {
        if (/\.(?:json\.tmp|part)$/.test(name) && !this.recordExists(name)) this.remove(name);
        continue;
      }
      const part = lstatSync(path.join(this.root, id + ".part"), { throwIfNoEntry: false });
      const declared = part && this.now() - part.mtimeMs <= UPLOAD_LIMITS.idleMs ? this.note(id, part.size) : null;
      if (declared) sessions.set(id, declared);
      else this.drop(id);
    }
    return sessions;
  }

  /** What an upload declared. Null for a note that is broken or gone. One that can't be read just now says nothing about its upload, which keeps its place. */
  private note(id: string, size: number): Session | null {
    let text: string;
    try { text = readFileSync(path.join(this.root, id + ".json"), "utf8"); }
    catch (unread) { return (unread as NodeJS.ErrnoException).code === "ENOENT" ? null : { controllerId: null, size, unread }; }
    try {
      const declared = Declared.parse(JSON.parse(text));
      return declared.uploadId === id ? declared : null;
    } catch { return null; }
  }

  private recordExists(name: string): boolean {
    const id = name.replace(/\.(?:json\.tmp|part)$/, "");
    return !!lstatSync(path.join(this.root, id + ".json"), { throwIfNoEntry: false });
  }

  /** Where the volume doesn't say, the writing finds out. */
  private room(bytes: number): boolean {
    try {
      const stat = statfsSync(this.root);
      return stat.bavail * stat.bsize >= bytes + UPLOAD_LIMITS.reserveBytes;
    } catch {
      return true;
    }
  }

  private drop(uploadId: string) {
    for (const suffix of [".part", ".json", ".json.tmp"]) this.remove(uploadId + suffix);
  }

  private remove(name: string) {
    try { unlinkSync(path.join(this.root, name)); } catch { /* already gone */ }
  }

  private ensureRoot(): boolean {
    try {
      mkdirSync(this.root, { mode: 0o700 });
    } catch (error) {
      if (noSpaceLeft(error)) throw error;
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return false;
    }
    const stat = lstatSync(this.root, { throwIfNoEntry: false });
    return !!stat?.isDirectory() && !stat.isSymbolicLink();
  }

  private syncRoot() {
    if (process.platform === "win32") return;
    const fd = openSync(this.root, constants.O_RDONLY);
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }
}
