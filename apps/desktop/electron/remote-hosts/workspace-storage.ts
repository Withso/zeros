import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, realpathSync, renameSync, unlinkSync, utimesSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { RemoteAgentSpeedSchema, RemoteTranscriptTextSchema } from "@zeros/protocol/remote-agents";
import {
  WorkspaceReplySchema, WorkspaceRequestSchema, WorkspaceScopeSchema, workspaceScopeKey,
  type DeviceHistoryCache, type DevicePrompt, type DevicePromptQueue, type HistoryOwner, type PromptHold, type WorkspaceScope,
} from "@zeros/protocol/workspace-client";
import { MessageFilesSchema, saysSomething, type MessageFile } from "../../shared/remote-attachment-contract";
import { acquireExclusiveLock, ownerAlive } from "../../../../scripts/exclusive-file-lock.mjs";
import {
  changeDirectory, CONTROLLER_FILE_LIMIT, ensurePrivateDirectory, readPrivateFile,
  writeNewPrivateFile, type DeviceKeySealing,
} from "./controller-identity";
import { OverdueList } from "./reconnect-list";

const HISTORY_LIMIT = 32;
const HISTORY_BYTES = 8 * 1024 * 1024;
const HISTORY_AGE_MS = 30 * 24 * 60 * 60_000;
const queueName = /^workspace-(queue|removed)-([a-f0-9]{64})\.sealed$/;
/** Present once the person turned saving off. Then nothing is saved or opened. */
const HISTORY_OFF = "workspace-history-off";
const HISTORY = "workspace-saved-history-";
const NAMES = "workspace-names-";
const namesName = /^workspace-names-(?:[a-f0-9]{12}-){2}[a-f0-9]{32}\.sealed$/;
/** The most workspaces kept of one computer. */
export const SAVED_WORKSPACE_LIMIT = 200;
const draftName = /^workspace-draft-[a-f0-9]{64}\.sealed$/;
/** The records that name a message's files. */
const namingName = /^workspace-(queue|failed|draft)-([a-f0-9]{64})\.sealed$/;
/** The chats a half-written message is kept for, the newest ones. */
const DRAFT_LIMIT = 200;
const historyName = /^workspace-saved-history-(?:[a-f0-9]{12}-){4}[a-f0-9]{32}\.sealed$/;
/** Room kept in a full queue, so its first prompt can still be marked sent. */
const STATE_ROOM = 256;
/** Tells the person what to do without repeating what was being saved. */
export class WorkspaceStorageError extends Error {
  constructor(readonly code: "unavailable" | "full" | "locked" | "no-space" | "files-full") {
    super(code === "full" ? "Workspace storage is full." : "Workspace storage unavailable.");
  }
}
const unavailable = () => new WorkspaceStorageError("unavailable");

// Reuse the portable validators without inventing a connection or request ID.
function promptFields() {
  for (const option of WorkspaceRequestSchema.options) {
    const shape = option.shape;
    if ("text" in shape && shape.method.value === "prompt")
      return { operationId: shape.operationId, text: shape.text };
  }
  throw unavailable();
}
const { operationId: operation, text: words } = promptFields();
const written = { operationId: operation, text: RemoteTranscriptTextSchema, files: MessageFilesSchema.optional() };
const saysEnough = ({ text, files }: { text: string; files?: readonly unknown[] }) => words.safeParse(text).success || saysSomething("", files);
const draft = z.strictObject(written).refine(saysEnough);
type Draft = z.infer<typeof draft>;
/** What is written and not sent. A text alone is kept as such, as versions before the files did. */
const halfWritten = z.union([z.string().transform(text => ({ text })), z.strictObject({ text: z.string(), files: MessageFilesSchema })]);
export type HalfWritten = { text: string; files?: readonly MessageFile[] };
type RemoteScope = Extract<WorkspaceScope, { placement: "remote" }>;
const target = z.strictObject({
  pairingId: z.string(), deviceId: z.string(), bindingGeneration: z.int(), workspaceId: z.string(), chatId: z.string(),
});
const targetOf = ({ pairingId, deviceId, bindingGeneration, workspaceId, chatId }: RemoteScope) =>
  ({ pairingId, deviceId, bindingGeneration, workspaceId, chatId });
const failed = z.array(draft).refine(items => new Set(items.map(item => item.operationId)).size === items.length);
const choice = z.string().min(1).max(128).nullable().optional();
const sentFields = z.strictObject({ ...written, modeId: choice, modelId: choice, effort: choice, speed: RemoteAgentSpeedSchema.optional(),
  /** The waiting one whose place it took on its computer, which asks for it whenever it is asked about this one. */
  replaces: operation.optional() });
const prompt = sentFields.refine(saysEnough);
type Prompt = z.infer<typeof prompt>;
/** Taken back here, and their computer doesn't know yet. */
const removed = z.array(z.strictObject({ operationId: operation, target }));
const ORDER = ["waiting", "uncertain", "unsent"] as const;
const row = sentFields.extend({ state: z.enum(ORDER), receiptHeld: z.literal(true).optional(), target })
  .refine(item => saysEnough(item) && (item.state === "unsent" ? !item.receiptHeld : item.state === "uncertain" || !!item.receiptHeld));
type Row = z.infer<typeof row>;
const rows = z.array(row).refine(items =>
  new Set(items.map(item => item.operationId)).size === items.length &&
  items.filter(item => item.state === "uncertain").length <= 1 &&
  items.every((item, index) => !index || ORDER.indexOf(item.state) >= ORDER.indexOf(items[index - 1]!.state)));
/** What is sent next, or what must be settled before anything else is sent. */
const nextOf = (items: Row[]) => items.find(item => item.state !== "waiting");
const uncertain = (items: Row[], id: string) => items.find(item => item.operationId === id && item.state === "uncertain");
const history = WorkspaceReplySchema.shape.result;

function heldFor(item: Row, scope: Pick<RemoteScope, "pairingId" | "deviceId" | "bindingGeneration">): PromptHold | undefined {
  if (item.target.pairingId !== scope.pairingId || item.target.deviceId !== scope.deviceId) return "pairing-changed";
  return item.target.bindingGeneration !== scope.bindingGeneration ? "workspace-changed" : undefined;
}

type ChatOwner = Pick<RemoteScope, "accountId" | "hostId" | "profileId" | "workspaceId" | "chatId">;

/**
 * Names one chat's prompts. Access changes are left out, so they never hide a
 * prompt; delivery checks access itself, and `PromptHold` a changed target.
 */
export function promptQueueKey({ accountId, hostId, profileId, workspaceId, chatId }: ChatOwner): string {
  return JSON.stringify([accountId, hostId, profileId, workspaceId, chatId]);
}

const page = history.refine(result => result.method === "history");
const time = z.int().nonnegative();
const shownRows = z.array(z.strictObject({ msgId: z.string().min(1).max(1024), createdAt: time })).max(100).optional();
/** `shown`: each message's id and time in the window, in the page's order. The page's own ids can't hold every such id. */
export type SavedPage = Extract<z.infer<typeof history>, { method: "history" }> & { shown?: { msgId: string; createdAt: number }[] };
export const SavedPageSchema = z.looseObject({ shown: shownRows }).transform(({ shown, ...value }, context): SavedPage => {
  const parsed = page.safeParse(value);
  if (parsed.success) return { ...parsed.data, ...(shown && { shown }) } as SavedPage;
  context.addIssue({ code: "custom", message: "Not a page of messages" });
  return z.NEVER;
});
const name = z.string().max(4096);
/** What the sidebar and the tabs show of a saved chat before its computer answers. Deleted with its page. */
export const SavedNamesSchema = z.strictObject({
  workspace: z.strictObject({ title: name.nullable(), branch: name, repository: z.strictObject({ repositoryId: name.min(1), name }) }),
  chat: z.strictObject({ title: name.nullable(), agentId: name.nullable(), updatedAt: z.number().nonnegative() }),
  /** `owner/name`, where the computer's owner named it. */
  github: name.nullable(),
});
export type SavedNames = z.infer<typeof SavedNamesSchema> & { organizationId?: string | null };
const saved = z.strictObject({
  scope: WorkspaceScopeSchema, page, shown: shownRows, savedAt: time, openUntil: time.optional(),
  names: SavedNamesSchema.extend({ organizationId: name.nullable().optional() }).optional(),
});

const label = z.string().max(512);
/** What the sidebar needs to list a workspace, `name` as it showed it. Nothing said in it, no chat title and no path. */
export const SavedWorkspaceSchema = z.strictObject({
  workspaceId: z.uuid(), name: label, repository: z.strictObject({ repositoryId: label.min(1), name: label }),
  /** `owner/name`, where the computer's owner named it. */
  github: label.nullable(),
  /** The project it belongs to. Null: on a computer of no organization. Left out: not known. */
  projectId: z.uuid().nullable().optional(),
  /** Where the work stands. Left out by an earlier version, and where the computer didn't say. */
  status: label.optional(),
  /** The last work there. 0 for none. */
  updatedAt: z.number().nonnegative(),
  /** It is among the archived ones. */
  archivedAt: z.number().nonnegative().optional(),
});
export type SavedWorkspace = z.infer<typeof SavedWorkspaceSchema>;
const savedWorkspaces = z.strictObject({
  accountId: z.string(), hostId: z.string(), pairingId: z.string(), organizationId: name.nullable().optional(),
  /** Zeros listed the computer for this account. */
  enrolled: z.boolean(),
  /** An organization's computer: until when its names may show, and how long one confirmation holds. */
  limit: z.strictObject({ until: time, ageMs: time }).optional(),
  savedAt: time, workspaces: z.array(SavedWorkspaceSchema).max(SAVED_WORKSPACE_LIMIT),
});
/** The workspaces one paired computer last confirmed. */
export type SavedWorkspaces = z.infer<typeof savedWorkspaces>;
/** `savedAt` as it was, for a change that isn't a new list. */
export type WorkspaceNames = Omit<SavedWorkspaces, "accountId" | "hostId" | "savedAt"> & { savedAt?: number };
type HostOwner = { accountId: string; hostId: string };

async function protect<T>(operation: () => Promise<T>): Promise<T> {
  try { return await operation(); }
  // Neither schema errors nor sealing errors may echo content.
  catch (error) { throw error instanceof WorkspaceStorageError ? error : unavailable(); }
}

function replace(file: string, value: string) {
  // All writers hold the lock. A fixed sibling lets purge or the next write
  // retire a sealed temp left by a crash before rename.
  const temp = file + ".tmp";
  remove(temp);
  writeNewPrivateFile(temp, value);
  try { renameSync(temp, file); }
  catch (error) { unlinkSync(temp); throw error; }
}

function remove(file: string) {
  try { unlinkSync(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

function lock(file: string) {
  return acquireExclusiveLock({
    file: file + ".lock",
    record: { kind: "zeros.workspace.storage.v1" },
    classify: ({ owner }) => {
      if (owner?.kind !== "zeros.workspace.storage.v1" || !Number.isSafeInteger(owner.pid) || owner.pid! <= 0)
        throw unavailable();
      return ownerAlive(owner) ? "live" : "stale";
    },
  });
}

// Calls through separate windows and store handles keep invocation order. The
// filesystem lock excludes a second process throughout the read/seal/replace.
const pending = new Map<string, Promise<void>>();
async function serialize<T>(file: string, operation: () => Promise<T>) {
  const previous = pending.get(file);
  let done!: () => void;
  const current = new Promise<void>(resolve => { done = resolve; });
  pending.set(file, current);
  try {
    if (previous) await previous;
    const release = lock(file);
    try { return await operation(); }
    finally { release(); }
  } finally {
    done();
    if (pending.get(file) === current) pending.delete(file);
  }
}

/** Leads a file's name with its owners, so clearing them needs neither the keychain nor an index. */
function ownedPrefix(root: string, start: string, kind: "history" | "names", owners: readonly (string | null | undefined)[]): string {
  let prefix = start;
  const parts = ["zeros.workspace.v1", root, kind] as (string | null)[];
  for (const part of owners) {
    if (part === undefined) break;
    parts.push(part);
    prefix += createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 12) + "-";
  }
  return prefix;
}

function historyPrefix(root: string, owner: HistoryOwner): string {
  const { accountId, hostId, workspaceId, chatId } = { workspaceId: undefined, chatId: undefined, ...owner };
  return ownedPrefix(root, HISTORY, "history", [accountId, hostId, workspaceId, chatId]);
}

/** The place that keeps a scope's workspace: a computer, a Cloud owner or this app's profile. */
const placeOf = (scope: WorkspaceScope) =>
  scope.placement === "remote" ? scope.hostId : scope.placement === "cloud" ? scope.ownerId : scope.profileId;

export interface StoredHistoryCache extends DeviceHistoryCache {
  kept(): boolean;
  /** Off also removes everything saved. */
  keep(on: boolean): void;
  clear(owner: HistoryOwner, except?: readonly WorkspaceScope[]): void;
  /** Removes what is too old, or what turning it off left behind. */
  tidy(): void;
  /** The files kept for an owner. Needs no keychain. */
  usage(owner: HistoryOwner): { count: number; bytes: number };
  read(scope: WorkspaceScope): Promise<SavedPage | null>;
  store(scope: WorkspaceScope, page: SavedPage, options?: { openUntil?: number; names?: SavedNames }): Promise<void>;
  /** The host still allows a page already saved. One from before the computer had a limit was its owner's alone, and goes. */
  renew(scope: WorkspaceScope, openUntil: number | undefined): Promise<void>;
  /** What is saved for an owner, also what no longer opens. One that can't be read is left out. */
  saved(owner: HistoryOwner): Promise<readonly WorkspaceScope[]>;
  /** Those that open now and have names. */
  named(owner: HistoryOwner): Promise<readonly { scope: WorkspaceScope; names: SavedNames; savedAt: number; openUntil?: number }[]>;
}

/** Independent of {@link StoredHistoryCache}: kept whether or not chats are. */
export interface StoredWorkspaceNames {
  /** One that can't be read is left out. */
  list(accountId: string): Promise<SavedWorkspaces[]>;
  /** Writes only what differs. `change` gets null where nothing readable is kept, and keeps what is there by returning undefined. A `clear` meanwhile wins. */
  update(owner: HostOwner, change: (before: SavedWorkspaces | null) => WorkspaceNames | undefined): Promise<void>;
  /** Of one computer, or without `hostId` of every computer. Needs no keychain. */
  clear(owner: Pick<HostOwner, "accountId"> & Partial<HostOwner>): void;
}

type StoredPrompt = DevicePrompt & { receiptHeld?: true };

/** Host receipt knowledge survives a controller restart and can only advance. */
export interface StoredPromptQueue extends DevicePromptQueue {
  /** The chats an account has prompts for on one computer. One that can't be read is left out. */
  chats(host: Pick<RemoteScope, "accountId" | "hostId" | "profileId">,
    sendable?: { deviceId: string; pairingId: string; binding(workspaceId: string): number | undefined }): Promise<readonly { workspaceId: string; chatId: string }[]>;
  /** The files that any message here names, in whatever state, or a half-written one. `unchanged`: none of them moved meanwhile. */
  fileIds(): Promise<{ ids: ReadonlySet<string>; unchanged(): boolean }>;
  /** What is written in a chat's message box and not sent. One that can't be read counts as none. */
  draft(chat: ChatOwner): Promise<HalfWritten | null>;
  /** Null removes it. */
  keepDraft(chat: ChatOwner, draft: HalfWritten | null, writable?: () => boolean): Promise<void>;
  list(scope: RemoteScope): Promise<readonly StoredPrompt[]>;
  putUnsent(scope: RemoteScope, draft: Prompt, writable?: () => boolean): Promise<void>;
  cancelUnsent(scope: RemoteScope, operationId: string, writable?: () => boolean): Promise<boolean>;
  /** `files`: those it had when they were brought to its computer. */
  claimUnsent(scope: RemoteScope, operationId: string, expectedText?: string, writable?: () => boolean, files?: readonly MessageFile[]): Promise<Prompt | null>;
  restoreUnsent(scope: RemoteScope, operationId: string): Promise<void>;
  noteReceipt(scope: RemoteScope, operationId: string): Promise<void>;
  /** Its computer took other words for one that waits there. They stand in its place, or behind the others where it isn't kept here. */
  changeWaiting(scope: RemoteScope, next: Prompt & { replaces: string }): Promise<void>;
  canRetry(scope: RemoteScope, operationId: string): Promise<boolean>;
  dismissUncertain(scope: RemoteScope, operationId: string, writable?: () => boolean): Promise<boolean>;
  /** Takes back a message that may be on its computer, which is to hear of it. */
  removeUncertain(scope: RemoteScope, operationId: string, writable?: () => boolean): Promise<boolean>;
  removed(scope: RemoteScope): Promise<readonly string[]>;
  settleRemoved(scope: RemoteScope, operationId: string): Promise<void>;
  retainFailedDraft(scope: RemoteScope, operationId: string): Promise<void>;
  /** The same for one that never left, as its files can't. */
  returnUnsent(scope: RemoteScope, operationId: string): Promise<void>;
  failedDrafts(scope: RemoteScope): Promise<readonly Draft[]>;
  dismissFailedDraft(scope: RemoteScope, operationId: string, writable?: () => boolean): Promise<boolean>;
}

/** Clearing reads and writes nothing sealed. */
const UNSEALED: DeviceKeySealing = {
  available: async () => false,
  seal: () => Promise.reject(unavailable()),
  unseal: () => Promise.reject(unavailable()),
};

/**
 * What an account saved in its folder `dir` of other computers' chats and workspace names, without the keychain. Its unsent
 * and half-written messages stay: they have no other copy. A folder that isn't there stays so.
 */
export function forgetSaved(dir: string, accountId: string): void {
  if (!existsSync(dir)) return;
  const { cache, names } = createWorkspaceStorage(dir, UNSEALED);
  cache.clear({ accountId });
  names.clear({ accountId });
  OverdueList.forgetLimits(dir);
}

export function createWorkspaceStorage(dir: string, sealing: DeviceKeySealing, now: () => number = Date.now): {
  queue: StoredPromptQueue;
  cache: StoredHistoryCache;
  names: StoredWorkspaceNames;
  /** This account may use the computer no more. */
  forgetHost(owner: HostOwner): void;
  /** For what is kept beside the records. */
  vault: {
    root: string;
    verifyRoot(): void;
    keyOf(kind: string, owner: string): string;
    sealed(key: string): { encode(data: unknown): Promise<string>; decode(value: string): Promise<{ data: unknown }> };
  };
} {
  const root = realpathSync(ensurePrivateDirectory(dir));
  const initial = lstatSync(root, { bigint: true });
  const keyOf = (kind: string, owner: string) =>
    createHash("sha256").update(JSON.stringify(["zeros.workspace.v1", root, kind, owner])).digest("hex");
  async function decode(key: string | null, value: string) {
    if (!await sealing.available()) throw new WorkspaceStorageError("locked");
    const bytes = Buffer.from(value, "base64");
    if (!value || bytes.toString("base64") !== value) throw unavailable();
    const { plainText, shouldReEncrypt } = await sealing.unseal(bytes);
    const envelope = z.strictObject({ version: z.literal(1), key: key === null ? z.string() : z.literal(key), data: z.unknown() })
      .parse(JSON.parse(plainText));
    return { data: envelope.data, shouldReEncrypt };
  }
  function verifyRoot() {
    const stat = lstatSync(root, { bigint: true });
    if (stat.dev !== initial.dev || stat.ino !== initial.ino || stat.uid !== initial.uid ||
        (stat.mode & 0o077n) !== 0n || realpathSync(dir) !== root) throw unavailable();
  }
  const sealed = (key: string) => ({
    decode: (value: string) => decode(key, value),
    async encode(data: unknown, room = 0) {
      if (!await sealing.available()) throw new WorkspaceStorageError("locked");
      const text = JSON.stringify({ version: 1, key, data });
      const limit = CONTROLLER_FILE_LIMIT - room;
      if (Buffer.byteLength(text) > limit) throw new WorkspaceStorageError("full");
      const encrypted = await sealing.seal(text);
      const value = encrypted.toString("base64");
      if (value.length > limit) throw new WorkspaceStorageError("full");
      if (!value || (await sealing.unseal(encrypted)).plainText !== text)
        throw unavailable();
      return value;
    },
  });
  function record(scope: WorkspaceScope, kind: "queue" | "history" | "failed" | "removed") {
    const scopeKey = workspaceScopeKey(scope);
    if (kind !== "history" && scope.placement !== "remote") throw unavailable();
    const owner = kind === "history" || scope.placement !== "remote" ? scopeKey : promptQueueKey(scope);
    const key = keyOf(kind, owner);
    const { accountId, workspaceId, chatId } = scope;
    const name = kind === "history"
      ? historyPrefix(root, { accountId, hostId: placeOf(scope), workspaceId, chatId }) + key.slice(0, 32) : `workspace-${kind}-${key}`;
    const file = path.join(root, `${name}.sealed`);
    const verify = () => {
      if (workspaceScopeKey(scope) !== scopeKey) throw unavailable();
      verifyRoot();
    };
    verify();
    return { file, verify, ...sealed(key) };
  }

  async function editList<T, R>(
    scope: RemoteScope, kind: "queue" | "failed" | "removed", schema: z.ZodType<T[]>, edit: (items: T[]) => R | Promise<R>,
    writable?: () => boolean, room?: number,
  ) {
    const entry = record(scope, kind);
    return serialize(entry.file, async () => {
      entry.verify();
      const original = readPrivateFile(entry.file);
      const items = original === null ? [] : schema.parse((await entry.decode(original)).data);
      const before = JSON.stringify(items);
      entry.verify();
      const result = await edit(items);
      const changed = before !== JSON.stringify(items);
      const next = changed && items.length ? await entry.encode(items, room) : null;
      entry.verify();
      if (readPrivateFile(entry.file) !== original) throw unavailable();
      if (changed) changeDirectory(root, () => {
        if (writable && !writable()) throw unavailable();
        if (next) replace(entry.file, next);
        else {
          remove(entry.file + ".tmp");
          remove(entry.file);
        }
      });
      return result;
    });
  }

  function update<T>(scope: RemoteScope, edit: (items: Row[]) => T | Promise<T>, writable?: () => boolean, room?: number) {
    return editList(scope, "queue", rows, edit, writable, room);
  }

  const draftFile = (chat: ChatOwner) => {
    const key = keyOf("draft", promptQueueKey(chat));
    return { file: path.join(root, `workspace-draft-${key}.sealed`), ...sealed(key) };
  };

  // Persist first. An interrupted move leaves the message where it was and can safely finish again.
  async function comesBack(scope: RemoteScope, items: Row[], { operationId, text, files }: Row): Promise<void> {
    await editList(scope, "failed", failed, drafts => {
      const existing = drafts.find(item => item.operationId === operationId);
      if (existing && existing.text !== text) throw unavailable();
      if (!existing) drafts.push({ operationId, text, ...(files && { files }) });
    });
    items.splice(items.findIndex(item => item.operationId === operationId), 1);
  }

  // Prompts leave in order. A durable uncertain one blocks later deliveries
  // until the caller reconciles that exact operation ID.
  const queue: StoredPromptQueue = {
    chats: (host, sendable) => protect(async () => {
      const chats: { workspaceId: string; chatId: string }[] = [];
      for (const name of readdirSync(root)) {
        const [, kind, key] = queueName.exec(name) ?? [];
        const value = key && readPrivateFile(path.join(root, name));
        if (!kind || !key || !value) continue;
        try {
          if (sendable && kind !== "queue") continue;
          const { data } = await decode(key, value);
          const messages = kind === "queue" ? rows.parse(data) : null;
          const { workspaceId, chatId } = (messages ?? removed.parse(data))[0]!.target;
          if (sendable) {
            const head = nextOf(messages!);
            if (head?.state !== "unsent" || heldFor(head, { ...sendable, bindingGeneration: sendable.binding(workspaceId) ?? head.target.bindingGeneration })) continue;
          }
          if (keyOf(kind, promptQueueKey({ ...host, workspaceId, chatId })) === key && !chats.some(chat => chat.chatId === chatId && chat.workspaceId === workspaceId)) chats.push({ workspaceId, chatId });
        } catch (error) {
          if (error instanceof WorkspaceStorageError && error.code === "locked") throw error;
        }
      }
      return chats;
    }),
    fileIds: () => protect(async () => {
      verifyRoot();
      // Every change puts another file in a record's place.
      const stand = () => JSON.stringify(readdirSync(root).filter(name => namingName.test(name)).map(name => {
        const { ino, mtimeNs } = lstatSync(path.join(root, name), { bigint: true });
        return [name, String(ino), String(mtimeNs)];
      }));
      const before = stand(), ids = new Set<string>();
      for (const [name] of JSON.parse(before) as [string][]) {
        const [, kind, key] = namingName.exec(name)!, value = readPrivateFile(path.join(root, name));
        if (value === null) continue;
        const { data } = await decode(key!, value), messages = kind === "queue" ? rows.parse(data) : kind === "failed" ? failed.parse(data) : [halfWritten.parse(data) as HalfWritten];
        for (const { files = [] } of messages) for (const { attachmentId } of files) ids.add(attachmentId);
      }
      return { ids, unchanged: () => before === stand() };
    }),
    draft: chat => protect(async () => {
      verifyRoot();
      const { file, decode } = draftFile(chat), value = readPrivateFile(file);
      return value === null ? null : await readable(decode(value).then(({ data }): HalfWritten => halfWritten.parse(data)));
    }),
    keepDraft: (chat, draft, writable) => protect(() => {
      const { file, encode } = draftFile(chat);
      return serialize(file, async () => {
        verifyRoot();
        const isNew = readPrivateFile(file) === null;
        if (isNew && !draft) return;
        const value = draft ? await encode(draft.files?.length ? halfWritten.parse(draft) : draft.text) : null;
        verifyRoot();
        changeDirectory(root, () => {
          if (writable && !writable()) throw unavailable();
          if (value) return replace(file, value);
          remove(file + ".tmp");
          remove(file);
        });
        if (!value || !isNew) return;
        const others = readdirSync(root).filter(name => draftName.test(name)).map(name => path.join(root, name)).filter(other => other !== file);
        const age = new Map(others.map(other => [other, lstatSync(other).mtimeMs]));
        for (const old of others.sort((a, b) => age.get(b)! - age.get(a)!).slice(DRAFT_LIMIT - 1)) remove(old);
      });
    }),
    list: scope => protect(async () => {
      const entry = record(scope, "queue");
      for (let attempt = 0; attempt < 3; attempt++) {
        const value = readPrivateFile(entry.file);
        if (value === null) return [];
        const opened = await entry.decode(value);
        const items = rows.parse(opened.data);
        const rotated = opened.shouldReEncrypt ? await entry.encode(items) : null;
        entry.verify();
        if (readPrivateFile(entry.file) !== value) continue;
        if (rotated) {
          await serialize(entry.file, async () => {
            entry.verify();
            if (readPrivateFile(entry.file) === value) changeDirectory(root, () => replace(entry.file, rotated));
          });
          entry.verify();
          if (readPrivateFile(entry.file) !== rotated) continue;
        }
        return items.map(item => {
          const { target: _, ...prompt } = item;
          const held = heldFor(item, scope);
          return held ? { ...prompt, held } : prompt;
        });
      }
      throw unavailable();
    }),
    putUnsent: (scope, input, writable) => protect(async () => {
      const item = prompt.parse(input);
      return update(scope, items => {
        const existing = items.find(row => row.operationId === item.operationId);
        if (existing && existing.state !== "unsent") throw unavailable();
        // Its files go with its text: what an edit took out is gone. What it runs with stays.
        if (existing) Object.assign(existing, { ...item, files: item.files, target: targetOf(scope) });
        else items.push({ ...item, state: "unsent", target: targetOf(scope) });
      }, writable, STATE_ROOM);
    }),
    cancelUnsent: (scope, id, writable) => protect(() => update(scope, items => {
      const index = items.findIndex(item => item.operationId === id && item.state === "unsent");
      if (index < 0) return false;
      items.splice(index, 1);
      return true;
    }, writable)),
    claimUnsent: (scope, id, expectedText, writable, files) => protect(() => update(scope, items => {
      const head = nextOf(items);
      if (!head || head.operationId !== id || head.state !== "unsent" || heldFor(head, scope)) return null;
      if (expectedText !== undefined && head.text !== expectedText) return null;
      if (files && String(files.map(file => file.attachmentId)) !== String((head.files ?? []).map(file => file.attachmentId))) return null;
      head.state = "uncertain";
      const { state: _, target: _target, receiptHeld: _held, ...claimed } = head;
      return Object.freeze(claimed);
    }, writable)),
    restoreUnsent: (scope, id) => protect(() => update(scope, items => {
      const sent = uncertain(items, id);
      if (sent && !sent.receiptHeld) sent.state = "unsent";
    })),
    noteReceipt: (scope, id) => protect(() => update(scope, items => {
      const sent = uncertain(items, id);
      if (sent) sent.receiptHeld = true;
    })),
    noteWaiting: (scope, id) => protect(() => update(scope, items => {
      const sent = uncertain(items, id);
      if (sent) Object.assign(sent, { state: "waiting", receiptHeld: true });
    })),
    changeWaiting: (scope, input) => protect(async () => {
      const item: Row = { ...prompt.parse(input), state: "waiting", receiptHeld: true, target: targetOf(scope) };
      return update(scope, items => {
        const at = items.findIndex(row => row.operationId === item.replaces && row.state === "waiting");
        if (at < 0) items.splice(items.filter(row => row.state === "waiting").length, 0, item);
        else items[at] = item;
      }, undefined, STATE_ROOM);
    }),
    canRetry: (scope, id) => protect(() => update(scope, items => {
      const sent = uncertain(items, id);
      return !!sent && !sent.receiptHeld && !heldFor(sent, scope);
    })),
    dismissUncertain: (scope, id, writable) => protect(() => update(scope, items => {
      const sent = uncertain(items, id);
      if (!sent) return false;
      items.splice(items.indexOf(sent), 1);
      return true;
    }, writable)),
    removeUncertain: (scope, id, writable) => protect(() => update(scope, async items => {
      const sent = uncertain(items, id);
      if (!sent) return false;
      // First what its computer has to hear, then what stands here.
      await editList(scope, "removed", removed, rows => { if (!rows.some(row => row.operationId === id)) rows.push({ operationId: id, target: sent.target }); }, writable);
      items.splice(items.indexOf(sent), 1);
      return true;
    }, writable)),
    removed: scope => protect(() => editList(scope, "removed", removed, rows => rows.map(row => row.operationId))),
    settleRemoved: (scope, id) => protect(() => editList(scope, "removed", removed, rows => {
      const index = rows.findIndex(row => row.operationId === id);
      if (index >= 0) rows.splice(index, 1);
    })),
    retainFailedDraft: (scope, id) => protect(() => update(scope, async items => {
      const sent = items.find(item => item.operationId === id);
      if (sent?.receiptHeld) await comesBack(scope, items, sent);
    })),
    returnUnsent: (scope, id) => protect(() => update(scope, async items => {
      const unsent = items.find(item => item.operationId === id && item.state === "unsent");
      if (unsent) await comesBack(scope, items, unsent);
    })),
    failedDrafts: scope => protect(() => editList(scope, "failed", failed, drafts => drafts)),
    dismissFailedDraft: (scope, id, writable) => protect(() => editList(scope, "failed", failed, drafts => {
      const index = drafts.findIndex(item => item.operationId === id);
      if (index < 0) return false;
      drafts.splice(index, 1);
      return true;
    }, writable)),
    settle: (scope, id) => protect(() => update(scope, items => {
      const index = items.findIndex(item => item.operationId === id && item.state !== "unsent");
      if (index >= 0) items.splice(index, 1);
    })),
  };

  function changeHistory<T>(operation: () => T): T {
    const release = lock(path.join(root, "workspace-history"));
    try { return changeDirectory(root, operation); }
    finally { release(); }
  }

  /** Room for `keep`, which may be older than another page. Needs no keychain. */
  function trim(keep?: string) {
    const names = readdirSync(root);
    for (const name of names) {
      if (name.endsWith(".tmp") && historyName.test(name.slice(0, -4))) remove(path.join(root, name));
    }
    let count = 0, bytes = 0;
    const kept = names.filter(name => historyName.test(name)).map(name => {
      const file = path.join(root, name);
      const { mtimeMs, mtimeNs, size } = lstatSync(file, { bigint: true });
      return { file, at: Number(mtimeMs), order: file === keep ? null : mtimeNs, size: Number(size) };
    }).sort((a, b) => a.order === null ? -1 : b.order === null ? 1 : Number(b.order - a.order));
    for (const { file, at, size } of kept) {
      count += 1;
      bytes += size;
      if (count > HISTORY_LIMIT || bytes > HISTORY_BYTES || now() - at > HISTORY_AGE_MS) remove(file);
    }
  }

  /** A clock set back would open an organization's page past its end. */
  const opens = ({ savedAt, openUntil }: z.infer<typeof saved>) =>
    openUntil === undefined || (now() >= savedAt && now() < openUntil);

  function save(file: string, value: string, savedAt: number) {
    replace(file, value);
    utimesSync(file, savedAt / 1000, savedAt / 1000);
  }

  // Only explicitly stored history is cached. Purge needs no Keychain and
  // invalidates even a first write still waiting for encryption.
  const marker = path.join(root, HISTORY_OFF);
  const kept = () => readPrivateFile(marker) === null;
  const removeAll = (prefix: string, except: readonly string[] = []) => {
    for (const name of readdirSync(root)) if (name.startsWith(prefix) && !except.includes(path.join(root, name))) remove(path.join(root, name));
  };
  async function held(owner: HistoryOwner) {
    if (!kept()) return [];
    changeHistory(() => trim());
    const prefix = historyPrefix(root, owner);
    const rows: z.infer<typeof saved>[] = [];
    for (const name of readdirSync(root)) {
      if (!name.startsWith(prefix) || !historyName.test(name)) continue;
      try {
        const value = readPrivateFile(path.join(root, name));
        if (value === null) continue;
        const row = saved.parse((await decode(null, value)).data);
        if (record(row.scope, "history").file === path.join(root, name)) rows.push(row);
      } catch (error) {
        if (error instanceof WorkspaceStorageError && error.code === "locked") throw error;
      }
    }
    return rows;
  }
  /** Removing the ticket cancels a write still waiting for encryption. */
  async function writeUnlessCleared(file: string, encode: () => Promise<string | undefined>, write: (value: string | undefined) => void) {
    const ticket = file + ".pending", nonce = randomUUID();
    changeHistory(() => replace(ticket, nonce));
    let value: string | undefined;
    try { value = await encode(); }
    finally {
      verifyRoot();
      changeHistory(() => {
        if (readPrivateFile(ticket) !== nonce) return;
        remove(ticket);
        write(value);
      });
    }
  }
  const cache: StoredHistoryCache = {
    kept,
    keep: on => changeHistory(() => {
      if (on) return remove(marker);
      replace(marker, "off");
      removeAll(HISTORY);
    }),
    tidy: () => changeHistory(() => kept() ? trim() : removeAll(HISTORY)),
    clear: (owner, except = []) => changeHistory(() => removeAll(historyPrefix(root, owner), except.map(scope => record(scope, "history").file))),
    usage: owner => {
      const prefix = historyPrefix(root, owner);
      const sizes = readdirSync(root).filter(name => name.startsWith(prefix) && historyName.test(name)).map(name => lstatSync(path.join(root, name)).size);
      return { count: sizes.length, bytes: sizes.reduce((sum, size) => sum + size, 0) };
    },
    saved: owner => protect(async () => (await held(owner)).map(row => row.scope)),
    named: owner => protect(async () => (await held(owner)).flatMap(row => row.names && opens(row)
      ? [{ scope: row.scope, names: row.names, savedAt: row.savedAt, ...(row.openUntil !== undefined && { openUntil: row.openUntil }) }] : [])),
    read: scope => protect(async () => {
      const entry = record(scope, "history");
      const value = kept() ? readPrivateFile(entry.file) : null;
      if (value === null) return null;
      const opened = await entry.decode(value);
      const held = saved.parse(opened.data);
      const old = now() - held.savedAt > HISTORY_AGE_MS;
      const rotated = !old && opened.shouldReEncrypt ? await entry.encode(held) : null;
      entry.verify();
      if (readPrivateFile(entry.file) !== value) return null;
      if (old || rotated) changeHistory(() => {
        if (readPrivateFile(entry.file) !== value) throw unavailable();
        if (rotated) save(entry.file, rotated, held.savedAt);
        else remove(entry.file);
      });
      return old || !opens(held) ? null : { ...held.page, ...(held.shown && { shown: held.shown }) } as SavedPage;
    }),
    renew: (scope, openUntil) => protect(async () => {
      const entry = record(scope, "history");
      const value = kept() ? readPrivateFile(entry.file) : null;
      if (value === null) return;
      const { openUntil: before, ...held } = saved.parse((await entry.decode(value)).data);
      if (before === openUntil) return;
      if (before === undefined) return changeHistory(() => remove(entry.file));
      const renewed = await entry.encode({ ...held, openUntil });
      entry.verify();
      changeHistory(() => { if (readPrivateFile(entry.file) === value) save(entry.file, renewed, held.savedAt); });
    }),
    store: (scope, { shown, ...input }, { openUntil, names } = {}) => protect(async () => {
      if (!kept()) return;
      const savedAt = now();
      const data = saved.parse({ scope, page: input, shown, savedAt, openUntil, names });
      const entry = record(scope, "history");
      await writeUnlessCleared(entry.file, () => entry.encode(data), value => {
        entry.verify();
        if (!value || !kept()) return;
        readPrivateFile(entry.file);
        save(entry.file, value, savedAt);
        trim(entry.file);
      });
    }),
    purge: scope => protect(async () => {
      const { file } = record(scope, "history");
      changeHistory(() => {
        remove(file + ".pending");
        remove(file + ".pending.tmp");
        remove(file + ".tmp");
        remove(file);
      });
    }),
  };
  const namesPrefix = (accountId: string, hostId?: string) => ownedPrefix(root, NAMES, "names", [accountId, hostId]);
  const namesFile = ({ accountId, hostId }: HostOwner) => {
    const key = keyOf("names", JSON.stringify([accountId, hostId]));
    return { file: path.join(root, `${namesPrefix(accountId, hostId)}${key.slice(0, 32)}.sealed`), ...sealed(key) };
  };
  async function readNames(owner: HostOwner) {
    const { file, decode } = namesFile(owner), value = readPrivateFile(file);
    if (value === null) return null;
    const { data, shouldReEncrypt } = await decode(value), list = savedWorkspaces.parse(data);
    if (list.accountId !== owner.accountId || list.hostId !== owner.hostId) throw unavailable();
    return { list, shouldReEncrypt };
  }
  const readable = <T>(read: Promise<T>) => read.catch(error => {
    if (error instanceof WorkspaceStorageError && error.code === "locked") throw error;
    return null;
  });
  const names: StoredWorkspaceNames = {
    list: accountId => protect(async () => {
      verifyRoot();
      const prefix = namesPrefix(accountId), lists: SavedWorkspaces[] = [];
      for (const name of readdirSync(root)) {
        if (!name.startsWith(prefix) || !namesName.test(name)) continue;
        const list = await readable((async () => {
          const value = readPrivateFile(path.join(root, name));
          return value === null ? null : savedWorkspaces.parse((await decode(null, value)).data);
        })());
        if (list?.accountId === accountId && namesFile(list).file === path.join(root, name)) lists.push(list);
      }
      return lists;
    }),
    update: (owner, change) => protect(() => {
      const { file, encode } = namesFile(owner);
      return serialize(file, () => writeUnlessCleared(file, async () => {
        verifyRoot();
        const before = await readable(readNames(owner)), next = change(before?.list ?? null);
        if (!next) return;
        const written = savedWorkspaces.parse({ savedAt: now(), ...next, ...owner });
        if (before && !before.shouldReEncrypt && isDeepStrictEqual({ ...before.list, savedAt: 0 }, { ...written, savedAt: 0 })) return;
        return encode(written);
      }, value => { if (value) replace(file, value); }));
    }),
    clear: ({ accountId, hostId }) => changeHistory(() => removeAll(namesPrefix(accountId, hostId))),
  };
  const forgetHost = ({ accountId, hostId }: HostOwner) => {
    names.clear({ accountId, hostId });
    cache.clear({ accountId, hostId });
  };
  return { queue, cache, names, forgetHost, vault: { root, verifyRoot, keyOf, sealed } };
}
