// @vitest-environment jsdom
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { RemoteChatAgent } from "@zeros/protocol/remote-chat-agent";

const toasts = vi.hoisted(() => ({ error: vi.fn(), info: vi.fn() }));
vi.mock("@/renderer/shared/ui/primitives/elements", async original => ({ ...await original<object>(), toast: toasts }));
import type { MessageFile } from "../../../../../shared/remote-attachment-contract";
import { useSessionsStore } from "../../agent/sessions-store";
import { DOCK_CHAT, openDock, TURN } from "./dock-fixtures";

const PLAN: MessageFile = { attachmentId: "44444444-4444-4444-8444-444444444441", name: "plan.png", mimeType: "image/png", size: 1 };
const AGENT: RemoteChatAgent = {
  commands: [{ name: "deploy", description: "Ship it" }, { name: "compact", description: "Shorten it" }],
  context: { used: 150_000, size: 200_000, autoCompactAt: null }, compact: { turnId: TURN }, compacting: false, compaction: null,
};
let dock: Awaited<ReturnType<typeof openDock>> | undefined;
afterEach(() => { dock?.close(); dock = undefined; vi.clearAllMocks(); });

/** A computer that takes files, whose agent has commands, and a box that holds a file from before. `there`: whether that computer still has it. */
async function open(text: string, there = true) {
  const happened: string[] = [], operations = ["chats.attach", "chats.detach", "chats.attachment", "chats.attachments", "AGENT_COMPACT", "chats.agent"].map(operation => ({ operation, revision: operation === "chats.agent" ? 2 : 1, state: "available" }));
  dock = await openDock({ queue: { turnId: TURN, choice: { modeId: "plan", modelId: "claude-opus" } }, commands: {
    operations: async () => ({ ok: true, result: { operations } }),
    prompts: async (_chat: unknown, action: { do: string }) => ({ ok: true, result: action.do === "draft" ? { text, files: [PLAN] } : { prompts: [], failed: [], deviceId: "me" } }),
    read: async (_host: string, operation: string) => operation === "chats.agent" ? { ok: true, result: AGENT }
      : operation !== "chats.attachment" ? { ok: false, reason: "not-available" }
      : there ? { ok: true, result: { attachmentId: PLAN.attachmentId, digest: "d".repeat(64), size: 1, offset: 0, encoding: "base64", base64: "eA==" } } : { ok: false, reason: "failed", error: { code: "attachment-missing", message: "" } },
    operate: async (_host: string, operation: string) => { happened.push(operation); return { ok: true, result: { chatId: "", turnId: TURN, started: true } }; },
    answer: async (...args: unknown[]) => { happened.push((args[2] as { decision: string }).decision); return { ok: true }; },
  } });
  dock.sent.mockImplementation(async (_chat, action) => { happened.push((action as { do: string }).do); });
  await vi.waitFor(async () => { await dock!.settle(); expect(dock!.parent.querySelector("[role=textbox] [data-attachment-pill]")?.textContent).toBe("plan.png"); });
  const asksForPlan = async () => {
    useSessionsStore.setState({ sessions: { [DOCK_CHAT]: { messages: [{ id: "1", kind: "tool", toolCallId: "p", toolKind: "switch_mode", title: "ExitPlanMode", status: "in_progress", createdAt: 1, rawInput: { plan: "# Add a line" } }] } } as never });
    await dock!.event({ kind: "permission", requestId: "88888888-8888-4888-8888-888888888888", resolverEpoch: 1, expiresAt: Date.now() + 60_000, title: "ExitPlanMode: # Add a line" });
  };
  const press = async (name: string) => { await dock!.press(name); await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); }); };
  return { ...dock, happened, asksForPlan, press };
}

it("refuses a plan that waits with a file and no words, and takes one along with Approve", async () => {
  for (const [name, decision] of [["Send message", "deny"], ["Approve with note", "allow"]] as const) {
    const { asksForPlan, press, happened, sent } = await open("");
    await asksForPlan();
    await press(name);
    expect(happened).toEqual([decision, "save"]);
    expect(sent).toHaveBeenLastCalledWith(DOCK_CHAT, expect.objectContaining({ do: "save", text: "", files: [PLAN] }));
    dock!.close(); dock = undefined;
  }
});

it("answers no plan while the file of what is written isn't there", async () => {
  const { asksForPlan, press, happened, parent } = await open("Like in the picture", false);
  await asksForPlan();
  await press("Send message");
  await press("Approve with note");
  expect(happened).toEqual([]);
  expect([toasts.error.mock.calls.length, parent.querySelectorAll("[data-attachment-pill]").length]).toEqual([2, 1]);
});

it("sends /compact as it is written when a file stands beside it", async () => {
  const { press, happened, sent } = await open("/compact");
  await press("Send message");
  expect(happened).toEqual(["save"]);
  expect(sent).toHaveBeenLastCalledWith(DOCK_CHAT, expect.objectContaining({ text: "/compact", files: [PLAN] }));
});

it("lists the agent's commands with / also beside a file", async () => {
  const { type } = await open("");
  await type(" /");
  expect([...document.querySelectorAll("[role=option]")].map(row => row.textContent ?? "").join()).toContain("/deploy");
});
