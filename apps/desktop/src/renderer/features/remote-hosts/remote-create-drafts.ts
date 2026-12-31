import { createDraftNotes } from "../../state/create-draft-notes";
// Unsent Create messages for a paired Mac, saved on this device as Local's and
// Cloud's are, in a place of their own. A draft belongs to one account, one Mac
// and one repository on it, and is never written to the Local/Cloud Create
// drafts (create-composer-drafts.ts) or any other Local cache. Changing "Run on"
// from Local or Cloud copies the text and the files: the original stays, and
// repository, branch, directories and provider are chosen again there.
// Crossing to or from a Mac never uses the Local/Cloud draft carry.
import { ATTACHMENT_LIMITS, MessageFileSchema, saysSomething, type MessageFile } from "../../../../shared/remote-attachment-contract";
import { nativeListen } from "../../platform/runtime";
import { registerAttachmentSourceOwner } from "../agent/attachment-source-retention";
import { discardAttachmentSources } from "../agent/attachment-sources";

export interface RemoteDraftScope {
  account: string;
  hostId: string;
  /** The approved repository on that Mac, or not chosen yet. For files that still go to their new chat, that chat. */
  repositoryId: string | null;
}

/** A file of a message that nobody has sent yet. Until its workspace has it, its bytes lie on this device under `sourceRecoveryId`. */
export type KeptFile = MessageFile & { sourceRecoveryId: string };
/** The agent and model picked for a text. Never with a permission mode: that one starts anew after the app's end. */
export interface KeptChoice { agent: string; modelId: string | null; effort?: string; speed?: string }
/** Text and files: a Mac sees no path or editor state of this one. */
export interface RemoteCreateDraft {
  text: string;
  files?: readonly KeptFile[];
  choice?: KeptChoice;
}

export function remoteDraftKey(scope: RemoteDraftScope): string {
  return JSON.stringify([scope.account, scope.hostId, scope.repositoryId]);
}

export function parseRemoteDraftKey(key: string): RemoteDraftScope | null {
  try {
    const value: unknown = JSON.parse(key);
    if (!Array.isArray(value) || value.length !== 3) return null;
    const [account, hostId, repositoryId] = value as unknown[];
    if (typeof account !== "string" || typeof hostId !== "string") return null;
    if (repositoryId !== null && typeof repositoryId !== "string") return null;
    return { account, hostId, repositoryId };
  } catch {
    return null;
  }
}

function parseFiles(value: unknown): KeptFile[] {
  return !Array.isArray(value) ? [] : value.flatMap((row: unknown) => {
    const { sourceRecoveryId, ...file } = (row ?? {}) as Partial<KeptFile>, parsed = MessageFileSchema.safeParse(file);
    return parsed.success && typeof sourceRecoveryId === "string" ? { ...parsed.data, sourceRecoveryId } : [];
  });
}

function parseChoice(value: unknown): KeptChoice | undefined {
  const { agent, modelId, effort, speed } = (value ?? {}) as Partial<KeptChoice>;
  if (typeof agent !== "string" || (modelId !== null && typeof modelId !== "string")) return undefined;
  return { agent, modelId, ...(typeof effort === "string" && { effort }), ...(typeof speed === "string" && { speed }) };
}

/** A row on the disk. Older versions read its first four, and each of them only as what it is. */
const rowOf = ([key, { text, files, since, choice }]: [string, Kept]) =>
  choice ? [key, text, files ?? [], since ?? null, choice] : files ? [key, text, files, ...(since === undefined ? [] : [since])] : [key, text];

type Kept = RemoteCreateDraft & { /** When its files of a new chat were kept. */ since?: number };
const MAX_DRAFTS = 64, MAX_STORE_LENGTH = 4_000_000, SAVE_DELAY_MS = 300;
export const REMOTE_CREATE_DRAFTS_KEY = "zeros:remote-create-drafts:v1";

export class RemoteCreateDrafts {
  private readonly drafts = new Map<string, Kept>();
  private readonly listeners = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly storage?: Pick<Storage, "getItem" | "setItem">, private readonly notes?: typeof createDraftNotes) {
    try {
      const raw = storage?.getItem(REMOTE_CREATE_DRAFTS_KEY), saved: unknown = raw && raw.length <= MAX_STORE_LENGTH ? JSON.parse(raw) : null;
      if (!Array.isArray(saved)) return;
      for (const row of saved.slice(-MAX_DRAFTS) as unknown[]) {
        if (!Array.isArray(row) || typeof row[0] !== "string" || !parseRemoteDraftKey(row[0]) || typeof row[1] !== "string") continue;
        const files = parseFiles(row[2]), since = typeof row[3] === "number" ? row[3] : undefined, choice = parseChoice(row[4]);
        if (saysSomething(row[1], files) && !(since !== undefined && Date.now() - since > ATTACHMENT_LIMITS.unsentMs))
          this.drafts.set(row[0], { text: row[1], ...(files.length && { files }), ...(since !== undefined && { since }), ...(choice && { choice }) });
      }
    } catch { /* Create opens without them. */ }
  }

  /** Writes what is waiting to be saved now: the window may be closing. */
  flush(): void {
    if (this.timer === undefined) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    try { this.storage?.setItem(REMOTE_CREATE_DRAFTS_KEY, JSON.stringify([...this.drafts].map(rowOf))); } catch { /* The text is still on screen. */ }
  }

  get(scope: RemoteDraftScope): RemoteCreateDraft | undefined {
    return this.drafts.get(remoteDraftKey(scope));
  }

  hasDraft(account: string | null, shown: (hostId: string) => boolean) {
    if (account) for (const [key, draft] of this.drafts) {
      const scope = parseRemoteDraftKey(key);
      if (draft.since === undefined && scope?.account === account && shown(scope.hostId)) return true;
    }
    return false;
  }

  projects({ account, hostId }: RemoteDraftScope): RemoteDraftScope[] {
    return [...this.drafts].flatMap(([key, draft]) => {
      const scope = parseRemoteDraftKey(key);
      return draft.since === undefined && scope?.account === account && scope.hostId === hostId && scope.repositoryId ? [scope] : [];
    });
  }

  all(): RemoteCreateDraft[] { return [...this.drafts.values()]; }

  /** A file of a first message whose workspace is there, but which that computer may not have yet. */
  going(attachmentId: string): KeptFile | undefined {
    for (const { files, since } of this.drafts.values()) {
      const file = since !== undefined && files?.find(row => row.attachmentId === attachmentId);
      if (file) return file;
    }
    return undefined;
  }

  /** That computer has it, or the person took it out. */
  gone(attachmentId: string): void {
    for (const [key, { files = [], since }] of [...this.drafts]) {
      if (since === undefined || !files.some(file => file.attachmentId === attachmentId)) continue;
      const left = files.filter(file => file.attachmentId !== attachmentId);
      if (left.length) this.drafts.set(key, { text: "", files: left, since });
      else this.drafts.delete(key);
      this.emit();
    }
  }

  /** A first message stands in its new chat's box from now on. Its files are kept for as long as that computer keeps one that nobody sends. */
  move({ account, hostId }: RemoteDraftScope, chatKey: string, files: readonly KeptFile[]): void {
    this.drafts.set(remoteDraftKey({ account, hostId, repositoryId: chatKey }), { text: "", files, since: Date.now() });
    this.emit();
    this.flush();
  }

  set(scope: RemoteDraftScope, { text, files, choice }: RemoteCreateDraft): void {
    const key = remoteDraftKey(scope);
    if (!saysSomething(text, files)) {
      this.delete(scope);
      return;
    }
    this.drafts.delete(key);
    // Kept whole: a prompt over the host's limit is refused at Create, never cut here.
    this.drafts.set(key, { text, ...(files?.length && { files }), ...(choice && { choice }) });
    // Oldest first: the least recently written draft is dropped past the bound.
    while (this.drafts.size > MAX_DRAFTS) {
      const oldest = this.drafts.keys().next().value;
      if (oldest === undefined) break;
      this.drafts.delete(oldest);
      this.notes?.move(oldest);
    }
    this.emit();
  }

  /** The words of `from` go to another repository of the same computer, after a text that waits there. */
  moveInto(from: RemoteDraftScope, to: RemoteDraftScope): boolean {
    const words = this.get(from), own = this.get(to);
    if (!words || from.account !== to.account || from.hostId !== to.hostId || from.repositoryId === to.repositoryId) return false;
    // First out, then in: 64 texts stay 64, and nobody's oldest one is pushed out.
    this.drafts.delete(remoteDraftKey(from));
    this.set(to, own ? { text: [own.text, words.text].filter(text => text.trim()).join("\n\n"), files: [...own.files ?? [], ...words.files ?? []], choice: words.choice ?? own.choice } : words);
    this.notes?.move(remoteDraftKey(from), remoteDraftKey(to));
    return true;
  }

  delete(scope: RemoteDraftScope): void {
    if (this.drafts.delete(remoteDraftKey(scope))) {
      this.notes?.move(remoteDraftKey(scope));
      this.emit();
    }
  }

  /** A forgotten Mac takes the drafts of the account that forgot it with it. */
  forget(account: string, hostId: string): void {
    this.removeWhere(scope => scope.account === account && scope.hostId === hostId);
  }

  /** These accounts left this Mac. Their text stays for when they are back. Answers with where the bytes of their files lie. */
  dropFiles(left: (account: string) => boolean): string[] {
    const dropped: string[] = [];
    for (const [key, { text, files = [], choice }] of [...this.drafts]) {
      const scope = parseRemoteDraftKey(key);
      if (!scope || !files.length || !left(scope.account)) continue;
      dropped.push(...files.map(file => file.sourceRecoveryId));
      if (text) this.drafts.set(key, { text, ...(choice && { choice }) });
      else {
        this.drafts.delete(key);
        this.notes?.move(key);
      }
    }
    if (dropped.length) {
      this.emit();
      this.flush();
    }
    return dropped;
  }

  clear(): void {
    if (this.drafts.size === 0) return;
    for (const key of this.drafts.keys()) this.notes?.move(key);
    this.drafts.clear();
    this.emit();
  }

  size(): number {
    return this.drafts.size;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private removeWhere(drop: (scope: RemoteDraftScope) => boolean): void {
    let changed = false;
    for (const key of [...this.drafts.keys()]) {
      const scope = parseRemoteDraftKey(key);
      if (scope === null || drop(scope)) {
        this.drafts.delete(key);
        this.notes?.move(key);
        changed = true;
      }
    }
    if (!changed) return;
    this.emit();
    this.flush();
  }

  private emit(): void {
    if (this.storage) this.timer ??= setTimeout(() => this.flush(), SAVE_DELAY_MS);
    for (const listener of [...this.listeners]) listener();
  }
}

const storage = () => { try { return globalThis.localStorage; } catch { return undefined; } };
export const createDrafts = new RemoteCreateDrafts(storage(), createDraftNotes);
if (typeof window !== "undefined") window.addEventListener("pagehide", () => createDrafts.flush());
// What a message still names is kept, also after the app's start.
registerAttachmentSourceOwner(() => createDrafts.all());
// Main tells a click on Sign out, and somebody else's sign-in, from a sign-in that only ran out.
void nativeListen<{ signedOut: string } | { held: readonly string[] }>("message-files-left", left => {
  const dropped = createDrafts.dropFiles(account => "held" in left ? !left.held.includes(account) : account === left.signedOut);
  void discardAttachmentSources(dropped).catch(() => {});
});
