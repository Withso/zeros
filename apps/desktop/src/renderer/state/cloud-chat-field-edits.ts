import { sameChatField } from "./chat-reconciliation";
import { threadToRow } from "./chat-row-wire";
import type { ChatThread } from "./store";

/** Fields a cloud worker applies by name (`chats.edit`). */
export const CHAT_EDIT_FIELDS = ["title", "pinned", "archived", "agentId", "agentName", "model", "effort", "fast", "permissionMode",
  "lastModeId", "prePlanModeId", "additionalDirectories", "sourceChatId"] as const;
export type ChatEditField = typeof CHAT_EDIT_FIELDS[number];
const SELECTION_FIELDS: readonly ChatEditField[] = ["agentId", "agentName", "model", "effort", "fast"];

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
  return { status: result.status === "deleted" || result.status === "invalid" ? result.status : "unknown" };
}

export const EDIT_RETRY_MS = 1_000;
export const EDIT_RETRY_MAX_MS = 30_000;

/** `waiting`: it failed and is resent only by the paced retry. */
interface Frozen { request: ChatEditRequest; values: Map<ChatEditField, ChatThread>; inFlight: boolean; waiting: boolean }
interface Pending {
  /** Each field the user set, as the renderer row it came from; shown until a worker row shows it. */
  values: Map<ChatEditField, ChatThread>;
  /** Set but not yet in a request, and what those selection fields were set against. */
  unsent: Set<ChatEditField>;
  expect: ChatEditExpectation;
  /** The newest renderer time; `touch` while no request carries it yet. */
  updatedAt: number;
  touch: boolean;
  /** The one request out for this chat. It is retried exactly as sent until the worker answers it. */
  frozen?: Frozen;
  /** Answered requests, each kept until a worker row the renderer is given carries its revision. */
  accepted: { revision: number; values: Map<ChatEditField, ChatThread> }[];
}

/** A cloud chat's field edits from the moment the user makes them until a worker row shows them. Each is sent by
 * name (never a whole row, never filtered by either device's clock) under this launch's writer ID and a sequence
 * the worker applies once; it is shown over any worker row that predates it, so nothing the user set is lost to,
 * or reverted by, a stale read, a retry, or another device's edit of another field. */
export class CloudChatEdits {
  private pending = new Map<string, Pending>();
  private sequence = 0;
  private readonly writer: string;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private retryMs = EDIT_RETRY_MS;
  private generation = 0;

  constructor(private readonly io: {
    send(requests: ChatEditRequest[]): Promise<ChatEditOutcome[]>;
    /** The worker row and the renderer row a chat's edits are sent against now. */
    rows(chatId: string): { base: ChatThread; row: ChatThread } | undefined;
    /** What the renderer shows for some chat is no longer `view` of its worker row. */
    refresh(): void;
    /** A workspace's worker does not take field edits; its chats go back to whole-row writes. */
    unsupported(folder: string): void;
    warn(message: string, error: unknown): void;
    newId(): string;
  }) { this.writer = io.newId(); }

  reset(): void {
    this.generation++;
    clearTimeout(this.retry);
    this.retry = undefined;
    this.retryMs = EDIT_RETRY_MS;
    this.pending.clear();
  }

  /** What the renderer shows for a chat whose worker row is `base`. */
  view(base: ChatThread): ChatThread {
    const pending = this.pending.get(base.id);
    if (!pending) return base;
    const view: Record<string, unknown> = { ...base, updatedAt: Math.max(base.updatedAt, pending.updatedAt) };
    for (const [field, row] of pending.values) view[field] = row[field];
    return view as unknown as ChatThread;
  }

  /** Records what the user changed: `row` is the renderer's copy now, `before` what it showed after the last worker
   * row was applied (so a hydration or migration of that row is never mistaken for an edit). Returns whether
   * anything changed. A row from before that worker row (a stale render) records nothing. */
  capture(row: ChatThread, before: ChatThread): boolean {
    if ((row.revision ?? 0) < (before.revision ?? 0)) return false;
    const changed = CHAT_EDIT_FIELDS.filter(field => !sameChatField(field, row, before));
    const touched = row.updatedAt > before.updatedAt;
    if (!changed.length && !touched) return false;
    const pending: Pending = this.pending.get(row.id) ??
      { values: new Map(), unsent: new Set(), expect: {}, updatedAt: 0, touch: false, accepted: [] };
    // A provider change carries its whole selection and a model change its configuration, each against the
    // provider it replaced; an effort or Fast change alone is made against the provider and model shown.
    const selection: ChatEditField[] = changed.includes("agentId") || changed.includes("agentName") ? [...SELECTION_FIELDS]
      : changed.includes("model") ? ["model", "effort", "fast"] : changed.filter(field => field === "effort" || field === "fast");
    if (selection.length) {
      pending.expect.agentId ??= before.agentId ?? null;
      if (selection.includes("model") || pending.unsent.has("model")) delete pending.expect.model;
      else pending.expect.model ??= before.model ?? null;
    }
    for (const field of [...changed.filter(field => !SELECTION_FIELDS.includes(field)), ...selection]) {
      pending.values.set(field, row); pending.unsent.add(field);
    }
    if (touched) { pending.updatedAt = Math.max(pending.updatedAt, row.updatedAt); pending.touch = true; }
    this.pending.set(row.id, pending);
    return true;
  }

  /** A worker row given to the renderer: what it shows as accepted is no longer shown over it. Returns whether a
   * value the renderer showed was dropped for a different one. */
  settle(base: ChatThread): boolean {
    const pending = this.pending.get(base.id);
    if (!pending) return false;
    let differs = false;
    pending.accepted = pending.accepted.filter(sent => {
      if (sent.revision > (base.revision ?? 0)) return true;
      for (const [field, row] of sent.values) {
        if (pending.values.get(field) !== row || pending.unsent.has(field) || pending.frozen?.values.get(field) === row) continue;
        pending.values.delete(field);
        differs ||= !sameChatField(field, row, base);
      }
      return false;
    });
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
      if (!pending.frozen) {
        if (!pending.unsent.size && !pending.touch) continue;
        const rows = this.io.rows(chatId);
        if (!rows) continue;
        const values = new Map([...pending.unsent].map(field => [field, pending.values.get(field)!] as const));
        const merged: Record<string, unknown> = { ...rows.base };
        for (const [field, row] of values) merged[field] = row[field];
        const selected = [...values.keys()].some(field => SELECTION_FIELDS.includes(field));
        pending.frozen = { values, inFlight: false, waiting: false, request: { writer: this.writer, sequence: ++this.sequence, fields: [...values.keys()],
          updatedAt: Math.max(pending.updatedAt, rows.base.updatedAt), ...(selected ? { expect: { ...pending.expect } } : {}),
          values: merged as unknown as ChatThread, row: rows.row, previous: rows.base } };
        pending.unsent.clear(); pending.expect = {}; pending.touch = false;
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
          const accepted = new Map(frozen.values);
          for (const field of outcome.refused ?? []) {
            accepted.delete(field);
            if (pending.values.get(field) === frozen.values.get(field)) { pending.values.delete(field); refresh = true; }
          }
          pending.accepted.push({ revision: outcome.revision, values: accepted });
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
    if (!pending.frozen && !pending.accepted.length && !pending.values.size && !pending.unsent.size && !pending.touch) this.pending.delete(chatId);
  }
}
