import { getChat, listChats, upsertChat, type ChatRow } from "../db/chats";
import { createWorkspace } from "../git/worktree";
import { getWorkspaceById, getWorkspaceByPath } from "../git/state";
import type { HostAgentEvent, HostAnswerResponse, HostChatView, HostEnginePort, HostWorkspaceView } from "./adapter";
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

  async createWorkspace(input: { repositoryId: string; baseBranch?: string; prompt?: string; agentId?: string }) {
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
      ...(input.baseBranch ? { baseBranch: input.baseBranch } : {}),
      ...(input.prompt ? { prompt: input.prompt } : {}),
    });
    return { nativeWorkspaceId: created.workspaceId };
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
    return listChats().filter(row => row.folder === ws.path && !row.archived).map(chatView);
  }

  async upsertChat(nativeWorkspaceId: string, chat: { chatId: string; title?: string; agentId?: string }): Promise<HostChatView> {
    const ws = getWorkspaceById(nativeWorkspaceId);
    if (!ws) throw new HostEnginePortError("Workspace not found.");
    if (chat.agentId !== undefined && chat.agentId !== FIXTURE_AGENT)
      throw new HostEnginePortError("This host runs the fixture agent only.");
    const existing = getChat(chat.chatId);
    if (existing && existing.folder !== ws.path) throw new HostEnginePortError("That chat belongs to another workspace.");
    const now = this.now();
    // The host builds the whole row: nothing a controller sends picks the
    // folder, extra directories, provider binding or permission posture.
    const row: ChatRow = {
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
    };
    upsertChat(row);
    const saved = getChat(chat.chatId);
    if (!saved) throw new HostEnginePortError("The chat was not saved.");
    return chatView(saved);
  }

  async startTurn(input: { nativeWorkspaceId: string; chatId: string; turnId: string; prompt: string }): Promise<void> {
    if ((await this.chatWorkspace(input.chatId)) !== input.nativeWorkspaceId)
      throw new HostEnginePortError("That chat belongs to another workspace.");
    this.provider.start({ sessionId: input.chatId, turnId: input.turnId, prompt: input.prompt });
  }

  async cancelTurn(input: { nativeWorkspaceId: string; chatId: string }): Promise<{ cancelled: boolean }> {
    if ((await this.chatWorkspace(input.chatId)) !== input.nativeWorkspaceId) return { cancelled: false };
    return { cancelled: this.provider.cancel(input.chatId) };
  }

  async answer(input: { providerRequestId: string; kind: "permission" | "question"; response: HostAnswerResponse }): Promise<boolean> {
    return this.provider.answer(input.providerRequestId, input.kind);
  }
}
