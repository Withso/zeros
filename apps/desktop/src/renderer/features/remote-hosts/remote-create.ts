// Creating a workspace on a paired Mac is three host operations, each with its
// own operation id and receipt: `workspace.create` on the repository, then
// `chats.upsert` and `AGENT_PROMPT` on the new workspace. Each step completes
// or recovers on its own. A step whose outcome is unknown is followed up only
// by its own id (Check status, or a same-id retry once the host reports it
// unconfirmed): an earlier step that completed is never sent again, so a lost
// prompt acknowledgement can't create a second workspace. A step the host
// confirmed but whose result this window can't read is settled on the
// controller, so nothing can read it later: the create ends there, truthfully,
// and holds its scope until the person lets it go. A Mac that becomes
// unavailable stops the sequence where it is; nothing falls back to This Mac.
import { REMOTE_AGENT_CAPABILITIES, type RemoteAgentProvider } from "@zeros/protocol/remote-agents";
import type { RemoteDestination } from "@zeros/protocol/remote-host";
import type { RemoteContinuedBranch } from "@zeros/protocol/remote-host-github";
import type { RemoteHostBridge, RemoteHostView } from "../../platform/bridge/remote-host-bridge";
import { RemoteRefusedError } from "../../platform/bridge/remote-unavailable";
import { remoteDraftKey, type RemoteCreateDrafts, type RemoteDraftScope } from "./remote-create-drafts";
import { remoteUncertainCard, type RemoteUncertainAction } from "./remote-uncertain-sends";

export type RemoteCallResult = { ok: boolean; reason?: string; result?: unknown; operationId?: string; started?: false; error?: { code: string } };

export interface RemoteCreateOps {
  /** Only offline fixture callers omit the admitted host and its inventory. */
  host?(hostId: string): Pick<RemoteHostView, "hostId" | "connected" | "pairing" | "grant"> | undefined;
  agents?: RemoteHostBridge["agents"];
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
   * changed while it was out). It stays confirmed and is never sent again.
   * The controller keeps nothing about a settled send, so there is no Check
   * status for it: the steps that need its result never go (phase
   * `unreadable`).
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
  agentId?: RemoteAgentProvider;
  /** Only the workspace, for somebody who may run no agent there. */
  empty?: true;
  baseBranch?: string;
  /** The branch on GitHub that it goes on with, in place of a new one from `baseBranch`. */
  continues?: RemoteContinuedBranch;
  title?: string;
}

/**
 * `unreadable`: a step the host confirmed can't be read here and a later step
 * needs its result. Final: nothing more is sent. The host did make it (a
 * workspace, a chat), so another create for the same scope waits until the
 * person lets this one go, rather than making a second one unasked.
 */
export type RemoteCreatePhase = "running" | "done" | "waiting" | "interrupted" | "unreadable" | "failed" | "stopped";

/** A create in these phases still holds its scope: another create there waits for it to settle or be abandoned. */
const HOLDING: ReadonlySet<RemoteCreatePhase> = new Set(["running", "waiting", "interrupted", "unreadable"]);

export interface RemoteCreateState {
  readonly input: Readonly<RemoteCreateInput>;
  readonly workspaceId: string | null;
  readonly turnId: string | null;
  readonly steps: Readonly<Record<RemoteCreateStepName, Readonly<RemoteCreateStep>>>;
  readonly phase: RemoteCreatePhase;
}

/** Refusals given before the host claimed any receipt: nothing ran. */
const NOT_STARTED = new Set(["invalid-request", "unknown-operation", "not-available", "invalid-params"]);
/** Each step's host operation: what the uncertain-send policy is decided by. */
const STEP_OPERATION: Record<RemoteCreateStepName, string> = { workspace: "workspace.create", chat: "chats.upsert", prompt: "AGENT_PROMPT" };
/** The most a host takes in one AGENT_PROMPT, in UTF-8 bytes. */
export const REMOTE_PROMPT_MAX_BYTES = 100_000;
/** The longest chat title a host takes in chats.upsert, in UTF-16 code units (its schema's string length). */
export const REMOTE_TITLE_MAX_LENGTH = 512;

/** Whether a prompt fits in one AGENT_PROMPT, by its UTF-8 size. */
export function remotePromptFits(prompt: string): boolean {
  return new TextEncoder().encode(prompt).byteLength <= REMOTE_PROMPT_MAX_BYTES;
}

const FIXTURE_AGENT = "fixture";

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
  if (result.started === false || result.operationId === undefined || NOT_STARTED.has(reason)) return { status: "failed", reason };
  // A failure the host recorded carries its error.
  if (reason === "failed" && result.error) return { status: "failed", reason: result.error.code };
  if (reason === "uncertain") return { status: "uncertain", operationId: result.operationId, evidence: "sent" };
  if (reason === "outcome-unknown") return { status: "uncertain", operationId: result.operationId, evidence: "unknown" };
  return { status: "uncertain", operationId: result.operationId, evidence: "may-have-run" };
}

export class RemoteCreateFlow {
  private state: RemoteCreateState;
  private readonly pairing: string | undefined;
  private running: Promise<RemoteCreateState> | null = null;
  private readonly listeners = new Set<(state: RemoteCreateState) => void>();

  constructor(private readonly ops: RemoteCreateOps, input: RemoteCreateInput) {
    this.pairing = ops.host?.(input.hostId)?.pairing;
    // Frozen copies throughout: what a caller passed in or was handed back can't change what is sent.
    this.state = Object.freeze({
      input: Object.freeze({ ...input }),
      workspaceId: null,
      turnId: null,
      steps: Object.freeze({
        workspace: Object.freeze({ status: "todo" as const }),
        chat: Object.freeze(input.empty ? { status: "done" as const, operationId: null } : { status: "todo" as const }),
        // Without text there is nothing to send: the agent waits in the new chat.
        prompt: Object.freeze(input.prompt.trim() ? { status: "todo" as const } : { status: "done" as const, operationId: null }),
      }),
      phase: "running",
    });
  }

  snapshot(): RemoteCreateState {
    return this.state;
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
   * Follows up every uncertain step by its own id, then continues with the
   * steps after it once its result is read. Never sends a step again under a
   * new id. A confirmed step is not asked about: the controller settled it.
   */
  recover(): Promise<RemoteCreateState> {
    return this.exclusive(async () => {
      if (this.state.phase === "waiting") this.enter("running");
      for (const name of REMOTE_CREATE_STEPS) {
        const step = this.state.steps[name];
        if (step.status !== "uncertain") continue;
        const { operationId } = step;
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
    // A confirmed step has nothing to follow up: the controller keeps nothing about a settled send.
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
      this.enter("running");
      const reply = await this.call(() => this.send(name, step.operationId));
      // A retry refused here (no id: revalidating, not connected, expired) never left: the step keeps its id and evidence.
      if (reply !== null && (reply.ok || reply.operationId !== undefined)) this.applySend(name, reply);
      return this.advance();
    });
  }

  /**
   * The prompt only, under a new id, once the host reports its earlier send's
   * outcome unknown (it holds a receipt but can't say whether it ran). The
   * caller has shown the duplicate warning for the send `acknowledged` names;
   * if that send is no longer the prompt's (a new send since, even one whose
   * outcome is unknown too), nothing is sent and the person decides again. A
   * prompt that merely may have run is followed up by Check status, never sent
   * again; the workspace and chat are never sent again at all.
   */
  sendPromptAsNew(acknowledged: string): Promise<RemoteCreateState> {
    return this.exclusive(async () => {
      const step = this.state.steps.prompt;
      if (step.status !== "uncertain" || step.operationId !== acknowledged) return this.snapshot();
      if (!this.stepActions("prompt").includes("send-as-new") || this.state.workspaceId === null || !this.live()) return this.snapshot();
      this.enter("running");
      this.set("prompt", { status: "todo" });
      return this.advance();
    });
  }

  /**
   * Goes on after a refused chat or prompt: the host said it did not happen,
   * and the workspace is already there. A refused workspace is another
   * create, which the person starts anew.
   */
  again(change: Partial<Pick<RemoteCreateInput, "agentId" | "title">> = {}): Promise<RemoteCreateState> {
    return this.exclusive(async () => {
      if (this.state.workspaceId === null || !this.live()) return this.snapshot();
      // The refused chat never came to be, so the next one may be another agent's.
      if (this.state.steps.chat.status === "failed") this.state = Object.freeze({ ...this.state, input: Object.freeze({ ...this.state.input, ...change }) });
      this.enter("running");
      for (const name of ["chat", "prompt"] as const) if (this.state.steps[name].status === "failed") this.set(name, { status: "todo" });
      return this.advance();
    });
  }

  /** Stops the sequence for good (remote workspaces turned off, account changed, Mac forgotten). */
  stop(): void {
    if (this.state.phase === "done" || this.state.phase === "failed") return;
    this.state = Object.freeze({ ...this.state, phase: "stopped" });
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
    const tracked: Promise<RemoteCreateState> = next.finally(() => {
      if (this.running === tracked) this.running = null;
    });
    // The caller gets `next` and its rejection; this copy only tracks the queue.
    tracked.catch(() => undefined);
    this.running = tracked;
    return next;
  }

  /** Whether a call is still queued or running (tests). */
  get busy(): boolean {
    return this.running !== null;
  }

  private async advance(): Promise<RemoteCreateState> {
    for (const [index, name] of REMOTE_CREATE_STEPS.entries()) {
      if (!this.live()) return this.snapshot();
      const step = this.state.steps[name];
      if (step.status === "done") continue;
      if (step.status === "confirmed") {
        if (this.waitsOn(index)) return this.enter("unreadable");
        continue;
      }
      if (step.status === "uncertain") return this.enter("waiting");
      if (step.status === "interrupted") return this.enter("interrupted");
      if (step.status === "failed") return this.enter("failed");
      const result = await this.call(() => this.send(name));
      if (result === null) {
        if (this.live()) this.set(name, { status: "interrupted" });
        return this.enter("interrupted");
      }
      this.applySend(name, result);
      const after = this.state.steps[name];
      if (after.status === "confirmed") {
        if (this.waitsOn(index)) return this.enter("unreadable");
        continue;
      }
      if (after.status !== "done") return this.enter(after.status === "failed" ? "failed" : "waiting");
    }
    return this.enter("done");
  }

  /** Whether a step after this confirmed one still has to go: it may not until this one's result is read. */
  private waitsOn(index: number): boolean {
    return REMOTE_CREATE_STEPS.slice(index + 1).some(next => this.state.steps[next].status !== "done");
  }

  private admitted(): boolean {
    const { hostId, repositoryId } = this.state.input;
    const host = this.ops.host?.(hostId);
    if (!host?.connected || host.hostId !== hostId || !this.pairing || host.pairing !== this.pairing) return false;
    const caps = host.grant.repositories[repositoryId];
    return Array.isArray(caps) && (this.state.input.empty ? caps.includes("create-workspace") : REMOTE_AGENT_CAPABILITIES.every(cap => caps.includes(cap)));
  }

  private async send(name: RemoteCreateStepName, retryId?: string): Promise<RemoteCallResult> {
    const { hostId, repositoryId, chatId, prompt, baseBranch, continues, title, agentId, empty } = this.state.input;
    const fixture = agentId === undefined && !empty && !this.ops.agents && !this.ops.host;
    if (!fixture) {
      const unavailable = { ok: false, reason: "agent-unavailable" };
      if (empty) {
        if (!this.admitted()) return { ok: false, reason: "not-available" };
      } else if (!agentId || !this.ops.agents || !this.admitted()) return unavailable;
      if (name === "workspace" && !empty) {
        // The host's allowed flag includes session support. A login alone cannot make a provider selectable.
        const list = await this.ops.agents!(hostId, { refresh: true }).catch(error => error instanceof RemoteRefusedError && error.reason === "no-space" ? error.reason : null);
        if (list === "no-space") return { ok: false, reason: list };
        const row = list?.agents.find(agent => agent.provider === agentId);
        if (!row?.allowed || !row.runtime?.supported || row.unavailable.length ||
            (row.signIn !== "signed-in" && row.signIn !== "configured") || !this.live() || !this.admitted()) return unavailable;
      }
    }
    if (retryId !== undefined) return this.ops.retry(hostId, retryId);
    if (name === "workspace") {
      // The prompt goes in its own step, so it is never folded into the create.
      return this.ops.operate({ kind: "repository", hostId, repositoryId }, "workspace.create", {
        ...(!empty && { agentId: agentId ?? FIXTURE_AGENT }),
        ...(baseBranch ? { baseBranch } : {}),
        ...(continues && { continues }),
      });
    }
    const workspaceId = this.state.workspaceId;
    if (workspaceId === null) return { ok: false, reason: "invalid-request" };
    const destination: RemoteDestination = { kind: "workspace", hostId, workspaceId };
    if (name === "chat") {
      return this.ops.operate(destination, "chats.upsert", {
        chat: { chatId, agentId: agentId ?? FIXTURE_AGENT, ...(title ? { title } : {}) },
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
    switch (status?.state) {
      case "queued":
      case "running":
        if (name !== "prompt") return;
        if (status.state === "running") this.learn(name, status);
        this.set(name, { status: "done", operationId });
        return;
      case "dropped":
        if (name === "prompt") this.set(name, { status: "failed", reason: "dropped" });
        return;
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
      this.state = Object.freeze({ ...this.state, workspaceId });
      return true;
    }
    if (name === "prompt") {
      const turnId = isUuidRecord(result, "turnId");
      if (turnId === null) return false;
      this.state = Object.freeze({ ...this.state, turnId });
      return true;
    }
    // Only the legacy fixture can omit its agent id. Never send a prompt to a different provider.
    const chat = typeof result === "object" && result !== null ? (result as { chat?: unknown }).chat : undefined;
    const { chatId, agentId } = this.state.input;
    if (isUuidRecord(chat, "chatId") !== chatId) return false;
    const actual = (chat as { agentId?: unknown }).agentId;
    return agentId === undefined ? actual === undefined || actual === FIXTURE_AGENT : actual === agentId;
  }

  private set(name: RemoteCreateStepName, step: RemoteCreateStep): void {
    this.state = Object.freeze({ ...this.state, steps: Object.freeze({ ...this.state.steps, [name]: Object.freeze({ ...step }) }) });
    this.emit();
  }

  private enter(phase: RemoteCreatePhase): RemoteCreateState {
    if (this.live()) {
      this.state = Object.freeze({ ...this.state, phase });
      this.emit();
    }
    return this.snapshot();
  }

  private emit(): void {
    const snapshot = this.snapshot();
    for (const listener of [...this.listeners]) listener(snapshot);
  }
}

/**
 * The remote creates of this window, in memory, stopped together when remote
 * workspaces turn off. Every create belongs to the scope (account, Mac,
 * repository) it was started for: an account change drops every create of
 * the other accounts, finished or not, so none of their prompts stays
 * readable, and a scope keeps at most its latest create.
 */
export class RemoteCreates {
  private readonly flows = new Map<string, { flow: RemoteCreateFlow; scope: Readonly<RemoteDraftScope> }>();

  /**
   * Starts the one create for this scope. Null while an earlier create there
   * still runs, waits on an outcome, was interrupted or can't be read: it
   * holds the scope until it settles (done, failed) or is abandoned. A settled
   * create there is dropped.
   */
  begin(scope: RemoteDraftScope, id: string, ops: RemoteCreateOps, input: RemoteCreateInput): RemoteCreateFlow | null {
    if (this.holding(scope) || this.flows.has(id)) return null;
    const owner = Object.freeze({ account: scope.account, hostId: scope.hostId, repositoryId: scope.repositoryId });
    this.dropWhere(entry => remoteDraftKey(entry.scope) === remoteDraftKey(owner));
    const flow = new RemoteCreateFlow(ops, input);
    this.flows.set(id, { flow, scope: owner });
    return flow;
  }

  /** The create holding this scope, if any. */
  holding(scope: RemoteDraftScope): RemoteCreateFlow | undefined {
    const key = remoteDraftKey(scope);
    for (const { flow, scope: owner } of this.flows.values())
      if (remoteDraftKey(owner) === key && HOLDING.has(flow.snapshot().phase)) return flow;
    return undefined;
  }

  /** The latest create for this scope, settled or not. */
  latest(scope: RemoteDraftScope): RemoteCreateFlow | undefined {
    const key = remoteDraftKey(scope);
    return [...this.flows.values()].find(entry => remoteDraftKey(entry.scope) === key)?.flow;
  }

  /** The person gave up on this scope's create: it sends nothing more and the scope is free. */
  abandon(scope: RemoteDraftScope): void {
    const key = remoteDraftKey(scope);
    this.dropWhere(entry => remoteDraftKey(entry.scope) === key);
  }

  /** Only this account's creates stay; every other account's, finished or not, stops and is dropped. */
  retainAccount(account: string): void {
    this.dropWhere(entry => entry.scope.account !== account);
  }

  /** Creates on a Mac no longer paired stop: Forget, or main no longer lists it. */
  retainHosts(hostIds: ReadonlySet<string>): void {
    this.dropWhere(entry => !hostIds.has(entry.scope.hostId));
  }

  get(id: string): RemoteCreateFlow | undefined {
    return this.flows.get(id)?.flow;
  }

  list(): RemoteCreateState[] {
    return [...this.flows.values()].map(entry => entry.flow.snapshot());
  }

  remove(id: string): void {
    this.dropWhere((_entry, key) => key === id);
  }

  stopHost(hostId: string): void {
    this.dropWhere(entry => entry.scope.hostId === hostId);
  }

  stopAll(): void {
    this.dropWhere(() => true);
  }

  private dropWhere(match: (entry: { flow: RemoteCreateFlow; scope: Readonly<RemoteDraftScope> }, id: string) => boolean): void {
    for (const [id, entry] of [...this.flows]) {
      if (!match(entry, id)) continue;
      entry.flow.stop();
      this.flows.delete(id);
    }
  }
}

/** Why a create on a Mac didn't start. */
export type RemoteCreateRefusal =
  /** An earlier create for this account, Mac and repository hasn't settled or been abandoned. */
  | "create-in-progress"
  /** The draft is over the host's prompt limit (REMOTE_PROMPT_MAX_BYTES); it is kept whole for the person to shorten. */
  | "prompt-too-long"
  /** The chat title is over the host's limit (REMOTE_TITLE_MAX_LENGTH): refused before a workspace is made for it. */
  | "title-too-long";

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
export function startRemoteCreate(
  given: RemoteDraftScope & { repositoryId: string; agentId?: RemoteAgentProvider }, deps: RemoteCreateStartDeps, title?: string,
): RemoteCreateStart {
  // A copy: the draft this create takes, and later clears, is the one named now, whatever happens to `given`.
  const scope = Object.freeze({ account: given.account, hostId: given.hostId, repositoryId: given.repositoryId });
  const { agentId } = given;
  const prompt = deps.drafts.get(scope)?.text ?? "";
  // Checked before anything is sent: a workspace is never made for a prompt or title the host would refuse.
  if (!remotePromptFits(prompt)) return { ok: false, reason: "prompt-too-long" };
  if (title !== undefined && title.length > REMOTE_TITLE_MAX_LENGTH) return { ok: false, reason: "title-too-long" };
  const flow = deps.creates.begin(scope, deps.id(), deps.ops, {
    hostId: scope.hostId,
    repositoryId: scope.repositoryId,
    chatId: deps.id(),
    prompt,
    ...(agentId === undefined ? {} : { agentId }),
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
