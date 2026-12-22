import { z } from "zod";
import { remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import type { RemoteChatView, RemoteHostView, RemoteWorkspaceView } from "./remote-host-bridge";

const SavedChatsSchema = z.object({ chats: z.array(z.object({
  hostId: z.string(), workspaceId: z.string(), chatId: z.string(), savedAt: z.number(),
  workspace: z.object({ title: z.string().nullable(), branch: z.string(), repository: z.object({ repositoryId: z.string(), name: z.string() }).strict() }).strict(),
  chat: z.object({ title: z.string().nullable(), agentId: z.string().nullable(), updatedAt: z.number() }).strict(),
  github: z.string().nullable(), organizationId: z.string().nullable().optional(),
}).strict()) }).strict();
type SavedChat = z.infer<typeof SavedChatsSchema>["chats"][number];

export interface RemoteWorkspaceListRow extends Pick<RemoteWorkspaceView, "key" | "hostId" | "workspaceId" | "title" | "branch" | "repository" | "access"> {
  pairing: string;
  /** `owner/name`, where the computer's owner named it. */
  github: string | null;
  /** Null: the computer is nobody's but its owner's. Undefined: not known. */
  organizationId?: string | null;
  /** The last work there. 0 for a workspace without a chat. */
  updatedAt: number;
  /** When the computer last confirmed it to this device. */
  seenAt: number;
  /** The chats this device can show without a connection. */
  saved: readonly RemoteChatView[];
}

type Listed = Omit<RemoteWorkspaceListRow, "saved" | "organizationId" | "pairing">;
interface Host { pairing: string; rows?: Listed[]; reading?: Promise<void>; again?: boolean }

const none: readonly RemoteWorkspaceListRow[] = [];

/**
 * The workspaces of every paired computer for the sidebar: as each computer
 * last listed them while this window is open, and after a restart as far as
 * this device keeps chats of them.
 */
export class RemoteWorkspaceRows {
  private readonly listeners = new Set<() => void>();
  private readonly hosts = new Map<string, Host>();
  private saved: SavedChat[] = [];
  private savedReads = 0;
  private rows: readonly RemoteWorkspaceListRow[] | undefined;

  constructor(private readonly deps: {
    hosts(): Iterable<RemoteHostView>;
    connected(hostId: string): boolean;
    list(hostId: string): Promise<RemoteWorkspaceView[]>;
    github(row: RemoteWorkspaceView): Promise<string | null>;
    updatedAt(hostId: string, workspaceId: string): number;
    saved(): Promise<unknown>;
    now(): number;
  }) {}

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    if (this.listeners.size === 1) {
      for (const { hostId } of this.deps.hosts()) void this.refresh(hostId);
      void this.refreshSaved();
    }
    return () => { this.listeners.delete(listener); };
  }

  /** The same array until something in it changes. The newest work is first. */
  view(): readonly RemoteWorkspaceListRow[] {
    return this.rows ??= this.build();
  }

  /** A host's connection, pairing or grant changed. */
  hostsChanged(changed: readonly string[]): void {
    const paired = new Map([...this.deps.hosts()].map(host => [host.hostId, host]));
    for (const [hostId, { pairing }] of this.hosts) if (paired.get(hostId)?.pairing !== pairing) this.hosts.delete(hostId);
    this.show();
    if (!this.listeners.size) return;
    for (const hostId of changed) void this.refresh(hostId);
    void this.refreshSaved();
  }

  /** The host said who may see these changed. */
  access(hostId: string, removed: readonly string[]): void {
    const host = this.hosts.get(hostId);
    if (host?.rows) host.rows = host.rows.filter(row => !removed.includes(row.workspaceId));
    this.show();
    if (!this.listeners.size) return;
    void this.refresh(hostId);
    void this.refreshSaved();
  }

  /** Someone works there now. */
  worked(hostId: string, workspaceId: string): void {
    const rows = this.hosts.get(hostId)?.rows;
    if (!rows) return;
    if (!rows.some(row => row.workspaceId === workspaceId)) return void this.refresh(hostId);
    const now = this.deps.now();
    this.hosts.get(hostId)!.rows = rows.map(row => row.workspaceId === workspaceId ? { ...row, updatedAt: now } : row);
    this.show();
  }

  refresh(hostId: string): Promise<void> {
    if (!this.listeners.size || !this.deps.connected(hostId)) return Promise.resolve();
    const host = this.of(hostId);
    if (!host) return Promise.resolve();
    if (host.reading) {
      host.again = true;
      return host.reading;
    }
    host.again = false;
    return host.reading = this.read(hostId, host).catch(() => {}).finally(() => {
      host.reading = undefined;
      if (host.again && this.hosts.get(hostId) === host) return this.refresh(hostId);
    });
  }

  async refreshSaved(): Promise<void> {
    const turn = ++this.savedReads;
    const read = SavedChatsSchema.safeParse(await this.deps.saved().catch(() => null));
    if (turn !== this.savedReads) return;
    this.saved = read.success ? read.data.chats : [];
    this.show();
  }

  private async read(hostId: string, host: Host): Promise<void> {
    const listed = await this.deps.list(hostId);
    const known = new Map(host.rows?.map(row => [row.repository.repositoryId, row.github]));
    const asked = new Map<string, Promise<string | null>>();
    for (const row of listed) {
      const { repositoryId } = row.repository;
      if (!asked.has(repositoryId)) asked.set(repositoryId, this.deps.github(row).catch(() => known.get(repositoryId) ?? null));
    }
    const seenAt = this.deps.now();
    const rows = await Promise.all(listed.map(async ({ key, workspaceId, title, branch, repository, access }) => ({
      key, hostId, workspaceId, title, branch, repository, ...(access && { access }), seenAt, github: await asked.get(repository.repositoryId)!,
      updatedAt: Math.max(this.deps.updatedAt(hostId, workspaceId), host.rows?.find(row => row.key === key)?.updatedAt ?? 0),
    })));
    if (this.hosts.get(hostId) !== host || !this.deps.connected(hostId)) return;
    host.rows = rows;
    this.show();
  }

  private of(hostId: string): Host | undefined {
    const known = this.hosts.get(hostId);
    if (known) return known;
    const pairing = [...this.deps.hosts()].find(host => host.hostId === hostId)?.pairing;
    if (pairing === undefined) return;
    const host: Host = { pairing };
    this.hosts.set(hostId, host);
    return host;
  }

  private show(): void {
    this.rows = undefined;
    for (const listener of [...this.listeners]) listener();
  }

  private build(): readonly RemoteWorkspaceListRow[] {
    const rows: RemoteWorkspaceListRow[] = [];
    for (const { hostId, pairing, organizationId, expired, carrier } of this.deps.hosts()) {
      if (expired || carrier === "local") continue;
      const saved = this.saved.filter(chat => chat.hostId === hostId);
      const chatsOf = (workspaceId: string) => saved.filter(chat => chat.workspaceId === workspaceId)
        .map(({ chatId, chat }) => ({ key: remoteScopedId({ hostId, workspaceId }, chatId), chatId, ...chat })).sort((a, b) => b.updatedAt - a.updatedAt);
      const listed = this.hosts.get(hostId)?.rows;
      if (listed) {
        for (const row of listed) rows.push({ ...row, pairing, organizationId, saved: chatsOf(row.workspaceId) });
        continue;
      }
      for (const workspaceId of new Set(saved.map(chat => chat.workspaceId))) {
        const { workspace, github, organizationId: before } = saved.find(chat => chat.workspaceId === workspaceId)!, chats = chatsOf(workspaceId);
        rows.push({
          key: remoteWorkspaceKey({ hostId, workspaceId }), hostId, workspaceId, pairing, ...workspace, github,
          organizationId: organizationId === undefined ? before : organizationId, updatedAt: chats[0]!.updatedAt, saved: chats,
          seenAt: Math.max(...saved.filter(chat => chat.workspaceId === workspaceId).map(chat => chat.savedAt)),
        });
      }
    }
    return rows.length ? rows.sort((a, b) => b.updatedAt - a.updatedAt) : none;
  }
}
