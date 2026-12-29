import { ATTACHMENT_CHUNK_BYTES } from "@zeros/protocol/attachment-policy";
import type { RemoteWorkspaceTarget } from "@zeros/protocol/remote-host";
import { ATTACHMENT_LIMITS, type AttachmentPiece, type AttachmentProgress, type MessageFile } from "../../../../shared/remote-attachment-contract";
import { blobBase64 } from "../../shared/lib/blob-base64";
import { noSpaceOn, RemoteRefusedError } from "./remote-unavailable";

/** Why a file isn't on its computer, in words for the person. */
export class RemoteFileError extends Error {}
/** Nobody waits for it any more. */
export class RemoteFileTakenOut extends RemoteFileError {}

export const FILE_TOO_LARGE = "File exceeds the 100 MB limit for another computer";

const PROBLEMS = new Map(Object.entries({
  "attachments-full": "This workspace already holds 1 GB of sent files. Start a new workspace to send more.",
  "attachment-missing": "This file isn’t on that computer. Attach it again.",
  "not-connected": "Connect to that computer first.",
  "capability-not-granted": "This device may not run agents there.",
}));
const wordsFor = (reason: string, computer?: string) => reason === "no-space" ? noSpaceOn(computer) : PROBLEMS.get(reason);
const problem = (error: unknown, computer?: string) => error instanceof RemoteFileError ? error
  : new RemoteFileError((error instanceof RemoteRefusedError && wordsFor(error.reason, computer)) || "This file didn’t reach that computer. Send it again.", { cause: error });

/** How long a file that was taken out of the box stays there: cut and paste, and undo, bring it back at once. */
const BACK_AGAIN_MS = 5_000;
/** Files kept in reach to show or send again. A picked one lies on this device's disk, not in memory. */
const MAX_SOURCES = 50;
/** A piece without an answer is looked up, and one that got nowhere goes again. That is worth it a few times. */
const MAX_LOOKUPS = 3;

/**
 * The files this window sends to other computers, before the message that names
 * them. Each goes in pieces and goes on where it stood: after a lost answer, a
 * lost connection or a second try. A computer's files go one after the other.
 */
export class RemoteAttachments {
  /** On their computer, as far as this window knows. */
  private readonly there = new Set<string>();
  private readonly sources = new Map<string, Blob>();
  private readonly lines = new Map<string, Promise<unknown>>();
  private readonly leaving = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly deps: {
    connected(hostId: string): boolean;
    name(hostId: string): string | undefined;
    /** Rejects with the computer's refusal. */
    attach(target: RemoteWorkspaceTarget, piece: AttachmentPiece): Promise<AttachmentProgress>;
    detach(target: RemoteWorkspaceTarget, attachmentId: string): Promise<unknown>;
    /** Whether its computer has it still. */
    has(target: RemoteWorkspaceTarget, attachmentId: string): Promise<boolean>;
  }) {}

  source(attachmentId: string): Blob | undefined { return this.sources.get(attachmentId); }

  /** Resolves once the file is on its computer. Without its bytes, as after the app's start, it has to be there already. */
  async send(target: RemoteWorkspaceTarget, file: MessageFile, bytes: Blob | undefined, onPercent: (percent: number) => void): Promise<void> {
    const { attachmentId } = file, { hostId } = target;
    clearTimeout(this.leaving.get(attachmentId));
    this.leaving.delete(attachmentId);
    if (bytes) this.keep(attachmentId, bytes);
    if (this.there.has(attachmentId)) return;
    if (file.size > ATTACHMENT_LIMITS.fileBytes) throw new RemoteFileError(FILE_TOO_LARGE);
    const sending = (this.lines.get(hostId) ?? Promise.resolve()).then(async () => {
      if (!this.deps.connected(hostId)) throw new RemoteRefusedError("not-connected");
      const source = this.sources.get(attachmentId);
      if (source) await this.pieces(target, file, source, onPercent);
      else if (!await this.deps.has(target, attachmentId)) throw new RemoteRefusedError("attachment-missing");
    });
    this.lines.set(hostId, sending.catch(() => {}));
    try { await sending; } catch (error) { throw problem(this.deps.connected(hostId) ? error : new RemoteRefusedError("not-connected"), this.deps.name(hostId)); }
    this.there.add(attachmentId);
  }

  /** Whether its computer no longer has the file, and this device can't send it again. False as well while nobody can say. */
  async gone(target: RemoteWorkspaceTarget, attachmentId: string): Promise<boolean> {
    if (this.there.has(attachmentId) || this.sources.has(attachmentId) || !this.deps.connected(target.hostId)) return false;
    return !await this.deps.has(target, attachmentId).catch(() => true);
  }

  /** The person took it out of the box. A file that a message names stays: its computer sees to that. */
  remove(target: RemoteWorkspaceTarget, attachmentId: string): void {
    clearTimeout(this.leaving.get(attachmentId));
    this.leaving.set(attachmentId, setTimeout(() => {
      this.leaving.delete(attachmentId);
      this.there.delete(attachmentId);
      // Without an answer it stays there for a week, as any file that nobody sends.
      if (this.deps.connected(target.hostId)) void this.deps.detach(target, attachmentId).catch(() => {});
    }, BACK_AGAIN_MS));
  }

  /** Somebody else may sign in next. */
  clear(): void {
    for (const timer of this.leaving.values()) clearTimeout(timer);
    for (const held of [this.there, this.sources, this.leaving, this.lines]) held.clear();
  }

  private keep(attachmentId: string, bytes: Blob): void {
    this.sources.delete(attachmentId);
    this.sources.set(attachmentId, bytes);
    for (const oldest of this.sources.keys()) if (this.sources.size > MAX_SOURCES) this.sources.delete(oldest); else break;
  }

  private async pieces(target: RemoteWorkspaceTarget, file: MessageFile, source: Blob, onPercent: (percent: number) => void): Promise<void> {
    // Taken out of the box meanwhile: the rest needn't go.
    const wanted = () => { if (this.leaving.has(file.attachmentId)) throw new RemoteFileTakenOut("This file was taken out."); };
    // A picked file can be moved or changed while it waits.
    const unreadable = () => { throw new RemoteFileError("This file can’t be read any more. Attach it again."); };
    wanted();
    const sum = await crypto.subtle.digest("SHA-256", await source.arrayBuffer().catch(unreadable));
    const digest = [...new Uint8Array(sum)].map(byte => byte.toString(16).padStart(2, "0")).join("");
    const piece = async (offset: number, bytes: Blob) => this.deps.attach(target, { ...file, digest, offset, encoding: "base64", base64: await blobBase64(bytes).catch(unreadable) });
    let standing: AttachmentProgress | undefined, lookups = 0;
    while (standing?.state !== "attached") {
      wanted();
      const at: number = standing?.state === "receiving" ? standing.received : 0;
      onPercent(file.size ? Math.min(99, Math.floor(at / file.size * 100)) : 0);
      try {
        // With no bytes it asks how far the file got.
        const sends = standing !== undefined;
        standing = await piece(at, sends ? source.slice(at, at + ATTACHMENT_CHUNK_BYTES) : new Blob());
        const further = standing.state === "attached" || standing.state === "receiving" && (!sends || standing.received > at);
        if (!further && ++lookups > MAX_LOOKUPS) throw new RemoteRefusedError("failed");
      } catch (error) {
        if (!(error instanceof RemoteRefusedError) || error.reason !== "uncertain" || ++lookups > MAX_LOOKUPS) throw error;
        standing = undefined;
      }
    }
  }
}
