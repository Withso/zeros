// @vitest-environment jsdom
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { Editor } from "@tiptap/react";
import { agentHandoverOver } from "@zeros/protocol/agent-handover-result";
import type { MessageFile } from "../../../../../shared/remote-attachment-contract";
import type { RemoteQueuedMessage, RemoteQueueView } from "../../../platform/bridge/remote-chat-queues";
import { RemoteRefusedError } from "../../../platform/bridge/remote-unavailable";

const toasts = vi.hoisted(() => ({ error: vi.fn(), info: vi.fn() }));
vi.mock("@/renderer/shared/ui/primitives/elements", async original => ({ ...await original<object>(), toast: toasts }));
vi.mock("../../../platform/team-sharing-state", async original => ({ ...await original<object>(), useMyUserId: () => "acct_me" }));
import { DOCK_CHAT, openDock, TURN } from "./dock-fixtures";

let dock: Awaited<ReturnType<typeof openDock>> | undefined;
afterEach(() => { dock?.close(); dock = undefined; vi.clearAllMocks(); });

const from = (accountId: string) => ({ accountId, controllerId: "other", operationId: "", name: "Laptop" });
const waits = (operationId: string, text: string, change: Partial<RemoteQueuedMessage> = {}): RemoteQueuedMessage => ({ operationId, text, cut: false, state: "waiting", sender: null, ...change });
const ID = { mine: "11111111-1111-4111-8111-111111111111", laptop: "22222222-2222-4222-8222-222222222222", next: "33333333-3333-4333-8333-333333333333" };
const PLAN: MessageFile = { attachmentId: "44444444-4444-4444-8444-444444444441", name: "plan.png", mimeType: "image/png", size: 1 }, NOTES: MessageFile = { ...PLAN, attachmentId: "44444444-4444-4444-8444-444444444442", name: "notes.md", mimeType: "text/markdown" };
const elsewhere = { ask: true as const, sender: from("acct_me") as never };
/** A computer where these wait. `whole`: all of one, as it answers. `held`: what it says to a hold. */
async function open(messages: RemoteQueuedMessage[], change: Partial<RemoteQueueView> = {}) {
  const there = { whole: "" as string | null, held: true as boolean | string, files: undefined as MessageFile[] | null | undefined }, holds: [string, boolean][] = [];
  dock = await openDock({ queue: { messages, turnId: TURN, can: ["change", "steer"], ...change }, commands: {
    operations: async () => ({ ok: true, result: { operations: [["chats.queue", 5], ["AGENT_UNQUEUE", 2], ...["chats.attach", "chats.detach", "chats.attachment", "chats.attachments"].map(name => [name, 1])].map(([operation, revision]) => ({ operation, revision, state: "available" })) } }),
    operate: async (_host: string, operation: string, _to: unknown, { operationId, hold }: { operationId: string; hold: boolean }) => {
      if (operation !== "AGENT_UNQUEUE") return { ok: false, reason: "not-available" };
      holds.push([operationId, hold]);
      return typeof there.held === "string" ? { ok: false, reason: "failed", error: { code: there.held, message: "" } } : { ok: true, result: { removed: false, held: hold && there.held } };
    },
    read: async (_host: string, operation: string, _to: unknown, { whole, operationIds, attachmentId }: { whole?: string; operationIds?: string[]; attachmentId?: string }) => operation === "chats.attachment"
      ? { ok: true, result: { attachmentId, digest: "d".repeat(64), size: 1, offset: 0, encoding: "base64", base64: "eA==" } }
      : operation === "chats.attachments" && there.files !== null ? { ok: true, result: { messages: there.files ? [{ operationId: operationIds![0], files: there.files }] : [] } } : operation === "chats.queue" && whole
      ? { ok: true, result: { chatId: DOCK_CHAT.split(":").at(-1), paused: null, waiting: [], whole: there.whole === null ? null : { operationId: whole, text: there.whole } } } : { ok: false, reason: "not-available" },
  } });
  const { parent } = dock, away = vi.spyOn(dock.bridge.attachments, "remove").mockImplementation(() => {});
  /** What a row offers besides Copy. */
  const offers = (id: string) => [...parent.querySelectorAll(`[data-queued-id="${id}"] button`)].map(button => button.getAttribute("aria-label")).filter(name => name !== "Copy").join();
  const press = async (id: string, name: string) => { await act(async () => { (parent.querySelector(`[data-queued-id="${id}"] button[aria-label="${name}"]`) as HTMLButtonElement).click(); }); await dock!.settle(); await dock!.settle(); };
  const escape = async () => { await act(async () => { parent.querySelector("[role=textbox]")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); }); await dock!.settle(); };
  const pills = () => [...parent.querySelectorAll("[data-composer-editor] [data-attachment-pill], [role=textbox] [data-attachment-pill]")].map(pill => pill.textContent);
  return { ...dock, there, holds, away, pills, offers, press, escape, send: dock.press };
}

it("offers what the computer can do with a waiting message, and to whom it belongs", async () => {
  const over = agentHandoverOver([{ sessionId: "88888888-8888-4888-8888-888888888888", ended: "completed" }]);
  const rows = [waits("mine", "Add tests"), waits("laptop", "From my laptop", elsewhere), waits("hers", "Not mine", { ask: true, sender: from("acct_her") as never }), waits("over", over), waits("held", "Held", { state: "unsent", held: "pairing-changed" }), waits("here", "Still here", { state: "unsent" })];
  const { offers, queue, draw } = await open(rows);
  expect(rows.map(row => offers(row.operationId))).toEqual(["Edit,Delete,Send now", "Edit,Delete,Send now", "", "Delete", "Delete", "Edit,Delete"]);
  // Nothing runs that could take it.
  queue({ turnId: null }); await draw();
  expect(offers("mine")).toBe("Edit,Delete");
  // A computer from before.
  queue({ turnId: TURN, can: undefined }); await draw();
  expect([offers("mine"), offers("here")]).toEqual(["Delete", "Edit,Delete"]);
});

it("has its computer keep a message back before it stands in the box, and asks for all of what only that computer has", async () => {
  const { press, send, box, type, sent, there, holds } = await open([waits(ID.mine, "Add tests"), waits(ID.laptop, "From my lap", { ...elsewhere, cut: true })]);
  await type("My draft");
  await press(ID.mine, "Edit");
  expect([box(), holds]).toEqual(["Add tests", [[ID.mine, true]]]);
  await type(" first");
  await send("Save message");
  expect(sent).toHaveBeenLastCalledWith(DOCK_CHAT, { do: "change", operationId: ID.mine, text: "Add tests first" });
  // The new one took its place, so there is nothing to let go of.
  expect([box(), holds.length]).toEqual(["My draft", 1]);
  there.whole = "From my laptop, all of it";
  await press(ID.laptop, "Edit");
  expect(box()).toBe("From my laptop, all of it");
  await send("Save message");
  expect(sent).toHaveBeenLastCalledWith(DOCK_CHAT, { do: "change", operationId: ID.laptop, text: "From my laptop, all of it" });
});

it("changes a message with its files, and says which are left, also of one that was sent from another device", async () => {
  const { press, send, type, pills, sent, there, holds, away, parent } = await open([waits(ID.mine, "Look", { files: [PLAN, NOTES] }), waits(ID.laptop, "From my lap", { ...elsewhere, cut: true })]);
  await press(ID.mine, "Edit");
  expect(pills()).toEqual(["plan.png", "notes.md"]);
  await type(" first");
  await send("Save message");
  expect(sent).toHaveBeenLastCalledWith(DOCK_CHAT, { do: "change", operationId: ID.mine, text: expect.stringMatching(/Look first$/), files: [PLAN, NOTES] });
  expect(away).not.toHaveBeenCalled();
  // Only its computer knows that one's files. Without an answer it isn't changed, as they would be lost.
  there.whole = "From my laptop"; there.files = null;
  await press(ID.laptop, "Edit");
  expect([pills(), holds.slice(-2), toasts.error.mock.calls.length]).toEqual([[], [[ID.laptop, true], [ID.laptop, false]], 1]);
  there.files = [PLAN];
  await press(ID.laptop, "Edit");
  expect(pills()).toEqual(["plan.png"]);
  const { editor } = parent.querySelector("[role=textbox]") as unknown as { editor: Editor };
  await act(async () => { editor.commands.setContent("Only words"); });
  // As long as it waits there with that file, it keeps it.
  expect(away).not.toHaveBeenCalled();
  await send("Save message");
  expect(sent).toHaveBeenLastCalledWith(DOCK_CHAT, { do: "change", operationId: ID.laptop, text: "Only words", files: [] });
  expect(away.mock.calls.map(([, id]) => id)).toEqual([PLAN.attachmentId]);
});

it("lets go of it when somebody leaves it as it was", async () => {
  const { press, box, type, escape, holds, sent } = await open([waits(ID.mine, "Add tests")]);
  await type("My draft");
  await press(ID.mine, "Edit");
  await escape();
  expect([box(), holds, sent.mock.calls]).toEqual(["My draft", [[ID.mine, true], [ID.mine, false]], []]);
});

it("says why it can't be changed before anybody has written a word, and leaves the box as it is", async () => {
  const { press, box, type, there, holds, sent, offers } = await open([waits(ID.laptop, "Do this", elsewhere)]);
  await type("My draft");
  there.held = "turn-not-owned";
  await press(ID.laptop, "Edit");
  expect([box(), toasts.info.mock.calls, offers(ID.laptop)]).toEqual(["My draft", [["An agent wrote this, so it can only be removed."]], "Edit,Delete,Send now"]);
  there.held = false;
  await press(ID.laptop, "Edit");
  expect([box(), toasts.error.mock.calls]).toEqual(["My draft", [["That message was already sent."]]]);
  // Kept back, and then it couldn't be read.
  there.held = true; there.whole = null;
  await press(ID.laptop, "Edit");
  expect([box(), toasts.error.mock.calls.length, holds.at(-1), sent.mock.calls]).toEqual(["My draft", 2, [ID.laptop, false], []]);
});

it("keeps the other words in the box when the computer didn't take them", async () => {
  const { press, send, box, type, sent } = await open([waits("mine", "Add tests")]);
  await press("mine", "Edit");
  await type(" first");
  sent.mockRejectedValueOnce(new RemoteRefusedError("not-connected"));
  await send("Save message");
  expect([box(), toasts.error.mock.calls]).toEqual(["Add tests first", [["Connect to that computer first."]]]);
});

it("gives a message to the turn that runs, also one that was changed just before", async () => {
  const { press, sent, type, queue, draw } = await open([waits("mine", "Add tests"), waits("next", "Then this")]);
  await press("next", "Send now");
  expect(sent).toHaveBeenCalledExactlyOnceWith(DOCK_CHAT, { do: "steer", operationId: "next", turnId: TURN });
  await press("mine", "Edit");
  await type(" first");
  sent.mockImplementation(async (_chat, action) => { if ((action as { do: string }).do === "change") queue({ messages: [waits("new", "Add tests first", { replaces: "mine" }), waits("next", "Then this")] }); });
  await press("mine", "Send now");
  expect(sent.mock.calls.slice(1).map(([, action]) => action)).toEqual([{ do: "change", operationId: "mine", text: "Add tests first" }, { do: "steer", operationId: "new", turnId: TURN }]);
  await draw();
  sent.mockRejectedValueOnce(new RemoteRefusedError("turn-ended"));
  await press("next", "Send now");
  sent.mockRejectedValueOnce(new RemoteRefusedError("turn-not-owned"));
  await press("next", "Send now");
  expect(toasts.error.mock.calls).toEqual([["The agent can’t take it now. It stays in line."], ["An agent wrote this, so it can only be removed."]]);
});

it("says that a message is on its way into the turn, offers no second send, and lets the turn be stopped", async () => {
  const { parent, offers, press, sent, queue, draw } = await open([waits("next", "Then this", { joins: true }), waits("mine", "Add tests")]);
  expect(parent.textContent).toContain("The agent reads it after this step.");
  expect([offers("next"), offers("mine")]).toEqual(["Sending…", "Edit,Delete,Send now"]);
  await press("next", "Sending…");
  expect(sent).not.toHaveBeenCalled();
  expect(parent.querySelector('button[aria-label^="Stop"]')).not.toBeNull();
  // The turn was stopped before the agent got to it.
  queue({ messages: [waits("next", "Then this"), waits("mine", "Add tests")], turnId: null }); await draw();
  expect(parent.textContent).not.toContain("The agent reads it after this step.");
  expect(offers("next")).toBe("Edit,Delete");
});

it.each(["waiting", "unsent"] as const)("keeps what somebody wrote when the message goes out while it is being changed: %s", async state => {
  const { press, type, box, queue, draw } = await open([waits(ID.mine, "Delete the old tests", { state })]);
  await type("My draft");
  await press(ID.mine, "Edit");
  await type(". No, only rename them");
  // The turn ends, and the computer begins what waited there.
  queue({ messages: [] }); await draw(); await dock!.settle();
  expect(box()).toBe("Delete the old tests. No, only rename them\nMy draft");
  expect([dock!.bridge.queues.drafts.get(DOCK_CHAT)?.text, toasts.info.mock.calls]).toEqual([box(), [["That message was already sent.", { description: "Your changes are still in the box." }]]]);
});

it("gives only the draft back when nothing was changed yet, and says once that the answer came too late", async () => {
  const { press, type, box, queue, draw, send, sent } = await open([waits(ID.mine, "Delete the old tests"), waits(ID.next, "Then this")]);
  await type("My draft");
  await press(ID.mine, "Edit");
  queue({ messages: [waits(ID.next, "Then this")] }); await draw(); await dock!.settle();
  expect([box(), toasts.info.mock.calls]).toEqual(["My draft", [["That message was already sent.", undefined]]]);
  await press(ID.next, "Edit");
  await type(", please");
  sent.mockImplementationOnce(async () => { queue({ messages: [] }); await draw(); throw new RemoteRefusedError("superseded"); });
  await send("Save message");
  expect([box(), toasts.info.mock.calls.length, toasts.error.mock.calls]).toEqual(["Then this, please\nMy draft", 2, []]);
});
