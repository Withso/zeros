import { z } from "zod";
import { AgentChatPlaceSchema, AgentHandoverSchema, type AgentHandover } from "@zeros/protocol/agent-handover";
import { HANDOVER_RESULTS, HandoverAnswerSchema, type HandoverComputer } from "./agent-handover";

/**
 * What the agents of a connected computer ask of their person's open apps, so that work reaches another of the person's
 * computers. An app says that it can carry work by reading `handout.open`: from then on the computer sends that one connection
 * a `handout` frame for each question. The app writes the person and the sending computer itself, and a yes comes only from its
 * own card, never from the computer.
 */
export const HANDOUT_LIMITS = Object.freeze({
  /** Questions of one person that wait for an answer at once. */
  cards: 8,
  cardMs: 30 * 60_000,
  /** How long the slowest app may take to say which computers it reaches. */
  placesMs: 3_000,
  /** With a new workspace of a large repository. */
  sendMs: 6 * 60_000,
});
const uuid = z.uuid(), work = AgentHandoverSchema.shape;
const from = work.from.omit({ chat: true }).extend({ workspaceId: uuid, chatId: uuid });
/** The contract's document without the person and the sending computer. `beganIn`: the chat in which the person wrote, or null for the sending one. */
export const HandoutDraftSchema = z.strictObject({
  handoverId: work.handoverId, beganIn: AgentChatPlaceSchema.nullable(), from, handOns: work.handOns, personAt: work.personAt, to: work.to, text: work.text,
});
export type HandoutDraft = z.infer<typeof HandoutDraftSchema>;

const askId = uuid;
export const HandoutAskSchema = z.discriminatedUnion("kind", [
  z.strictObject({ askId, kind: z.literal("places") }),
  /** To one app: hand this over without a yes, and say what the other computer answers. */
  z.strictObject({ askId, kind: z.literal("send"), draft: HandoutDraftSchema }),
  /** To each app that reaches that computer: it asks the person. The app shows its own card. */
  z.strictObject({ askId, kind: z.literal("card"), draft: HandoutDraftSchema, leftMs: z.int().positive().max(HANDOUT_LIMITS.cardMs) }),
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
const sent = z.union([HandoverAnswerSchema, failed, z.strictObject({ state: z.enum(["elsewhere", "unknown"]) })]);
export type HandoutSent = z.infer<typeof sent>;
export const HANDOUT_READS = {
  "handout.open": { params: z.strictObject({}), result: z.strictObject({ asks: z.array(HandoutAskSchema).max(HANDOUT_LIMITS.cards) }) },
  /** What the person pressed on a card. `go`: this app, and no other, now hands the work over with their yes. */
  "handout.press": { params: z.strictObject({ askId, yes: z.boolean() }), result: z.strictObject({ go: z.boolean() }) },
  "handout.answer": {
    params: z.strictObject({ askId, answer: z.union([z.strictObject({ places: HANDOVER_RESULTS.computers.max(200) }), z.strictObject({ sent })]) }),
    result: z.strictObject({ taken: z.boolean() }),
  },
} as const;
export type HandoutRead = keyof typeof HANDOUT_READS;
/** A question that the person answers in this app, with the names that this app has for the other computer and its repository. */
export interface HandoutCard { askId: string; hostId: string; draft: Pick<HandoutDraft, "from" | "to" | "text">; computer: string; repository: string | null; until: number }
/** What a press came to. `over`: it no longer waited. `again`: no answer came, and it still waits. */
export type HandoutPressed = "taken" | "over" | "again";
export type HandoutPlaces = HandoverComputer[];

/** Null when it isn't the contract's document even then. The name stays empty, so that every app builds the same document. */
export function handoutHandover({ beganIn, from: { workspaceId, chatId, ...sender }, ...rest }: HandoutDraft, accountId: string, computerId: string): AgentHandover | null {
  const chat = { at: "computer" as const, computerId, workspaceId, chatId };
  return AgentHandoverSchema.safeParse({ version: 1, sentBy: "agent", ...rest, startedBy: { accountId, name: null, chat: beganIn ?? chat }, from: { ...sender, chat } }).data ?? null;
}
