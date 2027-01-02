// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ notified: [] as string[], decided: [] as Array<[string, string]>, fails: false }));
vi.mock("../../../platform/local-commands", async original => {
  const actual = await original<typeof import("../../../platform/local-commands")>();
  return { ...actual, startLocalCommandApprovals: () => {}, notifyLocalCommand: (id: string) => { state.notified.push(id); },
    decideLocalCommand: async (id: string, decision: string) => { state.decided.push([id, decision]); if (state.fails) throw new Error("offline"); } };
});
vi.mock("../../../state/cloud-workspace-catalog", () => ({
  cloudWorkspaceDocumentById: (id: string) => id === "11111111-1111-4111-8111-111111111111" ? { id, name: "example-repository", number: 7, title: "Fix login", organizationId: "22222222-2222-4222-8222-222222222222" }
    : id === "33333333-3333-4333-8333-333333333333" ? { id, name: "example-repository", number: 9, title: "Fix export", organizationId: "22222222-2222-4222-8222-222222222222" } : undefined,
}));
import { acceptLocalCommandApprovalsForTests, resetLocalCommandApprovalsForTests, type LocalCommandApprovalView } from "../../../platform/local-commands";
import { LocalCommandApprovalHost, LocalCommandChatApprovals, approvalChatId } from "../local-command-approvals";
import { TooltipProvider } from "../../../shared/ui/primitives";
import { toast } from "../../../shared/ui/primitives/elements";
import { clickLater } from "./after-the-wait";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const roots: Array<{ unmount(): void }> = [];
vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
afterEach(() => act(() => roots.splice(0).forEach(root => root.unmount())));
beforeEach(() => { state.notified = []; state.decided = []; state.fails = false; resetLocalCommandApprovalsForTests(); });
const approval = (requestId: string, chatId: string, workspaceId = "11111111-1111-4111-8111-111111111111"): LocalCommandApprovalView => ({
  requestId, workspaceId, workspaceName: "w-7", workspaceTitle: "Fix login", chatId, chatTitle: "Simulator", macName: "Studio", command: `echo ${requestId}`,
  timeoutMs: 60_000, approvalDeadline: "2026-11-10T12:02:00.000Z" });
const scoped = (chat: string) => `cloud:22222222-2222-4222-8222-222222222222:11111111-1111-4111-8111-111111111111:${chat}`;
function mount(children: ReturnType<typeof createElement>) {
  const node = document.createElement("div"); document.body.append(node);
  const root = createRoot(node); roots.push(root);
  act(() => root.render(createElement(TooltipProvider, { children })));
  return node;
}

describe("local command approval surfaces", () => {
  it("maps an approval to its renderer chat once the workspace is known", () => {
    expect(approvalChatId(approval("r1", "chat-a"))).toBe(scoped("chat-a"));
    expect(approvalChatId(approval("r1", "chat-a", "99999999-9999-4999-8999-999999999999"))).toBeNull();
  });

  it("shows each approval once: in its visible chat, else in the app-wide host, which asks main for a notification", () => {
    acceptLocalCommandApprovalsForTests([approval("r1", "chat-a"), approval("r2", "chat-b")]);
    const host = mount(createElement(LocalCommandApprovalHost));
    expect(host.textContent).toContain("echo r1"); expect(host.textContent).toContain("echo r2");
    expect(state.notified.sort()).toEqual(["r1", "r2"]);
    const chat = mount(createElement(LocalCommandChatApprovals, { chatId: scoped("chat-a"), active: true }));
    expect(chat.textContent).toContain("echo r1"); expect(chat.textContent).not.toContain("echo r2");
    expect(host.textContent).not.toContain("echo r1"); expect(host.textContent).toContain("echo r2");
  });

  it("gives an inactive chat's approval back to the host, and relays a decision", () => {
    acceptLocalCommandApprovalsForTests([approval("r1", "chat-a")]);
    const host = mount(createElement(LocalCommandApprovalHost));
    const chat = mount(createElement(LocalCommandChatApprovals, { chatId: scoped("chat-a"), active: false }));
    expect(chat.textContent).toBe(""); expect(host.textContent).toContain("echo r1");
    const deny = [...host.querySelectorAll("button")].find(button => button.textContent === "Deny")!;
    act(() => clickLater(deny));
    expect(state.decided).toEqual([["r1", "deny"]]);
  });

  describe("two that stand in the host at once", () => {
    let clock = 0;
    const yes = (id: string) => [...document.querySelectorAll("button")].find(button => button.textContent === "Yes" && button.closest("[data-local-command-card]")!.textContent!.includes(`echo ${id}`))!;
    const click = (target: Element, detail: number, clientY: number) => act(async () => {
      for (const type of ["pointerdown", "mousedown", "mouseup", "click"]) target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, detail: type === "pointerdown" ? 0 : detail, clientX: 900, clientY }));
    });
    const gone = (...left: string[]) => act(async () => acceptLocalCommandApprovalsForTests(left.map(id => approval(id, `chat-${id}`))));
    const decided = () => state.decided.map(([id, decision]) => `${id} ${decision}`);
    beforeEach(async () => {
      clock += 60_000;
      vi.spyOn(performance, "now").mockImplementation(() => clock);
      await gone("r1", "r2");
      mount(createElement(LocalCommandApprovalHost));
      clock += 5_000;
    });
    afterEach(() => { vi.restoreAllMocks(); });

    it("takes a double click for the one that was clicked", async () => {
      await click(yes("r2"), 1, 700);
      await gone("r1");
      clock += 120;
      await click(yes("r1"), 2, 700);
      expect(decided()).toEqual(["r2 yes"]);
      // The system can take its time between the two.
      clock += 700;
      await click(yes("r1"), 3, 700);
      expect(decided()).toEqual(["r2 yes"]);
      clock += 700;
      await click(yes("r1"), 1, 700);
      expect(decided()).toEqual(["r2 yes", "r1 yes"]);
    });

    it("takes two clicks at two places for both", async () => {
      await click(yes("r1"), 1, 400);
      clock += 200;
      await click(yes("r2"), 1, 700);
      expect(decided()).toEqual(["r1 yes", "r2 yes"]);
    });

    it("takes a held Enter for the one that had the focus first", async () => {
      const enter = (id: string, repeat: boolean) => act(async () => {
        if (yes(id).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, repeat }))) yes(id).click();
      });
      await enter("r2", false);
      await gone("r1");
      for (let i = 0; i < 12; i++) { clock += 40; await enter("r1", true); }
      expect(decided()).toEqual(["r2 yes"]);
      await act(async () => { window.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter" })); });
      clock += 40;
      await enter("r1", false);
      expect(decided()).toEqual(["r2 yes", "r1 yes"]);
    });
  });

  it("asks for a paired computer with nothing hidden in what it would run, and says when the answer couldn't be sent", async () => {
    const error = vi.spyOn(toast, "error").mockReturnValue("");
    const machine = { ...approval("r1", "chat-a"), macName: "build-box\u202e", machine: { platform: "linux" as const, shell: "posix" as const }, workspaceName: "another name", workspaceTitle: "another title",
      command: "ls\n\trm\u001b[2K \u202etxt", cwd: "/srv\u200f", description: "List\u0000", reason: "Why\u2066" };
    acceptLocalCommandApprovalsForTests([machine]);
    const host = mount(createElement(LocalCommandApprovalHost));
    expect(host.querySelector("pre")!.textContent).toBe("ls\n\trm\\u001b[2K \\u202etxt");
    for (const shown of ["Run this command on build-box?", "/srv\\u200f", "List\\u0000", "Why\\u2066", "Linux (POSIX shell)", "w-7 · Fix login"]) expect(host.textContent).toContain(shown);
    for (const hidden of ["another name", "another title", "example-repository", "\u0000", "\u001b", "\u200f", "\u202e", "\u2066"]) expect(host.textContent).not.toContain(hidden);
    state.fails = true;
    await act(async () => clickLater([...host.querySelectorAll("button")].find(button => button.textContent === "Yes")!));
    expect(error).toHaveBeenCalledExactlyOnceWith("Couldn’t send your decision to build-box.");
  });

  it("asks for another workspace under the name this app knows it by, with nothing hidden and no Yes always", () => {
    const request = { ...approval("r1", "chat-a"), macName: "w-9", target: { id: "33333333-3333-4333-8333-333333333333", title: "another title", asleep: true }, command: "ls \u202etxt", cwd: "/home/user/app" };
    acceptLocalCommandApprovalsForTests([request, { ...request, requestId: "r2", macName: "w-4\u202e", target: { id: "44444444-4444-4444-8444-444444444444", title: "Un\u2066known", asleep: false } }]);
    const host = mount(createElement(LocalCommandApprovalHost));
    for (const shown of ["Run this command in w-9 · Fix export?", "Run this command in w-4\\u202e · Un\\u2066known?", "ls \\u202etxt", "/home/user/app", "Asleep. It wakes for this."]) expect(host.textContent).toContain(shown);
    for (const hidden of ["another title", "\u202e", "\u2066", "Yes always"]) expect(host.textContent).not.toContain(hidden);
  });
});
