import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CLOUD_MCP_REMOVED_CODE, CLOUD_MCP_SIGN_IN_WAIT_CODE, CLOUD_MCP_TOOL_CALL_CODE, cloudFailureMessage, type CloudMcpFailure } from "@zeros/protocol/cloud-v2-relay";
import type { AgentMessage } from "@zeros/protocol/agent-messages";

const settings = new Map<string, unknown>();
vi.mock("../../../platform/settings", () => ({
  getSetting: (key: string, fallback: unknown) => settings.has(key) ? settings.get(key) : fallback,
  setSetting: (key: string, value: unknown) => { settings.set(key, value); return true; },
}));

const {
  cloudMcpAddBackAllowed, cloudMcpChatToasts, cloudMcpToastShown, cloudMcpToastMarker, dismissMcpChatToast, localMcpChatToasts,
  markCloudMcpToastsShown,
  mcpChatToastCopy, mcpChatToastsSnapshot, resetMcpChatToastsForTesting, retiredCloudMcpWaits, retryLocalMcpChatServer,
  retryLocalMcpChatServerOrCustomize, showMcpChatToasts,
} = await import("../mcp-chat-toasts-model");
const { McpChatToastList } = await import("../mcp-chat-toast-list");

afterEach(() => { settings.clear(); resetMcpChatToastsForTesting(); });

const failure = (reason: CloudMcpFailure["reason"], serverId = "33333333-3333-4333-8333-333333333333"): CloudMcpFailure =>
  ({ source: "mcp", serverId, reason });
const note = (cloud: CloudMcpFailure, name: string, code?: string): AgentMessage => ({
  id: `notice-${Math.random()}`, kind: "error_notice", severity: "warning", recoverable: true, createdAt: 1,
  message: cloudFailureMessage(cloud, name), cloud, ...(code ? { code } : {}),
});

describe("MCP chat toast copy", () => {
  it("says what happened with one action, as the frames do", () => {
    expect(mcpChatToastCopy({ reason: "sign-in-needed", serverName: "Sentry" }))
      .toEqual({ text: "Sentry needs you to sign in. The agent continued without it.", action: "Sign in" });
    expect(mcpChatToastCopy({ reason: "removed", serverName: "Linear" }))
      .toEqual({ text: "Linear was removed in Customize, so the agent can’t use it here.", action: "Add back" });
    expect(mcpChatToastCopy({ reason: "failed", serverName: "Figma" }).action).toBe("Retry");
  });

  it("sends a rejected API key to Customize, as its Needs attention row does (B8)", () => {
    expect(mcpChatToastCopy({ reason: "key-rejected", serverName: "Sentry" }))
      .toEqual({ text: "Sentry’s API key was rejected. The agent continued without it.", action: "Fix" });
  });

  it("says a server stopped with the account or organization, with no action, as a new chat brings the rest (D91)", () => {
    expect(mcpChatToastCopy({ reason: "account-changed", serverName: "Linear" }))
      .toEqual({ text: "Linear stopped when your account or organization changed. Start a new chat to use it." });
  });

  it("says the chat waits when a cloud chat's sign-in expired (Cust-MCP-Chat #5, D36)", () => {
    expect(mcpChatToastCopy({ reason: "sign-in-expired", serverName: "Linear" }))
      .toEqual({ text: "Linear needs you to sign in again. The chat waits for it.", action: "Sign in" });
  });
});

describe("Local chat notices", () => {
  it("reads the engine's list, keeping what Add back needs", () => {
    expect(localMcpChatToasts({ notices: [
      { serverKey: "Linear", reason: "removed", payload: { serverName: "Linear", restoreId: "id-1" } },
      { serverKey: "Acme_Wiki", reason: "failed", payload: null },
      { serverKey: "Sentry", reason: "key-rejected", payload: { serverName: "Sentry" } },
      // A Zeros server under its generated name (D49) keeps its id and label (B9).
      { serverKey: "Linear-acme", reason: "sign-in-needed", payload: { serverName: "Linear · Acme", serverId: "srv_linear" } },
      { serverKey: "Notion", reason: "account-changed", payload: { serverName: "Notion" } },
      { serverKey: "x", reason: "bogus" },
    ] })).toEqual([
      { key: "Linear:removed", serverKey: "Linear", reason: "removed", serverName: "Linear", source: "local", restoreId: "id-1" },
      { key: "Acme_Wiki:failed", serverKey: "Acme_Wiki", reason: "failed", serverName: "Acme Wiki", source: "local" },
      { key: "Sentry:key-rejected", serverKey: "Sentry", reason: "key-rejected", serverName: "Sentry", source: "local" },
      { key: "Linear-acme:sign-in-needed", serverKey: "Linear-acme", reason: "sign-in-needed", serverName: "Linear · Acme", source: "local", serverId: "srv_linear" },
      { key: "Notion:account-changed", serverKey: "Notion", reason: "account-changed", serverName: "Notion", source: "local" },
    ]);
    expect(localMcpChatToasts(null)).toEqual([]);
  });
});

describe("Retry on a Local chat's toast (C5)", () => {
  it("asks the engine to reconnect that server wherever it runs", async () => {
    const op = vi.fn(async () => ({ retried: true }));
    await expect(retryLocalMcpChatServer(op, "Linear-acme-inc")).resolves.toBe(true);
    expect(op.mock.calls).toEqual([["mcp.chatNotices.retry", { serverKey: "Linear-acme-inc" }]]);
    op.mockResolvedValueOnce({ retried: false });
    await expect(retryLocalMcpChatServer(op, "Gone")).resolves.toBe(false);
  });

  it("opens Customize for a server nothing runs only while its chat is still the one shown", async () => {
    const op = vi.fn(async () => ({ retried: false }));
    const openCustomize = vi.fn();
    await retryLocalMcpChatServerOrCustomize(op, "Gone", openCustomize, () => false);
    expect(openCustomize).not.toHaveBeenCalled();
    await retryLocalMcpChatServerOrCustomize(op, "Gone", openCustomize, () => true);
    expect(openCustomize).toHaveBeenCalledOnce();
    op.mockResolvedValueOnce({ retried: true });
    await retryLocalMcpChatServerOrCustomize(op, "Linear", openCustomize, () => true);
    expect(openCustomize).toHaveBeenCalledOnce();
  });

  it("reconnects This computer's servers on an engine without it", async () => {
    const op = vi.fn(async (name: string) => {
      if (name === "mcp.chatNotices.retry") throw new Error("unknown workspace op: mcp.chatNotices.retry");
      return { ok: true };
    });
    await expect(retryLocalMcpChatServer(op, "Linear")).resolves.toBe(true);
    expect(op.mock.calls.map(([name]) => name)).toEqual(["mcp.chatNotices.retry", "mcp.gateway.reconnect"]);
    await expect(retryLocalMcpChatServer(async () => { throw new Error("Engine stopped."); }, "Linear")).rejects.toThrow("Engine stopped.");
  });
});

describe("cloud chat notices", () => {
  it("toasts only the agent's own failed call, once per server, named as configured", () => {
    const linear = failure("sign-in-required");
    const sentry = failure("server-error", "44444444-4444-4444-8444-444444444444");
    const toasts = cloudMcpChatToasts([
      // Failed to connect when the chat started: stays an inline note.
      note(failure("sign-in-required", "55555555-5555-4555-8555-555555555555"), "Docs"),
      note(linear, "Linear", CLOUD_MCP_TOOL_CALL_CODE),
      note(failure("unreachable"), "Linear", CLOUD_MCP_TOOL_CALL_CODE),
      note(sentry, "Sentry", CLOUD_MCP_TOOL_CALL_CODE),
    ]);
    expect(toasts.map((toast) => [toast.serverName, toast.reason, toast.cloud])).toEqual([
      ["Linear", "sign-in-needed", linear],
      ["Sentry", "failed", sentry],
    ]);
  });

  it("toasts a call that waits for sign-in as an expired sign-in (D36)", () => {
    const linear = failure("sign-in-required");
    expect(cloudMcpChatToasts([note(linear, "Linear", CLOUD_MCP_SIGN_IN_WAIT_CODE)]).map((toast) => [toast.serverName, toast.reason, toast.key]))
      .toEqual([["Linear", "sign-in-expired", `${linear.serverId}:sign-in-expired`]]);
    // Only a sign-in waits.
    expect(cloudMcpChatToasts([note(failure("server-error"), "Linear", CLOUD_MCP_SIGN_IN_WAIT_CODE)])).toEqual([]);
  });

  it("retires a wait for sign-in once the chat has moved past it (D36)", () => {
    const linear = failure("sign-in-required"), wait = note(linear, "Linear", CLOUD_MCP_SIGN_IN_WAIT_CODE);
    const resumed: AgentMessage = { id: "after", kind: "text", role: "agent", text: "Found 3 issues." } as AgentMessage;
    // The agent went on (or the person sent another message): the wait ended, whether signed in, timed out or stopped.
    expect(cloudMcpChatToasts([wait, resumed])).toEqual([]);
    // Another server's note after it does not end it.
    expect(cloudMcpChatToasts([wait, note(failure("server-error", "44444444-4444-4444-8444-444444444444"), "Figma", CLOUD_MCP_TOOL_CALL_CODE)])
      .map((toast) => toast.reason)).toEqual(["sign-in-expired", "failed"]);
    // Stop: the turn ended with nothing after the note.
    expect(cloudMcpChatToasts([wait], { running: false })).toEqual([]);
    expect(cloudMcpChatToasts([wait], { running: true }).map((toast) => toast.reason)).toEqual(["sign-in-expired"]);
    // A shown wait toast goes once the wait is no longer current.
    const shown = cloudMcpChatToasts([wait]);
    expect(retiredCloudMcpWaits(shown, cloudMcpChatToasts([wait]))).toEqual([]);
    expect(retiredCloudMcpWaits(shown, cloudMcpChatToasts([wait, resumed])).map((toast) => toast.key)).toEqual([`${linear.serverId}:sign-in-expired`]);
  });

  it("keeps a wait when the person sends a message meanwhile, and lets it replace that server's earlier failure (D36)", () => {
    const linear = failure("sign-in-required"), wait = note(linear, "Linear", CLOUD_MCP_SIGN_IN_WAIT_CODE);
    const queued: AgentMessage = { id: "queued", kind: "text", role: "user", text: "Also check Jira." } as AgentMessage;
    expect(cloudMcpChatToasts([wait, queued], { running: true }).map((toast) => toast.reason)).toEqual(["sign-in-expired"]);
    const earlier = note(failure("server-error"), "Linear", CLOUD_MCP_TOOL_CALL_CODE);
    const toasts = cloudMcpChatToasts([earlier, wait], { running: true });
    expect(toasts.map((toast) => toast.reason)).toEqual(["sign-in-expired"]);
    // Shown apart from the failure's toast, and in its place.
    expect(cloudMcpToastMarker(toasts[0]!)).toBe(`${linear.serverId}:wait`);
    showMcpChatToasts("chat-1", cloudMcpChatToasts([earlier], { running: true }));
    expect(showMcpChatToasts("chat-1", toasts).map((toast) => toast.reason)).toEqual(["sign-in-expired"]);
    expect(mcpChatToastsSnapshot("chat-1").map((toast) => toast.reason)).toEqual(["sign-in-expired"]);
  });

  it("toasts a call to a server removed in Customize with Add back, named as configured (D39)", () => {
    const removed = failure("removed", "66666666-6666-4666-8666-666666666666");
    expect(cloudMcpChatToasts([note(removed, "Old docs", CLOUD_MCP_REMOVED_CODE), note(removed, "Old docs", CLOUD_MCP_REMOVED_CODE)])).toEqual([
      { key: `${removed.serverId}:removed`, serverKey: removed.serverId, reason: "removed", serverName: "Old docs", source: "cloud", cloud: removed },
    ]);
  });

  it("offers Add back to whoever may restore the server: an admin, or the person who removed it (D39)", () => {
    expect(cloudMcpAddBackAllowed({ role: "admin", removedBy: null })).toBe(true);
    expect(cloudMcpAddBackAllowed({ role: "owner", removedBy: { you: false } })).toBe(true);
    expect(cloudMcpAddBackAllowed({ role: "member", removedBy: { you: true } })).toBe(true);
    // A member sees no Add back for a server an admin removed.
    expect(cloudMcpAddBackAllowed({ role: "member", removedBy: { you: false } })).toBe(false);
    expect(cloudMcpAddBackAllowed({ role: "member", removedBy: null })).toBe(false);
  });

  it("remembers shown toasts per chat on this device", () => {
    markCloudMcpToastsShown("chat-1", ["srv"]);
    expect(cloudMcpToastShown("chat-1", "srv")).toBe(true);
    expect(cloudMcpToastShown("chat-2", "srv")).toBe(false);
  });
});

describe("toasts per chat", () => {
  const toast = { key: "Linear:failed", serverKey: "Linear", reason: "failed" as const, serverName: "Linear", source: "local" as const };

  it("stay with their chat across switching, once per server, until dismissed", () => {
    expect(showMcpChatToasts("chat-1", [toast])).toHaveLength(1);
    expect(showMcpChatToasts("chat-1", [{ ...toast, key: "Linear:removed", reason: "removed" }])).toEqual([]);
    expect(mcpChatToastsSnapshot("chat-2")).toEqual([]);
    expect(mcpChatToastsSnapshot("chat-1")).toEqual([toast]);
    dismissMcpChatToast("chat-1", toast.key);
    expect(mcpChatToastsSnapshot("chat-1")).toEqual([]);
  });

  it("renders as a polite status with its one action, and no action when Add back can't work", () => {
    const html = renderToStaticMarkup(createElement(McpChatToastList, {
      toasts: [toast, { ...toast, key: "Wiki:removed", serverKey: "Wiki", serverName: "Wiki", reason: "removed" as const }],
      canAct: (candidate) => candidate.reason !== "removed",
      onAction: () => {}, onDismiss: () => {},
    }));
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain("Linear didn’t respond. The agent continued without it.");
    expect(html).toContain(">Retry<");
    expect(html).toContain("Wiki was removed in Customize, so the agent can’t use it here.");
    expect(html).not.toContain(">Add back<");
    expect(html.match(/aria-label="Dismiss"/g)).toHaveLength(2);
  });
});
