import { z } from "zod";
import { canonicalRemoteJson, RemoteOperationReceiptSchema } from "./remote-host";
import {
  acceptWorkspaceReply, checkWorkspaceRequest, WorkspaceScopeSchema, WorkspaceSessionSchema,
  type WorkspaceRequest, type WorkspaceScope,
} from "./workspace-client";

const key = z.string().min(1).max(256).regex(/^\S+$/);
const operationId = RemoteOperationReceiptSchema.shape.operationId;
const budgetMicros = z.int().nonnegative();
const origin = z.strictObject({
  source: WorkspaceScopeSchema, sessionKey: key, parentTaskId: operationId, deadline: z.int().positive(),
  maxTasks: z.int().min(1).max(256), maxConcurrent: z.int().min(1).max(32), maxDepth: z.int().min(1).max(16),
  budgetMicros,
});
const task = z.strictObject({
  destination: WorkspaceScopeSchema, operationId, budgetMicros, text: z.string().min(1).max(16_384).regex(/\S/),
});
const destination = z.strictObject({
  session: WorkspaceSessionSchema, sessionKey: key, workspaceOwner: key, providerOwner: key,
  policyRevision: key, approvedProjects: z.array(key).max(1024), policy: z.enum(["ask", "always", "disabled"]).optional(),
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
    accountId: string; deviceId: string; gitActor: string; workspaceOwner: string; providerOwner: string;
    parentTaskId: string; budgetMicros: number; deadline: number;
  };
};
export type TaskDispatch = Proposal & { signal: AbortSignal; authorized(): boolean; delegate: Delegate };
interface Ports {
  active(): boolean;
  // Only return currently authorized destinations. Use the same stable session
  // key for all views of a chat, including a host's own Local view.
  destination(scope: WorkspaceScope, source: WorkspaceScope): TaskDestination | null;
  approve(proposal: Proposal, signal: AbortSignal): Promise<boolean>;
  // The destination must check authorized() at the effect, durably deduplicate
  // operations and enforce the per-turn spend ceiling. Never forward callbacks
  // or authority fields as agent-supplied input.
  send(job: TaskDispatch): Promise<unknown>;
}

const denied = { state: "denied" } as const;

/** One live task tree. Each budget reservation pays for one turn only.
 * Children draw additional reservations from the same original total. */
export function createWorkspaceDelegation(input: z.input<typeof origin>, ports: Ports): Delegate {
  const root = origin.parse(input);
  const { accountId, deviceId } = root.source;
  const attempts = new Set([root.parentTaskId]);
  let remaining = root.budgetMicros;
  let running = 0;

  function branch(
    source: WorkspaceScope, parents: string[], parentTaskId: string, live: () => boolean, parent?: AbortSignal,
  ): Delegate {
    return async input => {
      const parsed = task.safeParse(input);
      if (!parsed.success || !accountId || parents.length > root.maxDepth || running >= root.maxConcurrent ||
          attempts.size > root.maxTasks || remaining < parsed.data.budgetMicros || attempts.has(parsed.data.operationId))
        return denied;
      const next = parsed.data;
      const delay = root.deadline - Date.now();
      if (next.destination.accountId !== accountId || delay <= 0 || delay > 2_147_483_647 || parent?.aborted) return denied;
      const controller = new AbortController();
      const { signal } = controller;
      const cancel = () => controller.abort();
      parent?.addEventListener("abort", cancel, { once: true });
      const timer = setTimeout(cancel, delay);
      const interrupted = new Promise<false>(resolve => signal.addEventListener("abort", () => resolve(false), { once: true }));
      const unknown = { state: "unknown", operationId: next.operationId } as const;
      let sent = false;
      running++;
      attempts.add(next.operationId);
      remaining -= next.budgetMicros;
      try {
        const active = () => !signal.aborted && Date.now() < root.deadline && live();
        if (!active()) return denied;
        const lookup = () => destination.parse(ports.destination({ ...next.destination }, { ...source }));
        const target = lookup();
        if (parents.includes(target.sessionKey) || target.policy === "disabled" ||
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
            workspaceOwner: target.workspaceOwner, providerOwner: target.providerOwner, budgetMicros: next.budgetMicros },
        };
        const binding = canonicalRemoteJson(target);
        const authorized = () => {
          try { return active() && canonicalRemoteJson(lookup()) === binding; }
          catch { return false; }
        };
        if (target.policy !== "always" &&
            await Promise.race([ports.approve(structuredClone(proposal), signal), interrupted]) !== true) return denied;
        if (!authorized()) return denied;
        const delegate = branch(next.destination, [...parents, target.sessionKey], next.operationId, authorized, signal);
        sent = true;
        const reply = await Promise.race([ports.send({ ...structuredClone(proposal), authorized, signal, delegate }), interrupted]);
        if (!authorized()) return unknown;
        const result = acceptWorkspaceReply(target.session, proposal.request, reply);
        if (!result.ok || result.value.method !== "prompt") return unknown;
        return { state: result.value.state, operationId: next.operationId };
      } catch {
        return sent ? unknown : denied;
      } finally {
        clearTimeout(timer);
        parent?.removeEventListener("abort", cancel);
        cancel();
        running--;
        if (!sent) remaining += next.budgetMicros;
      }
    };
  }
  return branch(root.source, [root.sessionKey], root.parentTaskId, () => ports.active());
}
