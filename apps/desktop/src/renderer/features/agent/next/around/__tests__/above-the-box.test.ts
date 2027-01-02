// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cloudFailureMessage, CLOUD_MCP_TOOL_CALL_CODE } from "@zeros/protocol/cloud-v2-relay";
import type { ChatTurnsProps } from "../../../chat-turns";
import { cloudMcpChatToasts, waitingMcpSignIns, type McpChatToast } from "../../../mcp-chat-toasts-model";
import type { AgentMessage } from "../../../use-agent-session";
import { FrameHost, FrameProvider } from "../../look";
import { ChatNotices } from "../chat-notices";
import { ConnectionNotices, connectionWords } from "../connection-notices";
import { extraUsage } from "../extra-usage";

vi.mock("../../../mcp-chat-logo", () => ({ McpChatLogo: ({ name }: { name: string }) => createElement("i", { "data-logo": name }) }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const ends: (() => void)[] = [];
beforeEach(() => { localStorage.clear(); });
afterEach(() => { for (const end of ends.splice(0)) end(); });
function draw(pieces: ReactNode) {
  const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
  const show = (now: ReactNode) => act(() => root.render(createElement(FrameProvider, null, createElement(FrameHost, null, createElement("textarea")), now)));
  show(pieces);
  ends.push(() => { act(() => root.unmount()); host.remove(); });
  return { host, show, open: () => host.querySelector("[data-in-frame]:not(.hidden)"), buttons: () => [...host.querySelectorAll("[data-round]")].map((each) => each.getAttribute("data-round")) };
}
const button = (within: Element | null, label: string) => [...within?.querySelectorAll("button") ?? []].find((each) => each.textContent === label || each.getAttribute("aria-label") === label);

describe("what a connection needs", () => {
  const toast = (reason: McpChatToast["reason"], serverName = "Issues"): McpChatToast => ({ key: `${serverName}:${reason}`, serverKey: serverName, reason, serverName, source: "local" });
  const notices = (toasts: McpChatToast[], onAction = vi.fn(async () => {}), onDismiss = vi.fn()) => createElement(ConnectionNotices, { toasts, canAct: () => true, onAction, onDismiss });
  it("has its own sign, one button and a cross", async () => {
    const onAction = vi.fn(async () => {}), onDismiss = vi.fn(), { open } = draw(notices([toast("sign-in-needed")], onAction, onDismiss));
    expect(open()?.querySelector("[data-logo=Issues]")).not.toBeNull();
    expect(open()?.textContent).toBe("Sign in to IssuesSign in");
    await act(async () => { button(open(), "Sign in")!.click(); });
    expect(onAction).toHaveBeenCalledOnce();
    act(() => { button(open(), "Close")!.click(); });
    expect(onDismiss).toHaveBeenCalledOnce();
  });
  it("shows one of several, and the others as small buttons", () => {
    const { open, buttons } = draw(notices([toast("sign-in-needed"), toast("failed", "Docs")]));
    expect(open()?.textContent).toContain("Sign in to Issues");
    expect(buttons()).toEqual(["connection:Docs:failed"]);
  });
  it("stays and says why when it didn't work", async () => {
    const { open } = draw(notices([toast("failed")], vi.fn(async () => { throw new Error("The server refused the connection."); })));
    await act(async () => { button(open(), "Try again")!.click(); });
    expect(open()?.textContent).toContain("Issues still doesn’t answer");
    act(() => { button(open(), "Details")!.click(); });
    expect(open()?.textContent).toContain("The server refused the connection.");
  });
  it("says that an agent in Cloud waits", () => {
    expect(connectionWords({ reason: "sign-in-expired", serverName: "Issues", source: "cloud" }).more).toBe("The agent waits for it");
    expect(connectionWords({ reason: "sign-in-expired", serverName: "Issues", source: "local" }).more).toBeUndefined();
  });
});

describe("where the connections come from", () => {
  const user = (id: string, steeredTurnId?: string) => ({ id, kind: "text", role: "user", text: "x", createdAt: 1, ...(steeredTurnId && { steeredTurnId }) }) as AgentMessage;
  const wants = (id: string, name = "Issues") => ({ id, kind: "error_notice", severity: "warning", recoverable: true, code: "mcp_sign_in", message: `${name} needs you to sign in. Open Tools to authenticate.`, createdAt: 1 }) as AgentMessage;
  const said = { id: "a", kind: "text", role: "agent", text: "I went on.", createdAt: 1 } as AgentMessage;
  it("is what Cursor waits for right now, and no longer", () => {
    expect(waitingMcpSignIns([user("u1"), wants("n1"), wants("n2", "My Docs")], { running: true })).toMatchObject([{ serverName: "Issues", serverKey: "Issues", waits: true }, { serverName: "My Docs" }]);
    expect(waitingMcpSignIns([user("u1"), wants("n1"), user("u2", "u1")], { running: true })).toHaveLength(1);
    expect(waitingMcpSignIns([user("u1"), wants("n1"), said], { running: true })).toEqual([]);
    expect(waitingMcpSignIns([user("u1"), wants("n1")], { running: false })).toEqual([]);
    expect(waitingMcpSignIns([user("u1"), wants("n1"), user("u2")], { running: true })).toEqual([]);
  });
  it("adds the ones that failed as a Cloud chat began only in the new chat", () => {
    const cloud = { source: "mcp", serverId: "4b1b53a5-7a3e-4f0e-9a55-3a3c8e0b7f11", reason: "sign-in-refused" } as const;
    const note = { id: "m1", kind: "error_notice", severity: "warning", recoverable: true, message: cloudFailureMessage(cloud, "Issues"), cloud, createdAt: 1 } as AgentMessage;
    expect(cloudMcpChatToasts([note])).toEqual([]);
    expect(cloudMcpChatToasts([note], { started: true })).toMatchObject([{ reason: "sign-in-needed", serverName: "Issues" }]);
    expect(cloudMcpChatToasts([{ ...note, code: CLOUD_MCP_TOOL_CALL_CODE } as AgentMessage])).toMatchObject([{ reason: "failed" }]);
  });
});

describe("extra usage", () => {
  const HOUR = 3_600_000, NOW = Date.now(), EXTRA = "Claude has reached its included usage limit. Extra usage is available.", UP = "Claude has reached its usage limit. Wait for the limit to reset before retrying.";
  const row = (id: string, message = EXTRA, createdAt = NOW, limit = "five_hour") => ({ id, kind: "error_notice", severity: "warning", recoverable: true, code: `claude-rate-limit:${limit}`, message, createdAt }) as AgentMessage;
  const turn = (id: string, ...providerEvents: AgentMessage[]) => ({ recordedTurnId: id, userPrompt: { id }, events: [], providerEvents });
  it("stays over answers that don't say it again, and ends with its limit", () => {
    expect(extraUsage([turn("1", row("a")), turn("2")], NOW)).toMatchObject({ ids: ["a"] });
    expect(extraUsage([turn("1", row("a", EXTRA, NOW - 6 * HOUR))], NOW)).toBeNull();
    expect(extraUsage([turn("1", row("a", EXTRA, NOW - 6 * HOUR, "seven_day"))], NOW)).not.toBeNull();
    expect(extraUsage([turn("1", row("a", EXTRA, NOW - 60 * 24 * HOUR, "account"))], NOW)).toEqual({ ids: ["a"] });
    expect(extraUsage([turn("1", row("a")), turn("2", row("b", UP))], NOW)).toBeNull();
    expect(extraUsage([turn("1")], NOW)).toBeNull();
  });
  it("closes what is said again and again at once, and comes back after a break", () => {
    expect(extraUsage([turn("1", row("a")), turn("2", row("b")), turn("2"), turn("3", row("c"))], NOW)?.ids).toEqual(["c", "b", "a"]);
    expect(extraUsage([turn("1", row("a")), turn("2"), turn("3", row("c"))], NOW)?.ids).toEqual(["c"]);
  });
  it("stands above the box until it is closed, also after a new start", () => {
    const props = (...turns: unknown[]) => ({ chatId: "c1", chat: { agentId: "claude" }, turns, interactive: true, transcriptReadOnly: false }) as unknown as ChatTurnsProps;
    const first = turn("1", row("a")), { open, show } = draw(createElement(ChatNotices, props(first)));
    expect(open()?.textContent).toBe("Extra usageCosts extra from now on");
    act(() => { button(open(), "Close")!.click(); });
    expect(open()).toBeNull();
    show(createElement(ChatNotices, props(first, turn("2", row("b")))));
    expect(open()).toBeNull();
    expect(draw(createElement(ChatNotices, props(first))).open()).toBeNull();
    expect(draw(createElement(ChatNotices, props(first, turn("2"), turn("3", row("c"))))).open()).not.toBeNull();
    expect(draw(createElement(ChatNotices, { ...props(turn("9", row("z"))), transcriptReadOnly: true })).open()).toBeNull();
  });
  it("closes when another window closed it", () => {
    const { open } = draw(createElement(ChatNotices, { chatId: "c1", chat: { agentId: "claude" }, turns: [turn("1", row("a"))], interactive: true } as unknown as ChatTurnsProps));
    expect(open()).not.toBeNull();
    localStorage.setItem("zeros-agent-chat:closed-notices", JSON.stringify(["a"]));
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key: "zeros-agent-chat:closed-notices" })); });
    expect(open()).toBeNull();
  });
});
