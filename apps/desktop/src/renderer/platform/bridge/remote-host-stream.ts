import { RemotePublishRequestSchema } from "@zeros/protocol/remote-github";
import { z } from "zod";
import {
  RemoteMessageEventSchema, RemoteQueueEventSchema, RemoteSenderSchema, RemoteWorkspaceAccessSummarySchema,
} from "@zeros/protocol/remote-authority";
import { RemoteHistoryEventSchema } from "@zeros/protocol/remote-history";
import { RemoteQuestionsSchema } from "@zeros/protocol/remote-questions";
import { RemoteRewoundEventSchema, RemoteRewoundSchema } from "@zeros/protocol/remote-rewinds";
import {
  RemoteDeferredEventSchema, RemoteAgentUpdateSchema, RemotePermissionOptionsSchema, RemoteInterruptionSchema, RemoteStopReasonSchema, remoteUpdateText, type RemoteAgentUpdate, type RemoteStopReason,
} from "@zeros/protocol/remote-agents";

/**
 * One host's content in the window, built only from what main delivered on
 * the host's stream: a snapshot first, then each event in delivery order.
 * Main numbers each connection's stream itself (the sync is 0, each event the
 * next number); only a gap in that number, an event on a stream this window
 * never synced, or a replay with nothing to continue means something was
 * missed, and the answer is a resync from a fresh snapshot. A jump in the
 * host's own sequence is not a loss: the host replays only what this
 * controller may still see. Nothing here is persisted.
 */

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const time = z.number().nonnegative().finite();
const count = z.number().int().nonnegative().safe();
export const RemoteWorkspaceRowSchema = z.object({
  access: RemoteWorkspaceAccessSummarySchema.optional(),
  workspaceId: uuid,
  branch: z.string(),
  title: z.string().nullable(),
  status: z.string(),
  repository: z.object({ repositoryId: z.string().min(1), name: z.string() }).strict(),
}).strict();
export const RemoteChatRowSchema = z.object({ chatId: uuid, title: z.string().nullable(), agentId: z.string().nullable(), updatedAt: time }).strict();
const entry = { seq: count, turnId: uuid, recordedAt: time };
export const RemoteTranscriptEntrySchema = z.discriminatedUnion("kind", [
  z.object({ ...entry, kind: z.literal("user"), text: z.string(), sender: RemoteSenderSchema.nullable().optional() }).strict(),
  z.object({ ...entry, kind: z.literal("text"), text: z.string() }).strict(),
  z.object({ ...entry, kind: z.literal("update"), update: RemoteAgentUpdateSchema }).strict(),
  z.object({ ...entry, kind: z.literal("done"), stopReason: z.string(), interruption: RemoteInterruptionSchema }).strict(),
  z.object({ ...entry, kind: z.literal("gap"), missing: count }).strict(),
  z.object({ ...entry, kind: z.literal("refused"), capability: z.literal("edit"), reason: z.literal("capability-not-granted") }).strict(),
]);
export type RemoteTranscriptEntry = z.infer<typeof RemoteTranscriptEntrySchema>;
const OrderSchema = z.object({ bootId: uuid, sequence: count }).strict();
const eventBase = { workspaceId: uuid, chatId: uuid, turnId: uuid };
const prompt = { ...eventBase, requestId: uuid, resolverEpoch: z.number().int().positive().safe(), expiresAt: time };
const PromptSchema = z.discriminatedUnion("kind", [
  z.object({ ...prompt, kind: z.literal("permission"), title: z.string(), options: RemotePermissionOptionsSchema.optional(), publish: RemotePublishRequestSchema.optional() }).strict(),
  z.object({ ...prompt, kind: z.literal("question"), prompt: z.string(), questions: RemoteQuestionsSchema.optional() }).strict(),
]);
const HostEventSchema = z.discriminatedUnion("kind", [
  RemoteDeferredEventSchema,
  RemoteMessageEventSchema, RemoteQueueEventSchema, RemoteHistoryEventSchema, RemoteRewoundEventSchema,
  z.object({ ...eventBase, kind: z.literal("text"), text: z.string() }).strict(),
  ...PromptSchema.options,
  z.object({ ...eventBase, kind: z.literal("update"), update: RemoteAgentUpdateSchema }).strict(),
  z.object({ ...eventBase, kind: z.literal("done"), stopReason: RemoteStopReasonSchema, interruption: RemoteInterruptionSchema }).strict(),
  z.object({ ...eventBase, kind: z.literal("refused"), capability: z.literal("edit"), reason: z.literal("capability-not-granted") }).strict(),
]);
const SnapshotWorkspaceSchema = RemoteWorkspaceRowSchema.extend({
  chats: z.array(RemoteChatRowSchema), chatsTruncated: z.literal(true).optional(),
}).strict();
const SnapshotSchema = z.object({
  order: OrderSchema,
  workspaces: z.array(SnapshotWorkspaceSchema),
  requests: z.array(PromptSchema),
  transcripts: z.array(z.object({
    workspaceId: uuid, chatId: uuid, entries: z.array(RemoteTranscriptEntrySchema), hasOlder: z.boolean(), unrecorded: count.optional(), rewound: RemoteRewoundSchema.optional(),
  }).strict()),
  transcriptsTruncated: z.boolean(),
  workspacesTruncated: z.boolean(),
}).strict();
const stream = { hostId: uuid, stream: uuid };
const SyncSchema = z.object({
  ...stream, kind: z.literal("sync"), seq: z.literal(0), mode: z.enum(["replayed", "resynced"]),
  snapshot: SnapshotSchema.nullable(), requests: z.array(PromptSchema),
}).strict().refine(sync => (sync.mode === "resynced") === (sync.snapshot !== null), "A resync carries its snapshot; a replay none");
const EventSchema = z.object({
  ...stream, kind: z.literal("event"), seq: z.number().int().positive().safe(), order: OrderSchema, event: HostEventSchema,
}).strict();

export type RemoteHostPromptView = z.infer<typeof PromptSchema>;
export type RemoteHostOrder = z.infer<typeof OrderSchema>;
export type RemoteSnapshotWorkspace = z.infer<typeof SnapshotWorkspaceSchema>;

export interface RemoteTranscriptView {
  workspaceId: string;
  entries: RemoteTranscriptEntry[];
  hasOlder: boolean;
  unrecorded?: number;
}

export type RemoteRefusalView = { capability: "edit"; reason: "capability-not-granted" };

const MAX_LIVE_UPDATES = 64;
const MAX_COMPLETED_TURNS = 16;

export interface RemoteLiveTurn {
  workspaceId: string;
  chatId: string;
  text: string;
  refusals: readonly RemoteRefusalView[];
  updates?: readonly RemoteAgentUpdate[];
  updatesTruncated?: true;
  done: RemoteStopReason | null;
}

/** What an agent does on another computer. `approval` and `input` wait for this person. */
export type RemoteActivity = "working" | "approval" | "input" | null;

export interface RemoteHostContent {
  /** The stream this content was last advanced on. */
  stream: string;
  /** The delivery number expected next on it. */
  nextSeq: number;
  /** The host's boot and sequence last seen: ordering information only. */
  order: RemoteHostOrder;
  workspaces: Readonly<Record<string, RemoteSnapshotWorkspace>>;
  /** The host cut its workspace list short: more exist than the snapshot shows. */
  workspacesTruncated: boolean;
  /** The host left some transcripts out of the snapshot: read them again before showing them whole. */
  transcriptsTruncated: boolean;
  transcripts: Readonly<Record<string, RemoteTranscriptView>>;
  /** Prompts still waiting for this Mac, by request id. */
  prompts: Readonly<Record<string, RemoteHostPromptView>>;
  live: Readonly<Record<string, RemoteLiveTurn>>;
}

export type RemoteStreamOutcome =
  | { kind: "applied" }
  /** Already applied (a number below the next one): nothing changes. */
  | { kind: "duplicate" }
  /** The window missed something: resync from a fresh snapshot. The content is unchanged until then. */
  | { kind: "resync"; reason: "gap" | "no-baseline" | "unknown-stream" | "invalid" };

const byId = <T, K extends keyof T>(rows: readonly T[], key: K) =>
  Object.fromEntries(rows.map(row => [row[key] as unknown as string, row])) as Record<string, T>;

/** What is left once the host said who may see these workspaces changed. One that is still seen is read again. */
export function withoutWorkspaces(content: RemoteHostContent, changed: readonly string[], removed: readonly string[]): RemoteHostContent {
  const moved = new Set([...changed, ...removed]), gone = new Set(removed);
  const keep = <T extends { workspaceId: string }>(rows: Readonly<Record<string, T>>, left: ReadonlySet<string>) =>
    Object.fromEntries(Object.entries(rows).filter(([, row]) => !left.has(row.workspaceId)));
  return {
    ...content, workspaces: keep(content.workspaces, gone), prompts: keep(content.prompts, gone), live: keep(content.live, gone),
    transcripts: keep(content.transcripts, moved), transcriptsTruncated: content.transcriptsTruncated || changed.length > 0,
  };
}

/**
 * Applies one stream message to a host's content. Pure: returns the next
 * content (the same object when nothing changed) and what happened.
 */
export function applyRemoteStream(
  content: RemoteHostContent | null, message: unknown,
): { content: RemoteHostContent | null; outcome: RemoteStreamOutcome } {
  const kind = (message as { kind?: unknown } | null)?.kind;
  if (kind === "sync") {
    const sync = SyncSchema.safeParse(message);
    if (!sync.success) return { content, outcome: { kind: "resync", reason: "invalid" } };
    const { data } = sync;
    if (data.snapshot) {
      const { snapshot } = data;
      return {
        content: {
          stream: data.stream, nextSeq: 1, order: snapshot.order,
          workspaces: byId(snapshot.workspaces, "workspaceId"),
          workspacesTruncated: snapshot.workspacesTruncated,
          transcriptsTruncated: snapshot.transcriptsTruncated,
          transcripts: Object.fromEntries(snapshot.transcripts.map(({ chatId, ...window }) => [chatId, window])),
          prompts: byId(data.requests, "requestId"),
          live: {},
        },
        outcome: { kind: "applied" },
      };
    }
    // A replay continues what this window was given on an earlier stream; with nothing to continue, it needs a snapshot.
    if (!content) return { content, outcome: { kind: "resync", reason: "no-baseline" } };
    // The pending list read at the catch-up point is authoritative: a prompt not in it was answered or withdrawn meanwhile.
    return { content: { ...content, stream: data.stream, nextSeq: 1, prompts: byId(data.requests, "requestId") }, outcome: { kind: "applied" } };
  }
  const parsed = EventSchema.safeParse(message);
  if (!parsed.success) return { content, outcome: { kind: "resync", reason: "invalid" } };
  const { data } = parsed;
  if (!content || data.stream !== content.stream) return { content, outcome: { kind: "resync", reason: "unknown-stream" } };
  if (data.seq < content.nextSeq) return { content, outcome: { kind: "duplicate" } };
  if (data.seq > content.nextSeq) return { content, outcome: { kind: "resync", reason: "gap" } };
  const next = { ...content, nextSeq: content.nextSeq + 1, order: data.order };
  const event = data.event;
  if (event.kind === "rewound") {
    const held = content.transcripts[event.chatId];
    if (held) next.transcripts = { ...content.transcripts, [event.chatId]: { ...held, entries: held.entries.filter(({ seq }) => seq < event.from || seq > event.to) } };
    return { content: next, outcome: { kind: "applied" } };
  }
  if (event.kind === "message" || event.kind === "queue" || event.kind === "history") return { content: next, outcome: { kind: "applied" } };
  const turn: RemoteLiveTurn = content.live[event.turnId] ?? { workspaceId: event.workspaceId, chatId: event.chatId, text: "", refusals: [], done: null };
  if (turn.workspaceId !== event.workspaceId || turn.chatId !== event.chatId)
    return { content, outcome: { kind: "resync", reason: "invalid" } };
  switch (event.kind) {
    case "deferred":
      next.live = { ...content.live, [event.turnId]: turn };
      break;
    case "update": {
      const updates = [...(turn.updates ?? []), event.update];
      const text = turn.text + (remoteUpdateText(event.update) ?? "");
      const current = updates.length > MAX_LIVE_UPDATES
        ? { ...turn, text, updates: updates.slice(-MAX_LIVE_UPDATES), updatesTruncated: true as const }
        : { ...turn, text, updates };
      next.live = { ...content.live, [event.turnId]: current };
      break;
    }
    case "text":
      next.live = { ...content.live, [event.turnId]: { ...turn, text: turn.text + event.text } };
      break;
    case "permission":
    case "question":
      next.prompts = { ...content.prompts, [event.requestId]: event };
      break;
    case "refused":
      next.live = {
        ...content.live,
        [event.turnId]: { ...turn, refusals: [...turn.refusals, { capability: event.capability, reason: event.reason }] },
      };
      break;
    case "done": {
      const live = { ...content.live, [event.turnId]: { ...turn, done: event.stopReason } };
      const completed = Object.keys(live).filter(id => live[id]!.done !== null);
      if (completed.length > MAX_COMPLETED_TURNS) {
        delete live[completed[0]!];
        next.transcriptsTruncated = true;
      }
      next.live = live;
      next.prompts = Object.fromEntries(Object.entries(content.prompts).filter(([, waiting]) => waiting.turnId !== event.turnId));
      break;
    }
  }
  return { content: next, outcome: { kind: "applied" } };
}

/** The turn of a chat that runs, by the events since this connection began, else by the snapshot it began with. */
export function runningTurn(content: RemoteHostContent | null, chatId: string): string | null {
  const live = Object.entries(content?.live ?? {}).filter(([, turn]) => turn.chatId === chatId).at(-1);
  if (live) return live[1].done === null ? live[0] : null;
  const last = content?.transcripts[chatId]?.entries.at(-1);
  // A host that starts again ends what a crash cut with a gap. In a running turn, one is always followed by what came after it.
  return last && last.kind !== "done" && last.kind !== "gap" ? last.turnId : null;
}

/** Of all chats in a workspace, or of one of them. What waits for this person comes first, as in a Local workspace. */
export function workspaceActivity(content: RemoteHostContent, workspaceId: string, only?: string): RemoteActivity {
  const asks = Object.values(content.prompts).filter(prompt => prompt.workspaceId === workspaceId && (only === undefined || prompt.chatId === only));
  if (asks.some(prompt => prompt.kind === "question")) return "input";
  if (asks.length) return "approval";
  const chats = new Set<string>();
  for (const { workspaceId: of, chatId } of Object.values(content.live)) if (of === workspaceId) chats.add(chatId);
  for (const [chatId, { workspaceId: of }] of Object.entries(content.transcripts)) if (of === workspaceId) chats.add(chatId);
  return [...chats].some(chatId => (only === undefined || chatId === only) && runningTurn(content, chatId) !== null) ? "working" : null;
}

export function hostBusy(content: RemoteHostContent): boolean {
  const rows = [content.prompts, content.live, content.transcripts].flatMap(of => Object.values<{ workspaceId: string }>(of));
  return [...new Set(rows.map(row => row.workspaceId))].some(workspaceId => workspaceActivity(content, workspaceId) !== null);
}
