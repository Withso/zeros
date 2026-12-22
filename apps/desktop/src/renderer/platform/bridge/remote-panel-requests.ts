import { z } from "zod";
import { applyUpdate, type AgentMessage } from "@zeros/protocol/agent-messages";
import type { SessionNotification } from "@zeros/protocol/agent-events";
import { answersRemoteSearch, RemoteMessageSearchParamsSchema, remoteTranscriptPrefix, type RemoteAgentUpdate, type RemoteMessageSearchResult } from "@zeros/protocol/remote-agents";
import { fileMediaType } from "@zeros/protocol/file-media";
import { parseRemoteScopedId, remoteScopedId, remoteWorkspaceKey, type RemoteWorkspaceTarget } from "@zeros/protocol/remote-host";
import { base64Bytes, MAX_TRANSFER_BYTES } from "../../../../shared/remote-checkout-contract";
import type { RemoteTranscriptEntry } from "./remote-host-stream";
import { RemoteRefusedError, remoteTooLargeError, remoteUnavailableError, remoteUnsupportedError } from "./remote-unavailable";
import type { RemoteWireRecord } from "./remote-router";

/** What the shared panels ask a workspace runtime, answered with what a host offers. A request only partly answerable is refused as a whole. */

export interface PanelHost {
  target: RemoteWorkspaceTarget;
  /** Rejects with the host's refusal, or once access changed. */
  read<T>(operation: string, params?: Record<string, unknown>): Promise<T>;
  bindingGeneration(): Promise<number>;
  /** The names this window knows the host's shells by. */
  terminals(terminalIds: string[]): Promise<{ sessionId: string; exited?: true }[]>;
}

const PAGE = 200;
const FILE_LIMIT = 20_000;
/** Pages asked for at once. */
const PAGES = 4;
/** How far back one transcript page goes to find the prompt its first turn began with. */
const TURN_PAGES = 10;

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
  "git.diff": z.strictObject({
    ...workspace, filePath: z.string().optional(), oldFilePath: z.string().optional(), mode: z.literal("worktree-vs-head").optional(), against: z.literal("HEAD").optional(),
    base: z.undefined().optional(), head: z.undefined().optional(), rawPatch: flag, fullContext: flag, summaryLimit: z.int().nonnegative().optional(),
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
  "file.tree": async (host, { limit }) => ({ files: await trackedFiles(host, Math.min(limit ?? FILE_LIMIT, FILE_LIMIT)) }),
  // A host never names what the repository ignores.
  "file.ignored": async () => ({ entries: [] }),
  "file.read": (host, { path, includeVideo }) => readFile(host, path, includeVideo === true),
  "git.status": (host, { paths }) => status(host, paths),
  "git.changeCounts": host => host.read("git.changeCounts"),
  "git.changeLineCounts": host => host.read("git.changeLineCounts"),
  "git.hasChanges": async host => ({ hasChanges: (await host.read<{ changed: boolean }>("git.hasChanges")).changed }),
  "git.diff": (host, { filePath }) => diff(host, filePath),
  "messages.window": async (host, { chatId }) => ({ messages: await transcript(host, chatIn(host, chatId)) }),
  "messages.windowOlder": async (host, { chatId, beforeMsgId }) => ({ messages: await transcript(host, chatIn(host, chatId), beforeMsgId) }),
  "messages.search": (host, params) => search(host, params),
};

type RemoteRow = { workspaceId: string; branch: string; title: string | null; status: string; repository: { repositoryId: string; name: string } };

/** A row the shared panels read. Its folder is its key: nothing here is a path on this computer. */
export function remoteWorkspaceRow(target: RemoteWorkspaceTarget, row: Pick<RemoteRow, "branch" | "title">) {
  const key = remoteWorkspaceKey(target);
  return {
    id: key, placement: "remote" as const, organizationId: null, title: row.title, repoSlug: key, repoRoot: key, path: key, branch: row.branch, baseBranch: "",
    status: "in-progress" as const, createdAt: 0, archivedAt: null, stashRef: null, prNumber: null, prState: null, prUrl: null, agentId: null, lastActiveAt: null,
  };
}

async function trackedFiles(host: PanelHost, limit: number): Promise<string[]> {
  type Listing = { paths: string[]; truncated: boolean };
  const files = new Set<string>();
  const page = (offset: number) => host.read<Listing>("checkout.list", { offset, limit: Math.min(PAGE, limit - offset) });
  const first = await page(0);
  for (const path of first.paths) files.add(path);
  for (let offset = PAGE, more = first.truncated; more && offset < limit; offset += PAGES * PAGE) {
    const starts = Array.from({ length: PAGES }, (_, n) => offset + n * PAGE).filter(start => start < limit);
    const listings = await Promise.all(starts.map(page));
    for (const listing of listings) for (const path of listing.paths) files.add(path);
    more = listings.at(-1)!.truncated;
  }
  return [...files];
}

export async function readFile(host: PanelHost, path: string, includeVideo: boolean) {
  type Content = { base64: string; size?: number };
  // Lost access must reach the caller: only this answer says the file itself can't be read.
  const content = (params: object) => host.read<Content>("checkout.read", { path, encoding: "base64", ...params }).catch((error: unknown) => {
    if (error instanceof RemoteRefusedError && error.reason === "failed") return null;
    throw error;
  });
  const whole = await content({ maxBytes: MAX_TRANSFER_BYTES });
  if (!whole) {
    const size = (await content({ offset: 0, maxBytes: 1 }))?.size;
    return size !== undefined && size > MAX_TRANSFER_BYTES ? { kind: "too-large" as const, path, bytes: size }
      : { kind: "error" as const, path, bytes: 0, error: "This file can't be read on the other computer." };
  }
  const bytes = base64Bytes(whole.base64);
  const media = fileMediaType(path);
  if (media?.kind === "image" || (media?.kind === "video" && includeVideo))
    return { kind: media.kind, path, bytes, dataUrl: `data:${media.mimeType};base64,${whole.base64}` };
  const data = Uint8Array.from(atob(whole.base64), char => char.charCodeAt(0));
  if (media || data.subarray(0, 8192).includes(0)) return { kind: "binary" as const, path, bytes };
  return { kind: "text" as const, path, bytes, content: new TextDecoder("utf-8", { ignoreBOM: true }).decode(data) };
}

const CHANGES = { A: "added", C: "added", D: "deleted", R: "renamed", M: "modified", T: "modified" } as const;
const CONFLICTS = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

export async function status(host: PanelHost, paths: string[] | undefined) {
  type Status = { files: { path: string; index: string; worktree: string }[]; truncated: boolean; operation?: { kind: "merge" | "rebase" | "cherry-pick" | "revert" } | null };
  const current = await host.read<Status>("git.status", { includeOperation: true });
  if (current.truncated) throw remoteTooLargeError("This workspace has too many changed files to show from another computer.");
  const files = paths ? current.files.filter(file => paths.includes(file.path)) : current.files;
  const conflicted = files.filter(file => CONFLICTS.has(file.index + file.worktree));
  const side = (column: "index" | "worktree") => files.flatMap(file => {
    const change = Object.hasOwn(CHANGES, file[column]) ? CHANGES[file[column] as keyof typeof CHANGES] : undefined;
    return change && !conflicted.includes(file) ? [{ path: file.path, status: change }] : [];
  });
  return {
    staged: side("index"), unstaged: side("worktree"), untracked: [] as string[], conflictState: current.operation?.kind ?? null,
    conflicted: conflicted.map(({ path }) => ({ path, status: "conflicted" as const })),
  };
}

export async function diff(host: PanelHost, filePath: string | undefined) {
  type Diff = { files: { path: string; additions: number | null; deletions: number | null }[]; patch: string; truncated: boolean };
  const current = await host.read<Diff>("git.diff");
  if (current.truncated && current.files.length >= PAGE) throw remoteTooLargeError("This workspace has too many changed files to show from another computer.");
  if (filePath === undefined) {
    if (!current.truncated) return { hunks: [], patch: current.patch };
    return { hunks: [], summary: true, files: current.files.map(({ path, additions, deletions }) => ({
      path, status: "modified" as const, additions: additions ?? 0, deletions: deletions ?? 0, binary: additions === null,
    })) };
  }
  // Git writes both lists in one order, and only a file's header starts a line this way.
  const patches = current.patch.split(/^(?=diff --git )/m).filter(Boolean);
  const at = current.files.findIndex(file => file.path === filePath);
  if (at < 0) return { hunks: [], patch: "" };
  const whole = current.truncated ? at < patches.length - 1 : patches.length === current.files.length;
  if (!whole) throw remoteTooLargeError("This change is too large to show from another computer.");
  return { hunks: [], patch: patches[at] };
}

function chatIn({ target }: PanelHost, key: string): string {
  const chat = parseRemoteScopedId(key);
  if (!chat || remoteScopedId(target, chat.id) !== key) throw remoteUnavailableError();
  return chat.id;
}

const storedRow = (message: AgentMessage) => ({ msgId: message.id, kind: message.kind, createdAt: message.createdAt, payload: JSON.stringify(message) });

/** Goes back to the prompt its first turn began with, so that a row keeps its id and its whole content on every page. */
async function transcript(host: PanelHost, chatId: string, beforeMsgId?: string) {
  const prefix = remoteTranscriptPrefix(host.target.hostId, host.target.workspaceId, await host.bindingGeneration(), chatId);
  let before: number | undefined;
  if (beforeMsgId !== undefined) {
    before = beforeMsgId.startsWith(prefix) && /^[1-9]\d{0,15}$/.test(beforeMsgId.slice(prefix.length)) ? Number(beforeMsgId.slice(prefix.length)) : undefined;
    if (before === undefined) throw new RemoteRefusedError("stale-cursor");
    if (before === 1) return [];
  }
  let entries: RemoteTranscriptEntry[] = [];
  for (let page = 0; page < TURN_PAGES; page += 1) {
    const window = await host.read<{ chatId: string; entries: RemoteTranscriptEntry[]; hasOlder: boolean }>("messages.window", {
      chatId, limit: PAGE, ...(before === undefined ? {} : { before }),
    });
    if (window.chatId !== chatId) throw new RemoteRefusedError("invalid-response");
    entries = [...window.entries, ...entries];
    before = entries[0]?.seq;
    if (!window.hasOlder || !window.entries.length || entries[0]!.kind === "user") break;
  }
  return messagesOf(entries, prefix).map(storedRow);
}

/** Folded by the same code as a Local chat's updates. */
export function messagesOf(entries: readonly RemoteTranscriptEntry[], prefix: string): AgentMessage[] {
  let messages: AgentMessage[] = [];
  for (const entry of entries) {
    const at = entry.recordedAt;
    const row = { id: prefix + entry.seq, turnId: entry.turnId, createdAt: at };
    if (entry.kind === "user") messages = [...messages, { ...row, kind: "text", role: "user", text: entry.text }];
    else if (entry.kind === "gap") messages = [...messages, { ...row, kind: "text", role: "agent", phase: "commentary", text: "Part of this turn wasn't recorded on the other computer." }];
    else if (entry.kind === "text" || entry.kind === "update") {
      const update = entry.kind === "text" ? { sessionUpdate: "agent_message_chunk" as const, text: entry.text } : entry.update;
      const before = messages;
      messages = applyUpdate(before, { turnId: entry.turnId, update: localUpdate(update, at) } as SessionNotification).map((message, index) => {
        if (message === before[index]) return message;
        return index < before.length ? { ...message, updatedAt: at } : { ...message, ...row };
      });
    }
  }
  return messages;
}

function localUpdate(update: RemoteAgentUpdate, at: number): unknown {
  switch (update.sessionUpdate) {
    case "agent_message_chunk":
    case "agent_thought_chunk": {
      const { text, ...rest } = update;
      return { ...rest, content: { type: "text", text } };
    }
    case "tool_call":
    case "tool_call_update": {
      const { todos, content, ...rest } = update;
      return {
        ...rest, at, ...(todos && { rawInput: { todos } }),
        ...(content && { content: content.map(item => item.type === "text" ? { type: "content", content: item } : item) }),
      };
    }
    default: return update;
  }
}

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
