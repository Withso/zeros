import { HOST_AGENT_CHANGES, HOST_AGENT_READS } from "@zeros/protocol/remote-host-agents";
import { HANDED_WORK_READS, HANDOUT_READS } from "../../../shared/agent-handout";
import { HOST_AUTOMATION_CHANGES, HOST_AUTOMATION_READS } from "@zeros/protocol/remote-host-automation";
import { HOST_GITHUB_CHANGES, HOST_GITHUB_READS } from "@zeros/protocol/remote-host-github";
import { HOST_SPACES_READS } from "@zeros/protocol/remote-host-spaces";
import { HOST_UPDATE_CHANGES, HOST_UPDATE_READS } from "@zeros/protocol/remote-host-update";
import { REMOTE_HISTORY_READS } from "@zeros/protocol/remote-history";
import { REMOTE_SCRIPT_CHANGES, REMOTE_SCRIPT_READS } from "@zeros/protocol/remote-scripts";
import { terminalChanges, terminalQuery } from "../../../shared/remote-terminal-contract";
import { checkoutPath, checkoutReads, checkoutWrites } from "../../../shared/remote-checkout-contract";
import { z } from "zod";
import { AgentHandoverSchema } from "@zeros/protocol/agent-handover";
import { LOCAL_WORKSPACE_STATUSES } from "@zeros/protocol/local-orchestration";
import { parseWorkspaceDisplayName } from "@zeros/protocol/workspace-display-name";
import { RemoteResumeQueueParamsSchema, RemoteUnqueueParamsSchema, RemoteWorkspaceAccessParamsSchema, RemoteWorkspaceReassignParamsSchema, RemoteWorkspaceShareParamsSchema } from "@zeros/protocol/remote-authority";
import { RepositoryCancelPrepareParamsSchema, RepositoryPrepareV2ParamsSchema } from "@zeros/protocol/remote-repositories";
import {
  REMOTE_HISTORY_CHAT_LIMIT, RemoteAgentSignInCancelParamsSchema, RemoteAgentSignInLinkParamsSchema, RemoteAgentSignInReadParamsSchema,
  RemoteAgentsListParamsSchema, RemoteMessageSearchParamsSchema, RemoteTranscriptTextSchema, type RemoteAgentLinkProvider, type RemoteAgentProvider,
} from "@zeros/protocol/remote-agents";

// Keep this module independent of the host database. The controller imports the same validators.
export { REMOTE_TRANSCRIPT_ENTRY_MAX_BYTES as TRANSCRIPT_ENTRY_MAX_BYTES } from "@zeros/protocol/remote-agents";

/**
 * The longest permission title and question prompt a host offers a remote
 * controller, in UTF-16 code units. The host cuts a longer one to fit before
 * it records or publishes the prompt, and the controller admits exactly
 * these, so every prompt the host offers can be shown and answered.
 */
export const REMOTE_PROMPT_LIMITS = { title: 4096, prompt: 16_384 } as const;

/** Text cut to at most `max` code units, ending in an ellipsis when cut, never in half a surrogate pair. */
export function boundRemoteText(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "")}\u2026`;
}

const uuid = z.uuid().refine(value => value === value.toLowerCase(), "Use the lowercase form of this id");
const text = (max: number) => z.string().max(max);
/** As the app's own name field leaves it. */
const workspaceTitle = text(800).refine(value => {
  const parsed = parseWorkspaceDisplayName(value);
  return "title" in parsed && parsed.title === value;
});
const chatTitle = text(512).refine(value => value !== "" && value.trim() === value);
const branchName = z.string().min(1).max(255).regex(/^(?!-)[A-Za-z0-9._/-]+$/).refine(value => !value.includes(".."));

/** Providers whose own sessions a host runs. */
export const HOST_SESSION_PROVIDERS = ["claude", "codex", "opencode", "antigravity", "cursor"] as const satisfies readonly RemoteAgentProvider[];
export const isHostSessionProvider = (value: unknown): value is (typeof HOST_SESSION_PROVIDERS)[number] =>
  (HOST_SESSION_PROVIDERS as readonly unknown[]).includes(value);

/**
 * The permission modes a person may choose for a provider's sessions on a
 * host, named as its Local adapter reads them. Each
 * still asks before edits and commands, or makes none: a mode that acts
 * without asking is never offered, since a person on another device answers
 * for this one. OpenCode's sessions ask through the permission defaults its
 * Local adapter installs, and offer no choice here. Codex's Read-Only isn't
 * offered.
 */
export const HOST_SESSION_MODES = {
  claude: [{ id: "default", name: "Default" }, { id: "plan", name: "Plan" }],
  codex: [{ id: "ask", name: "Ask First" }],
  opencode: [],
  antigravity: [{ id: "default", name: "Ask First" }],
  cursor: [{ id: "ask", name: "Ask First" }, { id: "plan", name: "Plan" }],
} as const satisfies Record<(typeof HOST_SESSION_PROVIDERS)[number], readonly { id: string; name: string }[]>;
/** The one of them that asks before it changes a file or runs a command. Null: such an agent has no modes here, and asks. */
export const HOST_ASK_MODES = { claude: "default", codex: "ask", opencode: null, antigravity: "default", cursor: "ask" } as const satisfies Record<(typeof HOST_SESSION_PROVIDERS)[number], string | null>;
/** What a chat may have saved or an app may ask for. Whether it can be chosen here is another question. */
const HOST_MODE_IDS = ["default", "plan", "ask", "read-only"] as const;
/** A provider's own model id, as its list names it. */
export const HostModelIdSchema = z.string().min(1).max(128).regex(/^[\x21-\x7e]+$/);

/** Agents a chat or workspace may name: the offline fixture, or a provider whose sessions the host runs. */
const HostAgentSchema = z.enum(["fixture", ...HOST_SESSION_PROVIDERS]);
/** The providers a controller can sign in to on a host, through the provider's own login in a host terminal. */
export const HostSignInProviderSchema = z.enum(["claude", "codex", "opencode"]);
export type HostSignInProvider = z.infer<typeof HostSignInProviderSchema>;
/** The providers a controller can sign in to through a link and code their own login gives, with no terminal. */
export type HostLinkSignInProvider = RemoteAgentLinkProvider;

const handoverParams = z.strictObject({ handover: AgentHandoverSchema, agreed: z.boolean(), carried: z.strictObject({ own: z.boolean() }).optional() });
const promptParams = z.strictObject({
  chatId: uuid, prompt: RemoteTranscriptTextSchema.min(1),
  modeId: z.enum(HOST_MODE_IDS).nullable().optional(), modelId: HostModelIdSchema.nullable().optional(),
});
const EmptyParams = z.object({}).strict();

const turn = z.strictObject({ chatId: uuid, turnId: uuid });
const task = turn.extend({ taskId: z.string().min(1).max(256).regex(/^[!-~]+$/) });
export const sessionResponses = {
  AGENT_COMPACT: turn.extend({ started: z.literal(true) }),
  AGENT_STOP_BACKGROUND_TASK: task.extend({ stopped: z.literal(true) }),
  AGENT_BACKGROUND_TASK_OUTPUT: task.extend({ output: text(8192), totalBytes: z.int().nonnegative(), truncated: z.boolean() }),
};
export type SessionCommand =
  | { operation: "AGENT_COMPACT"; params: z.infer<typeof turn> }
  | { operation: "AGENT_STOP_BACKGROUND_TASK" | "AGENT_BACKGROUND_TASK_OUTPUT"; params: z.infer<typeof task> };

export const HOST_OPERATION_PARAMS = {
  "workspace.rerunSetup": REMOTE_SCRIPT_CHANGES["workspace.rerunSetup"].params,
  "workspace.startRun": REMOTE_SCRIPT_CHANGES["workspace.startRun"].params,
  "workspace.stopSetup": REMOTE_SCRIPT_CHANGES["workspace.stopSetup"].params,
  "workspace.stopRun": REMOTE_SCRIPT_CHANGES["workspace.stopRun"].params,
  ...checkoutWrites,
  ...terminalChanges,
  "workspace.createFromBranch": z.strictObject({ branch: branchName, expectedTarget: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/) }),
  "chats.createChild": z.strictObject({ chatId: uuid, parentChatId: uuid, title: text(512).optional() })
    .refine(input => input.chatId !== input.parentChatId),
  "workspace.rename": z.strictObject({ title: workspaceTitle }),
  "workspace.setStatus": z.strictObject({ status: z.enum(LOCAL_WORKSPACE_STATUSES) }),
  "chats.rename": z.strictObject({ chatId: uuid, title: chatTitle }),
  "workspace.share": RemoteWorkspaceShareParamsSchema,
  "workspace.reassign": RemoteWorkspaceReassignParamsSchema,
  "workspace.create": z.object({
    baseBranch: branchName.optional(),
    prompt: text(32_000).optional(),
    agentId: HostAgentSchema.optional(),
  }).strict(),
  "chats.upsert": z.object({
    chat: z.object({ chatId: uuid, title: text(512).optional(), agentId: HostAgentSchema.optional() }).strict(),
  }).strict(),
  AGENT_PROMPT: promptParams,
  /** Work from an agent elsewhere (agent-handover.ts). `agreed`: the person's yes to this exact document.
   * `carried`: an agent on another computer sent it, and the app says so. */
  "agent.handover": handoverParams,
  "agent.handoverApart": handoverParams,
  AGENT_UNQUEUE: RemoteUnqueueParamsSchema,
  AGENT_RESUME_QUEUE: RemoteResumeQueueParamsSchema,
  AGENT_STEER: promptParams.extend({ turnId: uuid }),
  AGENT_CANCEL: turn.extend({ before: z.array(uuid).min(1).max(32).optional() }),
  AGENT_COMPACT: turn,
  AGENT_STOP_BACKGROUND_TASK: task,
  /** The chat's permission mode from its next turn: one of its provider's `HOST_SESSION_MODES`. */
  AGENT_SET_MODE: z.object({ chatId: uuid, modeId: z.enum(HOST_MODE_IDS) }).strict(),
  /** The chat's model from its next turn: one its provider lists on this host, or null for the provider's default. */
  AGENT_SET_MODEL: z.object({ chatId: uuid, modelId: HostModelIdSchema.nullable() }).strict(),
  /** Opens a terminal running the provider's own login on the host; it is then read and written as a terminal. */
  AGENT_SIGN_IN: terminalChanges.PTY_CREATE.extend({ provider: HostSignInProviderSchema }),
  /** Starts the provider's own login on the host for a link and code; `agents.signIn` reads them. */
  AGENT_SIGN_IN_LINK: RemoteAgentSignInLinkParamsSchema,
  AGENT_SIGN_IN_CANCEL: RemoteAgentSignInCancelParamsSchema,
  /** On the host itself, under its own permission: finds or clones the repository a workspace then starts in. */
  "repository.prepare": RepositoryPrepareV2ParamsSchema,
  "repository.cancelPrepare": RepositoryCancelPrepareParamsSchema,
  "hostAgents.signIn": HOST_AGENT_CHANGES["hostAgents.signIn"].params,
  "hostAgents.signInLink": HOST_AGENT_CHANGES["hostAgents.signInLink"].params,
  "hostAgents.signInCancel": HOST_AGENT_CHANGES["hostAgents.signInCancel"].params,
  "hostAgents.write": HOST_AGENT_CHANGES["hostAgents.write"].params,
  "hostAgents.resize": HOST_AGENT_CHANGES["hostAgents.resize"].params,
  "hostAgents.allow": HOST_AGENT_CHANGES["hostAgents.allow"].params,
  "hostAgents.install": HOST_AGENT_CHANGES["hostAgents.install"].params,
  "hostAgents.cancel": HOST_AGENT_CHANGES["hostAgents.cancel"].params,
  "hostUpdate.start": HOST_UPDATE_CHANGES["hostUpdate.start"].params,
  "hostUpdate.cancel": HOST_UPDATE_CHANGES["hostUpdate.cancel"].params,
  "hostAutomation.set": HOST_AUTOMATION_CHANGES["hostAutomation.set"].params,
  "hostGithub.allow": HOST_GITHUB_CHANGES["hostGithub.allow"].params,
  "hostGithub.end": HOST_GITHUB_CHANGES["hostGithub.end"].params,
} as const;

export const TRANSCRIPT_WINDOW_LIMIT = 200;

const historyChatIds = z.array(uuid).max(REMOTE_HISTORY_CHAT_LIMIT).refine(ids => new Set(ids).size === ids.length);
export const HOST_READ_PARAMS = {
  "handout.open": HANDOUT_READS["handout.open"].params,
  "handout.press": HANDOUT_READS["handout.press"].params,
  "handout.answer": HANDOUT_READS["handout.answer"].params,
  "agent.handoverState": HANDED_WORK_READS["agent.handoverState"].params,
  "agent.handoverStop": HANDED_WORK_READS["agent.handoverStop"].params,
  "workspace.setupInfo": REMOTE_SCRIPT_READS["workspace.setupInfo"].params,
  "workspace.runInfo": REMOTE_SCRIPT_READS["workspace.runInfo"].params,
  "workspace.runLog": REMOTE_SCRIPT_READS["workspace.runLog"].params,
  "mcp.resolveComposed": REMOTE_SCRIPT_READS["mcp.resolveComposed"].params,
  "mcp.gateway.status": REMOTE_SCRIPT_READS["mcp.gateway.status"].params,
  ...checkoutReads,
  PTY_LIST: terminalQuery,
  AGENT_BACKGROUND_TASK_OUTPUT: task,
  "workspace.get": z.strictObject({
    promptTarget: z.strictObject({ chatId: uuid, bindingGeneration: z.int().positive().optional() }).optional(),
    historyTarget: z.strictObject({ bindingGeneration: z.int().positive(), chatIds: historyChatIds }).optional(),
  }).refine(input => !input.promptTarget || !input.historyTarget),
  "workspace.access": RemoteWorkspaceAccessParamsSchema,
  "hostUpdate.show": HOST_UPDATE_READS["hostUpdate.show"].params,
  "hostSpaces.show": HOST_SPACES_READS["hostSpaces.show"].params,
  "hostAutomation.show": HOST_AUTOMATION_READS["hostAutomation.show"].params,
  "hostGithub.show": HOST_GITHUB_READS["hostGithub.show"].params,
  "hostAgents.list": HOST_AGENT_READS["hostAgents.list"].params,
  "hostAgents.signInState": HOST_AGENT_READS["hostAgents.signInState"].params,
  "hostAgents.terminal": HOST_AGENT_READS["hostAgents.terminal"].params,
  "workspace.list": EmptyParams,
  /** The agents the host can run. Host-level, like workspace.list: it names no workspace. */
  "agents.list": RemoteAgentsListParamsSchema,
  /** One link sign-in this controller started from this workspace: its link while it waits, then how it ended. */
  "agents.signIn": RemoteAgentSignInReadParamsSchema,
  ...REMOTE_HISTORY_READS,
  "chats.list": EmptyParams,
  "chats.queue": z.strictObject({ chatId: uuid, includeChoice: z.literal(true).optional() }),
  "chats.titleSeeds": z.strictObject({ chatIds: historyChatIds.refine(ids => ids.length > 0) }),
  "chats.summariesForFolder": z.strictObject({ excludeChatId: uuid.optional() }),
  "messages.search": RemoteMessageSearchParamsSchema,
  /** The workspace's uncommitted changes against HEAD, or one file's, bounded in files and bytes. */
  "git.diff": z.strictObject({ path: checkoutPath.optional() }),
  /** The host-owned transcript of one chat in the workspace, newest last. */
  "messages.window": z.object({
    chatId: uuid,
    before: z.number().int().positive().safe().optional(),
    limit: z.number().int().min(1).max(TRANSCRIPT_WINDOW_LIMIT).optional(),
  }).strict(),
} as const;

export type HostOperationName = keyof typeof HOST_OPERATION_PARAMS;
export type HostReadName = keyof typeof HOST_READ_PARAMS;

/** Reads about the whole computer. They name it, and no workspace. */
export const HOST_WIDE_READS: ReadonlySet<string> = new Set([HOST_AGENT_READS, HOST_UPDATE_READS, HOST_SPACES_READS, HOST_AUTOMATION_READS, HOST_GITHUB_READS, HANDOUT_READS, HANDED_WORK_READS].flatMap(reads => Object.keys(reads)));
