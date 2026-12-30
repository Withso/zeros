import { ATTACHMENT_CHUNK_BYTES } from "@zeros/protocol/attachment-policy";
import type { AttachmentPiece, AttachmentProgress, MessageFile } from "../../shared/remote-attachment-contract";
import { UPLOADS_PER_DEVICE } from "../../shared/remote-checkout-contract";
import type { RemoteCallResult } from "./controller";
import type { KeptPromptFile, StoredPromptFiles } from "./prompt-files";
import { WorkspaceStorageError } from "./workspace-storage";

export interface FilePlace { hostId: string; workspaceId: string }
/** What a window shows of a file: how far it is on its way, or why it can't go. Neither: it rests, here or there. */
export type FileStanding = { percent?: number; problem?: string };

/** A piece without an answer is looked up, and one that got nowhere goes again. That is worth it a few times. */
const MAX_LOOKUPS = 3;
/** So many are half there at most. One place stays free, so when the app quits in the middle, whatever goes first after its start finds one. */
const MAX_HALF_SENT = UPLOADS_PER_DEVICE - 1;
/** Where others have every place, one is asked for again so often, and not for ever: whoever sends nothing for ten minutes loses theirs. */
const ASK_AGAIN_MS = 5_000, NO_PLACE_MS = 11 * 60_000;
/** What its computer says of a file, and somebody can do something about. Anything else it says is `file-not-sent`. */
const SAID: ReadonlySet<string> = new Set(["no-space", "attachments-full"]);
/** Its computer has no place for one more just now. */
const FULL = "uploads-full";
/** The connection moved. The next try asks how far the file got. */
const MOVED: ReadonlySet<string> = new Set(["uncertain", "not-connected", "host-changed"]);
/** Its computer won't take it as it is, so its message comes back to the person. After anything else it goes on by itself. */
export const isRefused = (reason: string | undefined): boolean => reason === "file-not-sent" || SAID.has(reason ?? "");

const refuse = (reason: string): RemoteCallResult => ({ ok: false, reason });

interface Upload {
  place: FilePlace;
  file: MessageFile;
  /** Those who send nothing until it is there. */
  waiting: ((reply: RemoteCallResult) => void)[];
  kept?: KeptPromptFile;
  /** Undefined: its computer is asked first. */
  at?: number;
  /** The furthest it got. */
  best: number;
  lookups: number;
  /** Some of it may lie there, and has a place. */
  half?: true;
  /** It got no place there, so the others go first. `full`: since when its computer says that it has none. An older one doesn't say why. */
  noPlace?: { full?: number };
}

/**
 * Brings the files that wait on this device to their computers, before the
 * messages that name them. A window only hands them over, so their chat can be
 * left, and a message waits for its files here. Each goes in pieces and goes
 * on where it stood: after a lost answer, a lost connection or the app's end.
 * A computer gets one piece at a time: first of what a message waits for, the
 * shortest way to the end first, so that a small picture doesn't wait for a
 * large file. It keeps only so many half sent, and what nobody wants any more
 * gives its place back.
 */
export class PromptUploads {
  private readonly uploads = new Map<string, Upload>();
  private readonly there = new Set<string>();
  /** To be taken away there. */
  private readonly leaving = new Map<string, FilePlace & { attachmentId: string }>();
  private readonly lines = new Set<string>();
  /** Lines that rest until there is something new to do, or it is time to ask again. */
  private readonly resting = new Map<string, () => void>();

  constructor(private readonly deps: {
    connected(hostId: string): boolean;
    files(): StoredPromptFiles | undefined;
    send(place: FilePlace, piece: AttachmentPiece): Promise<RemoteCallResult>;
    detach(place: FilePlace, attachmentId: string): Promise<RemoteCallResult>;
    show(place: FilePlace, attachmentId: string, standing: FileStanding): void;
  }) {}

  /** It goes as soon as it can, also before a message names it. */
  begin(place: FilePlace, file: MessageFile): void {
    const key = this.keyOf(place, file.attachmentId);
    this.leaving.delete(key);
    if (this.there.has(key)) return;
    if (!this.uploads.has(key)) this.uploads.set(key, { place, file, waiting: [], best: 0, lookups: 0 });
    this.run(place.hostId);
  }

  /** Resolves once all of them are there, or one can't be. `file-gone`: it has no copy here, so only its computer knows. */
  async bring(place: FilePlace, files: readonly MessageFile[]): Promise<RemoteCallResult> {
    const replies = await Promise.all(files.map(file => new Promise<RemoteCallResult>(resolve => {
      this.begin(place, file);
      const upload = this.uploads.get(this.keyOf(place, file.attachmentId));
      if (!upload) return resolve({ ok: true });
      if (!this.deps.connected(place.hostId)) return resolve(refuse("not-connected"));
      upload.waiting.push(resolve);
    })));
    return replies.find(reply => !reply.ok && reply.reason !== "file-gone") ?? { ok: true };
  }

  /** Nobody wants it any more. What is only half there is taken away, also with the next connection. `away`: a whole one too. */
  drop(place: FilePlace, attachmentId: string, away = false): void {
    const key = this.keyOf(place, attachmentId), upload = this.uploads.get(key);
    // One that isn't known to be whole can be half there from an earlier start of the app.
    if (!this.there.delete(key) || (away && this.deps.connected(place.hostId))) this.leaving.set(key, { ...place, attachmentId });
    if (this.uploads.delete(key)) for (const resolve of upload!.waiting) resolve(refuse("superseded"));
    this.run(place.hostId);
  }

  /** A computer can have cleared what nobody sent, so it is asked once more. */
  connected(hostId: string): void {
    for (const key of this.there) if (key.startsWith(`${hostId}/`)) this.there.delete(key);
    this.run(hostId);
  }

  clear(): void {
    const all = [...this.uploads.values()];
    for (const held of [this.uploads, this.there, this.leaving]) held.clear();
    for (const { waiting } of all) for (const resolve of waiting) resolve(refuse("host-changed"));
    for (const wake of this.resting.values()) wake();
  }

  private keyOf({ hostId, workspaceId }: FilePlace, attachmentId: string): string { return `${hostId}/${workspaceId}/${attachmentId}`; }

  private of(hostId: string): Upload[] { return [...this.uploads.values()].filter(({ place }) => place.hostId === hostId); }

  private next(hostId: string): Upload | undefined {
    const all = this.of(hostId), left = ({ file, at = 0 }: Upload) => file.size - at, isFull = all.filter(({ half }) => half).length >= MAX_HALF_SENT;
    return all.filter(({ half }) => half || !isFull)
      .sort((a, b) => Number(!!a.noPlace) - Number(!!b.noPlace) || Number(!a.waiting.length) - Number(!b.waiting.length) || left(a) - left(b))[0];
  }

  private run(hostId: string): void {
    this.resting.get(hostId)?.();
    if (this.lines.has(hostId)) return;
    this.lines.add(hostId);
    void (async () => {
      while (this.deps.connected(hostId)) {
        const gone = [...this.leaving].find(([, place]) => place.hostId === hostId);
        if (gone) {
          await this.takeAway(...gone);
          continue;
        }
        const upload = this.next(hostId);
        if (!upload) break;
        if (upload.noPlace?.full !== undefined && !await this.rest(hostId)) continue;
        const end = await this.piece(upload).catch((error: unknown) => refuse(error instanceof WorkspaceStorageError && error.code === "locked" ? "storage-locked" : "file-not-sent"));
        if (end) this.end(upload, end);
      }
      this.lines.delete(hostId);
      // The others go on with the next connection. Whoever waits for one is asked again then.
      for (const upload of this.of(hostId)) {
        Object.assign(upload, { at: undefined, noPlace: undefined });
        this.show(upload, {});
        for (const resolve of upload.waiting.splice(0)) resolve(refuse("not-connected"));
      }
    })();
  }

  /** False: something is new, so what comes next can be another one. */
  private rest(hostId: string): Promise<boolean> {
    return new Promise(resolve => {
      const end = (whole: boolean) => {
        clearTimeout(timer);
        this.resting.delete(hostId);
        resolve(whole);
      }, timer = setTimeout(end, ASK_AGAIN_MS, true);
      this.resting.set(hostId, () => end(false));
    });
  }

  private async takeAway(key: string, place: FilePlace & { attachmentId: string }): Promise<void> {
    await this.deps.detach(place, place.attachmentId).catch(() => {});
    // Without a connection it is asked for once more. Otherwise its computer clears it by itself.
    if (!this.deps.connected(place.hostId)) return;
    this.leaving.delete(key);
    this.freed(place.hostId);
  }

  /** There is a place again, for whichever of them is next. */
  private freed(hostId: string): void { for (const upload of this.of(hostId)) upload.noPlace = undefined; }

  private end(upload: Upload, reply: RemoteCallResult): void {
    const { place, file: { attachmentId } } = upload, key = this.keyOf(place, attachmentId);
    if (this.uploads.get(key) !== upload) return;
    this.uploads.delete(key);
    if (reply.ok) {
      this.there.add(key);
      this.freed(place.hostId);
    } else if (upload.half) this.leaving.set(key, { ...place, attachmentId });
    // Without a copy here only its computer can say whether it is missing.
    this.show(upload, reply.ok || reply.reason === "file-gone" ? {} : { problem: reply.reason });
    for (const resolve of upload.waiting) resolve(reply);
  }

  private show({ place, file }: Upload, standing: FileStanding): void { this.deps.show(place, file.attachmentId, standing); }

  /** Null: there is more to do. */
  private async piece(upload: Upload): Promise<RemoteCallResult | null> {
    const { place, file, at, half } = upload;
    this.show(upload, { percent: file.size ? Math.min(99, Math.floor((at ?? 0) / file.size * 100)) : 0 });
    const kept = upload.kept ??= await this.deps.files()?.open(place.hostId, file.attachmentId) ?? undefined;
    // With no bytes it asks how far the file got.
    const bytes = at === undefined ? Buffer.alloc(0) : await kept?.read(at, ATTACHMENT_CHUNK_BYTES);
    // While the keychain was asked the person can have deleted it, or signed in with another account.
    if (this.uploads.get(this.keyOf(place, file.attachmentId)) !== upload) return refuse("superseded");
    if (!kept || !bytes) return refuse("file-gone");
    // After a lost connection its computer can have cleared what was there.
    const begins = at === undefined || !half;
    upload.half = true;
    const reply = await this.deps.send(place, { ...kept.file, digest: kept.digest, offset: at ?? 0, encoding: "base64", base64: bytes.toString("base64") });
    const standing = reply.ok ? reply.result as AttachmentProgress | undefined : undefined;
    if (standing?.state === "attached") return { ok: true };
    if (standing) {
      upload.noPlace = undefined;
      upload.at = standing.state === "receiving" ? standing.received : 0;
      if (standing.state === "restart") upload.half = undefined;
      if (upload.at > upload.best) Object.assign(upload, { best: upload.at, lookups: 0 });
      else if (at !== undefined && upload.at <= at) upload.lookups++;
    } else if (reply.ok || MOVED.has(reply.reason ?? "")) {
      upload.at = undefined;
      // That the connection ended says nothing about the file.
      if (this.deps.connected(place.hostId)) upload.lookups++;
    } else {
      const reason = reply.reason === "failed" ? reply.error?.code : reply.reason;
      if (!half) upload.half = undefined;
      if (begins && reply.reason === "failed" && !SAID.has(reason ?? "") && this.canWait(upload, reason)) return null;
      return refuse(reason && (reply.reason !== "failed" || SAID.has(reason)) ? reason : "file-not-sent");
    }
    return upload.lookups > MAX_LOOKUPS ? refuse("file-not-sent") : null;
  }

  /** One that begins there may only have had no place. That ends once another one is there, or somebody else's file is. One that can't go itself is nothing to wait for. */
  private canWait(upload: Upload, reason: string | undefined): boolean {
    const now = performance.now(), full = reason === FULL ? upload.noPlace?.full ?? now : undefined;
    upload.noPlace = { full };
    return full !== undefined ? now - full < NO_PLACE_MS : !this.next(upload.place.hostId)?.noPlace;
  }
}
