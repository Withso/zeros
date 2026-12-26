// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const toasts = vi.hoisted(() => ({ error: vi.fn(), info: vi.fn() }));
vi.mock("@/renderer/shared/ui/primitives/elements", async original => ({ ...await original<object>(), toast: toasts }));
import { useWorkspaceStore } from "../../../state/workspace-store";
import { useSessionsStore } from "../../agent/sessions-store";
import { DOCK_CHAT, openDock, TURN } from "./dock-fixtures";

const answer = vi.fn(async (..._args: unknown[]): Promise<{ ok: boolean; reason?: string }> => ({ ok: true }));
let dock: Awaited<ReturnType<typeof openDock>>, happened: string[];
const asksForPlan = () => dock.event({ kind: "permission", requestId: "88888888-8888-4888-8888-888888888888", resolverEpoch: 1, expiresAt: Date.now() + 60_000, title: "ExitPlanMode: # Add a line" });

beforeEach(async () => {
  happened = [];
  useSessionsStore.setState({ sessions: { [DOCK_CHAT]: { messages: [{ id: "1", kind: "tool", toolCallId: "p", toolKind: "switch_mode", title: "ExitPlanMode", status: "in_progress", createdAt: 1, rawInput: { plan: "# Add a line" } }] } } as never });
  dock = await openDock({ queue: { turnId: TURN, choice: { modeId: "plan", modelId: "claude-opus" } },
    commands: { answer: async (...args: unknown[]) => { happened.push((args[2] as { decision: string }).decision); return answer(...args); } } });
  dock.sent.mockImplementation(async (_chat, action) => { happened.push((action as { do: string }).do); });
});
afterEach(() => { dock.close(); answer.mockReset().mockResolvedValue({ ok: true }); vi.clearAllMocks(); });

it("stops the turn by its shortcut, and not while a plan waits, as its button", async () => {
  const stop = vi.spyOn(dock.bridge.queues, "stop").mockResolvedValue(undefined as never);
  useWorkspaceStore.setState({ activePage: "workspace", activeChatId: DOCK_CHAT } as never);
  const key = () => act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", metaKey: true, shiftKey: true, bubbles: true, cancelable: true })); });
  await key();
  expect(stop).toHaveBeenCalledOnce();
  await asksForPlan();
  await key();
  expect(stop).toHaveBeenCalledOnce();
});

it("refuses the plan that waits with what is written instead, and then sends it to be planned again", async () => {
  expect(dock.named("Stop agent")).toBeDefined();
  await asksForPlan();
  // As on this Mac: the turn waits for the person, so there is a message to send and no turn to stop.
  expect(dock.named("Stop agent")).toBeUndefined();
  await dock.type("Two lines, please");
  await dock.press("Send message");
  expect(happened).toEqual(["deny", "save"]);
  expect(dock.sent).toHaveBeenCalledExactlyOnceWith(DOCK_CHAT, expect.objectContaining({ do: "save", text: "Two lines, please", modeId: "plan", modelId: "claude-opus" }));
  expect(dock.box()).toBe("");
});

it("takes what is written along with Approve, in the mode that the chat goes back to", async () => {
  await asksForPlan();
  expect(dock.named("Approve")).toBeDefined();
  await dock.type("Then run the tests");
  await dock.press("Approve with note");
  expect(happened).toEqual(["allow", "save"]);
  // Its computer knows that mode by then, and this window may still show Plan.
  expect(dock.sent.mock.calls[0]![1]).toEqual({ do: "save", operationId: expect.any(String), text: "Then run the tests", modelId: "claude-opus" });
  expect(dock.box()).toBe("");
});

it("approves alone while nothing is written", async () => {
  await asksForPlan();
  await dock.press("Approve");
  expect(happened).toEqual(["allow"]);
});

it.each([
  ["Send message", { ok: false, reason: "expired" }], ["Approve with note", { ok: false, reason: "expired" }], ["Send message", { ok: false, reason: "host-operation-failed" }], ["Approve with note", null],
])("keeps what is written and sends nothing where the answer didn't count: %s, %o", async (name, result) => {
  answer.mockImplementation(async () => { if (!result) throw new Error("gone"); return result; });
  await asksForPlan();
  await dock.type("Two lines, please");
  await dock.press(name);
  expect(happened).toEqual([name === "Send message" ? "deny" : "allow"]);
  expect(dock.box()).toBe("Two lines, please");
});

it("answers nothing while what is written is too long to be sent", async () => {
  await asksForPlan();
  await dock.type("x".repeat(120_000));
  await dock.press("Send message");
  await dock.press("Approve with note");
  expect([happened, toasts.error.mock.calls.length]).toEqual([[], 2]);
});

it("leaves a waiting message that is being changed out of Approve", async () => {
  dock.queue({ messages: [{ operationId: "op-1", text: "Write the tests first", cut: false, state: "unsent", sender: null }] });
  await asksForPlan();
  await dock.press("Edit");
  expect(dock.box()).toBe("Write the tests first");
  await dock.press("Approve");
  expect([happened, dock.box()]).toEqual([["allow"], "Write the tests first"]);
});
