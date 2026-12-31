// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import type { RemoteChatAgent } from "@zeros/protocol/remote-chat-agent";

const toasts = vi.hoisted(() => ({ error: vi.fn(), info: vi.fn() }));
vi.mock("@/renderer/shared/ui/primitives/elements", async original => ({ ...await original<object>(), toast: toasts }));
import { forgetSources, sourceOf } from "../remote-file-sources";
import { DOCK_CHAT, openDock, TURN } from "./dock-fixtures";

type Dock = Awaited<ReturnType<typeof openDock>>;
let dock: Dock | undefined;
afterEach(() => { dock?.close(); dock = undefined; vi.clearAllMocks(); });

const SAID: RemoteChatAgent = {
  commands: [{ name: "deploy", description: "Ship it", hint: "[place]" }, { name: "house-style", description: "How we write", kind: "skill" }, { name: "mcp", description: "Manage servers" }, { name: "clear", description: "Start over" }, { name: "compact", description: "Shorten it" }],
  context: { used: 150_000, size: 200_000, autoCompactAt: null }, compact: { turnId: TURN }, compacting: false, compaction: null,
};
/** A computer that says this of the chat's agent. Null: one from before it could. */
async function open(said: RemoteChatAgent | null, agentId = "claude") {
  let now = said, refusal = "not-available";
  const operate = vi.fn(async (_host: string, _operation: string, _to: unknown, _params: unknown): Promise<object> => { now = { ...now!, compact: null, compacting: true, compaction: "running" }; return { ok: true, result: { chatId: "", turnId: TURN, started: true } }; });
  dock = await openDock({ agentId, commands: {
    operate,
    operations: async () => ({ ok: true, result: { operations: now ? [{ operation: "chats.agent", revision: now.compaction === undefined ? 1 : 2, state: "available" }, { operation: "AGENT_COMPACT", revision: 1, state: "available" }] : [] } }),
    read: async (_host: string, operation: string) => operation === "chats.agent" && refusal === "not-available" && now ? { ok: true, result: now } : { ok: false, reason: refusal },
  } });
  await dock.settle();
  return { ...dock, operate, say: async (next: RemoteChatAgent | string) => { if (typeof next === "string") refusal = next; else { now = next; refusal = "not-available"; } await dock!.event({ kind: "done", stopReason: "end_turn" }); } };
}
const listed = () => [...document.querySelectorAll("[role=option]")].map(row => row.textContent ?? "");
const ring = () => document.querySelector("[aria-label^='Context ·']")?.getAttribute("aria-label");

it("offers with / what the chat's agent there takes, and nothing that only this Mac could do", async () => {
  const { type, box, press } = await open(SAID);
  await type("/");
  const names = listed().join("\n");
  for (const name of ["/deploy", "/house-style", "/compact", "/init"]) expect(names).toContain(name);
  // Zeros' own actions on this Mac, and a skill that this computer never named.
  for (const name of ["/mcp", "/clear", "/add-dir", "/agents", "/restart", "/visualize"]) expect(names).not.toContain(name);
  expect(names).toContain("Ship it");
  await type("depl");
  expect(listed()).toHaveLength(1);
  (document.querySelector("[role=option]") as HTMLElement).dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
  (document.querySelector("[role=option]") as HTMLElement | null)?.click();
  await dock!.settle();
  await type("staging");
  expect(box()).toBe("/deploy staging");
  await press("Send message");
  expect(dock!.sent).toHaveBeenCalledExactlyOnceWith(DOCK_CHAT, expect.objectContaining({ do: "save", text: "/deploy staging" }));
});

it("leaves @ and # as typed when the computer cannot list files", async () => {
  const { type, box } = await open(SAID);
  await type("@");
  expect([listed(), document.querySelector("[data-composer-suggestions]")]).toEqual([[], null]);
  await type("src #");
  expect([listed(), box()]).toEqual([[], "@src #"]);
});

it("shows how full the context there is, and again after each turn", async () => {
  const { say } = await open(SAID);
  expect(ring()).toBe("Context · 75% used");
  await dock!.press("Context · 75% used");
  expect(document.body.textContent).toContain("150k / 200k");
  await say({ ...SAID, context: { used: 20_000, size: 200_000, autoCompactAt: null } });
  expect(ring()).toBe("Context · 10% used");
  // An answer that got lost changes nothing, and somebody who may not run agents there any more isn't told.
  await say("uncertain");
  expect(ring()).toBe("Context · 10% used");
  await say("capability-not-granted");
  expect(ring()).toBeUndefined();
});

it("compacts there by its button and by /compact, which is no message", async () => {
  const { press, type, box, operate, sent, say, named } = await open(SAID);
  await press("Context · 75% used");
  await press("Compact now");
  expect(operate).toHaveBeenCalledExactlyOnceWith(expect.any(String), "AGENT_COMPACT", expect.anything(), { chatId: DOCK_CHAT.split(":").at(-1), turnId: TURN });
  // It only began.
  expect(named("Compact now")!.disabled).toBe(true);
  await type("/compact");
  await press("Send message");
  expect([operate.mock.calls.length, sent.mock.calls.length, box(), toasts.info.mock.calls]).toEqual([1, 0, "/compact", [["Nothing to compact right now."]]]);
  await say(SAID);
  await press("Send message");
  expect([operate.mock.calls.length, sent.mock.calls.length, box()]).toEqual([2, 0, ""]);
});

it("offers it only where the computer says how long it takes, and for an agent that can", async () => {
  const { compaction: _, ...before } = SAID, older = await open(before);
  await older.press("Context · 75% used");
  expect(document.body.textContent).not.toContain("Compact now");
  await older.type("/compact");
  await older.press("Send message");
  // As before: Claude there takes it as a message.
  expect([older.operate.mock.calls.length, older.sent.mock.calls.length]).toEqual([0, 1]);
  older.close(); dock = undefined;
  const { press } = await open(SAID, "opencode");
  await press("Context · 75% used");
  expect(document.body.textContent).not.toContain("Compact now");
});

it("has no ring with a computer from before, and offers what every such agent takes as text", async () => {
  const { type } = await open(null);
  expect(document.querySelector("[aria-label*='ontext']")).toBeNull();
  await type("/");
  expect(listed().join("\n")).toContain("/init");
  expect(listed().join("\n")).not.toContain("/restart");
});

it("offers the chat's skills but no compact action in a queued edit", async () => {
  const { queue, draw, press, type } = await open(SAID);
  queue({ messages: [{ operationId: TURN, text: "Update", state: "unsent", cut: false, sender: null }] });
  await draw();
  await press("Edit");
  await type(" /");
  expect(listed().join()).toContain("/house-style");
  expect(listed().join()).not.toContain("/compact");
});

it("puts an earlier start's draft in front of what is typed before its file was looked up, and knows then what that was made from", async () => {
  forgetSources();
  const file = { attachmentId: "66666666-6666-4666-8666-000000000001", name: "issue.md", mimeType: "text/markdown", size: 3 }, source = { key: "issue:ZER-1", label: "ZER-1" };
  let found!: () => void;
  const wait = new Promise<void>(resolve => { found = resolve; });
  dock = await openDock({ commands: {
    prompts: async (_chat: unknown, action: { do: string }) => ({ ok: true, result: action.do === "draft" ? { text: "Earlier words", files: [file] } : { prompts: [], failed: [], deviceId: "me" } }),
    files: async (_place: unknown, action: { do: string }) => { if (action.do === "have") await wait; return { ok: true, result: { here: true, source } }; },
  } });
  await dock.type("Hi");
  expect(dock.box()).toBe("Hi");
  found();
  await dock.settle();
  await dock.settle();
  expect(dock.box()).toMatch(/^Earlier words[^]*Hi$/);
  expect(dock.bridge.queues.drafts.get(DOCK_CHAT)).toEqual({ text: expect.stringMatching(/^Earlier words\s+Hi$/), files: [file] });
  expect([sourceOf(file.attachmentId), dock.parent.querySelector("[data-attachment-pill]")?.textContent]).toEqual([source, "ZER-1"]);
});
