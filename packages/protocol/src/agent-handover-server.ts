import { z } from "zod";
import { AGENT_HANDOVER_REFUSALS, AgentChatPlaceSchema, AgentHandoverSchema, agentHandoverMessage, type AgentHandover, type AgentHandoverRefusal } from "./agent-handover";
import { base64UrlToBytes } from "./b64";
import { verify } from "./crypto/primitives";
import { DEVICE_APPROVAL_LIMITS } from "./device-commands";
import { REMOTE_AGENT_PROVIDERS } from "./remote-agents";
import { RemoteDeviceKeySchema } from "./remote-pairing";

/**
 * Work that an agent hands to a computer through Zeros' server (agent-handover.ts): what the computer asks the server and
 * tells it, and the person's signed answer. The server carries the document and passes answers on. It can't make an answer,
 * and the computer decides by itself, so nothing starts there on the server's word alone. The control plane deploys without
 * this package and keeps a mirror of it.
 */
export const AGENT_HANDOVER_SERVER_CONTEXTS = Object.freeze({
  /** A computer's question and its report, signed with the key it was enrolled with, as `<context>\0<payload>`. */
  request: "zeros.agent.handover.v1/request",
  report: "zeros.agent.handover.v1/report",
  /** A person's answer, signed by one of their apps (agentHandoverAnswerMessage). */
  answer: "zeros.agent.handover.answer.v1",
});
export const AGENT_HANDOVER_SERVER_PATHS = Object.freeze({
  request: "/v1/remote-hosts/handovers",
  report: "/v1/remote-hosts/handovers/report",
  questions: "/v1/remote-hosts/handovers/questions",
  answer: "/v1/remote-hosts/handovers/answer",
  goOn: "/v1/remote-hosts/handovers/go-on",
});
export const AGENT_HANDOVER_SERVER_LIMITS = Object.freeze({
  /** The longest the server holds a computer's question open. */
  holdMs: 25_000,
  /** For the way to the computer and the person's answer together. */
  answerWithinMs: 30 * 60_000,
  /** How far an answer's `signedAt` may sit before the question or after its deadline: two clocks differ. */
  skewMs: DEVICE_APPROVAL_LIMITS.skewMs,
  /** Once nothing of its work runs there any more, a computer that takes no new work asks only this often, and after each change. */
  offRepeatMs: 60 * 60_000,
  items: 32,
  repositories: 200,
  /** What one app may name, and how many of the person's computers an agent hears of. */
  deviceKeys: 64,
  computers: 200,
  resultBytes: 64 * 1024,
  /** A report with the longest result of escaped characters, as JSON text inside JSON. */
  reportBodyBytes: 512 * 1024,
  /** The largest answer to a computer's question. The server gives the rest with the next one, which it answers at once. */
  replyBodyBytes: 1024 * 1024,
});
const L = AGENT_HANDOVER_SERVER_LIMITS;

const uuid = z.uuid().refine(value => value === value.toLowerCase(), "Use the lowercase form of this id");
const b64url = (bytes: number) => z.string().regex(new RegExp(`^[A-Za-z0-9_-]{${Math.ceil((bytes * 4) / 3)}}$`));
const at = z.int().nonnegative();
/** Printable text only: no control, bidi or line separator characters. */
const label = z.string().regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]{1,200}$/u);
/** As a document names a project on a computer: the computer's own id for the repository. */
const repositoryId = z.string().min(1).max(256).regex(/^\S+$/);
const { workspaceId, chatId } = AgentChatPlaceSchema.options[0].shape;
const utf8Bytes = (text: string) => new TextEncoder().encode(text).byteLength;

/** 32 random bytes that a computer makes for one question when it asks, kept until an answer from one of the person's apps
 * uses it up. A second document gets another one, also with the same text. */
export const AgentHandoverChallengeSchema = b64url(32);

/** Signed by the computer, and good for as long as `at` is fresh. `takes`: whether it takes new work from agents. Off, the server
 * offers nothing new and the agent hears that it is turned off there, but stops and questions by number still come for work that
 * runs there. A computer that never asks this is an older Zeros. */
export const AgentHandoverRequestSchema = z.strictObject({
  version: z.literal(1), hostId: uuid, profileId: uuid, at, takes: z.boolean(),
});
export type AgentHandoverRequest = z.infer<typeof AgentHandoverRequestSchema>;

export const AGENT_HANDOVER_DECISIONS = ["yes", "no"] as const;
/** A person's answer, as their app signs and sends it. `deviceKey`: the app's key, as the computer it answers knows it. */
export const AgentHandoverAnswerSchema = z.strictObject({
  decision: z.enum(AGENT_HANDOVER_DECISIONS), challenge: AgentHandoverChallengeSchema,
  /** On the app's clock. */
  signedAt: at,
  deviceKey: RemoteDeviceKeySchema, signature: b64url(64),
});
export type AgentHandoverAnswer = z.infer<typeof AgentHandoverAnswerSchema>;
/** Why a computer didn't take an answer. The question stays open for the person's other apps. */
export const AGENT_HANDOVER_ANSWER_REFUSALS = ["app", "document", "time", "signature"] as const;
export type AgentHandoverAnswerRefusal = typeof AGENT_HANDOVER_ANSWER_REFUSALS[number];

/**
 * The exact bytes an app signs: `<context>\0<decision>\0<challenge>\0<signedAt>\0` and then agentHandoverMessage. The app
 * builds them from the document it shows and the computer from the one it decides about, never from bytes the server passed
 * on as such. The document names the computer, the chat it came from and the person; the challenge, this one question.
 */
export function agentHandoverAnswerMessage(answer: Pick<AgentHandoverAnswer, "decision" | "challenge" | "signedAt">, handover: AgentHandover): Uint8Array {
  const { decision, challenge, signedAt } = AgentHandoverAnswerSchema.pick({ decision: true, challenge: true, signedAt: true })
    .parse({ decision: answer.decision, challenge: answer.challenge, signedAt: answer.signedAt });
  const head = new TextEncoder().encode(`${AGENT_HANDOVER_SERVER_CONTEXTS.answer}\0${decision}\0${challenge}\0${signedAt}\0`), body = agentHandoverMessage(handover);
  const bytes = new Uint8Array(head.byteLength + body.byteLength);
  bytes.set(head);
  bytes.set(body, head.byteLength);
  return bytes;
}

/** Only whether `deviceKey` signed this answer to this document. Whose key that is, and what that app may do there, only the
 * computer knows. */
export function agentHandoverAnswerSigned(answer: AgentHandoverAnswer, handover: AgentHandover): boolean {
  const parsed = AgentHandoverAnswerSchema.safeParse(answer), work = AgentHandoverSchema.safeParse(handover);
  return parsed.success && work.success &&
    verify(base64UrlToBytes(parsed.data.signature), agentHandoverAnswerMessage(parsed.data, work.data), base64UrlToBytes(parsed.data.deviceKey));
}

/** Whether an answer was signed within its question's life, `askedAt` to `deadline` on the computer's clock, give or take
 * the skew. The computer's own challenge already proves that it is newer than the question. */
export const agentHandoverAnswerInTime = (signedAt: number, question: { askedAt: number; deadline: number }) =>
  signedAt >= question.askedAt - L.skewMs && signedAt <= question.deadline + L.skewMs;

/** An app asks with the keys of its own pairings, one for each computer. */
export const AgentHandoverQuestionsRequestSchema = z.strictObject({
  deviceKeys: z.array(RemoteDeviceKeySchema).max(L.deviceKeys).refine(keys => new Set(keys).size === keys.length, "A key is named twice"),
});
export type AgentHandoverQuestionsRequest = z.infer<typeof AgentHandoverQuestionsRequestSchema>;
/** One open question of a computer. The app shows its own names for that computer and the repository, never one from here. */
export const AgentHandoverQuestionSchema = z.strictObject({
  handover: AgentHandoverSchema, challenge: AgentHandoverChallengeSchema,
  /** On the app's clock from when it reads this. */
  leftMs: z.int().positive().max(L.answerWithinMs),
  /** Why the computer didn't take the last answer from one of the keys the app named, or null. */
  refused: z.enum(AGENT_HANDOVER_ANSWER_REFUSALS).nullable(),
  /** The chat in Cloud goes on by itself once the work is over. Only for an app that asks with AGENT_HANDOVER_RESULTS_QUERY:
   * one from before reads no more than the fields above, and a server from before takes no notice of it. */
  comesBack: z.literal(true).optional(),
});
export const AGENT_HANDOVER_RESULTS_QUERY = "results=1";
/** For an app that also reads `goOn`. */
export const AGENT_HANDOVER_GO_ON_QUERY = "results=2";
export type AgentHandoverQuestion = z.infer<typeof AgentHandoverQuestionSchema>;
/** A chat in Cloud whose agents have gone on `times` without the person. Work that it handed on is over, and it waits for their word.
 * `since`: the server's own, so that an answer counts for this question and never for a later one. */
export const AgentGoOnSchema = z.strictObject({ workspaceId: uuid, chatId, times: z.int().positive(), since: z.string().min(1).max(64) });
export type AgentGoOn = z.infer<typeof AgentGoOnSchema>;
export const AgentGoOnAnswerSchema = AgentGoOnSchema.omit({ times: true }).extend({ yes: z.boolean() });
export type AgentGoOnAnswer = z.infer<typeof AgentGoOnAnswerSchema>;
export const AgentHandoverQuestionsReplySchema = z.strictObject({
  questions: z.array(AgentHandoverQuestionSchema).max(L.items),
  /** Only for an app that asks with AGENT_HANDOVER_GO_ON_QUERY. */
  goOn: z.array(AgentGoOnSchema).max(L.items).optional(),
  /** What waits for an app of a computer that this one isn't paired with: which chat asks which computer, and nothing of what it says. */
  elsewhere: z.array(z.strictObject({ workspaceId: uuid, chatId, computer: label })).max(L.items),
});
export type AgentHandoverQuestionsReply = z.infer<typeof AgentHandoverQuestionsReplySchema>;
/** The first valid answer that the server gets is the one it offers. */
export const AgentHandoverAnswerRequestSchema = z.strictObject({ handoverId: uuid, answer: AgentHandoverAnswerSchema });
export type AgentHandoverAnswerRequest = z.infer<typeof AgentHandoverAnswerRequestSchema>;

/** What a computer gets, each item offered again until it has reported on it. */
export const AgentHandoverItemSchema = z.discriminatedUnion("kind", [
  /** `leftMs`: how long it may still wait for a person, on the computer's clock from when it reads this. Zero: too late. */
  z.strictObject({ kind: z.literal("handover"), handover: AgentHandoverSchema, leftMs: z.int().nonnegative().max(L.answerWithinMs) }),
  /** With the document again: a computer keeps only its digest. */
  z.strictObject({ kind: z.literal("answer"), handover: AgentHandoverSchema, answer: AgentHandoverAnswerSchema }),
  z.strictObject({ kind: z.literal("stop"), handoverId: uuid }),
  /** The server lost track of it. The computer says where it stands, and never takes it as new. */
  z.strictObject({ kind: z.literal("state"), handoverId: uuid }),
  /** Where this person's agents may send work here. */
  z.strictObject({ kind: z.literal("repositories"), requestId: uuid, accountId: uuid }),
]);
export type AgentHandoverItem = z.infer<typeof AgentHandoverItemSchema>;
export const AgentHandoverReplySchema = z.strictObject({ items: z.array(AgentHandoverItemSchema).max(L.items) });
export type AgentHandoverReply = z.infer<typeof AgentHandoverReplySchema>;

/** `waiting`: the server's own, until the computer has the document. `needs_answer` comes and goes while it runs. */
export const AGENT_HANDOVER_STATES = ["waiting", "asking", "queued", "running", "needs_answer", "done", "failed", "refused", "denied", "no-answer", "dropped", "stopped"] as const;
export type AgentHandoverState = typeof AGENT_HANDOVER_STATES[number];
/** After one of these nothing changes. */
export const AGENT_HANDOVER_ENDS = ["done", "failed", "refused", "denied", "no-answer", "dropped", "stopped"] as const satisfies readonly AgentHandoverState[];
const REPORTED = AGENT_HANDOVER_STATES.filter(state => state !== "waiting") as [Exclude<AgentHandoverState, "waiting">, ...Exclude<AgentHandoverState, "waiting">[]];
const IN_CHAT: readonly AgentHandoverState[] = ["queued", "running", "needs_answer", "done", "failed"];
const BEFORE_CHAT: readonly AgentHandoverState[] = ["asking", "refused", "denied", "no-answer"];
/** Why a turn failed that nobody stopped, where that is known. */
const CUT_OFF: readonly AgentHandoverRefusal[] = ["no-access", "unanswered"];

/** `newWorkspaces`: whether this person's agents may start in a workspace that the computer makes for them. */
const repositoryName = z.strictObject({ repositoryId, name: label, newWorkspaces: z.boolean() });
type RepositoryName = z.infer<typeof repositoryName>;
/** The repositories a report can name: each that fits once, up to the limit. One that doesn't fit is left out, never the others. */
export function agentHandoverRepositories(rows: readonly RepositoryName[]): RepositoryName[] {
  const named = new Set<string>();
  return rows.map(({ repositoryId, name, newWorkspaces }) => ({ repositoryId, name, newWorkspaces }))
    .filter(row => repositoryName.safeParse(row).success && !named.has(row.repositoryId) && !!named.add(row.repositoryId)).slice(0, L.repositories);
}

const handoverReport = z.strictObject({
  kind: z.literal("handover"), handoverId: uuid,
  /** The computer counts its reports on each piece of work. Only a higher one counts; the same one again is the same report. */
  counter: z.int().positive().max(2 ** 31 - 1),
  state: z.enum(REPORTED),
  /** While it asks: its number for this question. */
  challenge: AgentHandoverChallengeSchema.nullable(),
  /** An answer it didn't take, by its signature. The server never offers that one again. */
  refusedAnswer: z.strictObject({ signature: b64url(64), reason: z.enum(AGENT_HANDOVER_ANSWER_REFUSALS) }).nullable(),
  reason: z.enum(Object.keys(AGENT_HANDOVER_REFUSALS) as [AgentHandoverRefusal, ...AgentHandoverRefusal[]]).nullable(),
  /** On this computer: `computerId` is its host id. */
  chat: z.strictObject({ workspaceId, chatId }).nullable(),
  /** The last answer of its turn, cut to the limit (agentHandoverResult). */
  result: z.strictObject({ text: z.string().max(L.resultBytes).refine(text => utf8Bytes(text) <= L.resultBytes, "The result is too long"), cut: z.boolean() }).nullable(),
  /** What the sender's stop did: it `ended` the work, or nothing, because a person wrote in that chat since. */
  stop: z.enum(["ended", "person-since"]).nullable(),
}).superRefine(({ state, challenge, refusedAnswer, reason, chat, result, stop }, context) => {
  const wrong = (message: string) => context.addIssue({ code: "custom", message });
  if ((challenge !== null) !== (state === "asking")) wrong("A challenge comes with asking, and only then");
  if (refusedAnswer !== null && state !== "asking") wrong("A refused answer leaves the question open");
  if (state === "refused" ? !reason || reason === "unanswered" : reason && !(state === "failed" && CUT_OFF.includes(reason))) wrong("That state doesn't have this reason");
  if (IN_CHAT.includes(state) ? chat === null : BEFORE_CHAT.includes(state) && chat !== null) wrong("Only work that began has a chat");
  if (result !== null && state !== "done" && state !== "failed") wrong("A result comes when its turn ended");
  if (stop === "ended" ? state !== "stopped" : stop === "person-since" && (chat === null || state === "stopped")) wrong("That isn't what a stop did");
});
export const AgentHandoverReportSchema = z.discriminatedUnion("kind", [
  handoverReport,
  /** It never arrived, or its question was forgotten after a day without an answer. */
  z.strictObject({ kind: z.literal("unknown"), handoverId: uuid }),
  /** Only where this person may run agents, and which kinds of agent can start for them now. None while they don't let agents
   * from elsewhere work here. Names, no paths, models or sign-ins. */
  z.strictObject({
    kind: z.literal("repositories"), requestId: uuid, accountId: uuid, disabled: z.boolean(),
    repositories: z.array(repositoryName).max(L.repositories)
      .refine(rows => new Set(rows.map(row => row.repositoryId)).size === rows.length, "A repository is named twice"),
    agents: z.array(z.enum(REMOTE_AGENT_PROVIDERS)).refine(rows => new Set(rows).size === rows.length, "An agent is named twice"),
  }).refine(({ disabled, repositories, agents }) => !disabled || repositories.length + agents.length === 0, "None while it is disabled"),
]);
export type AgentHandoverReport = z.infer<typeof AgentHandoverReportSchema>;
/** Signed by the computer, one report each time. */
export const AgentHandoverReportRequestSchema = z.strictObject({ version: z.literal(1), hostId: uuid, profileId: uuid, at, report: AgentHandoverReportSchema });
export type AgentHandoverReportRequest = z.infer<typeof AgentHandoverReportRequestSchema>;

/** The last answer of a turn as a report carries it: cut where a character begins, and saying so. */
export function agentHandoverResult(text: string): { text: string; cut: boolean } {
  if (utf8Bytes(text) <= L.resultBytes) return { text, cut: false };
  let kept = "", size = 0;
  for (const character of text) {
    const next = size + utf8Bytes(character);
    if (next > L.resultBytes) break;
    kept += character;
    size = next;
  }
  return { text: kept, cut: true };
}
