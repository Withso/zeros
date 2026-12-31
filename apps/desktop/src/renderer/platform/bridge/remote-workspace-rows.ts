import { z } from "zod";
import { remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import type { RemoteChatView, RemoteHostView, RemoteWorkspaceListing, RemoteWorkspaceView } from "./remote-host-bridge";

const SavedChatsSchema = z.object({ chats: z.array(z.object({
  hostId: z.string(), workspaceId: z.string(), chatId: z.string(), savedAt: z.number(),
  workspace: z.object({ title: z.string().nullable(), branch: z.string(), repository: z.object({ repositoryId: z.string(), name: z.string() }).strict() }).strict(),
  chat: z.object({ title: z.string().nullable(), agentId: z.string().nullable(), updatedAt: z.number() }).strict(),
  github: z.string().nullable(), organizationId: z.string().nullable().optional(),
}).strict()) }).strict();
/** As main keeps them: `name` is what the sidebar showed. */
const NamedWorkspaceSchema = z.object({
  workspaceId: z.string(), name: z.string(), repository: z.object({ repositoryId: z.string(), name: z.string() }).strict(), github: z.string().nullable(),
  projectId: z.string().nullable().optional(), status: z.string().optional(), updatedAt: z.number(), archivedAt: z.number().optional(),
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
  /** Where the work there stands, as the computer last said. */
  status?: string;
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
type Listed = Omit<RemoteWorkspaceListRow, "saved" | "organizationId" | "pairing"> & RemoteRepositorySource & { mayArchive?: boolean };
type Archived = Listed & { archivedAt: number };
/** One that this person may restore. */
export type RemoteArchivedRow = Pick<RemoteWorkspaceListRow, "key" | "hostId" | "workspaceId" | "title" | "branch" | "repository" | "access" | "pairing" | "github" | "organizationId" | "updatedAt"> & { archivedAt: number };
/** `asked`: what it offers, on this connection. A name that moves reads the rows again, not that. */
interface Host {
  pairing: string; offers?: ReadonlySet<string>; archiveDetails?: boolean; runsCommands?: boolean; asked?: boolean; rows?: Listed[]; archived?: Archived[]; reading?: Promise<void>; again?: boolean;
  /** A message can precede the first list that includes its workspace, or arrive while that list is being read. */
  pendingWork: Map<string, number>;
  /** Something was taken since this read began: it may still say what was before. */
  outdated?: boolean;
}

const none: readonly RemoteWorkspaceListRow[] = [];
const noneArchived: readonly RemoteArchivedRow[] = [];

const nameOf = ({ workspaceId, title, branch, repository, github, projectId, status, updatedAt, archivedAt }: Listed & { archivedAt?: number }): NamedWorkspace =>
  ({ workspaceId, name: (title || branch).slice(0, NAME_LENGTH), repository, github, ...(projectId !== undefined && { projectId }), ...(status && { status: status.slice(0, NAME_LENGTH) }), updatedAt, ...(archivedAt !== undefined && { archivedAt }) });

const liveNames = (named: NamedHost | undefined) => named?.workspaces.filter(row => row.archivedAt === undefined) ?? [];

/**
 * The workspaces of every paired computer for the sidebar: as each computer
 * last listed them while this window is open, and after a restart by the names
 * this device kept. Past a computer's limit only those names are left, and only
 * while Zeros confirms this person there.
 */
export class RemoteWorkspaceRows {
  private readonly listeners = new Set<() => void>();
  private readonly hosts = new Map<string, Host>();
  /** Archived from the click on, by key. What the computer says meanwhile may still be, or no longer be, what was before. */
  private readonly leavingNow = new Map<string, Archived>();
  private saved: SavedChat[] = [];
  private named = new Map<string, NamedHost>();
  private savedReads = 0;
  private rows: readonly RemoteWorkspaceListRow[] | undefined;
  private archivedRows: readonly RemoteArchivedRow[] | undefined;

  constructor(private readonly deps: {
    hosts(): Iterable<RemoteHostView>;
    connected(hostId: string): boolean;
    /** `archived`: those too. Only asked of a computer that can archive. */
    list(hostId: string, archived: boolean): Promise<RemoteWorkspaceListing>;
    /** The operations it announces. */
    offers(hostId: string): Promise<{ operations: ReadonlySet<string>; archiveDetails: boolean; runsCommands: boolean }>;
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

  /** The archived ones that this person may restore, the last one first. The same array until something in it changes. */
  archived(): readonly RemoteArchivedRow[] {
    return this.archivedRows ??= this.buildArchived();
  }

  /** A host's connection, pairing or grant changed. */
  hostsChanged(changed: readonly string[]): void {
    const paired = new Map([...this.deps.hosts()].map(host => [host.hostId, host]));
    for (const [hostId, { pairing }] of this.hosts) if (paired.get(hostId)?.pairing !== pairing) {
      this.hosts.delete(hostId);
      for (const [key, row] of this.leavingNow) if (row.hostId === hostId) this.leavingNow.delete(key);
    }
    this.show();
    if (!this.listeners.size) return;
    for (const hostId of changed) {
      const host = this.hosts.get(hostId);
      if (host) {
        host.asked = false;
        delete host.archiveDetails;
      }
      void this.refresh(hostId);
    }
    void this.refreshSaved();
  }

  /** The host said who may see these changed. */
  access(hostId: string, removed: readonly string[]): void {
    const host = this.hosts.get(hostId);
    for (const id of removed) host?.pendingWork.delete(id);
    if (host?.rows) host.rows = host.rows.filter(row => !removed.includes(row.workspaceId));
    if (host?.archived) host.archived = host.archived.filter(row => !removed.includes(row.workspaceId));
    const named = this.named.get(hostId);
    if (named) named.workspaces = named.workspaces.filter(row => !removed.includes(row.workspaceId));
    this.show();
    if (!this.listeners.size) return;
    void this.refresh(hostId);
    void this.refreshSaved();
  }

  /** The repository of a workspace whose computer offers this, as it said when it was last connected here. */
  offered(hostId: string, workspaceId: string, operation: string): string | null {
    const host = this.hosts.get(hostId);
    if (!host?.offers?.has(operation)) return null;
    const row = operation === "workspace.restore" ? host.archived?.find(row => row.workspaceId === workspaceId)
      : host.rows?.find(row => row.workspaceId === workspaceId && (operation !== "workspace.archive" || row.mayArchive));
    return row?.repository.repositoryId ?? null;
  }

  /** Known for this connection only. A caller without a current catalogue must check again. */
  archiveDetails(hostId: string): boolean | undefined {
    const host = this.hosts.get(hostId);
    return host?.asked ? host.archiveDetails : undefined;
  }

  /** Its terminals can start with a command. */
  runsCommands(hostId: string): boolean {
    return this.hosts.get(hostId)?.runsCommands === true;
  }

  /** The computer took this name. */
  renamed(hostId: string, workspaceId: string, title: string): void {
    this.took(hostId, workspaceId, { title });
  }

  /** The computer took what somebody said of a workspace. */
  took(hostId: string, workspaceId: string, said: { title: string } | { status: string }): void {
    const host = this.hosts.get(hostId);
    if (!host?.rows) return;
    host.rows = host.rows.map(row => row.workspaceId === workspaceId ? { ...row, ...said } : row);
    this.changed(hostId, host);
  }

  /** From the click on it shows as archived. What it returns says when it was, or null: it stays where it is. */
  leaving(hostId: string, workspaceId: string): (archivedAt: number | null) => void {
    const row = this.hosts.get(hostId)?.rows?.find(row => row.workspaceId === workspaceId);
    if (!row) return () => {};
    this.leavingNow.set(row.key, { ...row, archivedAt: this.deps.now() });
    this.show();
    return archivedAt => {
      const now = this.leavingNow.get(row.key), host = this.hosts.get(hostId);
      if (!now) return;
      this.leavingNow.delete(row.key);
      if (archivedAt === null || !host) return this.show();
      host.rows = host.rows?.filter(row => row.workspaceId !== workspaceId);
      host.archived = [{ ...now, archivedAt }, ...host.archived?.filter(row => row.workspaceId !== workspaceId) ?? []];
      this.changed(hostId, host);
    };
  }

  /** The computer brought it back. */
  restored(hostId: string, workspaceId: string, branch: string): void {
    const host = this.hosts.get(hostId), row = host?.archived?.find(row => row.workspaceId === workspaceId);
    if (!host) return;
    // This device hadn't heard yet that it was archived.
    if (!row) return void this.refresh(hostId);
    const { archivedAt: _archivedAt, ...before } = row;
    host.archived = host.archived!.filter(row => row.workspaceId !== workspaceId);
    host.rows = [...host.rows?.filter(row => row.workspaceId !== workspaceId) ?? [], { ...before, branch, mayArchive: true, updatedAt: this.deps.now() }];
    this.changed(hostId, host);
  }

  private changed(hostId: string, host: Host): void {
    if (host.reading) host.again = host.outdated = true;
    this.keep(hostId);
    this.show();
  }

  worked(hostId: string, workspaceId: string): void {
    const host = this.of(hostId);
    if (!host) return;
    const { rows = [], pendingWork } = host, now = this.deps.now();
    const listed = rows.some(row => row.workspaceId === workspaceId);
    if (!listed || host.reading) {
      pendingWork.delete(workspaceId);
      pendingWork.set(workspaceId, now);
      if (pendingWork.size > NAMED_LIMIT) pendingWork.delete(pendingWork.keys().next().value!);
    }
    if (!listed) return void this.refresh(hostId);
    const newest = rows.reduce((a, b) => b.updatedAt > a.updatedAt ? b : a);
    host.rows = rows.map(row => row.workspaceId === workspaceId ? { ...row, updatedAt: now } : row);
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
    host.again = host.outdated = false;
    return host.reading = this.read(hostId, host).catch(() => {}).finally(() => {
      host.reading = undefined;
      if (host.again && this.hosts.get(hostId) === host) return this.refresh(hostId);
    });
  }

  async refreshSaved(): Promise<void> {
    const turn = ++this.savedReads;
    const [chats, names] = await Promise.all([this.deps.saved(), this.deps.names()].map(read => read.catch(() => null)));
    if (turn !== this.savedReads) return;
    this.saved = SavedChatsSchema.safeParse(chats).data?.chats ?? [];
    const pairings = new Map([...this.deps.hosts()].map(host => [host.hostId, host.pairing]));
    this.named = new Map(NamedHostsSchema.safeParse(names).data?.hosts.map(host => [host.hostId, { ...host, pairing: pairings.get(host.hostId) }]));
    this.show();
  }

  private async read(hostId: string, host: Host): Promise<void> {
    // Kept by itself: its list may fail where this came, and it is asked only once.
    const archives = () => !!host.offers?.has("workspace.archive"), archived = !!host.asked && archives();
    const offering = host.asked ? undefined : this.deps.offers(hostId).then(({ operations, archiveDetails, runsCommands }) => {
      host.offers = operations;
      Object.assign(host, { archiveDetails, runsCommands });
    }, () => { host.asked = false; });
    host.asked = true;
    const [{ workspaces: listed, archived: away }] = await Promise.all([this.deps.list(hostId, archived), offering]);
    // Its rows show at once. That it also has archived ones is known only now.
    if (!archived && archives()) host.again = true;
    const last = host.rows ? [...host.archived ?? [], ...host.rows] : this.namedOf(hostId)?.workspaces ?? [];
    const before = new Map<string, { updatedAt: number; mayArchive?: boolean }>(last.map(row => [row.workspaceId, row]));
    const known = new Map(last.map(({ repository, github, projectId }) => [repository.repositoryId, { github, projectId }]));
    const asked = new Map<string, Promise<RemoteRepositorySource>>();
    for (const row of listed) {
      const { repositoryId } = row.repository;
      if (!asked.has(repositoryId)) asked.set(repositoryId, this.deps.source(row).catch(() => known.get(repositoryId) ?? { github: null }));
    }
    const seenAt = this.deps.now();
    const rows = await Promise.all(listed.map(async ({ key, workspaceId, title, branch, status, repository, access, mayArchive = before.get(workspaceId)?.mayArchive }) => ({
      key, hostId, workspaceId, title, branch, status, repository, ...(access && { access }), ...(mayArchive && { mayArchive }), seenAt, ...await asked.get(repository.repositoryId)!,
      updatedAt: Math.max(this.deps.updatedAt(hostId, workspaceId), before.get(workspaceId)?.updatedAt ?? 0),
    })));
    // Nothing can be read of an archived one, so its repository is known by the others in it.
    const gone = away && await Promise.all(away.filter(row => row.mayRestore).map(async ({ workspaceId, title, branch, repository, access, archivedAt }) => ({
      key: remoteWorkspaceKey({ hostId, workspaceId }), hostId, workspaceId, title, branch, repository, ...(access && { access }), seenAt, archivedAt,
      ...await asked.get(repository.repositoryId) ?? known.get(repository.repositoryId) ?? { github: null }, updatedAt: before.get(workspaceId)?.updatedAt ?? 0,
    })));
    if (host.outdated || this.hosts.get(hostId) !== host || !this.deps.connected(hostId)) return;
    for (const row of rows) {
      row.updatedAt = Math.max(row.updatedAt, host.pendingWork.get(row.workspaceId) ?? 0);
      host.pendingWork.delete(row.workspaceId);
    }
    host.rows = rows;
    if (gone) host.archived = gone;
    else if (!archives()) host.archived = undefined;
    this.keep(hostId);
    this.show();
  }

  private keep(hostId: string): void {
    const host = this.hosts.get(hostId);
    if (host?.rows) this.deps.keep(hostId, [...[...host.rows].sort((a, b) => b.updatedAt - a.updatedAt), ...host.archived ?? []].slice(0, NAMED_LIMIT).map(nameOf));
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
    const host: Host = { pairing, pendingWork: new Map() };
    this.hosts.set(hostId, host);
    return host;
  }

  private show(): void {
    this.rows = this.archivedRows = undefined;
    for (const listener of [...this.listeners]) listener();
  }

  private build(): readonly RemoteWorkspaceListRow[] {
    const rows: RemoteWorkspaceListRow[] = [];
    for (const { hostId, pairing, organizationId, expired, unconfirmed } of this.deps.hosts()) {
      if (unconfirmed) continue;
      const listed = this.hosts.get(hostId)?.rows, named = this.namedOf(hostId);
      const nameOnly = ({ workspaceId, name, repository, github, updatedAt }: NamedWorkspace, seenAt: number): RemoteWorkspaceListRow => ({
        key: remoteWorkspaceKey({ hostId, workspaceId }), hostId, workspaceId, pairing, title: name, branch: "", repository, github, updatedAt, seenAt, saved: [],
        organizationId: organizationId === undefined ? named?.organizationId : organizationId,
      });
      if (expired) {
        rows.push(...listed?.map(row => nameOnly(nameOf(row), row.seenAt)) ?? liveNames(named).map(row => nameOnly(row, named!.savedAt)));
        continue;
      }
      const saved = this.saved.filter(chat => chat.hostId === hostId);
      const chatsOf = (workspaceId: string) => saved.filter(chat => chat.workspaceId === workspaceId)
        .map(({ chatId, chat }) => ({ key: remoteScopedId({ hostId, workspaceId }, chatId), chatId, ...chat })).sort((a, b) => b.updatedAt - a.updatedAt);
      if (listed) {
        for (const row of listed) if (!this.leavingNow.has(row.key)) rows.push({ ...row, pairing, organizationId, saved: chatsOf(row.workspaceId) });
        continue;
      }
      for (const row of liveNames(named)) {
        const chats = chatsOf(row.workspaceId), branch = saved.find(chat => chat.workspaceId === row.workspaceId)?.workspace.branch ?? "";
        rows.push({ ...nameOnly(row, named!.savedAt), branch, ...(row.status && { status: row.status }), saved: chats, updatedAt: Math.max(row.updatedAt, chats[0]?.updatedAt ?? 0) });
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

  private buildArchived(): readonly RemoteArchivedRow[] {
    const rows: RemoteArchivedRow[] = [];
    for (const { hostId, pairing, organizationId, unconfirmed } of this.deps.hosts()) {
      if (unconfirmed) continue;
      const host = this.hosts.get(hostId), named = this.namedOf(hostId);
      const leaving = [...this.leavingNow.values()].filter(row => row.hostId === hostId);
      if (host?.rows) for (const row of [...leaving, ...host.archived?.filter(row => !this.leavingNow.has(row.key)) ?? []]) rows.push({ ...row, pairing, organizationId });
      else for (const { workspaceId, name, repository, github, updatedAt, archivedAt } of named?.workspaces ?? []) if (archivedAt !== undefined)
        rows.push({ key: remoteWorkspaceKey({ hostId, workspaceId }), hostId, workspaceId, pairing, title: name, branch: "", repository, github, updatedAt, archivedAt,
          organizationId: organizationId === undefined ? named!.organizationId : organizationId });
    }
    return rows.length ? rows.sort((a, b) => b.archivedAt - a.archivedAt) : noneArchived;
  }
}
