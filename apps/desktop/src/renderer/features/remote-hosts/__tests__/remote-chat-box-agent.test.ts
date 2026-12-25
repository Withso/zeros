// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import type { RemoteChatAgent } from "@zeros/protocol/remote-chat-agent";

const toasts = vi.hoisted(() => ({ error: vi.fn(), info: vi.fn() }));
vi.mock("@/renderer/shared/ui/primitives/elements", async original => ({ ...await original<object>(), toast: toasts }));
import { DOCK_CHAT, openDock, TURN } from "./dock-fixtures";

type Dock = Awaited<ReturnType<typeof openDock>>;
let dock: Dock | undefined;
afterEach(() => { dock?.close(); dock = undefined; vi.clearAllMocks(); });

const SAID: RemoteChatAgent = {
  commands: [{ name: "deploy", description: "Ship it", hint: "[place]" }, { name: "house-style", description: "How we write", kind: "skill" }, { name: "mcp", description: "Manage servers" }, { name: "clear", description: "Start over" }, { name: "compact", description: "Shorten it" }],
  context: { used: 150_000, size: 200_000, autoCompactAt: null }, compact: { turnId: TURN }, compacting: false,
};
/** A computer that says this of the chat's agent. Null: one from before it could. */
async function open(said: RemoteChatAgent | null, agentId = "claude") {
  let now = said, refusal = "not-available";
  dock = await openDock({ agentId, commands: {
    open: async () => ({ ok: true, result: { scope: { placement: "remote", accountId: "acct_me", owner: "personal", ownerId: "acct_me", projectId: "web", repositoryId: "web", workspaceId: "44444444-4444-4444-8444-444444444444", chatId: "44444444-4444-4444-8444-444444444444",
      hostId: "33333333-3333-4333-8333-333333333333", profileId: "99999999-9999-4999-8999-999999999999", deviceId: "88888888-8888-4888-8888-888888888888", grantEpoch: 1, pairingId: "alias", bindingGeneration: 1, accessRevision: "grant-1" } } }),
    operations: async () => ({ ok: true, result: { operations: now ? [{ operation: "chats.agent", revision: 1, state: "available" }] : [] } }),
    read: async (_host: string, operation: string) => operation === "chats.agent" && refusal === "not-available" && now ? { ok: true, result: now } : { ok: false, reason: refusal },
  } });
  await dock.settle();
  return { ...dock, say: async (next: RemoteChatAgent | string) => { if (typeof next === "string") refusal = next; else { now = next; refusal = "not-available"; } await dock!.event({ kind: "done", stopReason: "end_turn" }); } };
}
const listed = () => [...document.querySelectorAll("[role=option]")].map(row => row.textContent ?? "");
const ring = () => document.querySelector("[aria-label^='Context ·']")?.getAttribute("aria-label");

it("offers with / what the chat's agent there takes, and nothing that only this Mac could do", async () => {
  const { type, box, press } = await open(SAID);
  await type("/");
  const names = listed().join("\n");
  for (const name of ["/deploy", "/house-style", "/init"]) expect(names).toContain(name);
  // Zeros' own actions on this Mac, and a skill that this computer never named.
  for (const name of ["/mcp", "/clear", "/compact", "/add-dir", "/agents", "/visualize"]) expect(names).not.toContain(name);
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

it("leaves @ and # as they are typed", async () => {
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

it("has no ring with a computer from before, and offers what every such agent takes as text", async () => {
  const { type } = await open(null);
  expect(document.querySelector("[aria-label*='ontext']")).toBeNull();
  await type("/");
  expect(listed().join("\n")).toContain("/init");
});
