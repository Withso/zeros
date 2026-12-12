import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  acceptRemoteOperation,
  authorizeRemote,
  authorizeRemoteAnswer,
  remoteOperationCapability,
  RemoteDestinationSchema,
  RemoteOperationRequestSchema,
  RemotePrincipalSchema,
  RemoteWorkspaceBindingSchema,
  type RemoteDenial,
  type RemoteEventScope,
  type RemoteGrant,
  type RemoteOperationLedger,
  type RemoteOperationOutcome,
  type RemotePendingAnswer,
  type RemotePrincipal,
  type RemoteResolvedTarget,
  type RemoteWorkspaceBinding,
} from "@zeros/protocol/remote-host";

/**
 * The gate 1 host adapter: the only path from an authenticated controller to
 * the host engine. It implements a deliberately narrow slice of the protocol's
 * operation registry; the registry is the most a controller may ever ask for,
 * this table is what the host actually offers today. Native workspace ids come
 * only from the host's binding store, and nothing returned to a controller
 * carries a native id or a host path.
 */

const uuid = z.uuid().refine(value => value === value.toLowerCase(), "Use the lowercase form of this id");
const text = (max: number) => z.string().max(max);
const branchName = z.string().min(1).max(255).regex(/^(?!-)[A-Za-z0-9._/-]+$/).refine(value => !value.includes(".."));

/** Agents the host may start. Gate 1 runs only the offline fixture. */
const HostAgentSchema = z.enum(["fixture"]);

const EmptyParams = z.object({}).strict();

const OPERATION_PARAMS = {
  "workspace.create": z.object({
    baseBranch: branchName.optional(),
    prompt: text(32_000).optional(),
    agentId: HostAgentSchema.optional(),
  }).strict(),
  "chats.upsert": z.object({
    chat: z.object({ chatId: uuid, title: text(512).optional(), agentId: HostAgentSchema.optional() }).strict(),
  }).strict(),
  AGENT_PROMPT: z.object({ chatId: uuid, prompt: z.string().min(1).max(100_000) }).strict(),
  AGENT_CANCEL: z.object({ chatId: uuid }).strict(),
} as const;

const READ_PARAMS = {
  "workspace.get": EmptyParams,
  "workspace.list": EmptyParams,
  "chats.list": EmptyParams,
} as const;

export type HostOperationName = keyof typeof OPERATION_PARAMS;
export type HostReadName = keyof typeof READ_PARAMS;

/** Every registered name this host serves. Anything else in the registry is refused as not available. */
export const HOST_IMPLEMENTED_OPERATIONS: readonly string[] = Object.freeze([
  ...Object.keys(OPERATION_PARAMS),
  ...Object.keys(READ_PARAMS),
].sort());

const isOperation = (name: string): name is HostOperationName => Object.hasOwn(OPERATION_PARAMS, name);
const isRead = (name: string): name is HostReadName => Object.hasOwn(READ_PARAMS, name);

/** What the engine exposes to the adapter. Every id here is native and stays on the host. */
export interface HostEnginePort {
  createWorkspace(input: { repositoryId: string; baseBranch?: string; prompt?: string; agentId?: string }): Promise<{ nativeWorkspaceId: string }>;
  getWorkspace(nativeWorkspaceId: string): Promise<HostWorkspaceView | null>;
  /** The native workspace a chat belongs to, or null for an unknown chat. */
  chatWorkspace(chatId: string): Promise<string | null>;
  listChats(nativeWorkspaceId: string): Promise<HostChatView[]>;
  upsertChat(nativeWorkspaceId: string, chat: { chatId: string; title?: string; agentId?: string }): Promise<HostChatView>;
  startTurn(input: { nativeWorkspaceId: string; chatId: string; turnId: string; prompt: string }): Promise<void>;
  cancelTurn(input: { nativeWorkspaceId: string; chatId: string }): Promise<{ cancelled: boolean }>;
  answer(input: { providerRequestId: string; kind: "permission" | "question"; response: HostAnswerResponse }): Promise<boolean>;
}

export interface HostWorkspaceView {
  branch: string;
  title: string | null;
  status: string;
}

export interface HostChatView {
  chatId: string;
  title: string | null;
  agentId: string | null;
  updatedAt: number;
}

export type HostAnswerResponse = { decision: "allow" | "deny" } | { text: string };

/** Agent activity the engine reports for a turn the adapter started. */
export type HostAgentEvent =
  | { kind: "text"; turnId: string; text: string }
  | { kind: "permission"; turnId: string; providerRequestId: string; title: string }
  | { kind: "question"; turnId: string; providerRequestId: string; prompt: string }
  | { kind: "done"; turnId: string; stopReason: "end_turn" | "cancelled" };

/** What a controller may see of agent activity: remote ids only. */
export type RemoteHostEvent =
  | { kind: "text"; workspaceId: string; chatId: string; turnId: string; text: string }
  | { kind: "permission"; workspaceId: string; chatId: string; turnId: string; requestId: string; resolverEpoch: number; title: string }
  | { kind: "question"; workspaceId: string; chatId: string; turnId: string; requestId: string; resolverEpoch: number; prompt: string }
  | { kind: "done"; workspaceId: string; chatId: string; turnId: string; stopReason: "end_turn" | "cancelled" };

export type HostRefusal = RemoteDenial | "not-available" | "invalid-params" | "outcome-unknown" | "failed";

export type HostResult =
  | { ok: true; result: unknown; replayed?: true }
  | { ok: false; reason: HostRefusal; error?: { code: string; message: string } };

export interface HostAdapterDeps {
  hostId: string;
  profileId: string;
  ledger: RemoteOperationLedger;
  bindings: {
    get(workspaceId: string): RemoteWorkspaceBinding | undefined;
    list(hostId: string, profileId: string): RemoteWorkspaceBinding[];
    create(binding: Omit<RemoteWorkspaceBinding, "generation">): RemoteWorkspaceBinding;
  };
  port: HostEnginePort;
  /** The current grant of one controller on this host profile. */
  grant: (controllerId: string) => RemoteGrant | undefined;
  /** Receives every event before any grant filtering; the transport filters with remoteEventVisible. */
  publish?: (scope: RemoteEventScope, event: RemoteHostEvent) => void;
  digest?: (canonical: string) => string;
  now?: () => number;
  newId?: () => string;
}

/** Fixed, path-free error text for stored outcomes. */
const FAILURES = {
  "chat-not-in-workspace": "That chat belongs to another workspace.",
  "binding-failed": "The host created the workspace but could not record it.",
  "host-operation-failed": "The host could not complete this operation.",
} as const;
type FailureCode = keyof typeof FAILURES;

class HostFailure extends Error {
  constructor(readonly failure: FailureCode) {
    super(FAILURES[failure]);
  }
}

const failureOutcome = (error: unknown): RemoteOperationOutcome => {
  const code: FailureCode = error instanceof HostFailure ? error.failure : "host-operation-failed";
  return { error: { code, message: FAILURES[code] } };
};

type Turn = {
  turnId: string;
  workspaceId: string;
  chatId: string;
  repositoryId: string;
  nativeWorkspaceId: string;
  bindingGeneration: number;
  ownerId: string;
  grantEpoch: number;
};

type Pending = RemotePendingAnswer & { providerRequestId: string; chatId: string };

const ReadEnvelopeSchema = z.object({
  principal: RemotePrincipalSchema,
  operation: z.string().min(1).max(128),
  destination: RemoteDestinationSchema.optional(),
  params: z.unknown().optional(),
}).strict();

const AnswerEnvelopeSchema = z.object({
  principal: RemotePrincipalSchema,
  answer: z.object({
    destination: z.object({ hostId: uuid, workspaceId: uuid }).strict(),
    requestId: uuid,
    resolverEpoch: z.number().int().positive().safe(),
    turnId: uuid,
    kind: z.enum(["permission", "question"]),
  }).strict(),
  response: z.union([
    z.object({ decision: z.enum(["allow", "deny"]) }).strict(),
    z.object({ text: z.string().max(4096) }).strict(),
  ]),
}).strict();

const samePrincipal = (a: RemotePrincipal, b: RemotePrincipal) =>
  a.hostId === b.hostId && a.profileId === b.profileId && a.controllerId === b.controllerId && a.grantEpoch === b.grantEpoch;

const refuse = (reason: HostRefusal): HostResult => ({ ok: false, reason });

export class HostAdapter {
  private readonly turns = new Map<string, Turn>();
  private readonly pending = new Map<string, Pending>();
  private readonly digest: (canonical: string) => string;
  private readonly now: () => number;
  private readonly newId: () => string;

  constructor(private readonly deps: HostAdapterDeps) {
    this.digest = deps.digest ?? (input => createHash("sha256").update(input).digest("hex"));
    this.now = deps.now ?? Date.now;
    this.newId = deps.newId ?? randomUUID;
  }

  /**
   * A state-changing operation. `session` is the authenticated controller,
   * never read from the request. Unsupported operations and malformed params
   * are refused before a receipt is claimed, so they never reach the engine.
   */
  async operate(session: RemotePrincipal, input: unknown, params: unknown): Promise<HostResult> {
    const parsed = RemoteOperationRequestSchema.safeParse(input);
    if (!parsed.success) return refuse("invalid-request");
    const request = parsed.data;
    if (!isOperation(request.operation))
      return refuse(remoteOperationCapability(request.operation) ? "not-available" : "unknown-operation");
    const checked = OPERATION_PARAMS[request.operation].safeParse(params ?? {});
    if (!checked.success) return refuse("invalid-params");
    if (session.hostId !== this.deps.hostId || session.profileId !== this.deps.profileId) return refuse("wrong-host");

    const decision = await acceptRemoteOperation({
      ledger: this.deps.ledger,
      input,
      params,
      authenticated: session,
      grant: () => this.deps.grant(session.controllerId),
      binding: workspaceId => this.deps.bindings.get(workspaceId),
      digest: this.digest,
      now: this.now,
    });
    switch (decision.action) {
      case "reject":
        return refuse(decision.reason);
      case "report-unknown":
        return refuse("outcome-unknown");
      case "replay": {
        const outcome = decision.receipt.outcome;
        if (outcome?.error) return { ok: false, reason: "failed", error: outcome.error };
        return { ok: true, result: outcome?.result ?? null, replayed: true };
      }
      case "execute":
        break;
    }

    let outcome: RemoteOperationOutcome;
    try {
      const destinationWorkspace = request.destination.kind === "workspace" ? request.destination.workspaceId : null;
      outcome = { result: await this.execute(request.operation, checked.data, decision.target, session, destinationWorkspace) as RemoteOperationOutcome["result"] };
    } catch (error) {
      outcome = failureOutcome(error);
    }
    await this.deps.ledger.settle(request.operationId, outcome.error ? "failed" : "succeeded", this.now(), outcome);
    return outcome.error ? { ok: false, reason: "failed", error: outcome.error } : { ok: true, result: outcome.result ?? null };
  }

  /** A read. Reads claim no receipt; each is authorized against the current grant and binding. */
  async read(session: RemotePrincipal, input: unknown): Promise<HostResult> {
    const parsed = ReadEnvelopeSchema.safeParse(input);
    if (!parsed.success) return refuse("invalid-request");
    const { principal, operation, destination, params } = parsed.data;
    if (!samePrincipal(principal, session)) return refuse("identity-changed");
    if (!isRead(operation)) return refuse(remoteOperationCapability(operation) ? "not-available" : "unknown-operation");
    if (!READ_PARAMS[operation].safeParse(params ?? {}).success) return refuse("invalid-params");
    if (session.hostId !== this.deps.hostId || session.profileId !== this.deps.profileId) return refuse("wrong-host");
    const grant = this.deps.grant(session.controllerId);
    const now = this.now();

    if (operation === "workspace.list") {
      if (destination) return refuse("invalid-request");
      const visible = this.deps.bindings.list(this.deps.hostId, this.deps.profileId)
        .filter(binding => authorizeRemote(grant, session, binding.repositoryId, "read", now).ok);
      const workspaces = [];
      for (const binding of visible) {
        const view = await this.deps.port.getWorkspace(binding.nativeWorkspaceId);
        if (view) workspaces.push(workspaceResult(binding.workspaceId, view));
      }
      return { ok: true, result: { workspaces } };
    }

    if (destination?.kind !== "workspace") return refuse("invalid-request");
    if (destination.hostId !== session.hostId) return refuse("wrong-host");
    const binding = this.trustedBinding(destination.workspaceId);
    if (!binding) return refuse("unknown-workspace");
    const authorized = authorizeRemote(grant, session, binding.repositoryId, "read", now);
    if (!authorized.ok) return refuse(authorized.reason);

    if (operation === "workspace.get") {
      const view = await this.deps.port.getWorkspace(binding.nativeWorkspaceId);
      return view ? { ok: true, result: workspaceResult(binding.workspaceId, view) } : refuse("unknown-workspace");
    }
    const chats = await this.deps.port.listChats(binding.nativeWorkspaceId);
    const owned = [];
    for (const chat of chats) {
      if (await this.deps.port.chatWorkspace(chat.chatId) === binding.nativeWorkspaceId) owned.push(chatResult(chat));
    }
    return { ok: true, result: { chats: owned } };
  }

  /** A permission or question answer: only the turn's owner, for the exact pending request and binding. */
  async answer(session: RemotePrincipal, input: unknown): Promise<HostResult> {
    const parsed = AnswerEnvelopeSchema.safeParse(input);
    if (!parsed.success) return refuse("invalid-request");
    const { principal, answer, response } = parsed.data;
    if (!samePrincipal(principal, session)) return refuse("identity-changed");
    const pending = this.pending.get(answer.requestId);
    if (!pending) return refuse("wrong-request");
    if (("decision" in response) !== (pending.kind === "permission")) return refuse("wrong-kind");
    const decision = authorizeRemoteAnswer(
      this.deps.grant(session.controllerId), session, pending, answer,
      this.deps.bindings.get(answer.destination.workspaceId), this.now(),
    );
    if (!decision.ok) return refuse(decision.reason);
    this.pending.delete(answer.requestId);
    const delivered = await this.deps.port.answer({ providerRequestId: pending.providerRequestId, kind: pending.kind, response });
    return delivered ? { ok: true, result: { answered: true } } : refuse("wrong-request");
  }

  /** The engine reports agent activity here; it is mapped to remote ids before anyone sees it. */
  onAgentEvent(event: HostAgentEvent): void {
    const turn = this.turns.get(event.turnId);
    if (!turn) return;
    const base = { workspaceId: turn.workspaceId, chatId: turn.chatId, turnId: turn.turnId };
    const scope = (kind: RemoteEventScope["kind"]): RemoteEventScope => ({
      hostId: this.deps.hostId, profileId: this.deps.profileId, repositoryId: turn.repositoryId, kind, turnOwnerId: turn.ownerId,
    });
    switch (event.kind) {
      case "text":
        this.deps.publish?.(scope("transcript"), { kind: "text", ...base, text: event.text });
        return;
      case "permission":
      case "question": {
        const requestId = this.newId();
        this.pending.set(requestId, {
          requestId, kind: event.kind, workspaceId: turn.workspaceId, repositoryId: turn.repositoryId,
          nativeWorkspaceId: turn.nativeWorkspaceId, bindingGeneration: turn.bindingGeneration,
          turnId: turn.turnId, turnOwnerId: turn.ownerId, grantEpoch: turn.grantEpoch, resolverEpoch: 1,
          providerRequestId: event.providerRequestId, chatId: turn.chatId,
        });
        this.deps.publish?.(scope(event.kind), event.kind === "permission"
          ? { kind: "permission", ...base, requestId, resolverEpoch: 1, title: event.title }
          : { kind: "question", ...base, requestId, resolverEpoch: 1, prompt: event.prompt });
        return;
      }
      case "done":
        for (const [id, pending] of this.pending) if (pending.turnId === turn.turnId) this.pending.delete(id);
        this.turns.delete(turn.turnId);
        this.deps.publish?.(scope("transcript"), { kind: "done", ...base, stopReason: event.stopReason });
    }
  }

  private trustedBinding(workspaceId: string): RemoteWorkspaceBinding | undefined {
    const found = this.deps.bindings.get(workspaceId);
    const binding = found && RemoteWorkspaceBindingSchema.safeParse(found).success ? found : undefined;
    return binding && binding.workspaceId === workspaceId && binding.hostId === this.deps.hostId &&
      binding.profileId === this.deps.profileId ? binding : undefined;
  }

  private async requireChatIn(chatId: string, nativeWorkspaceId: string): Promise<void> {
    if (await this.deps.port.chatWorkspace(chatId) !== nativeWorkspaceId) throw new HostFailure("chat-not-in-workspace");
  }

  private async execute(
    operation: HostOperationName,
    params: unknown,
    target: RemoteResolvedTarget,
    session: RemotePrincipal,
    workspaceId: string | null,
  ): Promise<unknown> {
    if (operation === "workspace.create") {
      if (target.kind !== "repository") throw new HostFailure("host-operation-failed");
      const input = params as z.infer<(typeof OPERATION_PARAMS)["workspace.create"]>;
      const created = await this.deps.port.createWorkspace({ repositoryId: target.repositoryId, ...input });
      const remoteId = this.newId();
      try {
        this.deps.bindings.create({
          workspaceId: remoteId, hostId: this.deps.hostId, profileId: this.deps.profileId,
          repositoryId: target.repositoryId, nativeWorkspaceId: created.nativeWorkspaceId,
        });
      } catch {
        throw new HostFailure("binding-failed");
      }
      return { workspaceId: remoteId };
    }
    if (target.kind !== "workspace" || !workspaceId) throw new HostFailure("host-operation-failed");
    const native = target.nativeWorkspaceId;

    if (operation === "chats.upsert") {
      const { chat } = params as z.infer<(typeof OPERATION_PARAMS)["chats.upsert"]>;
      const owner = await this.deps.port.chatWorkspace(chat.chatId);
      if (owner !== null && owner !== native) throw new HostFailure("chat-not-in-workspace");
      return { chat: chatResult(await this.deps.port.upsertChat(native, chat)) };
    }
    if (operation === "AGENT_PROMPT") {
      const { chatId, prompt } = params as z.infer<(typeof OPERATION_PARAMS)["AGENT_PROMPT"]>;
      await this.requireChatIn(chatId, native);
      const turnId = this.newId();
      // Recorded before the provider starts: a provider may raise its first
      // prompt synchronously, and that prompt belongs to this turn's owner.
      this.turns.set(turnId, {
        turnId, workspaceId, chatId, repositoryId: target.repositoryId, nativeWorkspaceId: native,
        bindingGeneration: target.bindingGeneration, ownerId: session.controllerId, grantEpoch: session.grantEpoch,
      });
      try {
        await this.deps.port.startTurn({ nativeWorkspaceId: native, chatId, turnId, prompt });
      } catch (error) {
        this.turns.delete(turnId);
        throw error;
      }
      return { turnId };
    }
    const { chatId } = params as z.infer<(typeof OPERATION_PARAMS)["AGENT_CANCEL"]>;
    await this.requireChatIn(chatId, native);
    return await this.deps.port.cancelTurn({ nativeWorkspaceId: native, chatId });
  }
}

/** Explicit field lists: whatever else the engine returns stays on the host. */
function workspaceResult(workspaceId: string, view: HostWorkspaceView) {
  return { workspaceId, branch: view.branch, title: view.title, status: view.status };
}

function chatResult(chat: HostChatView) {
  return { chatId: chat.chatId, title: chat.title, agentId: chat.agentId, updatedAt: chat.updatedAt };
}
