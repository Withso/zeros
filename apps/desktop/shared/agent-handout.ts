import { z } from "zod";
import { AGENT_HANDOVER_REFUSALS, AgentChatPlaceSchema, AgentHandoverSchema, type AgentHandover, type AgentHandoverRefusal } from "@zeros/protocol/agent-handover";
import { AGENT_HANDOVER_SERVER_LIMITS, AGENT_HANDOVER_STATES, agentHandoverResult, type AgentHandoverAnswerRefusal } from "@zeros/protocol/agent-handover-server";
import { HANDOVER_CHAT_STATES, HANDOVER_RESULTS, HandoverAnswerSchema, HandoverInCloudSchema, HandoverPlaceSchema, type HandoverChat, type HandoverComputer } from "./agent-handover";

/**
 * What the agents of a connected computer ask of their person's open apps, so that work reaches another of the person's
 * computers, or Cloud. An app says that it can carry work by reading `handout.open`: from then on the computer sends that one connection
 * a `handout` frame for each question. The app writes the person and the sending computer itself, and a yes comes only from its
 * own card, never from the computer.
 */
export const HANDOUT_LIMITS = Object.freeze({
  /** Questions of one person that wait for an answer at once. */
  cards: 8,
  /** Chats of one person at once in which it asks whether agents may go on. */
  goOns: 8,
  cardMs: 30 * 60_000,
  /** How long a computer waits for an app that doesn't say at all which places it reaches. Each app limits what it reads for it. */
  placesMs: 25_000,
  /** And for the others in all, once one of them has said it. */
  restMs: 8_000,
  /** With a new workspace of a large repository. */
  sendMs: 6 * 60_000,
  /** How long a computer holds a question about work that an agent waits for: less than an app waits for any answer of it. */
  holdMs: 15_000,
  /** And how long the app may take for it in all. */
  aboutMs: 45_000,
  /** Pieces of work in one question about their end. */
  looks: 100,
  /** All words of a chat in Cloud that one answer brings. What came later follows with the next question. */
  chatBytes: 256 * 1024,
});
const uuid = z.uuid(), work = AgentHandoverSchema.shape;
const from = work.from.omit({ chat: true }).extend({ workspaceId: uuid, chatId: uuid });
/** The contract's document without the person and the sending computer. `beganIn`: the chat in which the person wrote, or null for the sending one. */
export const HandoutDraftSchema = z.strictObject({
  handoverId: work.handoverId, beganIn: AgentChatPlaceSchema.nullable(), from, handOns: work.handOns, personAt: work.personAt, to: work.to, text: work.text,
});
export type HandoutDraft = z.infer<typeof HandoutDraftSchema>;

/** How a piece of work stands on the computer that has it. */
export const HandoutStandingSchema = z.strictObject({
  state: z.enum(AGENT_HANDOVER_STATES),
  /** A newer computer may have a reason that this one doesn't know. How the work stands still counts. */
  reason: z.enum(Object.keys(AGENT_HANDOVER_REFUSALS) as [AgentHandoverRefusal]).nullable().catch(null),
  /** Where it began. */
  chat: z.strictObject({ workspaceId: uuid, chatId: uuid }).nullable(),
  result: z.strictObject({ text: z.string().max(AGENT_HANDOVER_SERVER_LIMITS.resultBytes), cut: z.boolean() }).nullable(),
});
export type HandoutStanding = z.infer<typeof HandoutStandingSchema>;
/** Work is over once its turn has ended and no result can start another one in it. Only for whoever says that they know this:
 * before, both sides took nothing but the state. */
const HandoutStandingEndedSchema = HandoutStandingSchema.extend({ endedAt: z.int().nonnegative().nullable().optional() });
/** What the chat that sent work has to know of its end: null while it goes on, and `nothing` for what was stopped, never began or
 * isn't known there. `endedAt`: in ms, or null where that place can't say. */
export const HandoutEndSchema = z.strictObject({ handoverId: uuid, ended: z.enum(["completed", "failed", "nothing"]).nullable(), endedAt: z.int().nonnegative().nullable() });
export type HandoutEnd = z.infer<typeof HandoutEndSchema>;
/** The one that matters most first. `ended`: the stop did it. `person-since`: a person wrote there after it, so it goes on. `over`: it had ended before. */
export const HANDOUT_STOPS = ["ended", "person-since", "over"] as const;
export type HandoutStop = typeof HANDOUT_STOPS[number];
/** About one piece of work that `from` sent. The app writes `from` itself, from the line that asks. */
const about = z.strictObject({ handoverId: uuid, from: uuid });
export const HANDED_WORK_READS = {
  /** Null: that computer never sent it for this person. With `known` it answers once the state is another one, or the time is up.
   * With `ends` also when it was over. */
  "agent.handoverState": { params: about.extend({ known: z.enum(AGENT_HANDOVER_STATES).nullable(), waitMs: z.int().nonnegative().max(HANDOUT_LIMITS.holdMs), ends: z.literal(true).optional() }),
    result: z.strictObject({ standing: HandoutStandingEndedSchema.nullable() }) },
  /** Asking twice stops it once. */
  "agent.handoverStop": { params: about, result: z.strictObject({ stop: z.enum(HANDOUT_STOPS).nullable() }) },
} as const;

export type HandedWorkRead = keyof typeof HANDED_WORK_READS;

const askId = uuid;
export const HandoutAskSchema = z.discriminatedUnion("kind", [
  z.strictObject({ askId, kind: z.literal("places") }),
  /** To one app: hand this over without a yes, and say what the other computer answers. */
  z.strictObject({ askId, kind: z.literal("send"), draft: HandoutDraftSchema }),
  /** To each app that reaches that computer: it asks the person. The app shows its own card. */
  z.strictObject({ askId, kind: z.literal("card"), draft: HandoutDraftSchema, leftMs: z.int().positive().max(HANDOUT_LIMITS.cardMs) }),
  /** To one app that said `follows`: how work stands that an agent here sent there, and to stop it. */
  z.strictObject({ askId, kind: z.literal("state"), computerId: uuid, handoverId: uuid, known: z.enum(AGENT_HANDOVER_STATES).nullable(), waitMs: z.int().nonnegative().max(HANDOUT_LIMITS.holdMs) }),
  z.strictObject({ askId, kind: z.literal("stop"), computerId: HandoverPlaceSchema, handoverId: uuid }),
  /** How a chat in Cloud stands to which an agent here sent work, and with `messages` its words after `after`. With `known` it
   * answers once the state is another one, or the time is up. Only for an app that named Cloud among its places. */
  z.strictObject({ askId, kind: z.literal("read"), workspaceId: uuid, chatId: uuid, messages: z.boolean(), after: z.string().min(1).max(256).nullable(),
    known: z.enum(HANDOVER_CHAT_STATES).nullable(), waitMs: z.int().nonnegative().max(HANDOUT_LIMITS.holdMs) }),
  /** Only to an app that said `ends`: which of the work that agents here sent is over. Without any work it still says whether
   * results come by themselves now. */
  z.strictObject({ askId, kind: z.literal("over"), work: z.array(z.strictObject({ handoverId: uuid, computerId: HandoverPlaceSchema, workspaceId: uuid, chatId: uuid })).max(HANDOUT_LIMITS.looks) }),
  /** To each app that said `goOn`: agents have gone on `times` without the person in this chat. It asks the person whether they may again. */
  z.strictObject({ askId, kind: z.literal("goOn"), workspaceId: uuid, chatId: uuid, times: z.int().positive() }),
]);
export type HandoutAsk = z.infer<typeof HandoutAskSchema>;
export const HandoutFrameSchema = z.union([
  z.strictObject({ type: z.literal("handout"), ask: HandoutAskSchema }),
  /** It is settled, here or in another app. */
  z.strictObject({ type: z.literal("handout"), over: askId }),
]);
export type HandoutFrame = z.infer<typeof HandoutFrameSchema>;

const failed = z.strictObject({ state: z.literal("failed"), message: z.string().max(1000) });
/** `elsewhere`: this app doesn't reach that computer. `unknown`: it may have begun there. */
const sent = z.union([HandoverAnswerSchema, HandoverInCloudSchema, failed, z.strictObject({ state: z.literal("elsewhere") }), z.strictObject({ state: z.literal("unknown") })]);
export type HandoutSent = z.infer<typeof sent>;
/** `away`: this app doesn't reach that computer now, or can't say now which places it reaches. */
export const HandoutAnswerSchema = z.union([
  z.strictObject({ places: HANDOVER_RESULTS.computers.max(200) }), z.strictObject({ sent }),
  z.strictObject({ standing: HandoutStandingSchema.nullable() }), z.strictObject({ stop: z.enum(HANDOUT_STOPS).nullable() }), z.strictObject({ away: z.literal(true) }),
  /** To `places`: Zeros' list of this person's computers doesn't have the one that asks, so its agents hand nothing on. */
  z.strictObject({ unlisted: z.literal(true) }),
  /** Null: Cloud doesn't have it, or not for whoever's computer asks. */
  z.strictObject({ chat: HANDOVER_RESULTS.read.nullable() }),
  /** Without what this app can't say now. `results`: Zeros has switched off that anything starts by itself. */
  z.strictObject({ over: z.array(HandoutEndSchema).max(HANDOUT_LIMITS.looks), results: z.literal(false).optional() }),
]);
export type HandoutAnswer = z.infer<typeof HandoutAnswerSchema>;
export const HANDOUT_READS = {
  /** `follows`: this app also takes `state` and `stop`. `ends`: and `over`. `goOn`: and that. One from before never hears of them. */
  "handout.open": { params: z.strictObject({ follows: z.literal(true).optional(), ends: z.literal(true).optional(), goOn: z.literal(true).optional() }),
    result: z.strictObject({ asks: z.array(HandoutAskSchema).max(HANDOUT_LIMITS.cards + HANDOUT_LIMITS.goOns) }) },
  /** What the person pressed on a card. `go`: this app, and no other, now hands the work over with their yes. To `goOn`: their yes counted. */
  "handout.press": { params: z.strictObject({ askId, yes: z.boolean() }), result: z.strictObject({ go: z.boolean() }) },
  "handout.answer": {
    params: z.strictObject({ askId, answer: HandoutAnswerSchema }),
    result: z.strictObject({ taken: z.boolean() }),
  },
} as const;
export type HandoutRead = keyof typeof HANDOUT_READS;
/** A question that the person answers in this app, with the names that this app has for the other computer and its repository.
 * `hostId`: the connected computer with the chat that asks, or null for a chat in Cloud. `refused`: why the other computer didn't
 * take their last answer to it. `always`: the name of the project that they can allow there for good. `owner`: the organization in
 * Cloud that it goes to. `goesOn`: the chat that asks goes on by itself once the work is over. */
export interface HandoutCard {
  askId: string; hostId: string | null; draft: Pick<HandoutDraft, "from" | "to" | "text">; computer: string; repository: string | null; owner?: string | undefined; until: number;
  refused?: AgentHandoverAnswerRefusal; always?: string; goesOn?: "computer" | "cloud";
}
export type ComputerHandoutCard = HandoutCard & { hostId: string };
/** A chat whose agents have gone on `times` without the person. It goes on when they say so, by `askId` as on a card. `hostId`: the
 * connected computer with that chat, and none for one in Cloud. */
export interface HandoutGoOn { askId: string; hostId?: string; workspaceId: string; chatId: string; times: number }
/** A chat in Cloud whose question only an app that is paired with `computer` can answer. */
export interface HandoutElsewhere { workspaceId: string; chatId: string; computer: string }
/** What a press came to. `over`: it no longer waited. `again`: no answer came, and it still waits. `paused`: Zeros has paused connections. */
export type HandoutPressed = "taken" | "over" | "again" | "paused";
/** The computer that the work is for, or null for Cloud. */
export function handoutComputer({ to }: Pick<HandoutDraft, "to">): string | null {
  const goal = to.kind === "chat" ? to.chat : to.at;
  return goal.at === "computer" ? goal.computerId : null;
}
export type HandoutPlaces = HandoverComputer[];

/** Null when it isn't the contract's document even then. The name stays empty, so that every app builds the same document. */
export function handoutHandover({ beganIn, from: { workspaceId, chatId, ...sender }, ...rest }: HandoutDraft, accountId: string, computerId: string): AgentHandover | null {
  const chat = { at: "computer" as const, computerId, workspaceId, chatId };
  return AgentHandoverSchema.safeParse({ version: 1, sentBy: "agent", ...rest, startedBy: { accountId, name: null, chat: beganIn ?? chat }, from: { ...sender, chat } }).data ?? null;
}

/** As much of a chat as one answer may bring: whole messages, the first one cut when it alone is too long. */
export function handoutChat({ endedAt: _endedAt, stopped: _stopped, results: _results, ...chat }: HandoverChat): HandoverChat {
  const messages: HandoverChat["messages"] = []; let left: number = HANDOUT_LIMITS.chatBytes;
  for (const message of chat.messages) {
    const { text, cut } = agentHandoverResult(message.text), bytes = new TextEncoder().encode(text).length;
    if (bytes > left) return { ...chat, messages, more: true };
    messages.push({ ...message, text, ...(cut && { cut: true as const }) }); left -= bytes;
  }
  return { ...chat, messages };
}
