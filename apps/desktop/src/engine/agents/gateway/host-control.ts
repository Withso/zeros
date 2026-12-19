import { randomUUID } from "node:crypto";
import { z } from "zod";
import { RuntimeMcpServerSchema } from "@zeros/protocol/cloud-v2-relay";

export interface McpLocalAdmission {
  organizationId: string;
  repository: string;
  runtimeId: string;
}
const account = z.string().min(1).max(256);
/** `bothRun`: the control plane says both run applied (D2, D49). `labels`:
 * by ID, what to show for each server it renamed (D21). `omitted`: the
 * servers the person's own choices left out of the repository, and why (U6). */
export const McpResolveOmittedSchema = z.array(z.object({ id: z.uuid(), name: z.string().min(1).max(256), reason: z.string().min(1).max(64) })).max(128);
const resolved = z.object({ accountId: account, servers: z.array(RuntimeMcpServerSchema).max(128), bothRun: z.literal(true).optional(),
  labels: z.record(z.uuid(), z.string().min(1).max(256)).refine(value => Object.keys(value).length <= 128).optional(),
  omitted: McpResolveOmittedSchema.optional(),
  /** The delivered servers the caller owns (Myself), by ID; missing from an older control plane. */
  mine: z.array(z.uuid()).max(128).optional(),
  /** The delivered servers whose tool rules the caller may change, by ID; missing from an older control plane. */
  editable: z.array(z.uuid()).max(128).optional() }).strict();
const authorized = z.object({ accountId: account,
  headers: z.record(z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/), z.string().max(16384).refine(value => !/[\r\n\0]/.test(value)))
    .refine(headers => Object.keys(headers).length <= 128),
  expiresAt: z.number().finite().optional(),
}).strict();
const saved = z.object({ accountId: account, id: z.uuid(), revision: z.number().int().positive().safe() }).strict();
const removed = z.object({ accountId: account, ok: z.literal(true) }).strict();
const RESPONSES = { resolve: resolved, authorization: authorized, put: saved, delete: removed, allow: removed } as const;
type Action = keyof typeof RESPONSES;
const failed = () => new Error("MCP request could not complete.");
/** The control plane's refusals a person can act on; anything else stays the generic failure. */
const REFUSALS: Record<string, string> = {
  mcp_name_conflict: "You already have a server with this name in Zeros.",
  mcp_limit: "You already have 64 MCP servers in Zeros.",
  // The main process couldn't admit the repository: GitHub didn't confirm access (B11).
  github_access: "GitHub couldn't confirm your access to this repository.",
};
/** A refusal the person can act on, by its code. */
export class McpHostRefusal extends Error {
  constructor(readonly code: string) { super(REFUSALS[code]); this.name = "McpHostRefusal"; }
}

/** Private engine/main pipe only. No renderer courier, persisted account
 * bearer, idle polling, or late response surviving an account switch. */
export class McpHostControl {
  private readonly pending = new Map<string, {
    action: Action; accountId?: string;
    resolve: (value: unknown) => void; reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>; cleanup: () => void;
  }>();
  private closed = false;
  private epoch = 0;
  private accountId?: string;
  constructor(private readonly send: (line: string) => void, private readonly timeoutMs = 30_000) {}
  get generation(): number { return this.epoch; }
  isCurrent(generation: number, accountId: string): boolean {
    return !this.closed && generation === this.epoch && accountId === this.accountId;
  }
  resolve(admission: McpLocalAdmission, signal?: AbortSignal): Promise<z.infer<typeof resolved>> {
    return this.request({ ...admission, action: "resolve" }, signal) as Promise<z.infer<typeof resolved>>;
  }
  authorize(admission: McpLocalAdmission, serverId: string, accountId: string, force = false, signal?: AbortSignal): Promise<z.infer<typeof authorized>> {
    if (!accountId || accountId !== this.accountId) return Promise.reject(failed());
    return this.request({ ...admission, action: "authorization", accountId, serverId, force }, signal) as Promise<z.infer<typeof authorized>>;
  }
  /** Creates a Myself server in `organizationId` with these secret values (move to Zeros). */
  saveServer(input: { organizationId: string; serverId: string; config: Record<string, unknown>; secrets: { env?: Record<string, string>; headers?: Record<string, string>; oauthClientSecret?: string } }, signal?: AbortSignal): Promise<{ id: string; revision: number }> {
    return (this.request({ ...input, action: "put" }, signal) as Promise<z.infer<typeof saved>>).then((result) => {
      if (result.id !== input.serverId) throw failed();
      return { id: result.id, revision: result.revision };
    });
  }
  removeServer(input: { organizationId: string; serverId: string; expectedRevision: number }, signal?: AbortSignal): Promise<void> {
    return this.request({ ...input, action: "delete" }, signal).then(() => undefined);
  }
  /** Always allow: sets one tool of a Zeros server to Allow, as `accountId`, the account that resolved it. */
  allowTool(input: { organizationId: string; serverId: string; tool: string; readOnly?: boolean }, accountId: string, signal?: AbortSignal): Promise<void> {
    if (!accountId || accountId !== this.accountId) return Promise.reject(failed());
    return this.request({ ...input, action: "allow", accountId }, signal).then(() => undefined);
  }
  private request(input: { action: Action; accountId?: string } & Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    if (this.closed || this.pending.size >= 8 || signal?.aborted) return Promise.reject(failed());
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const cancel = () => { this.finish(requestId)?.reject(failed()); };
      const timer = setTimeout(cancel, this.timeoutMs); timer.unref?.();
      const cleanup = () => signal?.removeEventListener("abort", cancel);
      this.pending.set(requestId, { action: input.action, accountId: input.accountId, resolve, reject, timer, cleanup });
      signal?.addEventListener("abort", cancel, { once: true });
      try { this.send(`${JSON.stringify({ type: "mcp.request", requestId, ...input })}\n`); }
      catch { cancel(); }
    });
  }
  private finish(requestId: string) {
    const entry = this.pending.get(requestId);
    if (entry) { this.pending.delete(requestId); clearTimeout(entry.timer); entry.cleanup(); }
    return entry;
  }
  accept(message: unknown): boolean {
    if (!message || typeof message !== "object" || !("type" in message) || message.type !== "host.mcp.response") return false;
    const msg = message as Record<string, unknown>;
    if (typeof msg.requestId !== "string") return true;
    const entry = this.finish(msg.requestId);
    if (!entry) return true;
    if (msg.error !== undefined) {
      entry.reject(typeof msg.code === "string" && Object.hasOwn(REFUSALS, msg.code) ? new McpHostRefusal(msg.code) : failed());
      return true;
    }
    const result = RESPONSES[entry.action].safeParse(msg.data);
    if (!result.success || (entry.accountId && entry.accountId !== result.data.accountId) ||
        (this.accountId && this.accountId !== result.data.accountId)) { entry.reject(failed()); return true; }
    this.accountId = result.data.accountId;
    entry.resolve(result.data);
    return true;
  }
  reset(): void {
    this.epoch++;
    this.accountId = undefined;
    for (const id of this.pending.keys()) this.finish(id)?.reject(failed());
  }
  close(): void { this.closed = true; this.reset(); }
}
