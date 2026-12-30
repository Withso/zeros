import { z } from "zod";
import type { AgentMessage } from "@zeros/protocol/agent-messages";
import { answersRemoteSearch, RemoteMessageSearchParamsSchema, remoteTranscriptPrefix, type RemoteMessageSearchResult } from "@zeros/protocol/remote-agents";
import { parseContextAttachmentPath } from "@zeros/protocol/attachment-policy";
import { fileMediaType } from "@zeros/protocol/file-media";
import { LOCAL_WORKSPACE_STATUSES } from "@zeros/protocol/local-orchestration";
import { parseRemoteScopedId, remoteScopedId, remoteWorkspaceKey, type RemoteWorkspaceTarget } from "@zeros/protocol/remote-host";
import { AttachmentIdSchema } from "../../../../shared/remote-attachment-contract";
import { base64Bytes, type checkoutReadResults, MAX_TRANSFER_BYTES } from "../../../../shared/remote-checkout-contract";
import { RemoteRefusedError, remoteTooLargeError, remoteUnavailableError, remoteUnsupportedError } from "./remote-unavailable";
import type { RemoteWireRecord } from "./remote-router";
import { olderStoredMessages, storesHistory, type RemoteChatWindow } from "./remote-stored-history";
import { olderMessages } from "./remote-transcripts";
import { blobBase64 } from "../../shared/lib/blob-base64";

/** What the shared panels ask a workspace runtime, answered with what a host offers. A request only partly answerable is refused as a whole. */

export interface PanelHost {
  /** Agent named in this host's workspace snapshot, if available. */
  chatAgentId?(chatId: string): string | null | undefined;
  target: RemoteWorkspaceTarget;
  /** Rejects with the host's refusal, or once access changed. */
  read<T>(operation: string, params?: Record<string, unknown>): Promise<T>;
  bindingGeneration(): Promise<number>;
  /** The host serves this revision of an operation, whose params an older one would ignore or refuse. */
  supports(operation: string, revision: number): Promise<boolean>;
  /** The names this window knows the host's shells by. */
  terminals(terminalIds: string[]): Promise<{ sessionId: string; exited?: true }[]>;
  /** The newest messages of a chat, as this window follows it. */
  latest(chatId: string): Promise<RemoteChatWindow>;
  /** The same messages, each with the files it came with. */
  withFiles(messages: AgentMessage[]): Promise<AgentMessage[]>;
  /** A file that this window sent there itself, so it isn't read back over the line. */
  sentFile(attachmentId: string): Blob | undefined;
  /** A part of one that still waits on this device, maybe since before the app's start. Null: it has none here. */
  keptFile(attachmentId: string, offset: number, maxBytes: number): Promise<{ base64: string; size: number } | null>;
}

type BranchTarget = z.infer<(typeof checkoutReadResults)["git.target"]>;
/** What the workspace merges into, and its branch's own name on GitHub. Null on a computer that doesn't say; one from before own names has no `published`,
 * and a somewhat newer one no `tracking`. */
export async function branchTarget(host: PanelHost, asked: { tracking?: true } = {}): Promise<BranchTarget | null> {
  if (!await host.supports("git.target", 1)) return null;
  const [named, tracked] = await Promise.all([host.supports("git.target", 2), !!asked.tracking && host.supports("git.target", 3)]);
  return host.read("git.target", { ...(named && { published: true }), ...(tracked && { tracking: true }) });
}

const PAGE = 200;
/** The most a Local engine answers with at once. */
const MESSAGE_LIMIT = 1_000;
const FILE_LIMIT = 20_000;
/** Pages asked for at once. */
const PAGES = 4;

const id = z.string();
const flag = z.boolean().optional();
const cap = z.int().positive().optional();
const workspace = { workspaceId: id };
const PANEL_PARAMS = {
  "workspace.get": z.strictObject(workspace),
  "file.tree": z.strictObject({ ...workspace, limit: cap, includeDesignDirectories: flag, includeIgnored: z.literal(false).optional() }),
  "file.ignored": z.strictObject({ ...workspace, dir: z.string().optional() }),
  "file.read": z.strictObject({ ...workspace, path: z.string().min(1), includeVideo: flag, streamMedia: flag }),
  "git.status": z.strictObject({
    ...workspace, paths: z.array(z.string()).optional(), includeTracking: flag, includeSummary: flag, includeFirstPush: flag, checkFirstPushLocally: flag,
  }),
  "git.changeCounts": z.strictObject(workspace),
  "git.changeLineCounts": z.strictObject(workspace),
  "git.hasChanges": z.strictObject(workspace),
  "git.remoteBranches": z.strictObject(workspace),
  "git.diff": z.strictObject({
    ...workspace, filePath: z.string().optional(), oldFilePath: z.string().optional(), mode: z.literal("worktree-vs-head").optional(), against: z.literal("HEAD").optional(),
    base: z.undefined().optional(), head: z.undefined().optional(), rawPatch: flag, patchOnly: flag, fullContext: flag, summaryLimit: z.int().nonnegative().optional(),
  }).refine(params => params.mode !== undefined || params.against !== undefined),
  "messages.window": z.strictObject({ chatId: id, limit: cap }),
  "messages.windowOlder": z.strictObject({ chatId: id, limit: cap, beforeMsgId: z.string().min(1) }),
  "messages.search": z.strictObject({ folder: id, query: z.string(), limit: cap }),
} as const;
type PanelOperation = keyof typeof PANEL_PARAMS;
type Params<O extends PanelOperation> = z.infer<(typeof PANEL_PARAMS)[O]>;

/** Undefined when it asks for more than a host answers. */
export function remotePanelRequest(message: RemoteWireRecord): ((host: PanelHost) => Promise<RemoteWireRecord>) | undefined {
  const { type, op } = message;
  if (type === "PTY_LIST") return host => terminals(host);
  if (type !== "WORKSPACE_REQUEST" || typeof op !== "string" || !Object.hasOwn(PANEL_PARAMS, op)) return undefined;
  const params = PANEL_PARAMS[op as PanelOperation].safeParse(message.params);
  if (!params.success) return undefined;
  const answer = PANEL_ANSWERS[op as PanelOperation] as (host: PanelHost, params: unknown) => Promise<unknown>;
  return async host => ({ type: "WORKSPACE_RESPONSE", op, result: await answer(host, params.data) });
}

const PANEL_ANSWERS: { [O in PanelOperation]: (host: PanelHost, params: Params<O>) => Promise<unknown> } = {
  "workspace.get": async host => remoteWorkspaceRow(host.target, await host.read<RemoteRow>("workspace.get")),
  "file.tree": (host, { limit }) => listedFiles(host, Math.min(limit ?? FILE_LIMIT, FILE_LIMIT)),
  // A host never names what the repository ignores.
  "file.ignored": async () => ({ entries: [] }),
  "file.read": (host, { path, includeVideo }) => readFile(host, path, includeVideo === true),
  "git.status": async (host, { paths, includeTracking }) => {
    // How far it and GitHub are apart is beside the files, and never keeps them back.
    const [files, target] = await Promise.all([status(host, paths), includeTracking === false ? null : branchTarget(host, { tracking: true }).catch(() => null)]);
    return { ...files, ahead: target?.tracking?.ahead ?? null, behind: target?.tracking?.behind ?? null };
  },
  "git.changeCounts": host => host.read("git.changeCounts"),
  "git.changeLineCounts": host => host.read("git.changeLineCounts"),
  // Anything its target doesn't have, as on this Mac: what isn't committed yet, and what is.
  "git.hasChanges": async host => ({ hasChanges: (await host.read<{ changed: boolean }>("git.hasChanges")).changed || await hasOwnWork(host) }),
  // Not the workspace's own published branch either, which is there once somebody fetched: nothing merges into itself.
  "git.remoteBranches": async host => {
    const [{ names }, target] = await Promise.all([host.read<{ names: string[] }>("git.remoteBranches"), branchTarget(host)]);
    const hidden = ["HEAD", `zeros/${host.target.workspaceId}`, target?.published];
    return { branches: names.filter(name => name.startsWith("origin/")).map(name => name.slice("origin/".length)).filter(name => !hidden.includes(name)).map(name => ({ name })) };
  },
  "git.diff": (host, { filePath }) => diff(host, filePath),
  "messages.window": async (host, { chatId }) => {
    const { messages, opening } = await host.latest(chatIn(host, chatId));
    return { messages: messages.map(keptRow), ...(opening && { turnOpening: keptRow(opening) }) };
  },
  "messages.windowOlder": async (host, { chatId, limit = PAGE, beforeMsgId }) => {
    const chat = chatIn(host, chatId);
    const older = await storesHistory(host) ? await olderStoredMessages(host, chat, beforeMsgId, Math.min(limit, MESSAGE_LIMIT)) : await olderMessages(host, chat, beforeMsgId);
    return { messages: (await host.withFiles(older).catch(() => older)).map(storedRow) };
  },
  "messages.search": (host, params) => search(host, params),
};

/** Too many to count is more than none. */
const hasOwnWork = (host: PanelHost) => host.read<{ all: number }>("git.changeCounts").then(({ all }) => all > 0, (error: unknown) => {
  if (error instanceof RemoteRefusedError && error.reason === "failed") return true;
  throw error;
});

type RemoteRow = { workspaceId: string; branch: string; title: string | null; status: string; repository: { repositoryId: string; name: string } };

/** A row the shared panels read. Its folder is its key: nothing here is a path on this computer. */
export function remoteWorkspaceRow(target: RemoteWorkspaceTarget, row: Pick<RemoteRow, "branch" | "title"> & Partial<Pick<RemoteRow, "status">>) {
  const key = remoteWorkspaceKey(target);
  return {
    id: key, placement: "remote" as const, organizationId: null, title: row.title, repoSlug: key, repoRoot: key, path: key, branch: row.branch, baseBranch: "",
    // A newer computer may name one that this app doesn't know.
    status: LOCAL_WORKSPACE_STATUSES.find(status => status === row.status) ?? "in-progress", createdAt: 0, archivedAt: null, stashRef: null, prNumber: null, prState: null, prUrl: null, agentId: null, lastActiveAt: null,
  };
}

async function listedFiles(host: PanelHost, limit: number) {
  const [tracked, changes] = await Promise.all([trackedFiles(host, limit), listingChanges(host)]);
  const paths = new Set(tracked.files);
  for (const { path, index, worktree } of changes.files) {
    if (worktree === "D" && !CONFLICTS.has(index + worktree)) paths.delete(path);
  }
  for (const path of changes.untracked ?? []) paths.add(path);
  return { files: [...paths].slice(0, limit), ...((tracked.truncated || changes.truncated || paths.size > limit) && { truncated: true }) };
}

async function listingChanges(host: PanelHost): Promise<Pick<Status, "files" | "untracked" | "truncated">> {
  if (!await host.supports("git.status", 3)) return { files: [], truncated: false };
  try {
    const { files, untracked } = await changedFiles(host, { includeUntracked: true });
    return { files, untracked, truncated: false };
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === "REMOTE_TOO_LARGE") return { files: [], truncated: true };
    if (error instanceof RemoteRefusedError && error.reason === "failed") return { files: [], truncated: false };
    throw error;
  }
}

async function trackedFiles(host: PanelHost, limit: number) {
  type Listing = { paths: string[]; truncated: boolean };
  const files = new Set<string>();
  const page = (offset: number) => host.read<Listing>("checkout.list", { offset, limit: Math.min(PAGE, limit - offset) });
  const first = await page(0);
  for (const path of first.paths) files.add(path);
  let more = first.truncated;
  for (let offset = PAGE; more && offset < limit; offset += PAGES * PAGE) {
    const starts = Array.from({ length: PAGES }, (_, n) => offset + n * PAGE).filter(start => start < limit);
    const listings = await Promise.all(starts.map(page));
    for (const listing of listings) for (const path of listing.paths) files.add(path);
    more = listings.at(-1)!.truncated;
  }
  return { files: [...files], truncated: more };
}

/** The most a picture or a video of a message may weigh to be shown here. */
const MEDIA_LIMIT = 25_000_000;
/** Three divides it, so the pieces' letters only have to be put behind each other. */
const PIECE = 3 * 349_525;

type FileContent = { base64: string } | { size: number } | null;

// Lost access must reach the caller: only this answer says the file itself can't be read.
const unlessUnreadable = <T>(reading: Promise<T>) => reading.catch((error: unknown) => {
  if (error instanceof RemoteRefusedError && error.reason === "failed") return null;
  throw error;
});

async function checkoutFile(host: PanelHost, path: string): Promise<FileContent> {
  type Content = { base64: string; size?: number };
  const content = (params: object) => unlessUnreadable(host.read<Content>("checkout.read", { path, encoding: "base64", ...params }));
  const whole = await content({ maxBytes: MAX_TRANSFER_BYTES });
  if (whole) return whole;
  const size = (await content({ offset: 0, maxBytes: 1 }))?.size;
  return size !== undefined && size > MAX_TRANSFER_BYTES ? { size } : null;
}

/** A file that came with a message, by its id. Git ignores it, and its computer reads out no other file that Git ignores. */
async function messageFile(host: PanelHost, attachmentId: string, limit: number): Promise<FileContent> {
  const own = host.sentFile(attachmentId);
  if (own) {
    if (own.size > limit) return { size: own.size };
    // A picked file can be moved or changed on this device since. Its computer still has the one that was sent.
    const base64 = await blobBase64(own).catch(() => null);
    if (base64 !== null) return { base64 };
  }
  type Piece = { digest?: string; size: number; base64: string };
  // One that waits here from before the app's start may not be there yet.
  return await wholeFile(limit, offset => host.keptFile(attachmentId, offset, PIECE))
    ?? wholeFile(limit, offset => unlessUnreadable(host.read<Piece>("chats.attachment", { attachmentId, offset, maxBytes: PIECE })));
}
async function wholeFile(limit: number, read: (offset: number) => Promise<{ digest?: string; size: number; base64: string } | null>): Promise<FileContent> {
  const pieces: string[] = [];
  let digest: string | undefined;
  for (let offset = 0, size = 1; offset < size; offset += PIECE) {
    const piece = await read(offset);
    if (!piece || (digest !== undefined && piece.digest !== digest)) return null;
    ({ digest, size } = piece);
    if (size > limit) return { size };
    pieces.push(piece.base64);
  }
  return { base64: pieces.join("") };
}

export async function readFile(host: PanelHost, path: string, includeVideo: boolean) {
  const media = fileMediaType(path), shown = media?.kind === "image" || (media?.kind === "video" && includeVideo) ? media : null;
  const { data: attachmentId } = AttachmentIdSchema.safeParse(parseContextAttachmentPath(path)?.folderId);
  const file = await (attachmentId && await host.supports("chats.attachment", 1)
    ? messageFile(host, attachmentId, shown ? MEDIA_LIMIT : MAX_TRANSFER_BYTES) : checkoutFile(host, path));
  if (!file) return { kind: "error" as const, path, bytes: 0, error: "This file can't be read on the other computer." };
  if (!("base64" in file)) return { kind: "too-large" as const, path, bytes: file.size };
  const bytes = base64Bytes(file.base64);
  if (shown) return { kind: shown.kind as "image" | "video", path, bytes, dataUrl: `data:${shown.mimeType};base64,${file.base64}` };
  const data = Uint8Array.from(atob(file.base64), char => char.charCodeAt(0));
  if (media || data.subarray(0, 8192).includes(0)) return { kind: "binary" as const, path, bytes };
  return { kind: "text" as const, path, bytes, content: new TextDecoder("utf-8", { ignoreBOM: true }).decode(data) };
}

const CHANGES = { A: "added", C: "added", D: "deleted", R: "renamed", M: "modified", T: "modified" } as const;
const CONFLICTS = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

type Status = {
  indexFingerprint: string; files: { path: string; index: string; worktree: string }[]; truncated: boolean;
  untracked?: string[];
  operation?: { kind: "merge" | "rebase" | "cherry-pick" | "revert" } | null;
};
const tooManyChanges = () => remoteTooLargeError("This workspace has too many changed files to show from another computer.");
const STATUS_ATTEMPTS = 3;

type StatusParams = { includeOperation?: true; includeUntracked?: true };

async function changedFiles(host: PanelHost, params: StatusParams = {}): Promise<Status> {
  if (!await host.supports("git.status", 2)) {
    const current = await host.read<Status>("git.status", params);
    if (current.truncated) throw tooManyChanges();
    return current;
  }
  for (let attempt = 0; attempt < STATUS_ATTEMPTS; attempt += 1) {
    const whole = await pagedStatus(host, params);
    if (whole) return whole;
  }
  throw new RemoteRefusedError("failed");
}

/**
 * Null when the list changed between two pages. Each page begins with the last
 * file of the one before it, which shows a shift. A host counts the untracked
 * files on from the others, in one list.
 */
async function pagedStatus(host: PanelHost, params: StatusParams): Promise<Status | null> {
  const page = (offset: number) => host.read<Status>("git.status", { ...params, offset, limit: PAGE });
  const first = await page(0);
  const files = [...first.files], untracked = [...first.untracked ?? []];
  const last = () => untracked.at(-1) ?? files.at(-1)?.path;
  for (let more = first.truncated; more;) {
    const start = files.length + untracked.length - 1;
    if (start < 0) throw tooManyChanges();
    for (const next of await Promise.all(Array.from({ length: PAGES }, (_, n) => page(start + n * (PAGE - 1))))) {
      if (!more) break;
      const names = next.untracked ?? [];
      if (next.indexFingerprint !== first.indexFingerprint || (next.files[0]?.path ?? names[0]) !== last() || (untracked.length && next.files.length)) return null;
      files.push(...next.files.slice(1));
      untracked.push(...names.slice(next.files.length ? 0 : 1));
      if (files.length + untracked.length > FILE_LIMIT) throw tooManyChanges();
      more = next.truncated;
    }
  }
  return { ...first, files, ...(first.untracked && { untracked }) };
}

export async function status(host: PanelHost, paths: string[] | undefined) {
  const current = await changedFiles(host, { includeOperation: true, ...(await host.supports("git.status", 3) && { includeUntracked: true }) });
  const files = paths ? current.files.filter(file => paths.includes(file.path)) : current.files;
  const untracked = (current.untracked ?? []).filter(path => !paths || paths.includes(path));
  const conflicted = files.filter(file => CONFLICTS.has(file.index + file.worktree));
  const side = (column: "index" | "worktree") => files.flatMap(file => {
    const change = Object.hasOwn(CHANGES, file[column]) ? CHANGES[file[column] as keyof typeof CHANGES] : undefined;
    return change && !conflicted.includes(file) ? [{ path: file.path, status: change }] : [];
  });
  return {
    indexFingerprint: current.indexFingerprint, staged: side("index"), unstaged: side("worktree"), untracked, conflictState: current.operation?.kind ?? null,
    ...(!current.untracked && { trackedOnly: true as const }),
    conflicted: conflicted.map(({ path }) => ({ path, status: "conflicted" as const })),
  };
}

type Diff = { files: { path: string; additions: number | null; deletions: number | null }[]; patch: string; truncated: boolean };
const tooLargeChange = () => remoteTooLargeError("This change is too large to show from another computer.");

export async function diff(host: PanelHost, filePath: string | undefined) {
  if (filePath !== undefined && await host.supports("git.diff", 2)) {
    const change = await host.read<Diff>("git.diff", { path: filePath });
    if (change.truncated) throw tooLargeChange();
    return { hunks: [], patch: change.patch };
  }
  const current = await host.read<Diff>("git.diff");
  const cut = current.truncated && current.files.length >= PAGE;
  if (filePath === undefined) {
    if (!current.truncated) return { hunks: [], patch: current.patch };
    const files = current.files.map(({ path, additions, deletions }) => ({
      path, status: "modified" as const, additions: additions ?? 0, deletions: deletions ?? 0, binary: additions === null,
    }));
    if (!cut) return { hunks: [], summary: true, files };
    if (!await host.supports("git.status", 2)) throw tooManyChanges();
    // A file added and then deleted again has no change since the last commit.
    const listed = new Set(files.map(file => file.path));
    const rest = (await changedFiles(host)).files.filter(file => !listed.has(file.path) && !(file.index === "A" && file.worktree === "D"));
    return { hunks: [], summary: true, files: [...files, ...rest.map(({ path }) => ({
      path, status: "modified" as const, additions: 0, deletions: 0, binary: false, lineCountsKnown: false as const,
    }))] };
  }
  if (cut) throw tooManyChanges();
  // Git writes both lists in one order, and only a file's header starts a line this way.
  const patches = current.patch.split(/^(?=diff --git )/m).filter(Boolean);
  const at = current.files.findIndex(file => file.path === filePath);
  if (at < 0) return { hunks: [], patch: "" };
  const whole = current.truncated ? at < patches.length - 1 : patches.length === current.files.length;
  if (!whole) throw tooLargeChange();
  return { hunks: [], patch: patches[at] };
}

function chatIn({ target }: PanelHost, key: string): string {
  const chat = parseRemoteScopedId(key);
  if (!chat || remoteScopedId(target, chat.id) !== key) throw remoteUnavailableError();
  return chat.id;
}

const storedRow = (message: AgentMessage) =>
  ({ msgId: message.id, kind: message.kind, createdAt: message.createdAt, payload: JSON.stringify(message.kind === "unknown" ? message.rawPayload : message) });
const rows = new WeakMap<AgentMessage, ReturnType<typeof storedRow>>();
/** A long chat is asked for again and again while its turn runs, and only its last messages change. */
const keptRow = (message: AgentMessage) => rows.get(message) ?? rows.set(message, storedRow(message)).get(message)!;

async function search(host: PanelHost, { folder, query, limit }: Params<"messages.search">) {
  if (folder !== remoteWorkspaceKey(host.target)) throw remoteUnavailableError();
  const request = RemoteMessageSearchParamsSchema.safeParse({ query, ...(limit === undefined ? {} : { limit: Math.min(limit, 100) }) });
  if (!request.success) throw remoteUnsupportedError("messages.search");
  const found = await host.read<RemoteMessageSearchResult>("messages.search", request.data);
  if (!answersRemoteSearch(found, host.target.workspaceId, request.data.limit)) throw new RemoteRefusedError("invalid-response");
  return { hits: found.hits.map(({ chatId, seq, recordedAt, text }) => {
    const id = remoteTranscriptPrefix(host.target.hostId, host.target.workspaceId, found.bindingGeneration, chatId) + seq;
    return { chatId: remoteScopedId(host.target, chatId), ...storedRow({ id, kind: "text", role: "agent", text, createdAt: recordedAt }) };
  }) };
}

async function terminals(host: PanelHost): Promise<RemoteWireRecord> {
  const listed = await host.read<{ terminals?: { terminalId: string }[] }>("PTY_LIST");
  if (!listed.terminals) throw new RemoteRefusedError("invalid-response");
  const key = remoteWorkspaceKey(host.target);
  return { type: "PTY_LIST_RESULT", terminals: (await host.terminals(listed.terminals.map(row => row.terminalId)))
    .map(row => ({ ...row, workspaceId: key, cwd: key, createdAt: 0 })) };
}
