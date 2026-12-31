import { CloudProviderError } from "./provider-error.js";
type CloudProviderCreateRejectionCode = "limit_reached" | "member_limit_reached" | "trial_compute_limit_reached";
import { startBoatSpan } from "../tracing.js";

export type BoatCredentials = { apiKey: string; preview?: never; billingOrg?: string } |
  { preview: { id: string; proof: string }; apiKey?: never; billingOrg?: never };

export type BoatApiClientOptions = BoatCredentials & {
  timeoutMs: number;
  fetch?: typeof fetch;
  /** Receives bounded, value-free explanations of uncertified create
   * refusals. Defaults to console.warn; delivery failures are ignored. */
  diagnostics?: (line: string) => void;
};
const MAX_RESPONSE_BYTES = 1024 * 1024;
/** Boat sandbox identifiers use a fixed-length unambiguous alphabet. */
export const BOAT_RESOURCE_ID_PATTERN = /^bx_[23456789abcdefghjkmnpqrstuvwxyz]{8}$/;
/** Boat reports an organization-billed sandbox's wallet as its `team`. */
export const BOAT_BILLING_ORG_PATTERN =
  /^team_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REJECTION_FIELDS = new Set(["ok", "type", "status", "code", "message", "error", "requestId"]);
const REJECTION_ERROR_FIELDS = new Set(["code", "message", "status", "details"]);
// This is the account-limit document observed with the qualified trial and
// member concurrent-cap refusals. Unknown diagnostic fields leave the dispatch
// uncertain, rather than allowing a newly introduced allocation/operation
// receipt to masquerade as a refusal.
const REJECTION_LIMIT_FIELDS = new Set([
  "accessTier", "accountPlan", "activeSandboxes", "activeStates", "billingStatus", "billingUrl",
  "blockedReason", "canCreate", "canStart", "checkoutRequired", "contactMessage",
  "creationRatePerMinute", "creationRequestsPerDay", "creationRequestsPerHour",
  "creditBalanceHours", "creditBalanceSeconds", "creditPurchasedSeconds", "creditSecondsPerDollar",
  "creditUsedSeconds", "currentLimits", "displayPrice", "dollars", "endTrialOrFirstPayment",
  "error", "giftLimit", "hasPaymentHistory", "hasSeatPlan", "hasSubscription", "includedSeconds",
  "key", "last24hUsageSeconds", "liveUsageSeconds", "maxActiveSandboxes", "maxCreationRequestsPerDay",
  "maxCreationRequestsPerMinute", "memberMaxActiveSandboxes", "message", "note", "pack",
  "packBalanceDollars", "packBalanceHours",
  "packBalanceSeconds", "package", "perDay", "perHour", "perMinute", "persistsAcrossMonths",
  "plan", "planName", "purchasable", "sandboxPlanDollars", "sandboxPlanKey", "sandboxPlanTiers",
  "seconds", "secondsPerDollar", "serviceAccount", "standardLimits", "startBlockedReason",
  "startLimits", "startTrial", "startsPerDay", "startsPerHour", "startsPerMinute", "status",
  "subscriptionCancelAtPeriodEnd", "subscriptionCurrentPeriodEnd", "subscriptionQuotaSeconds",
  "subscriptionRemainingSeconds", "subscriptionStatus", "subscriptionTrialEndsAt",
  "trialComputeCapSeconds", "trialLimits", "trialLine", "unlimited", "upgradeEffects",
]);

// A refusal never names an allocation or a deletion operation.
const PROVIDER_IDENTIFIER = /(?<![A-Za-z0-9])(?:bx|bdop)_[A-Za-z0-9]/;
// Concurrent-allocation refusals are documented by the create endpoint. The
// trial cap's exact error envelope is additionally live-qualified; a generic
// 429, budget error, malformed envelope or later retry is not proof.
const CERTIFIED_CREATE_REJECTIONS = new Set<string>(["limit_reached", "member_limit_reached", "trial_compute_limit_reached"]);
// Documented refusal codes that are safe to name in operator diagnostics.
const NAMEABLE_REFUSAL_CODES = new Set<string>([...CERTIFIED_CREATE_REJECTIONS, "rate_limited", "daily_limit_reached"]);
// No place, or too many starts (docs.boat.dev/limits): true for the whole account, and over once others stop or time has
// passed. Not the trial's used up hours, the limit on plain requests, or a 503, which is one machine that did not start.
const START_REFUSALS = new Set<string>(["limit_reached", "member_limit_reached", "rate_limited", "daily_limit_reached"]);
// Diagnostics name only plain camelCase field names; anything that could carry
// an identifier or token is redacted.
const NAMEABLE_FIELD = /^[a-z][A-Za-z]{0,39}$/;
const MAX_SHOWN_REASONS = 8, MAX_COLLECTED_REASONS = 32;

type RefusalReason = { rank: number; text: string };
type CreateRefusalAssessment = { code: CloudProviderCreateRejectionCode | null; reasons: RefusalReason[] };

/** The single certification rule for a create 429: every structural check
 * that failed is a reason, and only a refusal without reasons is certified.
 * Reasons carry shapes and plain field names, never values. */
function assessCreateRefusal(value: Record<string, unknown> | null): CreateRefusalAssessment {
  const reasons = new Map<string, number>();
  const add = (rank: number, text: string) => { if (reasons.size < MAX_COLLECTED_REASONS && !reasons.has(text)) reasons.set(text, rank); };
  const field = (key: string) => NAMEABLE_FIELD.test(key) && !PROVIDER_IDENTIFIER.test(key) ? key : "<redacted>";
  const message = (candidate: unknown) => {
    if (candidate === undefined) return;
    if (typeof candidate !== "string") add(0, "message_shape");
    else if (PROVIDER_IDENTIFIER.test(candidate)) add(1, "identifier_in_message");
  };
  if (!value) add(0, "envelope_not_json");
  else {
    if (value.ok !== false || value.type !== "sandbox.error" || value.status !== 429) add(0, "envelope_shape");
    for (const key of Object.keys(value)) if (!REJECTION_FIELDS.has(key)) add(1, `unknown_envelope_key:${field(key)}`);
    if (typeof value.requestId !== "string" || !/^req_[a-zA-Z0-9_-]{1,124}$/.test(value.requestId)) add(0, "request_id_shape");
    if (typeof value.code !== "string" || !CERTIFIED_CREATE_REJECTIONS.has(value.code)) add(0, "unrecognized_code");
    message(value.message);
    const nested = value.error;
    if (!nested || typeof nested !== "object" || Array.isArray(nested)) add(0, "error_shape");
    else {
      const error = nested as Record<string, unknown>;
      if (error.status !== 429 || error.code !== value.code) add(0, "error_code_or_status");
      for (const key of Object.keys(error)) if (!REJECTION_ERROR_FIELDS.has(key)) add(1, `unknown_error_key:${field(key)}`);
      message(error.message);
      if ("details" in error) {
        if (!error.details || typeof error.details !== "object" || Array.isArray(error.details)) add(0, "details_shape");
        else {
          const pending: Array<{ value: unknown; depth: number }> = [{ value: error.details, depth: 0 }];
          for (let nodes = 0; pending.length;) {
            const next = pending.pop()!;
            if (++nodes > 2048 || next.depth > 8) { add(0, "details_too_large"); break; }
            if (typeof next.value === "string" && PROVIDER_IDENTIFIER.test(next.value)) add(1, "identifier_in_details");
            if (next.value && typeof next.value === "object") {
              if (!Array.isArray(next.value))
                for (const key of Object.keys(next.value)) if (!REJECTION_LIMIT_FIELDS.has(key)) add(2, `unknown_detail_key:${field(key)}`);
              for (const child of Object.values(next.value)) pending.push({ value: child, depth: next.depth + 1 });
            }
          }
        }
      }
    }
  }
  const ordered = [...reasons].map(([text, rank]) => ({ rank, text }))
    .sort((a, b) => a.rank - b.rank || (a.text < b.text ? -1 : a.text > b.text ? 1 : 0));
  return ordered.length === 0
    ? { code: value!.code as CloudProviderCreateRejectionCode, reasons: [] }
    : { code: null, reasons: ordered };
}

/** Only qualified admission rejections, never arbitrary vendor error text. */
export class BoatCreateRejectedError extends CloudProviderError {
  constructor(
    code: string, retryable: boolean,
    readonly createRejectionCode: CloudProviderCreateRejectionCode,
    options: { retryAfterMs?: number; httpStatus?: number; startRefused?: boolean },
  ) {
    super(code, "Boat API request did not succeed", retryable, options);
  }
}

/** Preserve the public error code while retaining only Boat's closed boot
 * classification. Raw provider codes/messages never leave this boundary. */
export class BoatBootPendingError extends CloudProviderError {
  constructor(options?: { retryAfterMs?: number }) {
    super("provider_request_failed", "Boat API request did not succeed", true, { ...options, httpStatus: 409 });
  }
}

/** Boat says the machine is stopped or in error, not still booting. */
export class BoatNotReadyError extends CloudProviderError {
  constructor(options?: { retryAfterMs?: number }) {
    super("provider_request_failed", "Boat API request did not succeed", false, { ...options, httpStatus: 409 });
  }
}

/** Boat deleted the disk of a sandbox that stayed stopped for 14 days, so it
 * can never be resumed or forked. The public code is unchanged; a caller that
 * knows the allocation decides what the loss means. */
export class BoatSnapshotExpiredError extends CloudProviderError {
  constructor() {
    super("provider_request_failed", "Boat API request did not succeed", false, { httpStatus: 409 });
  }
}

/** Boat refused a fork outright, for instance while its source is still being
 * archived by a stop. Nothing was created; a later attempt can succeed. */
export class BoatForkRefusedError extends CloudProviderError {
  constructor() {
    super("provider_request_failed", "Boat API request did not succeed", true, { httpStatus: 409 });
  }
}

const MAX_RETRY_AFTER_MS = 300_000;
// A retry cannot clear an hour or day start window; the longest wait paces it.
const START_WINDOW_MS: Readonly<Record<string, number>> = {
  minute: 60_000, hour: MAX_RETRY_AFTER_MS, day: MAX_RETRY_AFTER_MS,
};

/** Every 429 names its wait in a Retry-After header, a refused start and a 503
 * also in `retryAfterSeconds`, the per-IP limit in `retryAfter`. Their
 * position in the envelope is undocumented, so the envelope, its error and
 * the error's details are read, and the longest wait wins. A refused start
 * without one is paced by its rolling `window`. */
function retryAfterMs(response: Response, value: Record<string, unknown> | null): number | undefined {
  const waits: number[] = [], windows: number[] = [];
  const seconds = (candidate: unknown) => {
    const parsed = typeof candidate === "number" ? candidate
      : typeof candidate === "string" && /^\d{1,7}(?:\.\d{1,3})?$/.test(candidate) ? Number(candidate) : NaN;
    if (Number.isFinite(parsed) && parsed > 0) waits.push(parsed * 1000);
  };
  const object = (candidate: unknown) =>
    candidate && typeof candidate === "object" && !Array.isArray(candidate) ? candidate as Record<string, unknown> : null;
  seconds(Number(response.headers.get("retry-after")));
  const error = object(value?.error);
  const startRefused = value?.code === "rate_limited" || error?.code === "rate_limited";
  for (const scope of [value, error, object(error?.details)]) {
    if (!scope) continue;
    seconds(scope.retryAfterSeconds);
    seconds(scope.retryAfter);
    if (startRefused && typeof scope.window === "string" && Object.hasOwn(START_WINDOW_MS, scope.window))
      windows.push(START_WINDOW_MS[scope.window]!);
  }
  const named = waits.length ? waits : windows;
  return named.length ? Math.min(Math.ceil(Math.max(...named)), MAX_RETRY_AFTER_MS) : undefined;
}

/** Credentials are sent only to the provider's pinned API origin. Redirects,
 * response bodies and vendor error text never enter coordinator diagnostics. */
// The API path accepts only [A-Za-z0-9_=&%.-] in a query; escape the rest,
// mirroring encodeCursor in cloud-provider-evidence.ts.
const encodeListCursor = (cursor: string) =>
  encodeURIComponent(cursor).replace(/[!'()*~]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);

type BoatRequestInput = {
  method?: "GET" | "POST" | "PATCH" | "DELETE" | "PUT";
  body?: unknown;
  idempotencyKey?: string;
  confirmDelete?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Complete snapshot trees are larger than ordinary API documents. */
  maxResponseBytes?: number;
};

export class BoatApiClient {
  private readonly fetcher: typeof fetch;
  constructor(private readonly options: BoatApiClientOptions) {
    if (options.preview) {
      if (!/^[a-z0-9]{8}$/.test(options.preview.id) || !/^[0-9a-f]{64}$/.test(options.preview.proof) ||
          options.apiKey !== undefined || options.billingOrg !== undefined) throw new Error("Invalid Boat preview credential");
    } else if (
      typeof options.apiKey !== "string" ||
      !/^[\x21-\x7e]{16,4096}$/.test(options.apiKey)
    )
      throw new Error("Invalid Boat credential");
    if (
      !Number.isSafeInteger(options.timeoutMs) ||
      options.timeoutMs < 100 ||
      options.timeoutMs > 610_000
    )
      throw new Error("Invalid Boat request deadline");
    if (options.billingOrg !== undefined && !BOAT_BILLING_ORG_PATTERN.test(options.billingOrg))
      throw new Error("Invalid Boat billing organization");
    this.fetcher = options.fetch ?? fetch;
  }

  private readonly reported = new Map<string, number>();

  /** At most one report per distinct explanation per ten minutes. Reporting
   * never changes how the refusal itself is classified. */
  private reportUncertifiedRefusal(value: Record<string, unknown> | null, reasons: RefusalReason[]): void {
    try {
      const refusal = typeof value?.code === "string" && NAMEABLE_REFUSAL_CODES.has(value.code) ? value.code : "other";
      const shown = reasons.slice(0, MAX_SHOWN_REASONS).map(reason => reason.text);
      const hidden = reasons.length - shown.length;
      const line = `[boat] create refusal not certified (${refusal}): ${shown.join(",")}${hidden > 0 ? `,+${hidden} more` : ""}`;
      const now = Date.now(), last = this.reported.get(line);
      if (last !== undefined && now - last < 10 * 60_000) return;
      if (this.reported.size >= 64) this.reported.delete(this.reported.keys().next().value!);
      this.reported.delete(line); this.reported.set(line, now);
      (this.options.diagnostics ?? (message => console.warn(message)))(line);
    } catch { /* diagnostics are best effort */ }
  }

  async request(path: string, input: BoatRequestInput = {}): Promise<Record<string, unknown>> {
    const span = startBoatSpan(input.method ?? "GET", path);
    try {
      const value = await this.send(path, input, span ? status => span.status(status) : undefined);
      span?.end();
      return value;
    } catch (error) {
      span?.end(error);
      throw error;
    }
  }

  private async send(
    path: string,
    input: BoatRequestInput,
    onStatus?: (status: number) => void,
  ): Promise<Record<string, unknown>> {
    if (
      !/^\/[a-zA-Z0-9/_-]+(?:\?[a-zA-Z0-9_=&%.-]+)?$/.test(path) ||
      path.startsWith("//") ||
      path.includes("..")
    )
      throw new Error("Invalid Boat API path");
    const maxResponseBytes = input.maxResponseBytes ?? MAX_RESPONSE_BYTES;
    if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 1 ||
        maxResponseBytes > 64 * 1024 * 1024 ||
        (maxResponseBytes > MAX_RESPONSE_BYTES &&
          (!/^\/snapshots\/[A-Za-z0-9_-]{1,160}\/tree$/.test(path) || (input.method ?? "GET") !== "GET")))
      throw new Error("Invalid Boat response limit");
    const preview = this.options.preview;
    // Only the preview gateway still uses the former snapshot route.
    const route = preview ? path.replace(/^\/saved-snapshots(?=\/|\?|$)/, "/named-snapshots") : path;
    const base = preview ? "https://internal.zeros.build/dev-boat/v1" : "https://boat.dev/api/v1";
    // The preview gateway sets the environment and labels itself and rejects those fields.
    if (preview && input.body && typeof input.body === "object") {
      const body = { ...input.body } as Record<string, unknown>;
      if (input.method === "POST" && (path === "/sandboxes" || /^\/sandboxes\/[^/]+\/fork$/.test(path))) {
        delete body.noEnv;
        delete body.keepFiles;
        delete body.labels;
        input = { ...input, body };
      } else if (input.method === "PATCH" && /^\/sandboxes\/[^/]+$/.test(path) && "labels" in body) {
        delete body.labels;
        if (Object.keys(body).length === 0) return { ok: true };
        input = { ...input, body };
      }
    }
    const headers = new Headers({
      ...(preview && { "x-zeros-preview-id": preview.id }),
      authorization: `Bearer ${preview ? preview.proof : this.options.apiKey}`,
      accept: "application/json",
    });
    if (input.body !== undefined)
      headers.set("content-type", "application/json");
    if (input.idempotencyKey)
      headers.set("idempotency-key", input.idempotencyKey);
    if (input.confirmDelete)
      headers.set("x-ascii-confirm-delete", input.confirmDelete);
    // Pin lifecycle, snapshot storage and allowance requests to the configured
    // wallet. Idempotent replays send the same scope, key and body.
    if (this.options.billingOrg)
      headers.set("x-boat-org", this.options.billingOrg);
    const timeoutMs = input.timeoutMs ?? this.options.timeoutMs;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 610_000)
      throw new Error("Invalid Boat request deadline");
    const signal = AbortSignal.any([
      AbortSignal.timeout(timeoutMs),
      ...(input.signal ? [input.signal] : []),
    ]);
    try {
      const response = await this.fetcher(base + route, {
        method: input.method ?? "GET",
        headers,
        redirect: "error",
        signal,
        ...(input.body !== undefined
          ? { body: JSON.stringify(input.body) }
          : {}),
      });
      onStatus?.(response.status);
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      const reader = response.body?.getReader();
      try {
        if (reader)
          for (;;) {
            const next = await reader.read();
            if (next.done) break;
            bytes += next.value.byteLength;
            if (bytes > maxResponseBytes)
              throw new CloudProviderError(
                "provider_response_too_large",
                "Boat response exceeded its size limit",
                false,
              );
            chunks.push(next.value);
          }
      } finally {
        await reader?.cancel().catch(() => {});
      }
      let body: unknown;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        body = null;
      }
      const value =
        body && typeof body === "object" && !Array.isArray(body)
          ? (body as Record<string, unknown>)
          : null;
      if (!response.ok || value?.ok === false) {
        // Boat may report the nonrenewable trial compute allowance as HTTP
        // 429 even while /limits says canStart. Waiting cannot replenish it.
        const trialBudgetExhausted = response.status === 429 &&
          value?.code === "trial_compute_limit_reached";
        const retryable =
          (response.status === 429 && !trialBudgetExhausted) ||
          response.status === 408 ||
          response.status >= 500 ||
          (response.status === 409 && value?.code === "idempotency_in_progress");
        const code =
          response.status === 404
            ? "provider_not_found"
            : response.status === 401 || response.status === 403
              ? "provider_credential_rejected"
              : response.status === 402 || trialBudgetExhausted
                ? "provider_budget_exhausted"
                : response.status === 429
                  ? "provider_rate_limited"
                  : "provider_request_failed";
        const wait = retryAfterMs(response, value);
        const retryOptions = { httpStatus: response.status, ...(wait !== undefined ? { retryAfterMs: wait } : {}) };
        if (path === "/saved-snapshots" && input.method === "POST") {
          if (response.status === 402 && value?.code === "credit_required")
            throw new CloudProviderError("computer_snapshot_credit_required", "Boat snapshot credit required", false, retryOptions);
          if (response.status === 403 && value?.code === "plan_required")
            throw new CloudProviderError("computer_snapshot_plan_required", "Boat snapshot plan required", false, retryOptions);
          if (response.status === 409 && value?.code === "save_in_progress")
            throw new CloudProviderError("computer_snapshot_save_in_progress", "Boat snapshot save in progress", false, retryOptions);
        }
        if (response.status === 409 && ["boat_restoring", "boat_starting", "sandbox_starting"].includes(String(value?.code)))
          throw new BoatBootPendingError(retryOptions);
        // Commands wait for Boat to finish preparing a noEnv machine.
        if (response.status === 409 && value?.code === "sandbox_securing") throw new BoatBootPendingError(retryOptions);
        if (response.status === 409 && value?.code === "sandbox_not_ready") throw new BoatNotReadyError(retryOptions);
        if (response.status === 409 && value?.code === "snapshot_data_expired") throw new BoatSnapshotExpiredError();
        if (response.status === 409 && value?.code === "fork_failed" && input.method === "POST" && /^\/sandboxes\/[A-Za-z0-9_-]+\/fork$/.test(path))
          throw new BoatForkRefusedError();
        const allocation = (path === "/sandboxes" || /^\/sandboxes\/[A-Za-z0-9_-]+\/fork$/.test(path)) &&
          input.method === "POST" && Boolean(input.idempotencyKey);
        const resuming = input.method === "POST" && /^\/sandboxes\/[A-Za-z0-9_-]+\/resume$/.test(path);
        const size = input.body && typeof input.body === "object" && "type" in input.body ? input.body.type : undefined;
        if ((allocation || resuming) && size === "large" && response.status === 403 && value?.code === "machine_class_plan_required")
          throw new CloudProviderError("provider_size_refused", "Boat refused the machine size", false, retryOptions);
        if (resuming && size && ((response.status === 409 && value?.code === "sandbox_running_stop_first") ||
            ([400, 409, 422].includes(response.status) && value?.code === "type_too_small")))
          throw new CloudProviderError("provider_resize_unavailable", "Boat cannot resize this machine", false, retryOptions);
        // A prior request under this key might already have succeeded. Never treat this as a refusal.
        if (allocation && response.status === 409 && value?.code === "idempotency_key_reused")
          throw new CloudProviderError("provider_idempotency_conflict", "Boat request differs from an earlier attempt", true, retryOptions);
        const assessment = allocation && response.status === 429 ? assessCreateRefusal(value) : null;
        if ((allocation || resuming) && response.status === 429 && START_REFUSALS.has(String(value?.code))) Object.assign(retryOptions, { startRefused: true });
        if (assessment?.code) throw new BoatCreateRejectedError(code, retryable, assessment.code, retryOptions);
        if (assessment) this.reportUncertifiedRefusal(value, assessment.reasons);
        throw new CloudProviderError(
          code,
          "Boat API request did not succeed",
          retryable,
          retryOptions,
        );
      }
      // Hosting returns the route fields at the top level; unlike the older
      // endpoints it does not promise an `ok` envelope. Its caller validates
      // the private/protected/localhost fields before using the route.
      const hostPort = input.method === "POST" && /^\/sandboxes\/[a-zA-Z0-9_-]+\/host$/.test(path);
      if (!value || (value.ok !== true && !(hostPort && value.ok === undefined)))
        throw new CloudProviderError(
          "provider_response_invalid",
          "Boat returned an invalid response",
          false,
        );
      return value;
    } catch (error) {
      if (error instanceof CloudProviderError) throw error;
      throw new CloudProviderError(
        signal.aborted
          ? "provider_request_timeout"
          : "provider_request_unavailable",
        "Boat request could not be confirmed",
        true,
      );
    }
  }

  /** One page of the account's sandboxes for inventory sweeps. A page holds
   * full sandbox documents, so no per-sandbox inspect follows. */
  async listSandboxes(
    input: { cursor?: string | null; limit?: number } = {},
  ): Promise<{ sandboxes: unknown[]; nextCursor: string | null }> {
    // Boat publishes no maximum page size; 100 is the size the operator
    // inventory (cloud-provider-evidence.ts) has paged this endpoint with.
    const limit = input.limit ?? 100;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new Error("Invalid Boat list page size");
    const cursor = input.cursor ?? null;
    // Cursors are opaque (a standard base64 cursor carries +/=). Percent-
    // encode so the request path keeps its documented query character set
    // instead of rejecting a valid page turn.
    if (cursor !== null && (cursor.length === 0 || cursor.length > 512))
      throw new CloudProviderError(
        "provider_response_invalid",
        "Boat returned an invalid response",
        false,
      );
    const page = await this.request(
      `/sandboxes?limit=${limit}${cursor ? `&cursor=${encodeListCursor(cursor)}` : ""}`,
    );
    const pageInfo =
      page.pageInfo && typeof page.pageInfo === "object" && !Array.isArray(page.pageInfo)
        ? (page.pageInfo as Record<string, unknown>)
        : null;
    if (!Array.isArray(page.sandboxes) || !pageInfo)
      throw new CloudProviderError(
        "provider_response_invalid",
        "Boat returned an invalid response",
        false,
      );
    const nextCursor =
      pageInfo.hasMore === true && typeof pageInfo.nextCursor === "string"
        ? pageInfo.nextCursor
        : null;
    return { sandboxes: page.sandboxes, nextCursor };
  }
}
