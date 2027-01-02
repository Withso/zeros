// Writes down what a paired Mac answers a device. After a change that means to change an answer,
// run this file with `-u` and read the difference: programs outside this repository's packages build against it.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, vi } from "vitest";
import type { PermissionOption, QuestionRequest, RequestPermissionRequest, SessionUpdate } from "@zeros/protocol/agent-events";
import { initialAgentControlAvailability } from "@zeros/protocol/agent-control-rollout";
import type { RemoteEventCursor } from "@zeros/protocol/remote-host";
import { uuid } from "../../transport/__tests__/remote-host-fixtures";
import { setAgentControlAvailability } from "../../agent-control/availability";
import { closeZerosDb, setZerosDbPathForTesting } from "../../db";
import { engineRuntimeDir } from "../../db/paths";
import { projectForRoot, upsertRepoByRoot } from "../../db/projects";
import { getWorkspaceById } from "../../git/state";
import { createWorkspace } from "../../git/worktree";
import { ZerosEngine } from "../../index";
import type { LocalEnginePorts } from "../../local-orchestration/engine-ports";
import { principalOf } from "../controllers";
import { CredentialTripwire } from "../credential-tripwire";
import { generateDeviceKey } from "../device-keys";
import { askDirectoryAt } from "../directory-requests";
import { HostDirectoryStore } from "../directory-store";
import { ensureHostIdentity, openHostStateDb } from "../host-db";
import { composeMacHost } from "../mac-host";
import { loopbackDirectory } from "./directory-fixtures";
import { clock, type Device, LOGO, Recorder, standInRelay, turnOf } from "./example-frames";
import { git } from "./people-fixtures";
import { posixOnly } from "./profile-fixtures";

vi.mock("node:crypto", async original => (await import("./repeatable-random")).repeatable(await original()));

/** The engine's own parts that stand before the agent's program. Everything behind them is the program. */
type Engine = {
  agents: {
    events: {
      onSessionUpdate(agent: string, notification: { sessionId: string; update: SessionUpdate }): void;
      onPermissionRequest(agent: string, id: string, request: RequestPermissionRequest): void;
      onQuestionRequest(agent: string, id: string, request: QuestionRequest): void;
    };
    ensureAgent(): Promise<unknown>; newSession(): Promise<unknown>; prompt(): Promise<unknown>; cancel(): Promise<void>;
    answerPermission(): boolean; answerQuestion(): boolean;
  };
  agentSpawnOpts(): Promise<unknown>;
  localOrchestration: { ports: LocalEnginePorts };
  clearBusy(): void;
};

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });
const ONCE: PermissionOption[] = [{ optionId: "yes", name: "Allow", kind: "allow_once" }, { optionId: "no", name: "Deny", kind: "reject_once" }];
const ALWAYS: PermissionOption = { optionId: "always", name: "Always allow npm test", kind: "allow_always" };
const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

posixOnly("records what a paired Mac answers", async () => {
  clock.tick(0);
  const parent = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "example-"))), root = path.join(parent, "app"), repo = path.join(parent, "web");
  cleanups.push(() => fs.rmSync(parent, { recursive: true, force: true }));
  for (const folder of [root, repo]) fs.mkdirSync(folder);
  git(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "README.md"), "shared\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "base");
  git(parent, "clone", "-q", "--bare", repo, "origin.git");
  git(repo, "remote", "add", "origin", path.join(parent, "origin.git"));
  git(repo, "fetch", "-q");

  // The Mac's own engine, with a stand-in for the agent's program.
  vi.stubEnv("ZEROS_WORKSPACES_DIR", path.join(root, "workspaces"));
  setZerosDbPathForTesting(path.join(root, "zeros.db"));
  cleanups.push(() => { setAgentControlAvailability(initialAgentControlAvailability()); closeZerosDb(); setZerosDbPathForTesting(null); fs.rmSync(engineRuntimeDir(root), { recursive: true, force: true }); });
  upsertRepoByRoot({ repoRoot: repo, name: "web" });
  setAgentControlAvailability({ ...initialAgentControlAvailability(), localOrchestration: true });
  const engine = new ZerosEngine({ root, port: 31_900 }) as unknown as Engine, { ports } = engine.localOrchestration, session = uuid(900);
  cleanups.push(() => engine.clearBusy());
  const ends: Array<(reason: "end_turn" | "cancelled") => void> = [];
  vi.spyOn(engine, "agentSpawnOpts").mockResolvedValue({ cwd: repo, env: {} });
  vi.spyOn(ports, "agentConnection").mockReturnValue({ connected: true } as never);
  vi.spyOn(engine.agents, "ensureAgent").mockResolvedValue({});
  vi.spyOn(engine.agents, "newSession").mockResolvedValue({ executionId: session, sessionId: session, modes: { currentModeId: "default", availableModes: [] } });
  vi.spyOn(engine.agents, "prompt").mockImplementation(() => new Promise(resolve => ends.push(stopReason => resolve({ stopReason }))));
  vi.spyOn(engine.agents, "cancel").mockImplementation(async () => ends.at(-1)!("cancelled"));
  vi.spyOn(engine.agents, "answerPermission").mockReturnValue(true);
  vi.spyOn(engine.agents, "answerQuestion").mockReturnValue(true);
  const turn = (count: number) => vi.waitFor(() => expect(ends).toHaveLength(count), { timeout: 10_000, interval: 5 });
  const update = (change: SessionUpdate) => engine.agents.events.onSessionUpdate("claude", { sessionId: session, update: change });
  const says = (text: string) => update({ sessionUpdate: "agent_message_chunk", messageId: `answer-${ends.length}`, content: { type: "text", text } } as SessionUpdate);

  const made = [await createWorkspace({ repoRoot: repo })];
  clock.tick();
  made.push(await createWorkspace({ repoRoot: repo }));
  const [workspaceId, other] = made.map(row => getWorkspaceById(row.workspaceId)!.canonicalId!) as [string, string], checkout = made[0]!.path;
  const repositoryId = projectForRoot(repo)!.canonicalId;

  // This Mac as its owner paired it, with one device let in.
  const db = openHostStateDb(path.join(root, "host.db"), { bootId: uuid(300) });
  cleanups.push(() => db.close());
  const identity = ensureHostIdentity(db), signer = generateDeviceKey().signer, deviceKey = generateDeviceKey().signer.publicKey, owner = uuid(301), machineId = uuid(302);
  const member = { accountId: owner, name: "Sam Example", role: "member" as const, trusted: false, fullTerminal: false, git: null, projects: [] };
  const plane = await loopbackDirectory({ ...identity, hostKey: signer.publicKey }, {
    revision: 1, maxAgeMs: null, projects: [], members: [{ ...member, devices: [] }],
    machine: { machineId, kind: "personal", ownerId: owner, trustedPeople: false, offlineHistory: "prohibited" },
  });
  cleanups.push(() => plane.close());
  new HostDirectoryStore(db).enroll({ machineId, origin: plane.origin, trust: plane.trust, personalOwner: owner }, Date.now());
  const relay = standInRelay(() => signer);
  const mac = composeMacHost({
    db, identity, signer, bootId: uuid(300), root, runtimeDir: root, relay: () => relay.listener, doubted: () => {}, askDirectory: askDirectoryAt(plane.origin),
    accountId: owner, currentAccount: () => owner, projects: () => "all", ports, tripwire: new CredentialTripwire(() => {}),
  });
  cleanups.push(() => mac.stop());
  const principal = principalOf(mac.controllers.register({ deviceKey, displayName: "Sam's device", repositories: { [repositoryId]: ["read", "run-agent"] } }));
  await mac.start();
  plane.publish({ members: [{ ...member, devices: [deviceKey] }] });
  await vi.waitFor(() => expect(mac.directory.refusal(principal.controllerId)).toBeNull(), { timeout: 5_000, interval: 10 });

  /** After a turn ends, the Mac's own window goes first for two seconds. */
  const windowFirst = () => new Promise(resolve => setTimeout(resolve, 2_100));
  const asks = (number: number) => engine.agents.events.onPermissionRequest("claude", uuid(800 + number),
    { sessionId: session, toolCall: { toolCallId: `tool-${number}`, title: "Bash", kind: "execute", rawInput: { command: "npm test" } }, options: [...ONCE, ALWAYS] } as RequestPermissionRequest);

  // One workspace with work in each state that Git knows.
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

  const recorder = new Recorder("a paired Mac", "example-frames-mac.test.ts"), device: Device = relay.device(principal, recorder);
  const first = ["authority", "agent-sessions", "transcript-binding", "repository-preparation", "grant-updates", "operation-catalog", "relay-recovery", "publish-requests"];
  const second = ["questions", "agent-modes", "permission-options", "chat-rewinds", "chat-focus", "question-notes", "interruptions"];
  const known = (to: Device) => recorder.unshown(async () => {
    for (const announce of [first, second]) await to.read("", "session.capabilities", { announce }, undefined, ["access", "grant"]);
  });
  await device.read("what this device can read, the first eight", "session.capabilities", { announce: first }, undefined, ["access", "grant"]);
  await device.read("what this device can read, the rest", "session.capabilities", { announce: second }, undefined, ["access", "grant"]);
  await device.read("which calls this computer answers", "session.operations", {});
  await device.frame("everything as it is now", { type: "snapshot" });
  const chat = uuid(1), elsewhere = uuid(2);
  await device.read("the workspaces", "workspace.list", {});
  await device.read("one workspace", "workspace.get", {}, workspaceId);
  await device.operate("a new chat", "chats.upsert", uuid(101), { chat: { chatId: chat, title: "Sort the prices", agentId: "claude" } }, workspaceId);
  await device.hears("the list of chats changed in a workspace", "access");
  await device.operate("a new chat in another workspace", "chats.upsert", uuid(102), { chat: { chatId: elsewhere, agentId: "claude" } }, other);
  await device.hears("the list of chats changed in the other workspace", "access");
  await device.read("the chats of a workspace", "chats.list", {}, workspaceId);

  // A turn. What the agent says and does isn't sent: a device that reads the chat hears that it changed, and asks (below).
  await device.operate("a message", "AGENT_PROMPT", uuid(103), { chatId: chat, prompt: "Sort the price list by name." }, workspaceId);
  await device.hears("a message, and its turn begins", "event.message");
  await device.hears("a turn is running", "event.text");
  await turn(1);
  asks(1);
  const allowed = await device.hears("an approval", "prompt-pending", "event.permission");
  await device.frame("what waits for an answer", { type: "pending" });
  await device.answer("yes, once", allowed, { decision: "allow" });
  await device.refusedAnswer("a second answer to an approval that's over", allowed, { decision: "deny" });
  asks(2);
  const denied = await device.hears("another approval", "prompt-pending", "event.permission");
  await device.refusedAnswer("always, which this kind of computer never offers", denied, { optionId: "always" });
  await device.answer("no", denied, { decision: "deny" });
  engine.agents.events.onQuestionRequest("claude", uuid(803), { sessionId: session, questionId: uuid(803), nativeRequestId: "question-1", source: "native_rpc", blocking: true, questions: [
    { id: "order", prompt: "Which order?", allowOther: true, multiSelect: false, options: [{ id: "up", label: "A to Z", description: "Apple comes first." }, { id: "down", label: "Z to A" }] },
    { id: "files", prompt: "Which lists?", allowOther: false, multiSelect: true, options: [{ id: "fruit", label: "Fruit" }, { id: "bread", label: "Bread" }] },
  ] } as QuestionRequest);
  const question = await device.hears("two questions at once", "prompt-pending", "event.question");
  await device.answer("the answers to both questions", question, { answers: [{ choices: [0] }, { choices: [0, 1] }] });

  // What comes while an agent works.
  await device.refusedOperate("a word into the running turn, which this kind of computer doesn't take", "AGENT_STEER", uuid(104), { chatId: chat, turnId: turnOf(allowed), prompt: "Keep the old order in a comment." }, workspaceId);
  await device.operate("a message while the agent works: it waits", "AGENT_PROMPT", uuid(105), { chatId: chat, prompt: "Then add cherries." }, workspaceId);
  await device.operate("another one, which waits behind it", "AGENT_PROMPT", uuid(106), { chatId: chat, prompt: "And plums." }, workspaceId);
  await device.read("what waits in a chat", "chats.queue", { chatId: chat }, workspaceId);
  await device.operate("take a waiting message back", "AGENT_UNQUEUE", uuid(107), { chatId: chat, operationId: uuid(106) }, workspaceId);
  await device.operate("stop the agent: what waits doesn't start", "AGENT_CANCEL", uuid(108), { chatId: chat, turnId: turnOf(allowed) }, workspaceId);
  await device.hears("a stopped turn ends", "event.done");
  await device.read("a chat that someone stopped", "chats.queue", { chatId: chat }, workspaceId);
  await device.operate("let what waits go on", "AGENT_RESUME_QUEUE", uuid(109), { chatId: chat }, workspaceId);
  await device.hears("a waiting message begins its turn", "event.message");
  await device.hears("the turn of a waiting message is running", "event.text");
  await turn(2);
  says("Cherries are in the list.");
  ends.at(-1)!("end_turn");
  await device.hears("a turn ends", "event.done");
  await device.operate("a message right after a turn ended: it waits, because the Mac's own window goes first for two seconds", "AGENT_PROMPT", uuid(118), { chatId: chat, prompt: "Thank you. Is it in order?" }, workspaceId);
  await device.hears("the message that waited begins its turn", "event.message");
  await device.hears("the turn of the message that waited is running", "event.text");
  await turn(3);
  ends.at(-1)!("end_turn");
  await device.hears("a turn ends without a word", "event.done");

  // Files of a message.
  const photo = { attachmentId: uuid(201), name: "shop.png", mimeType: "image/png", size: LOGO.length, digest: sha256(LOGO), encoding: "base64" };
  await device.operate("the first piece of a file", "chats.attach", uuid(110), { ...photo, offset: 0, base64: LOGO.subarray(0, 40).toString("base64") }, workspaceId);
  await device.operate("its last piece", "chats.attach", uuid(111), { ...photo, offset: 40, base64: LOGO.subarray(40).toString("base64") }, workspaceId);
  const fruit = Buffer.from("apple\npear\n");
  await device.operate("a whole file in one piece", "chats.attach", uuid(112), { attachmentId: uuid(202), name: "fruit.txt", mimeType: "text/plain", size: fruit.length,
    digest: sha256(fruit), encoding: "base64", offset: 0, base64: fruit.toString("base64") }, workspaceId);
  await device.operate("take a file away that no message names", "chats.detach", uuid(113), { attachmentId: uuid(202) }, workspaceId);
  await windowFirst();
  await device.operate("a message with a file", "AGENT_PROMPT", uuid(114), { chatId: chat, prompt: "Put this picture on the front page.", attachments: [uuid(201)] }, workspaceId);
  await device.hears("the turn of a message with a file is running", "event.text");
  await turn(4);
  ends.at(-1)!("end_turn");
  await device.hears("the turn with the file ends", "event.done");
  await device.read("which files came with which message", "chats.attachments", { operationIds: [uuid(103), uuid(114)] }, workspaceId);
  await device.read("the first piece of a message's file", "chats.attachment", { attachmentId: uuid(201), offset: 0, maxBytes: 40 }, workspaceId);
  await device.read("the last piece of a message's file", "chats.attachment", { attachmentId: uuid(201), offset: 40, maxBytes: 40 }, workspaceId);

  // What the work changed, and the project's files.
  await device.read("the changed files", "git.status", {}, workspaceId);
  await device.read("how many files changed", "git.changeCounts", {}, workspaceId);
  await device.read("how many lines changed", "git.changeLineCounts", {}, workspaceId);
  await device.read("what changed", "git.diff", {}, workspaceId);
  await device.read("what changed in one file", "git.diff", { path: "README.md" }, workspaceId);
  await device.read("the files of the project", "checkout.list", {}, workspaceId);
  await device.read("a file as text", "checkout.read", { path: "src/prices.ts" }, workspaceId);
  await device.read("the first piece of a file of the project", "checkout.read", { path: "logo.png", encoding: "base64", maxBytes: 40, offset: 0 }, workspaceId);
  await device.read("the last piece of a file of the project", "checkout.read", { path: "logo.png", encoding: "base64", maxBytes: 40, offset: 40 }, workspaceId);

  // What it doesn't answer.
  await device.refusedRead("a call that this kind of computer doesn't answer", "messages.window", { chatId: chat }, workspaceId);
  await device.refusedRead("search, which this kind of computer doesn't answer", "messages.search", { query: "cherries" }, workspaceId);
  await device.refusedRead("a field that doesn't exist", "chats.list", { newest: true }, workspaceId);
  await device.refusedRead("a chat that isn't in this workspace", "chats.history", { chatId: elsewhere, limit: 20 }, workspaceId);
  await device.refusedOperate("a message to a chat that isn't in this workspace", "AGENT_PROMPT", uuid(115), { chatId: elsewhere, prompt: "Hello?" }, workspaceId);
  await device.refusedRead("a file that Git ignores", "checkout.read", { path: ".env" }, workspaceId);
  await device.refusedRead("a file that isn't in Git", "checkout.read", { path: "notes.txt" }, workspaceId);
  await device.refusedRead("a file outside the folder", "checkout.read", { path: "../other/README.md" }, workspaceId);
  await device.refusedOperate("a message that names a file which isn't there", "AGENT_PROMPT", uuid(116), { chatId: chat, prompt: "And this one.", attachments: [uuid(203)] }, workspaceId);
  await device.operate("the same message again, because its answer got lost", "AGENT_PROMPT", uuid(103), { chatId: chat, prompt: "Sort the price list by name." }, workspaceId);
  await device.refusedOperate("the same operation ID with other content", "AGENT_PROMPT", uuid(103), { chatId: chat, prompt: "Something else." }, workspaceId);

  // The line breaks while an agent works.
  await windowFirst();
  let last!: RemoteEventCursor;
  await recorder.unshown(async () => {
    await device.operate("", "AGENT_PROMPT", uuid(117), { chatId: chat, prompt: "Run the tests." }, workspaceId);
    ({ cursor: last } = await device.hears("", "event.text") as unknown as { cursor: RemoteEventCursor });
  });
  await turn(5);
  await device.done();
  device.close();
  asks(4);
  await vi.waitFor(async () => expect(await mac.adapter.pendingRequests(principal)).toMatchObject({ result: { requests: [{}] } }), { timeout: 10_000, interval: 10 });
  const back = relay.device(principal, recorder);
  await known(back);
  await back.refusedFrame("back with a place from before this computer started again", { type: "resume", bootId: uuid(303), cursor: { ...last, bootId: uuid(303) } });
  await back.frame("back after the line broke, with what was missed", { type: "resume", bootId: last.bootId, cursor: last });

  // A chat as it is kept on this Mac. From here on this connection hears when it changes, and asks what is new.
  type Page = { cursor: string; rows: { msgId: string }[] };
  const page = await back.read("the newest messages of a chat", "chats.history", { chatId: chat, limit: 2 }, workspaceId) as Page;
  await back.read("older messages of a chat", "chats.history", { chatId: chat, limit: 20, beforeMsgId: page.rows[0]!.msgId }, workspaceId);
  await back.withoutIt("messages before one that's gone", "chats.history", { chatId: chat, limit: 20, beforeMsgId: "gone" }, workspaceId);
  await back.withoutIt("what is new since a place this computer no longer knows", "chats.historyChanges", { chatId: chat, since: "A".repeat(32) }, workspaceId);
  says("The tests pass.");
  await back.hears("a chat changed: the agent wrote", "event.history");
  const text = await back.read("the agent's new text", "chats.historyChanges", { chatId: chat, since: page.cursor }, workspaceId) as Page;
  update({ sessionUpdate: "tool_call", toolCallId: "read-1", title: "Read", kind: "read", status: "in_progress", locations: [{ path: path.join(checkout, "src/prices.ts") }] } as SessionUpdate);
  await back.hears("a chat changed: the agent used a tool", "event.history");
  await back.read("a tool in a chat", "chats.historyChanges", { chatId: chat, since: text.cursor }, workspaceId);
  await back.done();
  back.close();

  const again = relay.device(principal, recorder);
  await known(again);
  await again.frame("everything as it is now, with a chat that waits for an answer", { type: "snapshot" });
  mac.controllers.revoke(principal.controllerId);
  await again.hears("access has ended", "access-ended");
  await again.done();
  await recorder.matches("paired-mac");
}, 60_000);
