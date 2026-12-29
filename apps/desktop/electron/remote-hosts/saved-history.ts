import { workspaceScopeKey, type HistoryOwner } from "@zeros/protocol/workspace-client";
import type { RemoteAccessFrame } from "@zeros/protocol/remote-authority";
import type { RemoteCallResult, RemoteScope } from "./controller";
import type { SavedNames, SavedPage, StoredHistoryCache } from "./workspace-storage";

export interface SavedHistoryDeps {
  account(): string | undefined;
  cache(): StoredHistoryCache | undefined;
  now(): number;
}

type Chat = { hostId: string; workspaceId: string; chatId: string };

/** The host's word that this device may no longer read a chat, or that the chat is gone. Any other answer proves nothing. */
const LOST = new Set(["unknown-workspace", "invalid-request", "repository-not-granted", "capability-not-granted", "binding-changed"]);

/**
 * The chats this device keeps to read without a connection, unless the person
 * turned that off. Every way of losing access removes the pages, and an
 * organization's computer says how long they still open, or forbids them.
 */
export class SavedHistory {
  private on = false;
  private readonly hosts = new Map<string, { prohibited: boolean; openUntil?: number; /** Whose it is, once it said so itself. */ kind?: "own" | "organization" }>();
  /** What had to go but couldn't be removed. Nothing is read or saved before it is. */
  private owed: { owner: HistoryOwner; except?: readonly RemoteScope[] }[] = [];
  /** Pages the host has confirmed since it connected, by their scope's key. */
  private readonly confirmed = new Map<string, Map<string, RemoteScope>>();

  constructor(private readonly deps: SavedHistoryDeps) {}

  /** For the account the feature was just turned on for. */
  start(): void {
    this.on = false;
    this.hosts.clear();
    this.owed = [];
    this.confirmed.clear();
    try {
      const cache = this.deps.cache();
      cache?.tidy();
      this.on = cache?.kept() ?? false;
    } catch { /* Off, until storage works. */ }
  }

  keep(on: boolean): boolean {
    try {
      const cache = this.deps.cache();
      if (!cache) return false;
      // Off here first: a removal that fails must not leave pages that open.
      this.on = false;
      cache.keep(on);
      this.on = on;
      return true;
    } catch {
      return false;
    }
  }

  clear(): boolean {
    const accountId = this.deps.account();
    if (accountId === undefined) return false;
    this.drop({ accountId });
    return this.settled();
  }

  state(): { on: boolean; count: number; bytes: number } {
    const accountId = this.deps.account();
    const usage = accountId === undefined ? undefined : this.deps.cache()?.usage({ accountId });
    return { on: this.on, count: 0, bytes: 0, ...usage };
  }

  /** As its organization last said. */
  prohibits(hostId: string): boolean {
    return !!this.hosts.get(hostId)?.prohibited;
  }

  /** When what this device holds of the computer may no longer be shown. Undefined: no limit. */
  openUntil(hostId: string): number | undefined {
    return this.hosts.get(hostId)?.openUntil;
  }

  /** What was kept of it may open. */
  opensFor(hostId: string): boolean {
    return this.on && !this.prohibits(hostId);
  }

  /** Not before the computer said whose it is. */
  savesFor(hostId: string): boolean {
    return this.opensFor(hostId) && this.hosts.get(hostId)?.kind !== undefined;
  }

  forgot(hostId: string): void {
    this.hosts.delete(hostId);
    this.confirmed.delete(hostId);
  }

  /** Before the host says anything on a new connection. */
  connecting(hostId: string): void {
    this.confirmed.set(hostId, new Map());
  }

  /** It answered as a computer nobody enrolled: what an organization said before no longer counts. */
  unenrolled(hostId: string): void {
    this.hosts.set(hostId, { prohibited: false, kind: "own" });
  }

  access(hostId: string, { machine, expiresInMs, changed, removed }: RemoteAccessFrame): void {
    const organization = machine?.kind === "organization";
    const openUntil = organization && expiresInMs !== null ? this.deps.now() + expiresInMs : undefined;
    const before = this.hosts.get(hostId);
    const prohibited = machine?.offlineHistory === "prohibited";
    this.hosts.set(hostId, { prohibited, kind: organization ? "organization" : "own", ...(openUntil !== undefined && { openUntil }) });
    const accountId = this.deps.account();
    if (accountId === undefined) return;
    if (prohibited || (organization && before?.kind === "own")) this.drop({ accountId, hostId });
    else {
      for (const workspaceId of removed) this.drop({ accountId, hostId, workspaceId });
      // Also named when only its title moved.
      for (const { workspaceId, accessRevision } of changed) this.drop({ accountId, hostId, workspaceId }, [...this.confirmed.get(hostId)?.values() ?? []]
        .filter(scope => scope.workspaceId === workspaceId && scope.accessRevision === accessRevision));
    }
    if (this.opensFor(hostId) && before && before.openUntil !== openUntil) void this.renew(hostId);
  }

  /** Someone other than the computer said this person no longer has these. */
  lost(hostId: string, workspaceIds: readonly string[]): void {
    const accountId = this.deps.account();
    if (accountId !== undefined) for (const workspaceId of workspaceIds) this.drop({ accountId, hostId, workspaceId });
  }

  async save(scope: RemoteScope, page: SavedPage, names?: SavedNames): Promise<boolean> {
    const cache = this.usable(scope.hostId);
    if (!cache || !this.savesFor(scope.hostId)) return false;
    const { openUntil } = this.hosts.get(scope.hostId) ?? {};
    await cache.store(scope, page, { openUntil, names });
    this.confirmed.get(scope.hostId)?.set(workspaceScopeKey(scope), scope);
    return true;
  }

  /**
   * After a connection: access lost while this device was away was never
   * named to it, so each page is asked about.
   */
  async check(hostId: string, current: (chat: Chat) => Promise<{ scope: RemoteScope } | RemoteCallResult>): Promise<void> {
    const confirmed = this.confirmed.get(hostId);
    for (const scope of await this.scopes(hostId)) {
      if (!confirmed || this.confirmed.get(hostId) !== confirmed) return;
      await this.confirm(scope, current);
    }
  }

  private async confirm(scope: RemoteScope, current: (chat: Chat) => Promise<{ scope: RemoteScope } | RemoteCallResult>): Promise<boolean> {
    const cache = this.usable(scope.hostId), confirmed = this.confirmed.get(scope.hostId), key = workspaceScopeKey(scope);
    if (!cache || !confirmed) return false;
    if (confirmed.has(key)) return true;
    const answer = await current(scope);
    if (this.confirmed.get(scope.hostId) !== confirmed) return false;
    if ("scope" in answer && workspaceScopeKey(answer.scope) === key) {
      await cache.renew(scope, this.hosts.get(scope.hostId)?.openUntil);
      confirmed.set(key, scope);
      return true;
    }
    if ("scope" in answer || LOST.has(answer.reason ?? "")) await cache.purge(scope).catch(() => this.owed.push({ owner: scope }));
    return false;
  }

  /** The saved chats that open without a connection. */
  async list(fits: (scope: RemoteScope) => boolean): Promise<{ scope: RemoteScope; names: SavedNames; savedAt: number }[]> {
    const accountId = this.deps.account(), cache = this.on && this.settled() ? this.deps.cache() : undefined;
    if (accountId === undefined || !cache) return [];
    const chats: { scope: RemoteScope; names: SavedNames; savedAt: number }[] = [];
    for (const { scope, names, savedAt, openUntil } of await cache.named({ accountId })) {
      if (scope.placement !== "remote" || !this.opensFor(scope.hostId) || !fits(scope)) continue;
      // Older versions saved the deadline only with the page.
      if (openUntil !== undefined && !this.hosts.has(scope.hostId)) this.hosts.set(scope.hostId, { prohibited: false, openUntil });
      chats.push({ scope, names, savedAt });
    }
    return chats;
  }

  /** While connected, only a page the host still confirms. `fits`: saved by this pairing, under a grant that still covers it. */
  async read(
    chat: Chat, fits: (scope: RemoteScope) => boolean, connected: boolean,
    current: (chat: Chat) => Promise<{ scope: RemoteScope } | RemoteCallResult>,
  ): Promise<SavedPage | null> {
    for (const scope of await this.scopes(chat.hostId, chat)) {
      if (!fits(scope) || (connected && !await this.confirm(scope, current))) continue;
      const page = await this.usable(chat.hostId)?.read(scope);
      if (page && fits(scope)) return page;
    }
    return null;
  }

  private async renew(hostId: string): Promise<void> {
    try {
      for (const scope of await this.scopes(hostId)) {
        const host = this.hosts.get(hostId);
        if (host && this.confirmed.get(hostId)?.has(workspaceScopeKey(scope))) await this.usable(hostId)?.renew(scope, host.openUntil);
      }
    } catch { /* A page keeps the end it had. */ }
  }

  private async scopes(hostId: string, chat?: Chat): Promise<RemoteScope[]> {
    const accountId = this.deps.account(), cache = this.usable(hostId);
    if (accountId === undefined || !cache) return [];
    const saved = await cache.saved(chat ? { accountId, hostId, workspaceId: chat.workspaceId, chatId: chat.chatId } : { accountId, hostId });
    return saved.filter((scope): scope is RemoteScope => scope.placement === "remote");
  }

  private usable(hostId: string): StoredHistoryCache | undefined {
    return this.opensFor(hostId) && this.settled() ? this.deps.cache() : undefined;
  }

  private drop(owner: HistoryOwner, except?: readonly RemoteScope[]): void {
    this.owed.push({ owner, except });
    this.settled();
  }

  private settled(): boolean {
    try {
      const cache = this.deps.cache();
      while (cache && this.owed.length) {
        cache.clear(this.owed[0]!.owner, this.owed[0]!.except);
        this.owed.shift();
      }
    } catch { /* Tried again before the next read or save. */ }
    return !this.owed.length;
  }
}
