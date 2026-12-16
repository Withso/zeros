// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  organization: "org-a" as string | null,
  retry: null as null | ((value: unknown) => void),
  workspaceOp: vi.fn(),
}));
const settings = new Map<string, unknown>();
vi.mock("../../../platform/settings", () => ({
  getSetting: (key: string, fallback: unknown) => settings.has(key) ? settings.get(key) : fallback,
  setSetting: (key: string, value: unknown) => { settings.set(key, value); return true; },
  removeSetting: (key: string) => { settings.delete(key); },
}));
vi.mock("../../team/team-store", async (original) => ({
  ...await original<typeof import("../../team/team-store")>(),
  getActiveCloudOrganizationIdSnapshot: () => fixture.organization,
}));
vi.mock("../../../platform/bridge/use-bridge", () => ({ useBridge: () => ({}) }));
vi.mock("../../../platform/bridge/workspace-bridge", async (original) => ({
  ...await original<typeof import("../../../platform/bridge/workspace-bridge")>(),
  workspaceOp: fixture.workspaceOp,
}));

const { McpChatToasts } = await import("../mcp-chat-toasts");
const { resetMcpChatToastsForTesting } = await import("../mcp-chat-toasts-model");
const { CLOUD_MCP_SIGN_IN_WAIT_CODE, cloudFailureMessage } = await import("@zeros/protocol/cloud-v2-relay");

let host: HTMLDivElement;
let root: Root;
const flush = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
const render = (props: { chatId: string; folder: string; active?: boolean }, openCustomize: () => void) =>
  act(async () => root.render(createElement(McpChatToasts, {
    chatId: props.chatId, active: props.active ?? true, cloud: false, folder: props.folder, messages: [], sessionQuery: null, openCustomize,
  })));
const retryButton = () => [...host.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Retry");

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.organization = "org-a";
  fixture.workspaceOp.mockReset();
  fixture.workspaceOp.mockImplementation(async (_bridge: unknown, op: string) => {
    if (op === "mcp.chatNotices.list") return { notices: [{ serverKey: "Acme_Wiki", reason: "failed", payload: null }] };
    if (op === "mcp.chatNotices.retry") return new Promise((resolve) => { fixture.retry = resolve; });
    return {};
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  settings.clear();
  resetMcpChatToastsForTesting();
  vi.unstubAllGlobals();
});

describe("Retry on a Local chat's toast (C5)", () => {
  it("opens Customize for a server nothing runs when the chat is still shown", async () => {
    const openCustomize = vi.fn();
    await render({ chatId: "chat-a", folder: "/code/app" }, openCustomize);
    await flush();
    await act(async () => retryButton()!.click());
    await act(async () => fixture.retry!({ retried: false }));
    await flush();
    expect(openCustomize).toHaveBeenCalledOnce();
  });

  it.each([
    ["another chat", { chatId: "chat-b", folder: "/code/app" }],
    ["another owner's workspace", { chatId: "chat-a", folder: "/code/other" }],
    ["a hidden surface", { chatId: "chat-a", folder: "/code/app", active: false }],
  ])("opens nothing when Retry answers after you moved to %s", async (_name, next) => {
    const openCustomize = vi.fn();
    await render({ chatId: "chat-a", folder: "/code/app" }, openCustomize);
    await flush();
    await act(async () => retryButton()!.click());
    await render(next, openCustomize);
    await act(async () => fixture.retry!({ retried: false }));
    await flush();
    expect(openCustomize).not.toHaveBeenCalled();
  });

  it("opens nothing when Retry answers after you switched organization on the same chat", async () => {
    const openCustomize = vi.fn();
    await render({ chatId: "chat-a", folder: "/code/app" }, openCustomize);
    await flush();
    await act(async () => retryButton()!.click());
    fixture.organization = "org-b";
    await render({ chatId: "chat-a", folder: "/code/app" }, openCustomize);
    await act(async () => fixture.retry!({ retried: false }));
    await flush();
    expect(openCustomize).not.toHaveBeenCalled();
  });

  it("opens nothing when Retry answers after the chat closed", async () => {
    const openCustomize = vi.fn();
    await render({ chatId: "chat-a", folder: "/code/app" }, openCustomize);
    await flush();
    await act(async () => retryButton()!.click());
    await act(async () => root.unmount());
    root = createRoot(host);
    await act(async () => fixture.retry!({ retried: false }));
    await flush();
    expect(openCustomize).not.toHaveBeenCalled();
  });
});

describe("a cloud chat's wait for sign-in (D36)", () => {
  const cloud = { source: "mcp" as const, serverId: "33333333-3333-4333-8333-333333333333", reason: "sign-in-required" as const };
  const wait = { id: "wait", kind: "error_notice", severity: "warning", recoverable: true, createdAt: 1,
    message: cloudFailureMessage(cloud, "Linear"), cloud, code: CLOUD_MCP_SIGN_IN_WAIT_CODE } as never;
  const renderCloud = (running: boolean) => act(async () => root.render(createElement(McpChatToasts, {
    chatId: "chat-c", active: true, cloud: true, running, folder: null, messages: [wait], sessionQuery: null,
    openCustomize: () => {}, openMcpConnection: () => {},
  })));
  const waitToast = () => host.textContent?.includes("Linear needs you to sign in again. The chat waits for it.") ?? false;

  it("goes when Stop ends the turn and comes back when Stop is refused", async () => {
    await renderCloud(true);
    await flush();
    expect(waitToast()).toBe(true);
    await renderCloud(false);
    await flush();
    expect(waitToast()).toBe(false);
    await renderCloud(true);
    await flush();
    expect(waitToast()).toBe(true);
  });
});
