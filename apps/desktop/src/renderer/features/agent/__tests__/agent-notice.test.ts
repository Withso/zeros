import { TextMessage } from "../renderers/text-message";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { AgentMessage } from "@zeros/protocol/agent-messages";
import { AgentNoticeText } from "../agent-notice";
import { AuthenticationNotice } from "../authentication-notice";
import { PROMPT_SURFACE_RADIUS } from "../composer-shell";
import { EventRowRenderer } from "../renderers/event-row-renderer";
import type { RendererContext } from "../renderers/types";
import { TurnFailureCard } from "../turn-failure-card";
import { turnFailureForCard } from "../turn-failure";

vi.mock("../renderers/highlighted-code", () => ({
  HighlightedCode: ({ code }: { code: string }) => code,
  CodeWithGutter: ({ code }: { code: string }) => code,
}));
vi.mock("../markdown", () => ({ renderMarkdown: (text: string) => text }));

const ctx = {
  attachmentImagesActive: false,
  pendingQuestionToolCallIds: new Set(),
  editBaselines: new Map(),
  subagentChildren: new Map(),
} as RendererContext;

function notice(
  overrides: Partial<Extract<AgentMessage, { kind: "error_notice" }>> = {},
): AgentMessage {
  return {
    id: "notice",
    kind: "error_notice",
    createdAt: 1,
    severity: "warning",
    recoverable: true,
    message: "The provider is temporarily unavailable.",
    ...overrides,
  };
}

function classList(tag: string | undefined): string[] {
  return tag?.match(/class="([^"]*)"/)?.[1].split(/\s+/) ?? [];
}

const renderedNotices = () => [
  renderToStaticMarkup(createElement(EventRowRenderer, { message: notice({ severity: "error", recoverable: false }), ctx })),
  renderToStaticMarkup(
    createElement(TurnFailureCard, {
      failure: { kind: "protocol-error", message: "Cloud command failed.", newChatAllowed: true },
      onRetry: vi.fn(),
      onRetryNewChat: vi.fn(),
    }),
  ),
  renderToStaticMarkup(createElement(AuthenticationNotice, { name: "Agent", onSignIn: vi.fn() })),
];

const surfaceOf = (html: string) =>
  classList(html.match(/<div[^>]*\sdata-agent-notice\b[^>]*>/)?.[0]);

describe("chat notices", () => {
  it("shows a remote host's closing line as a neutral notice", () => {
    const message = { id: "row", kind: "text", role: "system", hostNotice: true, text: "Stopped.", createdAt: 1 } as const;
    const html = renderToStaticMarkup(createElement(TextMessage, { message, ctx }));
    expect(html).toContain('data-tone="neutral"');
    expect(html).toContain("Stopped.");
  });

  it.each(["http://[::1]:5173/test", "http://[::1]"])("keeps the full IPv6 address %s inside prose", (url) => {
    const html = renderToStaticMarkup(createElement(AgentNoticeText, { message: `See [${url}].` }));
    expect(html).toContain(`href="${url}"`);
  });
  it("cleans ANSI, JSON bodies and stack frames in notices and failure cards", () => {
    const message = "\u001b[31mAPI Error: 500 {\"error\":{\"message\":\"Try again shortly.\",\"debug\":\"trace-id\"}}\u001b[0m\n    at request (/tmp/sdk.mjs:1:2)";
    const row = notice({ message, severity: "error", recoverable: false });
    const failure = turnFailureForCard({ events: [row], turnId: "turn", status: "failed" });
    expect(failure?.message).toBe("Try again shortly.");
    expect(renderToStaticMarkup(createElement(EventRowRenderer, { message: row, ctx })))
      .toContain(">Try again shortly.</div>");
    expect(renderToStaticMarkup(createElement(TurnFailureCard, { failure: failure! })))
      .toContain(">Try again shortly.</div>");
  });
  describe.each(["Claude", "Codex", "Cursor"])("%s banner policy", (provider) => {
    it.each(["/local/personal", "/local/organization", "cloud://organization/workspace"])(
      "keeps nonblocking notices out of banners in %s",
      (attachmentCwd) => {
        for (const severity of ["warning", "error"] as const) {
          const message = `${provider}: An optional integration is unavailable; chat can continue.`;
          const html = renderToStaticMarkup(createElement(EventRowRenderer, {
            message: notice({ severity, recoverable: true, message }),
            ctx: { ...ctx, attachmentCwd },
          }));
          expect(html).toContain(message);
          expect(html).toContain('role="status"');
          expect(html).not.toContain("data-agent-notice");
          expect(html).not.toContain("bg-accent-bg");
          expect(html).not.toContain("Retry");
        }
      },
    );

    it("keeps blocking failures visible", () => {
      const message = `${provider}: The agent could not start.`;
      const html = renderToStaticMarkup(createElement(EventRowRenderer, {
        message: notice({ severity: "error", recoverable: false, message }), ctx,
      }));
      expect(html).toContain("data-agent-notice");
      expect(html).toContain(message);
    });
  });

  it("keeps warnings and child errors readable without promoting them to chat blockers", () => {
    for (const message of [
      notice({ severity: "warning", recoverable: false }),
      notice({ severity: "error", recoverable: false, parentToolId: "child-agent" }),
    ]) {
      const html = renderToStaticMarkup(createElement(EventRowRenderer, { message, ctx }));
      expect(html).toContain("The provider is temporarily unavailable.");
      expect(html).not.toContain("data-agent-notice");
    }
  });

  it("keeps an explicit provider review gate visible even while its turn is recoverable", () => {
    const message = "Codex requires an explicit safety review before continuing.";
    const html = renderToStaticMarkup(createElement(EventRowRenderer, {
      message: notice({ code: "strict_safety_review", severity: "warning", recoverable: true, message }), ctx,
    }));
    expect(html).toContain(message);
    expect(html).toContain("data-agent-notice");
  });

  it("offers Browser use settings only for Claude's Chrome setup notice", () => {
    const html = renderToStaticMarkup(createElement(EventRowRenderer, {
      message: notice({ code: "claude-chrome-setup", message: "Set up Claude in Chrome in Settings to let Claude use your browser." }),
      ctx: { ...ctx, openBrowserSettings: vi.fn() },
    }));
    expect(html).toContain("Open Settings");
    expect(html).toContain("lucide-settings");
    expect(html).not.toContain("Retry");
    expect(html).not.toContain("data-agent-notice");
    expect(html).not.toContain("bg-accent-bg");
    expect(renderToStaticMarkup(createElement(EventRowRenderer, { message: notice(), ctx }))).not.toContain("Open Settings");
  });
  it("share the sent message's sans text, 12px corners and 8px/12px padding", () => {
    for (const html of renderedNotices()) {
      const surface = surfaceOf(html);
      expect(surface).toEqual(
        expect.arrayContaining(["bg-accent-bg", "text-fg1", "px-3", "py-2", PROMPT_SURFACE_RADIUS]),
      );
      expect(surface.filter((name) => /^p-|^rounded-(sm|md|lg)$/.test(name))).toEqual([]);
      expect(html).not.toContain("font-mono");
    }
  });

  it("adds outer margin only where the surrounding stack has no gap", () => {
    const [feedNotice, card, auth] = renderedNotices();
    const margins = (html: string) =>
      surfaceOf(html).filter((name) => /^(\w+:)?m[xytblr]?-/.test(name));
    // Feed entries and turn-level notices are spaced by their container's gap.
    expect(margins(feedNotice)).toEqual([]);
    expect(margins(auth)).toEqual([]);
    // The turn lane stacks the failure card with no gap; as its first child
    // the card sits under TurnContainer's gap instead.
    expect(margins(card)).toEqual(["my-2", "first:mt-0"]);
  });

  it("wears a Bot's thin border where it is asked to, and leaves the reading out to the log around it", () => {
    const card = (outlined?: boolean) => renderToStaticMarkup(createElement(TurnFailureCard, {
      failure: { kind: "auth-required", message: "Refused.", newChatAllowed: false, provider: "claude", remedy: "sign-in",
        cloud: { source: "provider", provider: "claude", reason: "auth-required" } },
      onRetry: vi.fn(), onReconnect: vi.fn(), outlined,
    }));
    const html = card(true);
    expect(surfaceOf(html)).toEqual(expect.arrayContaining(["border", "border-border1", "bg-bg1-raised", "px-3", "py-2", PROMPT_SURFACE_RADIUS]));
    expect(surfaceOf(html).filter((name) => /^(\w+:)?(bg|m[xytblr]?)-/.test(name))).toEqual(["bg-bg1-raised"]);
    expect(html).not.toContain("role=");
    const [signIn, retry] = [...html.matchAll(/<button[^>]*>/g)].map(([tag]) => classList(tag));
    expect(signIn).toContain("text-accent-text");
    expect(retry).toContain("text-fg2");
    // The session's own card is as it was.
    expect(surfaceOf(card())).toEqual(expect.arrayContaining(["bg-accent-bg", "my-2", "first:mt-0"]));
    expect(surfaceOf(card())).not.toContain("border");
    expect(card()).toContain('role="status"');
  });

  it("sets actions 4px below the message and pops their color on hover without a fill", () => {
    const [, card, auth] = renderedNotices();
    expect(classList(card.match(/<div[^>]*>(?=<button)/)?.[0])).toContain("mt-1");
    const actions = [card, auth].flatMap((html) =>
      [...html.matchAll(/<button[^>]*>/g)].map(([tag]) => classList(tag)),
    );
    expect(actions).toHaveLength(3);
    for (const action of actions) {
      expect(action).toEqual(
        expect.arrayContaining(["text-accent-on-bg", "hover:bg-transparent", "hover:text-(--agent-notice-action-hover)"]),
      );
      expect(action).not.toContain("hover:bg-selected-bg");
      expect(action).not.toContain("hover:bg-accent-on-bg/10");
      expect(action).not.toContain("mt-2");
      // 6px side padding for the hover wash, offset so the label stays
      // aligned with the message text.
      expect(action).toEqual(expect.arrayContaining(["px-1.5", "-mx-1.5"]));
      expect(action).not.toContain("px-0");
    }
    expect(classList(auth.match(/<button[^>]*>/)?.[0])).toContain("mt-1");
  });

  it.each(["warning", "error"] as const)(
    "keeps the full %s and safe links readable without a disclosure",
    (severity) => {
      const explanation = "Provider details. ".repeat(20);
      const html = renderToStaticMarkup(
        createElement(EventRowRenderer, {
          message: notice({
            severity,
            message: `${explanation}See https://example.com/help. <script>alert(1)</script> javascript:alert(1)`,
          }),
          ctx,
        }),
      );
      expect(html).toContain(explanation);
      expect(html).toContain('href="https://example.com/help"');
      expect(html).toContain('rel="noopener noreferrer"');
      expect(html).not.toContain("<script>");
      expect(html).not.toContain('href="javascript:');
      expect(html).not.toContain("aria-expanded");
      expect(html).not.toContain("Retry");
    },
  );

  it("keeps automatic reconnect activity separate from manual retries", () => {
    const message = notice({ code: "api_retry" });
    const html = renderToStaticMarkup(
      createElement(EventRowRenderer, {
        message,
        ctx: { ...ctx, isStreaming: true, lastMessageId: message.id },
      }),
    );
    // A live retry shows nothing during its grace period; reconnecting-notice.test.ts covers the status that follows.
    expect(html).not.toContain("Reconnecting agent");
    expect(html).not.toContain("data-agent-notice");
    expect(html).not.toContain("Retry in new chat");
  });
});
