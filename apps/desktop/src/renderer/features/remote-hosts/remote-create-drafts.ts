// Unsent Create text for a paired Mac, saved on this device as Local's and
// Cloud's is, in a place of its own. A draft belongs to one account, one Mac
// and one repository on it, and is never written to the Local/Cloud Create
// drafts (create-composer-drafts.ts) or any other Local cache. Moving work between machines is a deliberate copy of the text: the
// original stays, and attachments, repository, branch, directories and
// provider are chosen again on the destination. Crossing to or from a Mac
// never uses the Local/Cloud draft carry.
import type { CreateComposerDraft } from "../../state/create-composer-drafts";

export interface RemoteDraftScope {
  account: string;
  hostId: string;
  /** The approved repository on that Mac, or not chosen yet. */
  repositoryId: string | null;
}

/** Only text: a Mac sees no Local attachment, path or editor state. */
export interface RemoteCreateDraft {
  text: string;
}

export function remoteDraftKey(scope: RemoteDraftScope): string {
  return JSON.stringify([scope.account, scope.hostId, scope.repositoryId]);
}

function parseKey(key: string): RemoteDraftScope | null {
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

const MAX_DRAFTS = 64, MAX_STORE_LENGTH = 4_000_000, SAVE_DELAY_MS = 300;
export const REMOTE_CREATE_DRAFTS_KEY = "zeros:remote-create-drafts:v1";

export class RemoteCreateDrafts {
  private readonly drafts = new Map<string, RemoteCreateDraft>();
  private readonly listeners = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly storage?: Pick<Storage, "getItem" | "setItem">) {
    try {
      const raw = storage?.getItem(REMOTE_CREATE_DRAFTS_KEY), saved: unknown = raw && raw.length <= MAX_STORE_LENGTH ? JSON.parse(raw) : null;
      if (!Array.isArray(saved)) return;
      for (const row of saved.slice(-MAX_DRAFTS) as unknown[])
        if (Array.isArray(row) && typeof row[0] === "string" && parseKey(row[0]) && typeof row[1] === "string" && row[1]) this.drafts.set(row[0], { text: row[1] });
    } catch { /* Create opens without them. */ }
  }

  /** Writes what is waiting to be saved now: the window may be closing. */
  flush(): void {
    if (this.timer === undefined) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    try { this.storage?.setItem(REMOTE_CREATE_DRAFTS_KEY, JSON.stringify([...this.drafts].map(([key, { text }]) => [key, text]))); } catch { /* The text is still on screen. */ }
  }

  get(scope: RemoteDraftScope): RemoteCreateDraft | undefined {
    return this.drafts.get(remoteDraftKey(scope));
  }

  set(scope: RemoteDraftScope, draft: RemoteCreateDraft): void {
    const key = remoteDraftKey(scope);
    if (!draft.text) {
      this.delete(scope);
      return;
    }
    this.drafts.delete(key);
    // Kept whole: a prompt over the host's limit is refused at Create, never cut here.
    this.drafts.set(key, { text: draft.text });
    // Oldest first: the least recently written draft is dropped past the bound.
    while (this.drafts.size > MAX_DRAFTS) {
      const oldest = this.drafts.keys().next().value;
      if (oldest === undefined) break;
      this.drafts.delete(oldest);
    }
    this.emit();
  }

  delete(scope: RemoteDraftScope): void {
    if (this.drafts.delete(remoteDraftKey(scope))) this.emit();
  }

  /** Only this account's drafts stay; the others leave memory. */
  retainAccount(account: string): void {
    this.removeWhere(scope => scope.account !== account);
  }

  /** A forgotten Mac takes its drafts with it, for every account. */
  forgetHost(hostId: string): void {
    this.removeWhere(scope => scope.hostId === hostId);
  }

  /** Drafts for a Mac no longer paired leave memory: Forget, or main no longer lists it. */
  retainHosts(hostIds: ReadonlySet<string>): void {
    this.removeWhere(scope => !hostIds.has(scope.hostId));
  }

  clear(): void {
    if (this.drafts.size === 0) return;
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
      const scope = parseKey(key);
      if (scope === null || drop(scope)) {
        this.drafts.delete(key);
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

/**
 * "Copy text to <Mac>": the text of a draft, and nothing else. The source
 * draft is not changed or removed. Attachments, directories, editor pills and
 * any canvas selection stay where they were.
 */
export function copyDraftText(source: Pick<CreateComposerDraft, "text"> | RemoteCreateDraft | undefined): RemoteCreateDraft | null {
  const text = source?.text ?? "";
  return text.trim() ? { text } : null;
}

/**
 * Copies a draft's text into a remote scope, keeping whatever text the
 * destination already had above it. Returns whether anything was copied.
 */
export function copyTextToRemote(
  drafts: RemoteCreateDrafts,
  source: Pick<CreateComposerDraft, "text"> | RemoteCreateDraft | undefined,
  destination: RemoteDraftScope,
): boolean {
  const copied = copyDraftText(source);
  if (!copied) return false;
  const existing = drafts.get(destination)?.text;
  drafts.set(destination, { text: existing ? `${existing}\n\n${copied.text}` : copied.text });
  return true;
}
