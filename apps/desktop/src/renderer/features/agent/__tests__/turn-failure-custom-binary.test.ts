// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyUpdate, type AgentMessage } from "@zeros/protocol/agent-messages";
import type { ProviderBinaryOverride } from "@zeros/protocol/provider-notice-policy";
import { TurnFailureCard } from "../turn-failure-card";
import { customBinaryNote, turnFailureForCard } from "../turn-failure";

const turnId = "u1";
const organization = "11111111-1111-4111-8111-111111111111";
const cloudFolder = `cloud://${organization}/22222222-2222-4222-8222-222222222222`;

function failed(
  providerBinary: ProviderBinaryOverride | undefined,
  kind = "subprocess-exited",
  message = "The agent process exited unexpectedly.",
): AgentMessage[] {
  return applyUpdate([], { sessionId: "execution", update: {
    sessionUpdate: "error_notice", noticeId: "turn-failure", severity: "error", recoverable: false,
    message, turnFailure: { turnId, kind }, ...(providerBinary ? { providerBinary } : {}),
  } });
}

const older: ProviderBinaryOverride = { source: "override", version: "1.0.10", bundledVersion: "1.0.40" };

let root: Root, container: HTMLDivElement;
const reconnect = vi.fn();
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  reconnect.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function render(events: AgentMessage[], provider: string, folder = "/Users/fixture/app", readOnly = false) {
  const failure = turnFailureForCard({ events, turnId, provider, status: "failed" })!;
  expect(failure).not.toBeNull();
  await act(async () => root.render(createElement(TurnFailureCard, {
    failure, folder, readOnly, onRetry: vi.fn(), onReconnect: reconnect,
  })));
  return container.textContent ?? "";
}
const button = (label: string) => [...container.querySelectorAll("button")]
  .find(element => element.textContent?.trim() === label);

describe("custom provider binary on the failure card", () => {
  it.each([
    ["claude", "Claude", older],
    ["codex", "Codex", { source: "override", version: "0.170.0", bundledVersion: "0.175.0" } as const],
  ] as const)("says an older %s binary ran the chat and opens its settings", async (provider, name, binary) => {
    const text = await render(failed(binary), provider);
    expect(text).toContain(
      `This chat used a custom ${name} binary (${binary.version}), older than the bundled ${binary.bundledVersion}.`);
    expect(button("Retry")).toBeDefined();
    await act(async () => button(`Open ${name} settings`)!.click());
    expect(reconnect).toHaveBeenCalledExactlyOnceWith(provider);
  });

  it.each(["1.0.40", "1.0.41", "2.0.0"])("says nothing when the custom binary is %s", async version => {
    const text = await render(failed({ ...older, version }), "claude");
    expect(text).not.toContain("custom");
    expect(button("Open Claude settings")).toBeUndefined();
  });

  it.each([
    ["unknown", { source: "override", bundledVersion: "1.0.40" }],
    ["incomparable", { source: "override", version: "1.0.10" }],
  ] as const)("uses the plain wording when the comparison is %s", async (_, binary) => {
    const text = await render(failed(binary), "claude");
    expect(text).toContain("This chat used a custom Claude binary.");
    expect(text).not.toContain("older");
    expect(button("Open Claude settings")).toBeDefined();
  });

  it.each([
    ["timeout", "The agent did not respond in time."],
    ["transport-closed", "fetch failed: ECONNRESET"],
    ["rate-limited", "Claude rate limit: try again later."],
    ["auth-required", "Not logged in. Please run /login."],
    ["verification-required", "Claude requires verification."],
  ])("never blames the binary for a %s failure", async (kind, message) => {
    const events = failed(older, kind, message);
    expect(customBinaryNote(turnFailureForCard({ events, turnId, provider: "claude", status: "failed" })!, false)).toBeNull();
    const text = await render(events, "claude");
    expect(text).not.toContain("custom Claude binary");
  });

  it("never shows it for Cursor, which ignores the executable path", async () => {
    const text = await render(failed(older), "cursor");
    expect(text).not.toContain("custom");
    expect(button("Open Cursor settings")).toBeUndefined();
  });

  it("never shows it in a cloud workspace", async () => {
    const events = failed(older);
    expect(await render(events, "claude", cloudFolder)).not.toContain("custom");
    const cloud = applyUpdate([], { sessionId: "execution", update: {
      sessionUpdate: "error_notice", noticeId: "cloud", severity: "error", recoverable: false,
      message: "Claude stopped.", turnFailure: { turnId, kind: "protocol-error" }, providerBinary: older,
      cloud: { source: "provider", provider: "claude", reason: "provider-unavailable" },
    } });
    expect(customBinaryNote(turnFailureForCard({ events: cloud, turnId, provider: "claude", status: "failed" })!, false)).toBeNull();
  });

  it("shows nothing without an override and keeps the line without an action when read-only", async () => {
    expect(await render(failed(undefined), "claude")).not.toContain("custom");
    expect(await render(failed(older), "claude", "/Users/fixture/app", true)).toContain("older than the bundled 1.0.40");
    expect(button("Open Claude settings")).toBeUndefined();
  });
});
