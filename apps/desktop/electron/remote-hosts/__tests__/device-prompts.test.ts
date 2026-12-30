import { createHash } from "node:crypto";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  FULL, HOST, repoDestination, startHarness, tempDir, uuid, workspaceDestination, type Harness,
} from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import { TransferPacer } from "../checkout-transfer";
import { createPromptFiles } from "../prompt-files";
import { WorkspaceStorageError } from "../workspace-storage";
import type { DeviceDraftAction, DevicePromptAction, DevicePromptsView } from "../device-prompts";
import type { FileStanding } from "../prompt-uploads";
import type { AttachmentPiece, DeviceFileAction, MessageFile } from "../../../shared/remote-attachment-contract";
import { UPLOADS_PER_DEVICE } from "../../../shared/remote-checkout-contract";
import { RemoteHostsService, type RemoteHostsCaller, type RemoteHostsEvent, type RemoteHostsIdentity } from "../service";
import { type fixtureSealing, pairWithHarness, socketCarrier, testController, type CarrierScript } from "./controller-fixtures";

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
/** A checkout's files, by their ids. As a real one it takes only so many half sent. */
function checkoutFiles() {
  const there = new Map<string, Buffer>(), half = new Set<string>(), most = { half: 0 }, isFull = (attachmentId: string) => !half.has(attachmentId) && half.size >= UPLOADS_PER_DEVICE;
  return {
    there, half, most,
    async receive(_at: unknown, _device: string, { attachmentId, size }: { attachmentId: string; size: number }, offset: number, bytes: Buffer) {
      // With no bytes it only says how far it got.
      if (!bytes.length && there.has(attachmentId)) offset = there.get(attachmentId)!.length;
      const whole = Buffer.concat([(there.get(attachmentId) ?? Buffer.alloc(0)).subarray(0, offset), bytes]);
      if (whole.length < size && isFull(attachmentId)) return null;
      there.set(attachmentId, whole);
      half[whole.length < size ? "add" : "delete"](attachmentId);
      most.half = Math.max(most.half, half.size);
      return whole.length < size ? { attachmentId, state: "receiving" as const, received: whole.length } : { attachmentId, state: "attached" as const };
    },
    full: (_device: string, { attachmentId }: { attachmentId: string }) => isFull(attachmentId) ? "theirs" as const : null,
    discard: (attachmentId: string) => { if (half.delete(attachmentId)) there.delete(attachmentId); },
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
  return { h, c, sent, files, attach, service, relaunch, account, emitted, ask, save, view, connect, offline, running, finish, prompts, sends, waiting, lose, carrier, at, workspaceId, chatId };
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

  describe("that were put here", () => {
    const BIG = Buffer.alloc(2 * 1024 * 1024 + 5, "a line\n"), big = (n: number) => ({ attachmentId: id(70 + n), name: "log.txt", mimeType: "text/plain", size: BIG.length });
    /** As a window hands a file over. */
    async function desk() {
      const w = await world(), place = { hostId: HOST, workspaceId: w.workspaceId };
      const put = async (n: number, bytes = NOTES, service = w.service) => {
        const file = bytes === BIG ? big(n) : notes(n), step = (action: DeviceFileAction) => service.deviceFiles(OWNER, place, action);
        const begun = await step({ do: "begin", file });
        if (!begun.ok || (begun.result as { here: boolean }).here) return begun;
        for (let at = 0; at < bytes.length; at += 1024 * 1024) expect(await step({ do: "write", attachmentId: file.attachmentId, base64: bytes.subarray(at, at + 1024 * 1024).toString("base64") })).toMatchObject({ ok: true });
        return step({ do: "finish", attachmentId: file.attachmentId });
      };
      const names = (...numbers: number[]) => numbers.map(notes), send = (n: number, files: MessageFile[], text = `prompt ${n}`) => w.ask({ do: "save", operationId: id(n), text, files });
      const pieces = () => w.sent.filter(frame => frame.type === "operate" && (frame.request as Frame).operation === "chats.attach").map(frame => {
        const { attachmentId, offset, base64 } = frame.params as AttachmentPiece;
        return [Number(attachmentId.slice(-3)) - 450, offset, Buffer.from(base64, "base64").length];
      });
      const went = () => w.h.db.prepare("SELECT operation_id, attachment_id FROM host_prompt_attachments ORDER BY operation_id, position").raw().all();
      const shown = (n: number, file = notes(n)) => w.emitted.filter(event => event.kind === "file" && event.attachmentId === file.attachmentId).map(event => { const { kind: _, hostId: _h, workspaceId: _w, attachmentId: _a, ...standing } = event as FileStanding & Record<string, unknown>; return standing; });
      return { ...w, place, put, names, send, pieces, went, shown, step: (action: DeviceFileAction, service = w.service) => service.deviceFiles(OWNER, place, action) };
    }

    it("wait with it while its computer is away, and go before it, in order and once", async () => {
      const w = await desk();
      await w.offline();
      expect(await w.put(1)).toEqual({ ok: true, result: {} });
      expect(await w.put(2)).toMatchObject({ ok: true });
      await w.send(1, w.names(1));
      await w.send(2, w.names(2), "");
      await w.save(3);
      expect(await w.view()).toEqual({ here: ["prompt 1: unsent", ": unsent", "prompt 3: unsent"], failed: [] });
      expect([w.pieces(), w.sends()]).toEqual([[], []]);
      // The window went, and so did the app.
      const again = await w.relaunch();
      expect(await again.connect(OWNER, HOST)).toEqual({ ok: true });
      await expect.poll(w.sends).toEqual([id(1), id(2), id(3)]);
      await expect.poll(w.went).toEqual([[id(1), id(51)], [id(2), id(52)]]);
      expect(w.files.there.get(id(51))).toEqual(NOTES);
      const order = w.sent.filter(frame => frame.type === "operate").map(frame => (frame.request as Frame).operation).filter(name => name === "chats.attach" || name === "AGENT_PROMPT");
      expect(order.slice(-7)).toEqual(["chats.attach", "chats.attach", "AGENT_PROMPT", "chats.attach", "chats.attach", "AGENT_PROMPT", "AGENT_PROMPT"]);
    });

    it("go as soon as they are here, so the message finds them there", async () => {
      const w = await desk();
      await w.put(1, BIG);
      await expect.poll(() => w.files.there.get(id(71))?.length).toBe(BIG.length);
      await expect.poll(() => w.shown(1, big(1))).toEqual([{ percent: 0 }, { percent: 0 }, { percent: 49 }, { percent: 99 }, {}]);
      const before = w.pieces().length;
      await w.send(1, [big(1)]);
      await expect.poll(w.sends).toEqual([id(1)]);
      expect(w.pieces()).toHaveLength(before);
    });

    it("go once their computer is back also when no message names them yet", async () => {
      const w = await desk();
      await w.offline();
      await w.put(1);
      await w.connect();
      await expect.poll(() => w.files.there.get(id(51))?.equals(NOTES)).toBe(true);
    });

    it("go on where they stood after a lost connection and after the app was quit", async () => {
      const w = await desk(), { receive } = w.files;
      let calls = 0;
      w.files.receive = async (...input) => {
        const progress = await receive(...input);
        // It has the first part, and the line breaks.
        if (++calls === 2) await w.offline();
        return progress;
      };
      await w.put(1, BIG);
      await w.send(1, [big(1)]);
      await expect.poll(() => w.service["sessions"].size).toBe(0);
      expect(await w.view()).toEqual({ here: ["prompt 1: unsent"], failed: [] });
      expect(w.shown(1, big(1)).at(-1)).toEqual({});
      const again = await w.relaunch(), sent = w.pieces().length;
      await again.connect(OWNER, HOST);
      await expect.poll(w.sends).toEqual([id(1)]);
      expect(w.pieces().slice(sent)).toEqual([[21, 0, 0], [21, 1024 * 1024, 1024 * 1024], [21, 2 * 1024 * 1024, 5]]);
      expect(w.files.there.get(id(71))?.equals(BIG)).toBe(true);
    });

    it("don't hold back another chat, nor a smaller file that a message waits for", async () => {
      const w = await desk(), { receive } = w.files, order: string[] = [];
      let more!: () => void;
      const held = new Promise<void>(resolve => { more = resolve; });
      w.files.receive = async (...input) => {
        if (input[4].length) order.push(input[2].attachmentId);
        if (order.length === 1) await held;
        return receive(...input);
      };
      await w.put(1, BIG);
      await w.send(1, [big(1)]);
      await expect.poll(() => order).toEqual([id(71)]);
      const other = uuid(314), chat = { hostId: HOST, workspaceId: w.workspaceId, chatId: other };
      expect(await w.service.operate(OWNER, HOST, "chats.upsert", w.at, { chat: { chatId: other } })).toMatchObject({ ok: true });
      await w.service.devicePrompts(OWNER, chat, { do: "save", operationId: id(8), text: "no file" });
      await expect.poll(w.sends).toEqual([id(8)]);
      await w.put(2);
      await w.service.devicePrompts(OWNER, chat, { do: "save", operationId: id(9), text: "a small one", files: w.names(2) });
      await expect.poll(() => [...w.service["uploads"]["uploads"].values()].map(upload => upload.waiting.length)).toEqual([1, 1]);
      more();
      await expect.poll(w.sends).toEqual([id(8), id(9), id(1)]);
      expect(order).toEqual([id(71), id(52), id(71), id(71)]);
    });

    it("go one after the other when more are sent than their computer takes half sent, and none comes back", async () => {
      const w = await desk(), { receive } = w.files, MB = 1024 * 1024;
      const files = [9, 7, 5, 4, 3].map((mb, n) => ({ bytes: Buffer.alloc(mb * MB, "a line\n"), file: { attachmentId: id(71 + n), name: "log.txt", mimeType: "text/plain", size: mb * MB } }));
      // Each one comes while the first piece of the one before is on its way, and is smaller, so it goes ahead.
      const chats = files.map((_, n) => uuid(620 + n)), comes = files.map(() => { let go = () => {}; const come = new Promise<void>(resolve => { go = resolve; }); return { go, come }; });
      let began = 0;
      w.files.receive = async (...input) => {
        if (input[4].length && !input[3]) await comes[++began]?.come;
        return receive(...input);
      };
      for (const [n, { bytes, file }] of files.entries()) {
        await w.service.operate(OWNER, HOST, "chats.upsert", w.at, { chat: { chatId: chats[n] } });
        await w.step({ do: "begin", file });
        for (let at = 0; at < bytes.length; at += MB) await w.step({ do: "write", attachmentId: file.attachmentId, base64: bytes.subarray(at, at + MB).toString("base64") });
        await w.step({ do: "finish", attachmentId: file.attachmentId });
        expect(await w.service.devicePrompts(OWNER, { ...w.place, chatId: chats[n]! }, { do: "save", operationId: id(n + 1), text: `prompt ${n + 1}`, files: [file] })).toMatchObject({ ok: true });
        await expect.poll(() => [...w.service["uploads"]["uploads"].values()].filter(upload => upload.waiting.length).length).toBe(n + 1);
        // The third one goes on once all are here.
        if (n !== 3) comes[n]!.go();
        if (n < 3) await expect.poll(() => began).toBe(n + 1);
        if (n === 4) comes[3]!.go();
      }
      await expect.poll(() => w.sends().length, { timeout: 25_000 }).toBe(5);
      await w.service["prompts"].idle();
      const failed = await Promise.all(chats.map(async chatId => ((await w.service.devicePrompts(OWNER, { ...w.place, chatId }, { do: "list" })).result as DevicePromptsView).failed));
      expect([failed.flat(), w.files.half.size, w.files.most.half, w.went()]).toEqual([[], 0, UPLOADS_PER_DEVICE - 1, files.map((_, n) => [id(n + 1), id(71 + n)])]);
    }, 30_000);

    it("give their place back when their message is deleted halfway, however often", async () => {
      const w = await desk(), { receive } = w.files;
      let came = 0;
      w.files.receive = async (...input) => {
        if (input[4].length) came++;
        if (input[4].length && input[3]) await new Promise(resolve => setTimeout(resolve, 100));
        return receive(...input);
      };
      for (let n = 1; n <= 5; n++) {
        await w.put(n, BIG);
        await w.send(n, [big(n)]);
        await expect.poll(() => came).toBe(2 * n);
        expect(await w.ask({ do: "cancel", operationId: id(n) })).toMatchObject({ ok: true });
      }
      await w.put(6, BIG);
      await w.send(6, [big(6)]);
      await expect.poll(w.sends).toEqual([id(6)]);
      expect([(await w.view()).failed, w.files.most.half, [...w.files.there.keys()]]).toEqual([[], 1, [id(76)]]);
    });

    it("stop halfway when their message is deleted or left without them, and what comes next goes", async () => {
      for (const change of ["cancel", "save"] as const) {
        const w = await desk(), { receive } = w.files;
        let more!: () => void, began = 0;
        const held = new Promise<void>(resolve => { more = resolve; });
        w.files.receive = async (...input) => {
          if (input[4].length && ++began === 1) await held;
          return receive(...input);
        };
        await w.put(1, BIG);
        await w.send(1, [big(1)]);
        await w.save(2);
        await expect.poll(() => began).toBe(1);
        expect(await w.ask(change === "cancel" ? { do: "cancel", operationId: id(1) } : { do: "save", operationId: id(1), text: "without it" })).toMatchObject({ ok: true });
        await expect.poll(() => w.service["uploads"]["uploads"].size).toBe(0);
        more();
        await expect.poll(w.sends).toEqual(change === "cancel" ? [id(2)] : [id(1), id(2)]);
        // That it stopped is no reason for anything.
        expect(w.emitted.filter(event => event.kind === "prompts" && event.problem !== undefined)).toEqual([]);
        expect([began, w.went()]).toEqual([1, []]);
      }
    });

    it("bring it back to the person when their computer won't take them, and it goes once that one has room", async () => {
      const w = await desk(), { receive } = w.files;
      for (const [error, problem] of [[Object.assign(new Error("full"), { code: "ENOSPC" }), "no-space"], [new Error("broken"), "file-not-sent"]] as const) {
        w.files.receive = async () => { throw error; };
        await w.put(1);
        await w.send(1, w.names(1));
        await expect.poll(w.view).toEqual({ here: [], failed: ["prompt 1"], problem });
        expect(w.shown(1).at(-1)).toEqual({ problem });
        expect(w.sends()).toEqual([]);
        await w.ask({ do: "dismiss", operationId: id(1) });
      }
      w.files.receive = receive;
      await w.send(2, w.names(1));
      await expect.poll(w.sends).toEqual([id(2)]);
      await expect.poll(w.went).toEqual([[id(2), id(51)]]);
      expect(await w.view()).toEqual({ here: [], failed: [] });
    });

    it("go before it also when it was given one more at the last moment", async () => {
      const w = await desk(), uploads = w.service["uploads"], { receive } = w.files, bring = uploads.bring.bind(uploads);
      w.files.receive = async (...input) => {
        if (input[2].attachmentId === id(52)) await new Promise(resolve => setTimeout(resolve, 300));
        return receive(...input);
      };
      await w.put(1);
      vi.spyOn(uploads, "bring").mockImplementationOnce(async (...asked) => {
        const reply = await bring(...asked);
        await w.put(2);
        await w.send(1, w.names(1, 2), "with both");
        return reply;
      });
      await w.send(1, w.names(1));
      await expect.poll(w.sends).toEqual([id(1)]);
      await expect.poll(w.went).toEqual([[id(1), id(51)], [id(1), id(52)]]);
      expect([w.prompts(), await w.view()]).toEqual([["with both"], { here: [], failed: [] }]);
    });

    it("leave their message in its place when only the way there was lost, and the next one alone when it is refused after a removal", async () => {
      const w = await desk(), uploads = w.service["uploads"], { receive } = w.files;
      await w.put(1);
      // The line broke and is back already.
      const bring = vi.spyOn(uploads, "bring").mockResolvedValueOnce({ ok: false, reason: "not-connected" });
      await w.send(1, w.names(1));
      await expect.poll(() => bring.mock.calls.length).toBe(1);
      await expect.poll(w.view).toEqual({ here: ["prompt 1: unsent"], failed: [], problem: "not-connected" });
      let refuse!: () => void;
      const held = new Promise<void>((_, reject) => { refuse = () => reject(Object.assign(new Error("full"), { code: "ENOSPC" })); });
      w.files.receive = async (...input) => { await held; return receive(...input); };
      await w.put(2);
      // The box names it too, so it goes on when the message is taken back.
      await w.ask({ do: "keep-draft", text: "", files: w.names(2) });
      await w.ask({ do: "cancel", operationId: id(1) });
      await w.send(2, w.names(2));
      await w.save(3);
      await expect.poll(() => [...uploads["uploads"].values()].map(upload => upload.waiting.length)).toEqual([1]);
      expect(await w.ask({ do: "cancel", operationId: id(2) })).toMatchObject({ ok: true });
      refuse();
      await expect.poll(w.sends).toEqual([id(3)]);
      expect(await w.view()).toEqual({ here: [], failed: [] });
    });

    it.each(["is taken away", "is another one now"])("don't go round for ever when their workspace %s between two messages", async what => {
      const w = await desk(), service = w.service as unknown as { opened: Map<string, { bindingGeneration: number }>; deliverQueuedPrompt(...input: unknown[]): Promise<unknown> }, deliver = service.deliverQueuedPrompt.bind(service), key = `${HOST}/${w.workspaceId}`;
      await w.offline();
      for (const n of [1, 2]) { await w.put(n); await w.send(n, w.names(n)); }
      let asked = 0;
      service.deliverQueuedPrompt = async (...input) => {
        if (++asked > 20) throw new Error("It never ends");
        const reply = await deliver(...input);
        // Its computer says so just as the first one is there, or a window opens it anew.
        if (asked === 1 && what === "is taken away") service.opened.delete(key);
        else if (asked === 1) service.opened.set(key, { ...service.opened.get(key)!, bindingGeneration: 2 });
        return reply;
      };
      await w.connect();
      await expect.poll(() => asked).toBeGreaterThan(1);
      await w.service["prompts"].idle();
      expect([asked, w.sends()]).toEqual([expect.toSatisfy((times: number) => times < 5), [id(1)]]);
    });

    it("are said to be missing while their computer is away, and leave the word to it once it is there", async () => {
      const w = await desk();
      await w.offline();
      await w.send(1, w.names(1));
      expect(await w.view()).toEqual({ here: ["prompt 1: unsent"], failed: [], problem: "file-gone" });
      await w.put(1);
      expect(await w.view()).toEqual({ here: ["prompt 1: unsent"], failed: [] });
      await w.send(2, w.names(2));
      await w.connect();
      await expect.poll(w.view).toEqual({ here: [], failed: ["prompt 2"], problem: "attachment-missing" });
      expect(w.sends()).toEqual([id(1), id(2)]);
      expect(w.went()).toEqual([[id(1), id(51)]]);
      await w.ask({ do: "dismiss", operationId: id(2) });
      // One that lies only there: nothing is wrong with it, also as long as its message isn't gone.
      await w.attach(3, 0);
      let more!: () => void;
      vi.spyOn(w.service["uploads"], "bring").mockReturnValueOnce(new Promise(resolve => { more = () => resolve({ ok: true }); }));
      await w.send(3, w.names(3));
      expect((await w.ask({ do: "list" })).result).toEqual({ prompts: [{ operationId: id(3), text: "prompt 3", files: [notes(3)], state: "unsent" }], failed: [], deviceId: expect.any(String) });
      more();
      await expect.poll(w.sends).toEqual([id(1), id(2), id(3)]);
    });

    it("go before other words for a message that waits there", async () => {
      const w = await desk();
      await w.save(1);
      await w.save(2);
      expect((await w.view()).here).toEqual(["prompt 2: waiting"]);
      await w.put(1);
      expect(await w.ask({ do: "change", operationId: id(2), text: "with a file", files: w.names(1) })).toMatchObject({ ok: true });
      expect(w.went()).toEqual([[w.sends().at(-1), id(51)]]);
      w.files.receive = async () => { throw Object.assign(new Error("full"), { code: "ENOSPC" }); };
      await w.put(2);
      const changed = (await w.ask({ do: "list" })).result as DevicePromptsView;
      expect(await w.ask({ do: "change", operationId: changed.prompts[0]!.operationId, text: "with two", files: w.names(1, 2) })).toEqual({ ok: false, reason: "no-space" });
      expect((await w.view()).here).toEqual(["with a file: waiting"]);
    });

    it("are taken away there when the person takes them out of the box, but not while a message or another box names them", async () => {
      const w = await desk(), remove = (n: number) => w.step({ do: "remove", attachmentId: notes(n).attachmentId });
      for (const n of [1, 2, 3]) await w.put(n);
      await expect.poll(() => w.files.there.size).toBe(3);
      await w.offline();
      await w.send(1, w.names(1));
      await w.ask({ do: "keep-draft", text: "", files: w.names(2) });
      await w.connect();
      for (const n of [1, 2, 3]) expect(await remove(n)).toEqual({ ok: true, result: {} });
      await expect.poll(() => [...w.files.there.keys()]).toEqual([id(51), id(52)]);
      await expect.poll(w.went).toEqual([[id(1), id(51)]]);
    });

    it("stay there as long as messages change while they are looked through, and are looked through again", async () => {
      const w = await desk(), queue = w.c.controller.openPromptQueue()!, remove = () => w.step({ do: "remove", attachmentId: id(51) });
      let moves = Infinity;
      vi.spyOn(w.c.controller, "openPromptQueue").mockReturnValue({ ...queue, fileIds: async () => ({ ...await queue.fileIds(), unchanged: () => moves-- <= 0 }) });
      await w.put(1);
      await expect.poll(() => w.files.there.has(id(51))).toBe(true);
      expect(await remove()).toEqual({ ok: true, result: {} });
      // It would leave before this one.
      await w.put(2);
      await expect.poll(() => w.files.there.has(id(52))).toBe(true);
      expect(w.files.there.has(id(51))).toBe(true);
      moves = 2;
      await remove();
      await expect.poll(() => w.files.there.has(id(51))).toBe(false);
    });

    it("say why they can't lie here, and nothing to a window once the account is another one", async () => {
      const w = await desk(), store = w.c.controller.openPromptFiles()!, begin = () => w.step({ do: "begin", file: notes(1) });
      vi.spyOn(w.c.controller, "openPromptFiles").mockReturnValue({ ...store, begin: async () => { throw new WorkspaceStorageError("no-space"); } });
      expect(await begin()).toEqual({ ok: false, reason: "no-space-here" });
      vi.mocked(w.c.controller.openPromptFiles).mockReturnValue(store);
      // Its computer takes its time.
      let more!: () => void;
      const slow = new Promise<void>(resolve => { more = resolve; }), { receive } = w.files;
      w.files.receive = async (...input) => { await slow; return receive(...input); };
      for (const n of [1, 2]) await w.put(n);
      const waits = w.step({ do: "bring", files: w.names(1) }), { uploads, leaving } = w.service["uploads"] as unknown as Record<"uploads" | "leaving", Map<string, unknown>>;
      await expect.poll(() => uploads.size).toBe(2);
      let go!: () => void;
      const held = new Promise<void>(resolve => { go = resolve; });
      vi.mocked(w.c.controller.openPromptFiles).mockReturnValue({ ...store, open: async (...of) => { await held; return store.open(...of); }, begin: async (...of) => { await held; return store.begin(...of); } });
      const queue = w.c.controller.openPromptQueue()!;
      vi.spyOn(w.c.controller, "openPromptQueue").mockReturnValue({ ...queue, fileIds: async () => { await held; return queue.fileIds(); } });
      const asked = [w.step({ do: "read", attachmentId: id(51), offset: 0, maxBytes: 9 }), w.step({ do: "begin", file: notes(3) }), w.step({ do: "begin", file: notes(1) }), w.step({ do: "have", attachmentId: id(52) }), w.step({ do: "remove", attachmentId: id(52) })];
      await new Promise(resolve => { setImmediate(resolve); });
      w.service.setEnabled(OWNER, false);
      go();
      expect(await Promise.all([waits, ...asked])).toEqual(Array.from({ length: 6 }, () => ({ ok: false, reason: "host-changed" })));
      // What was begun meanwhile doesn't stay.
      expect([w.service["writers"].size, readdirSync(join(w.c.profile.root, "message-files")).filter(name => name.endsWith(".tmp"))]).toEqual([0, []]);
      // The next account's computer gets none of it.
      expect([uploads.size, leaving.size]).toEqual([0, 0]);
      more();
    });

    it("answer once they are there, for what can't go without them", async () => {
      const w = await desk(), bring = (...files: MessageFile[]) => w.step({ do: "bring", files });
      await w.put(1, BIG);
      expect(await bring(big(1))).toEqual({ ok: true, result: {} });
      expect(w.files.there.get(id(71))?.equals(BIG)).toBe(true);
      await w.offline();
      await w.put(2);
      expect(await bring(notes(2))).toEqual({ ok: false, reason: "not-connected" });
    });

    it("wait while the keychain is locked, and go once it opens", async () => {
      const w = await desk(), { receive } = w.files, sealing = w.c.sealing as ReturnType<typeof fixtureSealing>;
      let go = () => {};
      const held = new Promise<void>(resolve => { go = resolve; });
      w.files.receive = async (...input) => { await held; return receive(...input); };
      // The second one waits for the first one's piece. Meanwhile the keychain locks.
      await w.put(1, BIG);
      await w.put(1);
      sealing.setAvailable(false);
      go();
      await expect.poll(() => w.shown(1).at(-1)).toEqual({ problem: "storage-locked" });
      expect(await w.put(2)).toEqual({ ok: false, reason: "storage-locked" });
      expect(w.files.there.has(id(51))).toBe(false);
      sealing.setAvailable(true);
      expect(await w.step({ do: "have", attachmentId: id(51) })).toEqual({ ok: true, result: { here: true } });
      await expect.poll(() => w.files.there.get(id(51))).toEqual(NOTES);
    });

    it("leave nothing when they are taken out or begun again halfway", async () => {
      const w = await desk(), folder = () => readdirSync(join(w.c.profile.root, "message-files")).filter(name => name.endsWith(".tmp"));
      await w.offline();
      const store = w.c.controller.openPromptFiles()!, closed: number[] = [];
      vi.spyOn(w.c.controller, "openPromptFiles").mockReturnValue({ ...store, begin: async (...of) => {
        const writer = await store.begin(...of);
        return writer && { ...writer, abandon: () => { closed.push(1); return writer.abandon(); } };
      } });
      const half = async () => {
        expect(await w.step({ do: "begin", file: big(1) })).toMatchObject({ result: { here: false } });
        expect(await w.step({ do: "write", attachmentId: id(71), base64: BIG.subarray(0, 1024 * 1024).toString("base64") })).toMatchObject({ ok: true });
      };
      await half();
      await half();
      expect([closed.length, folder().length]).toEqual([1, 1]);
      expect(await w.step({ do: "remove", attachmentId: id(71) })).toEqual({ ok: true, result: {} });
      expect(folder()).toEqual([]);
      expect(await w.step({ do: "finish", attachmentId: id(71) })).toEqual({ ok: false, reason: "unavailable" });
      await w.put(1, BIG);
      expect(await w.step({ do: "have", attachmentId: id(71) })).toEqual({ ok: true, result: { here: true } });
    });

    it("are read here, and end with the window that handed them over", async () => {
      const w = await desk();
      await w.offline();
      await w.put(1);
      const read = (offset: number, attachmentId = id(51)) => w.step({ do: "read", attachmentId, offset, maxBytes: 9 });
      expect(await read(5)).toEqual({ ok: true, result: { base64: NOTES.subarray(5, 14).toString("base64"), size: NOTES.length } });
      expect(await read(0, id(52))).toEqual({ ok: true, result: { base64: null, size: 0 } });
      expect(await w.step({ do: "have", attachmentId: id(51) })).toEqual({ ok: true, result: { here: true } });
      expect(await w.step({ do: "have", attachmentId: id(52) })).toEqual({ ok: true, result: { here: false } });
      const source = { key: "terminal:1", label: "npm test" }, empty = { ...notes(4), size: 0 };
      await w.step({ do: "begin", file: empty, source });
      await w.step({ do: "finish", attachmentId: empty.attachmentId });
      expect(await w.step({ do: "have", attachmentId: empty.attachmentId })).toEqual({ ok: true, result: { here: true, source } });
      expect(await w.step({ do: "begin", file: notes(3) })).toEqual({ ok: true, result: { here: false } });
      const again = await w.relaunch();
      expect(await w.step({ do: "write", attachmentId: id(53), base64: "" }, again)).toEqual({ ok: false, reason: "unavailable" });
      await expect.poll(() => readdirSync(join(w.c.profile.root, "message-files"))).toHaveLength(2);
      expect(await again.deviceFiles({ ...OWNER, contents: 2 }, w.place, { do: "have", attachmentId: id(51) })).toEqual({ ok: false, reason: "not-authorized" });
      expect(await again.deviceFiles(OWNER, { ...w.place, hostId: uuid(902) }, { do: "have", attachmentId: id(51) })).toEqual({ ok: false, reason: "not-connected" });
    });
  });

  describe("and wait on this Mac with it", () => {
    /** A minute passes in a moment, and for every file too. */
    async function waitingFiles() {
      const real = setTimeout, clock = performance.now.bind(performance);
      vi.spyOn(globalThis, "setTimeout").mockImplementation(((work: () => void, ms?: number, ...rest: []) => real(work, ms === 60_000 ? 60 : ms, ...rest)) as typeof setTimeout);
      const w = await world(), folder = join(w.c.profile.root, "message-files"), store = createPromptFiles(w.c.profile.root, w.c.sealing);
      let passed = 0;
      const start = clock();
      vi.spyOn(performance, "now").mockImplementation(() => start + (clock() - start) * 1000 + passed);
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

    it("go also while somebody writes on and on", async () => {
      const w = await waitingFiles();
      await w.put(1);
      await w.ask({ do: "save", operationId: id(1), text: "prompt 1", files: [notes(1)] });
      await w.ask({ do: "cancel", operationId: id(1) });
      let letters = 0;
      const writing = setInterval(() => void w.ask({ do: "keep-draft", text: "x".repeat(++letters) }), 15);
      onTestFinished(() => clearInterval(writing));
      await expect.poll(w.here).toEqual([]);
      expect(letters).toBeGreaterThan(1);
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

    it("go once they were taken out of the box", async () => {
      const w = await waitingFiles();
      await w.put(1);
      expect(await w.service.deviceFiles(OWNER, { hostId: HOST, workspaceId: w.workspaceId }, { do: "remove", attachmentId: id(51) })).toEqual({ ok: true, result: {} });
      expect(w.here()).toEqual([1]);
      await expect.poll(w.here).toEqual([]);
    });

    it.each(["the app was quit", "the person signed in again"])("go at the next start when %s right after their message was deleted", async how => {
      const w = await waitingFiles();
      await w.put(1);
      await w.save(1);
      if (how === "the app was quit") await w.relaunch();
      else for (const on of [false, true]) w.service.setEnabled(OWNER, on);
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
