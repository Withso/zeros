import type {
  AgentMessage,
  AgentTextMessage,
  AgentTextMessageAttachment,
  MessageContentSegment,
} from "@zeros/protocol/agent-messages";
import type { ContentBlock } from "../../platform/bridge/agent-events";
import { isQueuePauseReason, type QueuePauseReason } from "./send-queue";

export interface SteeringAttempt {
  agentId: string;
  sessionId: string;
  attemptId: string;
  turnId?: string;
}

/** Pending Codex attempts are reconciled with their original execution before
 * the restored message can be edited or sent again. */
export interface LocalQueuedPrompt {
  steerRequest?: SteeringAttempt;
  bubbleId: string;
  createdAt: number;
  text: string;
  displayText?: string;
  attachments?: ContentBlock[];
  bubbleAttachments?: AgentTextMessageAttachment[];
  segments?: MessageContentSegment[];
  autoAction?: string;
}

type QueuedArgs = readonly [
  chatId: string,
  text: string,
  displayText?: string,
  attachments?: ContentBlock[],
  bubbleAttachments?: AgentTextMessageAttachment[],
  segments?: MessageContentSegment[],
  autoAction?: string,
  ...rest: unknown[],
];

/** The durable part of a queued send: the payload `sendPrompt` receives. */
export function localQueuedPrompt(
  entry: { bubbleId: string; args: QueuedArgs; steerRequest?: SteeringAttempt },
  messages: readonly AgentMessage[],
): LocalQueuedPrompt {
  const [, text, displayText, attachments, bubbleAttachments, segments, autoAction] = entry.args;
  const bubble = messages.find((message) => message.id === entry.bubbleId);
  return {
    bubbleId: entry.bubbleId,
    ...(entry.steerRequest?.agentId === "codex" ? { steerRequest: entry.steerRequest } : {}),
    createdAt: bubble?.createdAt ?? Date.now(),
    text,
    ...(displayText !== undefined ? { displayText } : {}),
    ...(attachments?.length ? { attachments } : {}),
    ...(bubbleAttachments?.length ? { bubbleAttachments } : {}),
    ...(segments?.length ? { segments } : {}),
    ...(autoAction ? { autoAction } : {}),
  };
}

/** Saved entries this chat does not already show or hold, as the queue
 * entries and greyed bubbles a live enqueue would have produced. */
export function restoredLocalQueue(
  chatId: string,
  saved: readonly LocalQueuedPrompt[],
  known: ReadonlySet<string>,
): {
  entries: Array<{ bubbleId: string; steerRequest?: SteeringAttempt; receiptOnly?: boolean; args: [string, string, string?, ContentBlock[]?, AgentTextMessageAttachment[]?, MessageContentSegment[]?, string?] }>;
  bubbles: AgentTextMessage[];
} {
  const fresh = saved.filter((entry) => !known.has(entry.bubbleId));
  return {
    entries: fresh.map((entry) => ({
      bubbleId: entry.bubbleId,
      ...(entry.steerRequest ? { steerRequest: entry.steerRequest, receiptOnly: true } : {}),
      args: [chatId, entry.text, entry.displayText, entry.attachments, entry.bubbleAttachments, entry.segments, entry.autoAction],
    })),
    bubbles: fresh.map((entry) => ({
      id: entry.bubbleId,
      kind: "text",
      role: "user",
      text: entry.displayText ?? entry.text,
      createdAt: entry.createdAt,
      queued: true,
      ...(entry.steerRequest ? { queuedDelivery: "unconfirmed" as const, steeredTurnId: entry.steerRequest.turnId } : {}),
      queuedEditable:
        !entry.autoAction &&
        !/^\s*<(?:from_previous_chat|context_handoff)/.test(entry.text),
      ...(entry.bubbleAttachments?.length ? { attachments: entry.bubbleAttachments } : {}),
      ...(entry.segments?.length ? { segments: entry.segments } : {}),
      ...(entry.autoAction ? { autoAction: entry.autoAction } : {}),
    })),
  };
}

interface Row {
  chatId: string;
  entries: LocalQueuedPrompt[];
  updatedAt: number;
  /** Absent in rows saved before pause reasons, and while the queue flows. */
  pauseReason?: QueuePauseReason;
}

export interface LocalQueueSnapshot {
  entries: LocalQueuedPrompt[];
  pauseReason?: QueuePauseReason;
}

/** Local queued follow-ups kept outside renderer memory, so quitting or
 * reloading Zeros does not discard them. Cloud chats keep their own server
 * queue and durable prompt journal; they are never written here. */
export interface LocalQueueJournal {
  read(chatId: string): Promise<LocalQueueSnapshot>;
  /** Replaces the chat's saved queue; an empty list removes it. */
  write(chatId: string, entries: LocalQueuedPrompt[], pauseReason?: QueuePauseReason): Promise<void>;
}

const RETAIN_MS = 30 * 24 * 60 * 60_000;
const MAX_CHATS = 200;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;

function rowBytes(row: Row): number {
  return JSON.stringify(row.entries).length;
}

/** Oldest rows go first once the journal is over its age, count or size cap. */
function prune(rows: Row[], now: number): string[] {
  const doomed = new Set(
    rows.filter((row) => now - row.updatedAt > RETAIN_MS).map((row) => row.chatId),
  );
  let bytes = 0;
  let kept = 0;
  for (const row of [...rows].sort((a, b) => b.updatedAt - a.updatedAt)) {
    if (doomed.has(row.chatId)) continue;
    bytes += rowBytes(row);
    kept += 1;
    if (kept > MAX_CHATS || bytes > MAX_TOTAL_BYTES) doomed.add(row.chatId);
  }
  return [...doomed];
}

function validEntry(value: unknown): value is LocalQueuedPrompt {
  const entry = value as Partial<LocalQueuedPrompt> | null;
  return (
    !!entry &&
    typeof entry.bubbleId === "string" &&
    entry.bubbleId.length > 0 &&
    typeof entry.text === "string" &&
    typeof entry.createdAt === "number" &&
    (entry.steerRequest === undefined || (entry.steerRequest?.agentId === "codex" &&
      typeof entry.steerRequest.sessionId === "string" && typeof entry.steerRequest.attemptId === "string" &&
      (entry.steerRequest.turnId === undefined || typeof entry.steerRequest.turnId === "string")))
  );
}

/** A row past its retention is gone even before a later write prunes it, so
 * reading it can never bring it back with a fresh age. */
function snapshotOf(row: Row | undefined, now = Date.now()): LocalQueueSnapshot {
  if (!row || typeof row.updatedAt !== "number" || now - row.updatedAt > RETAIN_MS) return { entries: [] };
  const entries = Array.isArray(row.entries) ? row.entries.filter(validEntry) : [];
  return entries.length && isQueuePauseReason(row.pauseReason) ? { entries, pauseReason: row.pauseReason } : { entries };
}

function rowOf(chatId: string, entries: LocalQueuedPrompt[], pauseReason: QueuePauseReason | undefined, updatedAt: number): Row {
  return { chatId, entries, updatedAt, ...(pauseReason ? { pauseReason } : {}) };
}

/** Each chat's writes apply in call order, so a slow earlier write cannot
 * overwrite the newer queue. */
export function serialized(journal: LocalQueueJournal): LocalQueueJournal {
  const tails = new Map<string, Promise<void>>();
  return {
    read: (chatId) => journal.read(chatId),
    write: (chatId, entries, pauseReason) => {
      const run = (tails.get(chatId) ?? Promise.resolve())
        .catch(() => {})
        .then(() => journal.write(chatId, entries, pauseReason));
      tails.set(chatId, run);
      void run.finally(() => {
        if (tails.get(chatId) === run) tails.delete(chatId);
      }).catch(() => {});
      return run;
    },
  };
}

export function createIndexedDbLocalQueueJournal(
  factory: IDBFactory,
): LocalQueueJournal {
  let database: Promise<IDBDatabase> | null = null;
  const open = () =>
    (database ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = factory.open("zeros:local-send-queue:v1", 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore("chats", { keyPath: "chatId" });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => {
        database = null;
        reject(request.error ?? new Error("Queued messages are unavailable"));
      };
    }));
  const run = async <T>(
    mode: IDBTransactionMode,
    body: (store: IDBObjectStore, done: (value: T) => void) => void,
  ) => {
    const db = await open();
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction(["chats"], mode);
      let value: T;
      tx.oncomplete = () => resolve(value);
      tx.onabort = tx.onerror = () =>
        reject(tx.error ?? new Error("Queued message transaction failed"));
      body(tx.objectStore("chats"), (result) => {
        value = result;
      });
    });
  };
  return serialized({
    read: (chatId) =>
      run<LocalQueueSnapshot>("readonly", (store, done) => {
        const request = store.get(chatId);
        request.onsuccess = () => done(snapshotOf(request.result as Row | undefined));
      }),
    write: (chatId, entries, pauseReason) =>
      run<void>("readwrite", (store, done) => {
        if (entries.length === 0) {
          store.delete(chatId);
          done(undefined);
          return;
        }
        const now = Date.now();
        store.put(rowOf(chatId, entries, pauseReason, now));
        const all = store.getAll();
        all.onsuccess = () => {
          for (const doomed of prune(all.result as Row[], now))
            if (doomed !== chatId) store.delete(doomed);
          done(undefined);
        };
      }),
  });
}

export function createMemoryLocalQueueJournal(): LocalQueueJournal {
  const rows = new Map<string, Row>();
  const copy = <T>(value: T) => JSON.parse(JSON.stringify(value)) as T;
  return serialized({
    read: async (chatId) => copy(snapshotOf(rows.get(chatId))),
    write: async (chatId, entries, pauseReason) => {
      if (entries.length === 0) {
        rows.delete(chatId);
        return;
      }
      const now = Date.now();
      rows.set(chatId, rowOf(chatId, copy(entries), pauseReason, now));
      for (const doomed of prune([...rows.values()], now))
        if (doomed !== chatId) rows.delete(doomed);
    },
  });
}

let journal: LocalQueueJournal | null = null;
export function localQueueJournal(): LocalQueueJournal {
  return (journal ??=
    typeof indexedDB === "undefined"
      ? createMemoryLocalQueueJournal()
      : createIndexedDbLocalQueueJournal(indexedDB));
}

/** Tests replace the process journal; production never calls this. */
export function setLocalQueueJournalForTests(next: LocalQueueJournal | null): void {
  journal = next;
}
