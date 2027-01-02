// Writes down what a Linux or Windows computer answers a device. After a change that means to change an answer,
// run this file with `-u` and read the difference: programs outside this repository's packages build against it.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, vi } from "vitest";
import type { PermissionOption, QuestionRequest, RequestPermissionRequest, SessionUpdate } from "@zeros/protocol/agent-events";
import type { RemoteAgentsList } from "@zeros/protocol/remote-agents";
import type { RemoteEventCursor } from "@zeros/protocol/remote-host";
import type { RemoteDeviceSigner } from "@zeros/protocol/remote-pairing";
import { uuid } from "../../transport/__tests__/remote-host-fixtures";
import type { HostAgentInventory } from "../agent-inventory";
import type { HostSessionEvents, HostSessionGateway } from "../agent-sessions";
import { CredentialTripwire } from "../credential-tripwire";
import { RealHostEnginePort } from "../engine-port";
import { clock, type Device, LOGO, Recorder, standInRelay, turnOf } from "./example-frames";
import { git, peopleOnOneHost } from "./people-fixtures";
import { posixOnly } from "./profile-fixtures";

vi.mock("node:crypto", async original => (await import("./repeatable-random")).repeatable(await original()));

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); vi.useRealTimers(); vi.restoreAllMocks(); });

const ONCE: PermissionOption[] = [{ optionId: "yes", name: "Allow", kind: "allow_once" }, { optionId: "no", name: "Deny", kind: "reject_once" }];
const ALWAYS: PermissionOption = { optionId: "always", name: "Always allow npm test", kind: "allow_always" };
const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

posixOnly("records what a Linux or Windows computer answers", async () => {
  clock.tick(0);
  const executable = path.join(fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "example-")), "claude");
  cleanups.push(() => fs.rmSync(path.dirname(executable), { recursive: true, force: true }));
  fs.writeFileSync(executable, "#!/bin/sh\n", { mode: 0o755 });
  const runtime = { provider: "claude", source: "installed", executable, sha256: sha256(fs.readFileSync(executable)), version: "2.1.341" } as const;
  let events!: HostSessionEvents, signer!: RemoteDeviceSigner, session = "";
  const ends: Array<(reason: "end_turn" | "cancelled") => void> = [];
  const gateway: HostSessionGateway = {
    newSession: async (_agent, input) => { session = uuid(900 + ends.length); input.onExecutionCreated?.(session); return { sessionId: session }; },
    loadSession: async () => { throw new Error("no binding"); },
    prompt: (_agent, id) => new Promise(resolve => { session = id; ends.push(stopReason => resolve({ stopReason })); }),
    cancel: async () => ends.at(-1)!("cancelled"), endSession: async () => {}, answerPermission: () => true, answerQuestion: () => true,
    steer: async () => "steered" as never, setMode: async () => {}, setModel: async () => {}, updateConfig: async () => {}, currentAgentInitialize: async () => null, dispose: async () => {},
  };
  const list = async (): Promise<RemoteAgentsList> => ({ checkedAt: clock.at, agents: [{
    provider: "claude", installed: { version: "2.1.341", supported: true }, runtime: { source: "installed", version: "2.1.341", supported: true },
    signIn: "signed-in", allowed: true, unavailable: [],
  }] });
  const relay = standInRelay(() => signer);
  const w = await peopleOnOneHost(["sam", "desk"], clean => cleanups.push(clean), true, {
    relay: (_controllers, own) => { signer = own; return relay.listener; },
    createPort: (repositories, emit) => new RealHostEnginePort(repositories, emit, Date.now, null, undefined, undefined, undefined,
      { list, runtime: () => runtime } as unknown as HostAgentInventory, { gateway: input => { events = input.events; return gateway; }, tripwire: new CredentialTripwire(() => {}) }),
  });
  // One person with two devices. The owner of this computer allowed the full terminal only for the second.
  w.plane.publish({ members: [w.member("sam", { name: "Sam Example", trusted: false, projects: [], devices: [w.people.sam.key.publicKey, w.people.desk.key.publicKey] })] });
  await w.heard();
  w.services.controllers.setFullTerminal(w.principals.desk.controllerId, true);
  /** What the agent does next. Each step waits until the turn it belongs to has begun. */
  const turn = (count: number) => vi.waitFor(() => expect(ends).toHaveLength(count), { timeout: 10_000, interval: 5 });
  const update = (change: SessionUpdate) => events.onSessionUpdate("claude", { sessionId: session, update: change });
  const says = (text: string) => update({ sessionUpdate: "agent_message_chunk", messageId: "answer", content: { type: "text", text } } as SessionUpdate);
  const asks = (number: number, options: PermissionOption[]) => events.onPermissionRequest("claude", uuid(800 + number),
    { sessionId: session, toolCall: { toolCallId: `tool-${number}`, title: "Bash", kind: "execute", rawInput: { command: "npm test" } }, options } as RequestPermissionRequest);

  // Two workspaces, one with work in each state that Git knows.
  const workspaceId = await w.workspace("sam"), other = await w.workspace("sam"), checkout = w.checkout(workspaceId);
  const put = (file: string, content: string | Buffer) => { fs.mkdirSync(path.dirname(path.join(checkout, file)), { recursive: true }); fs.writeFileSync(path.join(checkout, file), content); };
  put(".gitignore", ".env\n");
  put("src/prices.ts", "export const prices = { apple: 3, pear: 4 };\n");
  put("logo.png", LOGO);
  git(checkout, "add", ".");
  git(checkout, "commit", "-q", "-m", "Add the price list");
  put("src/prices.ts", "export const prices = { apple: 3, pear: 5 };\n");
  git(checkout, "add", "src/prices.ts");
  put("README.md", "shared\nRun npm start to open the shop.\n");
  put("notes.txt", "Ask about the winter prices.\n");
  put(".env", "SHOP=example\n");

  const recorder = new Recorder("a Linux or Windows computer", "example-frames.test.ts",
    " This computer has no installed service, so what needs one (its agents' installs and sign-ins, its updates) is unavailable in `session.operations`."), device = relay.device(w.principals.sam, recorder);
  const known = (to: Device) => recorder.unshown(async () => {
    for (const announce of [first, second]) await to.read("", "session.capabilities", { announce }, undefined, ["access", "grant"]);
  });
  const first = ["authority", "agent-sessions", "transcript-binding", "repository-preparation", "grant-updates", "operation-catalog", "relay-recovery", "publish-requests"];
  const second = ["questions", "agent-modes", "permission-options", "chat-rewinds", "chat-focus", "question-notes", "interruptions"];
  await device.read("what this device can read, the first eight", "session.capabilities", { announce: first }, undefined, ["access", "grant"]);
  await device.read("what this device can read, the rest", "session.capabilities", { announce: second }, undefined, ["access", "grant"]);
  await device.read("which calls this computer answers", "session.operations", {});
  await device.frame("everything as it is now", { type: "snapshot" });

  const chat = uuid(1), elsewhere = uuid(2);
  await device.read("the workspaces", "workspace.list", {});
  await device.read("one workspace", "workspace.get", {}, workspaceId);
  await device.read("the agents", "agents.list", {});
  await device.operate("a new chat", "chats.upsert", uuid(101), { chat: { chatId: chat, title: "Sort the prices", agentId: "claude" } }, workspaceId);
  await device.hears("the list of chats changed in a workspace", "access");
  await device.operate("a new chat in another workspace", "chats.upsert", uuid(102), { chat: { chatId: elsewhere, agentId: "claude" } }, other);
  await device.hears("the list of chats changed in the other workspace", "access");
  await device.read("the chats of a workspace", "chats.list", {}, workspaceId);

  // A turn with everything in it.
  await device.operate("a message", "AGENT_PROMPT", uuid(103), { chatId: chat, prompt: "Sort the price list by name." }, workspaceId);
  await device.hears("a message, and its turn begins", "event.message");
  await turn(1);
  says("I'll look at the price list first.");
  await device.hears("live text", "event.update");
  update({ sessionUpdate: "tool_call", toolCallId: "read-1", title: "Read", kind: "read", status: "in_progress", locations: [{ path: path.join(checkout, "src/prices.ts") }] } as SessionUpdate);
  await device.hears("the rest of that text", "event.update");
  await device.hears("a tool begins", "event.update");
  update({ sessionUpdate: "tool_call_update", toolCallId: "read-1", status: "completed" } as SessionUpdate);
  await device.hears("a tool is done", "event.update");

  asks(1, ONCE);
  const allowed = await device.hears("an approval", "prompt-pending", "event.permission");
  await device.frame("what waits for an answer", { type: "pending" });
  await device.answer("yes, once", allowed, { decision: "allow" });
  await device.refusedAnswer("a second answer to an approval that's over", allowed, { decision: "deny" });
  asks(2, [...ONCE, ALWAYS]);
  const denied = await device.hears("another approval", "prompt-pending", "event.permission");
  await device.refusedAnswer("always, in a turn where nobody could choose it", denied, { optionId: "chat" });
  await device.answer("no", denied, { decision: "deny" });
  events.onQuestionRequest("claude", uuid(803), { sessionId: session, questionId: uuid(803), nativeRequestId: "question-1", source: "native_rpc", blocking: true, questions: [
    { id: "order", prompt: "Which order?", allowOther: true, multiSelect: false, options: [{ id: "up", label: "A to Z", description: "Apple comes first." }, { id: "down", label: "Z to A" }] },
    { id: "files", prompt: "Which lists?", allowOther: false, multiSelect: true, options: [{ id: "fruit", label: "Fruit" }, { id: "bread", label: "Bread" }] },
  ] } as QuestionRequest);
  const question = await device.hears("two questions at once", "prompt-pending", "event.question");
  await device.answer("the answers to both questions", question, { answers: [{ choices: [0] }, { choices: [0, 1] }] });

  // What comes while an agent works.
  await device.operate("a word into the running turn, which comes back as a message of the chat", "AGENT_STEER", uuid(104), { chatId: chat, turnId: turnOf(allowed), prompt: "Keep the old order in a comment." }, workspaceId);
  await device.operate("a message while the agent works: it waits", "AGENT_PROMPT", uuid(105), { chatId: chat, prompt: "Then add cherries." }, workspaceId);
  await device.operate("another one, which waits behind it", "AGENT_PROMPT", uuid(106), { chatId: chat, prompt: "And plums." }, workspaceId);
  await device.read("what waits in a chat", "chats.queue", { chatId: chat }, workspaceId);
  await device.operate("take a waiting message back", "AGENT_UNQUEUE", uuid(107), { chatId: chat, operationId: uuid(106) }, workspaceId);
  await device.read("the agent's state in a chat", "chats.agent", { chatId: chat }, workspaceId);
  await device.operate("stop the agent: what waits doesn't start, and the turn ends", "AGENT_CANCEL", uuid(108), { chatId: chat, turnId: turnOf(allowed) }, workspaceId);
  await device.read("a chat that someone stopped", "chats.queue", { chatId: chat }, workspaceId);
  await device.operate("let what waits go on", "AGENT_RESUME_QUEUE", uuid(109), { chatId: chat }, workspaceId);
  await device.hears("a waiting message begins its turn", "event.message");
  await turn(2);
  says("Cherries are in the list.");
  ends.at(-1)!("end_turn");
  await device.hears("the last text of a turn", "event.update");
  await device.hears("a turn ends", "event.done");

  // Files of a message.
  const photo = { attachmentId: uuid(201), name: "shop.png", mimeType: "image/png", size: LOGO.length, digest: sha256(LOGO), encoding: "base64" };
  await device.operate("the first piece of a file", "chats.attach", uuid(110), { ...photo, offset: 0, base64: LOGO.subarray(0, 40).toString("base64") }, workspaceId);
  await device.operate("its last piece", "chats.attach", uuid(111), { ...photo, offset: 40, base64: LOGO.subarray(40).toString("base64") }, workspaceId);
  const fruit = Buffer.from("apple\npear\n");
  await device.operate("a whole file in one piece", "chats.attach", uuid(112), { attachmentId: uuid(202), name: "fruit.txt", mimeType: "text/plain", size: fruit.length,
    digest: sha256(fruit), encoding: "base64", offset: 0, base64: fruit.toString("base64") }, workspaceId);
  await device.operate("take a file away that no message names", "chats.detach", uuid(113), { attachmentId: uuid(202) }, workspaceId);
  await device.operate("a message with a file", "AGENT_PROMPT", uuid(114), { chatId: chat, prompt: "Put this picture on the front page.", attachments: [uuid(201)] }, workspaceId);
  await device.hears("a message with a file begins its turn", "event.message");
  await turn(3);
  ends.at(-1)!("end_turn");
  const { cursor: last } = await device.hears("a turn ends without a word", "event.done") as unknown as { cursor: RemoteEventCursor };
  await device.read("which files came with which message", "chats.attachments", { operationIds: [uuid(103), uuid(114)] }, workspaceId);
  await device.read("the first piece of a message's file", "chats.attachment", { attachmentId: uuid(201), offset: 0, maxBytes: 40 }, workspaceId);
  await device.read("the last piece of a message's file", "chats.attachment", { attachmentId: uuid(201), offset: 40, maxBytes: 40 }, workspaceId);

  // What was said before.
  const window = await device.read("the newest messages of a chat", "messages.window", { chatId: chat, limit: 6 }, workspaceId) as { entries: { seq: number }[] };
  await device.read("older messages of a chat", "messages.window", { chatId: chat, limit: 6, before: window.entries[0]!.seq }, workspaceId);
  await device.read("search in the chats of a workspace", "messages.search", { query: "cherries" }, workspaceId);

  // What the work changed, and the project's files.
  await device.read("the changed files", "git.status", {}, workspaceId);
  await device.read("how many files changed", "git.changeCounts", {}, workspaceId);
  await device.read("how many lines changed", "git.changeLineCounts", {}, workspaceId);
  await device.read("what changed", "git.diff", {}, workspaceId);
  await device.read("what changed in one file", "git.diff", { path: "README.md" }, workspaceId);
  await device.read("the files of the project", "checkout.list", {}, workspaceId);
  await device.read("a file as text", "checkout.read", { path: "src/prices.ts" }, workspaceId);
  await device.read("a new file that isn't in Git yet, in the person's own workspace", "checkout.read", { path: "notes.txt" }, workspaceId);
  await device.read("the first piece of a file of the project", "checkout.read", { path: "logo.png", encoding: "base64", maxBytes: 40, offset: 0 }, workspaceId);
  await device.read("the last piece of a file of the project", "checkout.read", { path: "logo.png", encoding: "base64", maxBytes: 40, offset: 40 }, workspaceId);

  // What it doesn't answer.
  await device.refusedRead("a call that this kind of computer doesn't answer", "chats.history", { chatId: chat, limit: 20 }, workspaceId);
  await device.refusedRead("a field that doesn't exist", "chats.list", { newest: true }, workspaceId);
  await device.refusedRead("a chat that isn't in this workspace", "messages.window", { chatId: elsewhere }, workspaceId);
  await device.refusedOperate("a message to a chat that isn't in this workspace", "AGENT_PROMPT", uuid(115), { chatId: elsewhere, prompt: "Hello?" }, workspaceId);
  await device.refusedRead("a file that Git ignores", "checkout.read", { path: ".env" }, workspaceId);
  await device.refusedRead("a file outside the folder", "checkout.read", { path: "../other/README.md" }, workspaceId);
  await device.refusedOperate("a message that names a file which isn't there", "AGENT_PROMPT", uuid(116), { chatId: chat, prompt: "And this one.", attachments: [uuid(203)] }, workspaceId);
  await device.operate("the same message again, because its answer got lost", "AGENT_PROMPT", uuid(103), { chatId: chat, prompt: "Sort the price list by name." }, workspaceId);
  await device.refusedOperate("the same operation ID with other content", "AGENT_PROMPT", uuid(103), { chatId: chat, prompt: "Something else." }, workspaceId);
  await device.done();

  // The line breaks, and the person goes on at another device.
  device.close();
  const desk = relay.device(w.principals.desk, recorder);
  await known(desk);
  await recorder.unshown(() => desk.frame("", { type: "snapshot" }));
  await recorder.unshown(async () => {
    await desk.operate("", "AGENT_PROMPT", uuid(117), { chatId: chat, prompt: "Run the tests." }, workspaceId);
    await desk.hears("", "event.message");
  });
  await turn(4);
  asks(4, [...ONCE, ALWAYS]);
  const offered = await desk.hears("an approval, for a device with the full terminal", "prompt-pending", "event.permission");

  const back = relay.device(w.principals.sam, recorder);
  await known(back);
  await back.refusedFrame("back with a place from before this computer started again", { type: "resume", bootId: uuid(301), cursor: { ...last, bootId: uuid(301) } });
  await back.frame("back after the line broke, with what was missed", { type: "resume", bootId: last.bootId, cursor: last });
  await back.refusedAnswer("always, from a device without the full terminal", offered, { optionId: "chat" });
  const again = relay.device(w.principals.sam, recorder);
  await known(again);
  await again.frame("everything as it is now, with a chat that waits for an answer", { type: "snapshot" });
  await desk.answer("always in this chat, from a device with the full terminal", offered, { optionId: "chat" });
  ends.at(-1)!("end_turn");
  for (const each of [desk, back, again]) await recorder.unshown(() => each.hears("", "event.done"));

  back.close();
  w.services.controllers.revoke(w.principals.sam.controllerId);
  await again.hears("access has ended", "access-ended");
  for (const each of [desk, back, again]) await each.done();
  await recorder.matches("linux-windows");
}, 60_000);
