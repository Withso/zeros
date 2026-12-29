import { CloudV2PromptSignals } from "../prompt-signals.js";
import { activityKey, type ActivityQuery } from "./activity.js";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { HttpError } from "../../authz.js";
import { cloudAgentCatalog } from "../../agent-credentials/agent-models.js";
import type { CloudV2RouteDeps } from "../routes.js";
import type { CloudV2Store, CloudV2Workspace } from "../store.js";
import type { CloudApiPrompt } from "../prompt-outbox.js";
import { CloudV2PromptIdSchema } from "../prompt-contract.js";
import { CloudV2AgentSchema } from "../agent-providers.js";
import { openingWords } from "../opening-words.js";
import { createCloudWorkspaceOperations } from "../workspace-create.js";
import type { RecordQuery } from "./session-records.js";
import type { ApiChatRow } from "./reads.js";
import { readApiProjects, readApiRepositories } from "./repositories.js";
import type { CloudApiCredential, CloudApiCredentials } from "./credentials.js";
import { apiInput, apiPage, ApiPageSchema, ApiWorkspaceListSchema, ApiWorkspaceCreateSchema, ApiSessionCreateSchema,
  ApiSessionListSchema, ApiMessageListSchema, ApiMessageSendSchema, ApiRenameSchema, ApiSessionRenameSchema } from "./contract.js";

type Dependencies = { observer?: CloudV2PromptSignals; store: CloudV2Store; routes: CloudV2RouteDeps; credentials: CloudApiCredentials; appBaseUrl: string };
const notFound = () => new HttpError(404, "not_found", "Not found");
const timestamp = (value: unknown, fallback: string): string => {
  const parsed = typeof value === "number" || typeof value === "string" ? new Date(value) : null;
  return parsed && Number.isFinite(parsed.getTime()) ? parsed.toISOString() : fallback;
};
function workspaceStatus(workspace: CloudV2Workspace) {
  if (workspace.archivedAt) return "archived";
  switch (workspace.state) {
    case "creating": case "starting": return "initializing";
    case "running": return "ready";
    case "stopping": case "stopped": return "sleeping";
    case "failed": return "failed";
    case "deleted": case "deleting": return "deleting";
  }
}

/** HTTP and remote tools share these operations and the stores' admission rules. */
export class CloudApiService {
  private readonly operations;
  private readonly observer: CloudV2PromptSignals;
  constructor(private readonly deps: Dependencies) {
    this.operations = createCloudWorkspaceOperations(deps.routes);
    this.observer = deps.observer ?? new CloudV2PromptSignals();
  }

  me(credential: CloudApiCredential) {
    return { userId: credential.userId, email: credential.email, ...(credential.name ? { name: credential.name } : {}),
      promptDelivery: this.deps.routes.promptOutbox === true,
      organizationId: credential.organizationId, organizationName: credential.organizationName, credential: credential.kind,
      ...(credential.workspaceId ? { workspaceId: credential.workspaceId } : {}) };
  }
  models() { return { data: cloudAgentCatalog() }; }

  private link(credential: CloudApiCredential, workspace: CloudV2Workspace): string | null {
    return workspace.number ? `${this.deps.appBaseUrl.replace(/\/$/, "")}/${credential.organizationSlug}/w/${workspace.number}` : null;
  }
  private workspaceDocument(credential: CloudApiCredential, workspace: CloudV2Workspace) {
    return { id: workspace.id, number: workspace.number ?? null, name: workspace.name, title: workspace.title ?? null,
      state: workspace.state, status: workspaceStatus(workspace), repository: workspace.repository, branch: workspace.branch,
      baseBranch: workspace.baseBranch, archived: workspace.archivedAt !== null, createdAt: workspace.createdAt,
      lastActivityAt: workspace.activeAt, creatorId: workspace.creatorUserId, creatorName: workspace.creatorUserId === credential.userId ? credential.name : null,
      createdBySessionId: workspace.createdBySessionId ?? null, link: this.link(credential, workspace),
      ...(workspace.setup ? { setup: workspace.setup } : {}),
      ...(workspace.agentCost ? { agentCost: workspace.agentCost } : {}) };
  }
  private sessionDocument(credential: CloudApiCredential, saved: ApiChatRow, workspace: CloudV2Workspace) {
    const row = saved.row, link = this.link(credential, workspace);
    return { id: saved.id, workspaceId: saved.workspaceId, name: typeof row.title === "string" ? row.title : "",
      agent: typeof row.agentId === "string" ? row.agentId : null, model: typeof row.model === "string" && row.model ? row.model : null,
      effort: typeof row.effort === "string" && row.effort ? row.effort : null, archived: row.archived === true,
      createdAt: timestamp(row.createdAt, saved.updatedAt), updatedAt: timestamp(row.updatedAt, saved.updatedAt),
      createdBySessionId: saved.createdBySessionId,
      link: link ? `${link}?session=${encodeURIComponent(saved.id)}` : null };
  }
  /** Retention S3: an API write on a workspace counts toward its 30-day clock; reads do not. */
  private touched(id: string) { return this.deps.store.personActivity(id).catch(() => {}); }

  private async owned(credential: CloudApiCredential, id: string): Promise<CloudV2Workspace> {
    if (!z.string().uuid().safeParse(id).success) throw notFound();
    const execution = this.deps.store.prompts.execution;
    const workspace = await execution?.active(id) ? (await execution!.workspace(id, credential.userId)).workspace : await this.deps.store.get(id, credential.userId);
    if (workspace.organizationId !== credential.organizationId) throw notFound();
    return workspace;
  }
  private async session(credential: CloudApiCredential, id: string) {
    if (!CloudV2PromptIdSchema.safeParse(id).success) throw notFound();
    const saved = await this.deps.store.api.resolve(credential, id);
    return { saved, workspace: await this.owned(credential, saved.workspaceId) };
  }
  private requirePrompts(): void {
    if (!this.deps.routes.promptOutbox) throw new HttpError(503, "api_prompts_unavailable", "Cloud prompt delivery is not available");
  }
  private async authorizePrompt(credential: CloudApiCredential, workspaceId: string): Promise<void> {
    if (await this.deps.store.prompts.execution?.active(workspaceId)) {
      await this.owned(credential, workspaceId);
      await this.deps.credentials.assertCurrent(credential);
      return;
    }
    const { workspace } = await this.deps.store.promptContext(workspaceId, credential.userId);
    if (workspace.organizationId !== credential.organizationId) throw notFound();
    if (workspace.archivedAt) throw new HttpError(409, "workspace_archived", "Unarchive the workspace before sending a message");
    await this.deps.credentials.assertCurrent(credential);
  }

  async repositories(credential: CloudApiCredential, query: unknown = {}) {
    const page = apiInput(ApiPageSchema.strict(), query);
    const { projects, computers, githubConnections } = this.deps.routes, end = page.offset + page.limit + 1;
    const allowed = projects ? await readApiProjects(credential, projects, githubConnections, end) : await readApiRepositories(credential, this.deps.store, computers, githubConnections);
    await this.deps.credentials.assertCurrent(credential);
    return apiPage(allowed.slice(page.offset, end), page);
  }

  async workspaces(credential: CloudApiCredential, query: unknown = {}) {
    const page = apiInput(ApiWorkspaceListSchema, query);
    const rows = await this.deps.store.listApiWorkspaces(credential.organizationId, credential.userId, page);
    return apiPage(rows.map(workspace => this.workspaceDocument(credential, workspace)), page);
  }
  async workspace(credential: CloudApiCredential, id: string) { return this.workspaceDocument(credential, await this.owned(credential, id)); }
  async workspaceStatus(credential: CloudApiCredential, id: string) {
    const workspace = await this.owned(credential, id);
    return { workspaceId: id, status: workspaceStatus(workspace), state: workspace.state, updatedAt: workspace.updatedAt };
  }

  async createWorkspace(credential: CloudApiCredential, raw: unknown, key?: string, sourceSessionId?: string) {
    const input = apiInput(ApiWorkspaceCreateSchema, raw);
    const createdBySessionId = await this.deps.store.api.attribution(credential, sourceSessionId);
    let initialPrompt: CloudApiPrompt | undefined;
    if (input.message !== undefined) {
      this.requirePrompts();
      initialPrompt = { chatId: randomUUID(), userMessageId: input.messageId ?? randomUUID(), agentId: input.agent!,
        message: input.message, model: input.model, effort: input.effort, sessionName: input.sessionName ?? openingWords(input.message), startedAt: Date.now(), createdBySessionId,
        senderCredential: { credentialId: credential.credentialId, kind: credential.kind, contextId: credential.contextId, workspaceId: credential.workspaceId } };
    }
    const requestHash = createHash("sha256").update(JSON.stringify({ api: "v0", organizationId: credential.organizationId,
      ...input, repository: input.repository.toLowerCase() })).digest("hex");
    const document = (workspace: CloudV2Workspace, repositories?: string[]) => ({
      workspace: { ...this.workspaceDocument(credential, workspace), ...(repositories && { repositories }) },
      ...(initialPrompt ? { session: this.sessionDocument(credential, { workspaceId: workspace.id, id: initialPrompt.chatId,
        createdBySessionId,
        row: { title: initialPrompt.sessionName ?? "", agentId: initialPrompt.agentId, model: initialPrompt.model,
          effort: initialPrompt.effort, createdAt: initialPrompt.startedAt, updatedAt: initialPrompt.startedAt }, updatedAt: workspace.createdAt }, workspace) } : {}) });
    const result = await this.operations.create(credential.userId, { organizationId: credential.organizationId,
      ...(input.repository.includes("/") ? { repository: input.repository } : { projectId: input.repository }), ...(input.name === undefined ? {} : { name: input.name }),
      ...(input.branch === undefined ? {} : { branch: input.branch }), ...(input.baseBranch === undefined ? {} : { baseBranch: input.baseBranch }) },
    { key, requestHash, initialPrompt, createdBySessionId, env: input.env, ...(credential.kind === "workspace_token" ? { workspaceTokenCreate: true as const } : {}),
      authorize: () => this.deps.credentials.assertCurrent(credential), receiptDocument: document, document });
    return result.response;
  }
  async renameWorkspace(credential: CloudApiCredential, id: string, raw: unknown) {
    await this.owned(credential, id);
    const { name } = apiInput(ApiRenameSchema, raw);
    await this.deps.credentials.assertCurrent(credential);
    const renamed = await this.deps.store.rename(id, credential.userId, name);
    await this.touched(id);
    return this.workspaceDocument(credential, renamed);
  }
  async lifecycle(credential: CloudApiCredential, id: string, action: "archive" | "unarchive" | "sleep" | "wake") {
    const workspace = await this.owned(credential, id);
    const operation = action === "archive" ? "archive" : action === "sleep" ? "stop" : "start";
    await this.deps.credentials.assertCurrent(credential);
    const result = await this.deps.store.requestLifecycle(id, credential.userId, operation);
    return this.workspaceDocument(credential, result.workspace);
  }

  async sessions(credential: CloudApiCredential, id: string, query: unknown = {}) {
    const workspace = await this.owned(credential, id), page = apiInput(ApiSessionListSchema, query);
    return apiPage((await this.deps.store.api.sessions(credential, id, page)).map(saved => this.sessionDocument(credential, saved, workspace)), page);
  }
  async getSession(credential: CloudApiCredential, id: string) {
    const { saved, workspace } = await this.session(credential, id);
    return this.sessionDocument(credential, saved, workspace);
  }
  async sessionStatus(credential: CloudApiCredential, id: string) {
    const { workspace } = await this.session(credential, id);
    const result = await this.deps.store.api.status(credential, workspace.id, id);
    return { workspaceId: workspace.id, sessionId: id, status: result.status, updatedAt: result.updatedAt };
  }
  async createSession(credential: CloudApiCredential, raw: unknown, sourceSessionId?: string) {
    const input = apiInput(ApiSessionCreateSchema, raw);
    this.requirePrompts();
    await this.owned(credential, input.workspaceId);
    await this.authorizePrompt(credential, input.workspaceId);
    const createdBySessionId = await this.deps.store.api.attribution(credential, sourceSessionId);
    if (input.strictReplay && (!input.sessionId || !input.messageId))
      throw new HttpError(400, "invalid_request", "Strict replay requires session and message IDs");
    const chatId = input.sessionId ?? randomUUID(), userMessageId = input.messageId ?? randomUUID();
    const result = await this.deps.store.prompts.enqueueApi(input.workspaceId, credential.userId,
      { strictReplay: input.strictReplay, chatId, userMessageId, agentId: input.agent, message: input.message, model: input.model, effort: input.effort, sessionName: input.name, createdBySessionId,
        senderCredential: { credentialId: credential.credentialId, kind: credential.kind, contextId: credential.contextId, workspaceId: credential.workspaceId } }, undefined,
      tx => this.deps.credentials.assertCurrent(credential, tx));
    return { session: await this.getSession(credential, chatId), message: { id: userMessageId, createdBySessionId: result.createdBySessionId } };
  }
  async cancelSession(credential: CloudApiCredential, id: string) {
    const { workspace } = await this.session(credential, id);
    const { epoch } = await this.deps.store.api.status(credential, workspace.id, id);
    await this.deps.credentials.assertCurrent(credential);
    await this.deps.store.prompts.stop(workspace.id, credential.userId, id, epoch, undefined, credential.kind === "workspace_token" ? "agent" : "person");
    await this.touched(workspace.id);
    return this.sessionStatus(credential, id);
  }
  private async editSession(credential: CloudApiCredential, id: string, patch: { title?: string; archived?: boolean }) {
    const { workspace } = await this.session(credential, id);
    await this.deps.store.chatEdits.apply(credential, workspace.id, id, patch, tx => this.deps.credentials.assertCurrent(credential, tx));
    await this.touched(workspace.id);
    return this.getSession(credential, id);
  }
  renameSession(credential: CloudApiCredential, id: string, raw: unknown) {
    const { name } = apiInput(ApiSessionRenameSchema, raw);
    return this.editSession(credential, id, { title: name });
  }
  archiveSession(credential: CloudApiCredential, id: string, archived: boolean) {
    return this.editSession(credential, id, { archived });
  }
  async sendMessage(credential: CloudApiCredential, id: string, raw: unknown, sourceSessionId?: string) {
    const { saved, workspace } = await this.session(credential, id);
    const input = apiInput(ApiMessageSendSchema, raw);
    this.requirePrompts();
    const agent = CloudV2AgentSchema.safeParse(saved.row.agentId);
    if (!agent.success) throw new HttpError(409, "session_unavailable", "This session has no supported agent");
    await this.authorizePrompt(credential, workspace.id);
    const createdBySessionId = await this.deps.store.api.attribution(credential, sourceSessionId);
    const userMessageId = input.messageId ?? randomUUID();
    // A steer joins a running turn when the worker can still add to it; otherwise the worker queues it as the next turn.
    const { running } = await this.deps.store.api.status(credential, workspace.id, id);
    const result = await this.deps.store.prompts.enqueueApi(workspace.id, credential.userId, { chatId: id, userMessageId,
      agentId: agent.data, message: input.message, createdBySessionId, ...(running ? { mode: "steer" as const } : {}),
      senderCredential: { credentialId: credential.credentialId, kind: credential.kind, contextId: credential.contextId, workspaceId: credential.workspaceId },
      ...(typeof saved.row.model === "string" && saved.row.model ? { model: saved.row.model } : {}),
      ...(typeof saved.row.effort === "string" && saved.row.effort ? { effort: saved.row.effort } : {}) }, undefined,
    tx => this.deps.credentials.assertCurrent(credential, tx));
    return { replay: result.replay, message: { id: userMessageId, createdBySessionId: result.createdBySessionId,
      delivery: result.steer ? "steering" as const : "queued" as const } };
  }
  async activity(credential: CloudApiCredential, id: string, query: ActivityQuery, signal: AbortSignal) {
    const end = Date.now() + query.timeoutMs;
    const { workspace } = await this.session(credential, id);
    const events = query.revision !== undefined;
    const read = () => this.deps.store.api.activity(credential, workspace.id, id, query,
      tx => this.deps.credentials.assertCurrent(credential, tx));
    if (!query.timeoutMs) return read();
    // Subscribe before reading. A hint never carries authority or content, and no transaction spans the wait.
    const watch = this.observer.wait(activityKey(workspace.id, id, events), end - Date.now(), signal);
    try {
      const first = await read();
      if (events ? first.status.revision !== query.revision || first.hasMessages || first.changes.length
        : first.status.state !== "working") return first;
      await watch.wait;
      signal.throwIfAborted();
      return await read();
    } finally { watch.dispose(); }
  }

  async records(credential: CloudApiCredential, id: string, query: RecordQuery) {
    const { workspace } = await this.session(credential, id);
    return this.deps.store.api.records(credential, workspace.id, id, query,
      tx => this.deps.credentials.assertCurrent(credential, tx),
      tx => this.deps.store.prompts.ensureChat(tx, workspace.id, id));
  }

  async messages(credential: CloudApiCredential, id: string, query: unknown = {}) {
    const { workspace } = await this.session(credential, id);
    return this.deps.store.api.messages(credential, workspace.id, id, apiInput(ApiMessageListSchema, query));
  }
  async message(credential: CloudApiCredential, id: string, messageId: string) {
    const { workspace } = await this.session(credential, id);
    if (!CloudV2PromptIdSchema.safeParse(messageId).success) throw notFound();
    return this.deps.store.api.message(credential, workspace.id, id, messageId);
  }
}
