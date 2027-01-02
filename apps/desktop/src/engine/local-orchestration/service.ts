// ──────────────────────────────────────────────────────────
// Local orchestration — the service behind `zeros local …`
// ──────────────────────────────────────────────────────────
//
// One implementation for both front doors (CLI over loopback HTTP, and the
// `zeros_local` provider tool). Every call:
//   1. checks the feature gate and the caller's Local ownership;
//   2. computes what the caller can see (visibility.ts) — invisible targets are
//      reported as not found;
//   3. for mutations, requires a mode that may act (Plan/read-only callers can
//      read, answer questions and deny permissions only);
//   4. replays or claims a request receipt when the command has effects.
// The engine calls the `on…` hooks so follows, notifications, shares, the
// user's Stop and waits stay current without polling providers.
// ──────────────────────────────────────────────────────────

import { createWorkspaceDelegation, ELSEWHERE_WAITED_FOR, WORKSPACE_CHAIN_LIMITS, WORKSPACE_TASK_TEXT_MAX, WorkspaceToolError, workspaceOperations, type WorkspaceStatus } from "@zeros/protocol/workspace-tools";
import { resumedMessageId } from "../../../shared/resumed-message";
import { goOnQuestion } from "../../../shared/agent-handover";
import { localPromptState, localTaskDestination, localTaskScope } from "./delegation";
import { localTools, localPage, workspaceInfo, sessionInfo, sessionMessages, waitForSessionEvent } from "./workspace-tools";
import { sessionRecord } from "../db/session-records";
import { EventEmitter } from "node:events";
import { randomBytes, randomUUID } from "node:crypto";
import * as path from "node:path";
import { AGENT_PROVIDER_IDS } from "@zeros/protocol/agent-providers";
import type { QuestionAnswer } from "@zeros/protocol/agent-events";
import { searchableMessageText, type LocalMessageChatRef, type LocalMessageNote } from "@zeros/protocol/agent-messages";
import type { CardAnsweredBy } from "@zeros/protocol/messages";
import { agentControlUnavailableReason } from "@zeros/protocol/agent-control-rollout";
import { parseWorkspaceDisplayName } from "@zeros/protocol/workspace-display-name";
import {
  LOCAL_ERROR_CODES,
  LOCAL_MUTATING_COMMANDS,
  LOCAL_ORCHESTRATION_PROTOCOL,
  LOCAL_REQUEST_ID_COMMANDS,
  LOCAL_WAIT_DEFAULT_MS,
  LOCAL_WAIT_MAX_CLI_MS,
  LOCAL_WAIT_MAX_TOOL_MS,
  LocalOrchestrationError,
  extractLocalLinks,
  formatLocalLink,
  formatWorkspaceLink,
  LOCAL_WORKSPACE_LINK_OWNER,
  localAgentFamily,
  localArgsSchemas,
  localFail,
  localModeLevel,
  localOk,
  parseLocalCall,
  parseLocalLink,
  type LocalArgs,
  type LocalCard,
  type LocalChatSearchResult,
  type LocalChatState,
  type LocalChatSummary,
  type LocalCommand,
  type LocalCallCommand,
  type LocalEnvelope,
  type LocalErrorCode,
  type LocalLink,
  type LocalFollowEvent,
  type LocalModeLevel,
  type LocalRepoSummary,
  type LocalTurnSummary,
  type LocalWorkspaceSummary,
} from "@zeros/protocol/local-orchestration";
import { logCallFault } from "../agents/call-fault";
import { failureDetails, quotedFailure, type WorkerFailure } from "./failure";
import type { ChatRow } from "../db/chats";
import {
  LOCAL_FOLLOW_HELD,
  localFollowsBy,
  holdLocalFollow,
  localHandedElsewhere,
  localHeldTargets,
  letGoLocalSince,
  type LocalFollowRow,
  localNameElsewhere,
  claimLocalRequest,
  claimLocalNotification,
  settleLocalNotification,
  clearHumanStop,
  localCardAnswersFor,
  recordLocalCardAnswer,
  deleteLocalFollows,
  deleteLocalTurnFollow,
  forgetLocalChat,
  getLocalLink,
  getLocalRequest,
  insertLocalLink,
  insertLocalNotification,
  insertLocalShare,
  isHumanStopped,
  lastAcceptedTurn,
  localFollowersOf,
  localMessageOrigin,
  localPayloadHash,
  localRequestForTurn,
  localRootOf,
  pendingLocalNotifications,
  recordFamilyWorkspace,
  recordHumanStop,
  recordLocalMessageOrigin,
  retireLocalNotifications,
  resumeLocalTurnFollow,
  setLocalNotificationState,
  updateLocalRequest,
  upsertLocalFollow,
  type LocalNotificationRow,
} from "../db/local-orchestration";
import { driveFolders } from "../drive/folders";
import { searchMessages } from "../db/messages";
import { listTurnsForChat } from "../db/turns";
import { assertAnswerAllowed, cardKind, parseCardId, projectCard } from "./cards";
import { elsewhereId, LocalElsewhere, elsewherePlace, UNNAMED } from "./elsewhere";
import { agentHandoverOver, type AgentHandoverOver } from "@zeros/protocol/agent-handover-result";
import { CLOUD } from "../../../shared/agent-handover";
import { handoverId } from "../agents/handed-over";
import { LocalHandOns } from "./hand-ons";
import { ElsewhereResults } from "./results";
import { FOLDER_WORKSPACE_PREFIX, isWithinPath, LocalOwnerIndex, requireLocalOwner } from "./owners";
import { chatModeOf, modelChoicesFor, resolveChildSettings, unknownMode } from "./spawn-settings";
import { parseCursor, readTranscript } from "./transcript";
import {
  LOCAL_NOTE_PREFIX,
  type LocalCallerScope,
  type LocalMessagePresentation,
  type LocalOrchestrationPorts,
  type LocalPendingCardRecord,
  type LocalStartTurnOutcome,
  type LocalSteerOutcome,
  type LocalWorkspaceOwner,
} from "./types";
import { chatVisibleAs, computeVisibility, workspaceVisibleAs, type LocalVisibility } from "./visibility";

/** Titles a chat carries until Zeros names it (see the renderer's chat titles). */
const UNNAMED_CHAT_TITLES = new Set(["Untitled", "New chat"]);

const PROVISIONING_STATES = new Set(["accepted", "provisioning", "ready", "dispatching"]);
const CURSOR_TOOL_WAIT_MAX_MS = 50_000;
const LIMIT_CONFIRMATION_MS = 2_000;
const WAIT_RECHECK_MS = 1_000;
const PERSON_FIRST_MS = 1_000;
/** Ranked message hits read per search before grouping them by chat. */
const SEARCH_SCAN_HITS = 500;
const SEARCH_DEFAULT_CHATS = 20;
const SNIPPET_CHARS = 240;
const SNIPPET_LEAD = 80;

function messageRole(payload: string): string | null {
  try {
    const value = JSON.parse(payload) as { role?: unknown; kind?: unknown };
    return typeof value.role === "string" ? value.role : typeof value.kind === "string" ? value.kind : null;
  } catch {
    return null;
  }
}

/** A short window of `text` around the first query term it contains. */
export function searchSnippet(text: string, query: string): string {
  const chars = Array.from(text.replace(/\s+/g, " ").trim());
  const lower = chars.map((c) => c.toLowerCase());
  let at = -1;
  for (const term of query.trim().split(/\s+/)) {
    const needle = Array.from(term.toLowerCase());
    for (let i = 0; i + needle.length <= lower.length && (at < 0 || i < at); i++) {
      if (needle.every((c, j) => lower[i + j] === c)) {
        at = i;
        break;
      }
    }
  }
  const start = Math.max(0, at - SNIPPET_LEAD);
  const end = Math.min(chars.length, start + SNIPPET_CHARS);
  return (start > 0 ? "…" : "") + chars.slice(start, end).join("") + (end < chars.length ? "…" : "");
}

/** Same shape as the renderer's local chat ids (state/chat-id.ts). */
export function newLocalChatId(now = Date.now()): string {
  return `chat-${now.toString(36)}-${randomBytes(4).toString("hex")}`;
}

function newTurnId(): string {
  return `user-${randomUUID()}`;
}

interface CallContext {
  scope: LocalCallerScope;
  caller: ChatRow;
  index: LocalOwnerIndex;
  owner: LocalWorkspaceOwner;
  visibility: LocalVisibility;
  callerLevel: LocalModeLevel | null;
}

function canMutate({ callerLevel }: CallContext): boolean {
  return callerLevel !== null && callerLevel !== "plan";
}

export interface LocalOrchestrationServiceOptions {
  skillFile?: () => string | null;
  /** Agent ids the registry can start (claude, codex, cursor, …). */
  isKnownAgent?: (agentId: string) => boolean;
}

interface WorkerEnd {
  chatId: string;
  turnId: string;
  status: string;
  failure?: WorkerFailure;
  removed?: boolean;
}

export class LocalOrchestrationService {
  private readonly events = new EventEmitter();
  /** Notification rows being delivered right now. */
  private readonly delivering = new Set<string>();
  /** Turns started only to deliver a Zeros note: their end never notifies. */
  private readonly noteTurns = new Set<string>();
  private readonly handOns = new LocalHandOns((chatId) => {
    const turn = this.ports.liveChat(chatId).activeTurn;
    return !!turn && !turn.cancelled;
  }, (chatId, chainId, passed) => this.askToGoOn(chatId, chainId, passed));
  /** The one question to go on, by the chat in which the person wrote, with the chats it holds back. After "Stop here" it
   * stays here without its card, so that nobody is asked again before they write. */
  private readonly goOns = new Map<string, { held: Set<string>; stop: AbortController; asked: boolean }>();
  /** Held back at the limit, and nobody could be asked. */
  private readonly unasked = new Set<string>();
  /** The turn that a result from elsewhere started in a chat. Its end is the end of the work that the chat itself was given. */
  private readonly resultTurns = new Map<string, string>();
  /** Work that chats here handed to Cloud or a computer, until they were told of its end. */
  private readonly results = new ElsewhereResults({
    look: async (sessionId, work) => {
      const port = this.ports.elsewhere, at = elsewherePlace(sessionId);
      if (!port?.available() || !at) throw new LocalOrchestrationError("UNAVAILABLE", "No app reaches that place now.");
      const { state, endedAt, stopped, results } = await port.read({ hostId: at.hostId, workspaceId: at.workspaceId, chatId: at.id }, false, undefined,
        at.hostId === CLOUD ? undefined : { work: handoverId(work.chatId, work.requestId) });
      return { state, endedAt: endedAt ?? null, nothing: stopped === true, off: results === false || !port.resultsCome() };
    },
    ready: chatId => this.readyForResult(chatId),
    // Without an answer it goes on, as while no app has heard otherwise.
    on: async () => await this.ports.elsewhere?.mayGoOn().catch(() => true) ?? false,
    tell: (chatId, over) => this.tellResults(chatId, over),
    settled: chatId => this.overWithoutTurn(chatId),
    held: (chatId, rounds) => this.askToGoOn(chatId, this.handOns.startedBy(chatId)?.chainId ?? chatId, `${rounds} times`),
  });

  constructor(
    private readonly ports: LocalOrchestrationPorts,
    private readonly options: LocalOrchestrationServiceOptions = {},
  ) {
    this.events.setMaxListeners(0);
  }

  private meta() {
    return { engine: this.ports.engineId() };
  }

  /** Validate and run one call. Never throws. */
  async call(scope: LocalCallerScope, raw: unknown, signal?: AbortSignal): Promise<LocalEnvelope> {
    const parsed = parseLocalCall(raw);
    if (!parsed.ok) return { ok: false, protocol: LOCAL_ORCHESTRATION_PROTOCOL, error: parsed.error, meta: this.meta() };
    try {
      const result = await this.run(scope, parsed.command, parsed.args, parsed.requestId, signal);
      return localOk(result, this.meta());
    } catch (error) {
      if (error instanceof LocalOrchestrationError) {
        return localFail(error.code, error.message, { ...error.options, meta: this.meta() });
      }
      if (!signal?.aborted) logCallFault(parsed.command, error);
      return localFail("INTERNAL", error instanceof Error ? error.message : "Zeros could not complete the command.", {
        meta: this.meta(),
      });
    }
  }

  /** A device that may not act freely is behind what this chat does now. */
  private asks(chatId: string): boolean { return this.ports.asksEachStep?.(chatId) === true; }

  private context(scope: LocalCallerScope): CallContext {
    if (!this.ports.featureOpen()) {
      throw new LocalOrchestrationError("UNAVAILABLE", agentControlUnavailableReason("localOrchestration"));
    }
    const caller = this.ports.getChat(scope.chatId);
    if (!caller) throw new LocalOrchestrationError("NO_CAPABILITY", "This agent's chat no longer exists.");
    const index = new LocalOwnerIndex(this.ports);
    const owner = requireLocalOwner(index, caller.folder);
    const visibility = computeVisibility(scope.chatId, index, (id) => this.ports.getChat(id));
    const live = this.ports.liveChat(scope.chatId);
    const callerLevel = chatModeOf(caller, live.modeId, live.permissionPosture).level;
    return { scope, caller, index, owner, visibility, callerLevel };
  }

  private async run(
    scope: LocalCallerScope,
    command: LocalCallCommand,
    args: Record<string, unknown>,
    requestId: string | undefined,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const ctx = this.context(scope);
    if (command.startsWith("drive.") && !driveFolders()) throw new LocalOrchestrationError("USAGE", "Unknown command drive.");
    if (command !== "tools" && LOCAL_MUTATING_COMMANDS.has(command)) {
      if (command === "card.answer" && ctx.callerLevel !== null) this.assertActiveTurn(ctx);
      else this.assertCanMutate(ctx);
    }
    // A later turn would go on with what it hears, and this one is over by then.
    if (this.asks(scope.chatId) && (command === "chat.follow" || args.notify === true || (args.chat as { notify?: unknown } | undefined)?.notify === true)) {
      throw new LocalOrchestrationError("MODE_FORBIDS", "This chat can't be told later while it asks before each step for another device. Wait for the other chat in this turn, or tell the user to look there.");
    }
    switch (command) {
      case "drive.list":
      case "drive.status":
      case "drive.history":
      case "drive.search":
      case "drive.get":
      case "drive.save":
      case "drive.add":
      case "drive.undo":
      case "drive.delete":
      case "drive.restore": {
        const { owner } = ctx;
        const active = () => {
          const current = this.context(scope);
          if (current.owner.id !== owner.id || current.owner.path !== owner.path || current.caller.archived)
            throw new LocalOrchestrationError("NOT_LOCAL", "This chat changed workspaces.");
          if (LOCAL_MUTATING_COMMANDS.has(command)) this.assertCanMutate(current);
          else this.assertActiveTurn(current);
        };
        return driveFolders()!.command(owner.path, owner.kind === "worktree" ? owner.id : undefined,
          scope.chatId, scope.agentId, command, args, active, signal, requestId);
      }
      case "tools":
        return this.workspaceTool(ctx, { ...args, requestId }, signal);
      case "whoami":
        return this.whoami(ctx);
      case "models":
        return await this.models(args as LocalArgs<"models">);
      case "repo.list":
        return this.repoList(ctx);
      case "workspace.list":
        return this.workspaceList(ctx, args as LocalArgs<"workspace.list">);
      case "workspace.status":
        return this.workspaceStatus(ctx, args as LocalArgs<"workspace.status">);
      case "workspace.create":
        return this.withReceipt(ctx, command, args, requestId, (rid) =>
          this.workspaceCreate(ctx, args as LocalArgs<"workspace.create">, rid),
        );
      case "workspace.rename":
        return await this.workspaceRename(ctx, args as LocalArgs<"workspace.rename">);
      case "workspace.set-status":
        return await this.workspaceSetStatus(ctx, args as LocalArgs<"workspace.set-status">);
      case "workspace.archive":
        return await this.workspaceArchive(ctx, args as LocalArgs<"workspace.archive">);
      case "chat.list":
        return this.chatList(ctx, args as LocalArgs<"chat.list">);
      case "chat.search":
        return this.chatSearch(ctx, args as LocalArgs<"chat.search">);
      case "chat.create":
        return this.withReceipt(ctx, command, args, requestId, (rid) =>
          this.chatCreate(ctx, args as LocalArgs<"chat.create">, rid),
        );
      case "chat.status":
        return this.chatStatus(ctx, args as LocalArgs<"chat.status">);
      case "chat.wait":
        return this.chatWait(ctx, args as LocalArgs<"chat.wait">, signal);
      case "chat.messages":
        return this.chatMessages(ctx, args as LocalArgs<"chat.messages">);
      case "chat.cancel":
        return this.chatCancel(ctx, args as LocalArgs<"chat.cancel">);
      case "chat.follow":
        return this.chatFollow(ctx, args as LocalArgs<"chat.follow">);
      case "chat.unfollow":
        return this.chatUnfollow(ctx, args as LocalArgs<"chat.unfollow">);
      case "message.send":
        return this.withReceipt(ctx, command, args, requestId, (rid) =>
          this.messageSend(ctx, args as LocalArgs<"message.send">, rid),
        );
      case "card.list":
        return this.cardList(ctx, args as LocalArgs<"card.list">);
      case "card.answer":
        return this.cardAnswer(ctx, args as LocalArgs<"card.answer">);
      case "link":
        return this.link(ctx, args as LocalArgs<"link">);
    }
  }

  private workspaceSessionStatus(scope: LocalCallerScope, id: string): WorkspaceStatus {
    const ctx = this.context(scope);
    const { chat } = this.visibleChat(ctx, id);
    const state = this.chatState(chat, scope.chatId);
    const last = this.lastTurn(chat.id);
    return { sessionId: chat.id, stream: localPayloadHash("local", [scope.chatId, ctx.owner.id, chat.id, chat.folder]),
      state: state === "setup_failed" || (state === "idle" && last?.status === "failed") ? "error"
        : state === "starting" || state === "provisioning" ? "working" : state,
      revision: JSON.stringify([state, last?.turnId, last?.status]), ...this.waitsNote(chat.id, state) };
  }

  /** Whether the person has another computer. Without one, no agent reads of it. */
  reachesElsewhere(): boolean { return this.ports.elsewhere?.available() === true; }

  /** Asked again whenever something took time: this chat's turn is still the one that asked, and may still change things. */
  private sameTurn(scope: LocalCallerScope): () => void {
    const turn = this.ports.liveChat(scope.chatId).activeTurn?.turnId;
    return () => {
      const current = this.context(scope);
      this.assertCanMutate(current);
      if (this.ports.liveChat(scope.chatId).activeTurn?.turnId !== turn) throw new LocalOrchestrationError("STALE", "The turn that asked for this has ended.");
    };
  }

  private senderElsewhere(ctx: CallContext) {
    if (!ctx.callerLevel) throw unknownMode(ctx.caller.agentId);
    const { id: chatId, title } = ctx.caller, workspaceId = ctx.owner.id, leadId = this.handOns.startedBy(chatId)?.chainId ?? chatId, lead = this.ports.getChat(leadId);
    const owner = lead && ctx.index.ownerOfFolder(lead.folder);
    return { chatId, title, workspaceId, mode: ctx.callerLevel, lead: { chatId: leadId, workspaceId: owner && owner !== "foreign" ? owner.id : workspaceId } };
  }

  private async workspaceTool(ctx: CallContext, raw: unknown, signal?: AbortSignal) {
    const scope = ctx.scope, port = this.ports.elsewhere, elsewhere = port?.available() ? new LocalElsewhere(port, this.handOns, this.ports.linkScheme(), port.resultsCome() && !this.asks(scope.chatId) ? this.results : undefined) : undefined;
    const result = await localTools({ chatId: scope.chatId, workspaceId: ctx.owner.id, writable: canMutate(ctx) && this.hasActiveTurn(ctx) },
      raw, async action => {
        const current = this.context({ ...scope, explicitSharesOnly: true });
        const { operation, input, requestId } = action;
        if (workspaceOperations[operation].effect !== "read") this.assertCanMutate(current);
        if (elsewhere && "sessionId" in input && elsewhereId(input.sessionId)) {
          if (operation === "session.status") return elsewhere.status(scope.chatId, input.sessionId, signal);
          if (operation === "session.wait") return elsewhere.wait(scope.chatId, input.sessionId, signal, scope.surface === "tool" ? undefined : input.timeoutMs ?? LOCAL_WAIT_DEFAULT_MS);
          if (operation === "message.list") return elsewhere.messages(scope.chatId, input.sessionId, input, signal);
          if (operation === "session.cancel") return elsewhere.cancel(scope.chatId, input.sessionId, signal);
          if (operation === "message.send") {
            const { sessionId, text } = input, args = { chat: sessionId, message: text };
            return this.withReceipt(current, "message.send", args, requestId, rid => elsewhere.send(this.senderElsewhere(current), sessionId, text, rid, this.sameTurn(scope), signal));
          }
          throw new LocalOrchestrationError("NOT_FOUND", "That isn't possible with a session on another computer.");
        }
        switch (operation) {
          case "repository.list":
            return localPage(this.repoList(current).repos.map(r => ({ repository: r.repoId, name: r.name })), input);
          case "model.list":
            return localPage((await this.models({})).models.map(m => ({ agent: m.agent, model: m.model, efforts: m.effortLevels })), input);
          case "workspace.list":
            return localPage(this.workspaceList(current, {}).workspaces.map(w => workspaceInfo(w, w.state)), input);
          case "workspace.get":
          case "workspace.rename":
          case "workspace.archive": {
            const args = { workspace: input.workspaceId };
            const { workspace } = operation === "workspace.get" ? this.workspaceStatus(current, args)
              : operation === "workspace.rename" ? await this.workspaceRename(current, { ...args, name: input.name })
              : await this.workspaceArchive(current, args);
            return workspaceInfo(workspace, workspace.state);
          }
          case "workspace.create": {
            const args = localArgsSchemas["workspace.create"].safeParse({ repo: input.repository, name: input.name, base: input.baseBranch });
            if (!args.success) throw new WorkspaceToolError("USAGE", "Invalid Local workspace settings.");
            const { workspace } = await this.withReceipt(current, operation, args.data, requestId, rid => this.workspaceCreate(current, args.data, rid));
            const fresh = this.workspaceStatus(this.context(scope), { workspace: workspace.workspaceId }).workspace;
            return workspaceInfo(fresh, fresh.state);
          }
          case "session.list": {
            // A visible tab may use a provider mode this engine cannot assign. Listing
            // needs its identity only. Creation and delivery still validate modes.
            const rows = this.listedChats(current, input.workspaceId);
            rows.sort((a, b) => Number(b.chat.id === scope.chatId) - Number(a.chat.id === scope.chatId));
            return localPage(rows.map(({ chat, owner }) => sessionInfo({
              chatId: chat.id, workspaceId: owner?.id ?? null, title: chat.title || "Untitled",
              agent: chat.agentId, link: this.chatLink(chat.id, owner),
            })), input);
          }
          case "session.status":
            return this.workspaceSessionStatus(scope, input.sessionId);
          case "session.wait":
            // A session may have moved on from the caller's last accepted turn.
            return this.waitForChats([input.sessionId], input.timeoutMs ?? LOCAL_WAIT_DEFAULT_MS, signal, expired => {
              const status = this.workspaceSessionStatus(scope, input.sessionId);
              if (!expired && status.state === "working") return;
              return { ...status, timedOut: status.state === "working" };
            });
          case "events.next":
            return waitForSessionEvent(this.events, input, () => this.workspaceSessionStatus(scope, input.cursor.sessionId), signal);
          case "session.create": {
            const { workspaceId, name, text, ...selection } = input;
            this.visibleWorkspace(current, workspaceId);
            const args = { workspace: workspaceId, title: name, message: text, ...selection };
            const row = await this.withReceipt(current, "chat.create", args, requestId, rid => this.chatCreate(current, args, rid));
            this.visibleChat(this.context(scope), row.chatId);
            return sessionInfo(row);
          }
          case "session.cancel": {
            const { outcome } = await this.chatCancel(current, { chat: input.sessionId });
            return { sessionId: input.sessionId, outcome };
          }
          case "message.list":
          case "message.get":
            return sessionMessages(this.visibleChat(current, input.sessionId).chat.id, input);
          case "message.send": {
            const { chat } = this.visibleChat(current, input.sessionId);
            const args: LocalArgs<"message.send"> = { chat: input.sessionId, message: input.text,
              delivery: input.delivery === "steer" ? "steer" : input.delivery === "new_turn" ? "new-turn" : "auto" };
            const row = await this.delegatedSend(current, chat.id, args, requestId, signal);
            return { ...row, sessionId: input.sessionId };
          }
          case "artifact.share":
          case "artifact.get":
          case "artifact.list":
          case "decision.create":
          case "decision.list":
          case "decision.resolve": {
            const { chat } = this.visibleChat(current, input.sessionId);
            if (workspaceOperations[operation].effect !== "read") {
              this.assertNotStopped(chat.id);
              if (chat.archived) throw new WorkspaceToolError("NOT_READY", "The target chat is archived.");
            }
            const value = sessionRecord(scope.chatId, action);
            if (workspaceOperations[operation].effect !== "read") this.changed(chat.id);
            return value;
          }
          default: throw new WorkspaceToolError("UNAVAILABLE", "Unavailable in Local workspaces.");
        }
      }, signal, elsewhere && (async action => {
        const current = this.context({ ...scope, explicitSharesOnly: true });
        if (action.operation === "computer.list") return { items: await port!.computers(signal), hasMore: false };
        return this.withReceipt(current, "chat.create", { ...action.input }, action.requestId, rid =>
          elsewhere.start(this.senderElsewhere(current), action.input, rid, this.sameTurn(scope), signal));
      }));
    if (!result.ok) {
      // Preserve the Local distinction between Plan and an expired execution.
      if (result.error.code === "MODE_FORBIDS") this.assertCanMutate(ctx);
      throw new LocalOrchestrationError(result.error.code, result.error.message, { retryable: result.error.retryable });
    }
    return result;
  }

  /** A shared-tool prompt to another Local session through the workspace task
   * contract. Without an account the task stays on this engine, reserves no
   * spend and is rechecked against the origin and target at the effect. */
  private async delegatedSend(ctx: CallContext, chatId: string, args: LocalArgs<"message.send">, requestId: string, signal?: AbortSignal) {
    const scope = { ...ctx.scope, explicitSharesOnly: true };
    const engineId = this.ports.engineId();
    const connectionId = randomUUID();
    const depth = this.handOns.depth(chatId);
    const target = () => {
      const current = this.context(scope);
      const { chat, visibleAs } = this.visibleChat(current, chatId);
      return { ...localTaskDestination(engineId, connectionId, chat, requireLocalOwner(current.index, chat.folder), visibleAs, isHumanStopped(chat.id)), depth };
    };
    const ended = new AbortController();
    let sent: Awaited<ReturnType<typeof this.messageSend>> | undefined;
    let refusal: LocalOrchestrationError | undefined;
    // A Local message may exceed a shared task's text bound. The full text
    // never leaves this engine, so a digest binds it to the task instead.
    const text = args.message.length <= WORKSPACE_TASK_TEXT_MAX ? args.message
      : `[Zeros] Local message, ${args.message.length} characters, sha256 ${localPayloadHash("message.send", args.message)}`;
    const delegate = createWorkspaceDelegation({
      source: localTaskScope(engineId, ctx.caller, ctx.owner, [ctx.callerLevel, ctx.scope.executionId]),
      sessionKey: ctx.caller.id, parentTaskId: randomUUID(), deadline: Date.now() + LOCAL_WAIT_MAX_TOOL_MS,
      startedBy: this.handOns.startedBy(ctx.caller.id) ?? { accountId: null, name: null, chainId: ctx.caller.id }, depth: this.handOns.depth(ctx.caller.id),
      maxTasks: 1, maxConcurrent: 1, maxDepth: WORKSPACE_CHAIN_LIMITS.depth, budgetMicros: 0,
    }, {
      signal: signal ? AbortSignal.any([signal, ended.signal]) : ended.signal,
      active: () => {
        const current = this.context(scope);
        return canMutate(current) && this.hasActiveTurn(current);
      },
      destination: (destination, source) => destination.placement === "local" && source.placement === "local" ? target() : null,
      approve: async () => false,
      send: async job => {
        try {
          if (job.request.text !== text) throw new LocalOrchestrationError("USAGE", "The message changed before delivery.");
          sent = await this.withReceipt(ctx, "message.send", args, requestId, rid =>
            this.messageSend(ctx, args, rid, () => { if (!job.authorized()) this.refuseChangedSend(scope, chatId); }));
        } catch (error) {
          if (!(error instanceof LocalOrchestrationError)) throw error;
          refusal = error;
        }
        const { connectionId: connection, scope: destination, requestId: id, operationId } = job.request;
        return { connectionId: connection, scope: destination, requestId: id,
          result: { method: "prompt", operationId, state: sent ? localPromptState(sent) : "failed" } };
      },
    });
    try {
      const receipt = await delegate({ destination: target().session.scope, operationId: randomUUID(), budgetMicros: 0, text });
      if (refusal) throw refusal;
      // Authority that changes after the effect leaves the receipt unknown.
      // The durable Local request record is its status.
      if (sent) return sent;
      if (receipt.state === "denied") this.refuseChangedSend(scope, chatId);
      throw new LocalOrchestrationError("OUTCOME_UNKNOWN", "Could not confirm delivery. Check the session before sending again.");
    } finally {
      ended.abort();
    }
  }

  private refuseChangedSend(scope: LocalCallerScope, chatId: string): never {
    const current = this.context(scope);
    this.assertCanMutate(current);
    const { chat } = this.visibleChat(current, chatId);
    if (chat.archived) throw new LocalOrchestrationError("NOT_READY", "That chat is archived.");
    this.assertNotStopped(chat.id);
    throw new LocalOrchestrationError("STALE", "That chat changed before delivery. Check it, then send again.", { retryable: true });
  }

  private assertCanMutate(ctx: CallContext): void {
    if (!ctx.callerLevel) throw unknownMode(ctx.caller.agentId);
    if (ctx.callerLevel === "plan") {
      throw new LocalOrchestrationError(
        "MODE_FORBIDS",
        "Agents in Plan (read-only) mode can read chats and answer questions, but not start or message agents or change workspaces.",
      );
    }
    this.assertActiveTurn(ctx);
  }

  /** Effects come only from the caller's own running turn — never from a
   * background process left behind after the turn ended or was stopped. */
  private hasActiveTurn(ctx: CallContext): boolean {
    const live = this.ports.liveChat(ctx.scope.chatId);
    return !!live.activeTurn && !live.activeTurn.cancelled && live.executionId === ctx.scope.executionId;
  }

  private assertActiveTurn(ctx: CallContext): void {
    if (!this.hasActiveTurn(ctx)) {
      throw new LocalOrchestrationError(
        "NO_CAPABILITY",
        "Start, message and answer other chats only while your own turn is running.",
      );
    }
  }

  /** Replay a receipt for the same request id, refuse a reused id with other
   * content, or run the effect once. */
  private async withReceipt<T>(
    ctx: CallContext,
    command: LocalCommand,
    args: Record<string, unknown>,
    requestId: string | undefined,
    run: (requestId: string) => Promise<T>,
  ): Promise<T> {
    if (!LOCAL_REQUEST_ID_COMMANDS.has(command)) return run(requestId ?? `auto-${randomUUID()}`);
    const rid = requestId ?? `auto-${randomUUID()}`;
    const claim = claimLocalRequest({
      requesterChatId: ctx.scope.chatId,
      requestId: rid,
      command,
      payloadHash: localPayloadHash(command, args),
    });
    if ("conflict" in claim) {
      throw new LocalOrchestrationError("REQUEST_CONFLICT", `Request id "${rid}" was already used for different content.`);
    }
    if (!claim.fresh) {
      const existing = claim.existing;
      // A result can hold the tab's metadata before its first turn starts.
      // The durable outcome, not the presence of that metadata, decides replay.
      const failure = existing.error as { code?: unknown; message?: unknown; retryable?: unknown; details?: unknown; reason?: unknown } | null;
      if (existing.state === "unknown") {
        throw new LocalOrchestrationError("OUTCOME_UNKNOWN", typeof failure?.message === "string" ? failure.message : "This request may already have run. Check the chat before sending new work.", {
          details: { requestId: rid, chatId: existing.targetChatId, replayed: true },
        });
      }
      // A refused request answers its retry with the same failure.
      if (existing.state === "refused") {
        const code = typeof failure?.code === "string" && (LOCAL_ERROR_CODES as readonly string[]).includes(failure.code)
          ? failure.code as LocalErrorCode
          : failure?.reason === "busy" ? "BUSY" : "UNAVAILABLE";
        throw new LocalOrchestrationError(code, typeof failure?.message === "string" ? failure.message : `Request "${rid}" was refused.`, {
          retryable: typeof failure?.retryable === "boolean" ? failure.retryable : failure?.reason === "busy",
          details: {
            ...(failure?.details && typeof failure.details === "object" && !Array.isArray(failure.details) ? failure.details : {}),
            requestId: rid,
            replayed: true,
          },
        });
      }
      if (existing.result != null && existing.state !== "interrupted") {
        return { ...(existing.result as object), replayed: true, requestState: existing.state } as T;
      }
      throw new LocalOrchestrationError("STALE", `Request "${rid}" is ${existing.state}.`, {
        retryable: PROVISIONING_STATES.has(existing.state),
        details: { requestId: rid, state: existing.state, chatId: existing.targetChatId },
      });
    }
    try {
      return await run(rid);
    } catch (error) {
      const current = getLocalRequest(ctx.scope.chatId, rid);
      if (current && (current.state === "accepted" || current.state === "provisioning")) {
        updateLocalRequest(ctx.scope.chatId, rid, {
          state: "refused",
          error: error instanceof LocalOrchestrationError ? { code: error.code, message: error.message, ...error.options } : { code: "INTERNAL" },
        });
      }
      throw error;
    }
  }

  // ── Summaries ──────────────────────────────────────────

  /** One registry read per synchronous pass: a transcript page links many
   * chats; the next turn of the event loop reads fresh rows. */
  private linkOwners: LocalOwnerIndex | null = null;

  private linkOwnerIndex(): LocalOwnerIndex | null {
    if (this.linkOwners) return this.linkOwners;
    try {
      this.linkOwners = new LocalOwnerIndex(this.ports);
    } catch {
      return null;
    }
    queueMicrotask(() => {
      this.linkOwners = null;
    });
    return this.linkOwners;
  }

  /** `<scheme>://local/w/<n>?session=<chat>` for a chat in a numbered
   * workspace; a chat in a repository folder keeps `<scheme>://chat/<id>`. */
  private chatLink(chatId: string, owner?: LocalWorkspaceOwner | "foreign" | null): string {
    let resolved = owner;
    if (resolved === undefined) {
      const chat = this.ports.getChat(chatId);
      resolved = chat ? (this.linkOwnerIndex()?.ownerOfFolder(chat.folder) ?? null) : null;
    }
    const number = resolved && resolved !== "foreign" ? resolved.number : null;
    return number !== null
      ? formatWorkspaceLink(this.ports.linkScheme(), { owner: LOCAL_WORKSPACE_LINK_OWNER, number }, chatId)
      : formatLocalLink(this.ports.linkScheme(), "chat", chatId);
  }

  /** `<scheme>://local/w/<n>`; a repository folder keeps `<scheme>://workspace/folder:<id>`. */
  private workspaceLink(workspaceId: string, owner?: LocalWorkspaceOwner | "foreign" | null): string {
    const resolved = owner === undefined ? (this.linkOwnerIndex()?.ownerById(workspaceId) ?? null) : owner;
    const number = resolved && resolved !== "foreign" && resolved.id === workspaceId ? resolved.number : null;
    return number !== null
      ? formatWorkspaceLink(this.ports.linkScheme(), { owner: LOCAL_WORKSPACE_LINK_OWNER, number })
      : formatLocalLink(this.ports.linkScheme(), "workspace", workspaceId);
  }

  /** The link `zeros local link current` gives a chat in `folder`, for its
   * terminals and scripts; null outside a Local workspace. */
  workspaceLinkForFolder(folder: string): string | null {
    const owner = this.linkOwnerIndex()?.ownerOfFolder(folder) ?? null;
    return owner && owner !== "foreign" ? this.workspaceLink(owner.id, owner) : null;
  }

  private lastTurn(chatId: string): LocalTurnSummary | null {
    const turn = listTurnsForChat(chatId).at(-1);
    return turn
      ? { turnId: turn.turnId, status: turn.status, startedAt: turn.startedAt, endedAt: turn.endedAt, stopReason: turn.stopReason }
      : null;
  }

  private cardsFor(chatId: string): LocalPendingCardRecord[] {
    return this.ports.pendingCards().filter((c) => c.chatId === chatId);
  }

  private chatState(chat: ChatRow, requesterChatId: string | null): LocalChatState {
    if (chat.archived) return "archived";
    const live = this.ports.liveChat(chat.id);
    if (live.activeTurn && !live.activeTurn.cancelled) {
      return this.cardsFor(chat.id).some((c) => c.type === "permission" || c.question?.blocking !== false)
        ? "needs_answer"
        : "working";
    }
    if (requesterChatId) {
      const pending = this.pendingRequestFor(requesterChatId, chat.id);
      if (pending === "setup_failed") return "setup_failed";
      if (pending) return "provisioning";
    }
    return this.goesOn(chat.id) ?? "idle";
  }

  /** Whether a result of work elsewhere can still start a turn in this chat by itself: its own work isn't over then. `needs_answer`:
   * the person has to say first whether agents may go on. */
  private goesOn(chatId: string, below: ReadonlySet<string> = new Set()): "working" | "needs_answer" | null {
    if (isHumanStopped(chatId) || below.has(chatId)) return null;
    // Zeros' note that a chat it gave work to is done will start one too, if that one's own end is held back.
    const inside = new Set(below).add(chatId);
    for (const { targetChatId, turnId } of localFollowsBy(chatId)) if (turnId === LOCAL_FOLLOW_HELD) { const goes = this.goesOn(targetChatId, inside); if (goes) return goes; }
    if (!this.results.waits(chatId) || this.unasked.has(chatId)) return null;
    const { elsewhere } = this.ports, held = this.goOns.get(this.handOns.startedBy(chatId)?.chainId ?? chatId);
    if (elsewhere?.available() && !elsewhere.resultsCome()) return null;
    return !held?.held.has(chatId) ? "working" : held.asked ? "needs_answer" : null;
  }

  /** Without a turn, a chat reads as at work only while it waits for work it handed on. */
  private waitsNote(chatId: string, state: LocalChatState): { note?: string } {
    const { activeTurn } = this.ports.liveChat(chatId);
    return (state === "working" || state === "needs_answer") && (!activeTurn || activeTurn.cancelled) ? { note: ELSEWHERE_WAITED_FOR } : {};
  }

  /** A receipt that still owes this chat its first turn. */
  private pendingRequestFor(requesterChatId: string, chatId: string): string | null {
    const link = getLocalLink(chatId);
    if (!link?.createdRequestId) return null;
    const request = getLocalRequest(link.parentChatId, link.createdRequestId);
    if (!request) return null;
    if (request.state === "setup_failed") return "setup_failed";
    return PROVISIONING_STATES.has(request.state) ? request.state : null;
  }

  private summarizeChat(ctx: CallContext, chat: ChatRow, visibleAs: LocalChatSummary["visibleAs"]): LocalChatSummary {
    const owner = ctx.index.ownerOfFolder(chat.folder);
    const live = this.ports.liveChat(chat.id);
    const mode = chatModeOf(chat, live.modeId, live.permissionPosture);
    const link = getLocalLink(chat.id);
    const workspaceId = owner && owner !== "foreign" ? owner.id : null;
    return {
      chatId: chat.id,
      link: this.chatLink(chat.id, owner),
      title: chat.title || "Untitled",
      workspaceId,
      workspaceLink: workspaceId ? this.workspaceLink(workspaceId, owner) : null,
      folder: chat.folder,
      agent: chat.agentId,
      model: chat.model,
      effort: chat.effort || null,
      fast: chat.fast === true,
      mode: mode.modeId,
      modeLevel: mode.level,
      state: this.chatState(chat, ctx.scope.chatId),
      lastTurn: this.lastTurn(chat.id),
      createdBy: link?.parentChatId ?? null,
      visibleAs,
      pendingCards: this.cardsFor(chat.id).length,
    };
  }

  private summarizeWorkspace(owner: LocalWorkspaceOwner, visibleAs: LocalWorkspaceSummary["visibleAs"]): LocalWorkspaceSummary {
    const state: LocalWorkspaceSummary["state"] = owner.archived
      ? "archived"
      : !owner.present
        ? "missing"
        : owner.setupState === "running"
          ? "setting_up"
          : owner.setupState === "failed" || owner.setupState === "stopped"
            ? "setup_failed"
            : "ready";
    return {
      workspaceId: owner.id,
      link: this.workspaceLink(owner.id, owner),
      name: owner.name,
      number: owner.number,
      repoRoot: owner.repoRoot,
      path: owner.path,
      branch: owner.branch,
      kind: owner.kind === "worktree" ? "worktree" : owner.path === owner.repoRoot && owner.projectId ? "main" : "folder",
      state,
      status: owner.kind === "worktree" ? (owner.status as LocalWorkspaceSummary["status"]) : null,
      visibleAs,
    };
  }

  /** A link of this copy of Zeros. A link from another channel (an Alpha link
   * pasted into Production) names a chat in a different database. */
  private ownLink(ref: string): LocalLink | null {
    const link = parseLocalLink(ref);
    if (link && link.scheme !== this.ports.linkScheme()) {
      throw new LocalOrchestrationError(
        "NOT_FOUND",
        `That link belongs to another copy of Zeros (${link.scheme}://); this one uses ${this.ports.linkScheme()}://.`,
      );
    }
    return link;
  }

  /** Resolve a chat id or link the caller can see. A numbered chat link names
   * its chat by `session`; the chat is found wherever it lives now. */
  private visibleChat(ctx: CallContext, ref: string): { chat: ChatRow; visibleAs: LocalChatSummary["visibleAs"] } {
    const link = this.ownLink(ref);
    if (link && link.kind !== "chat") throw new LocalOrchestrationError("USAGE", "That is a workspace link, not a chat link.");
    const chatId = link ? link.id : ref;
    const chat = this.ports.getChat(chatId);
    const notFound = () =>
      new LocalOrchestrationError(
        "NOT_FOUND",
        `Chat "${chatId}" was not found or is not visible to you. A chat outside your family is shared when the user writes its link in your chat; ask them to paste it rather than searching for it.`,
      );
    if (!chat || this.ports.wasChatDeleted(chatId)) throw notFound();
    const owner = ctx.index.ownerOfFolder(chat.folder);
    if (owner === "foreign") throw notFound();
    const visibleAs = chatVisibleAs(ctx.visibility, chat.id, owner);
    if (!visibleAs) throw notFound();
    // A terminal tab runs a CLI in a PTY; it has no conversation to drive.
    if (chat.kind === "terminal") throw new LocalOrchestrationError("USAGE", "That tab is a terminal, not an agent chat.");
    return { chat, visibleAs };
  }

  private visibleWorkspace(ctx: CallContext, ref: string): { owner: LocalWorkspaceOwner; visibleAs: LocalWorkspaceSummary["visibleAs"] } {
    const link = this.ownLink(ref);
    if (link && link.kind !== "workspace") throw new LocalOrchestrationError("USAGE", "That is a chat link, not a workspace link.");
    const numbered = link?.address ? ctx.index.ownerByAddress(link.address) : undefined;
    const id = numbered && numbered !== "foreign" ? numbered.id : link ? link.id : ref === "current" ? ctx.owner.id : ref;
    const owner = numbered === undefined ? ctx.index.ownerById(id) : numbered;
    const notFound = () =>
      new LocalOrchestrationError(
        "NOT_FOUND",
        `Workspace "${id}" was not found or is not visible to you. A workspace outside your family is shared when the user writes its link in your chat; ask them to paste it rather than searching for it.`,
      );
    if (!owner || owner === "foreign") throw notFound();
    const visibleAs = workspaceVisibleAs(ctx.visibility, owner.id, ctx.owner.id);
    if (!visibleAs) throw notFound();
    return { owner, visibleAs };
  }

  // ── Reads ──────────────────────────────────────────────

  private whoami(ctx: CallContext) {
    const link = getLocalLink(ctx.scope.chatId);
    return {
      chat: this.summarizeChat(ctx, ctx.caller, "self"),
      workspace: this.summarizeWorkspace(ctx.owner, "self"),
      parentChatId: link?.parentChatId ?? null,
      parentLink: link ? this.chatLink(link.parentChatId) : null,
      rootChatId: ctx.visibility.rootChatId,
      startedBy: this.handOns.startedBy(ctx.scope.chatId),
      depth: this.handOns.depth(ctx.scope.chatId),
      protocol: LOCAL_ORCHESTRATION_PROTOCOL,
      skill: this.options.skillFile?.() ?? null,
      canMutate: canMutate(ctx),
    };
  }

  private async models(args: LocalArgs<"models">) {
    const agents = (args.agent ? [args.agent] : [...AGENT_PROVIDER_IDS]).filter(
      (agent) => !this.options.isKnownAgent || this.options.isKnownAgent(agent),
    );
    // The current catalog: a model the account refused since the first read
    // must show as unavailable before an agent picks it.
    const catalogs = await Promise.all(agents.map((agent) => this.ports.currentInitialize(agent)));
    const rows = agents.flatMap((agent, index) => {
      const signedIn = this.ports.agentConnection(agent).connected;
      return modelChoicesFor(agent, catalogs[index] ?? null, this.ports.programVersion(agent)).map((row) => ({ ...row, signedIn }));
    });
    if (args.agent && rows.length === 0) {
      throw new LocalOrchestrationError("NOT_FOUND", `No models are known for agent "${args.agent}".`);
    }
    return { models: rows };
  }

  private repoList(ctx: CallContext): { repos: LocalRepoSummary[] } {
    return {
      repos: ctx.index.projectsList().map((p) => ({
        repoId: p.id,
        name: p.name,
        repoRoot: p.repoRoot,
        originUrl: p.originUrl,
      })),
    };
  }

  private workspaceList(ctx: CallContext, args: LocalArgs<"workspace.list">) {
    const ids = new Set<string>([ctx.owner.id, ...ctx.visibility.workspaceIds]);
    const repoFilter = args.repo ? this.resolveRepoRoot(ctx, args.repo) : null;
    const out: LocalWorkspaceSummary[] = [];
    for (const id of ids) {
      const owner = ctx.index.ownerById(id);
      if (!owner || owner === "foreign") continue;
      if (repoFilter && path.resolve(owner.repoRoot) !== path.resolve(repoFilter)) continue;
      const visibleAs = workspaceVisibleAs(ctx.visibility, owner.id, ctx.owner.id);
      if (visibleAs) out.push(this.summarizeWorkspace(owner, visibleAs));
    }
    return { workspaces: out };
  }

  private workspaceStatus(ctx: CallContext, args: LocalArgs<"workspace.status">) {
    const { owner, visibleAs } = this.visibleWorkspace(ctx, args.workspace);
    return { workspace: this.summarizeWorkspace(owner, visibleAs) };
  }

  /** The chats `chat list` shows: visible, not terminals, and closed tabs
   * only within the caller's family. */
  private listedChats(ctx: CallContext, workspaceRef: string | undefined) {
    const filter = workspaceRef ? this.visibleWorkspace(ctx, workspaceRef).owner.id : null;
    const out: Array<{ chat: ChatRow; owner: LocalWorkspaceOwner | null; visibleAs: LocalChatSummary["visibleAs"] }> = [];
    for (const chat of this.ports.listChats()) {
      if (chat.archived && !ctx.visibility.family.has(chat.id)) continue;
      if (chat.kind === "terminal") continue;
      const owner = ctx.index.ownerOfFolder(chat.folder);
      if (owner === "foreign") continue;
      if (filter && (!owner || owner.id !== filter)) continue;
      const visibleAs = chatVisibleAs(ctx.visibility, chat.id, owner);
      if (visibleAs) out.push({ chat, owner, visibleAs });
    }
    return out;
  }

  private chatList(ctx: CallContext, args: LocalArgs<"chat.list">) {
    const out: LocalChatSummary[] = this.listedChats(ctx, args.workspace).map(({ chat, visibleAs }) =>
      this.summarizeChat(ctx, chat, visibleAs),
    );
    out.sort((a, b) => (a.chatId === ctx.scope.chatId ? -1 : b.chatId === ctx.scope.chatId ? 1 : 0));
    if (!args.tree) return { chats: out };
    const children = new Map<string, string[]>();
    for (const chat of out) {
      if (!chat.createdBy) continue;
      children.set(chat.createdBy, [...(children.get(chat.createdBy) ?? []), chat.chatId]);
    }
    return { chats: out, tree: { root: ctx.visibility.rootChatId, children: Object.fromEntries(children) } };
  }

  /** Full-text search over the transcripts of the chats `chat list` shows;
   * one row per chat, at its best-ranked message. */
  private chatSearch(ctx: CallContext, args: LocalArgs<"chat.search">): { query: string; results: LocalChatSearchResult[] } {
    const listed = new Map(this.listedChats(ctx, args.workspace).map((entry) => [entry.chat.id, entry]));
    const limit = args.limit ?? SEARCH_DEFAULT_CHATS;
    const results: LocalChatSearchResult[] = [];
    for (const hit of searchMessages(args.query, SEARCH_SCAN_HITS, { chatIds: [...listed.keys()] })) {
      const entry = listed.get(hit.chatId);
      if (!entry || results.some((r) => r.chatId === hit.chatId)) continue;
      const { chat, owner, visibleAs } = entry;
      const workspaceId = owner?.id ?? null;
      results.push({
        chatId: chat.id,
        link: this.chatLink(chat.id, owner),
        title: chat.title || "Untitled",
        workspaceId,
        workspaceLink: workspaceId ? this.workspaceLink(workspaceId, owner) : null,
        visibleAs,
        messageId: hit.msgId,
        role: messageRole(hit.payload),
        createdAt: hit.createdAt,
        snippet: searchSnippet(searchableMessageText(hit.payload), args.query),
        untrusted: chat.id !== ctx.scope.chatId,
      });
      if (results.length >= limit) break;
    }
    return { query: args.query, results };
  }

  private chatStatus(ctx: CallContext, args: LocalArgs<"chat.status">) {
    const { chat, visibleAs } = this.visibleChat(ctx, args.chat);
    const summary = this.summarizeChat(ctx, chat, visibleAs);
    return {
      chat: summary, ...this.waitsNote(chat.id, summary.state),
      cards: this.cardsFor(chat.id).map((c) => projectCard(c, this.chatLink(chat.id))),
      // Cards other agents answered in this chat, newest first.
      answeredCards: localCardAnswersFor(chat.id).map((a) => ({
        cardId: a.cardId,
        kind: a.kind,
        answer: a.answer,
        answeredBy: this.chatLink(a.answeredByChatId),
        answeredAt: a.answeredAt,
      })),
    };
  }

  /** Engine-derived answerer for settle events: the calling chat itself. */
  private answeredBy(ctx: CallContext): CardAnsweredBy {
    return {
      kind: "agent",
      chatId: ctx.scope.chatId,
      title: (ctx.caller.title || "Untitled").slice(0, 200),
      link: this.chatLink(ctx.scope.chatId),
    };
  }

  private chatMessages(ctx: CallContext, args: LocalArgs<"chat.messages">) {
    const { chat } = this.visibleChat(ctx, args.chat);
    const page = readTranscript(chat.id, {
      view: args.view ?? "full",
      afterOrd: parseCursor(args.after),
      limit: args.limit ?? 50,
      includeTools: args.includeTools === true,
      turnId: args.turn,
      linkForChat: (id) => this.chatLink(id),
    });
    return {
      chatId: chat.id,
      link: this.chatLink(chat.id),
      view: args.view ?? "full",
      untrusted: chat.id !== ctx.scope.chatId,
      ...page,
    };
  }

  private link(ctx: CallContext, args: LocalArgs<"link">) {
    const parsed = this.ownLink(args.target);
    if (parsed?.kind === "workspace" || args.target === "current" || args.target.startsWith("ws_") || args.target.startsWith(FOLDER_WORKSPACE_PREFIX)) {
      const { owner } = this.visibleWorkspace(ctx, args.target);
      return { kind: "workspace", id: owner.id, link: this.workspaceLink(owner.id, owner) };
    }
    const { chat } = this.visibleChat(ctx, args.target);
    return { kind: "chat", id: chat.id, link: this.chatLink(chat.id) };
  }

  // ── Waiting ────────────────────────────────────────────

  private targetCondition(ctx: CallContext, chatId: string, turnId: string | null) {
    const chat = this.ports.getChat(chatId);
    if (!chat) return { done: true, attention: false, reason: "deleted" as const, turn: null };
    const pending = this.pendingRequestFor(ctx.scope.chatId, chatId);
    const live = this.ports.liveChat(chatId);
    const cards = this.cardsFor(chatId);
    const attention = cards.length > 0;
    const turns = listTurnsForChat(chatId);
    const turn = turnId ? turns.find((t) => t.turnId === turnId) ?? null : turns.at(-1) ?? null;
    if (pending === "setup_failed") return { done: true, attention: false, reason: "setup_failed" as const, turn: null };
    if (pending) return { done: false, attention, reason: "provisioning" as const, turn: null };
    const goesOn = this.goesOn(chatId), active = live.activeTurn && !live.activeTurn.cancelled ? live.activeTurn.turnId : undefined;
    if (goesOn || (active !== undefined && active === this.resultTurns.get(chatId))) return { done: false, attention: attention || goesOn === "needs_answer", reason: "running" as const, turn };
    if (turnId && !turn) {
      // The turn row appears just after acceptance; until then the live turn
      // and the receipt say where the turn is.
      if (live.activeTurn && !live.activeTurn.cancelled && live.activeTurn.turnId === turnId) {
        return { done: false, attention, reason: "running" as const, turn: null };
      }
      const request = localRequestForTurn(ctx.scope.chatId, chatId, turnId);
      if (request && (request.state === "interrupted" || request.state === "unknown" || request.state === "refused")) {
        return { done: true, attention: false, reason: request.state as "interrupted" | "unknown" | "refused", turn: null };
      }
      if (request && PROVISIONING_STATES.has(request.state)) {
        return { done: false, attention, reason: "starting" as const, turn: null };
      }
      // Accepted and no longer running without a recorded row, or a turn id
      // this chat never started: nothing more will happen to wait for.
      return { done: true, attention, reason: request ? ("terminal" as const) : ("unknown_turn" as const), turn: null };
    }
    const running = (active !== undefined && (!turnId || active === turnId)) || turn?.status === "running";
    // The answer to work that waited for a result is the last one, not that of the turn which handed it on.
    const last = turns.at(-1) ?? null, answer = !running && turn && last !== turn && last && localHandedElsewhere(chatId) && localMessageOrigin(chatId, last.turnId)?.kind === "zeros" ? last : turn;
    return {
      done: !running,
      attention,
      reason: running ? ("running" as const) : ("terminal" as const),
      turn: answer,
    };
  }

  private async chatWait(ctx: CallContext, args: LocalArgs<"chat.wait">, signal?: AbortSignal) {
    if (args.targets.length > 1 && args.targets.some((t) => t.turn)) {
      throw new LocalOrchestrationError("USAGE", "--turn can be used only when waiting for one chat.");
    }
    const until = args.until ?? "attention";
    // Cursor's MCP client has no configurable per-call deadline, so its tool
    // waits stay well under a minute; the other tools get the full cap.
    const cap = ctx.scope.surface !== "tool"
      ? LOCAL_WAIT_MAX_CLI_MS
      : localAgentFamily(ctx.scope.agentId) === "cursor" ? CURSOR_TOOL_WAIT_MAX_MS : LOCAL_WAIT_MAX_TOOL_MS;
    const timeoutMs = Math.min(args.timeoutMs ?? LOCAL_WAIT_DEFAULT_MS, cap);
    const targets = args.targets.map((t) => {
      const { chat } = this.visibleChat(ctx, t.chat);
      if (chat.id === ctx.scope.chatId) {
        throw new LocalOrchestrationError("USAGE", "A chat cannot wait for itself.");
      }
      return { chatId: chat.id, turnId: t.turn ?? lastAcceptedTurn(ctx.scope.chatId, chat.id) };
    });
    // Authority is rechecked on every evaluation and before any result: a
    // chat that moved out of view, an owner change or a closed gate while
    // waiting ends the wait with the normal typed error, never its content.
    const revalidate = (): CallContext => {
      const fresh = this.context(ctx.scope);
      for (const t of targets) this.visibleChat(fresh, t.chatId);
      return fresh;
    };
    const evaluate = (c: CallContext) =>
      targets.map((t) => {
        const condition = this.targetCondition(c, t.chatId, t.turnId);
        const met = until === "done" ? condition.done : condition.done || condition.attention;
        return { ...t, ...condition, met };
      });
    const finish = (c: CallContext, states: ReturnType<typeof evaluate>, timedOut: boolean) => ({
      reason: timedOut ? "timeout" : states.some((s) => s.met && s.attention && !s.done) ? "attention" : "terminal",
      timedOut,
      results: states.map((s) => {
        const chat = this.ports.getChat(s.chatId);
        const turnId = s.turn?.turnId ?? s.turnId;
        const request = s.done && turnId && !s.turn ? localRequestForTurn(ctx.scope.chatId, s.chatId, turnId) : null;
        const error = request?.error as { message?: string; removed?: boolean } | null;
        const message = s.reason === "setup_failed" ? "Workspace setup failed" : error?.message;
        // A wait can observe the durable end before the terminal callback.
        // Reserve the same receipt so it cannot also steer its caller.
        if (s.done && turnId && !signal?.aborted && localFollowersOf(s.chatId).some(follow =>
          follow.followerChatId === ctx.scope.chatId && follow.events.includes("done") && (!follow.turnId || follow.turnId === turnId))) {
          insertLocalNotification({ followerChatId: ctx.scope.chatId, sourceChatId: error?.removed ? ctx.scope.chatId : s.chatId,
            event: "done", eventKey: turnId, text: "", state: "retired" });
        }
        return {
          ...(message ? { failure: quotedFailure(failureDetails({ message })) } : {}),
          chatId: s.chatId,
          link: error?.removed ? "" : this.chatLink(s.chatId),
          turnId: s.turnId,
          met: s.met,
          condition: s.reason,
          state: chat ? this.chatState(chat, c.scope.chatId) : "archived",
          turn: s.turn
            ? { turnId: s.turn.turnId, status: s.turn.status, startedAt: s.turn.startedAt, endedAt: s.turn.endedAt, stopReason: s.turn.stopReason }
            : null,
          cards: this.cardsFor(s.chatId).map((card) => projectCard(card, this.chatLink(s.chatId))),
          final:
            s.done && s.turn
              ? (readTranscript(s.chatId, { view: "last", afterOrd: 0, limit: 1, includeTools: false, turnId: s.turn.turnId, linkForChat: (id) => this.chatLink(id) }).messages[0] ?? null)
              : null,
        };
      }),
    });
    const satisfied = (states: ReturnType<typeof evaluate>) =>
      args.any ? states.some((s) => s.met) : states.every((s) => s.met);

    return this.waitForChats(targets.map(t => t.chatId), timeoutMs, signal, timedOut => {
      const fresh = revalidate();
      const states = evaluate(fresh);
      if (timedOut || satisfied(states)) return finish(fresh, states, timedOut);
    });
  }

  private waitForChats<T>(
    chatIds: string[],
    timeoutMs: number,
    signal: AbortSignal | undefined,
    read: (expired: boolean) => T | undefined,
  ): Promise<T> {
    // Subscribe before the first read so a change in between is never missed.
    return new Promise<T>((resolve, reject) => {
      const watched = new Set(chatIds);
      let settled = false;
      const stop = () => {
        settled = true;
        this.events.off("changed", onChange);
        clearInterval(recheck);
        clearTimeout(deadline);
        signal?.removeEventListener("abort", onAbort);
      };
      const check = (expired = false) => {
        if (settled) return;
        try {
          const result = read(expired);
          if (result === undefined) return;
          stop();
          resolve(result);
        } catch (error) {
          stop();
          reject(error);
        }
      };
      const onChange = (chatId: string) => {
        if (watched.has(chatId)) check();
      };
      const onAbort = () => check(true);
      this.events.on("changed", onChange);
      const recheck = setInterval(check, WAIT_RECHECK_MS);
      recheck.unref?.();
      const deadline = setTimeout(() => check(true), timeoutMs);
      deadline.unref?.();
      signal?.addEventListener("abort", onAbort, { once: true });
      check(signal?.aborted);
    });
  }

  // ── Mutations ──────────────────────────────────────────

  /** A visible, live managed worktree the sidebar could rename, set a status
   * on or archive. Repository folders have no workspace row. */
  private managedWorkspace(ctx: CallContext, ref: string) {
    const target = this.visibleWorkspace(ctx, ref);
    if (target.owner.kind !== "worktree") {
      throw new LocalOrchestrationError("USAGE", `"${target.owner.name}" is a repository folder, not a worktree workspace.`);
    }
    if (target.owner.archived) throw new LocalOrchestrationError("STALE", `Workspace "${target.owner.name}" is archived.`);
    return target;
  }

  private refreshedWorkspace(owner: LocalWorkspaceOwner, visibleAs: LocalWorkspaceSummary["visibleAs"]) {
    const fresh = new LocalOwnerIndex(this.ports).ownerById(owner.id);
    return { workspace: this.summarizeWorkspace(fresh && fresh !== "foreign" ? fresh : owner, visibleAs) };
  }

  private async workspaceRename(ctx: CallContext, args: LocalArgs<"workspace.rename">) {
    const { owner, visibleAs } = this.managedWorkspace(ctx, args.workspace);
    const parsed = parseWorkspaceDisplayName(args.name);
    if ("error" in parsed) throw new LocalOrchestrationError("USAGE", parsed.error);
    await this.ports.renameWorkspace(owner.id, parsed.title);
    return this.refreshedWorkspace(owner, visibleAs);
  }

  private async workspaceSetStatus(ctx: CallContext, args: LocalArgs<"workspace.set-status">) {
    const { owner, visibleAs } = this.managedWorkspace(ctx, args.workspace);
    await this.ports.setWorkspaceStatus(owner.id, args.status);
    return this.refreshedWorkspace(owner, visibleAs);
  }

  /** Archive stops every process in the worktree, so it never targets the
   * caller's own workspace or one whose chats are still working. */
  private async workspaceArchive(ctx: CallContext, args: LocalArgs<"workspace.archive">) {
    const { owner, visibleAs } = this.managedWorkspace(ctx, args.workspace);
    if (owner.id === ctx.owner.id) {
      throw new LocalOrchestrationError("USAGE", "You cannot archive your own workspace. Ask the user to archive it.");
    }
    const working = this.ports.listChats().filter((chat) => {
      if (chat.archived || chat.kind === "terminal") return false;
      const chatOwner = ctx.index.ownerOfFolder(chat.folder);
      if (!chatOwner || chatOwner === "foreign" || chatOwner.id !== owner.id) return false;
      const live = this.ports.liveChat(chat.id).activeTurn;
      return !!live && !live.cancelled;
    });
    if (working.length > 0) {
      throw new LocalOrchestrationError("BUSY", `Workspace "${owner.name}" has chats still working. Wait for them or cancel them, then archive.`, {
        retryable: true,
        details: { chats: working.map((chat) => this.chatLink(chat.id, owner)) },
      });
    }
    await this.ports.archiveWorkspace(owner.id);
    return this.refreshedWorkspace(owner, visibleAs);
  }

  private resolveRepoRoot(ctx: CallContext, repo: string): string {
    if (repo === "current") return ctx.owner.repoRoot;
    const link = this.ownLink(repo);
    if (link?.kind === "workspace") return this.visibleWorkspace(ctx, repo).owner.repoRoot;
    if (link) throw new LocalOrchestrationError("USAGE", "--repo takes a repository path, a workspace link or `current`.");
    const byId = ctx.index.projectsList().find((p) => p.id === repo);
    if (byId) return byId.repoRoot;
    if (!path.isAbsolute(repo)) {
      throw new LocalOrchestrationError("USAGE", "--repo must be an absolute path, a repo id, a workspace link or `current`.");
    }
    // Same folder, lexically or through a symlink; always the registered spelling.
    const project = ctx.index.projectsList().find((p) => isWithinPath(repo, p.repoRoot) && isWithinPath(p.repoRoot, repo));
    if (!project) {
      throw new LocalOrchestrationError("NOT_FOUND", "That repository is not added to Zeros. Add it in Zeros first.");
    }
    return project.repoRoot;
  }

  private assertNotStopped(chatId: string): void {
    if (isHumanStopped(chatId)) {
      throw new LocalOrchestrationError(
        "STOPPED_BY_USER",
        "The user stopped that chat. Agents cannot restart it until the user sends a message there.",
      );
    }
  }

  private settingsFor(ctx: CallContext, parent: ChatRow, requested: LocalArgs<"chat.create">, sameFolder: boolean) {
    const live = this.ports.liveChat(parent.id);
    return resolveChildSettings({
      parent,
      parentLiveModeId: live.modeId,
      parentPermissionPosture: live.permissionPosture,
      requested: {
        ...(requested.agent ? { agent: requested.agent } : {}),
        ...(requested.model ? { model: requested.model } : {}),
        ...(requested.effort ? { effort: requested.effort } : {}),
        ...(requested.fast !== undefined ? { fast: requested.fast } : {}),
        ...(requested.mode ? { mode: requested.mode } : {}),
      },
      sameFolder,
      initialize: (agentId) => this.ports.initializeSnapshot(agentId),
      programVersion: (agentId) => this.ports.programVersion(agentId),
      isKnownAgent: (agentId) => (this.options.isKnownAgent ? this.options.isKnownAgent(agentId) : true),
      userSettings: this.ports.userSettings(parent.folder),
    });
  }

  private async chatCreate(ctx: CallContext, args: LocalArgs<"chat.create">, requestId: string) {
    const target = args.workspace ? this.visibleWorkspace(ctx, args.workspace).owner : ctx.owner;
    if (target.archived) throw new LocalOrchestrationError("NOT_READY", "That workspace is archived.");
    if (!target.present) throw new LocalOrchestrationError("NOT_READY", "That workspace's folder is missing on this Mac.");
    const folder = target.id === ctx.owner.id ? ctx.caller.folder : target.path;
    return this.createChatIn(ctx, {
      settings: args,
      message: args.message,
      folder,
      workspaceId: target.kind === "worktree" ? target.id : undefined,
      owner: target,
      requestId,
      readiness: null,
    });
  }

  private async createChatIn(
    ctx: CallContext,
    input: {
      settings: LocalArgs<"chat.create">;
      message: string | undefined;
      folder: string;
      workspaceId: string | undefined;
      owner: LocalWorkspaceOwner;
      requestId: string;
      /** Wait for this before dispatching the first turn (new workspaces). */
      readiness: Promise<"ready" | "setup_failed" | "missing"> | null;
    },
  ) {
    const resolved = this.settingsFor(ctx, ctx.caller, input.settings, input.folder === ctx.caller.folder), asksEachStep = this.asks(ctx.scope.chatId);
    // An agent that cannot connect never gets a tab.
    this.assertAgentConnected(resolved.agentId);
    this.handOns.assertDepth(ctx.scope.chatId);
    if (input.message) this.handOns.assert(ctx.scope.chatId);
    const now = Date.now();
    const chatId = newLocalChatId(now);
    const turnId = input.message ? newTurnId() : null;
    // Without --title the chat starts as "New chat" and Zeros names it from
    // its first message once the agent answers, like a chat the user starts.
    const title = (input.settings.title ?? "New chat").slice(0, 200);
    const row: ChatRow = {
      id: chatId,
      folder: input.folder,
      agentId: resolved.agentId,
      agentName: this.ports.agentDisplayName(resolved.agentId),
      model: resolved.model,
      effort: resolved.effort,
      permissionMode: resolved.permissionMode,
      lastModeId: resolved.modeId,
      prePlanModeId: resolved.prePlanModeId,
      fast: resolved.fast,
      ...(resolved.speed ? { speed: resolved.speed } : {}),
      additionalDirectories: resolved.additionalDirectories,
      title,
      createdAt: now,
      updatedAt: now,
      sessionId: null,
      providerBinding: null,
      providerMetadata: null,
      pinned: false,
      archived: false,
      sourceChatId: null,
      kind: null,
    };
    insertLocalLink({ chatId, parentChatId: ctx.scope.chatId, requestId: input.requestId, now });
    this.ports.upsertChat(row);
    // A tab is announced once its agent has started (or failed after
    // starting); one that never connects is removed unseen. A new
    // workspace's tab shows during setup, like one the user creates.
    let announced = false;
    const announce = () => {
      if (announced) return;
      announced = true;
      this.ports.chatsChanged([chatId]);
    };
    if (input.readiness || !turnId) announce();
    if (input.settings.notify && turnId) {
      upsertLocalFollow({ followerChatId: ctx.scope.chatId, targetChatId: chatId, events: ["done", "question", "permission"], turnId });
    }
    const base = {
      chatId,
      link: this.chatLink(chatId),
      title,
      workspaceId: input.owner.id,
      workspaceLink: this.workspaceLink(input.owner.id),
      folder: input.folder,
      agent: resolved.agentId,
      model: resolved.model,
      effort: resolved.effort,
      fast: resolved.fast,
      ...(resolved.speed ? { speed: resolved.speed } : {}),
      mode: resolved.modeId,
      modeLevel: resolved.level,
      turnId,
      requestId: input.requestId,
    };
    if (!turnId || !input.message) {
      updateLocalRequest(ctx.scope.chatId, input.requestId, { state: "settled", targetChatId: chatId, result: { ...base, state: "idle" } });
      return { ...base, state: "idle" };
    }
    recordLocalMessageOrigin({ chatId, messageId: turnId, kind: "agent", senderChatId: ctx.scope.chatId });
    this.handOns.send(ctx.scope.chatId, chatId, false);
    updateLocalRequest(ctx.scope.chatId, input.requestId, {
      state: input.readiness ? "provisioning" : "accepted",
      targetChatId: chatId,
      turnId,
      result: { ...base, state: input.readiness ? "provisioning" : "starting" },
    });
    let returned = !!input.readiness;
    const dispatch = async () => {
      if (input.readiness) {
        const ready = await input.readiness;
        if (ready !== "ready") {
          updateLocalRequest(ctx.scope.chatId, input.requestId, {
            state: ready === "setup_failed" ? "setup_failed" : "interrupted",
            result: { ...base, state: ready === "setup_failed" ? "setup_failed" : "idle" },
          });
          this.changed(chatId);
          this.startFailed(chatId, turnId, { message: ready === "setup_failed" ? "Workspace setup failed" : "Workspace unavailable" });
          return;
        }
        // The user may have stopped the new tab while its workspace was set up.
        if (isHumanStopped(chatId)) {
          updateLocalRequest(ctx.scope.chatId, input.requestId, {
            state: "refused",
            result: { ...base, state: "idle" },
            error: { code: "STOPPED_BY_USER", message: "The user stopped that chat before its first message was sent." },
          });
          this.changed(chatId);
          return;
        }
      }
      updateLocalRequest(ctx.scope.chatId, input.requestId, { state: "dispatching" });
      const outcome = await this.ports.startTurn({
        chatId,
        agentId: resolved.agentId,
        folder: input.folder,
        ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
        env: resolved.env,
        permissionPosture: resolved.permissionPosture,
        ...(asksEachStep && { asksEachStep }),
        text: this.fromAgent(ctx.scope.chatId, input.message!),
        turnId,
        presentation: {
          ...this.fromAgentPresentation(ctx.scope.chatId, input.message!),
          ...(input.readiness && { waitedForSetup: true }),
        },
      });
      if (outcome.kind === "accepted") {
        this.grantFromAgentMessage(ctx, chatId, input.owner, input.message!);
        updateLocalRequest(ctx.scope.chatId, input.requestId, { state: "dispatched", result: { ...base, state: "working" } });
        announce();
      } else if (outcome.kind === "failed" && neverConnected(outcome)) {
        // Waiters must see the refusal while they still have access to the tab.
        const authRequired = outcome.failureKind === "auth-required" || outcome.failureKind === "verification-required";
        // No result: a retry answers with this failure, never a removed tab.
        updateLocalRequest(ctx.scope.chatId, input.requestId, {
          state: "refused",
          result: null,
          error: { code: authRequired ? "AUTH_REQUIRED" : "UNAVAILABLE", message: outcome.message, removed: true },
        });
        this.changed(chatId);
        this.startFailed(chatId, turnId, outcome, returned ? undefined : ctx.scope.chatId, true);
        updateLocalRequest(ctx.scope.chatId, input.requestId, { targetChatId: null });
        await this.ports.removeChat(chatId);
        forgetLocalChat(chatId);
      } else {
        updateLocalRequest(ctx.scope.chatId, input.requestId, {
          state: outcome.kind === "failed" && outcome.code === "OUTCOME_UNKNOWN" ? "unknown" : "refused",
          result: { ...base, state: "idle" },
          error: outcome.kind === "failed" ? { code: outcome.code ?? "UNAVAILABLE", message: outcome.message } : { code: "BUSY", message: "busy" },
        });
        announce();
        if (outcome.kind === "failed" && outcome.code !== "OUTCOME_UNKNOWN") {
          this.changed(chatId);
          this.startFailed(chatId, turnId, outcome, returned ? undefined : ctx.scope.chatId);
          return;
        }
      }
      this.changed(chatId);
    };
    const dispatching = this.handOns.hold(ctx.scope.chatId, chatId, dispatch()).catch(() => {
      updateLocalRequest(ctx.scope.chatId, input.requestId, { state: "unknown" });
      announce();
      this.changed(chatId);
    });
    if (input.readiness) return { ...base, state: "provisioning" };
    // A cold provider can take a while to start; the chat exists either way.
    const settled = await settlesWithin(dispatching, LOCAL_ACCEPT_WAIT_MS);
    const request = getLocalRequest(ctx.scope.chatId, input.requestId);
    if (!settled && request?.state !== "refused") {
      returned = true;
      return { ...base, state: "starting" };
    }
    if (request?.state === "refused" || request?.state === "unknown") {
      const error = request.error as { code?: string; message?: string; removed?: boolean } | null;
      const message = error?.message ?? "The agent could not start.";
      const refusedCode =
        error?.code && (LOCAL_ERROR_CODES as readonly string[]).includes(error.code)
          ? error.code as LocalErrorCode
          : "UNAVAILABLE";
      throw new LocalOrchestrationError(request.state === "unknown" ? "OUTCOME_UNKNOWN" : refusedCode, message, {
        // A removed tab has no link to hand out.
        ...(error?.removed ? {} : { details: { chatId, link: this.chatLink(chatId) } }),
      });
    }
    return { ...base, state: "working" };
  }

  /** Refuse before anything exists when the agent's selected account is
   * signed out or expired. */
  private assertAgentConnected(agentId: string): void {
    const connection = this.ports.agentConnection(agentId);
    if (!connection.connected) throw new LocalOrchestrationError("AUTH_REQUIRED", connection.message);
  }

  private async workspaceCreate(ctx: CallContext, args: LocalArgs<"workspace.create">, rid: string) {
    const repoRoot = this.resolveRepoRoot(ctx, args.repo);
    // In the caller's own repository a new workspace stacks on the caller's
    // committed work (its branch, or its commit when detached); another
    // repository starts from its default base like a user-created workspace.
    // `--base` overrides both and is resolved where the caller would read it.
    const sameRepo = path.resolve(repoRoot) === path.resolve(ctx.owner.repoRoot);
    const cwdForBase = sameRepo ? ctx.owner.path : repoRoot;
    let base: { ref: string; commit: string; cwd: string } | undefined;
    if (args.base) {
      const commit = await this.ports.resolveCommit(cwdForBase, args.base);
      if (!commit) throw new LocalOrchestrationError("USAGE", `Base "${args.base}" was not found in that repository.`);
      base = { ref: args.base, commit, cwd: cwdForBase };
    } else if (sameRepo) {
      const commit = await this.ports.resolveCommit(cwdForBase, "HEAD");
      if (commit) base = { ref: "HEAD", commit, cwd: cwdForBase };
    }
    if (args.chat?.message) {
      // Its first chat's agent must be able to connect before a worktree exists.
      this.assertAgentConnected(this.settingsFor(ctx, ctx.caller, { ...args.chat, message: args.chat.message }, false).agentId);
      this.handOns.assertDepth(ctx.scope.chatId);
      this.handOns.assert(ctx.scope.chatId);
    }
    updateLocalRequest(ctx.scope.chatId, rid, { state: "provisioning" });
    const making = this.ports.createWorkspace({
      repoRoot,
      ...(base ? { base } : {}),
      ...(args.name ? { name: args.name } : {}),
      ...(args.chat?.agent ? { agentId: args.chat.agent } : {}),
    });
    const created = await (args.chat?.message ? this.handOns.hold(ctx.scope.chatId, undefined, making) : making);
    recordFamilyWorkspace({ rootChatId: localRootOf(ctx.scope.chatId), workspaceId: created.workspaceId, createdByChatId: ctx.scope.chatId });
    const workspace = {
      workspaceId: created.workspaceId,
      link: this.workspaceLink(created.workspaceId),
      path: created.path,
      branch: created.branch,
      repoRoot: created.repoRoot,
      baseBranch: created.baseBranch,
      baseCommit: base?.commit ?? null,
    };
    if (!args.chat?.message) {
      updateLocalRequest(ctx.scope.chatId, rid, { state: "settled", result: { workspace, chat: null, requestId: rid } });
      return { workspace, chat: null, requestId: rid };
    }
    const index = new LocalOwnerIndex(this.ports);
    const owner = index.ownerById(created.workspaceId);
    if (!owner || owner === "foreign") throw new LocalOrchestrationError("INTERNAL", "The new workspace could not be resolved.");
    const { message, ...chatSettings } = args.chat;
    // An internal step id no public request id can name ('#' is outside the
    // request-id alphabet), so a caller's own ids never collide with it.
    const chatRequestId = `${rid}#chat`;
    const childClaim = claimLocalRequest({
      requesterChatId: ctx.scope.chatId,
      requestId: chatRequestId,
      command: "chat.create",
      payloadHash: localPayloadHash("chat.create", args.chat),
    });
    if (!("fresh" in childClaim) || !childClaim.fresh) {
      throw new LocalOrchestrationError("STALE", "The new workspace's first chat was already started for this request.", {
        details: { requestId: rid },
      });
    }
    const chat = await this.createChatIn(
      { ...ctx, index },
      {
        settings: { ...chatSettings, message: message! },
        message,
        folder: created.path,
        workspaceId: created.workspaceId,
        owner,
        requestId: chatRequestId,
        readiness: this.ports.workspaceReadiness(created.workspaceId),
      },
    );
    // The first chat's step id is internal; callers retry with the outer id.
    const publicChat = { ...chat, requestId: rid };
    updateLocalRequest(ctx.scope.chatId, rid, { state: "settled", result: { workspace, chat: publicChat, requestId: rid } });
    return { workspace, chat: publicChat, requestId: rid };
  }

  private async messageSend(ctx: CallContext, args: LocalArgs<"message.send">, requestId: string, admit?: () => void) {
    const { chat } = this.visibleChat(ctx, args.chat);
    if (chat.id === ctx.scope.chatId) throw new LocalOrchestrationError("USAGE", "A chat cannot message itself.");
    if (chat.archived) throw new LocalOrchestrationError("NOT_READY", "That chat is archived.");
    this.assertNotStopped(chat.id);
    if (this.pendingRequestFor(ctx.scope.chatId, chat.id)) {
      throw new LocalOrchestrationError("NOT_READY", "That chat is still being set up. Wait for it, then send again.");
    }
    this.handOns.assert(ctx.scope.chatId, chat.id);
    const delivery = args.delivery ?? "auto";
    const live = this.ports.liveChat(chat.id), asksEachStep = this.asks(ctx.scope.chatId);
    const recipientOwner = ctx.index.ownerOfFolder(chat.folder);
    const messageId = newTurnId();
    const result = <T extends { delivery: string }>(extra: T) => ({
      chatId: chat.id,
      link: this.chatLink(chat.id),
      messageId,
      requestId,
      ...extra,
    });
    if (live.activeTurn && !live.activeTurn.cancelled && live.executionId) {
      // That turn doesn't ask before each step.
      if (asksEachStep && !this.asks(chat.id)) {
        throw new LocalOrchestrationError("BUSY", "That chat is working. Wait for it.", { retryable: true, details: { turnId: live.activeTurn.turnId } });
      }
      if (delivery === "new-turn") {
        throw new LocalOrchestrationError("BUSY", "That chat is working. Wait for it or send with --steer.", {
          retryable: true,
          details: { turnId: live.activeTurn.turnId },
        });
      }
      admit?.();
      recordLocalMessageOrigin({ chatId: chat.id, messageId, kind: "agent", senderChatId: ctx.scope.chatId });
      this.handOns.send(ctx.scope.chatId, chat.id, true);
      const turnId = live.activeTurn.turnId;
      updateLocalRequest(ctx.scope.chatId, requestId, { state: "dispatching", targetChatId: chat.id, turnId });
      const follow = () => {
        if (args.notify) {
          upsertLocalFollow({ followerChatId: ctx.scope.chatId, targetChatId: chat.id, events: ["done", "question", "permission"], turnId });
        }
      };
      // A provider confirms a steer only when the running turn consumes it,
      // which a tool or a card can hold for minutes. The receipt settles in
      // the background; the caller hears `pending` after the bound.
      const steering = this.ports
        .steer({
          chatId: chat.id,
          executionId: live.executionId,
          agentId: chat.agentId ?? live.agentId ?? "",
          text: this.fromAgent(ctx.scope.chatId, args.message),
          messageId,
          presentation: this.fromAgentPresentation(ctx.scope.chatId, args.message),
        })
        .then((steered): LocalSteerOutcome => {
          if (steered.kind === "not_delivered") {
            updateLocalRequest(ctx.scope.chatId, requestId, {
              state: "refused",
              error: {
                code: "BUSY",
                message: `The message could not be added to the running turn (${steered.reason}). Wait, then send again.`,
                retryable: true,
                details: { turnId, reason: steered.reason },
              },
            });
          } else {
            if (steered.kind === "delivered") this.grantFromAgentMessage(ctx, chat.id, recipientOwner, args.message);
            updateLocalRequest(ctx.scope.chatId, requestId, {
              state: steered.kind === "delivered" ? "dispatched" : "unknown",
              result: result({ delivery: steered.kind === "delivered" ? "delivered" : "unknown", turnId, steered: true }),
            });
            follow();
          }
          this.changed(chat.id);
          return steered;
        })
        .catch((): LocalSteerOutcome => {
          updateLocalRequest(ctx.scope.chatId, requestId, { state: "unknown" });
          follow();
          return { kind: "unknown", reason: "no confirmation" };
        });
      const steered = await withinOrNull(steering, LOCAL_ACCEPT_WAIT_MS);
      if (!steered) {
        follow();
        return result({ delivery: "pending", turnId, steered: true });
      }
      if (steered.kind === "not_delivered") {
        throw new LocalOrchestrationError("BUSY", `The message could not be added to the running turn (${steered.reason}). Wait, then send again.`, {
          retryable: true,
          details: { turnId, reason: steered.reason },
        });
      }
      return result({ delivery: steered.kind === "delivered" ? "delivered" : "unknown", turnId, steered: true });
    }
    if (delivery === "steer") {
      throw new LocalOrchestrationError("STALE", "That chat has no running turn to steer. Send without --steer to start one.");
    }
    const settings = this.settingsFor(ctx, chat, { message: args.message }, true);
    admit?.();
    recordLocalMessageOrigin({ chatId: chat.id, messageId, kind: "agent", senderChatId: ctx.scope.chatId });
    this.handOns.send(ctx.scope.chatId, chat.id, false);
    updateLocalRequest(ctx.scope.chatId, requestId, { state: "dispatching", targetChatId: chat.id, turnId: messageId });
    if (args.notify) {
      upsertLocalFollow({ followerChatId: ctx.scope.chatId, targetChatId: chat.id, events: ["done", "question", "permission"], turnId: messageId });
    }
    const workspaceId = this.workspaceIdOf(ctx, chat);
    const busyError = (outcome: Extract<LocalStartTurnOutcome, { kind: "busy" }>) => ({
      code: "BUSY" as const,
      message: outcome.backgroundRestart
        ? "Changing provider settings must wait for background work to finish. Then retry this request."
        : "That chat started working. Wait for it, then send again.",
      retryable: true,
      details: {
        turnId: outcome.activeTurnId,
        ...(outcome.backgroundRestart ? { reason: "background-restart" } : {}),
      },
    });
    let returned = false;
    const starting = this.handOns.hold(ctx.scope.chatId, chat.id, this.ports
      .startTurn({
        chatId: chat.id,
        agentId: chat.agentId ?? settings.agentId,
        folder: chat.folder,
        ...(workspaceId ? { workspaceId } : {}),
        env: settings.env,
        permissionPosture: settings.permissionPosture,
        ...(asksEachStep && { asksEachStep }),
        text: this.fromAgent(ctx.scope.chatId, args.message),
        turnId: messageId,
        presentation: this.fromAgentPresentation(ctx.scope.chatId, args.message),
      }))
      .then((outcome) => {
        // Recorded whether or not the caller is still waiting, so a replay
        // with the same request id reports what happened.
        if (outcome.kind === "busy") {
          if (outcome.backgroundRestart && args.notify) {
            deleteLocalTurnFollow(ctx.scope.chatId, chat.id, messageId);
          }
          updateLocalRequest(ctx.scope.chatId, requestId, {
            state: "refused",
            error: busyError(outcome),
          });
        } else if (outcome.kind === "failed") {
          updateLocalRequest(ctx.scope.chatId, requestId, {
            state: outcome.code === "OUTCOME_UNKNOWN" ? "unknown" : "refused",
            error: { code: outcome.code ?? "UNAVAILABLE", message: outcome.message },
          });
        } else {
          this.grantFromAgentMessage(ctx, chat.id, recipientOwner, args.message);
          updateLocalRequest(ctx.scope.chatId, requestId, {
            state: "dispatched",
            result: result({ delivery: "new_turn", turnId: outcome.turnId, steered: false }),
          });
        }
        this.changed(chat.id);
        if (outcome.kind === "failed" && outcome.code !== "OUTCOME_UNKNOWN") {
          this.startFailed(chat.id, messageId, outcome, returned ? undefined : ctx.scope.chatId);
        }
        return outcome;
      })
      .catch((): LocalStartTurnOutcome => {
        updateLocalRequest(ctx.scope.chatId, requestId, { state: "unknown" });
        this.changed(chat.id);
        return { kind: "failed", message: "Zeros could not confirm the start.", code: "OUTCOME_UNKNOWN" };
      });
    const outcome = await withinOrNull(starting, LOCAL_ACCEPT_WAIT_MS);
    if (!outcome) {
      returned = true;
      return result({ delivery: "starting", turnId: messageId, steered: false });
    }
    if (outcome.kind === "busy") {
      const { code, message, ...options } = busyError(outcome);
      throw new LocalOrchestrationError(code, message, options);
    }
    if (outcome.kind === "failed") {
      throw new LocalOrchestrationError(outcome.code === "OUTCOME_UNKNOWN" ? "OUTCOME_UNKNOWN" : (outcome.code ?? "UNAVAILABLE"), outcome.message);
    }
    return result({ delivery: "new_turn", turnId: outcome.turnId, steered: false });
  }

  private workspaceIdOf(ctx: CallContext, chat: ChatRow): string | null {
    const owner = ctx.index.ownerOfFolder(chat.folder);
    return owner && owner !== "foreign" && owner.kind === "worktree" ? owner.id : null;
  }

  private async chatCancel(ctx: CallContext, args: LocalArgs<"chat.cancel">) {
    const { chat } = this.visibleChat(ctx, args.chat);
    if (chat.id === ctx.scope.chatId) throw new LocalOrchestrationError("USAGE", "Use your own Stop; a chat cannot cancel itself.");
    // Also between two turns: what it had handed on would wake it again after its own requester ended it.
    this.results.stopped(chat.id);
    const outcome = await this.ports.cancelTurn(chat.id);
    this.overWithoutTurn(chat.id);
    this.changed(chat.id);
    return { chatId: chat.id, link: this.chatLink(chat.id), outcome };
  }

  private chatFollow(ctx: CallContext, args: LocalArgs<"chat.follow">) {
    const { chat } = this.visibleChat(ctx, args.chat);
    if (chat.id === ctx.scope.chatId) throw new LocalOrchestrationError("USAGE", "A chat cannot follow itself.");
    const events: LocalFollowEvent[] = args.events ?? ["done", "question", "permission"];
    upsertLocalFollow({ followerChatId: ctx.scope.chatId, targetChatId: chat.id, events });
    return { chatId: chat.id, link: this.chatLink(chat.id), events };
  }

  private chatUnfollow(ctx: CallContext, args: LocalArgs<"chat.unfollow">) {
    const { chat } = this.visibleChat(ctx, args.chat);
    return { chatId: chat.id, removed: deleteLocalFollows(ctx.scope.chatId, chat.id) };
  }

  // ── Cards ──────────────────────────────────────────────

  private cardList(ctx: CallContext, args: LocalArgs<"card.list">) {
    const only = args.chat ? this.visibleChat(ctx, args.chat).chat.id : null;
    const cards: LocalCard[] = [];
    for (const record of this.ports.pendingCards()) {
      if (!record.chatId || (only && record.chatId !== only)) continue;
      const chat = this.ports.getChat(record.chatId);
      if (!chat) continue;
      const owner = ctx.index.ownerOfFolder(chat.folder);
      if (owner === "foreign" || !chatVisibleAs(ctx.visibility, chat.id, owner)) continue;
      cards.push(projectCard(record, this.chatLink(chat.id)));
    }
    return { cards };
  }

  private async cardAnswer(ctx: CallContext, args: LocalArgs<"card.answer">) {
    const parsed = parseCardId(args.card);
    if (!parsed) throw new LocalOrchestrationError("USAGE", "Card ids look like perm:<id> or q:<id>. Run `zeros local card list`.");
    const record = this.ports.pendingCards().find((c) => c.type === parsed.type && c.id === parsed.id);
    if (!record?.chatId) throw new LocalOrchestrationError("ALREADY_SETTLED", "That card was already answered or has expired.");
    const { chat } = this.visibleChat(ctx, record.chatId);
    if (chat.id === ctx.scope.chatId) throw new LocalOrchestrationError("USAGE", "Agents cannot answer their own cards.");
    const kind = cardKind(record);
    const card = projectCard(record, this.chatLink(chat.id));
    const live = this.ports.liveChat(chat.id);
    const targetLevel = chatModeOf(chat, live.modeId, live.permissionPosture).level;
    if (!targetLevel) throw unknownMode(chat.agentId);
    // For a device's turn only a person says yes, and that turn says yes nowhere else.
    const personOnly = this.asks(chat.id) || this.asks(ctx.scope.chatId);

    if (record.type === "permission" && record.permission) {
      const optionId = args.deny
        ? (record.permission.options.find((o) => o.kind === "reject_once") ?? record.permission.options.find((o) => o.kind.startsWith("reject")))?.optionId
        : args.option;
      if (!optionId && !args.deny) throw new LocalOrchestrationError("USAGE", "Answer a permission with --option <id> or --deny.");
      const option = record.permission.options.find((o) => o.optionId === optionId);
      if (optionId && !option) throw new LocalOrchestrationError("USAGE", `Option "${optionId}" is not on that card.`, { details: { options: card.options } });
      const approving = option ? option.kind.startsWith("allow") : false;
      const restoredModeId = kind === "plan_approval" ? (chat.prePlanModeId ?? null) : null;
      const restoredLevel = restoredModeId ? localModeLevel(chat.agentId, restoredModeId) : kind === "plan_approval" ? "auto" : null;
      if (approving && restoredModeId && !restoredLevel) throw unknownMode(chat.agentId);
      assertAnswerAllowed({
        kind,
        approving,
        callerLevel: ctx.callerLevel,
        targetLevel,
        restoredLevel,
        requiresExplicitApproval: personOnly || record.permission.requiresExplicitApproval === true,
        ownAnswers: record.permission.ownAnswers === true,
      });
      const handled = this.ports.answerPermission(
        record,
        option ? { outcome: { outcome: "selected", optionId: option.optionId } } : { outcome: { outcome: "cancelled" } },
        this.answeredBy(ctx),
      );
      if (!handled) throw new LocalOrchestrationError("ALREADY_SETTLED", "That card was already answered or has expired.");
      recordLocalCardAnswer({ cardId: args.card, chatId: chat.id, kind, answeredByChatId: ctx.scope.chatId, answer: option && !args.deny ? option.optionId : "denied" });
      if (kind === "plan_approval" && approving) {
        const back = restoredModeId ?? localModeForAuto(chat.agentId);
        if (back) {
          await this.ports.setMode(chat.id, back).catch(() => {});
          this.ports.updateChatMode(chat.id, { lastModeId: back, prePlanModeId: null, permissionMode: postureOf(chat.agentId, back) });
          this.ports.chatsChanged([chat.id]);
        }
      }
      this.changed(chat.id);
      return {
        cardId: args.card,
        kind,
        chatId: chat.id,
        answered: args.deny || !option ? "denied" : option.optionId,
        ...(option ? { option: option.optionId } : {}),
        answeredBy: this.chatLink(ctx.scope.chatId),
      };
    }

    const question = record.question!;
    let answers: QuestionAnswer[] | null = null;
    let declined = false;
    if (args.deny) {
      declined = true;
    } else if (args.answers) {
      answers = args.answers;
    } else if (args.option || args.text) {
      const spec = question.questions[0];
      if (!spec || question.questions.length !== 1) {
        throw new LocalOrchestrationError("USAGE", "This card has several questions; answer with --answers JSON.");
      }
      if (args.option && !spec.options.some((o) => o.id === args.option)) {
        throw new LocalOrchestrationError("USAGE", `Option "${args.option}" is not on that card.`, { details: { options: card.options } });
      }
      answers = [{ questionId: spec.id, selectedOptionIds: args.option ? [args.option] : [], ...(args.text ? { freeText: args.text } : {}) }];
    } else {
      throw new LocalOrchestrationError("USAGE", "Answer with --option <id>, --answers JSON, --text or --deny.");
    }
    // Free text cannot be judged by the guard, so an approval takes an option.
    if (kind === "approval" && !declined && (answers ?? []).some((a) => a.freeText || a.selectedOptionIds.length === 0)) {
      throw new LocalOrchestrationError("USAGE", "Answer an approval card with --option <id> or --deny.", { details: { options: card.options } });
    }
    const approving =
      kind === "approval" &&
      !declined &&
      (answers ?? []).some((a) => a.selectedOptionIds.some((id) => card.options.find((o) => o.id === id)?.effect !== "deny"));
    assertAnswerAllowed({ kind, approving: approving || (kind === "question" && !declined), callerLevel: ctx.callerLevel, targetLevel, requiresExplicitApproval: personOnly });
    const handled = this.ports.answerQuestion(
      record,
      declined ? { outcome: question.allowDecline ? { outcome: "declined" } : { outcome: "dismissed" } } : { outcome: { outcome: "answered", answers: answers! } },
      this.answeredBy(ctx),
    );
    if (!handled) throw new LocalOrchestrationError("ALREADY_SETTLED", "That card was already answered or has expired.");
    recordLocalCardAnswer({ cardId: args.card, chatId: chat.id, kind, answeredByChatId: ctx.scope.chatId, answer: declined ? "declined" : JSON.stringify(answers) });
    // A non-blocking question's answer reaches the provider as a message, as
    // the composer does.
    if (!question.blocking && answers) {
      const text = answers
        .map((a) => {
          const spec = question.questions.find((q) => q.id === a.questionId);
          const labels = a.selectedOptionIds.map((id) => spec?.options.find((o) => o.id === id)?.label ?? id);
          return `${spec?.prompt ?? a.questionId}: ${[...labels, ...(a.freeText ? [a.freeText] : [])].join(", ")}`;
        })
        .join("\n");
      await this.deliverText(
        ctx.scope.chatId,
        chat.id,
        this.fromAgent(ctx.scope.chatId, text),
        "agent",
        this.fromAgentPresentation(ctx.scope.chatId, text),
      ).catch(() => {});
    }
    this.changed(chat.id);
    return { cardId: args.card, kind, chatId: chat.id, answered: declined ? "declined" : answers, answeredBy: this.chatLink(ctx.scope.chatId) };
  }

  /** What the receiving agent (and the user, in that tab) reads: the sender
   * named before the message, so another agent's words are never mistaken
   * for the user's. Provenance is also recorded for transcripts. */
  private fromAgent(senderChatId: string, text: string): string {
    const title = (this.ports.getChat(senderChatId)?.title ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
    // The provider keeps this text verbatim, so a sender that Zeros has not
    // named yet goes by its link rather than a permanent "Untitled".
    const name = title && !UNNAMED_CHAT_TITLES.has(title) ? ` "${title}"` : "";
    return `${LOCAL_NOTE_PREFIX} From agent${name} (${this.chatLink(senderChatId)}):\n\n${text}`;
  }

  /** The recipient's transcript shows the sender's own text under a "Sent
   * from" header instead of the label the provider reads. */
  private fromAgentPresentation(senderChatId: string, text: string): LocalMessagePresentation {
    return { displayText: text, localFrom: this.chatRef(senderChatId) };
  }

  private chatRef(chatId: string): LocalMessageChatRef {
    const chat = this.ports.getChat(chatId);
    return {
      chatId,
      title: (chat?.title || "Untitled").replace(/\s+/g, " ").slice(0, 200),
      agentId: chat?.agentId ?? null,
      link: this.chatLink(chatId),
    };
  }

  /** A follow is a standing read: each note is checked like a fresh call —
   * the gate is open, both chats are in Local owners and the follower can
   * still see the source. A note that fails is retired, not delivered. */
  private noteAllowed(followerChatId: string, sourceChatId: string): boolean {
    if (!this.ports.featureOpen()) return false;
    try {
      const follower = this.ports.getChat(followerChatId);
      const source = this.ports.getChat(sourceChatId);
      if (!follower || !source || follower.archived || this.ports.wasChatDeleted(followerChatId)) return false;
      const index = new LocalOwnerIndex(this.ports);
      const followerOwner = index.ownerOfFolder(follower.folder);
      const sourceOwner = index.ownerOfFolder(source.folder);
      if (!followerOwner || followerOwner === "foreign" || !sourceOwner || sourceOwner === "foreign") return false;
      const visibility = computeVisibility(followerChatId, index, (id) => this.ports.getChat(id));
      return chatVisibleAs(visibility, sourceChatId, sourceOwner) !== null;
    } catch {
      return false;
    }
  }

  // ── Shares ─────────────────────────────────────────────

  /** Publish only on confirmed delivery. Rolling back a provisional share could
   * remove a human grant or a concurrent successful send for the same pair. */
  private grantFromAgentMessage(ctx: CallContext, recipientChatId: string, owner: LocalWorkspaceOwner | "foreign" | null, text: string): void {
    if (!owner || owner === "foreign" || !this.ports.featureOpen()) return;
    const senderChatId = ctx.scope.chatId;
    let index: LocalOwnerIndex;
    try {
      index = new LocalOwnerIndex(this.ports);
    } catch {
      return;
    }
    if (!this.isOwnWorkspace(senderChatId, ctx.owner.id, index) || !this.isOwnWorkspace(recipientChatId, owner.id, index)) return;
    insertLocalShare({ holderChatId: recipientChatId, kind: "chat", targetId: senderChatId, grantedBy: `agent:${senderChatId}` });
    if (ctx.scope.explicitSharesOnly) return;
    const links = extractLocalLinks(text).filter((link) => link.scheme === this.ports.linkScheme());
    if (links.length === 0) return;
    const senderVisibility = computeVisibility(senderChatId, index, (id) => this.ports.getChat(id));
    for (const link of links) {
      if (link.kind === "chat") {
        const target = this.ports.getChat(link.id);
        if (!target) continue;
        const owner = index.ownerOfFolder(target.folder);
        if (owner === "foreign" || !chatVisibleAs(senderVisibility, target.id, owner)) continue;
        insertLocalShare({ holderChatId: recipientChatId, kind: "chat", targetId: target.id, grantedBy: `agent:${senderChatId}` });
      } else {
        const owner = link.address ? index.ownerByAddress(link.address) : index.ownerById(link.id);
        if (!owner || owner === "foreign") continue;
        if (!senderVisibility.workspaceIds.has(owner.id) && !this.isOwnWorkspace(senderChatId, owner.id, index)) continue;
        insertLocalShare({ holderChatId: recipientChatId, kind: "workspace", targetId: owner.id, grantedBy: `agent:${senderChatId}` });
      }
    }
  }

  private isOwnWorkspace(chatId: string, workspaceId: string, index: LocalOwnerIndex): boolean {
    const chat = this.ports.getChat(chatId);
    const owner = chat ? index.ownerOfFolder(chat.folder) : null;
    return owner != null && owner !== "foreign" && owner.id === workspaceId;
  }

  // ── Engine hooks ───────────────────────────────────────

  private changed(chatId: string): void {
    this.events.emit("changed", chatId);
  }

  onUserMessagePersisted(input: {
    chatId: string; messageId: string; text: string; human: boolean;
    allowsLink?(workspaceId: string, chatId?: string): boolean;
  }): void {
    try {
      if (!input.human) return;
      clearHumanStop(input.chatId);
      this.handOns.person(input.chatId);
      this.results.person(input.chatId);
      this.unasked.delete(input.chatId);
      this.goOns.get(input.chatId)?.stop.abort();
      this.goOns.delete(input.chatId);
      const links = extractLocalLinks(input.text).filter((link) => link.scheme === this.ports.linkScheme());
      if (links.length === 0) return;
      const index = new LocalOwnerIndex(this.ports);
      for (const link of links) {
        if (link.kind === "chat") {
          const target = this.ports.getChat(link.id);
          const owner = target ? index.ownerOfFolder(target.folder) : null;
          if (!target || !owner || owner === "foreign") continue;
          if (input.allowsLink && !input.allowsLink(owner.id, target.id)) continue;
          insertLocalShare({ holderChatId: input.chatId, kind: "chat", targetId: target.id, grantedBy: "human" });
        } else {
          const owner = link.address ? index.ownerByAddress(link.address) : index.ownerById(link.id);
          if (!owner || owner === "foreign") continue;
          if (input.allowsLink && !input.allowsLink(owner.id)) continue;
          insertLocalShare({ holderChatId: input.chatId, kind: "workspace", targetId: owner.id, grantedBy: "human" });
        }
      }
    } catch {
      // Sharing is best-effort; it must never break a send.
    }
  }

  /** The user pressed Stop in a chat. */
  onHumanStop(chatId: string): void {
    try {
      recordHumanStop(chatId);
      retireLocalNotifications(chatId);
      this.results.stopped(chatId);
      this.overWithoutTurn(chatId);
    } catch {
      /* never break Stop */
    }
    this.changed(chatId);
  }

  /** The person took back everything in this chat from that moment on. Its agent knows nothing any more of what it handed on then. */
  onTakenBack(chatId: string, since: number): void {
    try {
      letGoLocalSince(chatId, since);
      this.overWithoutTurn(chatId);
    } catch {
      /* never break the reset */
    }
  }

  /** Something about a chat changed (turn started/ended, card opened/closed). */
  onChatChanged(chatId: string): void {
    this.changed(chatId);
  }

  private followsDone(chatId: string, turnId: string): LocalFollowRow[] {
    const followers = localFollowersOf(chatId);
    if (!followers.length) return [];
    const own = !this.noteTurns.has(`${chatId}:${turnId}`) && localMessageOrigin(chatId, turnId)?.kind !== "zeros";
    return followers.filter(follow => follow.events.includes("done") &&
      (follow.turnId === LOCAL_FOLLOW_HELD || (own && (!follow.turnId || follow.turnId === turnId))));
  }

  reportsToAgent(chatId: string, event: "done" | "question", turnId?: string): boolean {
    return this.localAlertHints(chatId, event, turnId).reportsToAgent === true;
  }

  /** Read before onTurnTerminal consumes a one-turn follow. A side chat can have a parent without an agent creation request. */
  localAlertHints(chatId: string, event: "done" | "question", turnId?: string): { agentStarted?: true; reportsToAgent?: true } {
    try {
      if (!getLocalLink(chatId)?.createdRequestId) return {};
      const follows = event === "question" ? localFollowersOf(chatId).filter(follow => follow.events.includes("question"))
        : turnId ? this.followsDone(chatId, turnId) : [];
      const reports = follows.some(follow => !isHumanStopped(follow.followerChatId) && this.noteAllowed(follow.followerChatId, chatId));
      return reports ? { agentStarted: true, reportsToAgent: true } : { agentStarted: true };
    } catch {
      return {};
    }
  }

  /** A turn reached a terminal state. Followers get one note per event, and a
   * turn that only delivered a Zeros note never notifies anyone. */
  onTurnTerminal(input: WorkerEnd): void {
    if (this.closed) return this.deferEnd(input);
    this.changed(input.chatId);
    void this.flushPending(input.chatId);
    // What the person has written meanwhile goes first, and its turn begins in this moment.
    setTimeout(() => void this.results.idle(input.chatId).catch(() => {}), PERSON_FIRST_MS).unref?.();
    if (this.resultTurns.get(input.chatId) === input.turnId) this.resultTurns.delete(input.chatId);
    try {
      const due = this.followsDone(input.chatId, input.turnId);
      // Its work isn't over while a result can still start a turn there. Whoever gave it hears it once, at the real end.
      if (this.goesOn(input.chatId)) for (const follow of due) { if (follow.turnId !== LOCAL_FOLLOW_HELD) holdLocalFollow(follow); }
      else this.notifyDone(input, due);
    } catch {
      /* notifications are best-effort */
    } finally {
      this.noteTurns.delete(`${input.chatId}:${input.turnId}`);
    }
  }

  /** Nothing can start a turn in this chat by itself any more, and none runs that would end. */
  private overWithoutTurn(chatId: string): void {
    this.changed(chatId);
    try {
      const { activeTurn } = this.ports.liveChat(chatId), last = this.lastTurn(chatId);
      if ((activeTurn && !activeTurn.cancelled) || this.goesOn(chatId)) return;
      this.notifyDone({ chatId, turnId: `${last?.turnId ?? chatId}:over`, status: isHumanStopped(chatId) ? "cancelled" : last?.status ?? "completed" },
        localFollowersOf(chatId).filter(follow => follow.turnId === LOCAL_FOLLOW_HELD));
    } catch {
      /* notifications are best-effort */
    }
  }

  private startFailed(chatId: string, turnId: string, error: { message: string; failureKind?: string }, answered?: string, removed = false): void {
    const failure = { message: error.message, kind: error.failureKind };
    const end = { chatId, turnId, status: "start_failed", failure, removed };
    try {
      this.notifyDone(end, this.followsDone(chatId, turnId), answered);
    } catch {
      /* a missed note must not prevent cleanup of a refused tab */
    }
  }

  private closed = false;
  private readonly limitDecisions = new Map<string, { reset: number; finish: (scheduled: boolean) => void }>();

  onLimitWait(chatId: string, turnId: string, reset: number): void {
    const decision = this.limitDecisions.get(JSON.stringify([chatId, turnId]));
    if (decision?.reset === reset) decision.finish(true);
  }

  private notifyDone(input: WorkerEnd, follows: readonly LocalFollowRow[], answered?: string): void {
    if (!follows.length) return;
    const reset = input.failure?.limitResetsAt;
    // The renderer can confirm a saved wait only after it sees this turn end.
    // Older renderers send nothing. A reset time alone promises no retry.
    if (reset && reset > Date.now()) {
      const key = JSON.stringify([input.chatId, input.turnId]);
      if (this.limitDecisions.has(key)) return;
      const timer = setTimeout(() => finish(false), LIMIT_CONFIRMATION_MS);
      timer.unref?.();
      const finish = (scheduled: boolean) => {
        clearTimeout(timer);
        this.limitDecisions.delete(key);
        this.recordDone(input, follows, answered, scheduled ? reset : undefined);
      };
      this.limitDecisions.set(key, { reset, finish });
    } else this.recordDone(input, follows, answered);
  }

  private recordDone(input: WorkerEnd, follows: readonly LocalFollowRow[], answered?: string, resumeAt?: number): void {
    try {
      const deferred = this.closed || input.status === "interrupted";
      const ref = this.chatRef(input.chatId);
      if (input.removed) ref.link = "";
      const failure = input.failure ?? (input.status === "cancelled" ? { message: "The turn was cancelled" }
        : input.status === "failed" ? { message: "The agent stopped before confirming completion" } : undefined);
      const details = failure && failureDetails(failure);
      const status = input.status === "start_failed" ? "couldn’t start" : input.status === "interrupted" ? "stopped" : input.status;
      const subject = `${LOCAL_NOTE_PREFIX} Chat ${JSON.stringify(ref.title)}${ref.link ? " (" + ref.link + ")" : ""}`;
      const text = details ? `${subject} ${status}.\n${quotedFailure(details, resumeAt)}`
        : `${subject} finished its turn: ${input.status}.\nRead it with: zeros local chat messages ${ref.link} --last --json`;
      for (const follow of follows) {
        const followerChatId = follow.followerChatId;
        const skip = followerChatId === answered || isHumanStopped(followerChatId);
        if (follow.turnId && resumeAt && !skip) {
          if (!resumeLocalTurnFollow(follow, resumedMessageId(input.turnId))) continue;
        } else if (follow.turnId) deleteLocalTurnFollow(followerChatId, input.chatId, follow.turnId);
        if (skip) continue;
        // At boot the renderer has not supplied the feature gate. Recheck
        // visibility and the gate when the user actually asks for the chat.
        if ((!deferred || input.removed) && !this.noteAllowed(followerChatId, input.chatId)) continue;
        // Deleting a refused tab erases its notifications. Once authorized, the
        // linkless refusal belongs to the lead alone, like its wait receipt.
        const row = insertLocalNotification({
          followerChatId, sourceChatId: input.removed ? followerChatId : input.chatId,
          event: "done", eventKey: input.turnId, text,
          note: { ...ref, event: "done", status: input.status, ...details, ...(deferred && { deferred }) },
        });
        if (row && !deferred) void this.deliverNotification(row);
      }
    } catch {
      /* notifications are best-effort */
    }
  }

  onTurnInterrupted(turn: { chatId: string; turnId: string }): void {
    this.deferEnd({ ...turn, status: "interrupted", failure: { message: "Zeros closed during the turn" } });
  }

  private deferEnd(end: WorkerEnd): void {
    try {
      this.recordDone(end, this.followsDone(end.chatId, end.turnId));
    } catch {
      /* a missed note must not block startup or shutdown */
    }
  }

  private takeInterruptions(chatId: string) {
    if (this.closed || !this.ports.featureOpen() || isHumanStopped(chatId)) return;
    const rows = pendingLocalNotifications(chatId).filter(row => {
      if (!deferredNote(row)) return false;
      if (this.noteAllowed(chatId, row.sourceChatId)) return claimLocalNotification(row.id);
      setLocalNotificationState(row.id, "retired");
      return false;
    });
    if (!rows.length) return;
    const [first, ...others] = rows.map(row => {
      const { deferred: _deferred, ...note } = row.note!;
      return note;
    });
    const note: LocalMessageNote = { ...first!, alsoStopped: others };
    return {
      text: rows.map(row => row.text).join("\n"),
      presentation: { displayText: noteSummary(note), localNote: note },
      settle: (delivered: boolean) => {
        for (const row of rows) settleLocalNotification(row.id, delivered ? "delivered" : "pending");
      },
    };
  }

  interruptionsForPrompt(chatId: string) {
    try {
      const batch = this.takeInterruptions(chatId);
      if (!batch) return;
      const messageId = newTurnId();
      recordLocalMessageOrigin({ chatId, messageId, kind: "zeros", senderChatId: null });
      return { ...batch, messageId };
    } catch {
      /* a missed note must never block the person's own message */
      return;
    }
  }

  async onChatOpened(chatId: string): Promise<void> {
    const batch = this.takeInterruptions(chatId);
    if (!batch) return;
    const outcome = await this.deliverText(null, chatId, batch.text, "zeros", batch.presentation);
    if (outcome !== "unknown") batch.settle(outcome === "delivered");
  }

  /** The app heard a turn end in a chat on a computer. */
  elsewhereEnded(sessionId: string): void { void this.results.ended(sessionId).catch(() => {}); }

  /** The app has come, or reaches a place again. An end there may have been missed. `hostId`: null for every place. */
  elsewhereBack(hostId: string | null): void {
    void this.results.back(sessionId => hostId === null || elsewherePlace(sessionId)?.hostId === hostId)
      .then(() => { if (hostId === null) this.elsewhereSettled(); }).catch(() => {});
  }

  /** Whatever ended without a turn, as before a restart or once Zeros has switched it off. The rest is over after a day at the latest. */
  elsewhereSettled(): void { this.results.arm(); for (const chatId of localHeldTargets()) this.overWithoutTurn(chatId); }

  close(): void {
    this.closed = true;
    for (const decision of this.limitDecisions.values()) decision.finish(false);
    this.results.close();
  }

  private readyForResult(chatId: string): "now" | "later" | "never" {
    const chat = this.ports.getChat(chatId);
    if (!this.ports.featureOpen() || !this.ports.elsewhere?.resultsCome()) return "later";
    if (!chat || chat.archived || this.ports.wasChatDeleted(chatId) || isHumanStopped(chatId)) return "never";
    const owner = new LocalOwnerIndex(this.ports).ownerOfFolder(chat.folder), { activeTurn } = this.ports.liveChat(chatId);
    if (!owner || owner === "foreign" || owner.archived) return "never";
    // Without a sign-in nothing starts, and that is the person's to do.
    if (chat.agentId && !this.ports.agentConnection(chat.agentId).connected) return "later";
    return activeTurn && !activeTurn.cancelled ? "later" : "now";
  }

  private tellResults(chatId: string, over: readonly AgentHandoverOver[]) {
    const named = (sessionId: string) => { const name = localNameElsewhere(sessionId); return name === UNNAMED ? null : name; };
    const elsewhere = over.map(row => ({ ...row, title: named(row.sessionId) }));
    const note: LocalMessageNote = { ...this.chatRef(chatId), event: "done", elsewhere };
    this.handOns.back(chatId);
    return this.deliverText(null, chatId, agentHandoverOver(over), "zeros", { displayText: noteSummary(note), localNote: note });
  }

  /** A card opened in a chat: notify its followers with the full content. */
  onCardOpened(record: LocalPendingCardRecord): void {
    if (!record.chatId) return;
    this.changed(record.chatId);
    // A question for the person alone wakes no agent.
    if (record.permission?.ownAnswers) return;
    try {
      const event = record.type === "permission" ? "permission" : "question";
      const chat = this.ports.getChat(record.chatId);
      const card = projectCard(record, this.chatLink(record.chatId));
      for (const follow of localFollowersOf(record.chatId)) {
        const wants = follow.events.includes(event) || (event === "question" && cardKind(record) === "approval" && follow.events.includes("permission"));
        if (!wants) continue;
        if (!this.noteAllowed(follow.followerChatId, record.chatId)) continue;
        const text =
          `${LOCAL_NOTE_PREFIX} Chat "${chat?.title ?? record.chatId}" (${this.chatLink(record.chatId)}) is waiting on ${withArticle(card.kind.replace("_", " "))} card:\n` +
          `${JSON.stringify({ cardId: card.cardId, kind: card.kind, title: card.title, detail: card.detail, options: card.options })}\n` +
          `Answer with: ${card.answerCommand}`;
        const row = insertLocalNotification({
          followerChatId: follow.followerChatId,
          sourceChatId: record.chatId,
          event,
          eventKey: record.id,
          text,
          note: { ...this.chatRef(record.chatId), event, cardId: card.cardId, cardKind: card.kind, cardTitle: card.title },
        });
        if (row) void this.deliverNotification(row);
      }
    } catch {
      /* best-effort */
    }
  }

  private async flushPending(followerChatId: string): Promise<void> {
    try {
      for (const row of pendingLocalNotifications(followerChatId)) {
        if (!deferredNote(row)) await this.deliverNotification(row);
      }
    } catch {
      /* retried on the next state change */
    }
  }

  /** Agents reached the limit without a person. That person alone can let them go on, once and for this time. */
  private askToGoOn(heldChatId: string, chainId: string, passed: string): void {
    const open = this.goOns.get(chainId);
    if (open) {
      open.held.add(heldChatId);
      return open.asked ? undefined : this.overWithoutTurn(heldChatId);
    }
    if (!this.ports.askToGoOn || isHumanStopped(chainId)) {
      this.unasked.add(heldChatId);
      return this.overWithoutTurn(heldChatId);
    }
    const ask = { held: new Set([heldChatId]), stop: new AbortController(), asked: true };
    this.goOns.set(chainId, ask);
    this.unasked.delete(heldChatId);
    void (async () => {
      const answer = await this.ports.askToGoOn!(chainId, goOnQuestion(passed), ask.stop.signal).catch(() => null);
      ask.asked = false;
      if (this.goOns.get(chainId) !== ask) return;
      // Without an answer nobody could be asked, so the next message that is held back tries again.
      if (answer !== "no") this.goOns.delete(chainId);
      if (answer !== "yes") {
        for (const chatId of ask.held) {
          // As after a Stop, and as in Cloud: what waits now starts nothing any more, also once they write again.
          if (answer === "no") this.results.stopped(chatId); else this.unasked.add(chatId);
          this.overWithoutTurn(chatId);
        }
        return;
      }
      this.handOns.goOn(chainId);
      const note: LocalMessageNote = { ...this.chatRef(chainId), event: "continue" };
      for (const chatId of ask.held) {
        if (isHumanStopped(chatId)) continue;
        this.results.person(chatId);
        // What is over elsewhere is what it goes on with.
        if (await this.results.idle(chatId)) continue;
        await this.deliverText(null, chatId, "[Zeros] The user says: continue. You can pass work on again.", "zeros", { displayText: noteSummary(note), localNote: note });
      }
    })().catch(() => { /* The person can write there. */ });
  }

  private async deliverNotification(row: LocalNotificationRow): Promise<void> {
    // A follower going idle flushes its pending notes while a fresh note may
    // still be on its way: deliver each row once.
    if (this.delivering.has(row.id)) return;
    this.delivering.add(row.id);
    try {
      await this.deliverNotificationOnce(row);
    } finally {
      this.delivering.delete(row.id);
    }
  }

  private async deliverNotificationOnce(row: LocalNotificationRow): Promise<void> {
    if (this.closed || !this.ports.featureOpen()) return; // stays pending until the gate opens again
    if (isHumanStopped(row.followerChatId) || !this.noteAllowed(row.followerChatId, row.sourceChatId)) {
      setLocalNotificationState(row.id, "retired");
      this.overWithoutTurn(row.followerChatId);
      return;
    }
    if (!claimLocalNotification(row.id)) return;
    try {
      const outcome = await this.deliverText(
        null,
        row.followerChatId,
        row.text,
        "zeros",
        row.note ? { displayText: noteSummary(row.note), localNote: row.note } : undefined,
        row.note?.chatId ?? row.sourceChatId,
      );
      // Settled only from the claim: a Stop that retired the note meanwhile wins.
      if (outcome === "delivered") settleLocalNotification(row.id, "delivered");
      // Known not delivered: pending again, retried when the follower's turn
      // ends. Unknown stays claimed: never sent a second time.
      else if (outcome === "not_delivered") settleLocalNotification(row.id, "pending");
    } catch {
      /* the claim stays unknown: at most once */
    }
  }

  /** Put text into a chat: steer when it is working, start a turn when idle. */
  private async deliverText(
    senderChatId: string | null,
    chatId: string,
    text: string,
    origin: "agent" | "zeros",
    presentation?: LocalMessagePresentation,
    /** Whose turn it comes from, which a note's sender doesn't say. */
    fromChatId = senderChatId,
  ): Promise<"delivered" | "not_delivered" | "unknown"> {
    const chat = this.ports.getChat(chatId);
    if (!chat || !chat.agentId) return "not_delivered";
    const live = this.ports.liveChat(chatId);
    const messageId = newTurnId();
    recordLocalMessageOrigin({ chatId, messageId, kind: origin, senderChatId });
    if (fromChatId) this.handOns.pass(fromChatId, chatId, !!live.activeTurn && !live.activeTurn.cancelled);
    if (live.activeTurn && !live.activeTurn.cancelled && live.executionId) {
      const steered = await this.ports.steer({
        chatId,
        executionId: live.executionId,
        agentId: chat.agentId,
        text,
        messageId,
        ...(presentation ? { presentation } : {}),
      });
      return steered.kind === "delivered" ? "delivered" : steered.kind === "unknown" ? "unknown" : "not_delivered";
    }
    let index: LocalOwnerIndex;
    try {
      index = new LocalOwnerIndex(this.ports);
    } catch {
      return "not_delivered";
    }
    const owner = index.ownerOfFolder(chat.folder);
    if (!owner || owner === "foreign" || owner.archived) return "not_delivered";
    const settings = resolveChildSettings({
      parent: chat,
      parentLiveModeId: live.modeId,
      parentPermissionPosture: live.permissionPosture,
      requested: {},
      sameFolder: true,
      initialize: (agentId) => this.ports.initializeSnapshot(agentId),
      isKnownAgent: () => true,
      userSettings: this.ports.userSettings(chat.folder),
    });
    if (origin === "zeros" && presentation?.localNote?.event !== "continue") this.noteTurns.add(`${chatId}:${messageId}`);
    if (presentation?.localNote?.elsewhere) this.resultTurns.set(chatId, messageId);
    const outcome = await this.ports.startTurn({
      chatId,
      agentId: chat.agentId,
      folder: chat.folder,
      ...(owner.kind === "worktree" ? { workspaceId: owner.id } : {}),
      env: settings.env,
      permissionPosture: settings.permissionPosture,
      text,
      turnId: messageId,
      ...(presentation ? { presentation } : {}),
    });
    if (outcome.kind !== "accepted") this.noteTurns.delete(`${chatId}:${messageId}`);
    this.changed(chatId);
    return outcome.kind === "accepted" ? "delivered" : outcome.kind === "failed" && outcome.code === "OUTCOME_UNKNOWN" ? "unknown" : "not_delivered";
  }
}

/** A first turn that failed before the provider ever ran: the agent could not
 * sign in, launch or open a session. A rate limit means it connected. */
function neverConnected(outcome: Extract<LocalStartTurnOutcome, { kind: "failed" }>): boolean {
  return outcome.code === "UNAVAILABLE" && outcome.failureKind !== "rate-limited";
}

function deferredNote(row: LocalNotificationRow): boolean {
  return row.note?.deferred === true || row.note?.status === "interrupted";
}

/** The plain summary a follower's transcript keeps for a note. */
export function noteSummary(note: LocalMessageNote): string {
  if (note.event === "continue") return "You said continue.";
  if (note.elsewhere) {
    const [one, ...more] = note.elsewhere;
    return more.length ? `Work in ${note.elsewhere.length} chats elsewhere is over.` : `Work elsewhere${one!.title ? ` in "${one!.title}"` : ""} is over: ${one!.ended}.`;
  }
  if (note.event === "done" && note.alsoStopped?.length) {
    return [note, ...note.alsoStopped].map(ref =>
      `${JSON.stringify(ref.title)}: ${ref.reason ?? ref.status ?? note.reason ?? "ended"}`).join("\n");
  }
  if (note.event === "done" && note.reason) return `${JSON.stringify(note.title)}: ${note.reason}`;
  if (note.event === "done") return `Chat "${note.title}" finished its turn: ${note.status ?? "ended"}.`;
  const kind = (note.cardKind ?? note.event).replace("_", " ");
  return `Chat "${note.title}" is waiting on ${withArticle(kind)} card${note.cardTitle ? `: ${note.cardTitle}` : "."}`;
}

function withArticle(word: string): string {
  return `${/^[aeiou]/i.test(word) ? "an" : "a"} ${word}`;
}

export function localModeForAuto(agentId: string | null): string | null {
  const family = (agentId ?? "").toLowerCase();
  if (family.startsWith("claude")) return "auto";
  if (family.startsWith("codex")) return "auto-edit";
  if (family.startsWith("cursor")) return "auto";
  return null;
}

export function postureOf(agentId: string | null, modeId: string): string {
  const level = localModeLevel(agentId, modeId);
  return level === "plan" ? "plan" : level === "ask" ? "tool-approval" : level === "full" ? "danger" : "auto";
}

/** How long create/send wait for a provider to accept the turn before
 * answering `starting`. Short enough for a Codex shell's ~10 s limit. */
const LOCAL_ACCEPT_WAIT_MS = 5_000;

async function withinOrNull<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  return (await withinOrNull(promise.then(() => true as const), ms)) === true;
}
