import { codexTerminalAdvice } from "@zeros/protocol/codex-chat";
import { CURSOR_MCP_SERVERS_BLOCKED } from "@zeros/protocol/cursor-mcp-policy";
import { cloudFailureMessage, CloudProviderFailureSchema, type CloudProviderFailure, type CloudV2Agent } from "@zeros/protocol/cloud-v2-relay";
import type { BridgeAgentFailure } from "@zeros/protocol/messages";
import { redactLogSecrets, sanitizeProviderDisplayText } from "@zeros/protocol/scrub";
import { normalizeProviderError } from "./drivers/shared/provider-error";
import { WorkspaceError, type WorkerConfig } from "./workspace/scope";

const reasonForKind: Record<string, CloudProviderFailure["reason"]> = {
  "auth-required": "auth-required", "verification-required": "verification-required",
  "cloud-credentials-unavailable": "credentials-unavailable", "rate-limited": "rate-limited",
  "session-expired": "session-expired", "model-unavailable": "model-unavailable", "transport-closed": "provider-unavailable",
};
const kindForReason: Record<CloudProviderFailure["reason"], BridgeAgentFailure["kind"]> = {
  "auth-required": "auth-required", "verification-required": "verification-required",
  "credentials-unavailable": "cloud-credentials-unavailable", "rate-limited": "rate-limited",
  "session-expired": "session-expired", "model-unavailable": "protocol-error", "provider-unavailable": "transport-closed",
  // Creator pays: no Creator is an account condition (no new chat fixes it); the cloud reason carries the specific copy.
  "creator-required": "auth-required",
};
const object = (value: unknown): Record<string, unknown> | undefined => value && typeof value === "object" ? value as Record<string, unknown> : undefined;

const UNEXPLAINED = "The agent could not complete this request.", OWN_WORDS_MAX = 2_000;
const CLOSED_CODE = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;
const NATIVE = Symbol("native-failure");
export type NativeFailure = { code?: string; status?: number };

/** The provider's own code and HTTP status. A driver's cleaned error keeps them where only this reads them. A kind of ours is no code of its. */
export function nativeFailure(provider: CloudV2Agent, error: unknown): NativeFailure {
  const kept = (object(error) as { [NATIVE]?: NativeFailure } | undefined)?.[NATIVE];
  if (kept) return kept;
  const { code, status } = normalizeProviderError(provider, error);
  return { ...(code && CLOSED_CODE.test(code) && !(code in reasonForKind) && code !== "protocol-error" && redactLogSecrets(code) === code ? { code } : {}),
    ...(status !== undefined ? { status } : {}) };
}

/** An error of this program: neither one that a driver cleaned nor a notice from the agent's own stream. */
export const programError = (error: unknown): error is Error => error instanceof Error && !(NATIVE in error);

/** What the agent itself said, for the person who started the turn. Only an error its driver cleaned, or a notice from its own
 * stream: the driver took its credentials out, this takes out every other known kind. */
function ownWords(error: unknown): string | undefined {
  if (programError(error)) return;
  const said = object(error)?.message;
  return typeof said === "string" ? sanitizeProviderDisplayText(said).slice(0, OWN_WORDS_MAX).trim() || undefined : undefined;
}

function retryAt(value: unknown, now = Date.now()): number | undefined {
  const seen = new Set<unknown>();
  const read = (input: unknown, depth: number): number | undefined => {
    if (depth > 5 || seen.has(input)) return;
    seen.add(input);
    const record = object(input);
    if (!record) return;
    // Cursor SDK 1.5 RateLimitError: Retry-After as ms, then the window reset.
    if (Number.isSafeInteger(record.retryAfterMs) && (record.retryAfterMs as number) >= 0) return now + (record.retryAfterMs as number);
    const reset = object(record.rateLimit)?.reset;
    if (Number.isSafeInteger(reset) && (reset as number) * 1000 >= now) return (reset as number) * 1000;
    const headers = record.headers;
    const raw = headers instanceof Headers ? headers.get("retry-after")
      : object(headers)?.["retry-after"] ?? object(headers)?.["Retry-After"];
    if (typeof raw === "string" && raw.length <= 128) {
      const deadline = /^\d+$/.test(raw.trim()) ? now + Number(raw) * 1000 : Date.parse(raw);
      if (Number.isSafeInteger(deadline) && deadline >= now) return deadline;
    }
    return read(record.error, depth + 1) ?? read(record.data, depth + 1) ?? read(record.cause, depth + 1);
  };
  return read(value, 0);
}

export function providerFailure(provider: CloudV2Agent, error: unknown, stage?: BridgeAgentFailure["stage"], confirmedKind?: string): BridgeAgentFailure {
  // A retired worker route is an adoption miss, not evidence that the native
  // provider lost its conversation. The desktop must still be able to re-adopt.
  if (error instanceof WorkspaceError) return { kind: error.code === "session-expired" ? "session-expired"
    : error.code === "auth-required" ? "auth-required" : "protocol-error",
    agentId: provider, ...(stage ? { stage } : {}), message: error.message };
  // The Cursor driver already named the servers a team policy blocks.
  if (provider === "cursor" && object(error)?.providerCode === CURSOR_MCP_SERVERS_BLOCKED && error instanceof Error)
    return { kind: "protocol-error", agentId: provider, providerCode: CURSOR_MCP_SERVERS_BLOCKED, message: error.message, ...(stage ? { stage } : {}) };
  const native = normalizeProviderError(provider, error);
  const code = native.code ?? object(error)?.providerCode;
  const advice = provider === "codex" ? codexTerminalAdvice(code) : undefined;
  if (advice && typeof code === "string") return { kind: "protocol-error", agentId: provider, providerCode: code, message: advice, advice, ...(stage ? { stage } : {}) };
  const carried = CloudProviderFailureSchema.safeParse(object(error)?.cloud);
  const category = confirmedKind ?? (typeof object(error)?.code === "string" && reasonForKind[String(object(error)!.code)] ? String(object(error)!.code) : native.category);
  const reason = reasonForKind[category];
  const deadline = reason === "rate-limited" ? retryAt(error) : undefined;
  const cloud = carried.success && carried.data.provider === provider ? carried.data : reason ? {
    source: "provider" as const, provider, reason,
    ...(deadline !== undefined ? { retryAt: deadline } : {}),
  } : undefined;
  // Beside `cloud`, never inside it: an older app refuses an unknown field there.
  const limitResetsAt = cloud?.source === "provider" && cloud.reason === "rate-limited" ? object(error)?.limitResetsAt : undefined;
  const { code: providerCode } = nativeFailure(provider, error);
  return { kind: cloud ? kindForReason[cloud.reason] : "protocol-error", agentId: provider, ...(stage ? { stage } : {}), ...(providerCode ? { providerCode } : {}),
    message: cloud ? cloudFailureMessage(cloud) : ownWords(error) ?? UNEXPLAINED, ...(cloud ? { cloud } : {}), ...(Number.isSafeInteger(limitResetsAt) ? { limitResetsAt: limitResetsAt as number } : {}) };
}

export function isModelOverload(failure: BridgeAgentFailure | undefined, native: NativeFailure | undefined): boolean {
  if (failure?.cloud?.source !== "provider" || failure.cloud.reason !== "provider-unavailable") return false;
  // A streamed Codex notice omits the code that its terminal error still carries.
  const code = native?.code ?? failure.providerCode;
  return code === "serverOverloaded" || code === "overloaded" || code === "overloaded_error";
}

/** One verdict for advertised readiness and every new native admission. */
export function providerAvailability(provider: CloudV2Agent, config: WorkerConfig, installed: boolean): CloudProviderFailure | undefined {
  // Creator pays: an activated workspace's agents run on the current Creator's logins, which the config names (no secret).
  if (installed && config.actingUser === 1 && config.agentLogins)
    return config.agentLogins[provider] ? undefined : { source: "provider", provider, reason: "auth-required" };
  const login = config.agents[provider];
  const reason = !installed ? "provider-unavailable" : !login ? "auth-required"
    : "expiresAt" in login && login.expiresAt <= Date.now() ? "credentials-unavailable" : undefined;
  return reason ? { source: "provider", provider, reason } : undefined;
}

export function retainProviderFailure(provider: CloudV2Agent, error: unknown, message: string): Error {
  const failure = providerFailure(provider, error);
  const { cloud } = failure;
  const retained = Object.assign(new Error(message), { code: cloud?.source === "provider" ? cloud.reason === "model-unavailable" ? "model-unavailable" : failure.kind
    : failure.providerCode ?? failure.kind, ...(cloud ? { cloud } : {}), ...(failure.limitResetsAt ? { limitResetsAt: failure.limitResetsAt } : {}) });
  return Object.defineProperty(retained, NATIVE, { value: nativeFailure(provider, error) });
}
