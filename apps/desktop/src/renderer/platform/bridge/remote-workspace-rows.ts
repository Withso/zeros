import { z } from "zod";
import { remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import type { RemoteChatView, RemoteHostView, RemoteWorkspaceView } from "./remote-host-bridge";

const SavedChatsSchema = z.object({ chats: z.array(z.object({
  hostId: z.string(), workspaceId: z.string(), chatId: z.string(), savedAt: z.number(),
  workspace: z.object({ title: z.string().nullable(), branch: z.string(), repository: z.object({ repositoryId: z.string(), name: z.string() }).strict() }).strict(),
  chat: z.object({ title: z.string().nullable(), agentId: z.string().nullable(), updatedAt: z.number() }).strict(),
  github: z.string().nullable(), organizationId: z.string().nullable().optional(),
}).strict()) }).strict();
/** As main keeps them: `name` is what the sidebar showed. */
const NamedWorkspaceSchema = z.object({
  workspaceId: z.string(), name: z.string(), repository: z.object({ repositoryId: z.string(), name: z.string() }).strict(), github: z.string().nullable(),
  projectId: z.string().nullable().optional(), updatedAt: z.number(),
}).strict();
export type NamedWorkspace = z.infer<typeof NamedWorkspaceSchema>;
const NamedHostsSchema = z.object({ hosts: z.array(z.object({
  hostId: z.string(), organizationId: z.string().nullable().optional(), savedAt: z.number(), workspaces: z.array(NamedWorkspaceSchema),
}).strict()) }).strict();
type NamedHost = z.infer<typeof NamedHostsSchema>["hosts"][number] & { pairing: string | undefined };
/** The most main keeps of one computer. */
const NAMED_LIMIT = 200;
const NAME_LENGTH = 512;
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

/** What a computer says of a repository through any workspace of it. */
export type RemoteRepositorySource = Pick<NamedWorkspace, "github" | "projectId">;
type Listed = Omit<RemoteWorkspaceListRow, "saved" | "organizationId" | "pairing"> & RemoteRepositorySource;
interface Host { pairing: string; rows?: Listed[]; reading?: Promise<void>; again?: boolean }

const none: readonly RemoteWorkspaceListRow[] = [];

const nameOf = ({ workspaceId, title, branch, repository, github, projectId, updatedAt }: Listed): NamedWorkspace =>
  ({ workspaceId, name: (title || branch).slice(0, NAME_LENGTH), repository, github, ...(projectId !== undefined && { projectId }), updatedAt });

/**
 * The workspaces of every paired computer for the sidebar: as each computer
 * last listed them while this window is open, and after a restart by the names
 * this device kept. Past a computer's limit only those names are left, and only
 * while Zeros confirms this person there.
 */
export class RemoteWorkspaceRows {
  private readonly listeners = new Set<() => void>();
  private readonly hosts = new Map<string, Host>();
  private saved: SavedChat[] = [];
  private named = new Map<string, NamedHost>();
  private savedReads = 0;
  private savedRead = false;
  private rows: readonly RemoteWorkspaceListRow[] | undefined;

  constructor(private readonly deps: {
    hosts(): Iterable<RemoteHostView>;
    connected(hostId: string): boolean;
    list(hostId: string): Promise<RemoteWorkspaceView[]>;
    source(row: RemoteWorkspaceView): Promise<RemoteRepositorySource>;
    updatedAt(hostId: string, workspaceId: string): number;
    saved(): Promise<unknown>;
    names(): Promise<unknown>;
    keep(hostId: string, workspaces: NamedWorkspace[]): void;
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

  /** Whether the computer ever listed its workspaces to this device. Undefined until what is saved here was read. */
  gaveList(hostId: string): boolean | undefined {
    return !!this.hosts.get(hostId)?.rows || !!this.namedOf(hostId) || (this.savedRead ? false : undefined);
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
    const named = this.named.get(hostId);
    if (named) named.workspaces = named.workspaces.filter(row => !removed.includes(row.workspaceId));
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
    const now = this.deps.now(), newest = rows.reduce((a, b) => b.updatedAt > a.updatedAt ? b : a);
    this.hosts.get(hostId)!.rows = rows.map(row => row.workspaceId === workspaceId ? { ...row, updatedAt: now } : row);
    if (newest.workspaceId !== workspaceId) this.keep(hostId);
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
    const [chats, names] = await Promise.all([this.deps.saved(), this.deps.names()].map(read => read.catch(() => null)));
    if (turn !== this.savedReads) return;
    this.savedRead = true;
    this.saved = SavedChatsSchema.safeParse(chats).data?.chats ?? [];
    const pairings = new Map([...this.deps.hosts()].map(host => [host.hostId, host.pairing]));
    this.named = new Map(NamedHostsSchema.safeParse(names).data?.hosts.map(host => [host.hostId, { ...host, pairing: pairings.get(host.hostId) }]));
    this.show();
  }

  private async read(hostId: string, host: Host): Promise<void> {
    const listed = await this.deps.list(hostId);
    const before = new Map<string, { updatedAt: number }>((host.rows ?? this.namedOf(hostId)?.workspaces)?.map(row => [row.workspaceId, row]));
    const known = new Map((host.rows ?? this.namedOf(hostId)?.workspaces)?.map(({ repository, github, projectId }) => [repository.repositoryId, { github, projectId }]));
    const asked = new Map<string, Promise<RemoteRepositorySource>>();
    for (const row of listed) {
      const { repositoryId } = row.repository;
      if (!asked.has(repositoryId)) asked.set(repositoryId, this.deps.source(row).catch(() => known.get(repositoryId) ?? { github: null }));
    }
    const seenAt = this.deps.now();
    const rows = await Promise.all(listed.map(async ({ key, workspaceId, title, branch, repository, access }) => ({
      key, hostId, workspaceId, title, branch, repository, ...(access && { access }), seenAt, ...await asked.get(repository.repositoryId)!,
      updatedAt: Math.max(this.deps.updatedAt(hostId, workspaceId), before.get(workspaceId)?.updatedAt ?? 0),
    })));
    if (this.hosts.get(hostId) !== host || !this.deps.connected(hostId)) return;
    host.rows = rows;
    this.keep(hostId);
    this.show();
  }

  private keep(hostId: string): void {
    const rows = this.hosts.get(hostId)?.rows;
    if (rows) this.deps.keep(hostId, [...rows].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, NAMED_LIMIT).map(nameOf));
  }

  private namedOf(hostId: string): NamedHost | undefined {
    const named = this.named.get(hostId);
    return named && [...this.deps.hosts()].some(host => host.hostId === hostId && host.pairing === named.pairing) ? named : undefined;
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
    for (const { hostId, pairing, organizationId, expired, unconfirmed, carrier } of this.deps.hosts()) {
      if (carrier === "local" || unconfirmed) continue;
      const listed = this.hosts.get(hostId)?.rows, named = this.namedOf(hostId);
      const nameOnly = ({ workspaceId, name, repository, github, updatedAt }: NamedWorkspace, seenAt: number): RemoteWorkspaceListRow => ({
        key: remoteWorkspaceKey({ hostId, workspaceId }), hostId, workspaceId, pairing, title: name, branch: "", repository, github, updatedAt, seenAt, saved: [],
        organizationId: organizationId === undefined ? named?.organizationId : organizationId,
      });
      if (expired) {
        rows.push(...listed?.map(row => nameOnly(nameOf(row), row.seenAt)) ?? named?.workspaces.map(row => nameOnly(row, named.savedAt)) ?? []);
        continue;
      }
      const saved = this.saved.filter(chat => chat.hostId === hostId);
      const chatsOf = (workspaceId: string) => saved.filter(chat => chat.workspaceId === workspaceId)
        .map(({ chatId, chat }) => ({ key: remoteScopedId({ hostId, workspaceId }, chatId), chatId, ...chat })).sort((a, b) => b.updatedAt - a.updatedAt);
      if (listed) {
        for (const row of listed) rows.push({ ...row, pairing, organizationId, saved: chatsOf(row.workspaceId) });
        continue;
      }
      for (const row of named?.workspaces ?? []) {
        const chats = chatsOf(row.workspaceId), branch = saved.find(chat => chat.workspaceId === row.workspaceId)?.workspace.branch ?? "";
        rows.push({ ...nameOnly(row, named!.savedAt), branch, saved: chats, updatedAt: Math.max(row.updatedAt, chats[0]?.updatedAt ?? 0) });
      }
      const shown = new Set(named?.workspaces.map(row => row.workspaceId));
      for (const workspaceId of new Set(saved.map(chat => chat.workspaceId))) {
        if (shown.has(workspaceId)) continue;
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
