import { z } from "zod";
import { ed25519Verified } from "../cloud/local-commands/machines.js";

// The control plane deploys without @zeros/protocol. handover-contract.test.ts keeps this mirror of the document in
// packages/protocol/src/agent-handover.ts, its sentence about a missing model, of all of agent-handover-server.ts and of the
// message in agent-handover-result.ts aligned.

const uuid = z.uuid().refine(value => value === value.toLowerCase(), "Use the lowercase form of this id");
const b64url = (bytes: number) => z.string().regex(new RegExp(`^[A-Za-z0-9_-]{${Math.ceil((bytes * 4) / 3)}}$`));
const key = z.string().min(1).max(256).regex(/^\S+$/);
const label = z.string().regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]{1,200}$/u);
const id = z.string().min(1).max(100).regex(/^[A-Za-z0-9_:-][A-Za-z0-9_.:-]*$/);
const RemoteDeviceKeySchema = b64url(32);
const MODE_LEVELS = ["plan", "ask", "auto", "full"] as const;
const level = z.enum(MODE_LEVELS);

export const AGENT_HANDOVER_CONTEXT = "zeros.agent.handover.v1";
export const AgentChatPlaceSchema = z.discriminatedUnion("at", [
  z.strictObject({ at: z.literal("computer"), computerId: uuid, workspaceId: id, chatId: id }),
  z.strictObject({ at: z.literal("cloud"), workspaceId: uuid, chatId: id }),
]);
export type AgentChatPlace = z.infer<typeof AgentChatPlaceSchema>;
const name = z.string().trim().min(1).max(120).regex(/^[^\0]+$/).nullable();
const provider = z.enum(["claude", "codex", "cursor", "opencode", "antigravity"]);
const agent = { provider, model: z.string().min(1).max(256).nullable(), effort: z.string().min(1).max(32).nullable(), name };
const workspace = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("existing"), workspaceId: id }),
  z.strictObject({ kind: z.literal("new"), name, baseBranch: z.string().min(1).max(256).nullable() }),
]);
export const AgentHandoverSchema = z.strictObject({
  version: z.literal(1),
  handoverId: uuid,
  sentBy: z.literal("agent"),
  startedBy: z.strictObject({ accountId: uuid, name: label.nullable(), chat: AgentChatPlaceSchema }),
  from: z.strictObject({ chat: AgentChatPlaceSchema, title: label.nullable(), depth: z.int().min(0).max(3), mode: level }),
  handOns: z.int().positive().max(100_000),
  personAt: z.int().nonnegative(),
  to: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("chat"), chat: AgentChatPlaceSchema }),
    z.strictObject({ kind: z.literal("new-chat"), at: z.discriminatedUnion("at", [
      z.strictObject({ at: z.literal("computer"), computerId: uuid }), z.strictObject({ at: z.literal("cloud") }),
    ]), projectId: key, workspace, ...agent, mode: level }),
  ]),
  text: z.string().min(1).max(16_384).regex(/\S/),
}).refine(({ from, to }) => to.kind === "chat" || MODE_LEVELS.indexOf(to.mode) <= MODE_LEVELS.indexOf(from.mode), "A new chat's mode is never looser than the sender's");
export type AgentHandover = z.infer<typeof AgentHandoverSchema>;

/** Sorted-key JSON of what a schema has read, so of plain values only. */
const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical) : value === null || typeof value !== "object" ? value
  : Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : 1).map(([name, item]) => [name, canonical(item)]));
export const agentHandoverMessage = (handover: AgentHandover): Uint8Array =>
  Buffer.from(`${AGENT_HANDOVER_CONTEXT}\0${JSON.stringify(canonical(AgentHandoverSchema.parse(handover)))}`);

export const AGENT_HANDOVER_REFUSALS = {
  "elsewhere": "This work is for another place.",
  "other-person": "This work belongs to another person.",
  "no-access": "The person may not run agents there.",
  "no-chat": "That chat isn't there.",
  "not-possible": "That place can't do this as asked: with this agent, model, effort or mode, this branch, or a name for the workspace. Leave it out or choose another, then send it again.",
  "administrator": "An administrator doesn't let agents from elsewhere work there.",
  "disabled": "The person doesn't let agents from elsewhere work there.",
  "stopped-by-person": "The user stopped that chat. Agents cannot restart it until the user sends a message there.",
  "too-deep": "Agents may make chats three below the one where a person wrote, and this chat is the third. Do the work here, or say what is open and end your turn.",
  "without-person": "Agents have handed work on too often without a person. Say what is open and end your turn. It goes on when the person writes.",
  "too-many": "Agents from elsewhere have sent this person's 300 messages for this hour. Say what is open and end your turn. Try again later.",
  "busy": "8 chats of this work are already working there, the most at once. Do the work here, or wait until one has finished and send it again.",
  "unanswered": "The person didn't answer in time, so nothing was decided. Say what is open and end your turn.",
} as const;
export type AgentHandoverRefusal = keyof typeof AGENT_HANDOVER_REFUSALS;
export function agentModelThere(model: string, has: readonly string[]): string | null {
  const plain = (id: string) => id.replace(/\[1m\]$/i, "");
  return has.find(id => id === model) ?? has.find(id => plain(id) === plain(model)) ?? null;
}
const NAMED_MODELS = 20, MISSING_MODEL_CHARS = 900;
export function agentModelMissing(agent: string, where: string, model: string, has: readonly string[]): string {
  return listing(has, ids => `${agent} ${where} has no model "${short(model)}". It has: ${ids}. Without a model it takes its default.`);
}
export function agentEffortMissing(agent: string, where: string, model: string | null, effort: string, has: readonly string[]): string {
  if (model === null) return `${agent} ${where} takes an effort only for a model that is named with it. Name the model too, or leave the effort out.`;
  return has.length ? listing(has, names => `"${short(model)}" ${where} has no effort "${effort}". It has: ${names}. Without an effort it takes its default.`)
    : `"${short(model)}" ${where} has no effort to choose. Leave it out, and it takes its default.`;
}
const short = (id: string) => id.length > 100 ? `${id.slice(0, 100)}…` : id;
function listing(has: readonly string[], say: (names: string) => string): string {
  let shown = has.slice(0, NAMED_MODELS);
  const said = () => say(shown.join(", ") + (shown.length < has.length ? " and more" : ""));
  while (shown.length > 1 && said().length > MISSING_MODEL_CHARS) shown = shown.slice(0, -1);
  return said();
}

export const AGENT_HANDOVER_SERVER_CONTEXTS = Object.freeze({
  request: "zeros.agent.handover.v1/request",
  report: "zeros.agent.handover.v1/report",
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
  holdMs: 25_000,
  answerWithinMs: 30 * 60_000,
  skewMs: 300_000,
  offRepeatMs: 60 * 60_000,
  items: 32,
  repositories: 200,
  deviceKeys: 64,
  computers: 200,
  resultBytes: 64 * 1024,
  reportBodyBytes: 512 * 1024,
  replyBodyBytes: 1024 * 1024,
});
const L = AGENT_HANDOVER_SERVER_LIMITS;

const at = z.int().nonnegative();
const { workspaceId, chatId } = AgentChatPlaceSchema.options[0].shape;

export const AgentHandoverChallengeSchema = b64url(32);

export const AgentHandoverRequestSchema = z.strictObject({
  version: z.literal(1), hostId: uuid, profileId: uuid, at, takes: z.boolean(),
});
export type AgentHandoverRequest = z.infer<typeof AgentHandoverRequestSchema>;

export const AGENT_HANDOVER_DECISIONS = ["yes", "no"] as const;
export const AgentHandoverAnswerSchema = z.strictObject({
  decision: z.enum(AGENT_HANDOVER_DECISIONS), challenge: AgentHandoverChallengeSchema,
  signedAt: at,
  deviceKey: RemoteDeviceKeySchema, signature: b64url(64),
});
export type AgentHandoverAnswer = z.infer<typeof AgentHandoverAnswerSchema>;
export const AGENT_HANDOVER_ANSWER_REFUSALS = ["app", "document", "time", "signature"] as const;
export type AgentHandoverAnswerRefusal = typeof AGENT_HANDOVER_ANSWER_REFUSALS[number];

export function agentHandoverAnswerMessage(answer: Pick<AgentHandoverAnswer, "decision" | "challenge" | "signedAt">, handover: AgentHandover): Uint8Array {
  const { decision, challenge, signedAt } = AgentHandoverAnswerSchema.pick({ decision: true, challenge: true, signedAt: true })
    .parse({ decision: answer.decision, challenge: answer.challenge, signedAt: answer.signedAt });
  return Buffer.concat([Buffer.from(`${AGENT_HANDOVER_SERVER_CONTEXTS.answer}\0${decision}\0${challenge}\0${signedAt}\0`), agentHandoverMessage(handover)]);
}

export function agentHandoverAnswerSigned(answer: AgentHandoverAnswer, handover: AgentHandover): boolean {
  const parsed = AgentHandoverAnswerSchema.safeParse(answer), work = AgentHandoverSchema.safeParse(handover);
  return parsed.success && work.success && ed25519Verified(parsed.data.deviceKey, agentHandoverAnswerMessage(parsed.data, work.data), parsed.data.signature);
}

export const agentHandoverAnswerInTime = (signedAt: number, question: { askedAt: number; deadline: number }) =>
  signedAt >= question.askedAt - L.skewMs && signedAt <= question.deadline + L.skewMs;

export const AgentHandoverQuestionsRequestSchema = z.strictObject({
  deviceKeys: z.array(RemoteDeviceKeySchema).max(L.deviceKeys).refine(keys => new Set(keys).size === keys.length, "A key is named twice"),
});
export type AgentHandoverQuestionsRequest = z.infer<typeof AgentHandoverQuestionsRequestSchema>;
export const AgentHandoverQuestionSchema = z.strictObject({
  handover: AgentHandoverSchema, challenge: AgentHandoverChallengeSchema,
  leftMs: z.int().positive().max(L.answerWithinMs),
  refused: z.enum(AGENT_HANDOVER_ANSWER_REFUSALS).nullable(),
  comesBack: z.literal(true).optional(),
});
export const AGENT_HANDOVER_RESULTS_QUERY = "results=1";
export const AGENT_HANDOVER_GO_ON_QUERY = "results=2";
export type AgentHandoverQuestion = z.infer<typeof AgentHandoverQuestionSchema>;
export const AgentGoOnSchema = z.strictObject({ workspaceId: uuid, chatId, times: z.int().positive(), since: z.string().min(1).max(64) });
export type AgentGoOn = z.infer<typeof AgentGoOnSchema>;
export const AgentGoOnAnswerSchema = AgentGoOnSchema.omit({ times: true }).extend({ yes: z.boolean() });
export type AgentGoOnAnswer = z.infer<typeof AgentGoOnAnswerSchema>;
export const AgentHandoverQuestionsReplySchema = z.strictObject({
  questions: z.array(AgentHandoverQuestionSchema).max(L.items),
  goOn: z.array(AgentGoOnSchema).max(L.items).optional(),
  elsewhere: z.array(z.strictObject({ workspaceId: uuid, chatId, computer: label })).max(L.items),
});
export type AgentHandoverQuestionsReply = z.infer<typeof AgentHandoverQuestionsReplySchema>;
export const AgentHandoverAnswerRequestSchema = z.strictObject({ handoverId: uuid, answer: AgentHandoverAnswerSchema });
export type AgentHandoverAnswerRequest = z.infer<typeof AgentHandoverAnswerRequestSchema>;

export const AgentHandoverItemSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("handover"), handover: AgentHandoverSchema, leftMs: z.int().nonnegative().max(L.answerWithinMs) }),
  z.strictObject({ kind: z.literal("answer"), handover: AgentHandoverSchema, answer: AgentHandoverAnswerSchema }),
  z.strictObject({ kind: z.literal("stop"), handoverId: uuid }),
  z.strictObject({ kind: z.literal("state"), handoverId: uuid }),
  z.strictObject({ kind: z.literal("repositories"), requestId: uuid, accountId: uuid }),
]);
export type AgentHandoverItem = z.infer<typeof AgentHandoverItemSchema>;
export const AgentHandoverReplySchema = z.strictObject({ items: z.array(AgentHandoverItemSchema).max(L.items) });
export type AgentHandoverReply = z.infer<typeof AgentHandoverReplySchema>;

export const AGENT_HANDOVER_STATES = ["waiting", "asking", "queued", "running", "needs_answer", "done", "failed", "refused", "denied", "no-answer", "dropped", "stopped"] as const;
export type AgentHandoverState = typeof AGENT_HANDOVER_STATES[number];
export const AGENT_HANDOVER_ENDS = ["done", "failed", "refused", "denied", "no-answer", "dropped", "stopped"] as const satisfies readonly AgentHandoverState[];
const REPORTED = AGENT_HANDOVER_STATES.filter(state => state !== "waiting") as [Exclude<AgentHandoverState, "waiting">, ...Exclude<AgentHandoverState, "waiting">[]];
const IN_CHAT: readonly AgentHandoverState[] = ["queued", "running", "needs_answer", "done", "failed"];
const BEFORE_CHAT: readonly AgentHandoverState[] = ["asking", "refused", "denied", "no-answer"];
const CUT_OFF: readonly AgentHandoverRefusal[] = ["no-access", "unanswered"];

const handoverReport = z.strictObject({
  kind: z.literal("handover"), handoverId: uuid,
  counter: z.int().positive().max(2 ** 31 - 1),
  state: z.enum(REPORTED),
  challenge: AgentHandoverChallengeSchema.nullable(),
  refusedAnswer: z.strictObject({ signature: b64url(64), reason: z.enum(AGENT_HANDOVER_ANSWER_REFUSALS) }).nullable(),
  reason: z.enum(Object.keys(AGENT_HANDOVER_REFUSALS) as [AgentHandoverRefusal, ...AgentHandoverRefusal[]]).nullable(),
  chat: z.strictObject({ workspaceId, chatId }).nullable(),
  result: z.strictObject({ text: z.string().max(L.resultBytes).refine(text => Buffer.byteLength(text) <= L.resultBytes, "The result is too long"), cut: z.boolean() }).nullable(),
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
  z.strictObject({ kind: z.literal("unknown"), handoverId: uuid }),
  z.strictObject({
    kind: z.literal("repositories"), requestId: uuid, accountId: uuid, disabled: z.boolean(),
    repositories: z.array(z.strictObject({ repositoryId: key, name: label, newWorkspaces: z.boolean() })).max(L.repositories)
      .refine(rows => new Set(rows.map(row => row.repositoryId)).size === rows.length, "A repository is named twice"),
    agents: z.array(provider).refine(rows => new Set(rows).size === rows.length, "An agent is named twice"),
  }).refine(({ disabled, repositories, agents }) => !disabled || repositories.length + agents.length === 0, "None while it is disabled"),
]);
export type AgentHandoverReport = z.infer<typeof AgentHandoverReportSchema>;
export const AgentHandoverReportRequestSchema = z.strictObject({ version: z.literal(1), hostId: uuid, profileId: uuid, at, report: AgentHandoverReportSchema });
export type AgentHandoverReportRequest = z.infer<typeof AgentHandoverReportRequestSchema>;

export interface AgentHandoverOver { sessionId: string; ended: "completed" | "failed" }
export const AGENT_HANDOVER_OVER_ACTION = "handover-result";
export const AGENT_HANDOVER_OVER_LABEL = "Chat finished";
export const agentHandoverOver = (work: readonly AgentHandoverOver[]): string =>
  ["[Zeros] Work you handed on is over:", ...work.map(({ sessionId, ended }) => `- ${sessionId}: ${ended}`), "", "Read the answer with message.list and its sessionId."].join("\n");
