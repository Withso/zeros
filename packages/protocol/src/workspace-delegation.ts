import { z } from "zod";
import { canonicalRemoteJson, RemoteOperationReceiptSchema } from "./remote-host";
import {
  acceptWorkspaceReply, checkWorkspaceRequest, WorkspaceScopeSchema, WorkspaceSessionSchema,
  type WorkspaceRequest, type WorkspaceScope,
} from "./workspace-client";

const key = z.string().min(1).max(256).regex(/^\S+$/);
const operationId = RemoteOperationReceiptSchema.shape.operationId;
const budgetMicros = z.int().nonnegative(), depth = z.int().nonnegative();
/** The person whose message started a chain of agents, and the chain. Zeros keeps it and never takes it from an agent's
 * words. Local Personal has no account to name. */
export const WorkspaceStartedBySchema = z.strictObject({ accountId: key.nullable(), name: z.string().min(1).max(256).nullable(), chainId: key });
export type WorkspaceStartedBy = z.infer<typeof WorkspaceStartedBySchema>;
/** How far below the person's own chat agents may make another one, and how many chats of a chain may work at once. */
export const WORKSPACE_CHAIN_LIMITS = { depth: 3, running: 8 } as const;
const origin = z.strictObject({
  source: WorkspaceScopeSchema, sessionKey: key, startedBy: WorkspaceStartedBySchema, depth: depth.default(0), parentTaskId: operationId, deadline: z.int().positive(),
  maxTasks: z.int().min(1).max(256), maxConcurrent: z.int().min(1).max(32), maxDepth: z.int().min(1).max(16),
  budgetMicros,
});
export const WORKSPACE_TASK_TEXT_MAX = 16_384;
const task = z.strictObject({
  destination: WorkspaceScopeSchema, operationId, budgetMicros, text: z.string().min(1).max(WORKSPACE_TASK_TEXT_MAX).regex(/\S/),
});
const destination = z.strictObject({
  // How deep it was made. Absent: this task makes it, one below its source.
  session: WorkspaceSessionSchema, sessionKey: key, depth: depth.optional(), workspaceOwner: key, providerOwner: key,
  providerRevision: key, policyRevision: key, approvedProjects: z.array(key).max(1024), policy: z.enum(["ask", "always", "disabled"]).optional(),
});
export type TaskDestination = z.infer<typeof destination>;
type Receipt = { state: "denied" } | {
  state: "accepted" | "succeeded" | "failed" | "unknown" | "unconfirmed"; operationId: string;
};
type Delegate = (input: unknown) => Promise<Receipt>;
type Proposal = {
  source: WorkspaceScope;
  request: Extract<WorkspaceRequest, { method: "prompt" }>;
  actor: {
    accountId: string | null; deviceId: string; gitActor: string | null; workspaceOwner: string; providerOwner: string;
    providerRevision: string; parentTaskId: string; budgetMicros: number; deadline: number; startedBy: WorkspaceStartedBy; depth: number;
  };
};
export type TaskDispatch = Proposal & { signal: AbortSignal; authorized(): boolean; settle(reply: unknown): boolean; delegate: Delegate };
interface Ports {
  // Abort when the originating session or grant ends.
  signal: AbortSignal;
  active(): boolean;
  // Only return currently authorized destinations. Use the same stable session
  // key for all views of a chat, including a host's own Local view.
  destination(scope: WorkspaceScope, source: WorkspaceScope): TaskDestination | null;
  approve(proposal: Proposal, signal: AbortSignal): Promise<boolean>;
  // The destination must check authorized() at the effect, durably deduplicate
  // operations and enforce the per-turn spend ceiling. Never forward callbacks
  // or authority fields as agent-supplied input.
  // For an accepted send, settle with a correlated terminal
  // reply after status reconciliation. Pending work keeps its slot.
  send(job: TaskDispatch): Promise<unknown>;
}

const denied = { state: "denied" } as const;

/** One live task tree. Each budget reservation pays for one turn only.
 * Children draw additional reservations from the same original total. */
export function createWorkspaceDelegation(input: z.input<typeof origin>, ports: Ports): Delegate {
  const root = origin.parse(input);
  const { accountId, deviceId } = root.source;
  // Local Personal needs no account. Without one, the actor is the person at
  // this engine and profile, who holds no authority over a signed-in or
  // organization session, or over another owner's.
  const local = root.source.placement === "local" && root.source.owner === "personal" ? root.source : null;
  const reachable = (scope: WorkspaceScope) => !!accountId || (!!local && scope.placement === "local" &&
    scope.accountId === null && scope.owner === "personal" && scope.ownerId === local.ownerId &&
    scope.deviceId === local.deviceId && scope.profileId === local.profileId);
  const attempts = new Set([root.parentTaskId]);
  let remaining = root.budgetMicros;
  let running = 0;
  const revoked = new AbortController();
  const lifetime = AbortSignal.any([ports.signal, revoked.signal]);
  const liveRoot = () => {
    try { if (!lifetime.aborted && ports.active()) return true; }
    catch { /* Lost access ends the whole task tree. */ }
    revoked.abort();
    return false;
  };

  function branch(
    source: WorkspaceScope, sessionKey: string, at: number, parentTaskId: string, live: () => boolean, parent: AbortSignal,
  ): Delegate {
    return async input => {
      const parsed = task.safeParse(input);
      if (!parsed.success || !reachable(parsed.data.destination) || running >= root.maxConcurrent ||
          attempts.size > root.maxTasks || remaining < parsed.data.budgetMicros || attempts.has(parsed.data.operationId))
        return denied;
      const next = parsed.data;
      const delay = root.deadline - Date.now();
      if (next.destination.accountId !== accountId || delay <= 0 || delay > 2_147_483_647 || parent.aborted) return denied;
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, parent]);
      const cancel = () => controller.abort();
      const timer = setTimeout(cancel, delay);
      const interrupted = new Promise<false>(resolve => signal.addEventListener("abort", () => {
        clearTimeout(timer);
        resolve(false);
      }, { once: true }));
      const unknown = { state: "unknown", operationId: next.operationId } as const;
      let sent = false;
      let pending = false;
      running++;
      attempts.add(next.operationId);
      remaining -= next.budgetMicros;
      try {
        const active = () => !signal.aborted && Date.now() < root.deadline && live();
        if (!active()) return denied;
        const lookup = () => destination.parse(ports.destination({ ...next.destination }, { ...source }));
        const target = lookup();
        const below = target.depth ?? at + 1;
        if (sessionKey === target.sessionKey || below > root.maxDepth || target.policy === "disabled" ||
            (next.destination.placement === "cloud" && target.workspaceOwner !== target.providerOwner) ||
            (target.policy === "always" && !target.approvedProjects.includes(next.destination.projectId))) return denied;
        const checked = checkWorkspaceRequest(target.session, {
          scope: next.destination, method: "prompt", connectionId: target.session.connectionId,
          requestId: crypto.randomUUID(), operationId: next.operationId, text: next.text,
        }, Date.now());
        if (!checked.ok || checked.value.method !== "prompt") return denied;
        const proposal: Proposal = {
          source, request: checked.value,
          actor: { accountId, deviceId, gitActor: accountId, parentTaskId, deadline: root.deadline,
            providerRevision: target.providerRevision, workspaceOwner: target.workspaceOwner, providerOwner: target.providerOwner, budgetMicros: next.budgetMicros,
            startedBy: root.startedBy, depth: below },
        };
        const binding = canonicalRemoteJson(target);
        const authorized = () => {
          try { if (active() && canonicalRemoteJson(lookup()) === binding) return true; }
          catch { /* Access lost. Never resume under a later grant. */ }
          cancel();
          return false;
        };
        if (target.policy !== "always" &&
            await Promise.race([ports.approve(structuredClone(proposal), signal), interrupted]) !== true) return denied;
        if (!authorized()) return denied;
        const delegate = branch(next.destination, target.sessionKey, below, next.operationId, authorized, signal);
        const correlate = (reply: unknown) => {
          const result = acceptWorkspaceReply(target.session, proposal.request, reply);
          return result.ok && result.value.method === "prompt" ? result.value.state : "unknown";
        };
        const finish = () => {
          pending = false;
          running--;
          cancel();
        };
        const settle = (reply: unknown) => {
          if (!pending || !authorized()) return false;
          const state = correlate(reply);
          if (state !== "succeeded" && state !== "failed") return false;
          finish();
          return true;
        };
        sent = true;
        const reply = await Promise.race([ports.send({ ...structuredClone(proposal), authorized, signal, delegate, settle }), interrupted]);
        if (!authorized()) return unknown;
        const state = correlate(reply);
        if (state === "succeeded" || state === "failed") finish();
        else if (state === "accepted") pending = true;
        // Without a reliable receipt, stop dispatching children but keep
        // the slot occupied. A send may still be running at the destination.
        else cancel();
        return { state, operationId: next.operationId };
      } catch {
        cancel();
        return sent ? unknown : denied;
      } finally {
        if (!sent) {
          running--;
          remaining += next.budgetMicros;
          cancel();
        }
      }
    };
  }
  return branch(root.source, root.sessionKey, root.depth, root.parentTaskId, liveRoot, lifetime);
}
