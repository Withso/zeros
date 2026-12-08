import { HttpError } from "../../authz.js";
import type { CloudV2Agent, CloudV2ContextReason } from "../contract.js";

export const actorChanged = () => new HttpError(409, "actor_changed", "Execution authority changed");
/** Why a begin, lease or renewal had to wait (closed set; logged, never sent as a value). */
export type ActorBusyReason = "boot_not_clean" | "turn_retiring" | "chat_busy" | "older_queued";
export class ActorBusy extends HttpError {
  /** workspaceId: for the busy log only, never sent to the worker. */
  constructor(readonly reason: ActorBusyReason, readonly workspaceId?: string) { super(409, "actor_busy", "The preceding turn is still retiring"); }
}
export const actorBusy = (reason: ActorBusyReason, workspaceId?: string) => new ActorBusy(reason, workspaceId);
/** begin on a workspace that is not in active execution mode: the route answers with the prompt outbox's begin instead. */
export class ExecutionInactive extends HttpError {
  constructor() { const error = executionWorkerRequired(); super(error.status, error.code, error.message); }
}
/** The prompt outbox's begin, asked to refuse an active workspace (refuseActive), found one: the route answers with
 * execution's begin instead. Same wire as ExecutionInactive should it ever escape. */
export class ExecutionActive extends HttpError {
  constructor() { const error = executionWorkerRequired(); super(error.status, error.code, error.message); }
}
/** The vault refused to renew a Codex login: only a reconnect helps. Keeps executionUnavailable's wire for every
 * caller; the proxy's replay after a provider 401 answers it as agent_login_expired. */
export class CodexRenewalRefused extends HttpError {
  constructor() { super(503, "agent_credentials_unavailable", "Execution credentials are temporarily unavailable"); }
}
export const executionUnavailable = () => new HttpError(503, "agent_credentials_unavailable", "Execution credentials are temporarily unavailable");
export const executionWorkerRequired = () => new HttpError(409, "worker_update_required", "This workspace requires an updated worker before shared execution");
export const memberAccessRevoked = () => new HttpError(403, "member_access_revoked", "Workspace access has been removed");
/** Preserve the worker's actor_changed wire while giving the relay the
 * durable distinction between access loss and a temporary context failure. */
export class ExecutionContextRevoked extends HttpError {
  constructor() { super(409, "actor_changed", "Execution authority changed"); }
}
export class ExecutionContextEnded extends HttpError {
  constructor(readonly reason: CloudV2ContextReason) { super(409, "actor_changed", "Execution context ended"); }
}
export const workspaceCreatorRequired = () => new HttpError(409, "workspace_creator_required", "This workspace needs an eligible Creator before messages can run");
export class AgentLoginRequired extends HttpError {
  constructor(readonly agent: CloudV2Agent, readonly loginRequiredFrom: "self" | "creator" = "self") {
    super(409, "agent_login_required", loginRequiredFrom === "self" ? `Connect your ${agent} account` : `The Creator needs to connect ${agent}`);
  }
}
