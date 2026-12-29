import { createHash } from "node:crypto";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  FULL, HOST, repoDestination, startHarness, tempDir, uuid, workspaceDestination, type Harness,
} from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import { TransferPacer } from "../checkout-transfer";
import { createPromptFiles } from "../prompt-files";
import type { DeviceDraftAction, DevicePromptAction, DevicePromptsView } from "../device-prompts";
import { RemoteHostsService, type RemoteHostsCaller, type RemoteHostsEvent, type RemoteHostsIdentity } from "../service";
import { pairWithHarness, socketCarrier, testController, type CarrierScript } from "./controller-fixtures";

type Frame = Record<string, unknown>;
const OWNER: RemoteHostsCaller = { contents: 1, document: 1, appWindow: true };
const ACCOUNT: RemoteHostsIdentity = { account: "acct_a", session: "s1" };
const roots: string[] = [], harnesses: Harness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.transport.stop();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const id = (n: number) => uuid(400 + n);

const NOTES = Buffer.from("what the agent should read"), digest = createHash("sha256").update(NOTES).digest("hex");
const notes = (n: number) => ({ attachmentId: id(50 + n), name: "notes.md", mimeType: "text/markdown", size: NOTES.length });
/** A checkout's files, by their ids. */
function checkoutFiles() {
  const there = new Map<string, Buffer>();
  return {
    there,
    async receive(_at: unknown, _device: string, { attachmentId, size }: { attachmentId: string; size: number }, offset: number, bytes: Buffer) {
      const whole = Buffer.concat([(there.get(attachmentId) ?? Buffer.alloc(0)).subarray(0, offset), bytes]);
      there.set(attachmentId, whole);
      return whole.length < size ? { attachmentId, state: "receiving" as const, received: whole.length } : { attachmentId, state: "attached" as const };
    },
    full: () => null,
    discard: (attachmentId: string) => { there.delete(attachmentId); },
    read: async (_at: unknown, { attachmentId }: { attachmentId: string }, offset: number, maxBytes: number) => there.get(attachmentId)?.subarray(offset, offset + maxBytes) ?? null,
    remove: async (_at: unknown, { attachmentId }: { attachmentId: string }) => there.delete(attachmentId),
  };
}

async function world() {
  const dir = tempDir();
  roots.push(dir);
  const files = checkoutFiles();
  const h = await startHarness(dir, { device: {}, sharedTurns: true, files });
  harnesses.push(h);
  const sent: Frame[] = [];
  /** Loses the reply to the next prompt, or to another operation, and everything the host says after it got it. */
  const lose = { on: false, operation: "AGENT_PROMPT", id: null as string | null };
  const script: CarrierScript = {
    outbound: frame => {
      sent.push(frame);
      if (lose.on && frame.type === "operate" && (frame.request as Frame).operation === lose.operation) { lose.on = false; lose.id = String(frame.id); }
    },
    inbound: () => lose.id !== null ? "hold" : "pass",
  };
  const carrier = socketCarrier(() => h.socketPath, undefined, script);
  const c = await testController(carrier, { now: () => h.clock.now, account: ACCOUNT.account });
  roots.push(c.dir);
  await pairWithHarness(h, c, { web: FULL });
  const emitted: RemoteHostsEvent[] = [];
  const account = { key: ACCOUNT as RemoteHostsIdentity | null };
  const start = (controller = c.controller) => {
    const started = new RemoteHostsService({
      controller: () => controller, authorizer: { entitled: () => true }, identity: () => account.key,
      emit: (_owner, event) => emitted.push(event), now: () => h.clock.now,
    });
    started.setEnabled(OWNER, true);
    return started;
  };
  const service = start();
  /** The app was quit, and opened again. */
  const relaunch = async () => {
    service.setEnabled(OWNER, false);
    const again = await testController(carrier, { dir: c.dir, sealing: c.sealing, now: () => h.clock.now, account: ACCOUNT.account });
    return start(again.controller);
  };
  const connect = async () => expect(await service.connect(OWNER, HOST)).toEqual({ ok: true });
  await connect();
  const created = await service.operate(OWNER, HOST, "workspace.create", repoDestination("web"), {});
  const { workspaceId } = created.result as { workspaceId: string };
  const chatId = uuid(313), at = workspaceDestination(workspaceId);
  expect(await service.operate(OWNER, HOST, "chats.upsert", at, { chat: { chatId } })).toMatchObject({ ok: true });
  expect(await service.openWorkspace(OWNER, HOST, workspaceId)).toMatchObject({ ok: true });
  const ask = (action: DevicePromptAction | DeviceDraftAction, caller = OWNER) => service.devicePrompts(caller, { hostId: HOST, workspaceId, chatId }, action);
  const save = (n: number, text = `prompt ${n}`) => ask({ do: "save", operationId: id(n), text });
  const view = async () => {
    await service["prompts"].idle();
    const reply = await ask({ do: "list" });
    if (!reply.ok) throw new Error(reply.reason);
    const { prompts, failed, problem } = reply.result as DevicePromptsView;
    return { here: prompts.map(item => `${item.text}: ${item.state}`), failed: failed.map(item => item.text), ...(problem && { problem }) };
  };
  const offline = async () => {
    const session = service["sessions"].get(HOST)!;
    service.disconnect(OWNER, HOST);
    await session.ended;
  };
  const running = () => [...h.port.turns].filter(([, turn]) => turn.running).map(([turnId]) => turnId);
  const finish = () => h.port.finish(running()[0]!);
  const prompts = () => (h.db.prepare("SELECT body FROM host_transcript WHERE kind = 'user' ORDER BY seq").pluck().all() as string[]);
  const sends = () => sent.filter(frame => frame.type === "operate" && (frame.request as Frame).operation === "AGENT_PROMPT").map(frame => (frame.request as Frame).operationId);
  const waiting = async () => ((await service.read(OWNER, HOST, "chats.queue", at, { chatId })).result as { waiting: { text: string }[] }).waiting.map(item => item.text);
  const attach = (n: number, offset: number, length = NOTES.length) => service.operate(OWNER, HOST, "chats.attach", at,
    { ...notes(n), digest, offset, encoding: "base64", base64: NOTES.subarray(offset, offset + length).toString("base64") });
  return { h, c, files, attach, service, relaunch, account, emitted, ask, save, view, connect, offline, running, finish, prompts, sends, waiting, lose, carrier, at, workspaceId, chatId };
}

it("keeps what is written and not sent, also before its computer answers, and for its own account alone", async () => {
  const w = await world();
  await w.offline();
  const chat = { hostId: HOST, workspaceId: uuid(900), chatId: uuid(901) }, draft = { ok: true, result: { text: "half a sentence" } };
  expect(await w.service.devicePrompts(OWNER, chat, { do: "keep-draft", text: "half a sentence" })).toMatchObject({ ok: true });
  // Nothing of it is a message.
  expect(await w.view()).toEqual({ here: [], failed: [] });
  const again = await w.relaunch();
  // It never opened that workspace, and that computer doesn't know the chat.
  expect(await again.devicePrompts(OWNER, chat, { do: "draft" })).toEqual(draft);
  expect(await again.devicePrompts({ ...OWNER, contents: 2 }, chat, { do: "draft" })).toEqual({ ok: false, reason: "not-authorized" });
  expect(await again.devicePrompts(OWNER, { ...chat, hostId: uuid(902) }, { do: "draft" })).toEqual({ ok: false, reason: "not-connected" });
  w.account.key = { account: "acct_b", session: "s2" };
  expect(await again.devicePrompts(OWNER, chat, { do: "draft" })).toMatchObject({ ok: false });
  w.account.key = ACCOUNT;
  // Files that are there already, first with the words and then alone.
  for (const kept of [{ text: "half a sentence", files: [notes(1), notes(2)] }, { text: "", files: [notes(2)] }]) {
    expect(await again.devicePrompts(OWNER, chat, { do: "keep-draft", ...kept })).toMatchObject({ ok: true });
    expect(await again.devicePrompts(OWNER, chat, { do: "draft" })).toEqual({ ok: true, result: kept });
  }
  expect(await again.devicePrompts(OWNER, chat, { do: "keep-draft", text: "" })).toMatchObject({ ok: true });
  expect(await again.devicePrompts(OWNER, chat, { do: "draft" })).toEqual({ ok: true, result: { text: null } });
  expect(w.sends()).toEqual([]);
});

describe("files that come with a message", () => {
  it("are there before it, and it names them when it is sent, also without a word and after the app was opened again", async () => {
    const w = await world();
    expect(await w.attach(1, 0, 5)).toMatchObject({ ok: true, result: { state: "receiving", received: 5 } });
    expect(await w.attach(1, 5)).toMatchObject({ ok: true, result: { state: "attached" } });
    expect(await w.attach(2, 0)).toMatchObject({ ok: true, result: { state: "attached" } });
    const asked = { attachmentId: id(51), offset: 5, maxBytes: 9 }, part = NOTES.subarray(5, 14).toString("base64");
    expect(await w.service.read(OWNER, HOST, "chats.attachment", w.at, asked)).toMatchObject({ ok: true, result: { size: NOTES.length, offset: 5, base64: part } });
    await w.offline();
    expect(await w.ask({ do: "save", operationId: id(1), text: "Read this", files: [notes(1)] })).toMatchObject({ ok: true });
    expect(await w.ask({ do: "save", operationId: id(2), text: "", files: [notes(2)] })).toMatchObject({ ok: true });
    const again = await w.relaunch(), chat = { hostId: HOST, workspaceId: w.workspaceId, chatId: w.chatId };
    expect(await again.connect(OWNER, HOST)).toEqual({ ok: true });
    await expect.poll(() => w.h.db.prepare("SELECT operation_id, attachment_id FROM host_prompt_attachments ORDER BY operation_id").raw().all())
      .toEqual([[id(1), id(51)], [id(2), id(52)]]);
    expect(w.prompts()).toEqual(["Read this"]);
    // The second one waits there, and this device still says what it is.
    await expect.poll(async () => ((await again.devicePrompts(OWNER, chat, { do: "list" })).result as DevicePromptsView).prompts).toEqual([{ operationId: id(2), text: "", files: [notes(2)], state: "waiting" }]);
  });

  it("come back with a message that its computer refused, because one isn't there any more", async () => {
    const w = await world();
    await w.attach(1, 0);
    expect(await w.ask({ do: "save", operationId: id(1), text: "Read these", files: [notes(1), notes(2)] })).toMatchObject({ ok: true });
    await expect.poll(async () => (await w.view()).failed).toEqual(["Read these"]);
    const { failed, problem } = (await w.ask({ do: "list" })).result as DevicePromptsView;
    expect([failed, problem]).toEqual([[{ operationId: id(1), text: "Read these", files: [notes(1), notes(2)] }], "attachment-missing"]);
    expect(w.prompts()).toEqual([]);
  });

  it("wait for their turn on a relayed line, both ways", async () => {
    const w = await world(), { host } = w.service["sessions"].get(HOST)!, { carrier } = host;
    // The pairing itself isn't relayed, so the line has its own name again once the piece may go.
    const take = vi.spyOn(TransferPacer.prototype, "take").mockImplementation(async () => { Object.assign(host, { carrier }); });
    onTestFinished(() => take.mockRestore());
    const read = () => w.service.read(OWNER, HOST, "chats.attachment", w.at, { attachmentId: id(51), offset: 0, maxBytes: 100 });
    for (const go of [() => w.attach(1, 0), read]) {
      expect(await go()).toMatchObject({ ok: true });
      expect(take).not.toHaveBeenCalled();
      Object.assign(host, { carrier: "relay" });
      expect(await go()).toMatchObject({ ok: true });
      expect(take).toHaveBeenCalledTimes(1);
      take.mockClear();
    }
  });

  describe("and wait on this Mac with it", () => {
    /** A minute without a change passes in a moment, and for every file too. */
    async function waitingFiles() {
      const real = setTimeout, clock = performance.now.bind(performance), w = await world(), folder = join(w.c.profile.root, "message-files"), store = createPromptFiles(w.c.profile.root, w.c.sealing);
      vi.spyOn(globalThis, "setTimeout").mockImplementation(((work: () => void, ms?: number, ...rest: []) => real(work, ms === 60_000 ? 60 : ms, ...rest)) as typeof setTimeout);
      let passed = 0;
      vi.spyOn(performance, "now").mockImplementation(() => clock() + passed);
      onTestFinished(() => { vi.restoreAllMocks(); });
      const names = () => { try { return readdirSync(folder); } catch { return []; } };
      const put = async (n: number, host = HOST) => {
        const writer = (await store.begin(host, notes(n)))!;
        await writer.write(NOTES);
        await writer.finish();
        passed += 120_000;
      };
      const here = () => [1, 2, 3].filter(n => names().some(name => name.includes(notes(n).attachmentId)));
      await w.offline();
      return { ...w, put, here, quiet: () => new Promise(resolve => { real(resolve, 200); }) };
    }

    it("go once their message is deleted, and stay with one that is edited or still waits", async () => {
      const w = await waitingFiles();
      for (const n of [1, 2, 3]) {
        await w.put(n);
        expect(await w.ask({ do: "save", operationId: id(n), text: `prompt ${n}`, files: [notes(n)] })).toMatchObject({ ok: true });
      }
      await w.quiet();
      expect(w.here()).toEqual([1, 2, 3]);
      expect(await w.ask({ do: "cancel", operationId: id(1) })).toMatchObject({ ok: true });
      // Edit takes the message back first. The box saves what it holds a moment later.
      expect(await w.ask({ do: "cancel", operationId: id(2) })).toMatchObject({ ok: true });
      await new Promise(resolve => { setImmediate(resolve); });
      expect(w.here()).toEqual([1, 2, 3]);
      expect(await w.ask({ do: "keep-draft", text: "", files: [notes(2)] })).toMatchObject({ ok: true });
      await expect.poll(w.here).toEqual([2, 3]);
      await w.quiet();
      expect(w.here()).toEqual([2, 3]);
      expect(await w.ask({ do: "keep-draft", text: "without it" })).toMatchObject({ ok: true });
      await expect.poll(w.here).toEqual([3]);
    });

    it("stay when their folder can't be opened, and the app goes on", async () => {
      const w = await waitingFiles(), open = vi.spyOn(w.c.controller, "openPromptFiles").mockImplementation(() => { throw new Error("gone"); });
      await w.put(1);
      await w.save(1);
      await expect.poll(() => open.mock.calls.length).toBeGreaterThan(0);
      expect(w.here()).toEqual([1]);
      expect(await w.view()).toEqual({ here: ["prompt 1: unsent"], failed: [] });
      open.mockRestore();
      await w.save(2);
      await expect.poll(w.here).toEqual([]);
    });

    it("go at the next start when the app was quit right after their message was deleted", async () => {
      const w = await waitingFiles();
      await w.put(1);
      await w.save(1);
      await w.relaunch();
      await expect.poll(w.here).toEqual([]);
    });

    it("go when the person removes the computer, and stay when it only took this device off or is paired again", async () => {
      const w = await waitingFiles();
      for (const n of [1, 2]) await w.ask({ do: "save", operationId: id(n), text: `prompt ${n}`, files: [notes(n)] });
      await w.put(1);
      await w.put(2, uuid(999));
      w.c.controller.accessRevoked(HOST);
      expect(w.here()).toEqual([1, 2]);
      // As pairing again does with what stood there before.
      const alias = w.c.controller.paired()[0]!;
      w.c.controller.forget(HOST);
      expect(w.here()).toEqual([1, 2]);
      w.c.store.add(alias);
      expect(w.service.forget(OWNER, HOST)).toEqual({ ok: true });
      expect(w.here()).toEqual([2]);
    });
  });

  it("leave nothing to look after when a piece got no answer", async () => {
    const w = await world();
    Object.assign(w.lose, { on: true, operation: "chats.attach" });
    const sent = w.attach(1, 0, 5);
    await expect.poll(() => w.files.there.size).toBe(1);
    await w.offline();
    expect(await sent).toMatchObject({ ok: false, reason: "uncertain" });
    expect(w.c.controller.uncertainSends(HOST)).toEqual([]);
    // The same piece again, on the next connection.
    w.lose.id = null;
    await w.connect();
    expect(await w.attach(1, 0, 5)).toMatchObject({ ok: true, result: { state: "receiving", received: 5 } });
  });
});

describe("prompts this device keeps for a chat on another computer", () => {
  it("are saved, edited and taken back without a connection, then sent once each and in order", async () => {
    const w = await world();
    await w.offline();
    for (const n of [1, 2, 3, 4]) expect(await w.save(n)).toMatchObject({ ok: true });
    expect(await w.save(2, "prompt 2, edited")).toMatchObject({ ok: true });
    expect(await w.ask({ do: "cancel", operationId: id(3) })).toMatchObject({ ok: true });
    expect(await w.view()).toEqual({ here: ["prompt 1: unsent", "prompt 2, edited: unsent", "prompt 4: unsent"], failed: [] });
    expect(w.sends()).toEqual([]);

    await w.connect();
    expect(await w.view()).toEqual({ here: ["prompt 2, edited: waiting", "prompt 4: waiting"], failed: [] });
    expect(await w.waiting()).toEqual(["prompt 2, edited", "prompt 4"]);
    for (const left of [["prompt 4: waiting"], []]) {
      w.finish();
      await expect.poll(w.view).toEqual({ here: left, failed: [] });
    }
    expect(w.prompts()).toEqual(["prompt 1", "prompt 2, edited", "prompt 4"]);
    expect(w.sends()).toEqual([id(1), id(2), id(4)]);
    expect(w.emitted.filter(event => event.kind === "prompts").at(-1)).toMatchObject({ hostId: HOST, chatId: w.chatId, prompts: [], failed: [] });
  });

  it("are asked about again after a connection that missed how they ended", async () => {
    const w = await world();
    for (const n of [1, 2, 3]) await w.save(n);
    expect(await w.view()).toEqual({ here: ["prompt 2: waiting", "prompt 3: waiting"], failed: [] });
    await w.offline();
    w.finish();
    await expect.poll(w.prompts).toEqual(["prompt 1", "prompt 2"]);
    expect(await w.view()).toEqual({ here: ["prompt 2: waiting", "prompt 3: waiting"], failed: [] });
    expect(await w.ask({ do: "cancel", operationId: id(3) })).toEqual({ ok: false, reason: "not-connected" });
    await w.connect();
    expect(await w.view()).toEqual({ here: ["prompt 3: waiting"], failed: [] });
  });

  it("are not sent twice when the reply was lost, whatever else waits", async () => {
    const w = await world();
    w.lose.on = true;
    await w.save(1);
    await w.save(2);
    await expect.poll(w.running).toHaveLength(1);
    await w.offline();
    expect(await w.view()).toMatchObject({ here: ["prompt 1: uncertain", "prompt 2: unsent"] });
    w.lose.id = null;
    w.carrier.release();
    await w.connect();
    expect(await w.view()).toEqual({ here: ["prompt 2: waiting"], failed: [] });
    expect(w.sends()).toEqual([id(1), id(2)]);
    expect(w.prompts()).toEqual(["prompt 1"]);
  });

  it.each([["waits there", true], ["has begun there", false]])("leave their computer too when they are taken back before anybody knows that they arrived (%s)", async (_, waits) => {
    const w = await world();
    if (waits) { await w.save(1); await w.view(); }
    w.lose.on = true;
    await w.save(2);
    await expect.poll(() => w.h.db.prepare("SELECT state FROM host_prompt_states WHERE operation_id = ?").pluck().get(id(2))).toBe(waits ? "queued" : "running");
    await w.offline();
    expect(await w.view()).toMatchObject({ here: ["prompt 2: uncertain"] });
    expect(await w.ask({ do: "dismiss", operationId: id(2) })).toMatchObject({ ok: true, result: { prompts: [] } });
    await w.save(3);
    w.lose.id = null;
    w.carrier.release();
    await w.connect();
    expect(await w.view()).toEqual({ here: ["prompt 3: waiting"], failed: [] });
    expect(await w.waiting()).toEqual(["prompt 3"]);
    w.finish();
    await expect.poll(w.prompts).toEqual([waits ? "prompt 1" : "prompt 2", "prompt 3"]);
    expect(w.sends()).toEqual(waits ? [id(1), id(2), id(3)] : [id(2), id(3)]);
  });

  it("leave their computer too when the app was closed before it could tell it", async () => {
    const w = await world();
    await w.save(1); await w.view();
    w.lose.on = true;
    await w.save(2);
    await expect.poll(() => w.h.db.prepare("SELECT state FROM host_prompt_states WHERE operation_id = ?").pluck().get(id(2))).toBe("queued");
    await w.offline();
    expect(await w.ask({ do: "dismiss", operationId: id(2) })).toMatchObject({ ok: true });
    const again = await w.relaunch();
    w.lose.id = null;
    w.carrier.release();
    expect(await again.connect(OWNER, HOST)).toEqual({ ok: true });
    await again["prompts"].idle();
    await expect.poll(() => w.h.db.prepare("SELECT state FROM host_prompt_states WHERE operation_id = ?").pluck().get(id(2))).toBe("dropped");
    again.disconnect(OWNER, HOST);
  });

  it("can be taken back when this device no longer knows them", async () => {
    const w = await world();
    await w.save(1); await w.view();
    const sent = await w.service.operate(OWNER, HOST, "AGENT_PROMPT", w.at, { chatId: w.chatId, prompt: "from elsewhere" }) as { operationId: string };
    expect(await w.waiting()).toEqual(["from elsewhere"]);
    expect(await w.ask({ do: "cancel", operationId: sent.operationId })).toMatchObject({ ok: true });
    expect([await w.waiting(), await w.view()]).toEqual([[], { here: [], failed: [] }]);
  });

  it("can be taken back while they wait there, and not once they started", async () => {
    const w = await world();
    for (const n of [1, 2, 3]) await w.save(n);
    await w.view();
    expect(await w.ask({ do: "cancel", operationId: id(2) })).toMatchObject({ ok: true });
    expect(await w.waiting()).toEqual(["prompt 3"]);
    expect(await w.ask({ do: "cancel", operationId: id(1) })).toEqual({ ok: false, reason: "superseded" });
    expect(await w.view()).toEqual({ here: ["prompt 3: waiting"], failed: [] });
    // Taken back from the host by someone else: the text comes back here.
    expect(await w.service.operate(OWNER, HOST, "AGENT_UNQUEUE", w.at, { chatId: w.chatId, operationId: id(3) })).toMatchObject({ result: { removed: true } });
    await expect.poll(w.view).toEqual({ here: [], failed: ["prompt 3"] });
    expect(await w.ask({ do: "dismiss", operationId: id(3) })).toMatchObject({ ok: true });
    expect(await w.view()).toEqual({ here: [], failed: [] });
  });

  it("take other words while they wait there, in the same place, and nothing of it comes back as not sent", async () => {
    const w = await world();
    for (const n of [1, 2, 3]) await w.save(n);
    await w.view();
    expect(await w.ask({ do: "change", operationId: id(2), text: "prompt 2, changed" })).toMatchObject({ ok: true, result: { prompts: [{ text: "prompt 2, changed", state: "waiting", replaces: id(2) }, { text: "prompt 3" }], failed: [] } });
    expect([await w.waiting(), await w.view()]).toEqual([["prompt 2, changed", "prompt 3"], { here: ["prompt 2, changed: waiting", "prompt 3: waiting"], failed: [] }]);
    // Again, by its new name. The old one is gone.
    const { prompts: [changed] } = (await w.ask({ do: "list" })).result as DevicePromptsView;
    expect(await w.ask({ do: "change", operationId: id(2), text: "too late" })).toEqual({ ok: false, reason: "superseded" });
    expect(await w.ask({ do: "change", operationId: changed!.operationId, text: "prompt 2, once more" })).toMatchObject({ ok: true });
    w.finish();
    await expect.poll(w.prompts).toEqual(["prompt 1", "prompt 2, once more"]);
    expect(await w.view()).toEqual({ here: ["prompt 3: waiting"], failed: [] });
    // Dropped there after it was changed: the new words come back, and not the old ones.
    expect(await w.ask({ do: "change", operationId: id(3), text: "prompt 3, changed" })).toMatchObject({ ok: true });
    const { prompts: [last] } = (await w.ask({ do: "list" })).result as DevicePromptsView;
    expect(await w.service.operate(OWNER, HOST, "AGENT_UNQUEUE", w.at, { chatId: w.chatId, operationId: last!.operationId })).toMatchObject({ result: { removed: true } });
    await expect.poll(w.view).toEqual({ here: [], failed: ["prompt 3, changed"] });
  });

  it("take other words also where they were sent from another device, and none without a connection", async () => {
    const w = await world();
    await w.save(1); await w.view();
    const sent = await w.service.operate(OWNER, HOST, "AGENT_PROMPT", w.at, { chatId: w.chatId, prompt: "from elsewhere" }) as { operationId: string };
    await w.save(2); await w.view();
    expect(await w.ask({ do: "change", operationId: sent.operationId, text: "from here now" })).toMatchObject({ ok: true });
    // Kept here from now on, so its words come back if that computer drops it.
    expect([await w.waiting(), await w.view()]).toEqual([["from here now", "prompt 2"], { here: ["prompt 2: waiting", "from here now: waiting"], failed: [] }]);
    await w.offline();
    expect(await w.ask({ do: "change", operationId: id(2), text: "later" })).toEqual({ ok: false, reason: "not-connected" });
    expect((await w.view()).here).toContain("prompt 2: waiting");
  });

  it("keep the files that are left when they are changed, and stay the same message after the app's restart", async () => {
    const w = await world();
    for (const n of [1, 2]) await w.attach(n, 0);
    await w.save(1);
    expect(await w.ask({ do: "save", operationId: id(2), text: "Read these", files: [notes(1), notes(2)] })).toMatchObject({ ok: true });
    await w.view();
    const change = async (operationId: string, text: string, files?: ReturnType<typeof notes>[]) => {
      const reply = await w.ask({ do: "change", operationId, text, ...(files && { files }) });
      expect(reply).toMatchObject({ ok: true });
      const [{ operationId: next, ...shown }] = (reply.result as DevicePromptsView).prompts as [DevicePromptsView["prompts"][number]];
      return { next, shown, there: w.h.db.prepare("SELECT attachment_id FROM host_prompt_attachments WHERE operation_id = ?").pluck().all(next) };
    };
    const one = await change(id(2), "Read this", [notes(2)]);
    expect([one.shown, one.there]).toEqual([{ text: "Read this", files: [notes(2)], replaces: id(2), state: "waiting" }, [id(52)]]);
    // Nothing names the other one any more.
    expect(await w.service.operate(OWNER, HOST, "chats.detach", w.at, { attachmentId: id(51) })).toMatchObject({ result: { detached: true } });
    const none = await change(one.next, "Read nothing", []);
    expect([none.shown, none.there]).toEqual([{ text: "Read nothing", files: [], replaces: one.next, state: "waiting" }, []]);
    // Its computer is asked for it by what was sent, and that has to be the very same.
    await w.offline();
    const again = await w.relaunch();
    expect(await again.connect(OWNER, HOST)).toEqual({ ok: true });
    const listed = async () => (await again.devicePrompts(OWNER, { hostId: HOST, workspaceId: w.workspaceId, chatId: w.chatId }, { do: "list" })).result;
    await expect.poll(listed).toBeDefined();
    await again["prompts"].idle();
    const after = await listed();
    expect(after).toMatchObject({ prompts: [{ operationId: none.next, state: "waiting" }], failed: [] });
    expect(after).not.toHaveProperty("problem");
    w.finish();
    await expect.poll(w.prompts).toEqual(["prompt 1", "Read nothing"]);
  });

  it("start before this device has heard that they were changed", async () => {
    const w = await world();
    for (const n of [1, 2]) await w.save(n);
    await w.view();
    const changed = w.service["prompts"]["deps"].change.bind(w.service["prompts"]["deps"]);
    // The turn before it ends in the moment the change is saved there.
    vi.spyOn(w.service["prompts"]["deps"], "change").mockImplementation(async (...args) => { const reply = await changed(...args); w.finish(); await expect.poll(w.prompts).toHaveLength(2); return reply; });
    expect(await w.ask({ do: "change", operationId: id(2), text: "prompt 2, changed" })).toMatchObject({ ok: true });
    await expect.poll(w.view).toEqual({ here: [], failed: [] });
    expect(w.prompts()).toEqual(["prompt 1", "prompt 2, changed"]);
  });

  it("join the turn that runs there, or keep their place when it can't take them", async () => {
    const w = await world(), steer = vi.fn(async () => "queued" as "queued" | "steered");
    Object.assign(w.h.port, { steerTurn: steer });
    for (const n of [1, 2, 3]) await w.save(n);
    await w.view();
    const turnId = w.running()[0]!;
    expect(await w.ask({ do: "steer", operationId: id(3), turnId })).toEqual({ ok: false, reason: "turn-ended" });
    expect(await w.view()).toEqual({ here: ["prompt 2: waiting", "prompt 3: waiting"], failed: [] });
    steer.mockResolvedValue("steered");
    expect(await w.ask({ do: "steer", operationId: id(3), turnId })).toMatchObject({ ok: true });
    expect([await w.view(), w.prompts()]).toEqual([{ here: ["prompt 2: waiting"], failed: [] }, ["prompt 1", "prompt 3"]]);
    expect(await w.ask({ do: "steer", operationId: id(3), turnId })).toEqual({ ok: false, reason: "superseded" });
    w.finish();
    await expect.poll(w.view).toEqual({ here: [], failed: [] });
  });

  describe("given to a turn whose agent takes them only once its command has ended", () => {
    async function given() {
      const w = await world(), deps = w.service["prompts"]["deps"], steer = deps.steer.bind(deps);
      let answer: ((outcome: "steered" | "queued") => void) | undefined;
      Object.assign(w.h.port, { steerTurn: () => new Promise<"steered" | "queued">(resolve => { answer = resolve; }) });
      for (const n of [1, 2]) await w.save(n);
      await w.view();
      // This device waits for an answer for some seconds only.
      vi.spyOn(deps, "steer").mockImplementation(async (...args) => { void steer(...args); await expect.poll(() => !!answer).toBe(true); return { ok: false, reason: "uncertain" }; });
      const turnId = w.running()[0]!, prompts = async (service = w.service) => {
        const { result } = await service.devicePrompts(OWNER, { hostId: HOST, workspaceId: w.workspaceId, chatId: w.chatId }, { do: "list" });
        const { prompts, failed } = result as { prompts: { operationId: string; state: string; joins?: string }[]; failed: unknown[] };
        return { prompts: prompts.map(({ operationId, state, joins }) => ({ operationId, state, ...(joins && { joins }) })), failed };
      };
      // No error: it's on its way, and says so.
      expect(await w.ask({ do: "steer", operationId: id(2), turnId })).toMatchObject({ ok: true });
      expect(await prompts()).toEqual({ prompts: [{ operationId: id(2), state: "waiting", joins: turnId }], failed: [] });
      return { ...w, prompts, answer: (outcome: "steered" | "queued") => answer!(outcome) };
    }
    const nothing = { prompts: [], failed: [] };

    it("are sent once it has them", async () => {
      const w = await given();
      w.answer("steered");
      await expect.poll(w.prompts).toEqual(nothing);
    });

    it("are sent also when the app was closed meanwhile", async () => {
      const w = await given(), again = await w.relaunch();
      w.answer("steered");
      await expect.poll(() => w.h.db.prepare("SELECT joined_turn IS NOT NULL FROM host_prompt_states WHERE operation_id = ?").pluck().get(id(2))).toBe(1);
      expect(await again.connect(OWNER, HOST)).toEqual({ ok: true });
      await expect.poll(() => w.prompts(again)).toEqual(nothing);
    });

    it("keep their place when the turn ends before it got to them, and then run once", async () => {
      const w = await given();
      w.answer("queued");
      w.finish();
      await expect.poll(w.prompts).toEqual(nothing);
      expect(w.running()).toHaveLength(1);
      expect(w.h.db.prepare("SELECT state, joined_turn FROM host_prompt_states WHERE operation_id = ?").raw().get(id(2))).toEqual(["running", null]);
    });
  });

  it("wait behind a stopped turn until someone resumes", async () => {
    const w = await world();
    for (const n of [1, 2]) await w.save(n);
    await w.view();
    expect(await w.service.operate(OWNER, HOST, "AGENT_CANCEL", w.at, { chatId: w.chatId, turnId: w.running()[0] })).toMatchObject({ ok: true });
    await expect.poll(w.running).toEqual([]);
    expect(await w.view()).toEqual({ here: ["prompt 2: waiting"], failed: [] });
    expect(await w.service.operate(OWNER, HOST, "AGENT_RESUME_QUEUE", w.at, { chatId: w.chatId })).toMatchObject({ result: { resumed: true } });
    await expect.poll(w.view).toEqual({ here: [], failed: [] });
  });

  it("wait there as well when Stop overtook them on their way", async () => {
    const w = await world();
    await w.save(1);
    await w.view();
    let checked!: () => void;
    const checking = new Promise<void>(resolve => { checked = resolve; });
    const open = w.service.openPromptQueue.bind(w.service);
    vi.spyOn(w.service, "openPromptQueue").mockImplementationOnce(async (...args) => { await checking; return open(...args); });
    await w.save(2);
    const stop = { chatId: w.chatId, turnId: w.running()[0], before: [id(2)] };
    expect(await w.service.operate(OWNER, HOST, "AGENT_CANCEL", w.at, stop)).toMatchObject({ ok: true, result: { cancelled: true } });
    await expect.poll(w.running).toEqual([]);
    expect(w.sends()).toEqual([id(1)]);
    checked();
    expect(await w.view()).toEqual({ here: ["prompt 2: waiting"], failed: [] });
    expect(w.prompts()).toEqual(["prompt 1"]);
    expect(await w.service.operate(OWNER, HOST, "AGENT_RESUME_QUEUE", w.at, { chatId: w.chatId })).toMatchObject({ result: { resumed: true } });
    await expect.poll(w.prompts).toEqual(["prompt 1", "prompt 2"]);
  });

  it("stop at a full chat, which hands one back, and follow once there is room", async () => {
    const w = await world();
    await w.offline();
    for (let n = 1; n <= 35; n += 1) expect(await w.save(n)).toMatchObject({ ok: true });
    await w.connect();
    const full = await w.view();
    expect(full).toMatchObject({ failed: ["prompt 34"], problem: "queue-full" });
    expect(full.here.slice(-2)).toEqual(["prompt 33: waiting", "prompt 35: unsent"]);
    w.finish();
    await expect.poll(async () => (await w.view()).here.at(-1), { timeout: 5_000 }).toBe("prompt 35: waiting");
    expect(await w.view()).not.toHaveProperty("problem");
    expect(w.prompts()).toEqual(["prompt 1", "prompt 2"]);
  });

  it("go out once the account was checked again", async () => {
    const w = await world();
    let token: number | null = null;
    vi.spyOn(w.service, "openPromptQueue").mockImplementationOnce(async () => { token = w.service.suspend(); return null; });
    await w.save(1);
    await w.service["prompts"].idle();
    expect(w.sends()).toEqual([]);
    w.service.resume(token!);
    await expect.poll(w.running).toHaveLength(1);
    expect(await w.view()).toEqual({ here: [], failed: [] });
  });

  it("go out after the app was opened again, once its computer connects and with no workspace open", async () => {
    const w = await world();
    for (const n of [1, 2]) await w.save(n);
    await w.view();
    await w.offline();
    await w.save(3);
    expect(w.prompts()).toEqual(["prompt 1"]);
    const again = await w.relaunch();
    expect(await again.connect(OWNER, HOST)).toEqual({ ok: true });
    await expect.poll(w.sends).toEqual([id(1), id(2), id(3)]);
    await expect.poll(() => again.read(OWNER, HOST, "chats.queue", w.at, { chatId: w.chatId })).toMatchObject({ result: { waiting: [{ text: "prompt 2" }, { text: "prompt 3" }] } });
    w.finish();
    await expect.poll(w.prompts).toEqual(["prompt 1", "prompt 2"]);
    await expect.poll(() => w.emitted.filter(event => event.kind === "prompts").at(-1)).toMatchObject({ prompts: [{ text: "prompt 3", state: "waiting" }] });
    expect(w.sends()).toEqual([id(1), id(2), id(3)]);
  });

  it("belong to the app's own window and account, and to a workspace it opened", async () => {
    const w = await world();
    await w.offline();
    await w.save(1);
    expect(await w.ask({ do: "list" }, { ...OWNER, contents: 2 })).toEqual({ ok: false, reason: "not-authorized" });
    const elsewhere = { hostId: HOST, workspaceId: uuid(999), chatId: w.chatId };
    expect(await w.service.devicePrompts(OWNER, elsewhere, { do: "list" })).toEqual({ ok: false, reason: "not-connected" });
    w.account.key = { account: "acct_b", session: "s2" };
    expect(await w.ask({ do: "list" })).toEqual({ ok: false, reason: "not-authorized" });
    w.account.key = { ...ACCOUNT, session: "s3" };
    w.service.accountChanged();
    w.service.setEnabled(OWNER, true);
    expect(await w.view()).toEqual({ here: ["prompt 1: unsent"], failed: [] });
  });
});
