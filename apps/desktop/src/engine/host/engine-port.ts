import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { getChat, listChatsForFolder, upsertChatIfOwnedOrAbsent, type ChatRow } from "../db/chats";
import { assertHostWorkspacePath, hostWorkspacesRoot } from "../git/host-git-environment";
import { generateWorkspaceId } from "../git/naming";
import { createWorkspace, HOST_OPERATION_META_KEY, workspaceOwnsManagedCheckout } from "../git/worktree";
import { getWorkspaceById, getWorkspaceByPath, getWorkspaceLifecycle, getWorkspaceMeta } from "../git/state";
import type {
  HostAgentEvent, HostAnswerResponse, HostChatClaim, HostChatView, HostCreationReservation, HostCreationState,
  HostEnginePort, HostWorkspaceView,
} from "./adapter";
import { FixtureProvider, type FixtureEvent } from "./fixture-provider";
import type { HostRepositories } from "./repositories";

export class HostEnginePortError extends Error {
  readonly code = "HOST_ENGINE_PORT";
}

const FIXTURE_AGENT = "fixture";

const chatView = (row: ChatRow): HostChatView => ({
  chatId: row.id,
  title: row.title || null,
  agentId: row.agentId,
  updatedAt: row.updatedAt,
});

/**
 * The real engine behind the host adapter for the gate 1 proof: worktrees are
 * created by the engine's own create path with repository automation off,
 * chats are the engine's rows scoped to one workspace's folder, and turns run
 * on the offline fixture provider only.
 */
export class RealHostEnginePort implements HostEnginePort {
  readonly provider: FixtureProvider;

  constructor(
    private readonly repositories: HostRepositories,
    emit: (event: HostAgentEvent) => void,
    private readonly now: () => number = Date.now,
  ) {
    this.provider = new FixtureProvider((event: FixtureEvent) => {
      if (event.kind === "text") emit({ kind: "text", turnId: event.turnId, text: event.text });
      else if (event.kind === "done") emit({ kind: "done", turnId: event.turnId, stopReason: event.stopReason });
      else if (event.kind === "permission")
        emit({ kind: "permission", turnId: event.turnId, providerRequestId: event.requestId, title: event.title });
      else emit({ kind: "question", turnId: event.turnId, providerRequestId: event.requestId, prompt: event.prompt });
    });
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

  /** Creates exactly the reserved native id, so the engine's create journal for
   * that id is the record of how far this operation got. */
  async createWorkspace(input: {
    operationId: string; workspaceId: string; nativeWorkspaceId: string; repositoryId: string;
    baseBranch?: string; prompt?: string; agentId?: string;
  }) {
    if (input.agentId !== undefined && input.agentId !== FIXTURE_AGENT)
      throw new HostEnginePortError("This host runs the fixture agent only.");
    const repoRoot = this.repositories.root(input.repositoryId);
    if (!repoRoot) throw new HostEnginePortError("That repository isn't approved on this host.");
    const created = await createWorkspace({
      repoRoot,
      kind: "code",
      placement: "local",
      automation: "off",
      agentId: FIXTURE_AGENT,
      preparedId: input.nativeWorkspaceId,
      hostOperation: { operationId: input.operationId, workspaceId: input.workspaceId },
      ...(input.baseBranch ? { baseBranch: input.baseBranch } : {}),
      ...(input.prompt ? { prompt: input.prompt } : {}),
    });
    return { nativeWorkspaceId: created.workspaceId };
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
   * operation marker written with the row names this reservation, the row
   * came from the approved repository's recorded checkout, and its checkout
   * exists inside the profile and is still this row's managed worktree.
   * Anything missing, replaced or unreadable is not proof.
   */
  private async ownCreation(
    ws: { id: string; repoRoot: string; path: string; agentId: string | null; placement?: string; organizationId?: string | null },
    reservation: HostCreationReservation,
  ): Promise<boolean> {
    if (ws.id !== reservation.nativeWorkspaceId) return false;
    if (!sameOperation(getWorkspaceMeta(ws.id, HOST_OPERATION_META_KEY), reservation)) return false;
    const root = this.repositories.root(reservation.repositoryId);
    if (!root || !hostWorkspacesRoot() || ws.repoRoot !== root) return false;
    if (ws.agentId !== FIXTURE_AGENT || (ws.placement ?? "local") !== "local" || (ws.organizationId ?? null) !== null)
      return false;
    if (!path.isAbsolute(ws.path) || path.dirname(ws.path) === ws.path) return false;
    assertHostWorkspacePath(ws.path);
    // The checkout itself, not only its parents, must be a real folder at its
    // recorded path: a link there could resolve into another managed checkout
    // that Git would still accept as this workspace's worktree.
    const checkout = lstatSync(ws.path, { throwIfNoEntry: false });
    if (!checkout || checkout.isSymbolicLink() || !checkout.isDirectory()) return false;
    if (realpathSync(ws.path) !== path.resolve(ws.path)) return false;
    return workspaceOwnsManagedCheckout(ws.id);
  }

  /** Approved, not retired, and still the recorded checkout (folder and Git directory identity). */
  repositoryApproved(repositoryId: string): boolean {
    return this.repositories.isActive(repositoryId);
  }

  async getWorkspace(nativeWorkspaceId: string): Promise<HostWorkspaceView | null> {
    const ws = getWorkspaceById(nativeWorkspaceId);
    return ws ? { branch: ws.branch, title: ws.title ?? null, status: ws.status } : null;
  }

  async chatWorkspace(chatId: string): Promise<string | null> {
    const chat = getChat(chatId);
    if (!chat?.folder) return null;
    return getWorkspaceByPath(chat.folder)?.id ?? null;
  }

  async listChats(nativeWorkspaceId: string): Promise<HostChatView[]> {
    const ws = getWorkspaceById(nativeWorkspaceId);
    if (!ws) return [];
    return listChatsForFolder(ws.path).map(chatView);
  }

  async upsertChatIfOwnedOrAbsent(
    nativeWorkspaceId: string,
    chat: { chatId: string; title?: string; agentId?: string },
  ): Promise<HostChatClaim> {
    const ws = getWorkspaceById(nativeWorkspaceId);
    if (!ws) throw new HostEnginePortError("Workspace not found.");
    if (chat.agentId !== undefined && chat.agentId !== FIXTURE_AGENT)
      throw new HostEnginePortError("This host runs the fixture agent only.");
    const now = this.now();
    // One immediate transaction reads the stored row, decides, and writes. The
    // host builds the whole row: nothing a controller sends picks the folder,
    // extra directories, provider binding or permission posture.
    const claim = upsertChatIfOwnedOrAbsent(chat.chatId, ws.path, (existing): ChatRow => ({
      id: chat.chatId,
      folder: ws.path,
      agentId: FIXTURE_AGENT,
      agentName: "Fixture",
      model: null,
      effort: "",
      permissionMode: existing?.permissionMode ?? "default",
      lastModeId: null,
      prePlanModeId: null,
      fast: false,
      additionalDirectories: [],
      title: chat.title ?? existing?.title ?? "",
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      sessionId: null,
      providerBinding: null,
      providerMetadata: null,
      pinned: existing?.pinned ?? false,
      archived: false,
      sourceChatId: null,
      kind: null,
    }));
    return claim.status === "saved" ? { status: "saved", chat: chatView(claim.chat) } : { status: claim.status };
  }

  async startTurn(input: { nativeWorkspaceId: string; chatId: string; turnId: string; prompt: string }): Promise<void> {
    if ((await this.chatWorkspace(input.chatId)) !== input.nativeWorkspaceId)
      throw new HostEnginePortError("That chat belongs to another workspace.");
    this.provider.start({ sessionId: input.chatId, turnId: input.turnId, prompt: input.prompt });
  }

  async cancelTurn(input: { nativeWorkspaceId: string; chatId: string; turnId: string }): Promise<{ cancelled: boolean }> {
    if ((await this.chatWorkspace(input.chatId)) !== input.nativeWorkspaceId) return { cancelled: false };
    return { cancelled: this.provider.cancel(input.chatId, input.turnId) };
  }

  async answer(input: { providerRequestId: string; kind: "permission" | "question"; response: HostAnswerResponse }): Promise<boolean> {
    return this.provider.answer(input.providerRequestId, input.kind, input.response);
  }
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
