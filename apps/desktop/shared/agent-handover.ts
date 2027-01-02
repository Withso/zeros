import { z } from "zod";
import { AGENT_HANDOVER_REFUSALS, AgentHandoverSchema, type AgentHandover, type AgentHandoverRefusal } from "@zeros/protocol/agent-handover";
import { modelSettingsText } from "@zeros/protocol/agent-messages";
import { REMOTE_AGENT_PROVIDERS } from "@zeros/protocol/remote-agents";

/**
 * What the engine asks the app's main process so that an agent's work reaches another computer, over their private pipe.
 * Nothing here can do anything else there. Main adds who the person is and which computer this one is: the engine doesn't
 * say it, and an agent can't reach the pipe at all.
 */
/** Where another computer has its ID. */
export const CLOUD = "cloud";
/** One of the person's computers, or Cloud. */
export const HandoverPlaceSchema = z.union([z.uuid(), z.literal(CLOUD)]);
const place = HandoverPlaceSchema;
export const HANDOVER_CHAT_STATES = ["idle", "working", "needs_answer", "error"] as const;
const uuid = z.uuid(), id = z.string().min(1).max(256), requestId = uuid;
const here = z.strictObject({ workspaceId: id, chatId: id });
const document = AgentHandoverSchema.shape;
/** The contract's document without the person and this computer. `handoverFrom` makes it whole. */
const draft = z.strictObject({
  handoverId: uuid, lead: here, from: here.extend({ title: z.string().nullable(), depth: z.int(), mode: z.string() }),
  handOns: document.handOns, personAt: document.personAt, to: document.to, text: document.text,
});
export type AgentHandoverDraft = z.infer<typeof draft>;
/** Far more than ever wait in one chat. */
export const HANDOVER_STOPS_AT_ONCE = 100;
export const HandoverRequestSchema = z.discriminatedUnion("action", [
  z.strictObject({ type: z.literal("handover.request"), requestId, action: z.literal("computers") }),
  /** `agreed`: the person's yes to exactly this draft, which was sent before without it. `always`: and to this project on that
   * computer from now on. */
  z.strictObject({ type: z.literal("handover.request"), requestId, action: z.literal("send"), draft, agreed: z.boolean(), always: z.boolean().optional() }),
  /** `messages`: false for the state alone. An agent that waits asks for it every few seconds. `after`: the last one it has read.
   * `known`: the state it has. Cloud then answers once there is another one, a computer at once. `work`: the number of the newest
   * work that this Mac sent there. A computer alone knows whether that is over: what its agent handed on may still wake it. */
  z.strictObject({ type: z.literal("handover.request"), requestId, action: z.literal("read"), hostId: place, workspaceId: uuid, chatId: uuid, messages: z.boolean(),
    after: id.optional(), known: z.enum(HANDOVER_CHAT_STATES).optional(), work: uuid.optional() }),
  /** Whether a chat may go on by itself now, right before it does: whoever hasn't heard from Zeros for a while asks once. */
  z.strictObject({ type: z.literal("handover.request"), requestId, action: z.literal("results") }),
  /** Ends what a chat there does for the chats that handed it work. All of theirs, by number, the newest first. */
  z.strictObject({ type: z.literal("handover.request"), requestId, action: z.literal("stop"), hostId: place, handoverIds: z.array(uuid).min(1).max(HANDOVER_STOPS_AT_ONCE) }),
]);
/** The turn that asked has ended: nobody waits for that answer any more. */
export const HandoverCancelSchema = z.strictObject({ type: z.literal("handover.cancel"), requestId });
/** The longest that work may take to begin there: a new workspace of a large repository. */
export const HANDOVER_START_MS = 5 * 60_000;
export type HandoverRequest = z.infer<typeof HandoverRequestSchema>;

const computer = z.strictObject({
  computer: place, name: z.string(), online: z.boolean(), takesWork: z.enum(["yes", "asks", "no"]),
  repositories: z.array(z.strictObject({ repository: id, name: z.string(), newWorkspaces: z.boolean() })),
  agents: z.array(z.enum(REMOTE_AGENT_PROVIDERS)),
  /** What an agent has to know before it sends work there. */
  note: z.string().optional(),
});
export type HandoverComputer = z.infer<typeof computer>;
const refusal = z.enum(Object.keys(AGENT_HANDOVER_REFUSALS) as [AgentHandoverRefusal]);
const reached = z.strictObject({ state: z.enum(["started", "queued", "running", "dropped"]), workspaceId: uuid, chatId: uuid });
/** In Cloud also whose the workspace is: its chat's ID names it. */
export const HandoverInCloudSchema = reached.extend({ organizationId: uuid });
const reachedAt = reached.extend({ organizationId: uuid.optional() });
/** What the other computer answers to a handover. */
export const HandoverAnswerSchema = z.union([z.strictObject({ state: z.literal("ask") }), z.strictObject({ state: z.literal("refused"), reason: refusal }), reached]);
const sent = z.discriminatedUnion("state", [
  /** `repository`: its name there, for a new chat. `owner`: the organization in Cloud that it goes to. `always`: the name of the
   * project for which the person can let that computer take work without a question from now on. `model`: what that computer calls
   * the one that was named. */
  z.strictObject({ state: z.literal("ask"), computer: z.string(), repository: z.string().nullable(), owner: z.string().optional(), always: z.string().min(1).optional(), model: z.string().optional() }),
  z.strictObject({ state: z.literal("refused"), reason: refusal }),
  /** The computer or this app said no before anything began. */
  z.strictObject({ state: z.literal("failed"), message: z.string() }),
  /** No answer came, and asking again gave none either. */
  z.strictObject({ state: z.literal("unknown") }),
  ...(["started", "queued", "running", "dropped"] as const).map(state => reachedAt.extend({ state: z.literal(state), computer: z.string() })),
]);
export type HandoverSent = z.infer<typeof sent>;
const chat = z.strictObject({
  /** `waiting`: something was sent there and hasn't begun, with nothing at work in that chat or behind what works there. `more`: there are later messages than these. `endedAt`: when its last turn ended, null while it works. `stopped`: a person stopped it, or it never
   * began, so there is nothing to tell. `results`: Zeros has switched off that a chat goes on by itself. None of the three is ever sent to a computer: an older one refuses what it doesn't know. `cut`: only the beginning of that one. */
  state: z.enum(HANDOVER_CHAT_STATES), waiting: z.enum(["first", "behind"]).optional(), revision: z.string(), more: z.boolean().optional(), endedAt: z.number().nullable().optional(), stopped: z.literal(true).optional(), results: z.literal(false).optional(),
  messages: z.array(z.strictObject({ id: z.string(), role: z.enum(["user", "assistant"]), text: z.string(), createdAt: z.number(), cut: z.literal(true).optional() })),
});
export type HandoverChat = z.infer<typeof chat>;
/** `person-since`: it goes on, because a person has written there since or their own message runs. `over`: nothing worked there any more. */
export const HANDOVER_STOPS = ["ended", "person-since", "over"] as const;
const stopped = z.strictObject({ result: z.enum(HANDOVER_STOPS) });
export type HandoverStopped = z.infer<typeof stopped>;
export const HANDOVER_RESULTS = { computers: z.array(computer), send: sent, read: chat, stop: stopped, results: z.boolean() } as const;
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

/** Whether agents may go on without the person, the same question on this Mac and in Cloud. `passed`: "50 times". */
export const goOnQuestion = (passed: string) => `Agents passed work on ${passed} without you. Continue?`;
export const GO_ON = "Continue", GO_ON_NOT = "Stop here";

/** `repository`: where a new chat goes. `chat`: the name of one that is there, when it got one. `owner`: the organization in
 * Cloud it belongs to, where that isn't the person themselves. `mode`: the asking chat's. `model`: the name that the place which
 * runs it has for the model. `goesOn`: where the asking chat is, if it goes on by itself once the work is over. */
export interface HandoverAsk { computer: string; repository: string | null; chat: string | null; owner?: string | undefined; mode?: string | undefined; always?: string | undefined; model?: string | undefined; goesOn?: "here" | "computer" | "cloud" | undefined; draft: Pick<AgentHandoverDraft, "to" | "text"> }
/** `always`: the name of the choice between the two, where the card offers it. */
export interface HandoverQuestion { computer: string; title: string; text: string; details: string[]; always?: string }
/** The same in parts, for a card that has a place for each. */
export interface HandoverParts {
  computer: string;
  /** It goes to Cloud, where nobody has to have a computer on. */
  cloud: boolean;
  text: string;
  repository: string | null;
  /** To a chat that is there, by its name if it got one. */
  chat?: { name: string | null };
  /** Or to a new one. `model`: null for the agent's own choice. `from`: the branch a new workspace starts from. */
  start?: { agent: string; model: string | null; effort: string | null; workspace: "new" | "existing"; from: string | null };
  owner?: string;
  /** Nobody is asked there for a step. */
  alone: boolean;
  goesOn?: "here" | "computer" | "cloud";
  /** The project that the person can allow there for good. */
  always?: string;
}
export function handoverParts({ computer, repository, chat, owner, mode, always, model, goesOn, draft: { to, text } }: HandoverAsk, agentName: (id: string) => string, modelName: (provider: string, id: string) => string | undefined = () => undefined): HandoverParts {
  const cloud = (to.kind === "chat" ? to.chat : to.at).at === "cloud";
  return {
    computer, cloud, text, repository, ...(owner && { owner }), ...(goesOn && { goesOn }), ...(always && { always }),
    // A chat in Cloud has a machine of its own and asks nobody there. Here the person's chat may ask for every step, and "Always"
    // holds for their chats that do.
    alone: cloud && (mode !== "full" || !!always) && !(to.kind === "new-chat" && to.mode === "plan"),
    ...(to.kind === "chat" ? { chat: { name: chat } } : { start: {
      agent: agentName(to.provider), model: to.model ? (model ?? modelName(to.provider, to.model) ?? to.model).replace(/^claude\s+/i, "") : null, effort: modelSettingsText({ effort: to.effort ?? undefined }),
      workspace: to.workspace.kind, from: to.workspace.kind === "new" ? to.workspace.baseBranch : null,
    } }),
  };
}

/** What the person reads before they say yes: who asks is the chat itself; where, which agent, model and effort, and whose sign-in pays. */
export function handoverQuestion(...asked: Parameters<typeof handoverParts>): HandoverQuestion {
  const { computer, cloud, text, repository, chat, start, owner, alone, goesOn, always } = handoverParts(...asked);
  const at = repository ? ` in ${repository}` : "", whose = owner ? ` · ${owner}` : "";
  const details = start ? [[start.agent, start.model ?? "Default model", start.effort].filter(Boolean).join(" · "), `${start.workspace === "new" ? `New workspace${at}${start.from ? `, from ${start.from}` : ""}` : `Existing workspace${at}`}${whose}`]
    : [`${chat?.name ? `In the chat “${chat.name}”` : "In an earlier chat"}${whose}`];
  return { computer, title: `Let this agent hand work to ${computer}?`, text, details: [...details,
    !cloud ? `Uses the sign-in on ${computer}` : start ? `Uses your ${start.agent} sign-in in Cloud` : "Uses your sign-in in Cloud",
    ...(alone ? ["Works on its own machine in Cloud without asking"] : []),
    ...(goesOn ? [`This chat goes on by itself when the work is done${goesOn === "cloud" ? ", and wakes its machine" : goesOn === "computer" ? ", while Zeros is open here" : ""}`] : [])], ...(always && { always: `Always allow in ${always}` }) };
}
