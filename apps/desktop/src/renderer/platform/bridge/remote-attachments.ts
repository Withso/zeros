import { ATTACHMENT_CHUNK_BYTES } from "@zeros/protocol/attachment-policy";
import type { RemoteWorkspaceTarget } from "@zeros/protocol/remote-host";
import { ATTACHMENT_LIMITS, FileSourceSchema, MAX_LABEL, type DeviceFileAction, type FileSource, type MessageFile } from "../../../../shared/remote-attachment-contract";
import { blobBase64 } from "../../shared/lib/blob-base64";
import { fileProblem, RemoteRefusedError } from "./remote-unavailable";

/** Why a file isn't here or on its computer, in words for the person. */
export class RemoteFileError extends Error {}
/** Nobody waits for it any more. */
export class RemoteFileTakenOut extends RemoteFileError {}

export const FILE_TOO_LARGE = "File exceeds the 100 MB limit for another computer";

/** What the box shows of a file: how far it is on its way there, or why it can't go. Neither: it rests, here or there. */
export type FileStanding = { percent?: number; problem?: string };
/** As main says it. */
export type FileMoved = RemoteWorkspaceTarget & { attachmentId: string } & FileStanding;

/** How long a file that was taken out of the box stays: cut and paste, and undo, bring it back at once. */
const BACK_AGAIN_MS = 5_000;
/** Files kept in reach to show or hand over again. A picked one lies on this device's disk, not in memory. */
const MAX_SOURCES = 50;
/** Files of boxes that are told how far theirs are. */
const MAX_SHOWN = 500;

const keepNewest = (held: Map<string, unknown>, most: number) => { for (const oldest of held.keys()) if (held.size > most) held.delete(oldest); else break; };

interface Shown { target: RemoteWorkspaceTarget; show(standing: FileStanding): void; standing: FileStanding; /** Only its computer knows whether it has it. */ unknown?: true }

/**
 * The files of the message boxes for other computers. This window hands each to
 * main once, which keeps it sealed on this device, brings it to its computer,
 * and sends no message before its files. So a file can be added, and its
 * message sent, while that computer isn't there.
 */
export class RemoteAttachments {
  /** Handed over here, so main has it as long as anything names it. */
  private readonly handed = new Set<string>();
  /** On its computer, as that one said, and maybe not here. */
  private readonly there = new Set<string>();
  private readonly sources = new Map<string, Blob>();
  private readonly shown = new Map<string, Shown>();
  private readonly leaving = new Map<string, ReturnType<typeof setTimeout>>();
  private line: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: {
    connected(hostId: string): boolean;
    name(hostId: string): string | undefined;
    /** Main's part. Rejects with why not. */
    files(target: RemoteWorkspaceTarget, action: DeviceFileAction): Promise<unknown>;
    /** Whether its computer has it still. */
    has(target: RemoteWorkspaceTarget, attachmentId: string): Promise<boolean>;
  }) {}

  source(attachmentId: string): Blob | undefined { return this.sources.get(attachmentId); }

  /**
   * Resolves once the file is safe here, or known to be on its computer. Without its bytes, as after the app's start, it
   * has to be one of the two already. `show` is told of its way from then on. Asked again, main tries one again that failed.
   */
  async send(target: RemoteWorkspaceTarget, file: MessageFile, bytes: Blob | undefined, show: (standing: FileStanding) => void, source?: FileSource): Promise<void> {
    const { attachmentId } = file, { hostId } = target;
    clearTimeout(this.leaving.get(attachmentId));
    this.leaving.delete(attachmentId);
    if (bytes) {
      this.sources.delete(attachmentId);
      this.sources.set(attachmentId, bytes);
      keepNewest(this.sources, MAX_SOURCES);
    }
    if (file.size > ATTACHMENT_LIMITS.fileBytes) throw new RemoteFileError(FILE_TOO_LARGE);
    // Main says anew what still stands in its way.
    const { percent } = this.standing(attachmentId), shown: Shown = { target, show, standing: percent === undefined ? {} : { percent } };
    this.shown.delete(attachmentId);
    this.shown.set(attachmentId, shown);
    keepNewest(this.shown, MAX_SHOWN);
    try {
      const picked = this.sources.get(attachmentId);
      // One that was never handed over needn't be looked for.
      if ((!picked || this.handed.has(attachmentId)) && (await this.deps.files(target, { do: "have", attachmentId }) as { here: boolean }).here) return;
      if (picked) return await this.inLine(() => this.handOver(target, file, picked, source));
      if (this.there.has(attachmentId)) return;
      if (!this.deps.connected(hostId)) {
        shown.unknown = true;
        throw new RemoteRefusedError("not-connected");
      }
      await this.look(target, attachmentId);
    } catch (error) { throw this.problem(hostId, error); }
  }

  /** What a file here was made from, as it was handed over with it. */
  async madeFrom(target: RemoteWorkspaceTarget, attachmentId: string): Promise<FileSource | undefined> {
    return (await this.deps.files(target, { do: "have", attachmentId }).catch(() => null) as { source?: FileSource } | null)?.source;
  }

  /** How far a file is, as main said last. */
  standing(attachmentId: string): FileStanding { return this.shown.get(attachmentId)?.standing ?? {}; }

  /** Resolves once these are on their computer: for what is asked there itself, and doesn't wait here. */
  async bring(target: RemoteWorkspaceTarget, files: readonly MessageFile[]): Promise<void> {
    try { if (files.length) await this.deps.files(target, { do: "bring", files }); }
    catch (error) { throw this.problem(target.hostId, error); }
  }

  told({ hostId, attachmentId, percent, problem }: FileMoved): void {
    const shown = this.shown.get(attachmentId);
    if (!shown || shown.target.hostId !== hostId) return;
    shown.standing = problem !== undefined ? { problem: this.words(hostId, problem) } : percent !== undefined ? { percent } : {};
    shown.show(shown.standing);
  }

  /** Its computer is there again, so it can say what it has. */
  connected(hostId: string): void {
    for (const [attachmentId, shown] of this.shown) {
      if (!shown.unknown || shown.target.hostId !== hostId) continue;
      delete shown.unknown;
      void this.look(shown.target, attachmentId).then(() => ({}), (error: unknown) => ({ problem: this.problem(hostId, error).message })).then(standing => {
        if (this.shown.get(attachmentId) === shown) shown.show(shown.standing = standing);
      });
    }
  }

  /** A part of a file that main has, so it isn't read back over the line. */
  async read(target: RemoteWorkspaceTarget, attachmentId: string, offset: number, maxBytes: number): Promise<{ base64: string; size: number } | null> {
    const part = await this.deps.files(target, { do: "read", attachmentId, offset, maxBytes }).catch(() => null) as { base64: string | null; size: number } | null;
    return part?.base64 == null ? null : { base64: part.base64, size: part.size };
  }

  /** Whether its computer no longer has the file, and this device can't send it again. False as well while nobody can say. */
  async gone(target: RemoteWorkspaceTarget, attachmentId: string): Promise<boolean> {
    if (this.there.has(attachmentId) || this.sources.has(attachmentId) || !this.deps.connected(target.hostId)) return false;
    return !await this.deps.has(target, attachmentId).catch(() => true);
  }

  /** The person took it out of the box. One that a message names stays: main sees to that. */
  remove(target: RemoteWorkspaceTarget, attachmentId: string): void {
    clearTimeout(this.leaving.get(attachmentId));
    this.leaving.set(attachmentId, setTimeout(() => {
      for (const held of [this.leaving, this.there, this.shown]) held.delete(attachmentId);
      // Without an answer it goes by itself: here once nothing names it, and there after a week.
      void this.deps.files(target, { do: "remove", attachmentId }).catch(() => {});
    }, BACK_AGAIN_MS));
  }

  /** Somebody else may sign in next. */
  clear(): void {
    for (const timer of this.leaving.values()) clearTimeout(timer);
    for (const held of [this.handed, this.there, this.sources, this.shown, this.leaving]) held.clear();
  }

  private async look(target: RemoteWorkspaceTarget, attachmentId: string): Promise<void> {
    if (!await this.deps.has(target, attachmentId)) throw new RemoteRefusedError("attachment-missing");
    this.there.add(attachmentId);
  }

  /** One after the other, so that many large files don't all lie in memory. */
  private inLine(work: () => Promise<void>): Promise<void> {
    const done = this.line.then(work);
    this.line = done.catch(() => {});
    return done;
  }

  private async handOver(target: RemoteWorkspaceTarget, file: MessageFile, picked: Blob, source?: FileSource): Promise<void> {
    const { attachmentId, size } = file;
    // Taken out of the box meanwhile: the rest needn't come here.
    const wanted = () => { if (this.leaving.has(attachmentId)) throw new RemoteFileTakenOut("This file was taken out."); };
    // A picked file can be moved or changed while it waits.
    const unreadable = () => { throw new RemoteFileError("This file can’t be read any more. Attach it again."); };
    wanted();
    if (picked.size !== size) unreadable();
    // Only what it's called. A file never stays behind for that.
    const name = source && FileSourceSchema.safeParse({ ...source, label: source.label.slice(0, MAX_LABEL) }).data;
    if (!(await this.deps.files(target, { do: "begin", file, ...(name && { source: name }) }) as { here: boolean }).here) {
      for (let at = 0; at < size; at += ATTACHMENT_CHUNK_BYTES) {
        const base64 = await blobBase64(picked.slice(at, at + ATTACHMENT_CHUNK_BYTES)).catch(unreadable);
        wanted();
        await this.deps.files(target, { do: "write", attachmentId, base64 });
      }
      await this.deps.files(target, { do: "finish", attachmentId });
    }
    this.handed.add(attachmentId);
  }

  private words(hostId: string, reason: string): string { return fileProblem(reason, this.deps.name(hostId)); }

  private problem(hostId: string, error: unknown): RemoteFileError {
    return error instanceof RemoteFileError ? error : new RemoteFileError(this.words(hostId, error instanceof RemoteRefusedError ? error.reason : ""), { cause: error });
  }
}
