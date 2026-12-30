import { RemoteRewindRequestSchema } from "@zeros/protocol/remote-rewinds";
import { HOST_AGENT_CHANGES, HOST_AGENT_READS } from "@zeros/protocol/remote-host-agents";
import { HANDED_WORK_READS, HANDOUT_READS } from "../../../shared/agent-handout";
import { HOST_APPROVAL_CHANGES, HOST_APPROVAL_READS } from "@zeros/protocol/remote-host-approvals";
import { HOST_AUTOMATION_CHANGES, HOST_AUTOMATION_READS } from "@zeros/protocol/remote-host-automation";
import { RemoteGithubProjectSchema, RemoteSignedIntentSchema } from "@zeros/protocol/remote-github";
import { HOST_GITHUB_CHANGES, HOST_GITHUB_READS, RemoteContinuedBranchSchema } from "@zeros/protocol/remote-host-github";
import { HOST_SPACES_READS } from "@zeros/protocol/remote-host-spaces";
import { HOST_UPDATE_CHANGES, HOST_UPDATE_READS } from "@zeros/protocol/remote-host-update";
import { REMOTE_HISTORY_READS } from "@zeros/protocol/remote-history";
import { PREVIEW_READS, PREVIEW_SERVER_READS } from "@zeros/protocol/remote-previews";
import { REMOTE_SCRIPT_CHANGES, REMOTE_SCRIPT_READS } from "@zeros/protocol/remote-scripts";
import { terminalChanges, terminalQuery } from "../../../shared/remote-terminal-contract";
import { ATTACHMENT_CHANGES, ATTACHMENT_READS, AttachmentIdsSchema, saysSomething } from "../../../shared/remote-attachment-contract";
import { checkoutPath, checkoutReads, checkoutWrites } from "../../../shared/remote-checkout-contract";
import { z } from "zod";
import { HOST_MODE_IDS } from "./session-modes";
import { RemoteWorkspaceArchiveParamsSchema, RemoteWorkspaceListParamsSchema, RemoteWorkspaceRestoreParamsSchema } from "@zeros/protocol/remote-archive";
import { RemoteChatAgentParamsSchema } from "@zeros/protocol/remote-chat-agent";
import { AgentHandoverSchema } from "@zeros/protocol/agent-handover";
import { LOCAL_WORKSPACE_STATUSES } from "@zeros/protocol/local-orchestration";
import { parseWorkspaceDisplayName } from "@zeros/protocol/workspace-display-name";
import { RemoteResumeQueueParamsSchema, RemoteUnqueueParamsSchema, RemoteWorkspaceAccessParamsSchema, RemoteWorkspaceReassignParamsSchema, RemoteWorkspaceShareParamsSchema } from "@zeros/protocol/remote-authority";
import { RepositoryCancelPrepareParamsSchema, RepositoryPrepareV2ParamsSchema } from "@zeros/protocol/remote-repositories";
import {
  REMOTE_HISTORY_CHAT_LIMIT, RemoteAgentEffortSchema, RemoteAgentSignInCancelParamsSchema, RemoteAgentSignInLinkParamsSchema, RemoteAgentSignInReadParamsSchema,
  RemoteAgentSpeedSchema, RemoteAgentsListParamsSchema, RemoteMessageSearchParamsSchema, RemoteTranscriptTextSchema, type RemoteAgentLinkProvider, type RemoteAgentProvider,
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
/** What a model runs with: an effort and a speed it lists. Null: as its provider starts it. Left out: what the chat has, as far as it fits the model. */
const modelSettings = { effort: RemoteAgentEffortSchema.nullable().optional(), speed: RemoteAgentSpeedSchema.optional() };
const promptParams = z.strictObject({
  chatId: uuid, prompt: RemoteTranscriptTextSchema,
  modeId: z.enum(HOST_MODE_IDS).nullable().optional(), modelId: HostModelIdSchema.nullable().optional(), ...modelSettings,
  replaces: uuid.optional(), rewinds: RemoteRewindRequestSchema.optional(),
  /** Files that `chats.attach` brought before, in the order the person added them. Left out with `replaces` or `rewinds`: the ones that message has. */
  attachments: AttachmentIdsSchema.optional(),
});
const hasContent = ({ prompt, attachments }: Pick<z.infer<typeof promptParams>, "prompt" | "attachments">) => saysSomething(prompt, attachments);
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
  "workspace.archive": RemoteWorkspaceArchiveParamsSchema,
  "workspace.restore": RemoteWorkspaceRestoreParamsSchema,
  "chats.rename": z.strictObject({ chatId: uuid, title: chatTitle }),
  "chats.rewind": z.strictObject({ chatId: uuid, at: RemoteRewindRequestSchema }),
  "chats.undoRewind": z.strictObject({ chatId: uuid, rewindId: uuid }),
  "workspace.share": RemoteWorkspaceShareParamsSchema,
  "workspace.reassign": RemoteWorkspaceReassignParamsSchema,
  "workspace.create": z.object({
    baseBranch: branchName.optional(),
    prompt: text(32_000).optional(),
    agentId: HostAgentSchema.optional(),
    continues: RemoteContinuedBranchSchema.optional(),
    /** Beside what was asked for, and in no receipt. */
    github: z.strictObject({ project: RemoteGithubProjectSchema, intent: RemoteSignedIntentSchema }).optional(),
  }).strict().refine(input => !input.continues || input.baseBranch === undefined),
  "chats.upsert": z.object({
    chat: z.object({ chatId: uuid, title: text(512).optional(), agentId: HostAgentSchema.optional() }).strict(),
  }).strict(),
  AGENT_PROMPT: promptParams.refine(({ replaces, rewinds }) => !replaces || !rewinds, "A message takes one place").refine(hasContent),
  "chats.attach": ATTACHMENT_CHANGES["chats.attach"].params,
  "chats.detach": ATTACHMENT_CHANGES["chats.detach"].params,
  /** Work from an agent elsewhere (agent-handover.ts). `agreed`: the person's yes to this exact document.
   * `carried`: an agent on another computer sent it, and the app says so. */
  "agent.handover": handoverParams,
  "agent.handoverApart": handoverParams,
  AGENT_UNQUEUE: RemoteUnqueueParamsSchema,
  AGENT_RESUME_QUEUE: RemoteResumeQueueParamsSchema,
  /** A waiting message is given to the turn as it is, whatever is said of it here. */
  AGENT_STEER: promptParams.omit({ rewinds: true }).extend({ turnId: uuid }).refine(message => !!message.replaces || hasContent(message)),
  AGENT_CANCEL: turn.extend({ before: z.array(uuid).min(1).max(32).optional() }),
  AGENT_COMPACT: turn,
  AGENT_STOP_BACKGROUND_TASK: task,
  /** The chat's permission mode from its next turn: one its provider has here (`hostMode`). */
  AGENT_SET_MODE: z.object({ chatId: uuid, modeId: z.enum(HOST_MODE_IDS) }).strict(),
  /** The chat's model from its next turn: one its provider lists on this host, or null for the provider's default. */
  AGENT_SET_MODEL: z.object({ chatId: uuid, modelId: HostModelIdSchema.nullable(), ...modelSettings }).strict(),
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
  "hostApprovals.remove": HOST_APPROVAL_CHANGES["hostApprovals.remove"].params,
} as const;

export const TRANSCRIPT_WINDOW_LIMIT = 200;

const historyChatIds = z.array(uuid).max(REMOTE_HISTORY_CHAT_LIMIT).refine(ids => new Set(ids).size === ids.length);
export const HOST_READ_PARAMS = {
  "handout.open": HANDOUT_READS["handout.open"].params,
  "handout.press": HANDOUT_READS["handout.press"].params,
  "handout.answer": HANDOUT_READS["handout.answer"].params,
  "agent.handoverState": HANDED_WORK_READS["agent.handoverState"].params,
  "agent.handoverStop": HANDED_WORK_READS["agent.handoverStop"].params,
  "previews.open": PREVIEW_READS["previews.open"].params,
  "previews.servers": PREVIEW_SERVER_READS["previews.servers"].params,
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
  "hostGithub.projects": HOST_GITHUB_READS["hostGithub.projects"].params,
  "hostGithub.show": HOST_GITHUB_READS["hostGithub.show"].params,
  "hostApprovals.list": HOST_APPROVAL_READS["hostApprovals.list"].params,
  "hostAgents.list": HOST_AGENT_READS["hostAgents.list"].params,
  "hostAgents.signInState": HOST_AGENT_READS["hostAgents.signInState"].params,
  "hostAgents.terminal": HOST_AGENT_READS["hostAgents.terminal"].params,
  "workspace.list": RemoteWorkspaceListParamsSchema,
  /** The agents the host can run. Host-level, like workspace.list: it names no workspace. */
  "agents.list": RemoteAgentsListParamsSchema,
  /** One link sign-in this controller started from this workspace: its link while it waits, then how it ended. */
  "agents.signIn": RemoteAgentSignInReadParamsSchema,
  ...REMOTE_HISTORY_READS,
  "chats.list": EmptyParams,
  "chats.queue": z.strictObject({ chatId: uuid, includeChoice: z.literal(true).optional(), includeEffort: z.literal(true).optional(), includeReason: z.literal(true).optional(), whole: uuid.optional() }),
  /** What a chat's message box shows of its agent: its commands, its context, and whether it can compact now. */
  "chats.agent": RemoteChatAgentParamsSchema,
  "chats.attachments": ATTACHMENT_READS["chats.attachments"].params,
  "chats.attachment": ATTACHMENT_READS["chats.attachment"].params,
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
export const HOST_WIDE_READS: ReadonlySet<string> = new Set([HOST_AGENT_READS, HOST_UPDATE_READS, HOST_SPACES_READS, HOST_AUTOMATION_READS, HOST_GITHUB_READS, HOST_APPROVAL_READS, HANDOUT_READS, HANDED_WORK_READS, PREVIEW_READS].flatMap(reads => Object.keys(reads)));
