// ──────────────────────────────────────────────────────────
// persist-composer-drafts.ts — composer drafts across reloads
// ──────────────────────────────────────────────────────────
//
// Persists the composer-draft slots that previously lived in-memory
// only (`chatComposerDrafts`, `editComposerDrafts`). Reasoning, per
// the existing store comment at the relevant fields:
//
//   Persistent draft state per composer
//   surface so a user who's typing/attaching can switch chats (or
//   away and back to the new-agent landing) without losing their
//   work. Stored in-memory only — drops on app reload, like any
//   unsaved chat input."
//
// The original "drops on reload" call was deliberate — a parallel
// with native text-fields. Once we started chasing "everything
// stays the same after refresh" semantics, that policy flipped:
// users now expect Cmd+R to be lossless for their in-flight prompt.
//
// Storage shape:
//   localStorage["zeros:composer-drafts:v1"] = JSON {
//     chats: Record<chatId, ComposerDraft>,
//     edits: Record<chatId:messageId, EditDraftStash>,
//     autoSend: Record<chatId, queuedAtMs>,
//     parked: Record<chatId, ParkedTurn[]>,
//     queuedEdits: Record<chatId, QueuedEdit>,
//   }
//
// 2026-08-24: `autoSend` joined the document. A send pressed while a workspace
// is still being prepared is PARKED — the composer keeps its TipTap document
// and the chat id is armed in `pendingAutoSend`, which AgentChat drains once
// the session is ready ("Message queued: it will send as soon as this
// workspace finishes setting up"). That arm was in-memory only, so a reload
// inside the setup window — an engine HMR respawn, a main-process restart, a
// crash — kept the draft and lost the promise: the user's text sat in a
// composer that was never going to send it. The intent belongs in the SAME
// document as the draft that is its payload, written in the same snapshot, so
// recovery can never pair an armed intent with a draft that is gone.
//
// 2026-12-16: `parked` joined the document. A parked first turn no longer sits
// in the composer: it is a row in the queue card, and the composer is free for
// the next message. Its payload moved from `chats[chatId]` to
// `parked[chatId]`. Documents written before that still pair an `autoSend` arm
// with its `chats` draft; loading moves that draft into `parked`, so a reload
// across the upgrade still sends it.
//
// 2026-12-17: `parked` holds a list per chat. Each Send while a chat waits is
// its own row, sent in order. A single parked draft, as written before,
// reads as a list of one.
//
// 2026-12-28: `queuedEdits` joined the document: the queued message being
// changed in a chat, which waits until that ends. An app from before it leaves
// it out, and the message sends as it was.
//
// Per-field type guards on read. Debounced 500 ms writes with a
// `beforeunload` flush. Best-effort —
// quota / private-mode failures are swallowed so a 20 MB attachment
// can't crash the store.
//
// 2026-07-30: that swallow used to be the whole story, with a comment
// claiming "the text portion still gets written on the next field change
// because we re-serialize fresh every time". It does not. Re-serializing
// produces the SAME oversized snapshot, so ONE staged attachment past quota
// silently stopped EVERY chat's draft from persisting for as long as it was
// staged — and the user's only clue was their prompt vanishing on reload.
// Attaching a chat transcript made that reachable on purpose rather than by
// accident, so writeNow now degrades instead of giving up: it retries once
// with attachment payloads dropped, which keeps the thing people actually
// mind losing (their typed prompt).
// ──────────────────────────────────────────────────────────

import type { ComposerDraft, EditDraftStash, ParkedTurn, QueuedEdit, WorkspaceState } from "./store";
import { liveChatDraftEntries } from "../features/agent/composer-live-drafts";
import { liveEditDraftEntries } from "../features/agent/edit-live-drafts";
import { withLiveQueuedEdits } from "../features/agent/live-queued-edits";
import { cloudFolderForChatId } from "./boot-active-chat";
import { composerDraftHasPayload, returnedEditDraft, withReturnedEdit } from "./composer-draft-payload";
import { isRemoteChatRow, isRemoteDestinationValue } from "./remote-destination";

const STORAGE_KEY = "zeros:composer-drafts:v1";
const DEBOUNCE_MS = 500;

/** How long after it was armed a parked first turn may still be dispatched by
 *  a FRESH APP START. Deliberately the same span as the live watchdog
 *  (QUEUED_FIRST_TURN_MAX_WAIT_MS, features/agent/session-reload-lifecycle) —
 *  they answer different questions, but a park is either still the user's
 *  live intent or it is not, and one number for both keeps that honest.
 *
 *  The bound exists because a recovered intent is an unattended send: it fires
 *  as soon as the chat's session lands, with nobody necessarily watching.
 *  Covering a crash/reload/immediate relaunch is the point; silently
 *  dispatching yesterday's half-thought prompt into an agent on tomorrow's
 *  launch is not. Past the bound the turn stays in its queue row, in view,
 *  where sending it is one Retry and a deliberate one. */
export const PENDING_AUTO_SEND_RECOVERY_MAX_AGE_MS = 10 * 60_000;

interface PersistedDrafts {
  chats: Record<string, ComposerDraft>;
  edits: Record<string, EditDraftStash>;
  /** chatId → when its first turn was parked (epoch ms). */
  autoSend: Record<string, number>;
  /** chatId → the parked messages themselves in send order, each a queue row.
   *  Kept when their arm is gone, so a message that didn't send is never lost. */
  parked: Record<string, ParkedTurn[]>;
  /** chatId → the queued message being changed there. */
  queuedEdits: Record<string, QueuedEdit>;
}

const noDrafts = (): PersistedDrafts => ({ chats: {}, edits: {}, autoSend: {}, parked: {}, queuedEdits: {} });

// ── Type guards ──────────────────────────────────────────

function isComposerDraft(v: unknown): v is ComposerDraft {
  if (!v || typeof v !== "object") return false;
  const o = v as { text?: unknown; attachments?: unknown };
  return typeof o.text === "string" && Array.isArray(o.attachments);
}

function isEditDraftStash(v: unknown): v is EditDraftStash {
  if (!v || typeof v !== "object") return false;
  const o = v as {
    text?: unknown;
    newAttachments?: unknown;
    keptOriginals?: unknown;
  };
  return (
    typeof o.text === "string" &&
    Array.isArray(o.newAttachments) &&
    Array.isArray(o.keptOriginals)
  );
}

function parseChatsRecord(raw: unknown): Record<string, ComposerDraft> {
  if (!raw || typeof raw !== "object") return {};
  const out: Record<string, ComposerDraft> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (isComposerDraft(v)) out[k] = v;
  }
  return out;
}

/** The rows of one chat. A single draft is the shape written before each Send
 *  became its own row; it reads as a list of one. */
function parseParkedTurns(raw: unknown): ParkedTurn[] {
  const entries = Array.isArray(raw) ? raw : [raw];
  const rows: ParkedTurn[] = [];
  for (const [index, entry] of entries.entries()) {
    if (!isComposerDraft(entry)) continue;
    const id = (entry as { id?: unknown }).id;
    const rowId = typeof id === "string" && id && !rows.some(row => row.id === id) ? id : `restored-${index}`;
    rows.push({ ...entry, id: rowId });
  }
  return rows;
}

function parseParkedRecord(raw: unknown): Record<string, ParkedTurn[]> {
  if (!raw || typeof raw !== "object") return {};
  const out: Record<string, ParkedTurn[]> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const rows = parseParkedTurns(v);
    if (rows.length > 0) out[k] = rows;
  }
  return out;
}

function parseEditsRecord(raw: unknown): Record<string, EditDraftStash> {
  if (!raw || typeof raw !== "object") return {};
  const out: Record<string, EditDraftStash> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (isEditDraftStash(v)) out[k] = v;
  }
  return out;
}

function parseQueuedEditsRecord(raw: unknown): Record<string, QueuedEdit> {
  if (!raw || typeof raw !== "object") return {};
  const out: Record<string, QueuedEdit> = {};
  for (const [k, v] of Object.entries(raw as Record<string, Partial<QueuedEdit> | null>)) {
    if (typeof v?.messageId !== "string" || !v.messageId || typeof v.said !== "string" || !isComposerDraft(v.draft)) continue;
    out[k] = { messageId: v.messageId, said: v.said, from: v.from && typeof v.from === "object" ? v.from : null, draft: v.draft };
  }
  return out;
}

function parseAutoSendRecord(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== "object") return {};
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
  }
  return out;
}

/** The parked chats a fresh boot may still dispatch, keyed exactly as the
 *  store keeps them (chatId → queuedAt).
 *
 *  Every drop here is a park that CANNOT be honoured, not one we would rather
 *  not honour: no parked turn left to send, or an arm older than the recovery
 *  bound. An expired park keeps its queue row, unarmed, where sending it is a
 *  deliberate Retry. */
export function recoverPendingAutoSend(
  persisted: Omit<PersistedDrafts, "queuedEdits">,
  now: number,
): Record<string, number> {
  const armed: Record<string, number> = {};
  for (const [chatId, queuedAt] of Object.entries(persisted.autoSend)) {
    // A clock correction between write and read can make the age negative;
    // bound it both ways so a stamp from the future can never become an intent
    // that outlives every expiry check.
    if (Math.abs(now - queuedAt) > PENDING_AUTO_SEND_RECOVERY_MAX_AGE_MS) {
      continue;
    }
    if (!persisted.parked?.[chatId]?.some(composerDraftHasPayload)) continue;
    armed[chatId] = queuedAt;
  }
  return armed;
}

/** Drafts and parked first turns of a remote host's chat stay in memory: they
 *  are never written to or restored from this Mac's storage. Edit keys are
 *  `${chatId}:${messageId}`. */
function withoutRemoteDrafts(snapshot: PersistedDrafts, remoteChatIds: ReadonlySet<string> = new Set()): PersistedDrafts {
  const remoteChat = (id: string) => isRemoteDestinationValue(id) || remoteChatIds.has(id);
  const remoteEdit = (key: string) =>
    [...remoteChatIds].some((id) => key.startsWith(`${id}:`)) || isRemoteDestinationValue(key);
  const keep = <T>(record: Record<string, T>, remote: (key: string) => boolean): Record<string, T> =>
    record && Object.fromEntries(Object.entries(record).filter(([key]) => !remote(key)));
  return {
    chats: keep(snapshot.chats, remoteChat),
    edits: keep(snapshot.edits, remoteEdit),
    autoSend: keep(snapshot.autoSend, remoteChat),
    parked: keep(snapshot.parked, remoteChat),
    queuedEdits: keep(snapshot.queuedEdits, remoteChat),
  };
}

/** Puts edits back into their chats' composers, above what stands there. */
function returnEdits(snapshot: PersistedDrafts, returns: (chatId: string, edit: QueuedEdit) => boolean): PersistedDrafts {
  const chats = { ...snapshot.chats }, queuedEdits = { ...snapshot.queuedEdits };
  for (const [chatId, edit] of Object.entries(queuedEdits)) {
    if (!returns(chatId, edit)) continue;
    delete queuedEdits[chatId];
    const draft = withReturnedEdit(returnedEditDraft(edit), chats[chatId]);
    if (draft) chats[chatId] = draft;
  }
  return { ...snapshot, chats, queuedEdits };
}

/** Documents written before `parked` kept a parked turn's payload as the
 *  chat's composer draft. Move it out for every arm still within the recovery
 *  bound; an older arm's draft stays in the composer, as it always did. */
function migrateLegacyParks(snapshot: PersistedDrafts, now: number): PersistedDrafts {
  let chats = snapshot.chats;
  let parked = snapshot.parked;
  for (const [chatId, queuedAt] of Object.entries(snapshot.autoSend)) {
    if (parked[chatId] || Math.abs(now - queuedAt) > PENDING_AUTO_SEND_RECOVERY_MAX_AGE_MS) continue;
    const draft = chats[chatId];
    if (!composerDraftHasPayload(draft)) continue;
    if (chats === snapshot.chats) chats = { ...chats };
    if (parked === snapshot.parked) parked = { ...parked };
    parked[chatId] = [{ ...draft!, id: "restored-0" }];
    delete chats[chatId];
  }
  return chats === snapshot.chats ? snapshot : { ...snapshot, chats, parked };
}

// ── Read / write ─────────────────────────────────────────

/** Synchronous read. Returns a fully-shaped object — never throws,
 *  bad fields silently fall back to empty. */
export function loadPersistedDrafts(): PersistedDrafts {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return noDrafts();
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") {
      return noDrafts();
    }
    // A cloud message waits in the app's memory only, so after a restart there
    // is nothing left to save its edit to.
    const drafts = returnEdits(withoutRemoteDrafts({
      chats: parseChatsRecord(parsed.chats),
      edits: parseEditsRecord(parsed.edits),
      // Absent in documents written before parked first turns were durable.
      autoSend: parseAutoSendRecord(parsed.autoSend),
      parked: parseParkedRecord(parsed.parked),
      queuedEdits: parseQueuedEditsRecord(parsed.queuedEdits),
    }), (chatId) => cloudFolderForChatId(chatId) !== null);
    // Only a writer from before parked turns left the composer omits `parked`.
    return "parked" in parsed ? drafts : migrateLegacyParks(drafts, Date.now());
  } catch {
    return noDrafts();
  }
}

/** The same drafts with attachment payloads dropped from the drafts that
 *  actually carry them.
 *
 *  Three things this gets right that the obvious version does not:
 *
 *  • PER DRAFT. A draft with no attachments is passed through untouched, so a
 *    chat holding only typed text and @-mention pills keeps its editor JSON —
 *    it did not cause the overflow and must not pay for it. The degraded write
 *    OVERWRITES a previously-good snapshot, so anything it strips
 *    unnecessarily is data the old catch-and-swallow would have preserved.
 *
 *  • `keptOriginals` goes too. New transcript images carry small disk paths,
 *    but a draft restored from an unmigrated legacy row can still contain a
 *    full base64 `thumbnailUri`. Keeping that exceptional payload can make the
 *    degraded retry throw again and leave nothing written at all.
 *
 *  • `json` goes with the bytes. The attachment NODE lives in that document,
 *    so keeping it while dropping the bytes restores a chip with nothing
 *    behind it — and because the side store never resolves it, the send path
 *    never even sees it to report. `text` is the pre-editor plain-text mirror
 *    the store already maintains, so a degraded chat draft is exactly "what
 *    you typed, no chips": lossy, but never a lie. */
function withoutAttachments(full: PersistedDrafts): PersistedDrafts {
  // Without its files a queued message's edit would take them off the message
  // when it is saved, so its words go to the composer instead.
  const snapshot = returnEdits(full, (_chatId, edit) => edit.draft.attachments.length > 0);
  const strip = <T extends ComposerDraft>(d: T): T => {
    const draft = d.attachments.length === 0 ? d : { ...d, attachments: [], json: null };
    return d.beforeTakeBack ? { ...draft, beforeTakeBack: strip(d.beforeTakeBack) } : draft;
  };
  const chats: PersistedDrafts["chats"] = {};
  for (const [id, d] of Object.entries(snapshot.chats)) chats[id] = strip(d);
  const parked: PersistedDrafts["parked"] = {};
  for (const [id, rows] of Object.entries(snapshot.parked ?? {})) parked[id] = rows.map(strip);
  const edits: PersistedDrafts["edits"] = {};
  for (const [id, d] of Object.entries(snapshot.edits)) {
    edits[id] =
      d.newAttachments.length === 0 && d.keptOriginals.length === 0
        ? d
        : { ...d, newAttachments: [], keptOriginals: [], json: null };
  }
  // The intents are a handful of numbers — they are never what overflowed, and
  // dropping them would turn "your message is queued" into a silent no-op for
  // exactly the drafts that cost the most to retype.
  return { chats, edits, autoSend: snapshot.autoSend, parked, queuedEdits: snapshot.queuedEdits };
}

function writeNow(snapshot: PersistedDrafts): boolean {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshot, (key, value) => key === "sourceFile" ? undefined : value));
    return true;
  } catch {
    /* fall through to the degraded write */
  }
  // Quota (a large attachment) or private mode. Retry without the payloads
  // rather than losing the prompt text as well — see the header.
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify(withoutAttachments(snapshot)),
    );
  } catch {
    /* private mode / storage disabled entirely — genuinely nothing to do */
  }
  return false;
}

// ── Debounced write + beforeunload flush ─────────────────

let pendingTimer: number | null = null;
let pendingState: WorkspaceState | null = null;

function flushPending(): void {
  if (pendingTimer !== null) {
    window.clearTimeout(pendingTimer);
    pendingTimer = null;
  }
  if (pendingState !== null) {
    writeNow(snapshotOf(pendingState));
    pendingState = null;
  }
}

if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", flushPending);
  window.addEventListener("pagehide", flushPending);
}

/** Snapshot the draft slots from the current WorkspaceState and
 *  schedule a debounced write. The 500 ms debounce is intentionally
 *  longer than the UI-state one — users type bursts and we don't
 *  need every keystroke on disk. */
export function schedulePersistDrafts(state: WorkspaceState): void {
  pendingState = state;
  if (pendingTimer !== null) return;
  pendingTimer = window.setTimeout(() => {
    pendingTimer = null;
    if (pendingState) {
      writeNow(snapshotOf(pendingState));
      pendingState = null;
    }
  }, DEBOUNCE_MS);
}

/** Write the same snapshot NOW, cancelling any pending debounced write.
 *
 *  For arming and consuming a parked first turn the debounce is not a
 *  latency-for-fewer-writes trade, it is a correctness hole in both
 *  directions: a crash inside the window loses an intent the user was just
 *  promised, or resurrects one that was just dispatched and re-sends a message
 *  the engine already has. Both are cheap to avoid — the transition happens
 *  once per queued turn, not once per keystroke. */
export function persistDraftsNow(state: WorkspaceState): boolean {
  if (pendingTimer !== null) {
    window.clearTimeout(pendingTimer);
    pendingTimer = null;
  }
  pendingState = null;
  return writeNow(snapshotOf(state));
}

function snapshotOf(state: WorkspaceState): PersistedDrafts {
  const chats = { ...state.chatComposerDrafts };
  const edits = { ...state.editComposerDrafts };
  const owners = state.chats && new Set(state.chats.map((chat) => chat.id));
  for (const [id, draft] of liveChatDraftEntries()) {
    if (owners && !owners.has(id)) continue;
    if (composerDraftHasPayload(draft) || draft.designFrame === null) chats[id] = draft;
    else if (draft.beforeTakeBack) chats[id] = draft.beforeTakeBack;
    else delete chats[id];
  }
  for (const [key, { chatId, draft }] of liveEditDraftEntries()) {
    if (owners && !owners.has(chatId)) continue;
    if (draft) edits[key] = draft;
    else delete edits[key];
  }
  const remoteChatIds = new Set((state.chats ?? []).filter(isRemoteChatRow).map((chat) => chat.id));
  return withoutRemoteDrafts({
    chats,
    edits,
    autoSend: state.pendingAutoSend,
    parked: state.parkedTurns ?? {},
    queuedEdits: withLiveQueuedEdits(state.queuedEdits ?? {}),
  }, remoteChatIds);
}
