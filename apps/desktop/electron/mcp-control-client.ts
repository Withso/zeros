import { randomUUID } from "node:crypto";
import { z } from "zod";
import { RuntimeMcpServerSchema } from "@zeros/protocol/cloud-v2-relay";
import { previewControlPlaneBase } from "./dev-workos-auth-policy";
import { GithubAccessError } from "./cloud-github-client";
import type { Channel } from "../src/engine/runtime";

export const MCP_CONTROL_MAX_BYTES = 1024 * 1024;

/** Synchronous safeStorage commit on the private control pipe. Older engines
 * omit requestId; explicit saves receive only a durable success/failure bit. */
export function persistMcpVaultControl(raw: unknown, deps: {
  current(): boolean;
  persist(snapshot: Record<string, unknown>): void;
  write(line: string): boolean;
}): boolean {
  if (!raw || typeof raw !== "object" || !("type" in raw) || raw.type !== "mcp.vault") return false;
  if (!deps.current()) return true;
  const requestId = "requestId" in raw ? z.string().uuid().safeParse(raw.requestId) : undefined;
  if (requestId && !requestId.success) return true;
  let ok = false;
  try {
    if (!("data" in raw) || !raw.data || typeof raw.data !== "object" || Array.isArray(raw.data) ||
      Buffer.byteLength(JSON.stringify(raw)) + 1 > MCP_CONTROL_MAX_BYTES) throw new Error("Invalid MCP vault");
    deps.persist(raw.data as Record<string, unknown>);
    ok = true;
  } catch { /* Never expose storage paths, snapshot values or provider errors. */ }
  if (requestId?.success && deps.current()) {
    try { deps.write(`${JSON.stringify({ type: "host.mcpVaultPersisted", requestId: requestId.data, ok })}\n`); }
    catch { /* The engine may exit after the final live-child check. */ }
  }
  return true;
}

const FAILURE = "MCP request could not complete.";
/** The control plane's opt-in for both-run resolution (its routes.ts): the
 * own server and an organization server of the same name both run, the
 * organization's renamed. Resolve and authorization carry it alike, so a
 * server resolve delivered can also sign in. */
export const MCP_RESOLVE_FEATURES_HEADER = "x-zeros-mcp-features";
export const MCP_BOTH_RUN_FEATURE = "both-run-v1";
/** The resolve answer says `bothRun: true` when both run applied, so the
 * engine also runs a This computer server beside a Zeros server of its name (D49). */
export const MCP_BOTH_RUN_LOCAL_FEATURE = "both-run-local-v1";
/** Both run ships with the Customize redesign: the same channels as the
 * renderer's `customize-redesign` flag (release-channel.ts), kept in step. */
const BOTH_RUN_CHANNELS: readonly Channel[] = ["dev", "alpha"];
/** This desktop's gateway asks before a tool set to Ask runs, so it takes
 * Ask as `tool_permissions` instead of as Off in `disabled_tools`. */
export const MCP_TOOL_PERMISSIONS_FEATURE = "tool-permissions-v1";
/** The resolve answer labels, by ID, each server it renamed ("Linear · Acme",
 * D21), for the chat's Tools list. */
export const MCP_LABELS_FEATURE = "mcp-labels-v1";
/** The resolve answer lists, as `mine`, the delivered servers the caller owns
 * (Myself), so a workspace this Mac owns starts only those of its commands. */
export const MCP_OWNERS_FEATURE = "mcp-owners-v1";
/** The gateway applies the person's own stricter rules for an organization
 * server (`member_tool_permissions`, U9) beside the admin's. */
export const MCP_MEMBER_TOOL_RULES_FEATURE = "member-tool-rules-v1";
/** The resolve answer lists, as `omitted`, the servers the person's own
 * choices left out of the repository, so the chat's Tools list can show
 * Used in's as Off for this repository (U6). */
export const MCP_MEMBER_CHOICES_FEATURE = "member-choices-v1";
/** The resolve answer lists, as `editable`, the delivered servers whose tool
 * rules the person may change (their own, and the organization's while they
 * are an admin), so an Ask card offers Always allow only for those. */
export const MCP_EDITABLE_FEATURE = "mcp-editable-v1";
/** Each resolved server names, as `account`, the person's account it signs
 * in with, so a Local chat's Ask card says "· as ada@acme.example" (B10). */
export const MCP_TOOL_ACCOUNT_FEATURE = "mcp-tool-account-v1";
export function mcpResolveFeatures(channel: Channel): string[] {
  return [...(BOTH_RUN_CHANNELS.includes(channel) ? [MCP_BOTH_RUN_FEATURE, MCP_BOTH_RUN_LOCAL_FEATURE] : []), MCP_TOOL_PERMISSIONS_FEATURE, MCP_LABELS_FEATURE,
    MCP_MEMBER_TOOL_RULES_FEATURE, MCP_MEMBER_CHOICES_FEATURE, MCP_OWNERS_FEATURE, MCP_EDITABLE_FEATURE, MCP_TOOL_ACCOUNT_FEATURE];
}
const labels = z.record(z.uuid(), z.string().min(1).max(256)).refine(value => Object.keys(value).length <= 128);
const omitted = z.array(z.object({ id: z.uuid(), name: z.string().min(1).max(256), reason: z.string().min(1).max(64) })).max(128);
const account = z.string().min(1).max(256).refine(value => [...value].every(character => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127));
const common = { type: z.literal("mcp.request"), requestId: z.string().uuid(), organizationId: z.string().uuid(),
  repository: z.string().max(255).regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/).refine(value => !value.split("/").some(part => part === "." || part === "..")),
  runtimeId: z.string().uuid() };
const secretValues = z.record(z.string().min(1).max(128), z.string().max(16384)).refine(value => Object.keys(value).length <= 128);
// Moving a This computer server to Myself: the definition and its secret values, which never reach the renderer.
const owned = { type: z.literal("mcp.request"), requestId: z.string().uuid(), organizationId: z.string().uuid(), serverId: z.string().uuid() };
const RequestSchema = z.discriminatedUnion("action", [
  z.object({ ...common, action: z.literal("resolve"), accountId: account.optional() }).strict(),
  z.object({ ...common, action: z.literal("authorization"), accountId: account, serverId: z.string().uuid(), force: z.boolean().optional() }).strict(),
  z.object({ ...owned, action: z.literal("put"), config: z.record(z.string(), z.unknown()),
    secrets: z.object({ env: secretValues.optional(), headers: secretValues.optional(), oauthClientSecret: z.string().max(16384).optional() }).strict() }).strict(),
  z.object({ ...owned, action: z.literal("delete"), expectedRevision: z.number().int().positive().safe() }).strict(),
  // Always allow from an Ask card: one tool of a Zeros server to Allow, as the account the card's server runs as.
  z.object({ ...owned, action: z.literal("allow"), accountId: account, tool: z.string().min(1).max(256), readOnly: z.boolean().optional() }).strict(),
]);
/** Control-plane refusals the engine may name to the person; every other failure stays FAILURE. */
const REFUSALS = new Set(["mcp_name_conflict", "mcp_limit"]);
/** GitHub couldn't confirm this person's access to the repository a chat resolves for (B11). */
const GITHUB_ACCESS = "github_access";
class Refusal extends Error { constructor(readonly code: string) { super(FAILURE); } }
const REQUEST_MAX_BYTES = { resolve: 16 * 1024, authorization: 16 * 1024, put: 256 * 1024, delete: 16 * 1024, allow: 16 * 1024 } as const;
const AuthorizationSchema = z.object({ headers: z.record(z.string().min(1).max(128).regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/),
  z.string().max(16384).refine(value => !/[\r\n\0]/.test(value))).refine(value => Object.keys(value).length <= 128),
  expiresAt: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional() });
type ControlRequest = z.infer<typeof RequestSchema>;
type Session = { accessToken: string; sub: string; accountId?: string; sessionId?: string; provider?: string };
interface Dependencies {
  session(): Promise<Session | null>;
  baseUrl(): string;
  fetch: typeof fetch;
  current(): boolean;
  /** Writes only to this child's private stdin, never an event or log sink. */
  write(line: string): boolean;
  onSessionChanged(listener: () => void): () => void;
  /** Existing native GitHub user/App intersection; no provider token enters
   * this client's response, the renderer, or an engine environment. */
  admitRepository?(input: { organizationId: string; repository: string }): Promise<void>;
  /** Resolve features this build takes; none keeps the released behaviour. */
  resolveFeatures?(): readonly string[];
}
const identity = (session: Session) => JSON.stringify([session.provider, session.sub, session.accountId, session.sessionId]);
const accountId = (session: Session) => account.parse(session.accountId ?? session.sub);

function bounded<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) { void promise.catch(() => {}); return Promise.reject(new Error(FAILURE)); }
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error(FAILURE));
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

async function readBounded(stream: ReadableStream<Uint8Array>, signal: AbortSignal): Promise<string> {
  const reader = stream.getReader(), chunks: Uint8Array[] = []; let size = 0;
  try {
    for (;;) {
      const chunk = await bounded(reader.read(), signal); if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > MCP_CONTROL_MAX_BYTES) throw new Error(FAILURE);
      chunks.push(chunk.value);
    }
  } finally { void reader.cancel().catch(() => {}); reader.releaseLock(); }
  return Buffer.concat(chunks).toString("utf8");
}

/** One exact sidecar generation. Resolved values cross only the private pipe;
 * the renderer, logs, environment and provider credential stores are absent. */
export class McpControlClient {
  private generation = 0;
  private disposed = false;
  private readonly pending = new Map<string, AbortController>();
  private readonly admissions = new Map<string, { expiresAt: number; promise: Promise<void> }>();
  private readonly unsubscribe: () => void;

  constructor(private readonly deps: Dependencies) {
    this.unsubscribe = deps.onSessionChanged(() => {
      this.generation++;
      this.admissions.clear();
      for (const controller of this.pending.values()) controller.abort();
      this.write({ type: "host.mcp.accountChanged" });
    });
  }

  async receive(raw: unknown): Promise<boolean> {
    if (!raw || typeof raw !== "object" || !("type" in raw) || raw.type !== "mcp.request") return false;
    if (this.disposed || !this.deps.current()) return true;
    const requestId = "requestId" in raw && z.string().uuid().safeParse(raw.requestId).success ? String(raw.requestId) : undefined;
    if (!requestId || this.pending.has(requestId)) return true;
    let request: ControlRequest;
    try {
      const action = "action" in raw && typeof raw.action === "string" && Object.hasOwn(REQUEST_MAX_BYTES, raw.action) ? raw.action as keyof typeof REQUEST_MAX_BYTES : "resolve";
      if (Buffer.byteLength(JSON.stringify(raw)) > REQUEST_MAX_BYTES[action]) throw new Error(FAILURE);
      request = RequestSchema.parse(raw);
      if (this.pending.size >= 8) throw new Error(FAILURE);
    } catch { this.write({ type: "host.mcp.response", requestId, error: FAILURE }); return true; }
    const generation = this.generation, controller = new AbortController();
    this.pending.set(requestId, controller);
    const deadline = setTimeout(() => controller.abort(), 27_000); deadline.unref?.();
    try {
      const data = await this.request(request, generation, controller.signal);
      if (generation !== this.generation || !this.deps.current() || this.disposed) return true;
      controller.signal.throwIfAborted();
      const response = { type: "host.mcp.response", requestId, data };
      if (Buffer.byteLength(JSON.stringify(response)) + 1 > MCP_CONTROL_MAX_BYTES) throw new Error(FAILURE);
      if (!this.write(response)) throw new Error(FAILURE);
    } catch (error) {
      if (generation === this.generation) this.write({ type: "host.mcp.response", requestId, error: FAILURE, ...(error instanceof Refusal ? { code: error.code } : {}) });
    } finally { clearTimeout(deadline); if (this.pending.get(requestId) === controller) this.pending.delete(requestId); }
    return true;
  }

  private async request(request: ControlRequest, generation: number, signal: AbortSignal) {
    const session = await bounded(this.deps.session(), signal);
    if (!session || !session.accessToken || ("accountId" in request && request.accountId !== undefined && request.accountId !== accountId(session))) throw new Error(FAILURE);
    const origin = this.deps.baseUrl(), url = new URL(origin);
    // An origin, or a Zeros Dev preview's exact router base.
    const preview = previewControlPlaneBase(url);
    if (!preview && ((url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname))) ||
      url.username || url.password || url.pathname !== "/" || url.search || url.hash)) throw new Error(FAILURE);
    const assertCurrent = async () => {
      const current = await bounded(this.deps.session(), signal);
      if (!current || identity(current) !== identity(session) || this.generation !== generation || this.disposed || !this.deps.current() || this.deps.baseUrl() !== origin)
        throw new Error(FAILURE);
    };
    await assertCurrent();
    if (request.action === "put" || request.action === "delete") return this.ownedServer(request, session, preview ?? url.origin, assertCurrent, signal);
    if (request.action === "allow") return this.allowTool(request, session, preview ?? url.origin, assertCurrent, signal);
    const admissionKey = JSON.stringify([request.organizationId, request.repository.toLowerCase(), request.runtimeId]);
    if (this.deps.admitRepository) {
      let admission = this.admissions.get(admissionKey);
      if (!admission || admission.expiresAt <= Date.now()) {
        if (this.admissions.size >= 128) this.admissions.delete(this.admissions.keys().next().value!);
        const promise = this.deps.admitRepository({ organizationId: request.organizationId, repository: request.repository }).catch(error => {
          if (this.admissions.get(admissionKey)?.promise === promise) this.admissions.delete(admissionKey);
          // Only that it was GitHub access reaches the engine, never GitHub's words.
          throw error instanceof GithubAccessError ? new Refusal(GITHUB_ACCESS) : error;
        });
        admission = { expiresAt: Date.now() + 120_000, promise };
        this.admissions.set(admissionKey, admission);
      }
      await bounded(admission.promise, signal);
      await assertCurrent();
    }
    const base = `${preview ?? url.origin}/v1/organizations/${request.organizationId}/extensions`;
    const features = this.deps.resolveFeatures?.() ?? [];
    const endpoint = request.action === "resolve" ? `${base}/mcp/resolve` : `${base}/${request.serverId}/mcp/authorization`;
    const response = await bounded(this.deps.fetch(endpoint, {
      method: "POST", redirect: "error", signal,
      headers: { authorization: `Bearer ${session.accessToken}`, "content-type": "application/json",
        ...(features.length ? { [MCP_RESOLVE_FEATURES_HEADER]: features.join(",") } : {}) },
      body: JSON.stringify({ repository: request.repository, runtime: { kind: "local", id: request.runtimeId, admitted: true },
        ...(request.action === "authorization" && request.force !== undefined ? { force: request.force } : {}) }),
    }), signal);
    if (!response.ok || !response.body) {
      if (response.status === 404) this.admissions.delete(admissionKey);
      void response.body?.cancel().catch(() => {}); throw new Error(FAILURE);
    }
    const text = await readBounded(response.body, signal);
    await assertCurrent();
    const body: unknown = JSON.parse(text);
    const result = request.action === "resolve"
      ? z.object({ servers: z.array(RuntimeMcpServerSchema).max(128), bothRun: z.literal(true).optional(), labels: labels.optional(),
        omitted: omitted.optional(), mine: z.array(z.uuid()).max(128).optional(), editable: z.array(z.uuid()).max(128).optional() }).parse(body)
      : AuthorizationSchema.parse(body);
    return { accountId: accountId(session), ...result };
  }

  /** PUT or DELETE one Myself server. Only its id and revision come back. */
  private async ownedServer(request: Extract<ControlRequest, { action: "put" | "delete" }>, session: Session, origin: string, assertCurrent: () => Promise<void>, signal: AbortSignal) {
    let body: Record<string, unknown>;
    if (request.action === "put") {
      const config = { ...request.config };
      // Published identity names this service's client document, as the renderer's own saves do.
      if (config.oauth_client_mode === "metadata") {
        if (!origin.startsWith("https://")) throw new Error(FAILURE);
        config.oauth_client_id = `${origin}/.well-known/mcp-client.json`;
      }
      body = { kind: "mcp", owner: "user", repository: null, expectedRevision: null, config, secrets: request.secrets };
    } else body = { expectedRevision: request.expectedRevision };
    const response = await bounded(this.deps.fetch(`${origin}/v1/organizations/${request.organizationId}/extensions/${request.serverId}`, {
      method: request.action === "put" ? "PUT" : "DELETE", redirect: "error", signal,
      headers: { authorization: `Bearer ${session.accessToken}`, "content-type": "application/json", "idempotency-key": randomUUID() },
      body: JSON.stringify(body),
    }), signal);
    const text = response.body ? await readBounded(response.body, signal) : "";
    await assertCurrent();
    let parsed: unknown = null;
    try { parsed = JSON.parse(text); } catch { /* A non-JSON body is a plain failure. */ }
    if (!response.ok) {
      const code = z.object({ error: z.object({ code: z.string() }) }).safeParse(parsed);
      throw code.success && REFUSALS.has(code.data.error.code) ? new Refusal(code.data.error.code) : new Error(FAILURE);
    }
    if (request.action === "delete") return { accountId: accountId(session), ...z.object({ ok: z.literal(true) }).parse(parsed) };
    const { extension } = z.object({ extension: z.object({ id: z.string().uuid(), revision: z.number().int().positive().safe() }) }).parse(parsed);
    return { accountId: accountId(session), id: extension.id, revision: extension.revision };
  }

  /** Always allow: the control plane checks the person may change the server's rules. Only success comes back. */
  private async allowTool(request: Extract<ControlRequest, { action: "allow" }>, session: Session, origin: string, assertCurrent: () => Promise<void>, signal: AbortSignal) {
    const response = await bounded(this.deps.fetch(`${origin}/v1/organizations/${request.organizationId}/extensions/${request.serverId}/mcp/always-allow`, {
      method: "POST", redirect: "error", signal,
      headers: { authorization: `Bearer ${session.accessToken}`, "content-type": "application/json", "idempotency-key": randomUUID() },
      body: JSON.stringify({ tool: request.tool, ...(request.readOnly !== undefined ? { readOnly: request.readOnly } : {}) }),
    }), signal);
    const text = response.body ? await readBounded(response.body, signal) : "";
    await assertCurrent();
    if (!response.ok) throw new Error(FAILURE);
    z.object({ revision: z.number().int().positive().safe() }).loose().parse(JSON.parse(text));
    return { accountId: accountId(session), ok: true as const };
  }

  private write(message: object): boolean {
    if (this.disposed || !this.deps.current()) return false;
    try { return this.deps.write(`${JSON.stringify(message)}\n`); } catch { return false; }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true; this.generation++; this.unsubscribe();
    for (const controller of this.pending.values()) controller.abort();
    this.pending.clear();
    this.admissions.clear();
  }
}
