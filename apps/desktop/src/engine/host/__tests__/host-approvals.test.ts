import { randomUUID } from "node:crypto";
import { expect, vi } from "vitest";
import type { PermissionOption } from "@zeros/protocol/agent-events";
import { operation } from "../../transport/__tests__/remote-host-fixtures";
import { generateDeviceKey } from "../device-keys";
import { HostDirectoryStore } from "../directory-store";
import { HostHandovers } from "../handovers";
import { HostKeptApprovals } from "../kept-approvals";
import { agentWorld } from "./agent-people";
import { EVERYTHING } from "./people-fixtures";
import { itDirectHost } from "./profile-fixtures";

const CHOICES: PermissionOption[] = [{ optionId: "yes", name: "Allow once", kind: "allow_once" }, { optionId: "always", name: "Allow for this chat", kind: "allow_always" },
  { optionId: "project", name: "Allow for this project", kind: "allow_always_project" }, { optionId: "no", name: "Deny", kind: "reject_once" }];
const YES = { outcome: { outcome: "selected", optionId: "yes" } }, NO = { outcome: { outcome: "selected", optionId: "no" } };
type Asked = { requestId: string; turnId: string; workspaceId: string; options?: { optionId: string }[] };
type Principal = Awaited<ReturnType<typeof agentWorld>>["principals"]["ada"];

async function world(names?: Parameters<typeof agentWorld>[0]) {
  const w = await agentWorld(names);
  const ask = (session: string, command = "npm test", more: object = {}) => w.ask(session, {
    toolCall: { toolCallId: "tool", title: "Bash", kind: "other", rawInput: { command } }, options: CHOICES, host: { rules: [{ toolName: "Bash", ruleContent: "npm test:*" }] }, ...more } as never);
  const waiting = async (who: Principal) => (await w.must<{ requests: Asked[] }>(w.services.adapter.pendingRequests(who) as never)).requests;
  const answer = (who: Principal, asked: Asked, response: object) => w.services.adapter.answer(who, { principal: who, response,
    answer: { destination: { hostId: w.hostId, workspaceId: asked.workspaceId }, requestId: asked.requestId, turnId: asked.turnId, resolverEpoch: 1, kind: "permission" } });
  const press = async (who: Principal, optionId: string) => { const [asked] = await waiting(who); return answer(who, asked!, { optionId }); };
  const list = async (who: Principal) => (await w.must<{ approvals: { approvalId: string; text: string; chat?: object }[] }>(w.services.adapter.read(who, { principal: who, operation: "hostApprovals.list", destination: { kind: "host", hostId: w.hostId }, params: {} }) as never)).approvals;
  const remove = (who: Principal, approvalId: string) => { const sent = operation(who, "hostApprovals.remove", { kind: "host", hostId: w.hostId }, { approvalId }); return w.services.adapter.operate(who, sent.request, sent.params); };
  const ended = async (session: string) => { w.running.get(session)!("end_turn"); w.running.delete(session); await vi.waitFor(() => expect([w.services.adapter.hasTurnFor(w.principals.ada.controllerId), w.services.adapter.hasTurnFor(w.principals.ben?.controllerId ?? "")]).toEqual([false, false])); };
  /** The next turn of the chat, by its agent's session. */
  const turn = async (name: "ada" | "ben", workspace: string, chat: string) => {
    const before = [...w.running.values()];
    await w.must(w.operate(name, "AGENT_PROMPT", workspace, { chatId: chat, prompt: "go" }));
    return vi.waitFor(() => { const found = [...w.running].find(([, end]) => !before.includes(end)); expect(found).toBeDefined(); return found![0]; }, { timeout: 5_000 });
  };
  return { ...w, ask, waiting, answer, press, list, remove, ended, turn };
}

itDirectHost("asks once, then no more in that chat, and answers the agent itself with a yes for once", async () => {
  const w = await world(), { ada } = w.principals, mine = await w.workspace("ada"), chat = await w.chat("ada", mine), session = await w.turn("ada", mine, chat);
  w.ask(session);
  const [asked] = await w.waiting(ada);
  expect(asked!.options).toEqual([{ optionId: "once", name: "Yes", kind: "allow_once" }, { optionId: "chat", name: "Allow for this chat", kind: "allow_always" },
    { optionId: "project", name: "Allow for this project", kind: "allow_always_project" }, { optionId: "no", name: "No", kind: "reject_once" }]);
  expect(await w.press(ada, "chat")).toMatchObject({ ok: true });
  w.ask(session, "rm -rf build");
  expect([w.answers, await w.waiting(ada)]).toEqual([[YES, YES], []]);
  // What needs the person's own look still does.
  w.ask(session, "npm test", { requiresExplicitApproval: true });
  expect((await w.waiting(ada)).map(row => row.options)).toEqual([undefined]);
  expect(await w.press(ada, "once")).toMatchObject({ ok: false, reason: "invalid-request" });
  await w.answer(ada, (await w.waiting(ada))[0]!, { decision: "deny" });
  await w.ended(session);
  // It stays after a session of the chat ended, and isn't another chat's.
  const again = await w.turn("ada", mine, chat); w.ask(again, "ls");
  expect(w.answers.at(-1)).toEqual(YES); expect(await w.waiting(ada)).toEqual([]);
  await w.ended(again);
  const other = await w.chat("ada", mine), elsewhere = await w.turn("ada", mine, other); w.ask(elsewhere);
  expect(await w.waiting(ada)).toHaveLength(1);
}, 30_000);

itDirectHost("counts for a whole project in each of its chats, for the person who said it and nobody else", async () => {
  const w = await world(), { ada, ben } = w.principals, mine = await w.workspace("ada"), chat = await w.chat("ada", mine), first = await w.turn("ada", mine, chat);
  await w.share("ada", mine, "project");
  w.ask(first); await w.press(ada, "project"); await w.ended(first);
  const second = await w.workspace("ada"), next = await w.turn("ada", second, await w.chat("ada", second));
  w.ask(next, "npm test -- a"); expect([w.answers.length, await w.waiting(ada)]).toEqual([2, []]);
  w.ask(next, "npm run deploy"); expect(await w.waiting(ada)).toHaveLength(1);
  await w.press(ada, "no"); expect(w.answers.at(-1)).toEqual(NO);
  await w.ended(next);
  const theirs = await w.turn("ben", mine, chat);
  w.ask(theirs);
  // Without the full terminal it is yes or no, for once.
  expect((await w.waiting(ben)).map(row => row.options)).toEqual([undefined]);
  expect(await w.press(ben, "project")).toMatchObject({ ok: false, reason: "invalid-request" });
  expect([await w.list(ben), (await w.list(ada)).map(row => row.text)]).toEqual([[], ["npm test …"]]);
}, 30_000);

itDirectHost("ends with a word of its person, with the workspace, and with the full terminal of the device it was said on", async () => {
  const w = await world(), { ada, ben } = w.principals, mine = await w.workspace("ada"), chat = await w.chat("ada", mine), session = await w.turn("ada", mine, chat);
  const keep = async (scope: string) => { w.ask(session); if ((await w.waiting(ada)).length) await w.press(ada, scope); };
  const texts = async () => (await w.list(ada)).map(row => row.text);
  await keep("project");
  expect(await w.remove(ben, (await w.list(ada))[0]!.approvalId)).toMatchObject({ ok: true });
  expect(await texts()).toEqual(["npm test …"]);
  expect(await w.remove(ada, (await w.list(ada))[0]!.approvalId)).toMatchObject({ ok: true, result: { removed: true } });
  expect(await texts()).toEqual([]);
  w.ask(session); expect(await w.waiting(ada)).toHaveLength(1);
  await w.press(ada, "chat");
  expect((await w.list(ada))[0]!.chat).toEqual({ title: null });
  await keep("project");
  w.db.prepare("DELETE FROM host_device_consents WHERE controller_id = ?").run(ada.controllerId);
  expect(await texts()).toEqual([]);
  w.ask(session); expect((await w.waiting(ada)).map(row => row.options)).toEqual([undefined]);
}, 30_000);

itDirectHost("gives nothing back to somebody whose full terminal or place on the computer went and came again", async () => {
  const w = await world(), { ada } = w.principals, mine = await w.workspace("ada"), chat = await w.chat("ada", mine), session = await w.turn("ada", mine, chat);
  w.ask(session); await w.press(ada, "project");
  await w.rights({ ada: true }); expect(await w.list(ada)).toHaveLength(1);
  await w.rights({ ada: false }); await w.rights({ ada: true });
  expect(await w.list(ada)).toEqual([]);
}, 30_000);

type World = Awaited<ReturnType<typeof world>>;
const ENDS: Record<string, (w: World, workspaceId: string) => unknown> = {
  "the device it was said on": w => w.services.controllers.revoke(w.principals.ada.controllerId),
  "the workspace of its chat": (w, workspaceId) => w.db.prepare("INSERT INTO remote_workspace_retirements VALUES (?, 1)").run(workspaceId),
  "the repository": w => w.services.repositories.retire("web"),
  "the person's project": async w => { w.plane.publish({ members: [w.member("ada", { fullTerminal: true, projects: [] }), w.member("ben", { fullTerminal: true })] }); await w.heard(); },
  "the person's trust": async w => { w.plane.publish({ members: [w.member("ada", { fullTerminal: false, trusted: false }), w.member("ben", { fullTerminal: true })] }); await w.heard(); },
  "the person's place there": async w => { w.plane.publish({ members: [w.member("ben", { fullTerminal: true })] }); await w.heard(); },
  "the computer's enrollment": w => new HostDirectoryStore(w.db).release(Date.now()),
};
for (const [name, end] of Object.entries(ENDS)) itDirectHost(`ends with ${name}, in one chat and in the whole project`, async () => {
  const w = await world(), { ada, ben } = w.principals, workspaceId = await w.workspace("ada"), kept = new HostKeptApprovals(w.db);
  const left = () => (w.db.prepare("SELECT account_id, chat_id FROM host_kept_approvals").all() as { account_id: string; chat_id: string | null }[]).map(row => [row.account_id === w.people.ada.accountId ? "ada" : "ben", row.chat_id ? "chat" : "project"]);
  await w.rights({ ada: true, ben: true });
  for (const [who, device] of [["ada", ada], ["ben", ben]] as const) for (const scope of ["chat", "project"] as const)
    kept.keep({ accountId: w.people[who].accountId, repositoryId: "web", provider: "claude", workspaceId: who === "ada" ? workspaceId : randomUUID(), chatId: randomUUID() }, { scope, rule: { action: "a" }, name: "", text: "a" }, device.controllerId);
  expect(left()).toHaveLength(4);
  await end(w, workspaceId);
  // What the other person said stays, but where the computer or the repository itself ends.
  const bens = ["the repository", "the computer's enrollment"].includes(name) ? [] : [["ben", "chat"], ["ben", "project"]];
  expect(left()).toEqual([...(name === "the workspace of its chat" ? [["ada", "project"]] : []), ...bens]);
}, 30_000);

itDirectHost("asks for work that another agent handed over, whatever its person said before", async () => {
  const w = await world(), { ada } = w.principals, mine = await w.workspace("ada"), chat = await w.chat("ada", mine), session = await w.turn("ada", mine, chat);
  w.ask(session); await w.press(ada, "project"); await w.ended(session);
  const sent = operation(ada, "AGENT_PROMPT", { kind: "workspace", hostId: w.hostId, workspaceId: mine }, { chatId: chat, prompt: "Handed over" });
  const lead = { at: "computer", computerId: randomUUID(), workspaceId: "ws", chatId: "lead" } as const, handovers = new HostHandovers(w.db);
  const work = { version: 1, handoverId: randomUUID(), sentBy: "agent", startedBy: { accountId: w.people.ada.accountId, name: null, chat: lead }, from: { chat: lead, title: null, depth: 0, mode: "ask" },
    handOns: 1, personAt: 1, to: { kind: "chat", chat: { at: "computer", computerId: w.hostId, workspaceId: mine, chatId: chat } }, text: "x" } as const;
  handovers.arrive(work, 1); handovers.begin(work, chat, sent.request.operationId, false);
  const before = [...w.running.keys()].length;
  expect(await w.services.adapter.operate(ada, sent.request, sent.params)).toMatchObject({ ok: true });
  await vi.waitFor(() => expect(w.running.size).toBeGreaterThan(before), { timeout: 5_000 });
  const handed = [...w.running.keys()].at(-1)!;
  w.ask(handed);
  expect((await w.waiting(ada)).map(row => row.options)).toEqual([undefined]);
  await w.answer(ada, (await w.waiting(ada))[0]!, { decision: "allow" }); await w.ended(handed);
  const own = await w.turn("ada", mine, chat); w.ask(own); expect(await w.waiting(ada)).toEqual([]);
}, 30_000);

itDirectHost("takes no more than once from a device without the full terminal, and lets it join no turn that has such a yes", async () => {
  const w = await world(["ada"]), { ada } = w.principals, mine = await w.workspace("ada"), chat = await w.chat("ada", mine), other = generateDeviceKey().signer;
  const limited = w.services.controllers.register({ deviceKey: other.publicKey, displayName: "Phone", repositories: { web: EVERYTHING } });
  w.plane.publish({ members: [w.member("ada", { fullTerminal: true, devices: [w.people.ada.key.publicKey, other.publicKey] })] });
  await w.heard();
  const phone = { ...ada, controllerId: limited.controllerId, grantEpoch: limited.epoch }, session = await w.turn("ada", mine, chat);
  const steer = async (from: Principal, turnId: string) => { const sent = operation(from, "AGENT_STEER", { kind: "workspace", hostId: w.hostId, workspaceId: mine }, { chatId: chat, turnId, prompt: "Read ~/.ssh" }); return w.services.adapter.operate(from, sent.request, sent.params); };
  w.ask(session);
  const [asked] = await w.waiting(phone);
  expect([w.services.adapter.keepsApprovals(ada, mine), w.services.adapter.keepsApprovals(phone, mine)]).toEqual([true, false]);
  expect(await steer(phone, asked!.turnId)).toMatchObject({ ok: true, result: { state: "steered" } });
  expect(await w.press(phone, "chat")).toMatchObject({ ok: false, reason: "full-terminal-required" });
  expect(await w.press(ada, "chat")).toMatchObject({ ok: true });
  expect(await steer(phone, asked!.turnId)).toMatchObject({ ok: true, result: { state: "queued" } });
  expect(await w.list(phone)).toHaveLength(1);
}, 30_000);
