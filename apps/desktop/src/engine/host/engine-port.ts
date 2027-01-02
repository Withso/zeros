import { agentModelThere } from "@zeros/protocol/agent-handover";
import { withHostGitActor } from "../git/host-git-environment";
import type { LocalWorkspaceStatus } from "@zeros/protocol/local-orchestration";
import type { HostGitActor } from "./git-actor";
import { accountGitAuthor, hasGitAuthor, missingGitAuthor, writesCommit, type GitAuthor } from "./git-author";
import type { TerminalChange, TerminalQuery } from "../../../shared/remote-terminal-contract";
import type { TerminalIsolation } from "./launch-decision";
import { accountShell, accountShellRuns } from "./account-shell";
import type { HostGithubCommands } from "./github-commands";
import type { HostSpaces } from "./spaces";
import { HostCheckoutArchive } from "./checkout-archive";
import { HostCheckoutAttachments } from "./checkout-attachments";
import { HostTerminals, type HostTerminalScope } from "./terminals";
import type { HostSignIns } from "./agent-sign-in";
import { firstMode, hostModes } from "./session-modes";
import { isHostSessionProvider, type HostLinkSignInProvider, type HostSignInProvider } from "./operation-params";
import { createHash } from "node:crypto";
import { closeSync, constants as fsConstants, fsyncSync, ftruncateSync, lstatSync, openSync, realpathSync } from "node:fs";
import path from "node:path";
import { CheckoutRefused, CheckoutUncertain, type CheckoutRead, type CheckoutWrite } from "../../../shared/remote-checkout-contract";
import { approvedScope, exchangeBranch, TransferStopped, type PublishBinding, type PublishScope } from "./publish-branch";
import { continuedBranch, publishedBranch, publishedTracking, workspaceBranch } from "./published-branch";
import { type BaseAccess, baseStart, fetchBase, fetchContinued } from "./base-branch";
import type { RemoteContinuedBranch } from "@zeros/protocol/remote-host-github";
import { createHostWorkspaceFromBranch } from "../git/cross-tool";
import { createHostChild } from "./child-chat";
import { changeReviewedFiles, isFileChange } from "./checkout-edits";
import { branchChange, observeBranches, rememberBranches } from "./observed-branch";
import { changeOwnedRef, isRefChange } from "./checkout-refs";
import { changeFile } from "./checkout-files";
import { branchOrigins, sharedGitDir } from "./branch-origins";
import { CheckoutLists } from "./checkout-lists";
import { branchKnown, branchStart, bufferContent, digestAt, openedAt, readCheckout, readDiff, regularPath, stageArguments, takeRoom, textAt, trackedFiles, type CheckoutContent, type ShownNames } from "./checkout";
import type { ContinuedHere, SeenWorkspaces } from "./adapter";
import { commitEverything, publishFacts, type PublishCommit, type PublishFacts } from "./publish-request";
import type { PublishOffer, PublishOutcome } from "./publish-tool";
import { directoryIdentity, gitFileIdentity, managedGitIdentity, smallFile } from "./checkout-identity";
import { concludeMerge, mergeIncoming, PSEUDO_REFS } from "./checkout-merge";
import { finishSequence, startSequence } from "./checkout-sequence";
import { HostCheckoutUploads } from "./checkout-uploads";
import { allChangesFloor } from "../git/diff";
import { commit } from "../git/ops";
import { withWorkspaceGitMutation } from "../git/mutation-lock";
import { runGit, runGitRead } from "../git/git-exec";
import {
  clearChatProviderIdentity, getChat, listChatsForFolder, renameChat, updateChatProviderIdentity, upsertChatIfOwnedOrAbsent, type ChatRow,
} from "../db/chats";
import { assertHostWorkspacePath, hostWorkspacesRoot } from "../git/host-git-environment";
import { generateWorkspaceId } from "../git/naming";
import { createWorkspace, deleteWorkspace, HOST_OPERATION_META_KEY, workspaceOwnsManagedCheckout } from "../git/worktree";
import { keepWorktrees } from "../git/worktree-registry";
import { submodulesWithOwnCommits } from "../git/submodule-commits";
import { unseenSubmodules } from "../git/submodules";
import { pruneStaleHeavyDirTrash, settleBackgroundRemovals } from "../git/cleanup";
import {
  getWorkspaceById, getWorkspaceByPath, getWorkspaceLifecycle, getWorkspaceMeta, listWorkspaceLifecycles, listWorkspaces, refreshWorktreeSeed,
  setWorkspaceMeta, updateWorkspace,
} from "../git/state";
import type {
  HostAgentEvent, HostChatClaim, HostChatView, HostCreationReservation, HostCreationState,
  HostDiffView, HostEnginePort, HostWorkspaceView,
} from "./adapter";
import { EDIT_FIXTURE_SCRIPT, FixtureProvider, type FixtureEvent } from "./fixture-provider";
import type { HostTextTurns, WorkspaceCommand } from "./text-turns";
import type { HostAgentInventory } from "./agent-inventory";
import { agentReleases, isInstallableAgent } from "./agent-releases";
import type { HostSessionsOptions } from "./agent-gateway";
import { type HostPromptChoice, HostAgentSessions, type HostChatChoices, type HostSessionBindings, type HostSessionProvider } from "./agent-sessions";
import { askedSettings, type HostModelAsk, type HostModelSettings } from "./model-settings";
import { chatSpeed } from "@zeros/protocol/codex-service-tiers";
import type { RemoteAgentRow, RemoteAgentSignInState, RemoteAgentsList } from "@zeros/protocol/remote-agents";
import { coerceProviderBinding } from "@zeros/protocol/identities";
import type { HostRepositories } from "./repositories";
import type { PrepareRepositoryRequest } from "./repository-preparation";
import { HostAgents } from "./host-agents";
import { HostInstalls } from "./host-installs";
import { hostProfileLayout } from "./profile";
import { SessionMarks } from "./session-marks";

/** What removing a retired workspace's checkout did. `incomplete` started the engine's delete and could not confirm it. */
export type RetiredCheckoutRemoval =
  | { state: "removed"; branchRemoved: boolean }
  | { state: "absent" | "dirty" | "unmerged" | "unproven" | "incomplete" };

export class HostEnginePortError extends Error {
  readonly code = "HOST_ENGINE_PORT";
}

const WORKTREE_LINK = "host.worktree-link.v1";
const BRANCH_INTENT = "host.branch-change.v1";
const FIXTURE_AGENT = "fixture";

const chatView = (row: ChatRow): HostChatView => ({
  chatId: row.id,
  title: row.title || null,
  agentId: row.agentId,
  updatedAt: row.updatedAt,
});

/**
 * The host's chats keep their provider bindings where Local keeps them, in
 * the host profile's engine database. A binding is the chat's own only when
 * it is its provider's and the chat is still in the checkout it ran in.
 */
export const hostChatBindings: HostSessionBindings = {
  get(chatId, provider, cwd) {
    const chat = getChat(chatId);
    const binding = coerceProviderBinding(chat?.providerBinding);
    if (!chat || !binding) return null;
    if (chat.agentId === provider && binding.providerId === provider && chat.folder === cwd) return binding;
    if (chat.agentId) clearChatProviderIdentity(chatId, chat.agentId, binding);
    return null;
  },
  set: (chatId, provider, binding) => { updateChatProviderIdentity(chatId, provider, binding); },
  clear: (chatId, provider, binding) => { clearChatProviderIdentity(chatId, provider, binding); },
};

/**
 * The host's chats keep their chosen mode and model in Local's own fields:
 * the provider's exact mode id (`lastModeId`) and the model. Only the host
 * writes them; nothing a controller sends with a chat does.
 */
const chatModel = ({ modelId, effort, speed }: { modelId: string | null } & HostModelSettings) =>
  ({ model: modelId, effort: effort ?? "", fast: !!speed, speed });

export const hostChatChoices: HostChatChoices = {
  get(chatId) {
    const chat = getChat(chatId);
    return { modeId: chat?.lastModeId ?? null, modelId: chat?.model ?? null, ...(chat && askedSettings({}, { effort: chat.effort, speed: chatSpeed(chat.speed, chat.fast) })) };
  },
  set(chatId, choice) {
    const folder = getChat(chatId)?.folder;
    if (!folder) return;
    // Read and written in one transaction, so a binding saved meanwhile is kept.
    upsertChatIfOwnedOrAbsent(chatId, folder, existing => {
      if (!existing) throw new HostEnginePortError("The chat is gone.");
      return {
        ...existing,
        ...("modeId" in choice ? { lastModeId: choice.modeId } : chatModel(choice)),
        updatedAt: Date.now(),
      };
    });
  },
  beforePlan: {
    get: chatId => getChat(chatId)?.prePlanModeId ?? null,
    set(chatId, modeId) {
      const folder = getChat(chatId)?.folder;
      if (folder) upsertChatIfOwnedOrAbsent(chatId, folder, existing => {
        if (!existing) throw new HostEnginePortError("The chat is gone.");
        return { ...existing, prePlanModeId: modeId };
      });
    },
  },
  // No chat field holds it: the host's own record, removed with the chat's workspace.
  sessionDefault: {
    get(chatId, session) {
      const stored = getWorkspaceMeta(chatWorkspaceId(chatId), sessionDefaultKey(chatId));
      if (!stored) return null;
      const kept = JSON.parse(stored) as { session?: unknown; modelId?: unknown };
      if (typeof kept.session !== "string" || typeof kept.modelId !== "string") throw new Error("Unreadable session default.");
      return kept.session === session ? kept.modelId : null;
    },
    set(chatId, session, modelId) {
      setWorkspaceMeta(chatWorkspaceId(chatId), sessionDefaultKey(chatId), modelId === null ? "" : JSON.stringify({ session, modelId }));
    },
  },
};

/** The version whose models an agent has that can't start now: its program's there, or that of the one Zeros brings. */
const versionFor = ({ provider, allowed, runtime }: RemoteAgentRow, coming: boolean): string | null | undefined =>
  coming && isInstallableAgent(provider) ? agentReleases(provider)[0]?.version : allowed && runtime?.supported ? runtime.version : undefined;

/** The host-private key of the model a chat's provider session started on. Persisted: keep it stable. */
const sessionDefaultKey = (chatId: string) => `host-session-default:${chatId}`;
const chatWorkspaceId = (chatId: string) => {
  const folder = getChat(chatId)?.folder;
  const workspace = folder ? getWorkspaceByPath(folder)?.id : undefined;
  if (!workspace) throw new Error("The chat has no workspace.");
  return workspace;
};

/**
 * The real engine behind the host adapter for the gate 1 proof: worktrees are
 * created by the engine's own create path with repository automation off,
 * chats are scoped to one workspace's folder. Turns run on the offline fixture
 * unless the host composition supplies a text provider, or its agent inventory
 * and a gateway for the providers' own sessions.
 */
export class RealHostEnginePort implements HostEnginePort {
  private readonly checkoutLists = new CheckoutLists();
  readonly provider: FixtureProvider;
  readonly scriptDetector?: HostSessionsOptions["tripwire"];
  /** Edits the provider asked for and the host has not decided yet, by provider request id. */
  private readonly edits = new Map<string, { chatId: string; path: string; content: string }>();
  /** Tests only: runs on the open descriptor once the write is authorized, before any byte changes. */
  beforeWrite?: (fd: number) => void;
  /** Uploads in flight, staged inside the host profile. */
  private readonly uploads: HostCheckoutUploads | null;
  /** The agents this host can run; absent when the host runs none of the providers' own agents. */
  readonly listAgents?: HostEnginePort["listAgents"];
  readonly hostAgents?: HostAgents;
  /** The providers' own sessions, on a host composed with its inventory and a gateway and without a text provider. */
  private readonly sessions: HostAgentSessions | null;
  /** A chat's mode or model from its next turn, on a host that runs the providers' own sessions; a null model is the provider's default. */
  readonly sessionCommand?: HostEnginePort["sessionCommand"];
  readonly chatAgent?: HostEnginePort["chatAgent"];
  readonly forgetSession?: HostEnginePort["forgetSession"];
  readonly setChatMode?: HostEnginePort["setChatMode"];
  readonly setChatModel?: (nativeWorkspaceId: string, chatId: string, modelId: string | null, ask?: HostModelAsk & { authorize?: () => boolean }) => Promise<"saved" | "invalid" | "not-available">;
  private github: HostGithubCommands | null = null;
  useGithub(commands: HostGithubCommands | null): void {
    this.github = commands;
    if (this.sessions) this.sessions.github = commands;
  }

  /**
   * Nobody untrusted without a closed space. The separated shell runs as the
   * account that runs this host and everyone's agents, with no limit on its
   * processes, memory or disk, so one person could stop the computer for all
   * of them. `forSpace`: whether it is asked for one.
   */
  terminalIsolation(forSpace: boolean): TerminalIsolation {
    if (!this.terminals.hasIsolatedShell) return "none";
    return forSpace && this.spaces?.state === "ready" ? "anyone" : "trusted";
  }
  /** `ready`, or one fixed word for what this computer lacks for closed spaces. */
  async spaceState(): Promise<string> { return await this.spaces?.look() ?? (process.platform === "linux" ? "off" : "not-linux"); }
  /**
   * Provider sign-ins, on a host with an inventory: terminals that run a
   * provider's own login outside any workspace sandbox. They need no terminal
   * backend; workspace shells stay in `terminals`.
   */
  private readonly signIns: HostSignIns | null;
  private readonly installs: HostInstalls | null;
  readonly checkouts: HostCheckoutArchive;
  readonly attachments: HostCheckoutAttachments;

  constructor(
    private readonly repositories: HostRepositories,
    emit: (event: HostAgentEvent) => void,
    private readonly now: () => number = Date.now,
    // Undefined selects the offline fixture. An installed host without a provider passes null.
    private readonly textTurns?: HostTextTurns | null,
    private readonly terminals = new HostTerminals(),
    private readonly isolatedCommand?: (root: string, ...args: Parameters<WorkspaceCommand>) => ReturnType<WorkspaceCommand>,
    private readonly publishing?: PublishBinding,
    private readonly agents?: HostAgentInventory,
    sessions?: HostSessionsOptions,
    // Built where the inventory is, so this module never loads a provider's
    // login code: a bundle of the port alone stays free of provider SDKs.
    signIns?: HostSignIns,
    readonly spaces?: HostSpaces,
  ) {
    if (agents) this.listAgents = (params, person) => this.agentRows(agents, params, person);
    this.signIns = signIns ?? null;
    this.installs = agents ? new HostInstalls(agents, { opens: provider => !!this.sessions?.opens(provider) }) : null;
    if (agents && signIns) this.hostAgents = new HostAgents(agents, signIns, this.installs!);
    this.scriptDetector = sessions?.tripwire;
    const profile = repositories.profileRoot, { profileId } = repositories;
    this.sessions = agents && sessions && !textTurns
      ? new HostAgentSessions(events => sessions.gateway({ profileRoot: profile, privateRoots: () => this.privateRoots(), pathFront: () => this.github?.bin ?? null, events }),
        provider => agents.runtime(provider), emit, undefined, undefined, sessions.tripwire, hostChatBindings, undefined, hostChatChoices, undefined,
        profileId ? SessionMarks.of(profileId, hostProfileLayout(profile).runtimeDir) : undefined)
      : null;
    const chooser = this.sessions;
    if (chooser) {
      this.sessionCommand = async (native, controllerId, command, authorize) => {
        const { chatId } = command.params;
        const provider = await this.sessionChatProvider(native, chatId);
        if (!provider) return null;
        return chooser.command(native, provider, controllerId, command, () => {
          const chat = getChat(chatId);
          return !!chat && !chat.archived && chat.agentId === provider && chat.folder === getWorkspaceById(native)?.path && authorize();
        });
      };
      this.chatAgent = (chatId, controllerId, native) => {
        const provider = getChat(chatId)?.agentId;
        return isHostSessionProvider(provider) ? chooser.agentState(chatId, provider, controllerId, native) : null;
      };
      this.forgetSession = chatId => {
        const chat = getChat(chatId);
        return !chat?.folder || !isHostSessionProvider(chat.agentId) || chooser.forget(chatId, chat.agentId, chat.folder);
      };
      this.setChatMode = async (native, chatId, modeId, rights) => {
        const provider = await this.sessionChatProvider(native, chatId);
        return provider ? chooser.chooseMode(chatId, provider, modeId, rights) : "not-available";
      };
      this.setChatModel = async (native, chatId, modelId, ask) => {
        const provider = await this.sessionChatProvider(native, chatId);
        return provider ? chooser.chooseModel(chatId, provider, modelId, { ...ask, version: modelId === null ? undefined : await this.modelVersion(provider) }) : "not-available";
      };
    }
    // The profile is private to the host account: a login file the tripwire copies to read stays inside it,
    // and its admin channel token is covered too.
    if (this.sessions && profile) sessions?.tripwire.useRuntime?.(hostProfileLayout(profile).runtimeDir);
    this.checkouts = new HostCheckoutArchive({
      root: id => repositories.root(id), refs: repositories.refs, now, reclaim: () => this.reclaimStagedCheckouts(),
      proven: async ({ nativeWorkspaceId: native, repositoryId }, repair) => {
        const proof = await this.ownedCheckout(native, repositoryId, repair);
        return proof && !getWorkspaceMeta(native, BRANCH_INTENT) ? proof.path : null;
      },
      pin: ({ nativeWorkspaceId, repositoryId }) => this.pinWorktree(nativeWorkspaceId, repositoryId),
      unpin: native => setWorkspaceMeta(native, WORKTREE_LINK, ""),
      keepBranches: async binding => this.branchesOf(await sharedGitDir(repositories.root(binding.repositoryId)!), binding.repositoryId, [binding]),
      whichBranch: async (repositoryId, name) => JSON.stringify([
        branchOrigins(await sharedGitDir(repositories.root(repositoryId)!)).created(name), repositories.refs.owner({ repositoryId }, "branch", name) ?? null,
      ]),
    });
    this.uploads = profile ? new HostCheckoutUploads(path.join(profile, "uploads"), now) : null;
    this.attachments = new HostCheckoutAttachments({
      uploads: this.uploads,
      proven: async ({ nativeWorkspaceId, repositoryId: repository }) => {
        const proof = await this.ownedCheckout(nativeWorkspaceId, repository, true);
        return proof && { root: proof.path, owned: () => this.stillOwned(proof), current: () => this.stillInPlace(proof) };
      },
    });
    this.provider = new FixtureProvider((event: FixtureEvent) => {
      if (event.kind === "text") emit({ kind: "text", turnId: event.turnId, text: event.text });
      else if (event.kind === "done") emit({ kind: "done", turnId: event.turnId, stopReason: event.stopReason });
      else if (event.kind === "permission")
        emit({
          kind: "permission", turnId: event.turnId, providerRequestId: event.requestId, title: event.title,
          ...(event.needs ? { needs: event.needs } : {}),
        });
      else if (event.kind === "edit") {
        this.edits.set(event.requestId, { chatId: event.sessionId, path: event.path, content: event.content });
        emit({ kind: "edit", turnId: event.turnId, providerRequestId: event.requestId, path: event.path });
      } else emit({ kind: "question", turnId: event.turnId, providerRequestId: event.requestId, prompt: event.prompt });
    }, EDIT_FIXTURE_SCRIPT);
  }

  /** An id no engine workspace or create journal holds now, so a workspace
   * found under it later can only have come from this reservation's create. */
  allocateNativeWorkspaceId(prompt?: string): string {
    for (let attempt = 0; attempt < 16; attempt += 1) {
      const id = generateWorkspaceId(prompt);
      if (!getWorkspaceById(id) && !getWorkspaceLifecycle(id)) return id;
    }
    throw new HostEnginePortError("Couldn't find a free workspace id.");
  }

  async fetchBase(repositoryId: string, baseBranch: string | undefined, access: BaseAccess, authorized: () => boolean, until: number): Promise<void> {
    const root = this.repositories.recordedRoot(repositoryId);
    if (root) await fetchBase(root, baseBranch, access, () => authorized() && this.repositories.recordedRoot(repositoryId) === root, until);
  }

  async fetchContinued(repositoryId: string, continues: RemoteContinuedBranch, project: string, access: BaseAccess, authorized: () => boolean, until: number): Promise<string | null> {
    const root = this.repositories.recordedRoot(repositoryId);
    return root ? fetchContinued(root, continues, project, access, () => authorized() && this.repositories.recordedRoot(repositoryId) === root, until) : null;
  }

  /** Creates exactly the reserved native id, so the engine's create journal for
   * that id is the record of how far this operation got. */
  async createWorkspace(input: {
    operationId: string; workspaceId: string; nativeWorkspaceId: string; repositoryId: string;
    baseBranch?: string; prompt?: string; agentId?: string; seen?: SeenWorkspaces; uniqueBranch?: true; continues?: ContinuedHere;
  }) {
    if (input.agentId !== undefined && input.agentId !== FIXTURE_AGENT && !(this.sessions && isHostSessionProvider(input.agentId)))
      throw new HostEnginePortError("This host runs the fixture agent only.");
    const repoRoot = this.repositories.root(input.repositoryId);
    if (!repoRoot) throw new HostEnginePortError("That repository isn't approved on this host.");
    const shown = this.shown(repoRoot, input.repositoryId, input.seen);
    const start = shown && input.baseBranch ? await branchStart(repoRoot, shown, input.baseBranch) : input.baseBranch;
    if (start === null) throw new HostEnginePortError("That branch isn't here.");
    const baseBranch = start && await baseStart(repoRoot, start);
    const { continues } = input;
    const created = await createWorkspace({
      repoRoot,
      repoSlug: hostRepositorySlug(input.repositoryId),
      kind: "code",
      placement: "local",
      automation: "off",
      // A compatibility marker the checkout proof requires of every host-made
      // workspace, whichever agent its chats run: each chat names its own.
      agentId: FIXTURE_AGENT,
      preparedId: input.nativeWorkspaceId,
      hostOperation: { operationId: input.operationId, workspaceId: input.workspaceId },
      ...(baseBranch ? { baseBranch } : {}),
      ...(continues && { continues: { remote: continues.remote, branch: continues.branch, target: continues.target,
        ...(continues.pullRequest && { pullRequest: { number: continues.pullRequest, url: `https://github.com/${continues.project}/pull/${continues.pullRequest}` } }) } }),
      ...(input.prompt ? { prompt: input.prompt } : {}),
      ...(input.uniqueBranch && { uniqueBranch: true }),
    });
    this.pinWorktree(created.workspaceId, input.repositoryId);
    const branch = getWorkspaceById(created.workspaceId)?.branch;
    if (branch) this.repositories.refs.record(input, "branch", branch);
    return { nativeWorkspaceId: created.workspaceId };
  }

  async createFromBranch(reservation: HostCreationReservation, input: { branch: string; expectedTarget: string }, authorize: () => boolean, seen?: () => SeenWorkspaces) {
    const { repositoryId, nativeWorkspaceId } = reservation;
    const root = this.repositories.root(repositoryId);
    if (!root) throw new HostEnginePortError("Repository unavailable.");
    return withWorkspaceGitMutation(root, async () => {
      const ref = "refs/heads/" + input.branch;
      await runGitRead(root, ["check-ref-format", ref]);
      const common = seen && await sharedGitDir(root);
      const start = seen ? await branchStart(root, this.shown(root, repositoryId, seen())!, input.branch) : ref;
      if (!start) throw new HostEnginePortError("Branch unavailable.");
      const current = watchFiles([ref, start, "packed-refs"].map(file => path.join(root, ".git", file)));
      if (start !== ref && (await runGitRead(root, ["rev-parse", "--verify", start])).stdout.trim() !== input.expectedTarget)
        throw new HostEnginePortError("Branch unavailable.");
      const check = () => {
        if (!authorize() || (seen && start === ref && !this.branchesOf(common!, repositoryId, seen()).has(input.branch)) ||
            root !== this.repositories.recordedRoot(repositoryId) || !current())
          throw new HostEnginePortError("Branch or access changed.");
      };
      const { stdout } = await runGitRead(root, ["for-each-ref", "--format=%(refname)%00%(objectname)%00%(symref)%00%(worktreepath)", ref]);
      if (stdout !== ref + "\0" + input.expectedTarget + "\0\0\n") throw new HostEnginePortError("Branch unavailable.");
      await createHostWorkspaceFromBranch(root, hostRepositorySlug(repositoryId), input.branch,
        { ...reservation, expectedTarget: input.expectedTarget, agentId: FIXTURE_AGENT, check });
      this.pinWorktree(nativeWorkspaceId, repositoryId);
      return { nativeWorkspaceId };
    });
  }

  /** Somebody's own choice, as in this computer's app: nothing that Zeros does by itself is in its way. */
  setWorkspaceStatus(native: string, status: LocalWorkspaceStatus) {
    if (!getWorkspaceById(native)) return false;
    updateWorkspace(native, { status });
    return true;
  }

  renameWorkspace(native: string, title: string) {
    if (!getWorkspaceById(native)) return false;
    updateWorkspace(native, { title });
    refreshWorktreeSeed(native);
    return true;
  }

  renameChat(native: string, chatId: string, title: string) {
    const ws = getWorkspaceById(native), renamed = ws && renameChat(chatId, ws.path, title);
    if (renamed?.titled) refreshWorktreeSeed(renamed.titled);
    return !!renamed;
  }

  async createChild(native: string, input: { chatId: string; parentChatId: string; title?: string }, authorize: () => boolean) {
    const ws = getWorkspaceById(native);
    if (!ws) return null;
    return createHostChild(ws.path, input, authorize, this.now());
  }

  async workspaceCreation(reservation: HostCreationReservation): Promise<HostCreationState> {
    if (getWorkspaceLifecycle(reservation.nativeWorkspaceId)) return "incomplete";
    const ws = getWorkspaceById(reservation.nativeWorkspaceId);
    if (!ws) return "absent";
    // Anything that stops the proof (a moved repository, a linked folder)
    // leaves the create unproven rather than failing reconciliation.
    const owned = await this.ownCreation(ws, reservation).catch(() => false);
    return owned ? "complete" : "unverified";
  }

  /**
   * Proof that `ws` is the workspace this reservation's create made: the
   * operation marker written with the row names this reservation, and the
   * checkout is the approved repository's managed checkout (`ownedCheckout`).
   * Anything missing, replaced or unreadable is not proof.
   */
  private async ownCreation(
    ws: { id: string; repoRoot: string; path: string; agentId: string | null; placement?: string; organizationId?: string | null },
    reservation: HostCreationReservation,
  ): Promise<boolean> {
    if (ws.id !== reservation.nativeWorkspaceId) return false;
    if (!sameOperation(getWorkspaceMeta(ws.id, HOST_OPERATION_META_KEY), reservation)) return false;
    return (await this.ownedCheckout(ws.id, reservation.repositoryId)) !== null;
  }

  /**
   * Proof that a workspace's checkout is, right now, the managed worktree the
   * host made from the approved repository `repositoryId` (the identity the
   * binding recorded, never one read from the workspace row): the row came
   * from that repository's recorded checkout, its folder is a real directory
   * inside the profile at its recorded path (no link on it or anywhere on the
   * way), and Git still names it this row's worktree. The proof carries the
   * folder's identity, so `stillOwned` can check it again without awaiting.
   */
  private async ownedCheckout(nativeWorkspaceId: string, repositoryId: string, repair = false): Promise<CheckoutProof | null> {
    try {
      if (!await this.reconcileBranch(nativeWorkspaceId, repositoryId)) return null;
      const proof = this.checkoutShape(nativeWorkspaceId, repositoryId);
      if (!proof || (proof.rebasingFrom && !repair)) return null;
      const previous = getWorkspaceById(nativeWorkspaceId)?.branch;
      if (!previous) return null;
      if (proof.branch && proof.branch !== previous) {
        const branch = proof.branch;
        return await withWorkspaceGitMutation(proof.path, async () => {
          if (!this.stillOwned(proof) || !await workspaceOwnsManagedCheckout(nativeWorkspaceId, branch)) return null;
          const workspaceId = hostWorkspaceId(nativeWorkspaceId);
          const after = await observeBranches(proof.path, registrationDigest(proof), branch).catch(() => null);
          const change = after && await branchChange(nativeWorkspaceId, proof.path, previous, after).catch(() => null);
          if (!this.stillOwned(proof) || getWorkspaceMeta(nativeWorkspaceId, BRANCH_INTENT)) return null;
          const current = getWorkspaceById(nativeWorkspaceId)?.branch;
          if (current === branch) return proof;
          if (current !== previous) return null;
          updateWorkspace(nativeWorkspaceId, { branch, prNumber: null, prState: null, prUrl: null });
          rememberBranches(nativeWorkspaceId, after);
          if (workspaceId && change) this.repositories.refs.observe({ workspaceId, repositoryId }, branch, change === "rename" ? previous : undefined);
          return proof;
        });
      }
      const detached = proof.rebasingFrom ? { rebasingFrom: proof.rebasingFrom } : proof.detached ? { detached: true as const } : undefined;
      if (!(await workspaceOwnsManagedCheckout(nativeWorkspaceId, detached))) return null;
      // Git's answer took time: the folder it vouched for must still be the one proven.
      return this.stillOwned(proof) ? proof : null;
    } catch {
      return null;
    }
  }

  private pinWorktree(id: string, repositoryId: string) {
    const proof = this.shapeUnder(id, repositoryId, this.repositories.recordedRoot(repositoryId));
    if (!proof) throw new HostEnginePortError("Registration unavailable.");
    setWorkspaceMeta(id, WORKTREE_LINK, proof.link);
  }

  async scriptCheckout(native: string, repository: string, start: boolean) {
    const proof = start ? await this.programCheckout(native, repository) : await this.ownedCheckout(native, repository, true);
    return proof && { cwd: proof.path, current: () => this.sameWorktree(proof) };
  }

  private async programCheckout(id: string, repositoryId: string) {
    const proof = await this.ownedCheckout(id, repositoryId, true);
    if (!proof) return null;
    const branch = getWorkspaceById(id)?.branch;
    if (!branch) return null;
    const observed = await observeBranches(proof.path, registrationDigest(proof), branch).catch(() => null);
    if (!this.stillInPlace(proof)) return null;
    if (!getWorkspaceMeta(id, WORKTREE_LINK)) setWorkspaceMeta(id, WORKTREE_LINK, proof.link);
    rememberBranches(id, observed);
    return proof;
  }

  /** The synchronous half of the proof: row, fully verified repository (which can run Git) and the folder's identity. */
  private checkoutShape(nativeWorkspaceId: string, repositoryId: string): CheckoutProof | null {
    return this.shapeUnder(nativeWorkspaceId, repositoryId, this.repositories.root(repositoryId));
  }

  /** Row, recorded repository root and the folder's identity, read without running Git. */
  private shapeUnder(nativeWorkspaceId: string, repositoryId: string, root: string | null, registrationOnly = false): CheckoutProof | null {
    const ws = getWorkspaceById(nativeWorkspaceId);
    if (!ws) return null;
    if (!root || !hostWorkspacesRoot() || ws.repoRoot !== root) return null;
    if (ws.agentId !== FIXTURE_AGENT || (ws.placement ?? "local") !== "local" || (ws.organizationId ?? null) !== null)
      return null;
    if (!path.isAbsolute(ws.path) || path.dirname(ws.path) === ws.path) return null;
    assertHostWorkspacePath(ws.path);
    // The checkout itself, not only its parents, must be a real folder at its
    // recorded path: a link there could resolve into another managed checkout
    // that Git would still accept as this workspace's worktree.
    const identity = directoryIdentity(ws.path);
    if (!identity) return null;
    if (realpathSync(ws.path) !== path.resolve(ws.path)) return null;
    const managed = managedGitIdentity(ws.path, root, ws.branch, registrationOnly);
    if (!managed) return null;
    // Another worktree of the same repository can be registered at the old path. Device numbers can change on remount.
    const link = JSON.stringify([identity.ino, managed.admin, managed.adminInode]);
    const pinned = getWorkspaceMeta(nativeWorkspaceId, WORKTREE_LINK);
    if (pinned && pinned !== link) return null;
    return { nativeWorkspaceId, repositoryId, path: ws.path, ...identity, ...managed, link };
  }

  /**
   * The proven folder is still at its path, under the same row and approved
   * repository, with the same managed Git identity (its `.git` link file and
   * the worktree's administrative directory) that Git vouched for. Never awaits.
   */
  private stillOwned(proof: CheckoutProof): boolean {
    try {
      return sameCheckout(proof, this.checkoutShape(proof.nativeWorkspaceId, proof.repositoryId));
    } catch {
      return false;
    }
  }

  /**
   * `stillOwned` without running Git: the repository is checked against its
   * recorded folder and Git directory identity instead of being verified
   * again. Only for the final check, after every slower verification.
   */
  private stillInPlace(proof: CheckoutProof): boolean {
    try {
      return sameCheckout(proof, this.shapeUnder(proof.nativeWorkspaceId, proof.repositoryId, this.repositories.recordedRoot(proof.repositoryId)));
    } catch {
      return false;
    }
  }

  // HEAD belongs to the work a program can change. The folder and both sides of its Git registration must survive.
  private sameWorktree(proof: CheckoutProof) {
    try {
      const root = this.repositories.recordedRoot(proof.repositoryId);
      const current = this.shapeUnder(proof.nativeWorkspaceId, proof.repositoryId, root, true);
      return !!current && current.path === proof.path && current.dev === proof.dev && current.ino === proof.ino &&
        current.registration === proof.registration;
    } catch {
      return false;
    }
  }

  /**
   * Host administration only, by the profile's owner. Removes a retired
   * workspace's checkout through the engine's own delete path once the folder is
   * proven to be the managed checkout of that repository, with no link on the way.
   * Uncommitted or untracked work, and branch commits no other branch, tag or
   * remote-tracking ref contains, stay unless the owner chose otherwise.
   * On a running host, a checkout operation admitted before the retirement
   * finishes first: both hold this checkout's Git mutation lock.
   */
  async removeRetiredCheckout(nativeWorkspaceId: string, repositoryId: string,
    options: { deleteBranch: boolean; discardChanges: boolean }, begin: () => boolean): Promise<RetiredCheckoutRemoval> {
    const ws = getWorkspaceById(nativeWorkspaceId);
    if (!ws) return { state: "absent" };
    return withWorkspaceGitMutation(ws.path, () => this.removeRetired(nativeWorkspaceId, repositoryId, ws, options, begin), { scope: "worktree" });
  }

  private async removeRetired(nativeWorkspaceId: string, repositoryId: string, ws: NonNullable<ReturnType<typeof getWorkspaceById>>,
    options: { deleteBranch: boolean; discardChanges: boolean }, begin: () => boolean): Promise<RetiredCheckoutRemoval> {
    const unproven = { state: "unproven" } as const;
    let started = false;
    try {
      if (getWorkspaceMeta(nativeWorkspaceId, BRANCH_INTENT)) return unproven;
      const root = this.repositories.administeredRoot(repositoryId);
      if (!root || !hostWorkspacesRoot() || ws.repoRoot !== root) return unproven;
      const missing = !lstatSync(ws.path, { throwIfNoEntry: false });
      let proof: CheckoutProof | null = null;
      if (missing) {
        // Nothing on disk to prove. The folder's parent must still be a real
        // folder inside the profile, so an unmounted volume is never read as removed.
        assertHostWorkspacePath(ws.path);
        const parent = path.dirname(ws.path);
        if (!lstatSync(parent, { throwIfNoEntry: false })?.isDirectory() || realpathSync(parent) !== parent) return unproven;
        // An archived one: what nobody committed is only in its snapshot, which goes with it.
        if (!options.discardChanges && ws.archiveSnapshot && (await runGitRead(root, ["rev-parse", ws.archiveSnapshot + "^{tree}", (ws.archivedHead ?? "") + "^{tree}"])
          .then(({ stdout }) => new Set(stdout.trim().split("\n")).size, () => 2)) !== 1) return { state: "dirty" };
      } else {
        proof = this.shapeUnder(nativeWorkspaceId, repositoryId, root);
        if (!proof || !(await workspaceOwnsManagedCheckout(nativeWorkspaceId))) return unproven;
        const status = await runGitRead(ws.path, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], { timeoutMs: 30_000 });
        if (!options.discardChanges && (status.stdout || (await unseenSubmodules(ws.path)).length ||
          (await submodulesWithOwnCommits(ws.path, () => allChangesFloor(ws))).length)) return { state: "dirty" };
      }
      const branchRef = () => runGitRead(root, ["for-each-ref", "--format=%(refname)", "refs/heads/" + ws.branch], { timeoutMs: 15_000 })
        .then(found => found.stdout.trim() === "refs/heads/" + ws.branch);
      if (options.deleteBranch && await branchRef()) {
        const unique = await runGitRead(root, ["rev-list", "--max-count=1", "refs/heads/" + ws.branch, "--not",
          "--exclude=" + ws.branch, "--branches", "--tags", "--remotes"], { timeoutMs: 30_000 });
        if (unique.stdout.trim()) return { state: "unmerged" };
      }
      if (proof && !sameCheckout(proof, this.shapeUnder(nativeWorkspaceId, repositoryId, root))) return unproven;
      if (getWorkspaceById(nativeWorkspaceId)?.path !== ws.path || !begin()) return unproven;
      started = true;
      await deleteWorkspace({ workspaceId: nativeWorkspaceId, includeBranch: options.deleteBranch });
      const settled = await settleBackgroundRemovals();
      await this.spaces?.forget(nativeWorkspaceId);
      if (!settled || getWorkspaceById(nativeWorkspaceId) || lstatSync(ws.path, { throwIfNoEntry: false })) return { state: "incomplete" };
      return { state: "removed", branchRemoved: options.deleteBranch && !(await branchRef()) };
    } catch {
      return started ? { state: "incomplete" } : unproven;
    }
  }

  /**
   * Host administration only, by the profile's owner: deletes checkouts an
   * interrupted removal already moved aside. A host never reclaims them on
   * start. A pending lifecycle journal keeps its staged folder for recovery,
   * and a workspace the engine still records keeps whatever it staged, as a
   * running host may be using it.
   */
  async reclaimStagedCheckouts(): Promise<boolean> {
    const root = hostWorkspacesRoot();
    if (!root) return false;
    try {
      const protectedWorktreePaths = [...listWorkspaceLifecycles()
        .flatMap(journal => [journal.sourcePath, journal.targetPath]).filter((entry): entry is string => !!entry),
      ...listWorkspaces().filter(row => row.archivedAt == null).map(row => row.path)];
      await pruneStaleHeavyDirTrash({ root, managedRoots: [root], protectedWorktreePaths, exclusive: true });
      return await settleBackgroundRemovals();
    } catch {
      return false;
    }
  }

  /** Ends what a finished turn left open for somebody who may no longer run it. */
  recheckAgents(): void { this.sessions?.recheck(); }

  /** Ends what agents of this workspace's chats keep open between turns. */
  async endAgentsIn(nativeWorkspaceId: string): Promise<void> {
    await this.sessions?.endIn(nativeWorkspaceId);
  }

  /** The devices whose shells run in this workspace's checkout. */
  terminalControllers(nativeWorkspaceId: string): string[] {
    const ws = getWorkspaceById(nativeWorkspaceId);
    return ws ? this.terminals.controllersIn(ws.path) : [];
  }

  /** A shell the host started in this workspace's checkout has not exited yet. */
  terminalsIn(nativeWorkspaceId: string, outsideOnly = false): boolean {
    const ws = getWorkspaceById(nativeWorkspaceId);
    return !!ws && !!this.terminals.usesDirectory(ws.path, outsideOnly);
  }

  /** Approved, not retired, and still the recorded checkout (folder and Git directory identity). */
  preparationOffered(): boolean {
    return this.repositories.preparations.folder() !== null;
  }

  prepareRepository(request: PrepareRepositoryRequest) {
    return this.repositories.preparations.prepare(request);
  }

  cancelPreparation(controllerId: string, operationId: string): boolean {
    return this.repositories.preparations.cancel(controllerId, operationId);
  }

  stopPreparations(): void {
    this.repositories.preparations.stop();
  }

  recoverPreparations(): void {
    this.repositories.preparations.recover();
  }

  repositoryName(repositoryId: string): string | null {
    const root = this.repositories.recordedRoot(repositoryId);
    return root && path.basename(root);
  }

  repositoryApproved(repositoryId: string): boolean {
    return this.repositories.isActive(repositoryId);
  }

  // Never retry a switch. Reconcile the row only after independently proving
  // the same registration and either end of the intended transition.
  private async reconcileBranch(id: string, repositoryId?: string) {
    const pending = getWorkspaceMeta(id, BRANCH_INTENT);
    if (!pending) return true;
    const row = getWorkspaceById(id);
    if (!row) return false;
    return withWorkspaceGitMutation(row.path, async () => {
      if (getWorkspaceMeta(id, BRANCH_INTENT) !== pending) return !getWorkspaceMeta(id, BRANCH_INTENT);
      const intent = JSON.parse(pending);
      if (repositoryId && repositoryId !== intent.repositoryId) return false;
      const proof = this.checkoutShape(id, intent.repositoryId);
      if (!proof || registrationDigest(proof) !== intent.registration) return false;
      const head = smallFile(path.join(proof.admin, "HEAD"))?.text.trim();
      if (intent.detached && proof.detached && head === intent.expectedHead && row.branch === intent.from &&
          await workspaceOwnsManagedCheckout(id, { detached: true }) && this.stillOwned(proof)) {
        setWorkspaceMeta(id, BRANCH_INTENT, "");
        return true;
      }
      const switched = head === "ref: refs/heads/" + intent.name;
      const name = switched ? intent.name : intent.from;
      if (head !== "ref: refs/heads/" + name || (row.branch !== intent.from && row.branch !== name)) return false;
      if (!await workspaceOwnsManagedCheckout(id, name)) return false;
      const hash = await runGitRead(proof.path, ["rev-parse", "--verify", "HEAD"], { timeoutMs: 15_000 });
      if (hash.stdout.trim() !== (switched ? intent.expectedTarget : intent.expectedHead) ||
          !this.stillOwned(proof) || getWorkspaceMeta(id, BRANCH_INTENT) !== pending ||
          getWorkspaceById(id)?.branch !== row.branch) return false;
      if (switched && row.branch !== name) updateWorkspace(id, { branch: name, prNumber: null, prState: null, prUrl: null });
      setWorkspaceMeta(id, BRANCH_INTENT, "");
      return true;
    });
  }

  async getWorkspace(nativeWorkspaceId: string, repositoryId?: string): Promise<HostWorkspaceView | null> {
    if (!await this.reconcileBranch(nativeWorkspaceId, repositoryId)) return null;
    if (repositoryId) {
      const shape = this.shapeUnder(nativeWorkspaceId, repositoryId, this.repositories.recordedRoot(repositoryId));
      if (shape && (shape.detached || (shape.branch && shape.branch !== getWorkspaceById(nativeWorkspaceId)?.branch))) {
        const proof = await this.ownedCheckout(nativeWorkspaceId, repositoryId, true);
        const row = getWorkspaceById(nativeWorkspaceId);
        if (!proof || !row) return null;
        if (proof.detached) return { branch: "", title: row.title ?? null, status: row.status };
      }
    }
    const ws = getWorkspaceById(nativeWorkspaceId);
    return ws ? { branch: ws.branch, title: ws.title ?? null, status: ws.status } : null;
  }

  async chatWorkspace(chatId: string): Promise<string | null> {
    const chat = getChat(chatId);
    if (!chat?.folder) return null;
    return getWorkspaceByPath(chat.folder)?.id ?? null;
  }

  async listChats(nativeWorkspaceId: string, order?: "updated" | "created"): Promise<HostChatView[]> {
    const ws = getWorkspaceById(nativeWorkspaceId);
    if (!ws) return [];
    return listChatsForFolder(ws.path, order).map(chatView);
  }

  async upsertChatIfOwnedOrAbsent(
    nativeWorkspaceId: string,
    chat: { chatId: string; title?: string; agentId?: string; choice?: HostPromptChoice },
  ): Promise<HostChatClaim> {
    const ws = getWorkspaceById(nativeWorkspaceId);
    if (!ws) throw new HostEnginePortError("Workspace not found.");
    if (this.sessions) return this.upsertSessionChat(ws.path, chat);
    if (this.textTurns === null) throw new HostEnginePortError("No provider configured.");
    const agentId = this.textTurns?.agentId ?? FIXTURE_AGENT;
    if (chat.agentId !== undefined && chat.agentId !== agentId)
      throw new HostEnginePortError(this.textTurns ? "The host selected a different agent." : "This host runs the fixture agent only.");
    return this.saveChat(ws.path, chat, () => agentId, this.textTurns ? agentId : "Fixture");
  }

  /**
   * A chat of the providers' own sessions: a new one names its provider, and
   * a saved one keeps the agent it was created with. Whether the provider can
   * run now is checked when a turn starts.
   */
  private upsertSessionChat(folder: string, chat: { chatId: string; title?: string; agentId?: string; choice?: HostPromptChoice }): HostChatClaim {
    if (chat.agentId !== undefined && !isHostSessionProvider(chat.agentId))
      throw new HostEnginePortError("This host doesn't run that agent.");
    return this.saveChat(folder, chat, existing => {
      const agentId = existing?.agentId ?? chat.agentId;
      if (!agentId) throw new HostEnginePortError("Choose an agent for this chat.");
      if (chat.agentId !== undefined && chat.agentId !== agentId) throw new HostEnginePortError("The chat belongs to another agent.");
      return agentId;
    });
  }

  private saveChat(
    folder: string, chat: { chatId: string; title?: string; choice?: HostPromptChoice }, agentFor: (existing: ChatRow | null) => string, agentName?: string,
  ): HostChatClaim {
    const now = this.now();
    // One immediate transaction reads the stored row, decides, and writes. The
    // host builds the whole row: nothing a controller sends picks the folder,
    // extra directories, provider binding or permission posture.
    const claim = upsertChatIfOwnedOrAbsent(chat.chatId, folder, (existing): ChatRow => {
      const agentId = agentFor(existing);
      if (existing && existing.agentId !== agentId) throw new HostEnginePortError("The chat belongs to another agent.");
      return {
        id: chat.chatId,
        folder,
        agentId,
        agentName: agentName ?? existing?.agentName ?? agentId,
        // The mode and model the host saved for the chat stay: a rename doesn't change them.
        ...(existing ? { model: existing.model, effort: existing.effort, fast: existing.fast, speed: existing.speed } : chatModel(chat.choice ?? { modelId: null })),
        permissionMode: existing?.permissionMode ?? "default",
        lastModeId: existing ? existing.lastModeId : chat.choice?.modeId ?? null,
        prePlanModeId: existing?.prePlanModeId ?? null,
        additionalDirectories: [],
        title: chat.title ?? existing?.title ?? "",
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        // The binding the host's own sessions wrote stays: a rename doesn't end the chat's provider session.
        sessionId: existing?.sessionId ?? null,
        providerBinding: existing?.providerBinding ?? null,
        providerMetadata: existing?.providerMetadata ?? null,
        pinned: existing?.pinned ?? false,
        archived: false,
        sourceChatId: null,
        kind: null,
      };
    });
    return claim.status === "saved" ? { status: "saved", chat: chatView(claim.chat) } : { status: claim.status };
  }

  private async agentRows(agents: HostAgentInventory, params: { refresh?: boolean; models?: boolean; speeds?: true; coming?: true },
    { free, last }: NonNullable<Parameters<NonNullable<HostEnginePort["listAgents"]>>[1]> = { free: false, last: () => null }): Promise<RemoteAgentsList> {
    const list = await agents.list(params);
    const sessions = this.sessions;
    const rows = await Promise.all(list.agents.map(async row => {
      if (!sessions || !isHostSessionProvider(row.provider)) {
        return row.allowed ? { ...row, allowed: false, unavailable: [...row.unavailable, "not-allowed" as const] } : row;
      }
      const modes = hostModes(row.provider, free), startModeId = firstMode(row.provider, free, last(row.provider));
      const coming = params.coming && await this.installs?.coming(row);
      const listed = params.models ? await sessions.models(row.provider, versionFor(row, !!coming)) : null;
      const models = params.speeds ? listed : listed?.map(({ speeds: _, ...model }) => model);
      return { ...row, ...(modes.length ? { permissionModes: modes.map(({ id, name }) => ({ id, name })) } : {}), ...(startModeId !== null && { startModeId }), ...(models ? { models } : {}), ...(coming && { coming }) };
    }));
    return { ...list, agents: rows };
  }

  /** The provider of a chat of the providers' own sessions in this workspace; null for another agent's chat. */
  private async sessionChatProvider(nativeWorkspaceId: string, chatId: string) {
    if ((await this.chatWorkspace(chatId)) !== nativeWorkspaceId) throw new HostEnginePortError("That chat belongs to another workspace.");
    const provider = getChat(chatId)?.agentId;
    return isHostSessionProvider(provider) ? provider : null;
  }

  get requiresCommandAccess() { return this.sessions !== null; }

  promptScopeAllowed(scope: Parameters<HostTextTurns["allows"]>[0]) {
    return this.textTurns?.allows(scope) ?? true;
  }

  async agentAvailable(chatId: string, named?: string, now = false): Promise<boolean> {
    const provider = named ?? this.chatProvider(chatId);
    if (!this.sessions) return this.textTurns !== null && provider === (this.textTurns?.agentId ?? FIXTURE_AGENT);
    if (!this.agents || !isHostSessionProvider(provider)) return false;
    await this.agents.list({ forLaunch: true });
    if (this.agents.runtime(provider)) return true;
    // A look that failed counts for minutes. What was in its way, as a full disk, may be over.
    await this.agents.list({ refresh: true });
    if (this.agents.runtime(provider)) return true;
    if (now || !await this.comes(provider)) return false;
    this.installs?.wanted(provider);
    return true;
  }

  /** Whether Zeros brings its program once a message waits for it. */
  private async comes(provider: HostSessionProvider): Promise<boolean> {
    const { coming } = await this.agentState(provider);
    return !!coming && coming.failed !== "not-started";
  }

  private async agentState(provider: HostSessionProvider) {
    const row = (await this.agents?.list())?.agents.find(agent => agent.provider === provider);
    return { row, coming: row && await this.installs?.coming(row) };
  }

  /** For an agent that can't start now, so a choice from the list of its models is taken as that list was made. */
  private async modelVersion(provider: HostSessionProvider) {
    if (this.agents?.runtime(provider)) return undefined;
    const { row, coming } = await this.agentState(provider);
    return row && versionFor(row, !!coming);
  }

  watchAgents(changed: () => void): void { if (this.agents) this.agents.changed = changed; }

  agentLacking(chatId: string): boolean {
    const provider = this.chatProvider(chatId);
    if (!this.sessions || !this.agents || !isHostSessionProvider(provider) || this.agents.runtime(provider)) return false;
    const row = this.agents.lacking(provider);
    if (row) void this.installs?.bring(row).catch(() => undefined);
    return !!row;
  }

  async modelThere(provider: string, modelId: string, effort?: string): Promise<string | null> {
    const models = this.sessions && isHostSessionProvider(provider) ? await this.sessions.models(provider, await this.modelVersion(provider)) : null;
    if (!models) return effort ? null : modelId;
    const own = agentModelThere(modelId, models.map(({ id }) => id));
    return !effort || models.find(({ id }) => id === own)?.efforts?.includes(effort) ? own : null;
  }

  chatProvider(chatId: string) {
    return getChat(chatId)?.agentId ?? null;
  }

  chatChoice(chatId: string) {
    return hostChatChoices.get(chatId);
  }

  runningMode(chatId: string) {
    return this.sessions?.runningMode(chatId) ?? null;
  }

  async steerTurn(chatId: string, turnId: string, prompt: string, authorize: () => boolean) {
    return this.sessions ? this.sessions.steer(chatId, turnId, prompt, authorize) : "queued" as const;
  }

  relaySlow(slow: boolean, share?: import("./chat-slots").ChatShare): void { this.sessions?.relaySlow(slow, share); }

  viewsChanged(): void {
    this.sessions?.viewsChanged();
  }

  async startTurn(input: Parameters<HostEnginePort["startTurn"]>[0]): Promise<boolean> {
    if (this.sessions) return this.startSessionTurn(this.sessions, input);
    if (this.textTurns === null) return false;
    if ((await this.chatWorkspace(input.chatId)) !== input.nativeWorkspaceId)
      throw new HostEnginePortError("That chat belongs to another workspace.");
    if (getChat(input.chatId)?.agentId !== (this.textTurns?.agentId ?? FIXTURE_AGENT))
      throw new HostEnginePortError("The chat belongs to another agent.");
    if (this.textTurns) {
      const execute = this.isolatedCommand;
      const repo = input.scope?.repositoryId;
      if (!execute || !repo) return this.textTurns.start(input);
      return this.textTurns.start({
        ...input,
        command: async (script, signal, current) => {
          const proof = await this.programCheckout(input.nativeWorkspaceId, repo);
          if (!proof || !current()) throw new HostEnginePortError("Command unavailable.");
          return execute(proof.path, script, signal, () => this.sameWorktree(proof) && current());
        },
      });
    }
    // Nothing is awaited between this check and the start.
    if (!input.authorize() || input.dispatch?.() === false) return false;
    this.provider.start({ sessionId: input.chatId, turnId: input.turnId, prompt: input.prompt });
    return true;
  }

  /**
   * A turn of the chat's provider, in the workspace's managed checkout. It
   * starts and continues only while its owner holds Run agent, Read, Edit and
   * Terminal and the checkout stays the one proven: with native tools, an
   * answered prompt runs anything the host account can.
   */
  private async startSessionTurn(sessions: HostAgentSessions, input: Parameters<HostEnginePort["startTurn"]>[0]): Promise<boolean> {
    if ((await this.chatWorkspace(input.chatId)) !== input.nativeWorkspaceId)
      throw new HostEnginePortError("That chat belongs to another workspace.");
    const provider = getChat(input.chatId)?.agentId;
    // A chat an earlier fixture host saved stays readable; nothing runs it here.
    if (!isHostSessionProvider(provider)) return false;
    const repositoryId = input.scope?.repositoryId;
    if (!repositoryId || !input.mayRunCommand) return false;
    const proof = await this.programCheckout(input.nativeWorkspaceId, repositoryId);
    if (!proof) return false;
    const mayRunCommand = input.mayRunCommand;
    const authorize = () => input.authorize() && mayRunCommand() && this.sameWorktree(proof);
    const gitAuthor = await missingGitAuthor(proof.path, input.gitAuthor);
    // A cache miss probes installed providers before the session starts.
    if (!authorize()) return false;
    try { await this.agents?.list({ forLaunch: true }); } catch { return false; }
    return sessions.start({
      chatId: input.chatId, turnId: input.turnId, provider, cwd: proof.path, nativeWorkspaceId: input.nativeWorkspaceId,
      prompt: input.prompt, sender: input.sender, gitActor: input.gitActor, gitAuthor, choice: input.choice, exactModel: input.exactModel, controllerId: input.scope?.controllerId,
      streamView: input.streamView, authorize, dispatch: input.dispatch, room: input.room, mayActFreely: input.mayActFreely, approvals: input.approvals, said: input.said,
    });
  }

  async cancelTurn(input: { nativeWorkspaceId: string; chatId: string; turnId: string }): Promise<{ cancelled: boolean }> {
    if ((await this.chatWorkspace(input.chatId)) !== input.nativeWorkspaceId) return { cancelled: false };
    if (this.sessions) return { cancelled: this.sessions.cancel(input.chatId, input.turnId) };
    if (this.textTurns) return { cancelled: this.textTurns.cancel(input.chatId, input.turnId) };
    return { cancelled: this.provider.cancel(input.chatId, input.turnId) };
  }

  updateBlockers() {
    return {
      terminals: this.terminals.updateCount,
      agents: (this.sessions?.updateCount ?? 0) + (this.textTurns?.updateCount ?? 0),
      signIns: this.signIns?.updateCount ?? 0,
      installations: this.installs?.updateCount ?? 0,
    };
  }

  busyForUpdate(): boolean {
    return !!this.terminals.activeForUpdate || !!this.spaces?.active || !!this.signIns?.activeForUpdate || !!this.installs?.activeForUpdate ||
      !!this.sessions?.activeForUpdate || !!this.textTurns?.activeForUpdate;
  }

  async leftRunning(): Promise<boolean> { return await this.sessions?.leftRunning() ?? false; }
  async leftSomething(): Promise<boolean> { return await this.sessions?.leftSomething() ?? false; }

  async keepCheckouts(): Promise<void> {
    const made = listWorkspaces().filter(row => row.archivedAt == null);
    for (const id of this.repositories.approvedIds()) {
      const root = this.repositories.recordedRoot(id);
      // One that Git can't answer for now is tried again at the next start.
      if (root) await keepWorktrees(root, made.filter(row => row.repoRoot === root).map(row => row.path)).catch(() => undefined);
    }
  }

  async stopTurns(): Promise<void> {
    await Promise.all([this.textTurns?.stop(), this.sessions?.stop(), this.terminals.stop(), this.signIns?.stop(), this.installs?.stop(), this.spaces?.stop()]);
  }

  async stopSpaces(): Promise<void> { await this.spaces?.stop(); }

  /**
   * Opens a terminal running `provider`'s own login (`HostSignIns`) for a
   * controller that may run agents and use terminals in this workspace's
   * repository, while that holds and the checkout is still the one the host
   * made. Null when the provider can't be signed in to here now.
   */
  async signIn(native: string, repository: string, scope: HostTerminalScope,
    request: { provider: HostSignInProvider; cols: number; rows: number }, authorized: () => boolean) {
    const signIns = this.signIns;
    if (!signIns) return null;
    const proof = await this.ownedCheckout(native, repository);
    if (!proof || !authorized()) return null;
    return signIns.open(scope, request.provider, { cols: request.cols, rows: request.rows }, () => this.stillInPlace(proof) && authorized());
  }

  /** For a sign-in terminal this host issued, settles once it has ended; otherwise null. */
  signInEnded(terminalId: string): Promise<void> | null {
    return this.signIns?.ended(terminalId) ?? null;
  }

  /** As `signIn`, for a link and code with no terminal (`HostSignIns.openLink`). */
  async signInLink(native: string, repository: string, scope: HostTerminalScope, provider: HostLinkSignInProvider,
    authorized: () => boolean) {
    const signIns = this.signIns;
    if (!signIns) return null;
    const proof = await this.ownedCheckout(native, repository);
    if (!proof || !authorized()) return null;
    return signIns.openLink(scope, provider, () => this.stillInPlace(proof) && authorized());
  }

  signInLinkState(scope: HostTerminalScope, signInId: string): RemoteAgentSignInState {
    return this.signIns?.linkState(scope, signInId) ?? { state: "ended", outcome: null };
  }

  cancelSignInLink(scope: HostTerminalScope, signInId: string): boolean {
    return this.signIns?.cancelLink(scope, signInId) ?? false;
  }

  /** Folders whose executables a session's PATH never includes: the profile and every repository, retired ones too. */
  private privateRoots(): readonly string[] {
    const profile = this.repositories.profileRoot;
    try {
      return [profile, ...this.repositories.list().map(row => row.root)];
    } catch {
      return [profile];
    }
  }

  async terminal(native: string, repository: string, scope: HostTerminalScope,
    command: TerminalChange | { operation: "PTY_LIST"; params: TerminalQuery }, authorized: () => boolean) {
    // A sign-in terminal is read, written and closed like the workspace's own, by the controller that opened it; it isn't listed with them.
    if (command.operation !== "PTY_CREATE" && "terminalId" in command.params && this.signIns?.issuedTerminal(command.params.terminalId)) {
      const proof = await this.ownedCheckout(native, repository);
      if (!proof || !authorized()) return null;
      if (command.operation !== "PTY_LIST") return this.signIns.control(scope, command);
      return this.signIns.list(scope, command.params as Extract<TerminalQuery, { terminalId: string }>);
    }
    if (command.operation === "PTY_CREATE" && (scope.space ? !this.spaces : !scope.fullTerminal && !this.terminals.hasIsolatedShell)) return null;
    const proof = command.operation === "PTY_CREATE" ? await this.programCheckout(native, repository) : await this.ownedCheckout(native, repository, true);
    if (!proof || !authorized()) return null;
    const valid = () => this.sameWorktree(proof) && authorized();
    if (command.operation === "PTY_CREATE") {
      if ("terminalId" in command.params) return this.terminals.show(scope, command.params);
      const { cols, rows } = command.params, first = "command" in command.params ? { command: command.params.command } : undefined;
      return this.terminals.open(scope, proof.path, { cols, rows }, valid,
        scope.space ? { spawn: this.spaces!.shell(native, scope.space), readyMs: 60_000, ...first } : scope.fullTerminal ? { spawn: accountShell(this.github), ...first } : first);
    }
    if (command.operation === "PTY_LIST") return this.terminals.list(scope, command.params);
    return this.terminals.control(scope, command);
  }

  async answer(input: Parameters<HostEnginePort["answer"]>[0]): Promise<boolean> {
    if (this.sessions?.owns(input.providerRequestId)) return this.sessions.answer(input.providerRequestId, input.kind, input.response, input.controllerId);
    return this.provider.answer(input.providerRequestId, input.kind, input.response);
  }

  /**
   * Uncommitted changes against HEAD, offline and without external diff or
   * text conversion. File names come from Git, relative to the checkout; the
   * patch stops at a line boundary under the byte cap.
   */
  private readonly readDiff = readDiff;

  async diff(nativeWorkspaceId: string, repositoryId: string, limits: { maxBytes: number; maxFiles: number }, file?: string): Promise<HostDiffView | null> {
    const proof = await this.ownedCheckout(nativeWorkspaceId, repositoryId, true);
    if (!proof) return null;
    const read = await this.readDiff(proof.path, limits, file);
    // Git ran in whatever was at the path: a folder replaced meanwhile delivers nothing.
    return this.stillOwned(proof) ? read : null;
  }

  /** `seen`: the workspaces of this repository a person may see, on a machine they share with others. */
  private shown(root: string, repositoryId: string, seen: SeenWorkspaces | undefined): ShownNames | undefined {
    if (!seen) return undefined;
    const { tag } = this.repositories.namesMadeBy(repositoryId, seen.map(row => row.workspaceId));
    return { tag, branches: async () => this.branchesOf(await sharedGitDir(root), repositoryId, seen) };
  }

  private branchesOf(common: string, repositoryId: string, seen: SeenWorkspaces): ReadonlySet<string> {
    const origins = branchOrigins(common), theirs = new Set<string>(), branch = new Set<string>();
    for (const { workspaceId, nativeWorkspaceId } of seen) {
      const checkout = getWorkspaceById(nativeWorkspaceId)?.path;
      if (!checkout) continue;
      theirs.add(checkout);
      const { open, made } = origins.at(checkout);
      if (open) branch.add(open);
      // Kept, so the name stays theirs once the checkout and its log are gone.
      for (const name of made) {
        branch.add(name);
        if (origins.madeIn(name) === checkout && !this.repositories.refs.owns({ repositoryId, workspaceId }, "branch", name)) this.repositories.refs.record({ repositoryId, workspaceId }, "branch", name);
      }
    }
    const { branch: recorded } = this.repositories.namesMadeBy(repositoryId, seen.map(row => row.workspaceId));
    // A name can be deleted with Git and used again by someone else: a record is good only for the branch it was made for.
    // Once Git no longer says when that was, as after 90 days, only having it open keeps it theirs.
    for (const [name, at] of recorded) {
      const maker = origins.madeIn(name), created = origins.created(name);
      if (maker ? theirs.has(maker) : created !== null && created <= Math.floor(at / 1000)) branch.add(name);
    }
    return branch;
  }

  /** A read never mixes two states of the index. When someone else stages or commits meanwhile, it starts again, a few times. */
  async readCheckout(...read: [nativeWorkspaceId: string, repositoryId: string, request: CheckoutRead, seen?: SeenWorkspaces, controllerId?: string, seesNewFiles?: () => boolean]) {
    for (let attempt = 1; ; attempt++) {
      let indexMoved = false;
      const result = await this.readCheckoutOnce(() => { indexMoved = true; }, ...read).catch(error => { if (!indexMoved) throw error; return null; });
      if (result !== null || !indexMoved || attempt === 3) return result;
    }
  }

  private async readCheckoutOnce(moved: () => void, nativeWorkspaceId: string, repositoryId: string, request: CheckoutRead, seen?: SeenWorkspaces, controllerId?: string, seesNewFiles?: () => boolean) {
    const proof = await this.ownedCheckout(nativeWorkspaceId, repositoryId, true);
    if (!proof) return null;
    const index = worktreeIndexIdentity(proof);
    const current = () => {
      if (!index || !this.stillInPlace(proof)) return false;
      if (worktreeIndexIdentity(proof) === index) return true;
      moved();
      return false;
    };
    if (!index || !current()) return null;
    const untracked = seesNewFiles ?? (() => !!controllerId && this.repositories.permitsUntracked(controllerId));
    const allowed = untracked();
    const result = await readCheckout(proof.path, request, current, openedAt, async () => {
      const ws = getWorkspaceById(nativeWorkspaceId);
      if (!ws || !current()) throw new HostEnginePortError("Checkout changed.");
      return allChangesFloor(ws);
    }, () => {
      const workspaceId = hostWorkspaceId(nativeWorkspaceId);
      return workspaceId ? this.repositories.refs.stashes({ workspaceId, repositoryId }) : new Set<string>();
    }, { cache: this.checkoutLists, version: index }, this.shown(proof.path, repositoryId, seen), allowed, getWorkspaceById(nativeWorkspaceId)?.baseBranch);
    return this.stillOwned(proof) && current() && (!allowed || untracked()) ? result : null;
  }

  get publishingEnabled() { return !!this.publishing; }
  get terminalsEnabled() { return this.terminals.hasIsolatedShell; }
  terminalConnection(id: string, connected: boolean) { this.terminals.connectionChanged(id, connected); }
  recheckTerminals() { this.terminals.recheck(); }
  readonly fullTerminalsEnabled = true;
  /** Asked of the account's own shell. Closed spaces and separated shells always run Bash. */
  readonly terminalCommandsEnabled = accountShellRuns();
  /** Zeros' own copies of the agents follow the versions it comes with. */
  keepAgentsCurrent() { this.installs?.keepCurrent(provider => !!this.sessions?.runs(provider)); }

  get signInEnabled() { return !!this.signIns?.available; }

  /** Whether this host can open pull requests for its people. Its sessions offer the tool only then. */
  offerPublishing(offered: (native: string) => PublishOffer) { if (this.sessions) this.sessions.publishing = offered; }
  /** Whether this host's agents can hand work to their person's other computers, and what their calls do. */
  offerHanding(handing: NonNullable<HostAgentSessions["handing"]>) { if (this.sessions) this.sessions.handing = handing; }
  publishWaits(id: string) { return this.sessions?.publishWaits(id) ?? false; }
  endPublish(id: string, outcome: PublishOutcome) { return this.sessions?.endPublish(id, outcome) ?? false; }

  /** `project`: where a person's own computer publishes it. Null elsewhere. */
  async publishedBranch(nativeWorkspaceId: string, repositoryId: string, workspaceId: string, project: string | null): Promise<string | null> {
    const proof = await this.ownedCheckout(nativeWorkspaceId, repositoryId, true);
    return proof ? (await publishedBranch(proof.path, workspaceId, project)).name : null;
  }

  async publishedTracking(nativeWorkspaceId: string, repositoryId: string, workspaceId: string, project: string | null): Promise<{ ahead: number; behind: number } | null> {
    const proof = await this.ownedCheckout(nativeWorkspaceId, repositoryId, true);
    return proof ? publishedTracking(proof.path, await publishedBranch(proof.path, workspaceId, project)) : null;
  }

  async continuedBranch(nativeWorkspaceId: string, repositoryId: string): Promise<string | null> {
    const proof = await this.ownedCheckout(nativeWorkspaceId, repositoryId, true);
    return proof && !proof.detached ? continuedBranch(proof.path) : null;
  }

  async publishFacts(nativeWorkspaceId: string, repositoryId: string): Promise<PublishFacts | null> {
    const proof = await this.ownedCheckout(nativeWorkspaceId, repositoryId), base = getWorkspaceById(nativeWorkspaceId)?.baseBranch;
    return proof && !proof.detached && base ? publishFacts(proof.path, base) : null;
  }

  async commitEverything(nativeWorkspaceId: string, repositoryId: string, message: string, seen: PublishFacts, authorize: () => boolean, actor?: HostGitActor, listed?: GitAuthor): Promise<PublishCommit | null> {
    const proof = await this.ownedCheckout(nativeWorkspaceId, repositoryId);
    if (!proof || proof.detached) return null;
    return withHostGitActor(actor ?? await accountGitAuthor(proof.path, listed), () => withWorkspaceGitMutation(proof.path, async () => {
      const index = worktreeIndexIdentity(proof);
      if (!index || !this.stillOwned(proof) || !authorize()) return null;
      if (!await hasGitAuthor(proof.path)) return { state: "git-identity-missing" };
      return commitEverything(proof.path, nativeWorkspaceId, message, seen, () => {
        if (!authorize() || !this.stillInPlace(proof)) throw new HostEnginePortError("Checkout or access changed.");
      });
    }));
  }

  async changeCheckout(nativeWorkspaceId: string, repositoryId: string, request: CheckoutWrite, authorize: () => boolean, scope?: PublishScope & { gitActor?: HostGitActor; gitAuthor?: GitAuthor; publishing?: PublishBinding; publishes?: string | null; continues?: string | null; enrolled?: boolean; seen?: SeenWorkspaces; seesNewFiles?: () => boolean }) {
    const repair = request.operation === "git.stage" || request.operation === "checkout.write" || request.operation === "checkout.delete" ||
      request.operation === "git.abort" || request.operation === "git.continue";
    const proof = await this.ownedCheckout(nativeWorkspaceId, repositoryId, repair);
    if (!proof) return null;
    if (proof.detached && ["git.commit", "git.merge", "git.push", "git.rebase", "git.revert", "git.cherryPick", "git.reset"].includes(request.operation)) return null;
    const author = scope?.gitActor ?? (writesCommit(request.operation) ? await accountGitAuthor(proof.path, scope?.gitAuthor) : undefined);
    return withHostGitActor(author, () => withWorkspaceGitMutation(proof.path, async () => {
      if (!this.stillOwned(proof) || !authorize()) return null;
      if (request.operation === "checkout.write") {
        const { path: name, expectedDigest } = request.params;
        const content = "text" in request.params ? request.params.text : Buffer.from(request.params.base64, "base64");
        const outcome = await this.containedWrite(nativeWorkspaceId, repositoryId, name, content,
          () => this.stillOwned(proof), authorize, expectedDigest, true);
        if (outcome === "uncertain") throw new CheckoutUncertain();
        if (outcome !== "written") return null;
        return { path: name, digest: createHash("sha256").update(content).digest("hex") };
      }
      const create = (name: string, content: CheckoutContent) => {
        const index = worktreeIndexIdentity(proof);
        if (!index) return null;
        return changeFile(proof.path, { operation: "checkout.create", params: { path: name }, content },
          () => this.stillInPlace(proof) && worktreeIndexIdentity(proof) === index && authorize(),
          () => this.stillInPlace(proof) && authorize() ? worktreeIndexIdentity(proof) : null, openedAt);
      };
      if (request.operation === "checkout.upload") {
        const { uploadId, path: name, size, digest, expectedDigest = null, offset, base64 } = request.params;
        if (!scope || !this.uploads) return null;
        const { controllerId, workspaceId, bindingGeneration } = scope;
        const staged = this.uploads.receive({ uploadId, controllerId, workspaceId, bindingGeneration, path: name, size, digest, expectedDigest },
          offset, Buffer.from(base64, "base64"));
        if (!staged) return null;
        if (staged.state !== "complete") return { uploadId, ...staged };
        try {
          if (!expectedDigest) {
            const created = await create(name, staged.content);
            return created && { uploadId, state: "written", ...created };
          }
          const outcome = await this.containedWrite(nativeWorkspaceId, repositoryId, name, staged.content,
            () => this.stillOwned(proof), authorize, expectedDigest);
          if (outcome === "uncertain") throw new CheckoutUncertain();
          return outcome === "written" ? { uploadId, state: "written", path: name, digest } : null;
        } finally { staged.finish(); }
      }
      if (request.operation === "checkout.create") {
        const { path: name } = request.params;
        return create(name, bufferContent("text" in request.params ? Buffer.from(request.params.text) : Buffer.from(request.params.base64, "base64")));
      }
      if (request.operation === "git.setTarget") {
        const { base, expectedBase } = request.params;
        if (!await branchKnown(proof.path, this.shown(proof.path, repositoryId, scope?.seen), base)) throw new CheckoutRefused("branch-missing");
        if (!this.stillInPlace(proof) || !authorize() || getWorkspaceById(nativeWorkspaceId)?.baseBranch !== expectedBase) return null;
        updateWorkspace(nativeWorkspaceId, { baseBranch: base });
        return { base };
      }

      const index = worktreeIndexIdentity(proof);
      if (!index) return null;
      if (request.operation === "checkout.delete" || request.operation === "checkout.rename") {
        if (proof.rebasingFrom && request.operation === "checkout.delete") {
          const { stdout } = await runGitRead(proof.path, ["ls-files", "--unmerged", "-z", "--", ":(literal)" + request.params.path]);
          if (!stdout) return null;
        }
        return changeFile(proof.path, request,
          () => this.stillInPlace(proof) && worktreeIndexIdentity(proof) === index && authorize(),
          () => this.stillInPlace(proof) && authorize() ? worktreeIndexIdentity(proof) : null, openedAt);
      }
      const sequence = isRefChange(request) || isFileChange(request) || request.operation === "git.continue" || request.operation === "git.abort" ||
        request.operation === "git.rebase" || request.operation === "git.revert" || request.operation === "git.cherryPick";
      const branch = sequence ? branchIdentity(proof) : undefined;
      if (branch === null) return null;
      let dispatched = false;
      const beforeSpawn = (verify?: () => boolean) => {
        if (!authorize() || (verify && !verify()) || !this.stillInPlace(proof) || worktreeIndexIdentity(proof) !== index ||
            (sequence && (dispatched || branchIdentity(proof) !== branch)))
          throw new HostEnginePortError("Checkout or access changed.");
        if (request.operation === "git.continue" || request.operation === "git.abort") {
          const file = path.join(proof.admin, PSEUDO_REFS[request.params.kind]);
          if (smallFile(file)?.text.trim() !== request.params.expectedTarget)
            throw new HostEnginePortError("Git operation changed.");
        }
        dispatched = true;
      };
      const published = async (workspaceId: string, name: string | undefined) => {
        const branch = name ? await publishedBranch(proof.path, workspaceId, scope?.publishes ?? null) : workspaceBranch(workspaceId);
        return !name || branch.name === name ? branch : null;
      };
      try {
        if (request.operation === "git.fetch" || request.operation === "git.push") {
          const root = this.repositories.recordedRoot(repositoryId);
          const publishing = scope?.publishing ?? this.publishing;
          const branch = scope && await published(scope.workspaceId, request.params.branch);
          if (!root || !scope || !publishing || !branch || !authorize()) return null;
          // Zeros was asked about the branch that this one went on with then.
          if (request.operation === "git.push" && scope.publishes && await continuedBranch(proof.path) !== (scope.continues ?? null)) return null;
          return await exchangeBranch(publishing, { ...scope, repositoryId }, root, proof.path, request,
            () => this.stillInPlace(proof) && authorize(), beforeSpawn, branch);
        }
        if (isRefChange(request)) {
          const workspaceId = hostWorkspaceId(nativeWorkspaceId);
          if (!scope || !workspaceId || scope.workspaceId !== workspaceId) return null;
          if (scope.seen && (request.operation === "git.deleteBranch" || request.operation === "git.renameBranch") &&
              !(await this.shown(proof.path, repositoryId, scope.seen)!.branches()).has(request.params.name)) return null;
          let renamed = false;
          const result = await changeOwnedRef({
            nativeWorkspaceId, workspaceId, repositoryId, path: proof.path, refs: this.repositories.refs, beforeSpawn,
            untracked: scope.seesNewFiles ?? (() => this.repositories.permitsUntracked(scope.controllerId)),
            watch: (...names) => {
              const common = path.dirname(path.dirname(proof.admin));
              const files = [...names, "packed-refs"].map(name => path.join(common, name));
              return watchFiles(files);
            },
            watchFiles: names => watchFiles(names.map(name => path.join(proof.path, name))),
            renaming: (from, name, expectedHead) => {
              renamed = true;
              setWorkspaceMeta(nativeWorkspaceId, BRANCH_INTENT, JSON.stringify({
                repositoryId, name, from, expectedHead, expectedTarget: expectedHead, registration: registrationDigest(proof),
              }));
            },
          }, request);
          if (renamed ? !await this.reconcileBranch(nativeWorkspaceId, repositoryId) : dispatched && !this.stillOwned(proof))
            throw new CheckoutUncertain();
          return result;
        }
        if (isFileChange(request)) {
          const result = await changeReviewedFiles(nativeWorkspaceId, proof.path, request, beforeSpawn,
            openedAt, scope?.seesNewFiles ?? (() => !!scope && this.repositories.permitsUntracked(scope.controllerId)),
            this.publishing?.scope.repositoryId === repositoryId);
          if (dispatched && !this.stillOwned(proof)) throw new CheckoutUncertain();
          return result;
        }
        if (request.operation === "git.merge" || sequence) {
          const publisher = this.publishing?.scope.repositoryId === repositoryId;
          let result;
          if (request.operation === "git.merge") {
            if (!scope || (!scope.enrolled && (!this.publishing || !approvedScope(this.publishing, { ...scope, repositoryId })))) return null;
            const branch = await published(scope.workspaceId, request.params.branch);
            if (!branch) return null;
            result = await mergeIncoming(proof.path, branch.tracking, request.params,
              `Merge remote-tracking branch '${branch.tracking.slice("refs/remotes/".length)}'`, beforeSpawn);
          } else if (request.operation === "git.continue" && request.params.kind === "merge") {
            result = await concludeMerge(proof.path, request.params, beforeSpawn);
          } else if (request.operation === "git.continue" || request.operation === "git.abort") {
            result = await finishSequence(proof, request, beforeSpawn, publisher);
          } else {
            result = await startSequence(proof, request, beforeSpawn, publisher);
          }
          if (dispatched && (proof.rebasingFrom || request.operation === "git.rebase")) {
            const after = await this.ownedCheckout(nativeWorkspaceId, repositoryId, true);
            if (!after || after.path !== proof.path || after.dev !== proof.dev || after.ino !== proof.ino ||
                after.registration !== proof.registration) throw new CheckoutUncertain();
          } else if (dispatched && !this.stillOwned(proof)) throw new CheckoutUncertain();
          return result;
        }
        if (request.operation === "git.checkoutBranch") {
          const { name, expectedHead, expectedTarget } = request.params;
          const ref = "refs/heads/" + name;
          const read = async (...args: string[]) => (await runGitRead(proof.path, args, { timeoutMs: 15_000 })).stdout.trim();
          await read("check-ref-format", ref);
          const shown = this.shown(proof.path, repositoryId, scope?.seen);
          const start = shown && await branchStart(proof.path, shown, name);
          if (start === null || (start && start !== ref && await read("rev-parse", "--verify", start) !== expectedTarget)) return null;
          const from = getWorkspaceById(nativeWorkspaceId)?.branch;
          const branch = proof.detached ? null : await read("symbolic-ref", "--quiet", "HEAD");
          if (!from || (branch && branch !== "refs/heads/" + from) ||
              await read("rev-parse", "--verify", "HEAD") !== expectedHead ||
              await read("rev-parse", "--verify", ref) !== expectedTarget ||
              await read("status", "--porcelain=v1", "--untracked-files=normal")) return null;
          // No branch creation, remote guessing, automatic merging or overwriting ignored files.
          await runGit(proof.path, ["switch", "--no-guess", "--no-overwrite-ignore", "--no-recurse-submodules", "--", name],
            { beforeSpawn: () => {
              if (branch !== ref) setWorkspaceMeta(nativeWorkspaceId, BRANCH_INTENT, JSON.stringify({
                repositoryId, name, from, expectedHead, expectedTarget, detached: proof.detached,
                registration: registrationDigest(proof),
              }));
              beforeSpawn();
            }, timeoutMs: 30_000 });
          if (await read("symbolic-ref", "--quiet", "HEAD") !== ref || await read("rev-parse", "--verify", "HEAD") !== expectedTarget ||
              !await workspaceOwnsManagedCheckout(nativeWorkspaceId, name)) throw new CheckoutUncertain();
          const switched = this.checkoutShape(nativeWorkspaceId, repositoryId);
          if (!switched || switched.dev !== proof.dev || switched.ino !== proof.ino || switched.path !== proof.path ||
              switched.registration !== proof.registration || smallFile(path.join(proof.admin, "HEAD"))?.text.trim() !== "ref: " + ref)
            throw new CheckoutUncertain();
          if (branch !== ref) {
            updateWorkspace(nativeWorkspaceId, { branch: name, prNumber: null, prState: null, prUrl: null });
            setWorkspaceMeta(nativeWorkspaceId, BRANCH_INTENT, "");
          }
          return { name, sha: expectedTarget };
        }
        if (request.operation === "git.commit") {
          if (!await hasGitAuthor(proof.path)) throw new CheckoutRefused("git-identity-missing");
          return await commit({ workspaceId: nativeWorkspaceId, ...request.params }, beforeSpawn);
        }
        if (request.operation === "git.createBranch" || request.operation === "git.tagCreate") {
          const { name, expectedHead } = request.params;
          const workspaceId = hostWorkspaceId(nativeWorkspaceId);
          if (!workspaceId || (scope && scope.workspaceId !== workspaceId)) return null;
          const ref = (request.operation === "git.createBranch" ? "refs/heads/" : "refs/tags/") + name;
          await runGitRead(proof.path, ["check-ref-format", ref]);
          const namespace = request.operation === "git.createBranch" ? "refs/heads" : "refs/tags";
          const existing = await runGitRead(proof.path, ["for-each-ref", "--format=%(refname:strip=2)", namespace]);
          if (existing.stdout.split("\n").some(other => other.toLowerCase() === name.toLowerCase())) return null;
          const head = await runGitRead(proof.path, ["rev-parse", "--verify", "HEAD"]);
          if (head.stdout.trim() !== expectedHead) return null;
          // Verify HEAD and create the new ref in one Git transaction.
          // Never move an existing branch, tag or symbolic ref.
          await runGit(proof.path, ["update-ref", "--stdin"], {
            input: `verify HEAD ${expectedHead}\noption no-deref\ncreate ${ref} ${expectedHead}\n`,
            beforeSpawn, timeoutMs: 15_000,
          });
          this.repositories.refs.record({ repositoryId, workspaceId }, request.operation === "git.createBranch" ? "branch" : "tag", name);
          return { name, sha: expectedHead };
        }
        if (request.operation !== "git.stage" && request.operation !== "git.unstage") return null;
        const { paths } = request.params;
        const write = await stageArguments(proof.path, paths, request.operation === "git.stage");
        const eligible = () => paths.every(file => regularPath(proof.path, file, true));
        if (!write || !eligible()) return null;
        await runGit(proof.path, write.args, {
          input: write.input,
          beforeSpawn: () => {
            if (!eligible()) throw new HostEnginePortError("Files changed.");
            beforeSpawn();
          },
          timeoutMs: 15_000,
        });
        return { paths };
      } catch (error) {
        // Even a failed reply after update-ref may represent a published commit. GitHub refusing the push itself is certain.
        if (dispatched && !(error instanceof TransferStopped && error.nothingSent)) throw Object.assign(new CheckoutUncertain(), { cause: error });
        throw error;
      }
    }));
  }

  /**
   * The turn's one controlled edit, decided once. `settle` records the
   * outcome before the provider hears it, so nothing reports completion that
   * the host has not recorded; a record that fails reports `uncertain`.
   */
  async writeFixtureFile(input: {
    nativeWorkspaceId: string; repositoryId: string; providerRequestId: string;
    verify?: () => boolean; authorize: () => boolean; settle?: (outcome: HostFixtureWriteOutcome) => void;
  }): Promise<HostFixtureWriteOutcome> {
    const edit = this.edits.get(input.providerRequestId);
    if (!edit) return "refused";
    this.edits.delete(input.providerRequestId);
    let outcome: HostFixtureWriteOutcome = "refused";
    try {
      if ((await this.chatWorkspace(edit.chatId)) === input.nativeWorkspaceId)
        outcome = await this.containedWrite(input.nativeWorkspaceId, input.repositoryId, edit.path, edit.content, input.verify ?? (() => true), input.authorize);
    } catch {
      outcome = "uncertain";
    }
    try {
      input.settle?.(outcome);
    } catch {
      // The record still says claimed: the host can't vouch for either answer.
      outcome = "uncertain";
    }
    this.provider.completeEdit(input.providerRequestId, outcome);
    return outcome;
  }

  /** The host never offered this permission: its owner lacks the capability it needs. */
  refuseForCapability(providerRequestId: string): void {
    this.provider.refuseForCapability(providerRequestId);
  }

  /** Answers a pending edit request as refused without touching the checkout (the host is stopping). */
  declineFixtureEdit(providerRequestId: string): void {
    if (!this.edits.delete(providerRequestId)) return;
    this.provider.completeEdit(providerRequestId, "refused");
  }

  /**
   * Writes one tracked file inside the workspace's proven checkout. Every
   * slow step comes first, any of which may run Git: the checkout's ownership
   * proof, the tracked-file check, the caller's `verify` and the checkout's
   * full proof again. Then, with nothing awaited and no Git run before the
   * bytes go to the descriptor: the checkout's folder and managed Git identity
   * against the recorded repository, the worktree's index (the record of what
   * is tracked) unchanged since before the tracked-file check, the path and
   * the descriptor's identity and link count, and last the caller's
   * `authorize`, which reads the grant and the clock. Anything unproven
   * writes nothing (`refused`). A full disk throws and leaves the file as it
   * was; any other failure once writing began may have changed it (`uncertain`).
   */
  private async containedWrite(
    nativeWorkspaceId: string, repositoryId: string, relative: string, content: string | Buffer | CheckoutContent,
    verify: () => boolean, authorize: () => boolean, expectedDigest?: string, repair = false,
  ): Promise<HostFixtureWriteOutcome> {
    if (!containedRelativePath(relative)) return "refused";
    const proof = await this.ownedCheckout(nativeWorkspaceId, repositoryId, repair);
    if (!proof) return "refused";
    const root = proof.path;
    const index = worktreeIndexIdentity(proof);
    if (!index) return "refused";
    try {
      if (!(await trackedFiles(root, [relative], true)).includes(relative)) return "refused";
    } catch {
      return "refused";
    }
    if (!this.stillOwned(proof)) return "refused";
    const full = path.join(root, relative);
    let fd: number;
    try {
      if (!regularPath(root, relative)) return "refused";
      fd = openSync(full, (expectedDigest ? fsConstants.O_RDWR : fsConstants.O_WRONLY) | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    } catch {
      return "refused";
    }
    try {
      if (!openedAt(fd, full)) return "refused";
      if (!verify() || !this.stillOwned(proof)) return "refused";
      // The final checks: none runs Git, and the grant and clock are read last.
      if (!this.stillInPlace(proof) || worktreeIndexIdentity(proof) !== index || !openedAt(fd, full)) return "refused";
      if (expectedDigest) {
        const prior = typeof content === "string" ? textAt(fd).digest : digestAt(fd);
        if (prior !== expectedDigest) return "refused";
      }
      if (!authorize()) return "refused";
      const source = typeof content === "string" ? bufferContent(Buffer.from(content, "utf8"))
        : Buffer.isBuffer(content) ? bufferContent(content) : content;
      takeRoom(fd, source.size);
      try {
        this.beforeWrite?.(fd);
        source.writeTo(fd);
        ftruncateSync(fd, source.size);
        fsyncSync(fd);
      } catch {
        return "uncertain";
      }
      return "written";
    } finally {
      closeSync(fd);
    }
  }
}

/** `uncertain`: the write started and failed, so the file may have changed. */
export type HostFixtureWriteOutcome = "written" | "refused" | "uncertain";

/**
 * The engine's repository slug for an approved repository, made from the id
 * the host's owner approved it under, which never changes and is never
 * reused, instead of from an origin URL a host repository may not have. A
 * readable prefix of lowercase letters, digits and dashes, then part of the
 * id's SHA-256, so ids that read alike once sanitized ("Web" and "web") stay
 * apart.
 */
export function hostRepositorySlug(repositoryId: string): string {
  const readable = repositoryId.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 32).replace(/^-+|-+$/g, "");
  const digest = createHash("sha256").update(repositoryId, "utf8").digest("hex").slice(0, 12);
  return `${readable || "repo"}-${digest}`;
}

type CheckoutProof = { nativeWorkspaceId: string; repositoryId: string; path: string; dev: string; ino: string; git: string; registration: string; admin: string; link: string; rebasingFrom?: string; detached?: boolean; branch?: string };

function registrationDigest(proof: CheckoutProof) {
  const { path, dev, ino, registration } = proof;
  return createHash("sha256").update(JSON.stringify([path, dev, ino, registration])).digest("hex");
}

function sameCheckout(proof: CheckoutProof, again: CheckoutProof | null): boolean {
  return again !== null && again.path === proof.path && again.dev === proof.dev && again.ino === proof.ino && again.git === proof.git;
}

/**
 * The worktree's index file, by identity, size and change times. Git decides
 * what is tracked from the index and replaces the file whenever it changes
 * (writes a lock file, then renames it over), so an unchanged identity means
 * an unchanged tracked set. Read without running Git.
 */
function worktreeIndexIdentity(proof: CheckoutProof): string | null {
  return gitFileIdentity(path.join(proof.admin, "index"));
}

// A symbolic HEAD file stays unchanged when another writer moves its branch.
function branchIdentity(proof: CheckoutProof) {
  const branch = getWorkspaceById(proof.nativeWorkspaceId)?.branch;
  if (!branch || branch.includes("..")) return null;
  const common = path.dirname(path.dirname(proof.admin));
  const loose = gitFileIdentity(path.join(common, "refs", "heads", branch), true);
  const packed = gitFileIdentity(path.join(common, "packed-refs"), true);
  return loose && packed ? JSON.stringify([branch, loose, packed]) : null;
}

function watchFiles(files: string[]) {
  const versions = files.map(file => gitFileIdentity(file, true));
  return () => files.every((file, i) => versions[i] && gitFileIdentity(file, true) === versions[i]);
}

/** One path below the checkout's root: no absolute path, no `..`, no NUL, no `.git`. */
function containedRelativePath(value: string): boolean {
  if (!value || value.length > 4096 || value.includes("\0") || path.isAbsolute(value) || value.includes("\\")) return false;
  const segments = value.split("/");
  return segments.every(segment => segment !== "" && segment !== "." && segment !== ".." && segment.toLowerCase() !== ".git");
}

function hostWorkspaceId(nativeId: string): string | null {
  const marker = getWorkspaceMeta(nativeId, HOST_OPERATION_META_KEY);
  if (!marker) return null;
  const id = JSON.parse(marker)?.workspaceId;
  return typeof id === "string" && id ? id : null;
}

function sameOperation(marker: string | null, reservation: HostCreationReservation): boolean {
  if (!marker) return false;
  try {
    const parsed = JSON.parse(marker) as { operationId?: unknown; workspaceId?: unknown };
    return parsed.operationId === reservation.operationId && parsed.workspaceId === reservation.workspaceId;
  } catch {
    return false;
  }
}
