// @vitest-environment jsdom
// What an agent on another computer asks, in the real message box of its chat, down to what goes back to that computer.
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { button, card, click, focusBox, key, later, placeholder, startClock } from "./a-chat";

const s = vi.hoisted(() => ({ info: vi.fn(), error: vi.fn() }));
vi.mock("../../../../../shared/ui/primitives/elements/toast", async original => ({ ...await original<object>(), toast: Object.assign(vi.fn(), { info: s.info, error: s.error }) }));
vi.mock("../../../../settings/internal-features", async original => ({ ...await original<object>(), useInternalFeatureActive: () => true }));
vi.mock("../../../composer-editor/suggestion-popup", () => ({ ComposerSuggestionPopup: () => null }));

import { openDock, TURN } from "../../../../remote-hosts/__tests__/dock-fixtures";

type Dock = Awaited<ReturnType<typeof openDock>>;
const answer = vi.fn(async (..._: unknown[]): Promise<{ ok: boolean; reason?: string }> => ({ ok: true }));
const open: Dock[] = [];
const id = (name: string) => `aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa${name}`;
const permission = (requestId: string, more: object = {}) => ({ kind: "permission", requestId: id(requestId), resolverEpoch: 1, expiresAt: Date.now() + 60_000, title: `Run command: echo ${requestId}\nIn: ./web`, ...more });
async function dockWith(asks: object[], queue = {}) {
  const dock = await openDock({ commands: { answer }, queue: { can: ["steer"], ...queue } });
  open.push(dock);
  for (const ask of asks) await dock.event(ask);
  later(1_000);
  return { ...dock, pane: dock.parent, over: (requestId: string) => dock.event({ kind: "resolved", requestId, resolverEpoch: 1, resolution: "allowed" }) };
}
const as = (dock: { pane: HTMLElement }) => dock as never as Parameters<typeof click>[0];
const given = () => (answer.mock.calls as unknown as [string, { requestId: string }, object][]).map(([, { requestId }, response]) => [requestId.slice(-2), response]);

beforeEach(() => { startClock(); answer.mockReset().mockResolvedValue({ ok: true }); });
afterEach(() => { for (const dock of open.splice(0)) dock.close(); vi.restoreAllMocks(); });

describe("a permission of another computer", () => {
  it("asks with this Mac's words, and means No with Enter", async () => {
    const dock = await dockWith([permission("1a")]);
    expect(card(as(dock))!.textContent).toBe("Run this command?echo 1ain webApprove onceNo↵");
    expect(placeholder(as(dock))).toBe("Tell Claude what to do instead");
    await key("Enter", { metaKey: true });
    expect(given()).toEqual([]);
    await key("Enter");
    expect(given()).toEqual([["1a", { decision: "deny" }]]);
  });

  it("gives back the answer that was pressed, by that computer's own name for it", async () => {
    const options = [{ optionId: "once", name: "Yes", kind: "allow_once" }, { optionId: "chat", name: "Allow for this chat", kind: "allow_always" }, { optionId: "no", name: "No", kind: "reject_once" }];
    const dock = await dockWith([permission("2a", { options })]);
    await click(as(dock), "Allow for this chat");
    expect(given()).toEqual([["2a", { optionId: "chat" }]]);
    expect(card(as(dock))).toBeNull();
  });

  it("holds every answer while one is on its way, and never lets the press for the first answer the second", async () => {
    let settle = (_: { ok: boolean }) => {};
    answer.mockReturnValueOnce(new Promise(resolve => { settle = resolve; }));
    const dock = await dockWith([permission("3a"), permission("3b")]);
    expect(card(as(dock))!.textContent).toContain("1 of 2");
    await click(as(dock), "Approve once", 1);
    expect([...card(as(dock))!.querySelectorAll("button:disabled")]).toHaveLength(2);
    await act(async () => settle({ ok: true }));
    later(120);
    await click(as(dock), "Approve once", 2);
    expect(given()).toEqual([["3a", { decision: "allow" }]]);
    later(1_000);
    await click(as(dock), "Approve once");
    expect(given()).toEqual([["3a", { decision: "allow" }], ["3b", { decision: "allow" }]]);
  });

  it("says a text with the No as its own message, once the No counted, and at once where the agent takes one", async () => {
    answer.mockResolvedValueOnce({ ok: false, reason: "lost" });
    const dock = await dockWith([permission("4a")], { turnId: TURN });
    await focusBox({ box: { editor: (dock.pane.querySelector("[role=textbox]") as never as { editor: never }).editor } } as never);
    await dock.type("Use the other folder");
    await key("Enter");
    expect([dock.box(), dock.sent.mock.calls, card(as(dock))!.textContent]).toEqual(["Use the other folder", [], expect.stringContaining("Not confirmed, try again")]);
    later(1_000);
    await key("Enter");
    await dock.settle();
    expect([given().length, dock.box(), dock.sent.mock.calls.map(([, did]) => { const { do: what, text } = did as { do: string; text: string }; return [what, text]; })]).toEqual([2, "", [["save", "Use the other folder"]]]);
  });

  it("puts a draft aside while it asks, and never sends it with an answer", async () => {
    const dock = await dockWith([]);
    await dock.type("The next message");
    (document.activeElement as HTMLElement | null)?.blur();
    await dock.event(permission("5a"));
    later(1_000);
    expect([dock.box(), placeholder(as(dock))]).toEqual(["", "Tell Claude what to do instead. Your message comes back after that."]);
    await key("Enter");
    expect([given(), dock.sent.mock.calls, dock.box()]).toEqual([[["5a", { decision: "deny" }]], [], "The next message"]);
  });

  it("can't be answered while that computer is away", async () => {
    const dock = await dockWith([permission("6a")]);
    await dock.connection(false, true);
    later(1_000);
    expect(placeholder(as(dock))).toBe("Offline");
    await click(as(dock), "Approve once");
    await key("Enter");
    expect(given()).toEqual([]);
  });

  it("goes when somebody else answered, and says so", async () => {
    answer.mockResolvedValueOnce({ ok: false, reason: "expired" });
    const dock = await dockWith([permission("7a")]);
    await click(as(dock), "Approve once");
    expect([card(as(dock)), s.info.mock.calls.length]).toEqual([null, 1]);
  });

  it("says what a pull request holds from what is signed, with what is left out", async () => {
    const publish = { project: "acme/ledger-web", pullRequest: { head: "fix", base: "main", body: "Both dates are read in one zone.", draft: true, title: "Use one time zone" }, files: { committed: 3, added: { count: 0, names: [] }, leftOut: { count: 2, names: [".env.local", "keys.txt"] } } };
    const dock = await dockWith([permission("8a", { title: "Open pull request", publish })]);
    expect(card(as(dock))!.textContent).toBe("Open this pull request?Use one time zoneBoth dates are read in one zone.Draft · 3 files · into main · 2 left outDetailsApprove onceNo↵");
    answer.mockResolvedValueOnce({ ok: false, reason: "pull-request-failed" });
    await click(as(dock), "Approve once");
    expect(button(as(dock), "Approve once").disabled).toBe(false);
  });
});
