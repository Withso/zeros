// @vitest-environment jsdom
// A command for this Mac, another computer or another workspace, from the app's own list of what waits down to the press.
import { act, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { button, card, click, createChat, focusBox, key, later, shows, startClock, type } from "./a-chat";

const native = vi.hoisted(() => ({ decided: [] as string[], answer: (): Promise<unknown> => Promise.resolve() }));
vi.mock("../../../../../platform/runtime", async original => ({ ...await original<object>(), nativeInvoke: async (_: string, { requestId, decision }: { requestId: string; decision: string }) => { native.decided.push(`${requestId} ${decision}`); return native.answer(); } }));
vi.mock("../../../../settings/internal-features", async original => ({ ...await original<object>(), useInternalFeatureActive: () => true }));
vi.mock("../../../../../state/cloud-workspace-catalog", async original => ({ ...await original<object>(), cloudWorkspaceDocumentById: (id: string) => ({ id, name: "ledger-web", organizationId: "22222222-2222-4222-8222-222222222222" }) }));
vi.mock("../../../composer-editor/suggestion-popup", () => ({ ComposerSuggestionPopup: () => null }));
vi.mock("../../../../../platform/git", async original => ({ ...await original<object>(), listWorkspaceMentionPaths: vi.fn(async () => []) }));

import { acceptLocalCommandApprovalsForTests, resetLocalCommandApprovalsForTests, type LocalCommandApprovalView } from "../../../../../platform/local-commands";
import { LocalCommandChatApprovals } from "../../../local-command-approvals";

const WS = "11111111-1111-4111-8111-111111111111", ORG = "22222222-2222-4222-8222-222222222222";
const asked = (requestId: string, more: Partial<LocalCommandApprovalView> = {}): LocalCommandApprovalView => ({
  requestId, workspaceId: WS, workspaceName: "ledger-web", workspaceTitle: null, chatId: "chat", chatTitle: "Invoice dates", macName: "Studio", command: `echo ${requestId}`, timeoutMs: 60_000, approvalDeadline: "2026-11-10T12:02:00.000Z", ...more });
const wait = (...requests: LocalCommandApprovalView[]) => act(async () => acceptLocalCommandApprovalsForTests(requests));
const open: ReturnType<typeof createChat>[] = [];
async function chatWith(...requests: LocalCommandApprovalView[]) {
  const chat = createChat({ asks: chat => createElement(LocalCommandChatApprovals, { chatId: `cloud:${ORG}:${WS}:chat`, active: true, agentName: "Claude", onSay: text => chat.said.push(text) }) });
  open.push(chat);
  acceptLocalCommandApprovalsForTests(requests);
  await chat.show();
  later(1_000);
  return chat;
}
const off = (chat: { pane: HTMLElement }) => [...card(chat as never)!.querySelectorAll<HTMLButtonElement>("button:disabled")].map(({ textContent }) => textContent);

beforeEach(() => { startClock(); native.decided = []; native.answer = () => Promise.resolve(); resetLocalCommandApprovalsForTests(); });
afterEach(async () => { for (const chat of open.splice(0)) await chat.off(); vi.restoreAllMocks(); (document.activeElement as HTMLElement | null)?.blur?.(); });

describe("a command for another place", () => {
  it("takes no key for an answer, also not from the empty box", async () => {
    const chat = await chatWith(asked("a"));
    await key("Enter");
    await key("Enter", { metaKey: true });
    await key("Backspace");
    await focusBox(chat);
    await key("Enter");
    expect(native.decided).toEqual([]);
  });

  it("holds every answer while one is on its way", async () => {
    native.answer = () => new Promise(() => {});
    const chat = await chatWith(asked("a"));
    await click(chat, "Yes");
    expect(off(chat)).toEqual(["Deny", "Yes", "Yes always"]);
    later(1_000);
    await click(chat, "Deny");
    await focusBox(chat);
    await type(chat, "Run it in the cloud");
    await key("Enter");
    expect([native.decided, chat.said, shows(chat)]).toEqual([["a yes"], [], ["Run it in the cloud"]]);
  });

  it("is there again when nobody knows whether the answer arrived", async () => {
    native.answer = () => Promise.reject(new Error("offline"));
    const chat = await chatWith(asked("a"));
    await click(chat, "Yes");
    expect([off(chat), card(chat)!.textContent]).toEqual([[], expect.stringContaining("Not confirmed, try again")]);
    native.answer = () => Promise.resolve();
    later(1_000);
    await click(chat, "Deny");
    expect(native.decided).toEqual(["a yes", "a deny"]);
  });

  it("says No with the text, and the text leaves the box only once the answer arrived", async () => {
    native.answer = () => Promise.reject(new Error("offline"));
    const chat = await chatWith(asked("said"));
    await focusBox(chat);
    await type(chat, "Run it in the cloud");
    await key("Enter");
    expect([native.decided, chat.said, shows(chat)]).toEqual([["said deny"], [], ["Run it in the cloud"]]);
    native.answer = () => Promise.resolve();
    later(1_000);
    await key("Enter");
    expect([native.decided, chat.said, shows(chat)]).toEqual([["said deny", "said deny"], ["Run it in the cloud"], [""]]);
  });

  it("never lets the press for the first answer the second", async () => {
    const chat = await chatWith(asked("a"), asked("b"));
    await click(chat, "Yes", 1);
    await wait(asked("b"));
    later(120);
    await click(chat, "Yes", 2);
    expect(native.decided).toEqual(["a yes"]);
    later(1_000);
    await click(chat, "Yes");
    expect(native.decided).toEqual(["a yes", "b yes"]);
  });

  it("offers no Yes always for another workspace", async () => {
    const chat = await chatWith(asked("a", { target: { id: "other", title: null, asleep: true } }));
    expect([...card(chat)!.querySelectorAll("[data-look=choice], button")].map(({ textContent }) => textContent)).not.toContain("Yes always");
    expect(button(chat, "Yes").textContent).toBe("Yes");
  });
});
