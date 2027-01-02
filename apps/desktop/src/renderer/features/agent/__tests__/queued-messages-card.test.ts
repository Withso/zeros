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
/** What the chat hands its box for this card. */
function queueOf(chat: string): string {
  const box = ["chat-box", "chat-box-card"].map((file) => readFileSync(new URL(`../${file}.tsx`, import.meta.url), "utf8")).join("");
  expect(box.match(/<QueuedMessagesCard[\s\S]*?\/>/g)).toEqual(["<QueuedMessagesCard {...place.queue} />"]);
  return /\n {12}queue: \{[\s\S]*?\n {12}\},/.exec(chat)?.[0] ?? "";
}
describe("cloud readiness in the existing queued card", () => {
  it.each([false, true])("shows the forwarded draft with a queued PR action (cloud waiting: %s)", waiting => {
    const html = render({ waiting, messages: [{ ...props.messages[0], text: "Create a PR", autoAction: "create-pr",
      segments: [{ type: "text", text: "Title for the PR" }, { type: "text", text: "Include the benchmarks" }],
    }] });
    expect(html).toContain("Create a PR");
    expect(html).toContain("Title for the PR");
    expect(html).toContain("Include the benchmarks");
  });
  it("says on the row which message is being changed, where the chat asks for it", () => {
    const messages = [props.messages[0]!, { ...props.messages[0]!, id: "next", text: "Then the tests" }];
    const html = render({ messages, editingId: "queued", editingLabel: "Editing" });
    expect(html.match(/>Editing</g)).toHaveLength(1);
    expect(html).toMatch(/Inspect the checkout[\s\S]*>Editing<[\s\S]*aria-label="Save"[\s\S]*Then the tests/);
    expect(render({ messages, editingId: "queued" })).not.toContain(">Editing<");
    expect(render({ messages, editingLabel: "Editing" })).not.toContain(">Editing<");
  });
  it("names the files of a message without words", () => {
    const attachments = ["plan.png", "notes.md"].map(name => ({ name, mimeType: "text/plain", size: 3, kind: "file" as const }));
    expect(render({ messages: [{ ...props.messages[0], text: "", attachments }] })).toContain(">plan.png, notes.md<");
    expect(render({ messages: [{ ...props.messages[0], attachments }] })).not.toContain("plan.png");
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
    const card = queueOf(chat);
    expect(card).toContain("waiting: ");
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
    const card = queueOf(chat);
    expect(card).toContain("paused: session.queuePaused,");
    expect(card).toContain("pauseReason: session.queuePauseReason,");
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

describe("copying and reordering queued rows", () => {
  const two = [...props.messages, { ...props.messages[0], id: "second", text: "Second line one\nSecond line two" }];
  it("offers Copy before Edit and shows a tick for the row just copied", () => {
    const html = render({ messages: two, onCopy: vi.fn() });
    expect(html.indexOf('aria-label="Copy"')).toBeLessThan(html.indexOf('aria-label="Edit"'));
    expect(html.match(/aria-label="Copy"/g)).toHaveLength(2);
    const copied = render({ messages: two, onCopy: vi.fn(), copiedId: "second" });
    expect(copied.match(/aria-label="Copied"/g)).toHaveLength(1);
    expect(render()).not.toContain('aria-label="Copy"');
  });
  it("keeps Copy on a row that is already being delivered", () => {
    const html = render({ onCopy: vi.fn(), messages: [{ ...props.messages[0], queuedDelivery: "sending" }] });
    expect(html).toMatch(/aria-label="Copy"(?![^>]*aria-disabled)/);
  });
  it("hints the move keys only for a selected movable row with somewhere to go", () => {
    expect(render({ messages: two, onMove: vi.fn() })).toMatch(/> move</);
    expect(render({ messages: two })).not.toMatch(/> move</);
    expect(render({ onMove: vi.fn() })).not.toMatch(/> move</);
    expect(render({ messages: two, onMove: vi.fn(), editingId: "queued" })).not.toMatch(/> move</);
    expect(render({ messages: [{ ...two[0]!, queuedDelivery: "sending" }, two[1]!], onMove: vi.fn() })).not.toMatch(/> move</);
  });
  it("copies the full text and moves rows through the queue store", () => {
    const chat = readFileSync(new URL("../agent-chat.tsx", import.meta.url), "utf8");
    const card = queueOf(chat);
    expect(card).toContain("onCopy: copyQueued,");
    expect(card).toContain("session.reorderQueued?.(id, beforeId)");
    const edit = readFileSync(new URL("../use-queued-edit.ts", import.meta.url), "utf8");
    expect(edit).toMatch(/const copyQueued = [\s\S]*?\.find\(\(m\) => m\.id === id\)\?\.text;[\s\S]*?navigator\.clipboard\.writeText\(text\.trimEnd\(\)\)/);
  });
});

describe("a first message waiting for its workspace", () => {
  it("says what it waits for in place of the queued count, with no timer", () => {
    const html = render({ waitingForWorkspace: true });
    expect(header(html)).toBe("Waiting for workspace");
    expect(html).not.toContain("queued message");
    expect(html).not.toMatch(/\d:\d\d/);
  });
  it("shows the waiting message as a row with Edit and Delete, and holds Send until setup finishes", () => {
    const html = render({ waitingForWorkspace: true, selectedId: null,
      messages: [{ id: "parked-first-turn", kind: "text", role: "user", text: "Fix the flaky upload test", createdAt: 0, queued: true }] });
    expect(header(html)).toBe("Waiting for workspace");
    expect(html).toContain('data-queued-id="parked-first-turn"');
    expect(html).toContain("Fix the flaky upload test");
    expect(html).toMatch(/aria-label="Edit"(?![^>]*disabled)/);
    expect(html).toMatch(/aria-label="Delete"(?![^>]*disabled)/);
    expect(html).toMatch(/aria-label="Waiting for workspace"[^>]*disabled/);
  });
  it("names the memory that is missing, with the others to put to sleep, only while it waits for the workspace", () => {
    const memoryFull = { usedGb: 128, limitGb: 128, running: [], onSleep: vi.fn() };
    const html = render({ waitingForWorkspace: true, memoryFull });
    expect(html).toContain("128 of 128 GB in use"); expect(html).toContain("Put to sleep");
    for (const without of [render({ waitingForWorkspace: true }), render({ waiting: true, memoryFull })]) expect(without).not.toMatch(/GB in use|Put to sleep/);
  });
  it("renders nothing without a row: the parked message is never left in the composer", () => {
    expect(render({ messages: [], waitingForWorkspace: true })).toBe("");
    expect(render({ messages: [] })).toBe("");
  });
  it("docks the parked first turn as the first row of the same card", () => {
    const chat = readFileSync(new URL("../agent-chat.tsx", import.meta.url), "utf8");
    const card = queueOf(chat);
    expect(card).toContain("messages: dockQueue,");
    // What it waits for is checked on the app's own path: runCloudFirstMessageSmoke.
    expect(card).toContain("waitingForWorkspace,");
    expect(card).toContain("notSent: parkedTurnNotSent ||");
  });
});

it("allows only the author to edit and delete a Cloud wait, with no move or Send now", () => {
  for (const queuedEditable of [true, false]) {
    const html = render({ streaming: true, onMove: vi.fn(), messages: [
      { ...props.messages[0], cloudWaiting: true, queuedDelivery: "sending", queuedEditable }, { ...props.messages[0], id: "other" },
    ] });
    for (const label of ["Edit", "Delete"]) {
      const button = html.match(new RegExp('aria-label="' + label + '"[^>]*'))![0];
      expect(button.includes("disabled")).toBe(!queuedEditable);
    }
    expect(html).toMatch(/aria-label="Send now"[^>]*disabled/);
    expect(html).not.toMatch(/> (move|send now)</);
  }
  expect(render({ streaming: true })).toMatch(/aria-label="Send now"(?![^>]*disabled)/);
  const steer = render({ messages: [{ ...props.messages[0], queuedDelivery: "sending", queuedEditable: false }] });
  expect(steer).toMatch(/aria-label="Edit"[^>]*disabled/);
  expect(steer).toMatch(/aria-label="Delete"[^>]*disabled/);
});

it("leads to Settings where the message stands that can't go, and above those that only wait", () => {
  const messages = [...props.messages, { ...props.messages[0]!, id: "second" }], head = (html: string) => html.slice(0, html.indexOf("data-queued-id"));
  const returned = render({ notSent: true, messages, onSettings: vi.fn() });
  expect([head(returned).includes("Open Settings"), returned.split("Open Settings").length - 1, returned.includes("Retry")]).toEqual([false, 2, false]);
  const waits = render({ messages, onSettings: vi.fn() });
  expect([head(waits).includes("Open Settings"), waits.split("Open Settings").length - 1]).toEqual([true, 1]);
});

it("keeps the agent heading and startup time on the server queue", () => {
  const html = render({ waitingForWorkspace: true, waiting: true, statusStartedAt: Date.now(),
    messages: [{ ...props.messages[0], cloudWaiting: true, queuedDelivery: "sending", queuedEditable: true }] });
  expect(header(html)).toBe("Waiting for agent");
  expect(html).toContain("Starting workspace…");
});
