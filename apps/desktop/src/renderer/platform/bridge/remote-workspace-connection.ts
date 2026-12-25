import { negotiateWorkspaceSession, WorkspaceScopeSchema, type WorkspaceReply, type WorkspaceRequest, type WorkspaceScope } from "@zeros/protocol/workspace-client";
import { openWorkspaceOperations, type WorkspaceOperations, type WorkspaceOperationSends } from "@zeros/protocol/workspace-operations";
import type { RemoteWorkspaceTarget } from "@zeros/protocol/remote-host";
import type { RemoteHostCommands } from "./remote-host-bridge";

type CallResult = { ok: boolean; started?: false; reason?: string; result?: unknown; operationId?: string; error?: { code: string; message: string } };
type Code = Extract<WorkspaceReply["result"], { method: "error" }>["code"];
export type RemoteScope = Extract<WorkspaceScope, { placement: "remote" }>;

/** Any other refusal is of the one request: the connection stays open. */
const CODES: Readonly<Record<string, Code>> = {
  "capability-not-granted": "denied", expired: "expired", revoked: "revoked", "not-connected": "offline",
  "host-changed": "scope-changed", "binding-changed": "scope-changed", "feature-off": "scope-changed",
};

/** With these, the host kept no receipt: nothing ran. */
const NOT_STARTED = new Set(["invalid-request", "unknown-operation", "not-available", "invalid-params"]);

/** One workspace on one host, over the connection main holds to it. The scope comes from main, so nothing in the window can widen it. */
export class RemoteWorkspaceConnection {
  private opening: Promise<{ client: WorkspaceOperations; scope: RemoteScope } | { reason: string }> | undefined;
  private open: WorkspaceOperations | undefined;
  private closed = false;
  /** Why the host refused the request being sent. The client reports only the kind of refusal. */
  private refusal: Pick<CallResult, "reason" | "error"> | undefined;
  private sent: Promise<CallResult> | undefined;

  constructor(
    private readonly commands: Pick<RemoteHostCommands, "open" | "operations" | "read" | "operate">,
    private readonly target: RemoteWorkspaceTarget,
    /** Checked again before each read leaves: opening takes a while. */
    private readonly current: () => boolean,
    private readonly earlier?: WorkspaceOperationSends,
  ) {}

  async scope(): Promise<RemoteScope | { reason: string }> {
    const opened = await this.connect();
    return "reason" in opened ? opened : opened.scope;
  }

  async supports(operation: string, revision: number): Promise<{ supported: boolean } | { reason: string }> {
    const opened = await this.connect();
    return "reason" in opened ? opened : { supported: !opened.client.supports(operation, revision) };
  }

  async read(operation: string, params: Record<string, unknown>): Promise<CallResult> {
    const opened = await this.connect();
    if ("reason" in opened) return { ok: false, reason: opened.reason };
    const refusal: Pick<CallResult, "reason" | "error"> = {};
    this.refusal = refusal;
    const answer = opened.client.read(operation, params);
    this.refusal = undefined;
    const result = await answer;
    if (result.ok) return { ok: true, result: result.value };
    return { ok: false, reason: result.code === "stale-connection" ? "host-changed" : result.code, ...refusal };
  }

  /** What main answers, also once access changed meanwhile: it happened, and main follows a send whose end nobody saw. */
  async operate(operation: string, params: Record<string, unknown>): Promise<CallResult> {
    const opened = await this.connect();
    if ("reason" in opened) return { ok: false, reason: opened.reason };
    const answer = opened.client.operate(operation, params);
    const { sent } = this;
    this.sent = undefined;
    const result = await answer;
    if ("operationId" in result) opened.client.dismiss(result.operationId);
    if (sent) return sent;
    return { ok: false, reason: result.ok ? "invalid-response" : result.code === "stale-connection" ? "host-changed" : result.code };
  }

  /** Changes whose end nobody saw, for the connection that follows this one. */
  close(): WorkspaceOperationSends | undefined {
    this.closed = true;
    const sends = this.open?.sends() ?? this.earlier;
    this.open?.close();
    return sends;
  }

  get ended(): boolean {
    return this.closed;
  }

  private connect() {
    return this.opening ??= this.start();
  }

  private async start() {
    const failed = (reason: string) => {
      this.closed = true;
      return { reason };
    };
    const answer = await this.commands.open(this.target.hostId, this.target.workspaceId).catch(() => null);
    if (!answer?.ok) return failed(answer?.reason ?? "no-answer");
    const parsed = WorkspaceScopeSchema.safeParse((answer.result as { scope?: unknown } | undefined)?.scope);
    const scope = parsed.data;
    if (scope?.placement !== "remote" || scope.hostId !== this.target.hostId || scope.workspaceId !== this.target.workspaceId) return failed("invalid-response");
    let unread: string | undefined;
    const opened = await openWorkspaceOperations({
      connect: async hello => {
        const session = negotiateWorkspaceSession(hello, scope, ["operate", "status"]);
        return session.ok ? session.value : session;
      },
      catalog: async () => {
        const listed = await this.commands.operations(this.target.hostId);
        if (listed.ok) return listed.result;
        // A host from before the list: this device never asked it.
        if (listed.reason === "not-available") return null;
        unread = listed.reason;
        throw new Error("The host's operations weren't read.");
      },
      request: input => this.request(input),
      close: () => { this.closed = true; },
    }, scope, { sends: this.earlier });
    if (!opened.ok) return failed(unread ?? opened.code);
    this.open = opened.value;
    if (this.closed) opened.value.close();
    return { client: opened.value, scope };
  }

  private async request(input: WorkspaceRequest): Promise<unknown> {
    const { scope, connectionId, requestId } = input;
    const refusal = this.refusal;
    const reply = (result: unknown) => ({ scope, connectionId, requestId, result });
    if (input.method !== "read" && input.method !== "operate") return reply({ method: "error", code: "unsupported" });
    const { hostId, workspaceId } = this.target;
    const destination = { kind: "workspace" as const, hostId, workspaceId };
    const error = (reason: string) => reply({ method: "error", code: Object.hasOwn(CODES, reason) ? CODES[reason] : "unavailable" });
    if (input.method === "operate") {
      const { operationId, operation, params } = input;
      this.sent = this.current() ? this.commands.operate(hostId, operation, destination, params) : Promise.resolve({ ok: false, reason: "feature-off" });
      const sent = await this.sent;
      const ended = (state: string, outcome?: unknown) => reply({ method: "operate", operationId, state, ...(outcome ? { outcome } : {}) });
      if (sent.ok) return ended("succeeded", { result: sent.result });
      const reason = sent.reason ?? "refused";
      if (sent.operationId === undefined || sent.started === false || NOT_STARTED.has(reason)) return error(reason);
      return reason === "failed" && sent.error ? ended("failed", { error: sent.error }) : ended("unknown");
    }
    const answer: CallResult = this.current() ? await this.commands.read(hostId, input.operation, destination, input.params)
      : { ok: false, reason: "feature-off" };
    if (answer.ok) return reply({ method: "read", operation: input.operation, value: answer.result });
    const reason = answer.reason ?? "refused";
    if (refusal) Object.assign(refusal, { reason, ...(answer.error && { error: answer.error }) });
    return error(reason);
  }
}
