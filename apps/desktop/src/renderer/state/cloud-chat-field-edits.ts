import { getSetting, setSetting } from "../platform/settings";
import { sameChatField } from "./chat-reconciliation";
import { threadToRow } from "./chat-row-wire";
import type { ChatThread } from "./store";

/** Fields a cloud worker applies by name (`chats.edit`). */
export const CHAT_EDIT_FIELDS = ["title", "pinned", "archived", "agentId", "agentName", "model", "effort", "fast", "permissionMode",
  "lastModeId", "prePlanModeId", "additionalDirectories", "sourceChatId"] as const;
export type ChatEditField = typeof CHAT_EDIT_FIELDS[number];
const SELECTION_FIELDS: readonly ChatEditField[] = ["agentId", "agentName", "model", "effort", "fast"];
/** The most entries the worker accepts in one `chats.edit`. */
export const CHAT_EDITS_PER_REQUEST = 500;

/** The provider and model an edit of the provider selection was made against. */
export interface ChatEditExpectation { agentId?: string | null; model?: string | null }
/** One chat's edit as sent. `values` holds the named fields (other fields are the worker row's); `row` is the
 * renderer's row and `previous` the worker row, for the provider identity clear that accompanies an edit. */
export interface ChatEditRequest {
  writer: string; sequence: number; fields: ChatEditField[]; updatedAt: number; expect?: ChatEditExpectation;
  values: ChatThread; row: ChatThread; previous: ChatThread;
}
/** `failed`: not known to have arrived, so it is retried as sent. `unsupported`: the worker predates `chats.edit`. */
export type ChatEditOutcome =
  | { status: "applied" | "already"; revision: number; refused?: ChatEditField[] }
  | { status: "deleted" | "unknown" | "invalid" | "failed" | "unsupported" };

/** A request as `chats.edit` carries it: the named fields' wire values and nothing else of the row. */
export function chatEditEntry(request: ChatEditRequest): Record<string, unknown> & { id: string; folder: string } {
  const wire = threadToRow(request.values) as unknown as Record<string, unknown>;
  return { id: request.values.id, folder: request.values.folder, writer: request.writer, sequence: request.sequence,
    fields: request.fields, updatedAt: request.updatedAt, ...(request.expect ? { expect: request.expect } : {}),
    ...Object.fromEntries(request.fields.map(field => [field, wire[field]])) };
}

/** A worker's reply to one entry. */
export function chatEditOutcome(result: { status: string; revision?: number; refused?: string[] }): ChatEditOutcome {
  if ((result.status === "applied" || result.status === "already") && result.revision !== undefined) {
    const refused = (result.refused ?? []).filter((field): field is ChatEditField => (CHAT_EDIT_FIELDS as readonly string[]).includes(field));
    return { status: result.status, revision: result.revision, ...(refused.length ? { refused } : {}) };
  }
  return { status: result.status === "deleted" || result.status === "invalid" || result.status === "failed" ? result.status : "unknown" };
}

const WRITER_KEY = "cloud-chat-edit-writer", SEQUENCE_KEY = "cloud-chat-edit-sequence";
let writer: string | undefined, lastSequence: number | undefined;
/** This installation's writer of cloud chat edits; a worker applies each of its sequences once per chat. */
export function cloudChatEditWriter(): string {
  writer ??= getSetting<string | null>(WRITER_KEY, null) ?? (() => {
    const id = crypto.randomUUID();
    setSetting(WRITER_KEY, id);
    return id;
  })();
  return writer;
}
/** Increasing across launches even if storing it fails: never below the clock in milliseconds. */
export function nextCloudChatEditSequence(): number {
  lastSequence = Math.max((lastSequence ?? getSetting<number>(SEQUENCE_KEY, 0)) + 1, Date.now());
  setSetting(SEQUENCE_KEY, lastSequence);
  return lastSequence;
}

export const EDIT_RETRY_MS = 1_000;
export const EDIT_RETRY_MAX_MS = 30_000;

/** `waiting`: it failed and is resent only by the paced retry. */
interface Frozen { request: ChatEditRequest; values: Map<ChatEditField, ChatThread>; inFlight: boolean; waiting: boolean }
interface Pending {
  /** Each field the user set, as the row it came from; shown over worker rows until one shows it. */
  values: Map<ChatEditField, ChatThread>;
  /** Set but not yet in a request. */
  unsent: Set<ChatEditField>;
  /** The newest time the user's actions gave the row; `touch` while no request carries it yet. */
  updatedAt: number;
  touch: boolean;
  /** The one request out for this chat. It is retried exactly as sent until the worker answers it. */
  frozen?: Frozen;
  /** What answered requests set, and the newest revision among them; kept until a worker row carries it. */
  accepted?: { revision: number; values: Map<ChatEditField, ChatThread> };
}

/** A cloud chat's field edits, from the user's action until a worker row shows them. Only an action records one
 * (never a snapshot, cache or the store's normalization). Each is sent by name (never a whole row, never filtered by
 * either device's clock) under this installation's writer ID and a sequence the worker applies once; it is shown
 * over any worker row that predates it, so a stale read, a retry or another device's edit of another field neither
 * loses nor reverts it. */
export class CloudChatEdits {
  private pending = new Map<string, Pending>();
  private retry: ReturnType<typeof setTimeout> | undefined;
  private retryMs = EDIT_RETRY_MS;
  private generation = 0;

  constructor(private readonly io: {
    send(requests: ChatEditRequest[]): Promise<ChatEditOutcome[]>;
    /** The worker row a chat's edits are sent against and the renderer's row, while its workspace takes field
     * edits from this desktop now; otherwise undefined and nothing is sent. */
    rows(chatId: string): { base: ChatThread; row: ChatThread } | undefined;
    /** What the renderer shows for some chat is no longer its worker row with these edits. */
    refresh(): void;
    /** A workspace's worker does not take field edits. */
    unsupported(folder: string): void;
    warn(message: string, error: unknown): void;
    /** This installation's writer ID and its next sequence, both durable across launches. */
    writer(): string;
    nextSequence(): number;
  }) {}

  reset(): void {
    this.generation++;
    clearTimeout(this.retry);
    this.retry = undefined;
    this.retryMs = EDIT_RETRY_MS;
    this.pending.clear();
  }

  has(chatId: string): boolean { return this.pending.has(chatId); }

  /** What the renderer shows for a chat whose worker row is `base`. */
  view(base: ChatThread): ChatThread {
    const pending = this.pending.get(base.id);
    if (!pending) return base;
    const view: Record<string, unknown> = { ...base, updatedAt: Math.max(base.updatedAt, pending.updatedAt) };
    for (const [field, row] of pending.values) view[field] = row[field];
    return view as unknown as ChatThread;
  }

  /** Records a user's action on a chat: what it changed from `before` to `after`, less `skip` (fields another
   * route carries). A provider switch takes its whole selection and the posture it set; a model pick its
   * configuration. Returns whether anything was recorded. */
  record(before: ChatThread, after: ChatThread, skip: ReadonlySet<ChatEditField> = new Set()): boolean {
    const changed = CHAT_EDIT_FIELDS.filter(field => !skip.has(field) && !sameChatField(field, before, after));
    const touched = after.updatedAt > before.updatedAt;
    if (!changed.length && !touched) return false;
    const switched = changed.includes("agentId") || changed.includes("agentName");
    const fields = new Set<ChatEditField>(changed);
    if (switched) for (const field of SELECTION_FIELDS) fields.add(field);
    else if (changed.includes("model")) for (const field of ["effort", "fast"] as const) fields.add(field);
    const pending: Pending = this.pending.get(after.id) ?? { values: new Map(), unsent: new Set(), updatedAt: 0, touch: false };
    for (const field of fields) { pending.values.set(field, after); pending.unsent.add(field); }
    if (touched) { pending.updatedAt = Math.max(pending.updatedAt, after.updatedAt); pending.touch = true; }
    this.pending.set(after.id, pending);
    return true;
  }

  /** A worker row given to the renderer: what it shows as accepted is no longer shown over it. Returns whether a
   * value the renderer showed was dropped for a different one. */
  settle(base: ChatThread): boolean {
    const pending = this.pending.get(base.id);
    if (!pending) return false;
    let differs = false;
    if (pending.accepted && pending.accepted.revision <= (base.revision ?? 0)) {
      for (const [field, row] of pending.accepted.values) {
        if (pending.values.get(field) !== row || pending.unsent.has(field) || pending.frozen?.values.get(field) === row) continue;
        pending.values.delete(field);
        differs ||= !sameChatField(field, row, base);
      }
      pending.accepted = undefined;
    }
    if (!pending.touch && !pending.frozen && pending.updatedAt <= base.updatedAt) pending.updatedAt = 0;
    this.drop(base.id, pending);
    return differs;
  }

  forget(chatId: string): void { this.pending.delete(chatId); }
  forgetWhere(match: (chatId: string) => boolean): void { for (const chatId of [...this.pending.keys()]) if (match(chatId)) this.pending.delete(chatId); }

  /** Sends each chat's request: the one still unanswered exactly as before (a failed one only on `retrying`),
   * otherwise its unsent edits. */
  flush(retrying = false): void {
    const batch: { chatId: string; pending: Pending; frozen: Frozen }[] = [];
    for (const [chatId, pending] of this.pending) {
      if (pending.frozen?.inFlight || (pending.frozen?.waiting && !retrying)) continue;
      // Checked on every send: the workspace may have stopped taking this desktop's edits since.
      const rows = this.io.rows(chatId);
      if (!rows) continue;
      if (!pending.frozen) {
        if (!pending.unsent.size && !pending.touch) continue;
        const values = new Map([...pending.unsent].map(field => [field, pending.values.get(field)!] as const));
        const merged: Record<string, unknown> = { ...rows.base };
        for (const [field, row] of values) merged[field] = row[field];
        // Against what the worker last showed with this desktop's accepted edits: its canonical values, not a
        // display normalization of them.
        const shown: Record<string, unknown> = { ...rows.base };
        for (const [field, row] of pending.values) if (!pending.unsent.has(field)) shown[field] = row[field];
        const selected = [...values.keys()].filter(field => SELECTION_FIELDS.includes(field));
        const expect: ChatEditExpectation | undefined = !selected.length ? undefined
          : { agentId: (shown.agentId as string | null | undefined) ?? null, ...(values.has("model") ? {} : { model: (shown.model as string | null | undefined) ?? null }) };
        const fields = [...values.keys()];
        pending.frozen = { values, inFlight: false, waiting: false, request: { writer: this.io.writer(), sequence: this.io.nextSequence(),
          fields, updatedAt: Math.max(pending.updatedAt, rows.base.updatedAt), ...(expect ? { expect } : {}),
          values: merged as unknown as ChatThread, row: rows.row, previous: rows.base } };
        pending.unsent.clear(); pending.touch = false;
      }
      pending.frozen.inFlight = true; pending.frozen.waiting = false;
      batch.push({ chatId, pending, frozen: pending.frozen });
    }
    if (!batch.length) return;
    const generation = this.generation;
    const settled = (outcomes: ChatEditOutcome[]) => {
      if (generation !== this.generation) return;
      let refresh = false, failed = false;
      batch.forEach(({ chatId, pending, frozen }, index) => {
        const outcome = outcomes[index] ?? { status: "failed" as const };
        frozen.inFlight = false;
        if (this.pending.get(chatId) !== pending || pending.frozen !== frozen) return;
        if (outcome.status === "failed") { frozen.waiting = failed = true; return; }
        pending.frozen = undefined;
        if (outcome.status === "unsupported") { this.io.unsupported(frozen.request.values.folder); return; }
        if (outcome.status === "applied" || outcome.status === "already") {
          const accepted = new Map([...(pending.accepted?.values ?? []), ...frozen.values]);
          for (const field of outcome.refused ?? []) {
            accepted.delete(field);
            if (pending.values.get(field) === frozen.values.get(field)) { pending.values.delete(field); refresh = true; }
          }
          // One receipt per chat: the newest revision covers every answered edit before it.
          pending.accepted = { revision: Math.max(outcome.revision, pending.accepted?.revision ?? 0), values: accepted };
          // The worker row may already be here (published before the reply, or a no-op with no notice).
          const base = this.io.rows(chatId)?.base;
          if (base) refresh = this.settle(base) || refresh;
          else this.drop(chatId, pending);
        } else {
          // Deleted, unknown or malformed: the worker kept its row; stop showing what was sent.
          for (const [field, row] of frozen.values) if (pending.values.get(field) === row) { pending.values.delete(field); refresh = true; }
          if (outcome.status !== "deleted") this.io.warn("[Zeros] A cloud chat edit was not saved:", new Error(`Chat edit ${outcome.status}`));
          this.drop(chatId, pending);
        }
      });
      if (refresh) this.io.refresh();
      if (failed) this.scheduleRetry(); else this.retryMs = EDIT_RETRY_MS;
      // Edits made while this request was out go next.
      this.flush();
    };
    this.io.send(batch.map(entry => entry.frozen.request)).then(settled, (error: unknown) => {
      if (generation !== this.generation) return;
      this.io.warn("[Zeros] Cloud chat edits failed; retrying:", error);
      settled(batch.map(() => ({ status: "failed" })));
    });
  }

  private scheduleRetry(): void {
    if (this.retry) return;
    this.retry = setTimeout(() => { this.retry = undefined; this.flush(true); }, this.retryMs);
    this.retryMs = Math.min(this.retryMs * 2, EDIT_RETRY_MAX_MS);
  }

  private drop(chatId: string, pending: Pending): void {
    if (!pending.frozen && !pending.accepted && !pending.values.size && !pending.unsent.size && !pending.touch) this.pending.delete(chatId);
  }
}
