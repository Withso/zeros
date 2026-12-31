// Zeros browser-host contract.
//
// Electron main owns the browser runtime. The session/confirmation/state wire
// shapes cross only trusted Zeros boundaries. The semantic tool inventory is
// the `zeros_browser` MCP server the engine serves to Claude and Cursor, and
// to Codex when its built-in Browser plugin is switched off or unavailable.
// Codex otherwise keeps OpenAI's Browser plugin/IAB contract, and Claude keeps
// its official Chrome integration when the user chooses it.

import {
  AGENT_PROVIDERS,
  agentProviderHas,
  agentProvidersWith,
  type AgentProviderWith,
} from "./agent-providers";
import type { ConversationId, WorkspaceId } from "./identities";

export const BROWSER_SERVICE_VERSION = 1 as const;
export const BROWSER_TOOL_NAMESPACE = "zeros_browser" as const;
/** The suffix is a fresh random scope for every semantic snapshot. Keeping it
 * in the public ref prevents an older `b1` from silently selecting whatever
 * happens to be first in a newer DOM walk. */
export const BROWSER_ELEMENT_REF_PATTERN =
  "^b[1-9][0-9]{0,8}_[a-f0-9]{24}$" as const;
const BROWSER_ELEMENT_REF = new RegExp(BROWSER_ELEMENT_REF_PATTERN);

export const BROWSER_TOOL_NAMES = [
  "open",
  "snapshot",
  "click",
  "type",
  "key",
  "select",
  "scroll",
  "wait",
  "upload",
  "resize",
  "back",
  "forward",
  "reload",
  "screenshot",
  "trace",
  "close",
] as const;

export type BrowserToolName = (typeof BROWSER_TOOL_NAMES)[number];

export type BrowserJsonValue =
  | null
  | boolean
  | number
  | string
  | BrowserJsonValue[]
  | { [key: string]: BrowserJsonValue };

export interface BrowserToolDefinition {
  name: BrowserToolName;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, BrowserJsonValue>;
    required?: string[];
    additionalProperties: false;
  };
}

const EMPTY_OBJECT_SCHEMA = {
  type: "object",
  properties: {},
  additionalProperties: false,
} as const;

/** Semantic executor manifest, advertised verbatim as the `zeros_browser` MCP
 * tool list. Raw CDP and host-computer control are deliberately absent. */
export const BROWSER_TOOL_DEFINITIONS: readonly BrowserToolDefinition[] = [
  {
    name: "open",
    description:
      "Open an HTTP or HTTPS URL in the isolated Zeros browser and return a semantic page snapshot.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", maxLength: 8_192 },
        width: { type: "integer", minimum: 320, maximum: 2_560 },
        height: { type: "integer", minimum: 320, maximum: 1_800 },
      },
      required: ["url"],
      additionalProperties: false,
    },
  },
  {
    name: "snapshot",
    description:
      "Read the visible page text and interactive elements, assigning tokenized snapshot-scoped refs such as b1_0123456789abcdef01234567 for later actions. A newer snapshot invalidates earlier refs.",
    inputSchema: EMPTY_OBJECT_SCHEMA,
  },
  {
    name: "click",
    description:
      "Click an element from the latest browser snapshot. Consequential controls pause for a Zeros confirmation.",
    inputSchema: {
      type: "object",
      properties: {
        ref: { type: "string", pattern: BROWSER_ELEMENT_REF_PATTERN },
      },
      required: ["ref"],
      additionalProperties: false,
    },
  },
  {
    name: "type",
    description:
      "Enter text into a referenced input. Password fields pause for a Zeros confirmation and their value is never echoed.",
    inputSchema: {
      type: "object",
      properties: {
        ref: { type: "string", pattern: BROWSER_ELEMENT_REF_PATTERN },
        text: { type: "string", maxLength: 20_000 },
        clear: { type: "boolean" },
      },
      required: ["ref", "text"],
      additionalProperties: false,
    },
  },
  {
    name: "key",
    description:
      "Press one key or shortcut, such as Enter, Escape, Tab, ArrowDown or Meta+A, optionally focusing a referenced element first. Enter in a form field, Enter or Space on a control a click would confirm, and either key inside a frame from another origin pause for a Zeros confirmation.",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", maxLength: 40 },
        ref: { type: "string", pattern: BROWSER_ELEMENT_REF_PATTERN },
      },
      required: ["key"],
      additionalProperties: false,
    },
  },
  {
    name: "select",
    description:
      "Choose an option in a referenced select element by its value or visible label, then return a fresh semantic snapshot.",
    inputSchema: {
      type: "object",
      properties: {
        ref: { type: "string", pattern: BROWSER_ELEMENT_REF_PATTERN },
        value: { type: "string", maxLength: 1_000 },
        label: { type: "string", maxLength: 1_000 },
      },
      required: ["ref"],
      additionalProperties: false,
    },
  },
  {
    name: "scroll",
    description:
      "Visibly scroll the shared page by a bounded horizontal and/or vertical distance, then return a fresh semantic snapshot.",
    inputSchema: {
      type: "object",
      properties: {
        x: { type: "integer", minimum: -10_000, maximum: 10_000 },
        y: { type: "integer", minimum: -10_000, maximum: 10_000 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "wait",
    description:
      "Wait until text appears on the page, or for a short delay, for at most 10 seconds. Returns a fresh semantic snapshot.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", maxLength: 500 },
        seconds: { type: "number", minimum: 0.1, maximum: 10 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "upload",
    description:
      "Upload one regular file from the owning Zeros workspace to a referenced file input after confirmation.",
    inputSchema: {
      type: "object",
      properties: {
        ref: { type: "string", pattern: BROWSER_ELEMENT_REF_PATTERN },
        path: { type: "string", maxLength: 4_096 },
      },
      required: ["ref", "path"],
      additionalProperties: false,
    },
  },
  {
    name: "resize",
    description:
      "Resize the isolated browser viewport and return a fresh snapshot.",
    inputSchema: {
      type: "object",
      properties: {
        width: { type: "integer", minimum: 320, maximum: 2_560 },
        height: { type: "integer", minimum: 320, maximum: 1_800 },
      },
      required: ["width", "height"],
      additionalProperties: false,
    },
  },
  {
    name: "back",
    description: "Navigate backward and return a fresh semantic snapshot.",
    inputSchema: EMPTY_OBJECT_SCHEMA,
  },
  {
    name: "forward",
    description: "Navigate forward and return a fresh semantic snapshot.",
    inputSchema: EMPTY_OBJECT_SCHEMA,
  },
  {
    name: "reload",
    description:
      "Reload the current page and return a fresh semantic snapshot.",
    inputSchema: EMPTY_OBJECT_SCHEMA,
  },
  {
    name: "screenshot",
    description:
      "Capture the current viewport as JPEG evidence. Optional annotations point to refs from the latest snapshot.",
    inputSchema: {
      type: "object",
      properties: {
        annotations: {
          type: "array",
          maxItems: 20,
          items: {
            type: "object",
            properties: {
              ref: {
                type: "string",
                pattern: BROWSER_ELEMENT_REF_PATTERN,
              },
              label: { type: "string", maxLength: 80 },
            },
            required: ["ref"],
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "trace",
    description:
      "Persist a bounded JSON trace of browser navigation, console, network, confirmation, and tool activity.",
    inputSchema: EMPTY_OBJECT_SCHEMA,
  },
  {
    name: "close",
    description:
      "Finish agent control and hand the current page to the user. The page, URL, history, cookies, and scroll position remain open until the conversation or Browser use is closed by Zeros.",
    inputSchema: EMPTY_OBJECT_SCHEMA,
  },
] as const;

export interface BrowserSessionOwner {
  workspaceId: WorkspaceId;
  conversationId: ConversationId;
  /** Canonical workspace/worktree root. Uploads are restricted below it. */
  workspaceRoot: string;
}

export interface BrowserSessionAcquireRequest {
  version: typeof BROWSER_SERVICE_VERSION;
  owner: BrowserSessionOwner;
}

export interface BrowserSessionAcquireResponse {
  version: typeof BROWSER_SERVICE_VERSION;
  browserSessionId: string;
}

export interface BrowserSessionReleaseRequest {
  version: typeof BROWSER_SERVICE_VERSION;
  workspaceId: WorkspaceId;
  conversationId: ConversationId;
}

export interface BrowserSessionReleaseResponse {
  version: typeof BROWSER_SERVICE_VERSION;
  released: boolean;
}

/** Stop the agent's current browser action without closing the page. The
 * same interruption the Browser tab's Stop button applies. */
export interface BrowserSessionStopResponse {
  version: typeof BROWSER_SERVICE_VERSION;
  stopped: boolean;
}

export interface BrowserToolInvokeRequest {
  version: typeof BROWSER_SERVICE_VERSION;
  browserSessionId: string;
  tool: BrowserToolName;
  arguments: BrowserJsonValue;
  /** The admitted agent, named on the page's control bar. */
  agent?: AgentControlFamily;
}

export type BrowserToolContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: "image/jpeg" };

export interface BrowserToolResult {
  version: typeof BROWSER_SERVICE_VERSION;
  success: boolean;
  content: BrowserToolContent[];
}

export const BROWSER_RISK_CATEGORIES = [
  "navigation",
  "authentication",
  "payment",
  "publishing",
  "destructive",
  "external-submit",
  "file-upload",
  "download",
  "browser-permission",
] as const;

export type BrowserRiskCategory = (typeof BROWSER_RISK_CATEGORIES)[number];
export const BROWSER_CONFIRMATION_DECISIONS = [
  "allow-once",
  "allow-site",
  "deny",
] as const;
export type BrowserConfirmationDecision =
  (typeof BROWSER_CONFIRMATION_DECISIONS)[number];

/** Main→trusted-renderer authorization request. The browser host creates every
 * field; provider tool arguments never create ids, origins, or grant scopes. */
export interface BrowserConfirmationRequest {
  id: string;
  browserSessionId: string;
  /** Durable Zeros owners used to route the prompt into the exact chat. */
  workspaceId: WorkspaceId;
  conversationId: ConversationId;
  category: BrowserRiskCategory;
  scope?: string;
  origin: string;
  url: string;
  label: string;
  createdAt: number;
}

export interface BrowserAgentPointer {
  x: number;
  y: number;
  action: "move" | "click" | "type" | "scroll";
  updatedAt: number;
}

/** Host-authored presentation state for one browser action. Labels are
 * deliberately concise and must never contain typed values or upload paths. */
export interface BrowserSessionAction {
  sequence: number;
  kind: BrowserToolName | "permission" | "download";
  label: string;
  startedAt: number;
}

export interface BrowserSessionState {
  browserSessionId: string;
  workspaceId: WorkspaceId;
  conversationId: ConversationId;
  url: string;
  title: string;
  loading: boolean;
  /** Native Chromium history availability for trusted browser chrome. */
  canGoBack?: boolean;
  canGoForward?: boolean;
  status: "working" | "awaiting-confirmation" | "ready" | "closed";
  tool?: BrowserToolName | "permission" | "download" | "renderer-crash";
  /** Last controller of the shared page. Trusted browser chrome actions and
   * direct keyboard/pointer input inside the attached guest publish `user`. */
  actor?: "agent" | "user";
  /** Host-computed agent pointer position in guest viewport coordinates. */
  pointer?: BrowserAgentPointer;
  /** Bounded data URL fetched through the isolated browser session. */
  faviconDataUrl?: string;
  /** Last full browser viewport before the live native page was rehosted into
   * compact PiP. Presentation uses this aspect ratio instead of turning the
   * site into a tiny mobile layout. */
  sourceViewport?: { width: number; height: number };
  /** Current/recent high-level activity shown in trusted browser chrome. */
  action?: BrowserSessionAction;
  /** True only while Stop can interrupt active browser work. */
  cancellable?: boolean;
  /** Pointer presence over the currently attached native guest. This is
   * presentation-only state used by the compact PiP host because native
   * WebContentsView mouse events do not bubble through the renderer DOM. */
  surfaceHovered?: boolean;
  /** Compatibility field retained for older renderer builds. Current Browser
   * UI follows `actor` for the full provider-owned session instead of expiring
   * between individual actions. */
  agentActivityUntil?: number;
  /** The person took the page over: the agent keeps its turn, but its next
   * browser action waits until they press Resume. `actor` is `user` while
   * paused. */
  paused?: boolean;
  /** The agent that last drove the page, named by trusted chrome. */
  agent?: AgentControlFamily;
  /** Chromium's net error name for the last failed top-level load, such as
   * `ERR_NAME_NOT_RESOLVED`, until the next navigation starts. Electron paints
   * no error page, so trusted browser chrome reports it. */
  loadError?: string;
  /** Why main closed the page without the user closing its tab. Present only
   * on `closed`; absent for a close the user or Settings asked for. */
  closeReason?: BrowserSessionCloseReason;
}

/** `idle`: hidden and unused for the idle window. `evicted`: another chat's
 * browser needed its place. `crashed`: the page's renderer process ended.
 * `chat-deleted`: its chat was deleted. */
export type BrowserSessionCloseReason =
  | "idle"
  | "evicted"
  | "crashed"
  | "chat-deleted";

export const BROWSER_SESSION_CLOSE_REASONS: readonly BrowserSessionCloseReason[] =
  ["idle", "evicted", "crashed", "chat-deleted"];

/** Something the agent's page did that its Browser tab tells the person
 * about. Every string is host-normalized and bounded; page-supplied text is
 * limited to a dialog's message and a download's file name. */
export type BrowserSessionNotice =
  | {
      kind: "download";
      /** Host-generated; the reveal command takes it, never a path. */
      downloadId: string;
      /** `cancelled`: Stop or a closed page ended it on purpose; its card
       * goes without a word. `off`: the person turned downloads off.
       * `limit`: the page started more files than one action may. */
      state: "progress" | "done" | "failed" | "cancelled" | "off" | "limit";
      fileName: string;
      /** Files of one action share a card; 1 when absent. */
      count?: number;
      /** The name of the folder they are saved to. */
      folder?: string;
      /** Where they come from. */
      site?: string;
      receivedBytes: number;
      /** 0 when the site didn't say. */
      totalBytes: number;
      failure?: "too-large" | "timed-out" | "interrupted" | "not-saved";
    }
  | { kind: "popup"; url: string }
  | { kind: "dialog"; dialog: "alert" | "confirm" | "prompt"; message: string }
  | { kind: "sign-in"; origin: string }
  | { kind: "approval-timed-out"; confirmationId: string }
  /** Main said no to an approval without asking, because too many were
   * already waiting. The tab counts these on one card. */
  | { kind: "approvals-denied" };

export interface BrowserSessionNoticeEvent {
  browserSessionId: string;
  workspaceId: WorkspaceId;
  conversationId: ConversationId;
  notice: BrowserSessionNotice;
}

const NOTICE_TEXT_LIMIT = 300;
const NOTICE_URL_LIMIT = 2_048;

function boundedNoticeText(value: unknown, limit = NOTICE_TEXT_LIMIT): string | null {
  return typeof value === "string" && value.length <= limit ? value : null;
}

function noticeHttpUrl(value: unknown): string | null {
  const text = boundedNoticeText(value, NOTICE_URL_LIMIT);
  if (!text) return null;
  try {
    const url = new URL(text);
    return (url.protocol === "http:" || url.protocol === "https:") &&
      !url.username &&
      !url.password
      ? url.href
      : null;
  } catch {
    return null;
  }
}

function noticeOrigin(value: unknown): string | null {
  const url = noticeHttpUrl(value);
  return url && new URL(url).origin === value ? (value as string) : null;
}

function byteCount(value: unknown): number | null {
  return Number.isSafeInteger(value) && (value as number) >= 0
    ? (value as number)
    : null;
}

/** Validates a notice at the renderer's trust boundary; null drops it. */
export function parseBrowserSessionNoticeEvent(
  value: unknown,
): BrowserSessionNoticeEvent | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const event = value as Record<string, unknown>;
  if (
    !isBrowserProductId(event.browserSessionId) ||
    !isBrowserProductId(event.workspaceId) ||
    !isBrowserProductId(event.conversationId)
  ) {
    return null;
  }
  const raw = event.notice;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const notice = raw as Record<string, unknown>;
  let parsed: BrowserSessionNotice | null = null;
  switch (notice.kind) {
    case "download": {
      const fileName = boundedNoticeText(notice.fileName, 255);
      const receivedBytes = byteCount(notice.receivedBytes);
      const totalBytes = byteCount(notice.totalBytes);
      const failure = notice.failure;
      const count = byteCount(notice.count);
      const folder = boundedNoticeText(notice.folder, 255);
      const site = noticeOrigin(notice.site);
      if (
        !isBrowserProductId(notice.downloadId) ||
        (notice.state !== "progress" &&
          notice.state !== "done" &&
          notice.state !== "failed" &&
          notice.state !== "cancelled" &&
          notice.state !== "off" &&
          notice.state !== "limit") ||
        !fileName ||
        receivedBytes === null ||
        totalBytes === null ||
        (failure !== undefined &&
          failure !== "too-large" &&
          failure !== "timed-out" &&
          failure !== "interrupted" &&
          failure !== "not-saved")
      ) {
        return null;
      }
      parsed = {
        kind: "download",
        downloadId: notice.downloadId,
        state: notice.state,
        fileName,
        receivedBytes,
        totalBytes,
        ...(count ? { count } : {}),
        ...(folder ? { folder } : {}),
        ...(site ? { site } : {}),
        ...(failure ? { failure } : {}),
      };
      break;
    }
    case "popup": {
      const url = noticeHttpUrl(notice.url);
      if (url) parsed = { kind: "popup", url };
      break;
    }
    case "dialog": {
      const message = boundedNoticeText(notice.message);
      if (
        message !== null &&
        (notice.dialog === "alert" ||
          notice.dialog === "confirm" ||
          notice.dialog === "prompt")
      ) {
        parsed = { kind: "dialog", dialog: notice.dialog, message };
      }
      break;
    }
    case "sign-in": {
      const origin = noticeOrigin(notice.origin);
      if (origin) parsed = { kind: "sign-in", origin };
      break;
    }
    case "approval-timed-out":
      if (isBrowserProductId(notice.confirmationId)) {
        parsed = {
          kind: "approval-timed-out",
          confirmationId: notice.confirmationId,
        };
      }
      break;
    case "approvals-denied":
      parsed = { kind: "approvals-denied" };
      break;
  }
  return parsed
    ? {
        browserSessionId: event.browserSessionId,
        workspaceId: event.workspaceId,
        conversationId: event.conversationId,
        notice: parsed,
      }
    : null;
}

/** Agents that drive Zeros-owned browser, computer, and simulator control. */
export const AGENT_CONTROL_FAMILIES = agentProvidersWith("agentControl");
export type AgentControlFamily = AgentProviderWith<"agentControl">;

export function isAgentControlFamily(
  value: unknown,
): value is AgentControlFamily {
  return agentProviderHas(value, "agentControl");
}

/** The name trusted control chrome and approval cards show for an agent. */
export function agentControlName(family: AgentControlFamily): string {
  return AGENT_PROVIDERS[family].productName;
}

/** What trusted control chrome says the agent is doing with its page. A
 * finished action's label stays on the state for history, so it only shows
 * while that action is still running. */
export function browserControlDetail(
  state: Pick<BrowserSessionState, "status" | "action">,
): string {
  if (state.status === "awaiting-confirmation") return "Waiting for approval";
  if (state.status === "working") {
    return state.action?.label || "Using the browser";
  }
  // Between actions the agent is deciding what to do next.
  return "Thinking…";
}

/** What the page's control bar says and offers. Taking over is offered
 * while the agent drives; an approval is answered in the chat, so a waiting
 * page offers only Stop; a taken-over page offers only Resume. */
export function browserControlBarCopy(input: {
  agentName: string;
  state: Pick<BrowserSessionState, "status" | "action">;
  paused: boolean;
}): {
  title: string;
  detail: string;
  mode: "agent" | "waiting" | "paused";
  takeOver: boolean;
  escapeHint: boolean;
} {
  if (input.paused) {
    return {
      title: "You’re in control",
      detail: `${input.agentName} is paused`,
      mode: "paused",
      takeOver: false,
      escapeHint: false,
    };
  }
  const waiting = input.state.status === "awaiting-confirmation";
  return {
    title: input.agentName,
    detail: browserControlDetail(input.state),
    mode: waiting ? "waiting" : "agent",
    takeOver: !waiting,
    escapeHint: true,
  };
}

/** A Browser tab's explicit page color scheme. Absent means System: the page
 * follows the Zeros appearance, so "system" is never stored. */
export type BrowserAppearance = "light" | "dark";

export function normalizeBrowserAppearance(
  value: unknown,
): BrowserAppearance | undefined {
  return value === "light" || value === "dark" ? value : undefined;
}

/** Browser origin permission identity shared by the official-provider adapter
 * and native host. Only apex/www redirects coalesce; subdomains, schemes, and
 * non-default ports retain independent grants. */
export function canonicalBrowserOriginGrantKey(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    const hostname = url.hostname.toLocaleLowerCase().replace(/^www\./, "");
    return `${url.protocol}//${hostname}${url.port ? `:${url.port}` : ""}`;
  } catch {
    return null;
  }
}

/** Which browser an agent family uses in a Local workspace. Cloud workspaces
 * get none of these; callers check placement first. Codex uses the Zeros
 * browser like every agent; Zeros disables its built-in browser plugins. */
export type BrowserRoute = "off" | "claude-chrome" | "zeros";

/** The `[browser]` settings table, normalized with the shipped defaults.
 * Every key has a row in Settings > Browser; retired keys (`codex_enabled`,
 * `in_app_enabled`, `codex_native`, `provider`, `navigation_approval`,
 * `show_agent_cursor`) are ignored. */
export interface BrowserRouteSettings {
  /** "Enable browser use": one switch for every agent. */
  enabled: boolean;
  /** "Use Claude Code with Chrome": Claude uses the user's Chrome instead of
   * the in-app browser. */
  claudeChrome: boolean;
  /** Whether the Zeros browser is open in this build (rollout). Not a
   * setting; the rollout gate clears it. */
  inAppAvailable: boolean;
}

export function browserRouteSettings(raw: unknown): BrowserRouteSettings {
  const table =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const flag = (key: string, fallback: boolean) =>
    typeof table[key] === "boolean" ? (table[key] as boolean) : fallback;
  return {
    enabled: flag("enabled", true),
    claudeChrome: flag("claude_enabled", false),
    inAppAvailable: true,
  };
}

/** "Enable browser use" decides
 * for every agent, Claude's Chrome included. */
export function resolveBrowserRoute(
  agentFamily: string,
  settings: BrowserRouteSettings,
): BrowserRoute {
  if (!settings.enabled) return "off";
  const inApp: BrowserRoute = settings.inAppAvailable ? "zeros" : "off";
  switch (agentFamily) {
    case "claude":
      return settings.claudeChrome ? "claude-chrome" : inApp;
    case "codex":
    case "cursor":
      return inApp;
    default:
      return "off";
  }
}

const BOUNDED_ID = /^[A-Za-z0-9._:-]{1,200}$/;

export function isBrowserToolName(value: unknown): value is BrowserToolName {
  return (
    typeof value === "string" &&
    (BROWSER_TOOL_NAMES as readonly string[]).includes(value)
  );
}

export function isBrowserElementRef(value: unknown): value is string {
  return typeof value === "string" && BROWSER_ELEMENT_REF.test(value);
}

export function isBrowserConfirmationDecision(
  value: unknown,
): value is BrowserConfirmationDecision {
  return (
    typeof value === "string" &&
    (BROWSER_CONFIRMATION_DECISIONS as readonly string[]).includes(value)
  );
}

export function isBrowserProductId(value: unknown): value is string {
  return typeof value === "string" && BOUNDED_ID.test(value);
}
