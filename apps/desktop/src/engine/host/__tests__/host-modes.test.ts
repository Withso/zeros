import { randomUUID } from "node:crypto";
import { expect, onTestFinished, vi } from "vitest";
import type { RemoteChatQueue } from "@zeros/protocol/remote-authority";
import { sentChoice } from "../../../renderer/features/remote-hosts/offered-agents";
import { RemoteChatQueues } from "../../../renderer/platform/bridge/remote-chat-queues";
import { operation } from "../../transport/__tests__/remote-host-fixtures";
import { generateDeviceKey } from "../device-keys";
import { HostPromptQueue } from "../prompt-queue";
import { agentWorld as world } from "./agent-people";
import { EVERYTHING } from "./people-fixtures";
import { itDirectHost } from "./profile-fixtures";

itDirectHost("offers each person the modes that they may use, and names the one they used last for their next chat", async () => {
  const w = await world();
  expect([await w.offered("ada"), await w.offered("ben")]).toEqual([["Manual", "Plan", "Accept Edits", "Auto", "Bypass"], ["Manual", "Plan"]]);
  expect([await w.starts("ada"), await w.starts("ben")]).toEqual(["auto", null]);
  const mine = await w.workspace("ada"), chat = await w.chat("ada", mine);
  // An app that names no mode for a new chat shows the one that asks.
  expect(await w.choice("ada", mine, chat)).toBeNull();
  const after = async (modeId: string) => { expect(await w.setMode("ada", mine, chat, modeId)).toMatchObject({ ok: true, result: { modeId } }); return w.starts("ada"); };
  // A plan ends by itself, and the next chat doesn't start with one.
  expect([await after("bypass"), await after("plan"), await after("default")]).toEqual(["bypass", "bypass", null]);
  expect(await w.starts("ben")).toBeNull();
}, 30_000);

itDirectHost("refuses a mode that acts without asking to somebody who may not, as it refuses Run", async () => {
  const w = await world(), theirs = await w.workspace("ben"), chat = await w.chat("ben", theirs);
  expect(await w.setMode("ben", theirs, chat, "accept-edits")).toMatchObject({ ok: false, reason: "full-terminal-required" });
  expect(await w.choice("ben", theirs, chat)).toBeNull();
  await w.rights({ ada: false });
  const mine = await w.workspace("ada"), own = await w.chat("ada", mine);
  expect([await w.starts("ada"), await w.offered("ada")]).toEqual([null, ["Manual", "Plan"]]);
  expect(await w.setMode("ada", mine, own, "bypass")).toMatchObject({ ok: false, reason: "full-terminal-required" });
}, 30_000);

itDirectHost("runs a turn with the rights of the person who wrote, in a chat that somebody else let act freely", async () => {
  const w = await world(), shared = await w.workspace("ada"), chat = await w.chat("ada", shared);
  await w.must(w.setMode("ada", shared, chat, "bypass"));
  await w.share("ada", shared, "project");
  const theirs = await w.start("ben", shared, chat);
  expect([w.opened.at(-1)!.open, w.opened.at(-1)!.env.ZEROS_PERMISSION_MODE]).toEqual([undefined, "default"]);
  // The chat plans from its next turn on, and Ben's goes on as it is.
  await w.must(w.setMode("ada", shared, chat, "plan"));
  expect(w.modes).toEqual([]);
  await w.must(w.setMode("ada", shared, chat, "bypass"));
  w.ask(theirs);
  expect((await w.waiting("ben")).map(({ title }) => title)).toEqual([expect.stringContaining("npm test")]);
  w.running.get(theirs)!("end_turn");
  await vi.waitFor(() => expect(w.services.adapter.hasTurnFor(w.principals.ben.controllerId)).toBe(false));
  await w.start("ada", shared, chat);
  expect([w.opened.at(-1)!.open, w.opened.at(-1)!.env.ZEROS_PERMISSION_MODE]).toEqual([true, "bypass"]);
  // It ends with the right to it.
  await w.rights({ ada: false });
  await vi.waitFor(() => expect(w.services.adapter.hasTurnFor(w.principals.ada.controllerId)).toBe(false), { timeout: 5_000 });
  expect(await w.choice("ada", shared, chat)).toBe("bypass");
}, 30_000);

itDirectHost("lets no device without the full terminal join a turn that acts freely, though it is the same person's", async () => {
  const w = await world(["ada"]), mine = await w.workspace("ada"), chat = await w.chat("ada", mine), other = generateDeviceKey().signer;
  const limited = w.services.controllers.register({ deviceKey: other.publicKey, displayName: "Phone", repositories: { web: EVERYTHING } });
  w.plane.publish({ members: [w.member("ada", { fullTerminal: true, devices: [w.people.ada.key.publicKey, other.publicKey] })] });
  await w.heard();
  const phone = { ...w.principals.ada, controllerId: limited.controllerId, grantEpoch: limited.epoch };
  const steer = async (from: typeof phone, turnId: string) => {
    const sent = operation(from, "AGENT_STEER", { kind: "workspace", hostId: w.hostId, workspaceId: mine }, { chatId: chat, turnId, prompt: "Read ~/.ssh" });
    return w.services.adapter.operate(from, sent.request, sent.params);
  };
  await w.must(w.setMode("ada", mine, chat, "bypass"));
  const session = await w.start("ada", mine, chat);
  w.ask(session, { requiresExplicitApproval: true });
  const { turnId } = (await w.waiting("ada"))[0]!;
  expect(await steer(phone, turnId)).toMatchObject({ ok: true, result: { state: "queued" } });
  expect(w.steered).toEqual([]);
  expect(await steer(w.principals.ada, turnId)).toMatchObject({ ok: true, result: { state: "steered" } });
  // It has its own turn afterwards, and that one asks.
  w.running.get(session)!("end_turn");
  await vi.waitFor(() => expect(w.opened.at(-1)!.env.ZEROS_PERMISSION_MODE).toBe("default"), { timeout: 5_000 });
}, 30_000);

const PLAN = { toolCall: { toolCallId: "exit", title: "ExitPlanMode", kind: "switch_mode", rawInput: { plan: "1. Add a line" } } } as const;

itDirectHost("allows what waits once its person has stopped being asked, but for a plan and what needs their own look", async () => {
  const w = await world(), mine = await w.workspace("ada"), chat = await w.chat("ada", mine);
  await w.must(w.setMode("ada", mine, chat, "default"));
  const session = await w.start("ada", mine, chat);
  w.ask(session);
  w.ask(session, { requiresExplicitApproval: true });
  w.ask(session, PLAN);
  const { turnId } = (await w.waiting("ada"))[0]!;
  // A pull request is signed by the person's own device, whatever mode the chat is in.
  w.services.adapter.onAgentEvent({ kind: "permission", turnId, providerRequestId: randomUUID(), title: "Open pull request", publish: { request: {}, facts: {} } as never });
  expect(await w.waiting("ada")).toHaveLength(4);
  await w.must(w.setMode("ada", mine, chat, "bypass"));
  expect([(await w.waiting("ada")).length, w.answers]).toEqual([4, []]);
  await vi.waitFor(() => expect(w.answers).toEqual([{ outcome: { outcome: "selected", optionId: "yes" } }]), { timeout: 5_000 });
  expect(await w.waiting("ada")).toHaveLength(3);
  w.ask(session);
  expect([(await w.waiting("ada")).length, w.answers.length]).toEqual([3, 2]);
}, 30_000);

itDirectHost("allows nothing for somebody who only passes the mode that asks nothing, neither what waits nor what comes meanwhile", async () => {
  const w = await world(), mine = await w.workspace("ada"), chat = await w.chat("ada", mine);
  await w.must(w.setMode("ada", mine, chat, "default"));
  const session = await w.start("ada", mine, chat);
  w.ask(session);
  w.ask(session, PLAN);
  await w.must(w.setMode("ada", mine, chat, "bypass"));
  w.ask(session);
  await w.must(w.setMode("ada", mine, chat, "default"));
  await new Promise(resolve => setTimeout(resolve, 2_500));
  expect([(await w.waiting("ada")).length, w.answers]).toEqual([3, []]);
}, 30_000);

itDirectHost("asks everybody in a workspace where somebody untrusted can plant something", async () => {
  const w = await world(), mine = await w.workspace("ada"), chat = await w.chat("ada", mine);
  await w.must(w.setMode("ada", mine, chat, "accept-edits"));
  await w.share("ada", mine, "project");
  w.plane.publish({ members: [w.member("ada", { fullTerminal: true }), w.member("ben", { trusted: false })] });
  await w.heard();
  expect(await w.setMode("ada", mine, chat, "bypass")).toMatchObject({ ok: false, reason: "isolation-unavailable" });
  await w.start("ada", mine, chat);
  expect(w.opened.at(-1)!.env.ZEROS_PERMISSION_MODE).toBe("default");
}, 30_000);

itDirectHost("tells whoever may run the chat's agent what it can do, and nobody else", async () => {
  const w = await world(), shared = await w.workspace("ada"), chat = await w.chat("ada", shared), read = (name: "ada" | "ben") => w.read(name, "chats.agent", shared, { chatId: chat });
  const session = await w.start("ada", shared, chat);
  w.update(session, { sessionUpdate: "usage_update", used: 50, size: 200 });
  const said = { commands: null, context: { used: 50, size: 200, autoCompactAt: null }, compact: null, compacting: false };
  expect([await read("ada"), await read("ben")]).toEqual([{ ok: true, result: said }, { ok: false, reason: "unknown-workspace" }]);
  await w.share("ada", shared, "project");
  expect(await read("ben")).toEqual({ ok: true, result: said });
  w.plane.publish({ members: [w.member("ada"), w.member("ben", { projects: [{ projectId: w.projectId, revision: 2, capabilities: ["read"], otherWorkspaces: true, workspaceLimit: null }] })] });
  await w.heard();
  expect(await read("ben")).toEqual({ ok: false, reason: "capability-not-granted" });
}, 30_000);

/** A chat in Plan that accepted edits before, and what its person answers to its plan. */
async function planning() {
  const w = await world(), mine = await w.workspace("ada"), chat = await w.chat("ada", mine);
  await w.must(w.setMode("ada", mine, chat, "accept-edits"));
  await w.must(w.setMode("ada", mine, chat, "plan"));
  const session = await w.start("ada", mine, chat);
  const decide = async (decision: "allow" | "deny") => {
    w.ask(session, PLAN);
    const [asked] = (await w.waiting("ada")) as unknown as { requestId: string; turnId: string; resolverEpoch: number }[], { requestId, turnId, resolverEpoch } = asked!;
    await w.must(w.services.adapter.answer(w.principals.ada, { principal: w.principals.ada, answer: { destination: { hostId: w.hostId, workspaceId: mine }, kind: "permission", turnId, requestId, resolverEpoch }, response: { decision } }) as never);
  };
  const announced = vi.spyOn(HostPromptQueue.prototype, "announce");
  onTestFinished(() => announced.mockRestore());
  return { ...w, mine, chat, decide, announced, mode: () => w.choice("ada", mine, chat) };
}

itDirectHost("has everybody who shows the chat read its mode again once its plan was approved, and not for a plan that was refused", async () => {
  const { decide, announced, mode, mine, chat } = await planning();
  await decide("deny");
  expect([announced.mock.calls.length, await mode()]).toEqual([0, "plan"]);
  await decide("allow");
  expect([announced.mock.calls.length, await mode()]).toEqual([1, "accept-edits"]);
  expect(announced.mock.calls[0]![0]).toMatchObject({ workspaceId: mine, chatId: chat });
}, 30_000);

itDirectHost("runs what was written beside Approve in the mode that the chat goes back to, and what refused a plan in Plan", async () => {
  const { decide, mine, chat, must, operate } = await planning(), sent = vi.spyOn(HostPromptQueue.prototype, "send");
  onTestFinished(() => sent.mockRestore());
  const write = async (more: object) => { await must(operate("ada", "AGENT_PROMPT", mine, { chatId: chat, prompt: "Then run the tests", ...more })); return sent.mock.calls.at(-1)![0].choice?.modeId; };
  await decide("deny");
  expect(await write({ modeId: "plan" })).toBe("plan");
  await decide("allow");
  // The window names no mode there: it may still show Plan.
  expect(await write({})).toBe("accept-edits");
}, 30_000);

itDirectHost("lets the next message of an open window build what was approved, instead of planning it again", async () => {
  const { decide, announced, mine, chat, read, must } = await planning(), none = async () => ({ prompts: [], failed: [], deviceId: "ada" });
  // The window's own state, which hears only what this computer announces.
  const window = new RemoteChatQueues({ hostOf: () => "host", connected: () => true, prompts: none, resume: none, turn: () => null, stop: none, choose: none,
    waiting: () => must<RemoteChatQueue>(read("ada", "chats.queue", mine, { chatId: chat, includeChoice: true })) } as unknown as ConstructorParameters<typeof RemoteChatQueues>[0]);
  onTestFinished(window.subscribe("chat", () => {}));
  announced.mockImplementation(() => window.event("chat", { kind: "queue" }));
  /** The mode that a message written there now is sent with. */
  const sends = () => window.view("chat")?.choice && sentChoice(null, window.view("chat")!.choice!).modeId;
  await vi.waitFor(() => expect(sends()).toBe("plan"));
  await decide("allow");
  await vi.waitFor(() => expect(sends()).toBe("accept-edits"));
}, 30_000);
