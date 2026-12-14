// Creating a workspace on a paired Mac is three host operations, each with its
// own operation id and receipt: `workspace.create` on the repository, then
// `chats.upsert` and `AGENT_PROMPT` on the new workspace. Each step completes
// or recovers on its own. A step whose outcome is unknown is followed up only
// by its own id (Check status, or a same-id retry once the host reports it
// unconfirmed): an earlier step that completed is never sent again, so a lost
// prompt acknowledgement can't create a second workspace. A Mac that becomes
// unavailable stops the sequence where it is; nothing falls back to This Mac.
import type { RemoteDestination } from "@zeros/protocol/remote-host";
import { remoteDraftKey, type RemoteCreateDrafts, type RemoteDraftScope } from "./remote-create-drafts";
import { remoteUncertainCard, type RemoteUncertainAction } from "./remote-uncertain-sends";

export type RemoteCallResult = { ok: boolean; reason?: string; result?: unknown; operationId?: string };

export interface RemoteCreateOps {
  operate(destination: RemoteDestination, operation: string, params: Record<string, unknown>): Promise<RemoteCallResult>;
  checkStatus(hostId: string, operationId: string): Promise<RemoteCallResult>;
  retry(hostId: string, operationId: string): Promise<RemoteCallResult>;
}

export type RemoteCreateStepName = "workspace" | "chat" | "prompt";
export const REMOTE_CREATE_STEPS: readonly RemoteCreateStepName[] = ["workspace", "chat", "prompt"];

/** What is known about a step whose send left but whose outcome didn't come back. */
export type RemoteStepEvidence = "sent" | "unconfirmed" | "accepted" | "unknown" | "may-have-run";

export type RemoteCreateStep =
  | { status: "todo" }
  | { status: "done"; operationId: string | null }
  /**
   * The host confirmed it, but this window can't read what it made (access
   * changed while it was out). It stays confirmed, never sent again, and the
   * steps that need its result wait until Check status, under access that may
   * see it, reads that result.
   */
  | { status: "confirmed"; operationId: string | null }
  | { status: "uncertain"; operationId: string; evidence: RemoteStepEvidence }
  /** The call was refused here (the window lost the host mid-call): it may have left, and nothing names it to follow up. */
  | { status: "interrupted" }
  | { status: "failed"; reason: string };

export interface RemoteCreateInput {
  hostId: string;
  repositoryId: string;
  /** The chat the host creates for this workspace; chosen here so every step names it. */
  chatId: string;
  prompt: string;
  baseBranch?: string;
  title?: string;
}

export type RemoteCreatePhase = "running" | "done" | "waiting" | "interrupted" | "failed" | "stopped";

/** A create in these phases still holds its scope: another create there waits for it to settle or be abandoned. */
const HOLDING: ReadonlySet<RemoteCreatePhase> = new Set(["running", "waiting", "interrupted"]);

export interface RemoteCreateState {
  input: RemoteCreateInput;
  workspaceId: string | null;
  turnId: string | null;
  steps: Record<RemoteCreateStepName, RemoteCreateStep>;
  phase: RemoteCreatePhase;
}

/** Refusals given before the host claimed any receipt: nothing ran. */
const NOT_STARTED = new Set(["invalid-request", "unknown-operation", "not-available", "invalid-params"]);
/** Each step's host operation: what the uncertain-send policy is decided by. */
const STEP_OPERATION: Record<RemoteCreateStepName, string> = { workspace: "workspace.create", chat: "chats.upsert", prompt: "AGENT_PROMPT" };
/** The most a host takes in one AGENT_PROMPT, in UTF-8 bytes. */
export const REMOTE_PROMPT_MAX_BYTES = 100_000;

/** Whether a prompt fits in one AGENT_PROMPT, by its UTF-8 size. */
export function remotePromptFits(prompt: string): boolean {
  return new TextEncoder().encode(prompt).byteLength <= REMOTE_PROMPT_MAX_BYTES;
}

/** The fixture agent is the only agent a host starts in this gate. */
const AGENT_ID = "fixture";

const isUuidRecord = (value: unknown, field: string): string | null => {
  if (typeof value !== "object" || value === null) return null;
  const candidate = (value as Record<string, unknown>)[field];
  return typeof candidate === "string" && candidate.length > 0 ? candidate : null;
};

/** How one send ended, from its result alone. */
export function classifySend(result: RemoteCallResult): RemoteCreateStep {
  if (result.ok) return { status: "done", operationId: result.operationId ?? null };
  const reason = result.reason ?? "failed";
  // Refused before it left (no id), or refused by the host before any receipt.
  if (result.operationId === undefined || NOT_STARTED.has(reason)) return { status: "failed", reason };
  // A failure the host recorded carries its error.
  if (reason === "failed" && (result as { error?: unknown }).error !== undefined) return { status: "failed", reason };
  if (reason === "uncertain") return { status: "uncertain", operationId: result.operationId, evidence: "sent" };
  if (reason === "outcome-unknown") return { status: "uncertain", operationId: result.operationId, evidence: "unknown" };
  return { status: "uncertain", operationId: result.operationId, evidence: "may-have-run" };
}

export class RemoteCreateFlow {
  private state: RemoteCreateState;
  private running: Promise<RemoteCreateState> | null = null;
  private readonly listeners = new Set<(state: RemoteCreateState) => void>();

  constructor(private readonly ops: RemoteCreateOps, input: RemoteCreateInput) {
    this.state = {
      input: { ...input },
      workspaceId: null,
      turnId: null,
      steps: {
        workspace: { status: "todo" },
        chat: { status: "todo" },
        // Without text there is nothing to send: the agent waits in the new chat.
        prompt: input.prompt.trim() ? { status: "todo" } : { status: "done", operationId: null },
      },
      phase: "running",
    };
  }

  snapshot(): RemoteCreateState {
    return { ...this.state, steps: { ...this.state.steps } };
  }

  subscribe(listener: (state: RemoteCreateState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Sends every step not yet done, in order; stops at the first that isn't confirmed. */
  run(): Promise<RemoteCreateState> {
    return this.exclusive(() => this.advance());
  }

  /**
   * Follows up every uncertain or confirmed-but-unread step by its own id,
   * then continues with the steps after it once its result is read. Never
   * sends a step again under a new id.
   */
  recover(): Promise<RemoteCreateState> {
    return this.exclusive(async () => {
      for (const name of REMOTE_CREATE_STEPS) {
        const step = this.state.steps[name];
        const operationId = step.status === "uncertain" || step.status === "confirmed" ? step.operationId : null;
        if (operationId === null) continue;
        if (!this.live()) break;
        const reply = await this.call(() => this.ops.checkStatus(this.state.input.hostId, operationId));
        // Not answered: the step stays as it was, followed up by its id next time.
        if (reply !== null) this.applyStatus(name, operationId, reply);
      }
      return this.advance();
    });
  }

  /**
   * What a step whose outcome is not known may offer, by the same policy as
   * every uncertain send (remote-uncertain-sends.ts): Check status when sent,
   * accepted or may have run; a same-id retry only when unconfirmed; Send
   * prompt as new only for the prompt, and only when its outcome is unknown.
   * The workspace and chat are never sent under a new id.
   */
  stepActions(name: RemoteCreateStepName): RemoteUncertainAction[] {
    const step = this.state.steps[name];
    // Confirmed: only its result is missing, so the only follow-up is reading it by its id.
    if (step.status === "confirmed") return step.operationId === null ? [] : ["check-status"];
    if (step.status !== "uncertain") return [];
    const { hostId, repositoryId } = this.state.input;
    const destination: RemoteDestination = name === "workspace" || this.state.workspaceId === null
      ? { kind: "repository", hostId, repositoryId }
      : { kind: "workspace", hostId, workspaceId: this.state.workspaceId };
    const send = { operationId: step.operationId, operation: STEP_OPERATION[name], status: step.evidence, sentAt: 0, destination };
    return remoteUncertainCard(send, true).actions;
  }

  /** Sends an unconfirmed step again with its original id and payload; nothing else may be retried. */
  retryStep(name: RemoteCreateStepName): Promise<RemoteCreateState> {
    return this.exclusive(async () => {
      const step = this.state.steps[name];
      if (step.status !== "uncertain" || !this.stepActions(name).includes("retry") || !this.live()) return this.snapshot();
      const reply = await this.call(() => this.ops.retry(this.state.input.hostId, step.operationId));
      if (reply !== null) this.applySend(name, reply);
      return this.advance();
    });
  }

  /**
   * The prompt only, under a new id, once the host reports its earlier send's
   * outcome unknown (it holds a receipt but can't say whether it ran). The
   * caller has shown the duplicate warning. A prompt that merely may have run
   * is followed up by Check status, never sent again; the workspace and chat
   * are never sent again at all.
   */
  sendPromptAsNew(): Promise<RemoteCreateState> {
    return this.exclusive(async () => {
      if (!this.stepActions("prompt").includes("send-as-new") || this.state.workspaceId === null || !this.live()) return this.snapshot();
      this.set("prompt", { status: "todo" });
      return this.advance();
    });
  }

  /** Stops the sequence for good (remote workspaces turned off, account changed, Mac forgotten). */
  stop(): void {
    if (this.state.phase === "done" || this.state.phase === "failed") return;
    this.state = { ...this.state, phase: "stopped" };
    this.emit();
  }

  private live(): boolean {
    return this.state.phase !== "stopped";
  }

  /** One host call; null when it was refused here instead of answered. */
  private async call(work: () => Promise<RemoteCallResult>): Promise<RemoteCallResult | null> {
    try {
      return await work();
    } catch {
      return null;
    }
  }

  private exclusive(work: () => Promise<RemoteCreateState>): Promise<RemoteCreateState> {
    const next = (this.running ?? Promise.resolve(this.state)).then(work, work);
    this.running = next.finally(() => {
      if (this.running === next) this.running = null;
    });
    return next;
  }

  private async advance(): Promise<RemoteCreateState> {
    for (const [index, name] of REMOTE_CREATE_STEPS.entries()) {
      if (!this.live()) return this.snapshot();
      const step = this.state.steps[name];
      if (step.status === "done") continue;
      if (step.status === "confirmed") {
        if (this.waitsOn(index)) return this.finish("waiting");
        continue;
      }
      if (step.status === "uncertain") return this.finish("waiting");
      if (step.status === "interrupted") return this.finish("interrupted");
      if (step.status === "failed") return this.finish("failed");
      const result = await this.call(() => this.send(name));
      if (result === null) {
        if (this.live()) this.set(name, { status: "interrupted" });
        return this.finish("interrupted");
      }
      this.applySend(name, result);
      const after = this.state.steps[name];
      if (after.status === "confirmed") {
        if (this.waitsOn(index)) return this.finish("waiting");
        continue;
      }
      if (after.status !== "done") return this.finish(after.status === "failed" ? "failed" : "waiting");
    }
    return this.finish("done");
  }

  /** Whether a step after this confirmed one still has to go: it may not until this one's result is read. */
  private waitsOn(index: number): boolean {
    return REMOTE_CREATE_STEPS.slice(index + 1).some(next => this.state.steps[next].status !== "done");
  }

  private send(name: RemoteCreateStepName): Promise<RemoteCallResult> {
    const { hostId, repositoryId, chatId, prompt, baseBranch, title } = this.state.input;
    if (name === "workspace") {
      // The prompt goes in its own step, so it is never folded into the create.
      return this.ops.operate({ kind: "repository", hostId, repositoryId }, "workspace.create", {
        agentId: AGENT_ID,
        ...(baseBranch ? { baseBranch } : {}),
      });
    }
    const workspaceId = this.state.workspaceId;
    if (workspaceId === null) return Promise.resolve({ ok: false, reason: "invalid-request" });
    const destination: RemoteDestination = { kind: "workspace", hostId, workspaceId };
    if (name === "chat") {
      return this.ops.operate(destination, "chats.upsert", {
        chat: { chatId, agentId: AGENT_ID, ...(title ? { title } : {}) },
      });
    }
    return this.ops.operate(destination, "AGENT_PROMPT", { chatId, prompt });
  }

  private applySend(name: RemoteCreateStepName, result: RemoteCallResult): void {
    if (!this.live()) return;
    const step = classifySend(result);
    if (step.status === "done" && !this.learn(name, result.result)) {
      // Confirmed, but this window can't see what it made (access changed while it was out): it stays confirmed.
      this.set(name, { status: "confirmed", operationId: result.operationId ?? null });
      return;
    }
    this.set(name, step);
  }

  private applyStatus(name: RemoteCreateStepName, operationId: string, reply: RemoteCallResult): void {
    if (!this.live() || !reply.ok) return;
    const status = reply.result as { state?: unknown; result?: unknown } | undefined;
    // A confirmed step is never taken back: only reading its result changes it.
    if (this.state.steps[name].status === "confirmed" && status?.state !== "succeeded") return;
    switch (status?.state) {
      case "succeeded":
        if (this.learn(name, status.result)) this.set(name, { status: "done", operationId });
        else this.set(name, { status: "confirmed", operationId });
        return;
      case "failed":
        this.set(name, { status: "failed", reason: "failed" });
        return;
      case "unconfirmed":
      case "accepted":
        this.set(name, { status: "uncertain", operationId, evidence: status.state });
        return;
      case "unknown":
      case "outcome-unknown":
        this.set(name, { status: "uncertain", operationId, evidence: "unknown" });
        return;
      default:
        return;
    }
  }

  /** Records what a confirmed step made; false when its result isn't there to read. */
  private learn(name: RemoteCreateStepName, result: unknown): boolean {
    if (name === "workspace") {
      const workspaceId = isUuidRecord(result, "workspaceId");
      if (workspaceId === null) return false;
      this.state = { ...this.state, workspaceId };
      return true;
    }
    if (name === "prompt") {
      const turnId = isUuidRecord(result, "turnId");
      if (turnId === null) return false;
      this.state = { ...this.state, turnId };
      return true;
    }
    // The chat id was chosen here; a confirmed upsert is all that is needed.
    return true;
  }

  private set(name: RemoteCreateStepName, step: RemoteCreateStep): void {
    this.state = { ...this.state, steps: { ...this.state.steps, [name]: step } };
    this.emit();
  }

  private finish(phase: RemoteCreatePhase): RemoteCreateState {
    if (this.live()) {
      this.state = { ...this.state, phase };
      this.emit();
    }
    return this.snapshot();
  }

  private emit(): void {
    const snapshot = this.snapshot();
    for (const listener of [...this.listeners]) listener(snapshot);
  }
}

/** The remote creates of this window, in memory, stopped together when remote workspaces turn off. */
export class RemoteCreates {
  private readonly flows = new Map<string, RemoteCreateFlow>();
  /** The one create each account, Mac and repository holds, by flow id. */
  private readonly intents = new Map<string, { id: string; scope: RemoteDraftScope }>();

  start(id: string, ops: RemoteCreateOps, input: RemoteCreateInput): RemoteCreateFlow {
    const existing = this.flows.get(id);
    if (existing) return existing;
    const flow = new RemoteCreateFlow(ops, input);
    this.flows.set(id, flow);
    return flow;
  }

  /**
   * Starts the one create for this scope. Null while an earlier create there
   * still runs, waits on an outcome or was interrupted: it holds the scope
   * until it settles (done, failed) or is abandoned.
   */
  begin(scope: RemoteDraftScope, id: string, ops: RemoteCreateOps, input: RemoteCreateInput): RemoteCreateFlow | null {
    if (this.holding(scope)) return null;
    const flow = this.start(id, ops, input);
    this.intents.set(remoteDraftKey(scope), { id, scope: { ...scope } });
    return flow;
  }

  /** The create holding this scope, if any. */
  holding(scope: RemoteDraftScope): RemoteCreateFlow | undefined {
    const key = remoteDraftKey(scope);
    const intent = this.intents.get(key);
    if (!intent) return undefined;
    const flow = this.flows.get(intent.id);
    if (flow && HOLDING.has(flow.snapshot().phase)) return flow;
    this.intents.delete(key);
    return undefined;
  }

  /** The person gave up on this scope's create: it sends nothing more and the scope is free. */
  abandon(scope: RemoteDraftScope): void {
    const key = remoteDraftKey(scope);
    const intent = this.intents.get(key);
    if (!intent) return;
    this.intents.delete(key);
    this.remove(intent.id);
  }

  /** Only this account's creates stay; the others stop and free their scopes. */
  retainAccount(account: string): void {
    for (const intent of [...this.intents.values()]) if (intent.scope.account !== account) this.abandon(intent.scope);
  }

  /** Creates on a Mac no longer paired stop: Forget, or main no longer lists it. */
  retainHosts(hostIds: ReadonlySet<string>): void {
    for (const flow of this.list()) if (!hostIds.has(flow.input.hostId)) this.stopHost(flow.input.hostId);
  }

  get(id: string): RemoteCreateFlow | undefined {
    return this.flows.get(id);
  }

  list(): RemoteCreateState[] {
    return [...this.flows.values()].map(flow => flow.snapshot());
  }

  remove(id: string): void {
    this.flows.get(id)?.stop();
    this.flows.delete(id);
  }

  stopHost(hostId: string): void {
    for (const [id, flow] of [...this.flows]) {
      if (flow.snapshot().input.hostId !== hostId) continue;
      flow.stop();
      this.flows.delete(id);
    }
    for (const [key, intent] of [...this.intents]) if (intent.scope.hostId === hostId) this.intents.delete(key);
  }

  stopAll(): void {
    for (const flow of this.flows.values()) flow.stop();
    this.flows.clear();
    this.intents.clear();
  }
}

/** Why a create on a Mac didn't start. */
export type RemoteCreateRefusal =
  /** An earlier create for this account, Mac and repository hasn't settled or been abandoned. */
  | "create-in-progress"
  /** The draft is over the host's prompt limit (REMOTE_PROMPT_MAX_BYTES); it is kept whole for the person to shorten. */
  | "prompt-too-long";

export type RemoteCreateStart = { ok: true; flow: RemoteCreateFlow } | { ok: false; reason: RemoteCreateRefusal };

export interface RemoteCreateStartDeps {
  ops: RemoteCreateOps;
  drafts: RemoteCreateDrafts;
  creates: RemoteCreates;
  /** A new lower-case UUID: the flow's own id and the chat's. */
  id: () => string;
}

/**
 * Starts the create for one scope (account, Mac, repository) with the text of
 * that scope's remote draft. It never takes text from the caller, so a Local
 * or Cloud draft reaches a Mac only through an explicit Copy text. One create
 * per scope at a time. The draft stays until the workspace operation has
 * left; a create refused or interrupted before that keeps it. Which Mac and
 * repository to use, and whether they can take a create now, is the caller's
 * to decide before this; nothing here falls back to This Mac or Cloud.
 */
export function startRemoteCreate(scope: RemoteDraftScope & { repositoryId: string }, deps: RemoteCreateStartDeps, title?: string): RemoteCreateStart {
  const prompt = deps.drafts.get(scope)?.text ?? "";
  // Checked before anything is sent: a workspace is never made for a prompt the host would refuse.
  if (!remotePromptFits(prompt)) return { ok: false, reason: "prompt-too-long" };
  const flow = deps.creates.begin(scope, deps.id(), deps.ops, {
    hostId: scope.hostId,
    repositoryId: scope.repositoryId,
    chatId: deps.id(),
    prompt,
    ...(title ? { title } : {}),
  });
  if (flow === null) return { ok: false, reason: "create-in-progress" };
  const release = flow.subscribe(state => {
    const workspace = state.steps.workspace.status;
    if (workspace === "done" || workspace === "confirmed" || workspace === "uncertain") {
      // The text now belongs to the sent create, unless the person changed the draft meanwhile.
      if (deps.drafts.get(scope)?.text === prompt) deps.drafts.delete(scope);
      release();
    } else if (state.phase !== "running") {
      release();
    }
  });
  // The flow answers a refused host call itself; this only keeps a stray rejection from going unhandled.
  flow.run().catch(() => undefined);
  return { ok: true, flow };
}
