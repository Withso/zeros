import { parseRemoteWorkspaceKey, remoteTargetForValue, type RemoteDestination, type RemoteWorkspaceTarget } from "@zeros/protocol/remote-host";
import { namesRemote, remoteIdentityValues } from "./cloud-runtime-wire";
import { remoteUnavailableError } from "./remote-unavailable";
import type { RemoteRouter, RemoteWireRecord } from "./remote-router";

/**
 * Routes the window's requests for remote workspaces to Electron main, which
 * holds the only controller. A request dispatches only while the internal
 * feature is active, for a host main reports as paired, connected and
 * granted, and only for a request this bridge can express as one host
 * operation; anything else fails closed and never falls through to Local or
 * Cloud. Replies are handed back as they arrive and are never cached: the
 * next read goes to the host again.
 */

/** A paired host as main reports it (see electron/remote-hosts/service.ts). */
export interface RemoteHostView {
  hostId: string;
  connected: boolean;
  state: string | null;
  grant: { repositories: Record<string, string[]>; expiresAt?: number };
}

export type RemoteHostsMessage =
  | { kind: "hosts"; enabled: boolean; hosts: RemoteHostView[] }
  | { kind: "event"; hostId: string; event: unknown }
  | { kind: "sync"; hostId: string; mode: "replayed" | "resynced"; requests: readonly unknown[] };

type CallResult = { ok: boolean; reason?: string; result?: unknown };

/** The main-process commands, by literal name (the preload allowlist reads these call sites). */
export interface RemoteHostCommands {
  list(): Promise<{ enabled: boolean; hosts: RemoteHostView[] }>;
  connect(hostId: string): Promise<CallResult>;
  read(hostId: string, operation: string, destination: RemoteDestination | undefined, params: Record<string, unknown>): Promise<CallResult>;
  operate(hostId: string, operation: string, destination: RemoteDestination, params: Record<string, unknown>): Promise<CallResult>;
  answer(hostId: string, answer: unknown, response: unknown): Promise<CallResult>;
  pending(hostId: string): Promise<CallResult>;
}

export interface RemoteHostBridgeDeps {
  commands: RemoteHostCommands;
  /** The effective internal gate, read at every dispatch. */
  active: () => boolean;
  now?: () => number;
}

/** Workspace requests this bridge can send as a host read: the op, and the host read it becomes. */
const WORKSPACE_READS: Readonly<Record<string, string>> = Object.freeze({
  "git.diff": "git.diff",
  "workspace.get": "workspace.get",
});

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/**
 * The one remote workspace a request is for. Every identity in the envelope
 * must name it: a Local or Cloud id beside it, a second remote workspace, or
 * a malformed remote value refuses the whole request.
 */
export function remoteRequestTarget(message: RemoteWireRecord): RemoteWorkspaceTarget {
  let target: RemoteWorkspaceTarget | null = null;
  for (const value of remoteIdentityValues(message)) {
    if (value === undefined || value === null) continue;
    let next: RemoteWorkspaceTarget | null;
    try {
      next = remoteTargetForValue(value);
    } catch {
      throw remoteUnavailableError();
    }
    if (!next) throw remoteUnavailableError();
    if (target && (target.hostId !== next.hostId || target.workspaceId !== next.workspaceId)) throw remoteUnavailableError();
    target = next;
  }
  if (!target) throw remoteUnavailableError();
  return target;
}

export class RemoteHostBridge implements RemoteRouter {
  private hosts = new Map<string, RemoteHostView>();
  private enabled = false;

  constructor(private readonly deps: RemoteHostBridgeDeps) {}

  /** Applies main's report. A disabled report drops every host. */
  apply(message: RemoteHostsMessage): void {
    if (message.kind !== "hosts") return;
    this.enabled = message.enabled;
    this.hosts = new Map(message.enabled ? message.hosts.map(host => [host.hostId, host]) : []);
  }

  async refresh(): Promise<void> {
    const listed = await this.deps.commands.list();
    this.apply({ kind: "hosts", ...listed });
  }

  host(hostId: string): RemoteHostView | undefined {
    return this.hosts.get(hostId);
  }

  claims(message: RemoteWireRecord): boolean {
    return remoteIdentityValues(message).some(namesRemote);
  }

  /** Paired, connected and granted, with the gate active; otherwise the request fails closed. */
  private dispatchable(hostId: string): RemoteHostView {
    if (!this.deps.active() || !this.enabled) throw remoteUnavailableError();
    const host = this.hosts.get(hostId);
    if (!host || !host.connected) throw remoteUnavailableError();
    const now = this.deps.now?.() ?? Date.now();
    if (host.grant.expiresAt !== undefined && host.grant.expiresAt <= now) throw remoteUnavailableError();
    if (!Object.values(host.grant.repositories).some(capabilities => capabilities.length > 0)) throw remoteUnavailableError();
    return host;
  }

  async connect(hostId: string): Promise<CallResult> {
    if (!this.deps.active() || !this.enabled || !this.hosts.has(hostId)) throw remoteUnavailableError();
    const result = await this.deps.commands.connect(hostId);
    await this.refresh();
    return result;
  }

  async request(message: RemoteWireRecord): Promise<RemoteWireRecord> {
    const target = remoteRequestTarget(message);
    this.dispatchable(target.hostId);
    if (message.type !== "WORKSPACE_REQUEST" || typeof message.op !== "string" || !Object.hasOwn(WORKSPACE_READS, message.op))
      throw remoteUnavailableError();
    const op = message.op;
    const params = record(message.params);
    // The whole workspace, as the host reads it: no path, paging or other option rides along unread.
    const key = parseRemoteWorkspaceKey(params.workspaceId);
    if (Object.keys(params).some(name => name !== "workspaceId") || !key || key.relativePath !== "")
      throw remoteUnavailableError();
    const destination: RemoteDestination = { kind: "workspace", hostId: target.hostId, workspaceId: target.workspaceId };
    const result = await this.deps.commands.read(target.hostId, WORKSPACE_READS[op]!, destination, {});
    if (!this.deps.active()) throw remoteUnavailableError();
    if (!result.ok) return { type: "WORKSPACE_ERROR", op, code: "REMOTE_REFUSED", message: result.reason ?? "refused" };
    return { type: "WORKSPACE_RESPONSE", op, result: result.result };
  }

  /** For remote-aware callers: one host operation, with the same checks. */
  async operate(destination: RemoteDestination, operation: string, params: Record<string, unknown> = {}): Promise<CallResult> {
    this.dispatchable(destination.hostId);
    return this.deps.commands.operate(destination.hostId, operation, destination, params);
  }

  async read(hostId: string, operation: string, destination?: RemoteDestination, params: Record<string, unknown> = {}): Promise<CallResult> {
    this.dispatchable(hostId);
    if (destination && destination.hostId !== hostId) throw remoteUnavailableError();
    return this.deps.commands.read(hostId, operation, destination, params);
  }

  async answer(hostId: string, answer: unknown, response: unknown): Promise<CallResult> {
    this.dispatchable(hostId);
    return this.deps.commands.answer(hostId, answer, response);
  }

  async pending(hostId: string): Promise<CallResult> {
    this.dispatchable(hostId);
    return this.deps.commands.pending(hostId);
  }
}
