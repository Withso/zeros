import { z } from "zod";
import { AGENT_HANDOVER_REFUSALS, AgentHandoverSchema, type AgentHandover, type AgentHandoverRefusal } from "@zeros/protocol/agent-handover";
import { REMOTE_AGENT_PROVIDERS } from "@zeros/protocol/remote-agents";

/**
 * What the engine asks the app's main process so that an agent's work reaches another computer, over their private pipe.
 * Nothing here can do anything else there. Main adds who the person is and which computer this one is: the engine doesn't
 * say it, and an agent can't reach the pipe at all.
 */
const uuid = z.uuid(), id = z.string().min(1).max(256), requestId = uuid;
const here = z.strictObject({ workspaceId: id, chatId: id });
const document = AgentHandoverSchema.shape;
/** The contract's document without the person and this computer. `handoverFrom` makes it whole. */
const draft = z.strictObject({
  handoverId: uuid, lead: here, from: here.extend({ title: z.string().nullable(), depth: z.int(), mode: z.string() }),
  handOns: document.handOns, personAt: document.personAt, to: document.to, text: document.text,
});
export type AgentHandoverDraft = z.infer<typeof draft>;
export const HandoverRequestSchema = z.discriminatedUnion("action", [
  z.strictObject({ type: z.literal("handover.request"), requestId, action: z.literal("computers") }),
  /** `agreed`: the person's yes to exactly this draft, which was sent before without it. */
  z.strictObject({ type: z.literal("handover.request"), requestId, action: z.literal("send"), draft, agreed: z.boolean() }),
  /** `messages`: false for the state alone. An agent that waits asks for it every few seconds. */
  z.strictObject({ type: z.literal("handover.request"), requestId, action: z.literal("read"), hostId: uuid, workspaceId: uuid, chatId: uuid, messages: z.boolean() }),
]);
/** The longest that work may take to begin there: a new workspace of a large repository. */
export const HANDOVER_START_MS = 5 * 60_000;
export type HandoverRequest = z.infer<typeof HandoverRequestSchema>;

const computer = z.strictObject({
  computer: uuid, name: z.string(), online: z.boolean(), takesWork: z.enum(["yes", "asks", "no"]),
  repositories: z.array(z.strictObject({ repository: id, name: z.string(), newWorkspaces: z.boolean() })),
  agents: z.array(z.enum(REMOTE_AGENT_PROVIDERS)),
});
export type HandoverComputer = z.infer<typeof computer>;
const refusal = z.enum(Object.keys(AGENT_HANDOVER_REFUSALS) as [AgentHandoverRefusal]);
const reached = z.strictObject({ state: z.enum(["started", "queued", "running", "dropped"]), workspaceId: uuid, chatId: uuid });
/** What the other computer answers to a handover. */
export const HandoverAnswerSchema = z.union([z.strictObject({ state: z.literal("ask") }), z.strictObject({ state: z.literal("refused"), reason: refusal }), reached]);
const sent = z.discriminatedUnion("state", [
  /** `repository`: its name there, for a new chat. */
  z.strictObject({ state: z.literal("ask"), computer: z.string(), repository: z.string().nullable() }),
  z.strictObject({ state: z.literal("refused"), reason: refusal }),
  /** The computer or this app said no before anything began. */
  z.strictObject({ state: z.literal("failed"), message: z.string() }),
  /** No answer came, and asking again gave none either. */
  z.strictObject({ state: z.literal("unknown") }),
  ...(["started", "queued", "running", "dropped"] as const).map(state => reached.extend({ state: z.literal(state), computer: z.string() })),
]);
export type HandoverSent = z.infer<typeof sent>;
const chat = z.strictObject({
  state: z.enum(["idle", "working", "needs_answer", "error"]), revision: z.string(),
  messages: z.array(z.strictObject({ id: z.string(), role: z.enum(["user", "assistant"]), text: z.string(), createdAt: z.number() })),
});
export type HandoverChat = z.infer<typeof chat>;
export const HANDOVER_RESULTS = { computers: z.array(computer), send: sent, read: chat } as const;
export type HandoverResults = { [K in keyof typeof HANDOVER_RESULTS]: z.infer<(typeof HANDOVER_RESULTS)[K]> };
export const HandoverResponseSchema = z.strictObject({
  type: z.literal("host.handover.response"), requestId, data: z.unknown().optional(), refused: z.string().max(1000).optional(),
});

/** Null when it isn't the contract's document even then. */
export function handoverFrom({ lead, from, ...rest }: AgentHandoverDraft, person: { accountId: string; name: string | null }, computerId: string): AgentHandover | null {
  const at = "computer" as const, { workspaceId, chatId, ...sender } = from;
  const whole = AgentHandoverSchema.safeParse({ version: 1, sentBy: "agent", ...rest,
    startedBy: { ...person, chat: { at, computerId, ...lead } }, from: { ...sender, chat: { at, computerId, workspaceId, chatId } } });
  return whole.success ? whole.data : null;
}

/** `repository`: where a new chat goes. `chat`: the name of one that is there, when it got one. */
export interface HandoverAsk { computer: string; repository: string | null; chat: string | null; draft: Pick<AgentHandoverDraft, "to" | "text"> }
export interface HandoverQuestion { computer: string; title: string; text: string; details: string[] }
/** What the person reads before they say yes: who asks is the chat itself; where, which agent, and whose sign-in pays. */
export function handoverQuestion({ computer, repository, chat, draft: { to, text } }: HandoverAsk, agentName: (id: string) => string): HandoverQuestion {
  const at = repository ? ` in ${repository}` : "";
  const details = to.kind === "chat" ? [chat ? `In the chat “${chat}”` : "In an earlier chat"]
    : [`${agentName(to.provider)}${to.model ? ` · ${to.model}` : ""}`, to.workspace.kind === "new" ? `New workspace${at}${to.workspace.baseBranch ? `, from ${to.workspace.baseBranch}` : ""}` : `Existing workspace${at}`];
  return { computer, title: `Let this agent hand work to ${computer}?`, text, details: [...details, `Uses the sign-in on ${computer}`] };
}
