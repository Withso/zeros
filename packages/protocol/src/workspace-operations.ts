import {
  WORKSPACE_CLIENT_PROTOCOL, WorkspaceHelloSchema, WorkspaceReplySchema, WorkspaceRequestSchema, acceptWorkspaceReply, acceptWorkspaceSession,
  type WorkspaceClientResult, type WorkspaceClientTransport, type WorkspaceRequest, type WorkspaceReply, type WorkspaceScope,
} from "./workspace-client";
import { REMOTE_OPERATIONS } from "./remote-host";
import {
  OperationCatalogSchema, REMOTE_BASE_OPERATIONS, REMOTE_EXCLUDED_OPERATIONS, RemoteOperationNameSchema,
  type OperationCatalog, type UnsupportedOperation,
} from "./remote-operation-catalog";

// The capability an operation needs doesn't say whether it changes anything.
/** Reads that need more than `read`. */
const OTHER_READS = new Set([
  "agents.list", "agents.signIn", "PTY_LIST", "AGENT_BACKGROUND_TASK_OUTPUT", "workspace.runLog", "mcp.resolveComposed", "mcp.gateway.status",
  "hostAgents.list", "hostAgents.signInState", "hostAgents.terminal", "hostUpdate.show", "hostSpaces.show",
]);
/** Changes that need only `read`. */
const OTHER_CHANGES = new Set(["workspace.share", "workspace.reassign", "workspace.stopSetup", "workspace.stopRun"]);
/** Undefined for an operation newer than this client's table, which its caller names correctly or the peer refuses. */
export const isWorkspaceRead = (operation: string): boolean | undefined => OTHER_READS.has(operation) ? true
  : OTHER_CHANGES.has(operation) ? false
  : Object.hasOwn(REMOTE_OPERATIONS, operation) ? REMOTE_OPERATIONS[operation] === "read" : undefined;

const BASE: OperationCatalog = { operations: [
  ...REMOTE_BASE_OPERATIONS.map(operation => ({ operation, revision: 1, state: "available" as const })),
  ...REMOTE_EXCLUDED_OPERATIONS.map(operation => ({ operation, revision: 1, state: "unavailable" as const, reason: "not-on-this-placement" as const })),
] };

/** The one destination a scope names. Nothing here can reach another, so an operation it can't do is refused, never run elsewhere. */
export interface WorkspaceOperationsTransport extends WorkspaceClientTransport {
  /** What the destination supports, or null for a host from before the list. */
  catalog(): Promise<unknown>;
}

type SendState = Extract<WorkspaceReply["result"], { method: "status" }>["state"];
/** A change whose end this client has not seen. It lives in memory, and the next connection takes it over. */
export interface WorkspaceOperationSend {
  readonly operationId: string;
  readonly operation: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly destination: string;
  readonly receipt: boolean;
  /** As the destination last answered on this connection. */
  readonly state?: SendState;
}
export type WorkspaceOperationSends = readonly WorkspaceOperationSend[];

type Failure = Extract<WorkspaceClientResult<never>, { ok: false }>;
export type WorkspaceChangeResult =
  | { ok: true; operationId: string; value: unknown }
  | { ok: false; code: "failed"; operationId: string; error?: { code: string; message: string } }
  /** It may have run. Only `status` may follow, and `retry` once that says `unconfirmed`. */
  | { ok: false; code: "uncertain"; operationId: string; state?: SendState }
  | Failure;

export interface WorkspaceOperations {
  /** Why it can't run here, or undefined. `revision` is the one its params need. */
  supports(operation: string, revision?: number): UnsupportedOperation | undefined;
  read(operation: string, params: Record<string, unknown>, options?: { revision?: number }): Promise<WorkspaceClientResult<unknown>>;
  operate(operation: string, params: Record<string, unknown>, options?: { revision?: number }): Promise<WorkspaceChangeResult>;
  status(operationId: string): Promise<WorkspaceChangeResult>;
  /** The person's own choice, for a change the destination says it never received. Sends the exact original. */
  retry(operationId: string): Promise<WorkspaceChangeResult>;
  sends(): WorkspaceOperationSends;
  /** The person's own choice to stop following a change that may have run. */
  dismiss(operationId: string): void;
  refresh(): Promise<WorkspaceClientResult<void>>;
  close(): void;
}

/** Where a change went. Access may change without making it another destination. */
function destinationOf(scope: WorkspaceScope): string {
  const { placement, accountId, workspaceId, chatId } = scope;
  const place = scope.placement === "remote" ? [scope.hostId, scope.profileId, scope.pairingId, scope.deviceId, scope.bindingGeneration]
    : [scope.placement === "local" ? scope.profileId : scope.ownerId];
  return JSON.stringify([placement, accountId, ...place, workspaceId, chatId]);
}

const stale: Failure = { ok: false, code: "stale-connection" };
const invalid: Failure = { ok: false, code: "invalid-frame" };
const offline: Failure = { ok: false, code: "offline" };
const LOST = Symbol("lost");

/** One authenticated transport per attachment, as for `openWorkspaceReader`. `sends` are the changes an earlier connection left open. */
export async function openWorkspaceOperations(
  transport: WorkspaceOperationsTransport, scope: WorkspaceScope, options: { sends?: WorkspaceOperationSends; signal?: AbortSignal } = {},
): Promise<WorkspaceClientResult<WorkspaceOperations>> {
  let closed = false;
  const waiting = new Set<() => void>();
  function close() {
    if (closed) return;
    closed = true;
    options.signal?.removeEventListener("abort", close);
    for (const cancel of waiting) cancel();
    waiting.clear();
    try { void Promise.resolve(transport.close()).catch(() => {}); } catch { /* Already retired. */ }
  }
  /** `LOST` when the connection failed first. An answer that comes after `close` is dropped. */
  function exchange(send: () => Promise<unknown>) {
    return new Promise<unknown>(resolve => {
      const cancel = () => resolve(undefined);
      waiting.add(cancel);
      new Promise(done => { done(send()); }).then(resolve, () => { resolve(LOST); close(); }).finally(() => waiting.delete(cancel));
    });
  }
  async function readCatalog(): Promise<OperationCatalog | Failure> {
    const answer = await exchange(() => transport.catalog());
    if (answer === LOST) return offline;
    if (closed) return stale;
    if (answer === null) return BASE;
    const list = OperationCatalogSchema.safeParse(answer);
    return list.success ? list.data : refused(invalid);
  }
  function refused<T extends Failure>(result: T): T {
    close();
    return result;
  }

  if (options.signal?.aborted) return refused(stale);
  options.signal?.addEventListener("abort", close, { once: true });
  const hello = WorkspaceHelloSchema.safeParse({
    protocol: WORKSPACE_CLIENT_PROTOCOL, versions: [1], connectionId: crypto.randomUUID(), scope, capabilities: ["operate", "status"],
  });
  if (!hello.success) return refused(invalid);
  const answer = await exchange(() => transport.connect(structuredClone(hello.data)));
  if (answer === LOST) return offline;
  if (closed) return stale;
  const session = acceptWorkspaceSession(hello.data, answer);
  if (!session.ok) return refused(session);
  if (!session.value.capabilities.includes("operate")) return refused({ ok: false, code: "unsupported" });
  const current = session.value;
  const first = await readCatalog();
  if ("ok" in first) return first;
  let catalog = first;

  const destination = destinationOf(current.scope);
  const open = new Map(options.sends?.map(({ state: _, ...send }) => [send.operationId, send as WorkspaceOperationSend]));
  type Body<M> = M extends { method: string } ? Omit<M, "scope" | "connectionId" | "requestId"> : never;
  const frame = (body: Body<WorkspaceRequest>) => WorkspaceRequestSchema.safeParse({
    ...body, scope: current.scope, connectionId: current.connectionId, requestId: crypto.randomUUID(),
  });

  /** `final`: the destination itself refused, so nothing of this request ran. */
  async function ask(request: WorkspaceRequest) {
    const reply = await exchange(() => transport.request(structuredClone(request)));
    if (reply === LOST) return { accepted: offline, final: false };
    const accepted = acceptWorkspaceReply(closed ? null : current, request, reply);
    if (accepted.ok) return { accepted, final: true };
    const parsed = WorkspaceReplySchema.safeParse(reply);
    const answered = !closed && parsed.success && parsed.data.requestId === request.requestId && parsed.data.connectionId === request.connectionId;
    const final = answered && (parsed.data.result.method === "error" || !!accepted.unsupported);
    if (["scope-changed", "stale-connection", "revoked", "expired", "offline"].includes(accepted.code)) close();
    return { accepted, final };
  }

  function supports(operation: string, revision = 1): UnsupportedOperation | undefined {
    const entry = catalog.operations.find(row => row.operation === operation);
    if (entry?.state === "unavailable") return { operation, reason: entry.reason, ...(entry.detail ? { detail: entry.detail } : {}) };
    return entry && entry.revision >= revision ? undefined : { operation, reason: "not-in-this-version" };
  }
  function blocked(operation: string, read: boolean, revision?: number): Failure | undefined {
    if (closed) return stale;
    if (!RemoteOperationNameSchema.safeParse(operation).success || isWorkspaceRead(operation) === !read) return invalid;
    const unsupported = supports(operation, revision);
    return unsupported && { ok: false, code: "unsupported", unsupported };
  }

  const uncertain = (operationId: string, state?: SendState) => ({ ok: false as const, code: "uncertain" as const, operationId, ...(state ? { state } : {}) });

  /** A refusal settles a first send, which never ran. A refused retry or lookup leaves the change as it was. */
  async function follow(send: WorkspaceOperationSend, request: WorkspaceRequest, settles: boolean): Promise<WorkspaceChangeResult> {
    const { operationId } = send;
    const { accepted, final } = await ask(request);
    if (!accepted.ok) {
      if (!final) return uncertain(operationId);
      if (settles) open.delete(operationId);
      return accepted;
    }
    const result = accepted.value;
    if (result.method !== "operate" && result.method !== "status") return uncertain(operationId);
    if (result.state === "succeeded" || result.state === "failed") {
      open.delete(operationId);
      if (result.state === "succeeded") return { ok: true, operationId, value: result.outcome?.result };
      return { ok: false, code: "failed", operationId, ...(result.outcome?.error ? { error: result.outcome.error } : {}) };
    }
    if (open.has(operationId)) open.set(operationId, { ...send, state: result.state });
    return uncertain(operationId, result.state);
  }

  /** The send to follow, or why this connection can't. */
  function followed(operationId: string): WorkspaceOperationSend | Failure {
    if (closed) return stale;
    const send = open.get(operationId);
    return send && send.destination === destination ? send : { ok: false, code: "stale-request" };
  }

  return { ok: true, value: {
    supports, close,
    async read(operation, params, { revision } = {}) {
      const no = blocked(operation, true, revision);
      if (no) return no;
      const request = frame({ method: "read", operation, params });
      if (!request.success) return invalid;
      const { accepted } = await ask(request.data);
      if (!accepted.ok) return accepted;
      return accepted.value.method === "read" ? { ok: true, value: accepted.value.value } : invalid;
    },
    async operate(operation, params, { revision } = {}) {
      const no = blocked(operation, false, revision);
      if (no) return no;
      const operationId = crypto.randomUUID();
      const request = frame({ method: "operate", operationId, operation, params });
      if (!request.success) return invalid;
      const kept = catalog.operations.find(row => row.operation === operation);
      const send = { operationId, operation, params: structuredClone(params), destination, receipt: !(kept?.state === "available" && kept.receipt) };
      open.set(operationId, send);
      return follow(send, request.data, true);
    },
    async status(operationId) {
      const send = followed(operationId);
      if ("ok" in send) return send;
      if (!send.receipt) return uncertain(operationId);
      const { operation, params } = send;
      const request = frame({ method: "status", operationId, change: { operation, params } });
      return request.success ? follow(send, request.data, false) : invalid;
    },
    async retry(operationId) {
      const send = followed(operationId);
      if ("ok" in send) return send;
      if (send.state !== "unconfirmed") return uncertain(operationId, send.state);
      const { state: _, ...again } = send;
      // One retry per answer: another needs the destination to say `unconfirmed` once more.
      open.set(operationId, again);
      const { operation, params } = send;
      const request = frame({ method: "operate", operationId, operation, params });
      return request.success ? follow(again, request.data, false) : invalid;
    },
    sends: () => [...open.values()],
    dismiss(operationId) { open.delete(operationId); },
    async refresh() {
      if (closed) return stale;
      const next = await readCatalog();
      if ("ok" in next) return next;
      catalog = next;
      return { ok: true, value: undefined };
    },
  } };
}
