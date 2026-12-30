import { describe, expect, it } from "vitest";
import {
  agentControlName,
  type BrowserSessionState,
} from "@zeros/protocol/browser-tools";

import {
  agentBrowserChatUnavailable,
  browserAgentChromeVisible,
  browserAgentDisplayName,
  browserApprovalCardCopy,
} from "../agent-browser-tab-chrome";

const state = (overrides: Partial<BrowserSessionState>): BrowserSessionState => ({
  browserSessionId: "browser-a",
  workspaceId: "workspace-a",
  conversationId: "conversation-a",
  url: "https://example.com",
  title: "Example",
  loading: false,
  status: "working",
  actor: "agent",
  ...overrides,
}) as BrowserSessionState;

describe("agent browser tab approval card (3A)", () => {
  it("says what the agent wants and where, pointing to the chat", () => {
    expect(
      browserApprovalCardCopy(
        {
          label: "Click “Continue”",
          category: "external-submit",
          origin: "https://staging.example.dev",
        },
        "Claude",
      ),
    ).toEqual({
      title: "Claude wants to click “Continue”",
      description:
        "Submitting information to staging.example.dev",
    });
  });

  it("reads a host label phrased as a request as a plain wait", () => {
    expect(
      browserApprovalCardCopy(
        {
          label: "Allow Browser use to access https://a.test?",
          category: "navigation",
          origin: "https://a.test",
        },
        "Codex",
      ).title,
    ).toBe("Codex is waiting for your approval");
    expect(
      browserApprovalCardCopy(
        { label: "  ", category: "download", origin: "not a url" },
        "Agent",
      ),
    ).toEqual({
      title: "Agent is waiting for your approval",
      description: "Downloading a file from this site",
      whole: true,
    });
  });

  it("shows a download's question whole, with the end of its site", () => {
    const origin = "https://accounts.google.com.signin.security.check.evil.example";
    const label = "Download “report.csv” from …signin.security.check.evil.example";
    expect(browserApprovalCardCopy({ label, category: "download", origin }, "Claude")).toEqual({
      title: "Claude wants to download “report.csv” from …signin.security.check.evil.example",
      description: "Downloading a file from …\u2060signin.security.check.evil.example",
      whole: true,
    });
  });

  it("names the agent from trusted state only", () => {
    expect(browserAgentDisplayName(state({ agent: "claude" }))).toBe(
      agentControlName("claude"),
    );
    expect(browserAgentDisplayName(state({}))).toBe("Agent");
    expect(browserAgentDisplayName(null)).toBe("Agent");
  });
});

describe("agent browser tab pill while parked", () => {
  it("shows while the agent drives, waits or is paused, never after it closes", () => {
    expect(browserAgentChromeVisible(state({}))).toBe(true);
    expect(
      browserAgentChromeVisible(state({ status: "awaiting-confirmation" })),
    ).toBe(true);
    expect(
      browserAgentChromeVisible(state({ actor: "user", paused: true, status: "ready" })),
    ).toBe(true);
    expect(browserAgentChromeVisible(state({ actor: "user", status: "ready" }))).toBe(
      false,
    );
    expect(browserAgentChromeVisible(state({ status: "closed" }))).toBe(false);
  });
});

describe("agent browser tab chat not available (D11 A)", () => {
  it("shows only when a Local chat can't be found and no page is live", () => {
    const base = { hasPage: false, chatFound: false, cloudChat: false };
    expect(agentBrowserChatUnavailable(base)).toBe(true);
    expect(agentBrowserChatUnavailable({ ...base, chatFound: true })).toBe(false);
    expect(agentBrowserChatUnavailable({ ...base, hasPage: true })).toBe(false);
    expect(agentBrowserChatUnavailable({ ...base, cloudChat: true })).toBe(false);
  });
});
