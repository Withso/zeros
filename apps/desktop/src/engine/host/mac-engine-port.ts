import type Database from "better-sqlite3";
import type { RemoteWorkspaceBinding } from "@zeros/protocol/remote-host";
import { z } from "zod";
import { localModeForLevel } from "@zeros/protocol/local-orchestration";
import { NATIVE_MODE_BY_POSTURE, POSTURE_BY_NATIVE } from "../../../shared/chat-permission-modes";
import { openZerosDb } from "../db";
import { chatFiles, type ChatFiles } from "../db/chat-files";
import { getChat, renameChat, resolveWorkspaceIdForFolder, upsertChatIfOwnedOrAbsent, type ChatRow } from "../db/chats";
import type { LocalEnginePorts } from "../local-orchestration/engine-ports";
import { resolveChildSettings } from "../local-orchestration/spawn-settings";
import type { HostAgentEvent, HostChatClaim, HostEnginePort } from "./adapter";
import { HostControllers } from "./controllers";
import type { HostAccessDirectory } from "./workspace-access";
import type { AttachmentPlace } from "./checkout-attachments";
import { CheckoutLists } from "./checkout-lists";
import { provenMacCheckout, readMacCheckout, readMacDiff } from "./mac-checkout";
import { MacActivity } from "./mac-activity";
import { MacWorkspaces, newMacChatId, type ProjectSelection } from "./mac-workspaces";
import type { HostSessionProvider } from "./agent-sessions";
import type { HistoryProtection } from "./stored-history-row";

type Options = {
  accountId: string;
  currentAccount(): string | null;
  projects(): ProjectSelection | null;
  tripwire: HistoryProtection;
  ports: LocalEnginePorts;
  emit(event: HostAgentEvent): void;
};

const models = z.object({
  default_agent: z.string().optional(),
  default: z.string().optional(),
  default_plan_mode: z.boolean().optional(),
  permission_preferences: z.array(z.object({ agent: z.string(), mode: z.string() })).optional(),
});
/** The agents of this Mac's own chats, which run with the Mac's settings, that a paired device may use. */
const PROVIDERS: readonly HostSessionProvider[] = ["claude", "codex", "opencode"];
const supported = (agent: string | null | undefined): agent is HostSessionProvider => PROVIDERS.some(id => id === agent);

/** A new chat uses the same user settings that feed the Mac's new-chat menu, but asks before each step:
 * only a person at this Mac picks more. The incoming chat supplies no permission or provider launch settings. */
function defaults(agent: string, settings: z.infer<typeof models>) {
  const saved = settings.permission_preferences?.slice().reverse().find(row => row.agent.trim().toLowerCase() === agent)?.mode.trim();
  const plan = NATIVE_MODE_BY_POSTURE[agent]!.plan!;
  const lastModeId = agent !== "codex" && (settings.default_plan_mode || saved === plan) ? plan : localModeForLevel(agent, "ask")!;
  return {
    lastModeId, permissionMode: POSTURE_BY_NATIVE[agent]![lastModeId]!,
    model: settings.default_agent === agent ? settings.default ?? null : null,
  };
}

type Start = Parameters<HostEnginePort["startTurn"]>[0];
type Cancel = Parameters<HostEnginePort["cancelTurn"]>[0];

export class MacEnginePort extends MacWorkspaces implements HostEnginePort {
  // An app profile never uses the standalone host's creation journal or
  // fixture provider. Keep these ports closed even to an internal caller.
  allocateNativeWorkspaceId(): never { throw new Error("Unavailable on this Mac"); }
  async createWorkspace(): Promise<never> { throw new Error("Unavailable on this Mac"); }
  async workspaceCreation() { return "unverified" as const; }
  async writeFixtureFile() { return "refused" as const; }
  declineFixtureEdit() {}
  refuseForCapability() {}
  readonly activity: MacActivity;
  async answer(request: Parameters<HostEnginePort["answer"]>[0]) { return this.activity.answer(request); }

  private readonly checkoutLists = new CheckoutLists();

  private checkout(native: string, repository: string) {
    const item = this.selectedWorkspace(native);
    return item?.repositoryId === repository ? item.workspace : null;
  }

  readCheckout(native: string, repository: string, request: Parameters<NonNullable<HostEnginePort["readCheckout"]>>[2]) {
    return readMacCheckout(() => this.checkout(native, repository), request, this.checkoutLists);
  }

  /** Where a paired device's files go: wherever this workspace's own chat puts its files. */
  proven({ nativeWorkspaceId, repositoryId }: Pick<AttachmentPlace, "nativeWorkspaceId" | "repositoryId">) {
    return provenMacCheckout(() => this.checkout(nativeWorkspaceId, repositoryId));
  }

  diff(native: string, repository: string, limits: { maxBytes: number; maxFiles: number }, file?: string) {
    return readMacDiff(() => this.checkout(native, repository), limits, file);
  }

  readonly requiresCommandAccess = true;
  readonly macOwner: NonNullable<HostEnginePort["macOwner"]>;
  readonly chatFiles: ChatFiles;
  private readonly started = new Map<string, { local: string; operation: string; chat: string; native: string }>();

  constructor(private readonly options: Options) {
    super(() => options.accountId && options.currentAccount() === options.accountId ? options.projects() : null, options.tripwire);
    this.chatFiles = chatFiles(options.accountId);
    this.activity = new MacActivity(options.ports, options.tripwire, local => this.sharedChat(local), (local, operation) => {
      for (const [id, active] of this.started) if (active.local === local && active.operation === operation) return id;
    });
    this.macOwner = {
      live: turnId => !!this.activity.localFor(turnId),
      accountId: options.accountId, current: (repo, binding) => this.current(repo, binding),
      busy: id => {
        const chat = this.chat(id);
        return !chat || !!options.ports.liveChat(chat.id).activeTurn;
      },
      observe: listener => {
        const observe: NonNullable<LocalEnginePorts["ownerQueue"]> = (local, event) => {
          try {
            const id = this.idForLocalChat(local);
            if (id) listener(id, event);
          } catch {
            // A failed ledger write must never prevent Local from stopping.
          }
        };
        options.ports.ownerQueue = observe;
        return () => { if (options.ports.ownerQueue === observe) delete options.ports.ownerQueue; };
      },
    };
  }

  controllers(db: Database.Database, identity: { hostId: string; profileId: string },
    directory: () => Pick<HostAccessDirectory, "machine" | "member" | "refusal"> | null) {
    return new HostControllers(db, identity, {
      repositoryActive: id => this.repositoryApproved(id),
      macProjects: controllerId => {
        const access = directory();
        if (access?.machine?.kind !== "personal" || access.machine.id !== this.options.accountId || access.refusal(controllerId)) return [];
        const projects = this.projectIds();
        // On a personal machine there is one membership for every project.
        return projects.length && access.member(controllerId, projects[0]!)?.accountId === this.options.accountId ? projects : [];
      },
    });
  }

  protected override running(local: string) { return this.activity.running(local); }

  private current(repo: string, binding?: RemoteWorkspaceBinding) {
    if (!binding) return this.repositoryApproved(repo);
    const item = this.selectedWorkspace(binding.nativeWorkspaceId);
    return item?.workspaceId === binding.workspaceId && item.repositoryId === repo && binding.repositoryId === repo;
  }

  private chat(chatId: string) {
    const native = this.workspaceFor(chatId);
    return native ? this.resolve(native, chatId) : null;
  }

  chatProvider(chatId: string) {
    const agent = this.chat(chatId)?.agentId;
    return supported(agent) ? agent : null;
  }

  chatChoice(chatId: string) {
    const row = this.chat(chatId);
    return { modeId: row?.lastModeId ?? null, modelId: row?.model ?? null };
  }

  async agentAvailable(chatId: string) {
    const agent = this.chatProvider(chatId);
    return !!agent && this.options.ports.agentConnection(agent).connected;
  }

  async upsertChatIfOwnedOrAbsent(native: string, input: Parameters<HostEnginePort["upsertChatIfOwnedOrAbsent"]>[1]): Promise<HostChatClaim> {
    const item = this.selectedWorkspace(native);
    if (!item || !z.uuid().safeParse(input.chatId).success) return { status: "unbound" };
    const folder = item.workspace.path;
    if (resolveWorkspaceIdForFolder(folder) !== native) return { status: "unbound" };
    const existing = this.resolve(native, input.chatId);
    const { ports } = this.options;
    if (!existing) {
      const id = newMacChatId(item.workspaceId, input.chatId);
      if (getChat(id)) return { status: "tombstoned" };
      const settings = models.parse(ports.userSettings(folder).models ?? {});
      const agent = input.agentId ?? settings.default_agent;
      if (!supported(agent)) return { status: "unbound" };
      const now = Date.now();
      const claim = upsertChatIfOwnedOrAbsent(id, folder, () => ({
        id, folder, title: input.title ?? "New chat", agentId: agent, agentName: ports.agentDisplayName(agent),
        ...defaults(agent, settings), effort: "medium", fast: false, additionalDirectories: [], prePlanModeId: null,
        createdAt: now, updatedAt: now, sessionId: null, archived: false, pinned: false, sourceChatId: null, kind: null,
      }));
      if (claim.status !== "saved") return claim;
      ports.chatsChanged([id]);
    }
    const chat = (await this.listChats(native)).find(row => row.chatId === input.chatId);
    return chat ? { status: "saved", chat } : { status: "unbound" };
  }

  renameChat(native: string, chatId: string, title: string) {
    const chat = this.resolve(native, chatId);
    if (!chat || !renameChat(chat.id, chat.folder, title)) return false;
    this.options.ports.chatsChanged([chat.id]);
    return true;
  }

  private environment(chat: ChatRow, model: string | null) {
    if (chat.agentId === "opencode") return {
      ZEROS_PERMISSION_MODE: chat.lastModeId ?? chat.permissionMode,
      ...(model ? { ZEROS_OPENCODE_MODEL: model } : {}),
    };
    const { ports } = this.options;
    return resolveChildSettings({
      parent: { ...chat, model }, parentLiveModeId: ports.liveChat(chat.id).modeId,
      requested: {}, sameFolder: true, initialize: id => ports.initializeSnapshot(id),
      isKnownAgent: supported, userSettings: ports.userSettings(chat.folder),
    }).env;
  }

  /** A note that can't be saved costs only that these stay here when the chat goes. */
  filesCame(native: string, chatId: string, ids: readonly string[]) {
    try {
      const chat = this.resolve(native, chatId);
      if (chat) this.chatFiles.note(chat.id, ids);
    } catch { /* As said. */ }
  }

  async startTurn(input: Start) {
    const { scope, sender, dispatch, nativeWorkspaceId: native, chatId, turnId } = input;
    const { accountId, ports, emit } = this.options;
    if (!scope || !sender || !dispatch || sender.accountId !== accountId || sender.controllerId !== scope.controllerId) return false;
    const chat = this.resolve(native, chatId);
    if (!chat || !supported(chat.agentId) || !ports.agentConnection(chat.agentId).connected) return false;
    const operation = sender.operationId;
    const asksEachStep = !input.mayActFreely?.();
    const current = () => {
      const item = this.selectedWorkspace(native);
      if (item?.repositoryId !== scope.repositoryId || !input.authorize() || !input.mayRunCommand?.()) return false;
      if (!asksEachStep && !input.mayActFreely?.()) return false;
      const live = this.resolve(native, chatId);
      return live?.id === chat.id && live.agentId === chat.agentId && live.folder === chat.folder &&
        live.lastModeId === chat.lastModeId && live.permissionMode === chat.permissionMode;
    };
    if (!current() || ports.liveChat(chat.id).activeTurn) return false;
    const result = await ports.startTurn({
      chatId: chat.id, workspaceId: native, folder: chat.folder, agentId: chat.agentId,
      text: input.prompt, turnId: operation, asksEachStep, env: this.environment(chat, input.choice ? input.choice.modelId : chat.model),
      ...(input.sent && { presentation: { displayText: input.sent.text, files: input.sent.files } }),
    }, {
      current,
      allowsLink: (workspaceId, localId) => {
        const linked = this.selectedWorkspace(workspaceId);
        if (!linked || !current() || !input.canReadWorkspace?.(linked.workspaceId)) return false;
        if (localId === undefined) return true;
        const target = getChat(localId);
        return !!target && !target.archived && target.kind !== "terminal" && target.folder === linked.workspace.path;
      },
      dispatch: () => {
        if (openZerosDb().prepare("SELECT 1 FROM chat_messages WHERE chat_id = ? AND msg_id = ?").get(chat.id, operation)) return false;
        if (!dispatch()) return false;
        this.started.set(turnId, { local: chat.id, operation, chat: chatId, native });
        return true;
      },
      settled: state => {
        if (!this.started.delete(turnId)) return;
        emit({ kind: "done", turnId, stopReason: state === "completed" ? "end_turn" : state });
      },
    });
    return result.kind === "accepted";
  }

  async cancelTurn({ nativeWorkspaceId, chatId, turnId, owner }: Cancel) {
    const live = this.started.get(turnId);
    const { ports } = this.options;
    if (!live) {
      const local = this.activity.localFor(turnId);
      if (!owner || !local || this.resolve(nativeWorkspaceId, chatId)?.id !== local) return { cancelled: false };
      return { cancelled: await ports.cancelTurn(local, "owner") === "stopped" };
    }
    if (nativeWorkspaceId !== live.native || live.chat !== chatId ||
        ports.liveChat(live.local).activeTurn?.turnId !== live.operation) return { cancelled: false };
    return { cancelled: await ports.cancelTurn(live.local, owner ? "owner" : undefined) === "stopped" };
  }
}
