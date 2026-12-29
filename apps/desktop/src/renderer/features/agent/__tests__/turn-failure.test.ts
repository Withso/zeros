import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { AgentMessage } from "@zeros/protocol/agent-messages";
import { PROVIDER_OUTAGE_CODE } from "@zeros/protocol/provider-notice-policy";
import { isDuplicateTerminalProse, turnFailureForCard, turnFailureDisplay, type TurnFailure } from "../turn-failure";
import { resetTimeLabel, TurnFailureCard } from "../turn-failure-card";
import { AgentNoticeText } from "../agent-notice";
import { metaForEvent } from "../renderers/event-meta";
import { renderDetail } from "../renderers/event-row-renderer";
import type { RendererContext } from "../renderers/types";

const notice: AgentMessage = {
  id: "n1",
  kind: "error_notice",
  severity: "error",
  recoverable: false,
  message: "Selected model is at capacity. Please try a different model.",
  createdAt: 2,
  turnFailure: { turnId: "u1", kind: "protocol-error" },
};

describe("persistent turn failure card", () => {
  it.each(["opencode", "antigravity"] as const)("keeps the %s API key rejection in the agent's words", provider => {
    const message = "Invalid API key provided.";
    const failure = turnFailureForCard({ events: [{ ...notice, message }], turnId: "u1", provider });
    expect(failure?.message).toBe(message);
    expect(failure?.title).toBeUndefined();
  });

  it.each([
    ["ExpiredTokenException: The security token included in the request is expired", "Refresh your AWS credentials"],
    ["UnrecognizedClientException: The security token included in the request is invalid", "Refresh your AWS credentials"],
    ["Could not load credentials from any providers", "Refresh your AWS credentials"],
    ["The config profile (fixture) could not be found.", "Refresh your AWS credentials"],
    ["Amazon Bedrock: 403 You don't have access to the model with the specified model ID.", "Check model access"],
    ["AccessDeniedException: User arn:aws:iam::000000000000:user/fixture cannot perform bedrock:InvokeModel", "Check model access"],
    ["ValidationException: The provided model identifier is invalid.", "Check model access"],
    ["ValidationException: Invocation of model ID with on-demand throughput isn’t supported. Retry your request with the ID or ARN of an inference profile.", "Check model access"],
  ])("routes a Claude Bedrock rejection to Claude settings: %s", (message, detail) => {
    const failure = turnFailureForCard({ events: [{ ...notice, message }], turnId: "u1", provider: "claude" })!;
    expect(failure.provider).toBe("claude");
    const html = renderToStaticMarkup(createElement(TurnFailureCard, { failure, onReconnect: vi.fn() }));
    expect(html).toContain("Open Claude settings");
    expect(html).toContain(detail);
    expect(html).not.toMatch(/arn:aws|Exception|Retry in new chat/);
  });
  it.each(["This image format is not supported", "Tool use is not authorized by your organization policy"])(
    "keeps Bedrock request errors about input or policy on their own cards: %s", message => {
      const failure = turnFailureForCard({
        events: [{ ...notice, message: `Amazon Bedrock: ${message}` }], turnId: "u1", provider: "claude",
      })!;
      expect(failure.remedy).toBeUndefined();
      expect(failure.message).toContain(message);
    });
  it.each([
    ["auth-required", "Google Cloud credentials expired or invalid · API Error: 401 Request had invalid authentication credentials.",
      "Run gcloud auth application-default login in a terminal", "Open Claude settings"],
    ["protocol-error", "Google Cloud authentication failed · if credentials are current, check GCP IAM permissions and Vertex AI model access · API Error: 403 This model requires data sharing to be enabled for your project.",
      "This model requires data sharing to be enabled for your project.", "Open Claude settings"],
    ["protocol-error", "The model claude-opus-5-5 is not available on your vertex deployment. Try --model to switch to claude-opus-5, or ask your admin to enable this model.",
      "Newer models need the region global, us or eu.", "Choose another model"],
    ["protocol-error", "No projectId was given and it could not be resolved from credentials.", "Add a project ID in Claude settings", "Open Claude settings"],
  ])("explains a Google Cloud %s and offers what fixes it: %s", (kind, message, detail, action) => {
    const failure = turnFailureForCard({ events: [], turnId: "u1", provider: "claude", status: "failed",
      fallback: { kind, message: `Google Cloud Vertex AI: ${message}` } as never })!;
    const html = renderToStaticMarkup(createElement(TurnFailureCard, { failure, onReconnect: vi.fn(), onChooseModel: vi.fn(), onRetry: vi.fn() }));
    expect(html).toContain(detail);
    expect(html).toContain(action);
    expect(html).toContain("Open Claude settings");
    expect(html).toContain("Retry");
    expect(html).not.toMatch(/API Error|--model|IAM|Sign in|new chat/);
  });
  it.each([
    ["Could not load Google Cloud credentials · Could not load the default credentials.", "Google Cloud credentials need attention"],
    ["Google Cloud authentication failed · check GCP IAM permissions · API Error: 403 Permission denied.", "Google Cloud refused the request"],
  ])("recognizes Google Cloud turned on in Claude's own settings: %s", (message, title) => {
    expect(turnFailureForCard({ events: [], turnId: "u1", provider: "claude", status: "failed",
      fallback: { kind: "auth-required", message } as never })).toMatchObject({ remedy: "vertex", title });
  });
  it("keeps other Google Cloud errors on their own cards", () => {
    const failure = turnFailureForCard({ events: [{ ...notice, message: "Google Cloud Vertex AI: This image format is not supported" }],
      turnId: "u1", provider: "claude" })!;
    expect(failure.remedy).toBeUndefined();
    expect(failure.message).toContain("This image format is not supported");
  });
  it("offers a model picker for a saved model without a Bedrock mapping", () => {
    const message = "This model is unavailable on Amazon Bedrock. Choose another Claude model.";
    const failure = turnFailureForCard({ events: [], turnId: "u1", provider: "claude",
      fallback: { kind: "protocol-error", message },
    })!;
    const html = renderToStaticMarkup(createElement(TurnFailureCard, { failure, onChooseModel: vi.fn(), onReconnect: vi.fn() }));
    expect(html).toContain("Choose another model");
    expect(html).not.toContain("Open Claude settings");
  });
  it("gives Claude subscription restrictions one settings-first card", () => {
    const message = "Your organization has disabled Claude subscription access for Claude Code · Use an Anthropic API key instead, or ask your admin to enable access";
    const event = { ...notice, message: `Claude Code error: ${message}` };
    const answer = { kind: "text", id: "duplicate", role: "agent", text: message, createdAt: 1 } as const;
    expect(isDuplicateTerminalProse(answer, event)).toBe(true);
    const failure = turnFailureForCard({ events: [answer, event], turnId: "u1", status: "failed", provider: "claude" })!;
    const html = renderToStaticMarkup(createElement(TurnFailureCard, {
      failure, onReconnect: vi.fn(), onRetry: vi.fn(), onRetryNewChat: vi.fn(),
    }));
    expect(html).toContain("Claude subscription access is turned off for your organization");
    expect(html).toContain("Use an Anthropic API key, or ask your admin to turn it on.");
    expect(html).toContain("Use API key");
    expect(html).toContain("Retry");
    expect(html).not.toMatch(/Claude Code error|Retry in new chat|font-mono/);
  });

  it("keeps a persisted OpenAI model refusal's private diagnostics out of every chat presentation", () => {
    const message = "Codex: unexpected status 403 Forbidden: Project `proj_fixture` does not have access to model `gpt-6.1-sol`, url: https://proxy.example.test/v2/cloud/proxy/openai/responses, cf-ray: fixture-ray, request id: fixture-request";
    const event = JSON.parse(JSON.stringify({ ...notice, message }));
    const failure = turnFailureForCard({ events: [event], turnId: "u1", status: "failed" })!;
    const presentations = [
      renderToStaticMarkup(createElement(TurnFailureCard, { failure })),
      renderToStaticMarkup(createElement(AgentNoticeText, { message })),
      renderToStaticMarkup(renderDetail(event, {} as RendererContext)),
      metaForEvent(event).target,
    ];
    for (const text of presentations) {
      expect(text).toContain("Pick another model.");
      expect(text).toContain("GPT-6.1 Sol");
      expect(text).not.toMatch(/proj_fixture|https:|fixture-ray|fixture-request/);
    }
    expect(event.message).toBe(message); // Presentation never rewrites diagnostics/history.
  });

  it.each([
    { code: "consumer_terms_accept_on_web", folder: "/repo", terms: "web", label: "Review on claude.ai" },
    { code: "consumer_terms_review_in_terminal", folder: "/repo", terms: "terminal", label: "Open in Terminal" },
    { code: "consumer_terms_review_in_terminal", folder: "cloud://org/ws", terms: "terminal", label: "Review on claude.ai" },
  ])("offers $label for Claude's $code in $folder, with Retry and no new chat", ({ code, folder, terms, label }) => {
    const failure = turnFailureForCard({ events: [{ ...notice, code, message: "Accept the updated Consumer Terms, then retry." }], turnId: "u1", status: "failed", provider: "claude" })!;
    expect(failure).toMatchObject({ terms, newChatAllowed: false });
    const html = renderToStaticMarkup(createElement(TurnFailureCard, { failure, folder, onRetry: vi.fn(), onRetryNewChat: vi.fn() }));
    expect(html).toContain(label);
    expect(html).toContain("Retry");
    expect(html).not.toContain("Retry in new chat");
  });

  it("drops Claude Code's leading notice mark from the failure line", () => {
    const failure = turnFailureForCard({ events: [{ ...notice, message: "\u2237 Claude Code error: The workspace folder is gone." }], turnId: "u1", status: "failed", provider: "claude" })!;
    expect(failure.message).toBe("The workspace folder is gone.");
  });

  it("keeps Consumer Terms actions out of read-only transcripts and other providers", () => {
    const failure = turnFailureForCard({ events: [{ ...notice, code: "consumer_terms_accept_on_web" }], turnId: "u1", status: "failed", provider: "claude" })!;
    expect(renderToStaticMarkup(createElement(TurnFailureCard, { failure, readOnly: true }))).not.toContain("claude.ai");
    expect(turnFailureForCard({ events: [{ ...notice, code: "consumer_terms_accept_on_web" }], turnId: "u1", status: "failed", provider: "codex" })).not.toHaveProperty("terms");
  });

  it("uses the persisted organization-settings reason with a single Retry action", () => {
    const failure = turnFailureForCard({ events: JSON.parse(JSON.stringify([{ ...notice, code: "org_config_required_unavailable", message: "Native settings service is unavailable. Try to sign in." }])), turnId: "u1", status: "failed" })!;
    expect(failure).toEqual({ kind: "protocol-error", message: "Claude couldn't load your organization's required settings. Check your connection, then retry.", newChatAllowed: false });
    const html = renderToStaticMarkup(createElement(TurnFailureCard, { failure, onRetry: vi.fn(), onRetryNewChat: vi.fn() }));
    expect(html).toContain("lucide-arrow-right");
    expect(html).not.toContain("Retry in new chat");
    expect(html).not.toContain("Sign in");
  });
  it.each([
    ["protocol-error", "Unexpected provider error. Check your API key settings.", true],
    ["protocol-error", "Claude model unavailable: Selection rejected.", true],
    ["rate-limited", "Provider refused this request.", true],
    ["rate-limited", "You've hit your usage limit. Visit https://example.com/usage to purchase more credits or try again later.", true],
    ["auth-required", "Credential rejected.", false],
    ["verification-required", "Complete verification at https://example.com/verify", false],
    ["cloud-credentials-unavailable", "Could not load Bedrock credentials. Refresh your AWS credentials and retry.", false],
    ["session-expired", "Stored session was removed.", true],
    ["protocol-error", "Context window exceeded.", true],
  ])("offers new-chat retry except for account and credential failures: %s / %s", (kind, message, expected) => {
    const event = { ...notice, message, turnFailure: { turnId: "u1", kind } } as AgentMessage;
    const failure = turnFailureForCard({ events: JSON.parse(JSON.stringify([event])), turnId: "u1" });
    expect(failure?.message).toBe(message);
    expect(failure?.newChatAllowed).toBe(expected);
    const html = renderToStaticMarkup(
      createElement(TurnFailureCard, {
        failure: failure!,
        onRetry: vi.fn(),
        onRetryNewChat: vi.fn(),
      }),
    );
    expect(html.includes("Retry in new chat")).toBe(expected);
  });

  it.each(["verification-required", "cloud-credentials-unavailable"])("retains %s recovery for autonomous results across persistence", (kind) => {
    const event = {
      ...notice, code: "claude-background-failed", turnFailure: undefined,
      failureKind: kind, message: "Resolve this at https://example.com/provider-help",
    };
    const failure = turnFailureForCard({ events: JSON.parse(JSON.stringify([event])), turnId: "u1", status: "completed" });
    expect(failure).toMatchObject({ kind, newChatAllowed: false, message: event.message });
    const html = renderToStaticMarkup(createElement(TurnFailureCard, {
      failure: failure!, onRetry: vi.fn(), onRetryNewChat: vi.fn(),
    }));
    expect(html).toContain('href="https://example.com/provider-help"');
    expect(html).toContain("Retry");
    expect(html).not.toContain("Retry in new chat");
    expect(html).not.toContain("Sign in");
  });

  it("shows an autonomous failure after a successful foreground result and requires recovery evidence to clear it", () => {
    const backgroundFailure = { ...notice, code: "claude-background-transport-closed" };
    expect(turnFailureForCard({ events: [backgroundFailure], turnId: "u1", status: "completed" })?.message).toBe(notice.message);
    expect(turnFailureForCard({ events: [backgroundFailure, { ...notice, id: "recovered", code: "claude-background-recovered", severity: "warning", recoverable: true }], turnId: "u1", status: "completed" })).toBeNull();
    expect(turnFailureForCard({ events: [backgroundFailure], turnId: "u1", status: "completed", stopReason: "cancelled" })).toBeNull();
  });
  it("shows the actionable reason outside collapsed activity", () => {
    const failure = turnFailureForCard({ events: [notice], turnId: "u1" });
    expect(failure?.message).toBe(notice.message);
    expect(failure?.newChatAllowed).toBe(true);
    const html = renderToStaticMarkup(
      createElement(TurnFailureCard, { failure: failure!, onRetry: vi.fn() }),
    );
    expect(html).toContain(notice.message);
    expect(html).toContain("bg-accent-bg");
    expect(html).toContain("text-fg1");
    expect(html).toContain("text-accent-on-bg");
    expect(html).toContain("Retry");
    expect(html).not.toContain("Retry in new chat");
  });

  it("does not turn provider automatic retry or a child error into a terminal card", () => {
    expect(
      turnFailureForCard({
        events: [{ ...notice, turnFailure: undefined, recoverable: true }],
        turnId: "u1",
      }),
    ).toBeNull();
    expect(
      turnFailureForCard({
        events: [{ ...notice, parentToolId: "child" }],
        turnId: "u1",
      }),
    ).toBeNull();
  });

  it.each([
    { live: true },
    { retrying: true },
    { stopReason: "cancelled" },
    { status: "completed" },
    { status: "cancelled" },
  ])(
    "hides errors while recovered, running or stopped by the user: %j",
    (state) => {
      expect(
        turnFailureForCard({ events: [notice], turnId: "u1", ...state }),
      ).toBeNull();
    },
  );

  it("never attributes another turn's late error to this turn", () => {
    expect(turnFailureForCard({ events: [notice], turnId: "u2" })).toBeNull();
  });

  it("retains safe links and escapes provider HTML while offering fresh-chat recovery for a lost session", () => {
    const failure = turnFailureForCard({
      events: [],
      turnId: "u1",
      fallback: {
        kind: "session-expired",
        stage: "prompt",
        message:
          "Session expired. <script>alert(1)</script> See https://example.com/help",
      },
    });
    expect(failure?.newChatAllowed).toBe(true);
    const html = renderToStaticMarkup(
      createElement(TurnFailureCard, {
        failure: failure!,
        onRetry: vi.fn(),
        onRetryNewChat: vi.fn(),
      }),
    );
    expect(html).toContain("Retry in new chat");
    expect(html).toContain('href="https://example.com/help"');
    expect(html).not.toContain("<script>");
  });
});

describe("a shared workspace's own-account refusal", () => {
  const recoveryFailure = { kind: "auth-required", message: "Connect your Claude account to send messages in this workspace.",
    cloud: { source: "provider" as const, provider: "claude" as const, reason: "auth-required" as const }, ownAccount: true as const };
  it("keeps its message and offers the person's own account, then a retry of the unsent message", () => {
    const failure = turnFailureForCard({ events: [], turnId: "one", recoveryFailure, status: "failed" })!;
    expect(failure).toMatchObject({ message: recoveryFailure.message, cloud: recoveryFailure.cloud, ownAccount: true });
    const onReconnect = vi.fn(), onRetry = vi.fn();
    const html = renderToStaticMarkup(createElement(TurnFailureCard, { failure, onReconnect, onRetry }));
    expect(html).toContain("Connect your Claude account");
    expect(html).not.toContain("Reconnect provider account");
    expect(html).toContain("Retry");
  });
});

describe("Creator pays: the failure card's copy and actions", () => {
  const card = (extra: Record<string, unknown>) => ({ kind: "auth-required", newChatAllowed: false, message: "m", ...extra }) as never;
  it("the Creator's missing login: names the Creator, keeps Retry, offers no connect action", () => {
    const failure = card({ cloud: { source: "provider", provider: "claude", reason: "auth-required", loginRequiredFrom: "creator" } });
    expect(turnFailureDisplay(failure, "Sam")).toEqual({ message: "Sam needs to connect Claude before messages can run here.", retry: true, reconnect: false, reconnectLabel: undefined, reassign: false });
    expect(turnFailureDisplay(failure, null).message).toBe("The workspace's Creator needs to connect Claude before messages can run here.");
  });
  it("the sender's own login keeps today's copy and the connect action", () => {
    const failure = card({ message: "Connect your Claude account to send messages in this workspace.", ownAccount: true, cloud: { source: "provider", provider: "claude", reason: "auth-required", loginRequiredFrom: "self" } });
    expect(turnFailureDisplay(failure, "Sam")).toEqual({ message: "Connect your Claude account to send messages in this workspace.", retry: true, reconnect: true, reconnectLabel: "Connect your Claude account", reassign: false });
  });
  it("3B: no Creator offers Reassign… only to someone who may reassign this workspace", () => {
    const failure = card({ kind: "creator-required", message: "This workspace has no Creator. An admin can reassign it." });
    expect(turnFailureDisplay(failure, null, true)).toMatchObject({ reassign: true, retry: true, reconnect: false });
    expect(turnFailureDisplay(failure, null, false)).toMatchObject({ reassign: false });
    expect(turnFailureDisplay(card({ cloud: { source: "provider", provider: "claude", reason: "auth-required", loginRequiredFrom: "creator" } }), "Sam", true)).toMatchObject({ reassign: false });
  });
  it("no Creator: its own copy, Retry, nothing to connect", () => {
    expect(turnFailureDisplay(card({ kind: "creator-required", message: "This workspace has no Creator. An admin can reassign it." }), null))
      .toEqual({ message: "This workspace has no Creator. An admin can reassign it.", retry: true, reconnect: false, reconnectLabel: undefined, reassign: false });
  });
});

describe("a temporary server-side failure to deliver the payer's credential", () => {
  const card = (extra: Record<string, unknown>) => ({ kind: "cloud-credentials-unavailable", newChatAllowed: false, message: "m", ...extra }) as never;
  it("reads 'Couldn't start this turn. Try again.' with Retry and no provider action, for everyone", () => {
    for (const failure of [card({ cloud: { source: "provider", provider: "claude", reason: "credentials-unavailable" } }),
      card({ ownAccount: true, cloud: { source: "provider", provider: "claude", reason: "credentials-unavailable" } })])
      expect(turnFailureDisplay(failure, "Sam")).toEqual({ message: "Couldn't start this turn. Try again.", retry: true, reconnect: false, reconnectLabel: undefined, reassign: false });
  });
  it("keeps the provider action only where the provider rejected the viewer's own login", () => {
    expect(turnFailureDisplay(card({ kind: "auth-required", cloud: { source: "provider", provider: "claude", reason: "auth-required" } }), null))
      .toMatchObject({ reconnect: true, reconnectLabel: "Reconnect provider account" });
    expect(turnFailureDisplay(card({ kind: "verification-required", cloud: { source: "provider", provider: "claude", reason: "verification-required" } }), null))
      .toMatchObject({ reconnect: true, reconnectLabel: "Check provider connection" });
  });
});

describe("local provider sign-in failure", () => {
  it.each([
    ["claude", "Claude Code"],
    ["codex", "Codex"],
    ["cursor", "Cursor"],
  ])("replaces the raw %s login error with provider-specific guidance", (provider, providerName) => {
    const failure = turnFailureForCard({
      events: [],
      turnId: "prompt",
      fallback: { kind: "auth-required", message: "Not logged in · Please run /login", agentId: provider } as never,
      provider,
      status: "failed",
    });
    expect(failure).not.toBeNull();
    expect(turnFailureDisplay(failure!, null, false, providerName)).toEqual({
      message: `Sign in to ${providerName} to continue`,
      retry: true,
      reconnect: true,
      reconnectLabel: "Sign in",
      reassign: false,
    });
  });
});

it.each(["apiKeySpendLimitExceeded", "projectSpendLimitExceeded", "organizationSpendLimitExceeded", "gatewaySpendLimitExceeded", "bioPolicy", "inferenceHookDenied"])("routes terminal %s to settings locally and admin advice in cloud", code => {
  const failure = turnFailureForCard({ provider: "codex", turnId: "t", events: [{ kind: "error_notice", id: "e", code, message: "Request denied", severity: "error", createdAt: 1 } as never] })!;
  for (const folder of ["/repo", "cloud://org/ws"]) {
    const html = renderToStaticMarkup(createElement(TurnFailureCard, { failure, folder, onReconnect: vi.fn(), onRetry: vi.fn(), onRetryNewChat: vi.fn() }));
    expect(html).not.toContain("Retry");
    expect(html).toContain(folder.startsWith("cloud:") ? "Ask your organization admin" : "Open Codex settings");
  }
});

describe("a company's outage", () => {
  const outage = (extra: Partial<Extract<AgentMessage, { kind: "error_notice" }>> = {}): AgentMessage => ({
    ...notice, message: "Codex is temporarily unavailable: Selected model is at capacity.", code: PROVIDER_OUTAGE_CODE,
    turnFailure: { turnId: "u1", kind: "rate-limited" }, ...extra,
  } as AgentMessage);
  const card = (failure: TurnFailure, props = {}) => {
    const html = renderToStaticMarkup(createElement(TurnFailureCard, { failure, onRetry: vi.fn(), onRetryNewChat: vi.fn(), ...props }));
    return { html, links: [...html.matchAll(/<a [^>]*href="([^"]+)"[^>]*>(?:<svg.*?<\/svg>)?([^<]*)/g)].map(([, href, label]) => [href, label.trim()]) };
  };

  it.each([
    ["claude", "https://status.claude.com", "Check Claude’s status"],
    ["codex", "https://status.openai.com", "Check OpenAI’s status"],
    ["cursor", "https://status.cursor.com", "Check Cursor’s status"],
  ] as const)("links the status page of %s after Retry, in Local and Cloud", (provider, href, label) => {
    const local = turnFailureForCard({ events: JSON.parse(JSON.stringify([outage()])), turnId: "u1", provider, status: "failed" })!;
    const cloud = turnFailureForCard({ events: [outage({ code: undefined, message: "The provider could not be reached or is temporarily unavailable. Try again later.",
      cloud: { source: "provider", provider, reason: "provider-unavailable" }, turnFailure: { turnId: "u1", kind: "transport-closed" } })], turnId: "u1", status: "failed" })!;
    expect(cloud.message).toBe(`${{ claude: "Claude", codex: "Codex", cursor: "Cursor" }[provider]} could not be reached or is temporarily unavailable. Try again later.`);
    for (const [failure, folder] of [[local, "/repo"], [cloud, "cloud://org/ws"]] as const) {
      const { html, links } = card(failure, { folder });
      expect(links).toEqual([[href, label]]);
      expect(html).toMatch(/target="_blank"/);
      expect(html.indexOf("Retry")).toBeLessThan(html.indexOf(label));
    }
  });

  it("offers the link before the saved notice arrives", () => {
    const failure = turnFailureForCard({ events: [], turnId: "u1", provider: "codex", status: "failed",
      fallback: { kind: "rate-limited", stage: "prompt", message: "Codex is temporarily unavailable: busy", providerCode: PROVIDER_OUTAGE_CODE } })!;
    expect(card(failure).links).toEqual([["https://status.openai.com", "Check OpenAI’s status"]]);
  });

  it("shows one link when Claude's own words already have it", () => {
    const failure = turnFailureForCard({ events: [outage({
      message: "Claude is temporarily unavailable: API Error: Repeated 529 Overloaded errors. If it persists, check https://status.claude.com",
      turnFailure: { turnId: "u1", kind: "transport-closed" } })], turnId: "u1", provider: "claude", status: "failed" })!;
    expect(card(failure).links).toEqual([["https://status.claude.com", "https://status.claude.com"]]);
  });

  it.each([
    ["a usage limit", { kind: "rate-limited" }, undefined],
    ["a sign-in", { kind: "auth-required" }, undefined],
    ["a lost connection", { kind: "transport-closed" }, undefined],
    ["a cloud usage limit", { kind: "rate-limited" }, "rate-limited"],
    ["a cloud sign-in", { kind: "auth-required" }, "auth-required"],
  ] as const)("shows no status link for %s", (_, turnFailure, reason) => {
    const failure = turnFailureForCard({ events: [outage({ code: undefined, turnFailure: { turnId: "u1", ...turnFailure },
      ...(reason ? { cloud: { source: "provider", provider: "claude", reason } } : {}) })], turnId: "u1", provider: "claude", status: "failed" })!;
    expect(card(failure).links).toEqual([]);
  });

  it("shows no link in a transcript the viewer can't act in, or for an agent without a known page", () => {
    const failure = turnFailureForCard({ events: [outage()], turnId: "u1", provider: "codex", status: "failed" })!;
    expect(card(failure, { readOnly: true }).links).toEqual([]);
    expect(card(turnFailureForCard({ events: [outage()], turnId: "u1", provider: "opencode", status: "failed" })!).links).toEqual([]);
  });
});

describe("Cursor rate-limit card", () => {
  const limited = (retryAt?: number): AgentMessage => ({
    ...notice, message: "Cursor rate limit: Cursor is rate-limiting requests. 0 of 50 requests left in this window. Retry is available when it resets.",
    turnFailure: { turnId: "u1", kind: "rate-limited" }, ...(retryAt ? { retryAt } : {}),
  });

  it("holds Retry until the reset and shows it in local time on the grey notice", () => {
    const at = Date.now() + 10 * 60_000;
    const failure = turnFailureForCard({ events: [limited(at)], turnId: "u1", provider: "cursor" })!;
    expect(failure).toMatchObject({ kind: "rate-limited", retryAt: at, tone: "neutral" });
    const html = renderToStaticMarkup(createElement(TurnFailureCard, { failure, onRetry: vi.fn() }));
    expect(html).toContain("0 of 50 requests left");
    expect(html).toContain(`Retry at ${resetTimeLabel(at)}`);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Retry at/);
    expect(html).toContain("bg-bg2");
    expect(html).not.toContain("bg-accent-bg");
    expect(html).toContain("text-accent-text");
  });

  it("offers Retry once the reset has passed", () => {
    const failure = turnFailureForCard({ events: [limited(Date.now() - 1_000)], turnId: "u1", provider: "cursor" })!;
    const html = renderToStaticMarkup(createElement(TurnFailureCard, { failure, onRetry: vi.fn() }));
    expect(html).not.toContain("Retry at");
    expect(html).not.toMatch(/<button[^>]*disabled=""/);
  });

  it("keeps other providers' limit cards on the accent notice", () => {
    const failure = turnFailureForCard({ events: [limited()], turnId: "u1", provider: "claude" })!;
    expect(failure.tone).toBeUndefined();
  });

  it("formats a reset on another day with its date", () => {
    const now = new Date(2026, 0, 1, 23, 0).getTime();
    expect(resetTimeLabel(new Date(2026, 0, 1, 23, 30).getTime(), now)).not.toMatch(/2026/);
    expect(resetTimeLabel(new Date(2026, 0, 2, 0, 30).getTime(), now)).toMatch(/2026/);
  });
});

it("shows a team-blocked MCP failure on the grey notice with Retry", () => {
  const failure = turnFailureForCard({ events: [{ ...notice, code: "mcp_servers_blocked",
    message: "Your Cursor team blocks this MCP server: linear (not on your team's allowlist). Retry sends without it; manage servers in Settings → Integrations." }],
    turnId: "u1", provider: "cursor" })!;
  expect(failure.tone).toBe("neutral");
  const html = renderToStaticMarkup(createElement(TurnFailureCard, { failure, onRetry: vi.fn() }));
  expect(html).toContain("bg-bg2");
  expect(html).toContain("linear");
  expect(html).toContain(">Retry");
});

it("labels Retry as Continue turn on the grey notice when the provider continues its saved turn", () => {
  const failure = turnFailureForCard({ events: [notice], turnId: "u1", provider: "cursor" })!;
  const html = renderToStaticMarkup(createElement(TurnFailureCard, { failure, onRetry: vi.fn(), continueTurn: true }));
  expect(html).toContain("Continue turn");
  expect(html).toContain("bg-bg2");
  expect(renderToStaticMarkup(createElement(TurnFailureCard, { failure, onRetry: vi.fn() }))).not.toContain("Continue turn");
});

describe("a usage limit whose reset is known", () => {
  const at = Date.now() + 90 * 60_000;
  const limited = (patch: Record<string, unknown> = {}): AgentMessage => ({
    ...notice, message: "Claude rate limit: You've hit your session limit", turnFailure: { turnId: "u1", kind: "rate-limited" }, limitResetsAt: at, ...patch,
  }) as AgentMessage;
  const render = (failure: TurnFailure, props: Partial<Parameters<typeof TurnFailureCard>[0]> = {}) => {
    const html = renderToStaticMarkup(createElement(TurnFailureCard, { failure, onRetry: vi.fn(), onRetryNewChat: vi.fn(), ...props }));
    return { html, buttons: [...html.matchAll(/<button[^>]*>([^<]*)/g)].map(match => match[1]!.trim()) };
  };
  const actions = (waiting: boolean) => ({ waiting, start: vi.fn(), cancel: vi.fn() });

  it.each(["claude", "codex"])("offers Resume in Retry's place until the reset, then only Cancel (%s)", (provider) => {
    const failure = turnFailureForCard({ events: [limited()], turnId: "u1", provider })!;
    expect(failure).toMatchObject({ limitResetsAt: at, remedy: "usage" });
    expect(render(failure, { resume: actions(false) }).buttons).toEqual([`Resume at ${resetTimeLabel(at)}`, "Retry in new chat"]);
    const waiting = render(failure, { resume: actions(true) });
    expect(waiting.buttons).toEqual(["Cancel"]);
    expect(waiting.html).toContain(`Resumes at ${resetTimeLabel(at)}. Keep Zeros open.`);
    // No later message to resume from here: another device's, or an older turn of the chat.
    expect(render(failure).buttons).toEqual(["Retry", "Retry in new chat"]);
    const readOnly = render(failure, { readOnly: true, resume: actions(false) });
    expect(readOnly.buttons).toEqual([]);
    expect(readOnly.html).toContain(`Resets at ${resetTimeLabel(at)}.`);
  });

  it("falls back to Retry after the reset, and to the old card without a time", () => {
    const past = turnFailureForCard({ events: [limited({ limitResetsAt: Date.now() - 1_000 })], turnId: "u1", provider: "claude" })!;
    expect(render(past, { resume: actions(false) }).buttons).toEqual(["Retry", "Retry in new chat"]);
    // Due, but this Mac was offline: still waiting.
    expect(render(past, { resume: actions(true) }).buttons).toEqual(["Cancel"]);
    const unknown = turnFailureForCard({ events: [limited({ limitResetsAt: undefined })], turnId: "u1", provider: "claude" })!;
    expect(unknown).not.toHaveProperty("limitResetsAt");
    expect(render(unknown).buttons).toEqual(["Retry", "Retry in new chat"]);
  });

  it("names the agent in a cloud workspace, and reads the time from the failed send when no notice was saved", () => {
    const cloud = { source: "provider", provider: "codex", reason: "rate-limited" } as const;
    expect(turnFailureForCard({ events: [limited({ cloud, message: "The provider's usage or rate limit was reached. Try again later." })], turnId: "u1" }))
      .toMatchObject({ message: "Codex's usage limit was reached.", limitResetsAt: at });
    expect(turnFailureForCard({ events: [limited({ cloud, limitResetsAt: undefined })], turnId: "u1" })!.message)
      .toBe("The provider's usage or rate limit was reached. Try again later.");
    expect(turnFailureForCard({ events: [], turnId: "u1", provider: "claude", fallback: { kind: "rate-limited", message: "limit", limitResetsAt: at } as never }))
      .toMatchObject({ limitResetsAt: at });
  });

  it("is never read from another agent's or another kind of failure", () => {
    expect(turnFailureForCard({ events: [limited()], turnId: "u1", provider: "cursor" })).not.toHaveProperty("limitResetsAt");
    expect(turnFailureForCard({ events: [limited({ code: PROVIDER_OUTAGE_CODE })], turnId: "u1", provider: "codex" })).not.toHaveProperty("limitResetsAt");
    expect(turnFailureForCard({ events: [limited({ turnFailure: { turnId: "u1", kind: "auth-required" } })], turnId: "u1", provider: "claude" })).not.toHaveProperty("limitResetsAt");
  });
});
