import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { QueuedMessagesCard, type QueuedMessagesCardProps } from "../queued-messages-card";

const props: QueuedMessagesCardProps = {
  messages: [{ id: "queued", kind: "text", role: "user", text: "Inspect the checkout", createdAt: 1, queued: true }],
  selectedId: "queued", editingId: null, collapsed: false,
  onToggleCollapsed: vi.fn(), onSelect: vi.fn(), onEdit: vi.fn(), onSaveEdit: vi.fn(),
  saveDisabled: false, onDelete: vi.fn(), onSendNow: vi.fn(),
  steeringSupported: true, streaming: false, agentName: "Codex",
};
function render(overrides: Partial<QueuedMessagesCardProps> = {}) {
  return renderToStaticMarkup(createElement(QueuedMessagesCard, { ...props, ...overrides }));
}
const header = (html: string) => /aria-expanded="[^"]*"[^>]*>([\s\S]*?)<svg/.exec(html)?.[1]?.split(/<[^>]*>/).join("") ?? "";
describe("cloud readiness in the existing queued card", () => {
  it.each([false, true])("shows the forwarded draft with a queued PR action (cloud waiting: %s)", waiting => {
    const html = render({ waiting, messages: [{ ...props.messages[0], text: "Create a PR", autoAction: "create-pr",
      segments: [{ type: "text", text: "Title for the PR" }, { type: "text", text: "Include the benchmarks" }],
    }] });
    expect(html).toContain("Create a PR");
    expect(html).toContain("Title for the PR");
    expect(html).toContain("Include the benchmarks");
  });
  it("distinguishes missing resume metadata from a confirmed unsupported provider", () => {
    expect(render({ streaming: true, steeringSupported: undefined })).toContain("Checking steering support");
    expect(render({ streaming: true, steeringSupported: undefined })).not.toContain("support mid-turn steering");
    expect(render({ streaming: true, steeringSupported: false })).toContain("support mid-turn steering");
    expect(render({ streaming: true, steeringSupported: true })).toMatch(/aria-label="Send now"(?![^>]*disabled)/);
  });
  it("shows queued messages with editable/removable controls and no failure presentation while waiting", () => {
    const html = render({ waiting: true });
    expect(html).toContain("Waiting for agent"); expect(html).toContain("Inspect the checkout");
    expect(html).toMatch(/aria-label="Edit"(?![^>]*disabled)/);
    expect(html).toMatch(/aria-label="Delete"(?![^>]*disabled)/);
    expect(html).toMatch(/aria-label="Waiting for agent"[^>]*disabled/);
    expect(html).not.toContain('role="alert"'); expect(html).not.toContain("AGENT STOPPED");
  });
  it("has no Stop while a send waits for its workspace: the waiting message keeps Delete", () => {
    const html = render({ waiting: true, statusMessage: "Starting workspace…" });
    expect(html).toContain("Starting workspace…");
    expect(html).not.toMatch(/>Stop</);
    expect(html).toMatch(/aria-label="Delete"(?![^>]*disabled)/);
    expect(readFileSync(new URL("../queued-messages-card.tsx", import.meta.url), "utf8")).not.toContain("onStop");
    const chat = readFileSync(new URL("../agent-chat.tsx", import.meta.url), "utf8");
    const card = /<QueuedMessagesCard[\s\S]*?\/>/.exec(chat)?.[0] ?? "";
    expect(card).toContain("waiting=");
    expect(card).not.toContain("onStop");
  });
  it("retains a neutral Not sent row with retry/edit/remove after a terminal cause or timeout", () => {
    const html = render({ paused: true, notSent: true });
    expect(html).toContain("Not sent"); expect(html).toContain('data-queued-id="queued"');
    expect(html).toMatch(/aria-label="Edit"(?![^>]*disabled)/);
    expect(html).toMatch(/aria-label="Remove"(?![^>]*disabled)/);
    expect(html).toMatch(/<button(?![^>]* disabled=)[^>]*>Retry<\/button>/);
    expect(html).not.toContain('role="alert"'); expect(html).not.toContain("text-red-on-bg");
    expect(html).not.toContain("AGENT STOPPED");
  });
  it("never creates an error card when no queued message was accepted", () => {
    expect(render({ messages: [], notSent: true })).toBe("");
  });
  it("keeps every message editable and individually retryable/removable after a shared readiness timeout", () => {
    const html = render({ notSent: true, messages: [...props.messages, { ...props.messages[0], id: "second", text: "Second" }] });
    expect(html.match(/<button(?![^>]* disabled=)[^>]*>Retry<\/button>/g)).toHaveLength(2);
    expect(html.match(/aria-label="Remove"/g)).toHaveLength(2);
    expect(html.match(/aria-label="Edit"/g)).toHaveLength(2);
    expect(html).not.toContain('role="alert"');
  });
  it("preserves the Local queue count, paused copy, send affordance and empty state with default props", () => {
    const html = render({ paused: true });
    expect(header(html)).toBe("1 queued message · Paused"); expect(html).toContain('aria-label="Send now"');
    expect(html).not.toContain("Waiting for agent"); expect(html).not.toContain('role="alert"');
    expect(render({ messages: [] })).toBe("");
  });
});

describe("why the queue is paused", () => {
  it.each([
    ["stop", "2 queued messages · Paused after Stop"],
    ["reload", "2 queued messages · Paused after reload"],
    ["reconnect", "2 queued messages · Paused after reconnect"],
    ["send-failed", "2 queued messages · Paused, send failed"],
    ["turn-failed", "2 queued messages · Paused, turn failed"],
    ["unconfirmed", "2 queued messages · Paused, delivery unconfirmed"],
    [undefined, "2 queued messages · Paused"],
  ] as const)("says %s in the header and nowhere else", (pauseReason, text) => {
    const html = render({ paused: true, pauseReason, messages: [...props.messages, { ...props.messages[0], id: "second", text: "Second" }] });
    expect(header(html)).toBe(text);
    expect(html).toContain('<span class="whitespace-nowrap">2 queued messages</span> · <span class="whitespace-nowrap">');
    expect(html.match(/Paused/g)).toHaveLength(1);
    expect(html).not.toContain("Send now to continue");
    expect(html).not.toContain('role="status"');
  });
  it("reads the reason stored with the session's pause", () => {
    const chat = readFileSync(new URL("../agent-chat.tsx", import.meta.url), "utf8");
    const card = /<QueuedMessagesCard[\s\S]*?\/>/.exec(chat)?.[0] ?? "";
    expect(card).toContain("paused={session.queuePaused}");
    expect(card).toContain("pauseReason={session.queuePauseReason}");
  });
  it("ignores a stale reason once the queue is no longer paused", () => {
    expect(header(render({ paused: false, pauseReason: "stop" }))).toBe("1 queued message");
  });
  it.each([
    [{ waiting: true }, "Waiting for agent"],
    [{ notSent: true }, "Not sent"],
  ])("keeps cloud readiness wording ahead of the pause reason (%o)", (state, text) => {
    const html = render({ paused: true, pauseReason: "stop", ...state });
    expect(header(html)).toBe(text);
    expect(html).not.toContain("Paused");
  });
});
