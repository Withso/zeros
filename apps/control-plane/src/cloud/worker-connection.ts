import { DRIVE_FEATURE } from "./drive-config.js";
import { ENVIRONMENT_RELOAD_FEATURE } from "./environment-contract.js";
import WebSocket from "ws";
import { AGENT_HANDOVERS_WORKER_FEATURE, CLOUD_V2_MAX_FRAME_BYTES, CLOUD_V2_WORKER_BRIDGE_PATH, CLOUD_V2_WORKER_BRIDGE_PROTOCOL, CHECKOUT_SOURCE_FEATURE, SETUP_NEWER_CODE_FEATURE, REPOSITORY_NAMES_FEATURE, DEV_FIXTURE_GIT_FEATURE, DIRECT_GITHUB_FEATURE, HISTORY_CADENCE_FEATURE, HISTORY_GZIP_FEATURE, MCP_KEEP_RUNNING_FEATURE, MCP_OFF_HERE_FEATURE, MCP_TOOL_PERMISSIONS_WORKER_FEATURE, REPOSITORY_RUN_ACTIONS_FEATURE, REVIEW_EFFORT_FEATURE, MCP_MEMBER_TOOL_RULES_WORKER_FEATURE, MCP_TOOL_ACCOUNT_WORKER_FEATURE } from "./contract.js";
import { QUIET_REPORT_FEATURE } from "./machine-activity.js";
import type { CloudV2Workspace } from "./store.js";

/** Port credentials stay out of ordinary documents; only an authorized sync
 * grant may also deliver them to the person's Mac. */
export type WorkerRoute = { workspace: CloudV2Workspace; accessEpoch: string; url: string | null; token: string | null; bootId: string | null;
  /** Which start the route belongs to: how many stops came before it. */
  stopGeneration?: string;
  executionMode?: "legacy" | "prepared" | "active"; recoveryAttemptId?: string; workerTokenHash?: string | null; stopBootIds?: readonly string[]; portToken?: unknown };
const peerFeatures = new WeakMap<WebSocket, ReadonlySet<string>>();
export const workerSupportsActingUser = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has("acting-user-v1") ?? false;
export const workerSupportsCreatorLogins = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has("creator-agent-logins-v1") ?? false;
export const workerSupportsCreatorModels = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has("creator-agent-models-v1") ?? false;
export const workerSupportsCreatorCommitIdentity = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has("creator-commit-identity-v1") ?? false;
export const workerSupportsApi = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has("workspace-api-v1") ?? false;
export const workerSupportsLocalCommands = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has("local-commands-v1") ?? false;
export const workerSupportsLocalCommandReason = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has("local-commands-reason-v1") ?? false;
export const workerSupportsWorkspaceCommands = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has("workspace-commands-v1") ?? false;
export const workerSupportsAgentHandovers = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has(AGENT_HANDOVERS_WORKER_FEATURE) ?? false;
export const workerSupportsDeviceCommands = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has("device-commands-v1") ?? false;
export const workerSupportsNotifyUser = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has("notify-user-v1") ?? false;
export const workerSupportsMcp = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has("mcp-v1") ?? false;
export const workerSupportsMcpKeepRunning = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has(MCP_KEEP_RUNNING_FEATURE) ?? false;
export const workerSupportsMcpOffHere = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has(MCP_OFF_HERE_FEATURE) ?? false;
export const workerSupportsMcpToolPermissions = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has(MCP_TOOL_PERMISSIONS_WORKER_FEATURE) ?? false;
export const workerSupportsMcpToolAccount = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has(MCP_TOOL_ACCOUNT_WORKER_FEATURE) ?? false;
export const workerSupportsMcpMemberToolRules = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has(MCP_MEMBER_TOOL_RULES_WORKER_FEATURE) ?? false;
export const workerSupportsSetup = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has("workspace-setup-v1") ?? false;
export const workerSupportsRepositoryBehavior = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has("repository-behavior-v1") ?? false;
export const workerSupportsReviewEffort = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has(REVIEW_EFFORT_FEATURE) ?? false;
export const workerSupportsRepositoryRunActions = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has(REPOSITORY_RUN_ACTIONS_FEATURE) ?? false;
export const workerSupportsRepositorySetup = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has("repository-setup-v1") ?? false;
export const workerSupportsCheckout = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has("checkout-v2") ?? false;
export const workerSupportsCheckoutSource = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has(CHECKOUT_SOURCE_FEATURE) ?? false;
export const workerSupportsGithub = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has("github-pr-v1") ?? false;
export const workerSupportsGithubUserTokens = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has("github-user-token-v1") ?? false;
export const workerSupportsHistoryReplacement = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has("history-replace-v1") ?? false;
export const workerSupportsBootTimings = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has("boot-timings-v1") ?? false;
export const workerSupportsCheckoutFailureCause = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has("checkout-failure-cause-v1") ?? false;
export const workerSupportsCheckoutUpstream = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has("checkout-upstream-v1") ?? false;
export const workerSupportsDrive = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has(DRIVE_FEATURE) ?? false;
export const workerSupportsDirectGithub = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has(DIRECT_GITHUB_FEATURE) ?? false;
export const workerSupportsHistoryCadence = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has(HISTORY_CADENCE_FEATURE) ?? false;
export const workerSupportsHistoryGzip = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has(HISTORY_GZIP_FEATURE) ?? false;
export const workerSupportsHistoryDigests = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has("history-digest-v1") ?? false;
export const workerSupportsHistoryBatch = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has("history-batch-v1") ?? false;
export const workerSupportsCutRevision = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has("cut-revision-v1") ?? false;
export const workerSupportsMergePreview = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has("merge-preview-v1") ?? false;
export const workerSupportsSetupNewerCode = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has(SETUP_NEWER_CODE_FEATURE) ?? false;
export const workerSupportsRepositoryNames = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has(REPOSITORY_NAMES_FEATURE) ?? false;
export const workerSupportsSetupRerun = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has("setup-rerun-v1") ?? false;
export const workerSupportsLiveWaiting = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has("live-waiting-v1") ?? false;
export const workerSupportsContextCompact = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has("context-compact-v1") ?? false;
export const workerSupportsAttachmentResume = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has("attachment-resume-v1") ?? false;
export const workerSupportsFileSizes = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has("file-sizes-v1") ?? false;
export const workerSupportsInteractionResults = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has("interaction-result-v1") ?? false;
export const workerSupportsMcpFormFields = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has("mcp-form-fields-v1") ?? false;
export const workerSupportsTurnEvents = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has("turn-events-v1") ?? false;
export const workerSupportsGitIdentity = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has("git-identity-v1") ?? false;
export const workerSupportsCodeReview = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has("code-review-v1") ?? false;
export const workerSupportsEnvironmentReload = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has(ENVIRONMENT_RELOAD_FEATURE) ?? false;
export const workerSupportsEnvironment = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has("workspace-environment-v1") ?? false;
export const workerSupportsDevFixtureGit = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has(DEV_FIXTURE_GIT_FEATURE) ?? false;
export const workerSupportsRuntimeUpdate = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has("runtime-update-v1") ?? false;
export const workerSupportsPushSignals = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has("push-signals-v1") ?? false;
export const workerSupportsQuietReports = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has(QUIET_REPORT_FEATURE) ?? false;
export const workerSupportsPush = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has("worker-push-v1") ?? false;

/** file-link-v1 (cloud/file-links): the worker serves `link-open` clients. */
export const workerSupportsFileLinks = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has("file-link-v1") ?? false;
export const workerSupportsFileLinkFolders = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has("file-link-v2") ?? false;

export const workerSupportsAgentInteractions = (socket: WebSocket): boolean => peerFeatures.get(socket)?.has("agent-interactions-v1") ?? false;

export type WorkerConnectionReason = "route_unavailable" | "route_invalid" | "gateway" | "server_unavailable" | "refused" | "transport" | "timeout" | "cancelled";
export type WorkerConnectionStatusClass = "none" | "2xx" | "3xx" | "4xx" | "5xx";
export type WorkerResponseBodyClass = "empty" | "text" | "html" | "json" | "binary" | "truncated" | "incomplete";
export class WorkerConnectionFailure extends Error {
  constructor(readonly reason: WorkerConnectionReason, readonly statusClass: WorkerConnectionStatusClass = "none",
    readonly status?: number, readonly responseBodyClass?: WorkerResponseBodyClass) {
    super("Worker connection unavailable.");
  }
}

function bodyClass(body: Buffer): WorkerResponseBodyClass {
  if (!body.length) return "empty";
  if (body.includes(0)) return "binary";
  const text = body.toString("utf8").trim();
  if (/^(?:<!doctype\s+html|<html(?:\s|>))/i.test(text)) return "html";
  try { JSON.parse(text); return "json"; } catch { return "text"; }
}

export function dialWorker(route: WorkerRoute, grant: string, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<WebSocket> {
  if (!route.url || !route.token) throw new WorkerConnectionFailure("route_unavailable");
  let url: URL;
  try { url = new URL(route.url); } catch { throw new WorkerConnectionFailure("route_invalid"); }
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && url.hostname === "127.0.0.1")) ||
      url.username || url.password || url.search || url.hash || url.pathname !== "/" || !/^[A-Za-z0-9._~+/=-]{16,8192}$/.test(route.token))
    throw new WorkerConnectionFailure("route_invalid");
  if (options.signal?.aborted) throw new WorkerConnectionFailure("cancelled");
  const timeoutMs = Math.min(15_000, Math.max(0, options.timeoutMs ?? 15_000));
  if (!Number.isFinite(timeoutMs) || timeoutMs === 0) throw new WorkerConnectionFailure("timeout");
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:"; url.pathname = CLOUD_V2_WORKER_BRIDGE_PATH;
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, CLOUD_V2_WORKER_BRIDGE_PROTOCOL, {
      headers: { Cookie: `_port_auth=${route.token}`, "X-Zeros-Worker-Auth": grant },
      maxPayload: CLOUD_V2_MAX_FRAME_BYTES, perMessageDeflate: false, followRedirects: false,
    });
    let settled = false, refusal: WorkerConnectionFailure | undefined, bodyTimer: NodeJS.Timeout | undefined;
    let closeResponse: (() => void) | undefined;
    const cleanup = () => { clearTimeout(timer); clearTimeout(bodyTimer); closeResponse?.(); options.signal?.removeEventListener("abort", abort); };
    const fail = (reason: WorkerConnectionReason, statusClass: WorkerConnectionStatusClass = "none") => {
      if (settled) return;
      settled = true; cleanup(); reject(refusal ?? new WorkerConnectionFailure(reason, statusClass)); ws.terminate();
    };
    const abort = () => fail("cancelled");
    // An explicit refusal can take ten seconds at the provider. The caller's
    // original connect deadline, not a fresh retry budget, bounds this wait.
    const timer = setTimeout(() => fail("timeout"), timeoutMs);
    options.signal?.addEventListener("abort", abort, { once: true });
    ws.on("upgrade", response => {
      peerFeatures.set(ws, new Set(String(response.headers["x-zeros-worker-features"] ?? "").split(",").map(value => value.trim())));
    });
    ws.on("error", () => fail("transport"));
    ws.on("unexpected-response", (_request, response) => {
      const status = response.statusCode ?? 0;
      const statusClass: WorkerConnectionStatusClass = status >= 500 && status < 600 ? "5xx" : status >= 400 && status < 500 ? "4xx"
        : status >= 300 && status < 400 ? "3xx" : status >= 200 && status < 300 ? "2xx" : "none";
      const reason = status === 502 || status === 504 ? "gateway" : status === 503 ? "server_unavailable" : "refused";
      refusal = new WorkerConnectionFailure(reason, statusClass, status, "incomplete");
      closeResponse = () => response.destroy();
      let bytes = 0;
      const chunks: Buffer[] = [];
      const finish = (responseBodyClass: WorkerResponseBodyClass) => {
        if (settled) return;
        refusal = new WorkerConnectionFailure(reason, statusClass, status, responseBodyClass); fail(reason, statusClass);
      };
      // A provider response never becomes a log payload, and its body cannot
      // extend the original dial deadline or grow an unbounded buffer.
      bodyTimer = setTimeout(() => finish("incomplete"), 500);
      response.on("data", (chunk: Buffer) => {
        bytes += chunk.byteLength;
        if (bytes > 1024) finish("truncated");
        else chunks.push(chunk);
      });
      response.once("end", () => finish(bodyClass(Buffer.concat(chunks))));
      response.once("error", () => finish("incomplete"));
      response.once("aborted", () => finish("incomplete"));
    });
    ws.once("open", () => { if (settled) { ws.terminate(); return; } settled = true; cleanup(); resolve(ws); });
  });
}
