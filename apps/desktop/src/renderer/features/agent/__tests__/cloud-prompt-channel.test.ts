import { describe, expect, it, vi } from "vitest";
import type { CloudV2Prompt, CloudV2PromptReceipt, CloudV2PromptStatus } from "@zeros/protocol/cloud-v2-prompts";
import { CloudPromptChannel, emptyPromptJournal, promptOwnerKey, type CloudPromptJournal, type CloudPromptOwner, type PromptJournalRecord } from "../cloud-prompt-channel";

const owner: CloudPromptOwner = { backend: "https://api.example.test", accountId: "account-a", organizationId: "11111111-1111-4111-8111-111111111111",
  workspaceId: "22222222-2222-4222-8222-222222222222", chatId: "conversation" };
const prompt = (id: string): CloudV2Prompt => ({ userMessageId: id, chatId: owner.chatId, agentId: "codex", model: "gpt-6-luna", effort: "low",
  prompt: [{ type: "text", text: id }], startedAt: 1, bubble: { displayText: id, retryText: id } });
const defer = <T>() => { let resolve!: (v: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; };

class Journal implements CloudPromptJournal {
  data = new Map<string, PromptJournalRecord>();
  fail = false;
  maxEntries = Infinity;
  async read(key: CloudPromptOwner) { return structuredClone(this.data.get(promptOwnerKey(key)) ?? emptyPromptJournal(key)); }
  async change(key: CloudPromptOwner, update: (record: PromptJournalRecord) => PromptJournalRecord) {
    if (this.fail) throw new Error("Private storage is unavailable");
    const value = update(await this.read(key));
    if (value.entries.length > this.maxEntries) throw new Error("Private storage is full");
    this.data.set(promptOwnerKey(key), structuredClone(value)); return value;
  }
  async owners() { return [...this.data.values()].map(value => value.owner); }
  async erase(key: CloudPromptOwner) { this.data.delete(promptOwnerKey(key)); }
}
function fixture(journal = new Journal(), key = owner) {
  let current = true, epoch = "0", sequence = 0;
  const rows = new Map<string, CloudV2PromptStatus>(), order: string[] = [], changed = vi.fn();
  const api = {
    takeBack: vi.fn(async (_id: string) => true),
    enqueue: vi.fn(async (body: CloudV2Prompt): Promise<CloudV2PromptReceipt> => {
      let row = rows.get(body.userMessageId);
      if (!row) {
        const receipt: CloudV2PromptReceipt = { workspaceId: key.workspaceId, chatId: key.chatId, userMessageId: body.userMessageId,
          epoch, sequence: String(++sequence), acceptedAt: new Date(1).toISOString(), workspaceState: "running" };
        row = { receipt, payload: body, state: "queued", cancelRequested: false }; rows.set(body.userMessageId, row); order.push(body.userMessageId);
      }
      return row.receipt;
    }),
    list: vi.fn(async (after = "0", includePayload = true) => ({ epoch,
      items: [...rows.values()].filter(row => BigInt(row.receipt.sequence) > BigInt(after)).map(row => ({ ...row, payload: includePayload ? row.payload : null })), nextAfter: null as string | null })),
    stop: vi.fn(async (throughEpoch: string) => {
      if (epoch === throughEpoch) { epoch = String(Number(epoch) + 1); for (const row of rows.values()) row.state = "cancelled"; }
      return { chatId: key.chatId, epoch };
    }),
  };
  const make = () => new CloudPromptChannel(key, journal, api, () => current, changed);
  return { journal, api, rows, order, changed, make, channel: make(), retire: () => { current = false; } };
}

describe("durable cloud prompt channel", () => {
  it("sends and restores every member of an attachment group through the durable prompt validator", async () => {
    const f = fixture();
    const group = { id: "group-frames", name: "Video frames" };
    const segments = ["frame.jpg", "timeline.txt"].map((name, index) => ({
      type: "attachment" as const, name, mimeType: index ? "text/plain" : "image/jpeg",
      kind: index ? "text" as const : "image" as const, delivery: "reference" as const,
      diskPath: `.context/local/attachments/att-${index}/${name}`, attachmentId: `att-${index}`, group,
    }));
    const payload = { ...prompt("grouped"), bubble: { displayText: "Review this video", segments } };
    await expect(f.channel.enqueue(async () => payload)).resolves.toBe("grouped");
    await f.channel.flush();
    expect(f.api.enqueue).toHaveBeenCalledWith(payload);
    const restored = f.make();
    await restored.refresh(true);
    expect(restored.snapshot.entries[0]?.payload.bubble?.segments).toEqual(segments);
  });

  it("Stop releases a large-file preparation without waiting for its upload or journaling a late result", async () => {
    const f = fixture(), upload = defer<CloudV2Prompt>();
    await f.channel.enqueue(async () => prompt("running")); await f.channel.flush();
    f.rows.get("running")!.state = "accepted"; await f.channel.refresh();
    const started = vi.fn(() => upload.promise);
    const send = f.channel.enqueue(started, { cancelOnStop: true });
    const refused = expect(send).rejects.toThrow(/cancel/i);
    await vi.waitFor(() => expect(started).toHaveBeenCalledOnce());
    await f.channel.stop(); await refused; await f.channel.flush();
    expect(f.api.stop).toHaveBeenCalledWith("0");
    await f.channel.enqueue(async () => prompt("future")); await f.channel.flush();
    upload.resolve(prompt("cancelled-file")); await Promise.resolve();
    expect(f.channel.snapshot.entries.map(entry => entry.payload.userMessageId)).toEqual(["running", "future"]);
    expect(f.order).toEqual(["running", "future"]);
  });
  it("commits privately before accepting Send, then submits over HTTPS without any live bridge", async () => {
    const f = fixture(); await f.channel.enqueue(async () => prompt("one"));
    expect((await f.journal.read(owner)).entries[0]?.payload).toEqual(prompt("one"));
    expect(f.api.enqueue).not.toHaveBeenCalled();
    await f.channel.flush();
    expect(f.order).toEqual(["one"]); expect(f.channel.snapshot.entries[0]?.receipt?.userMessageId).toBe("one");
  });
  it("never accepts or sends a message whose private transaction failed", async () => {
    const f = fixture(); f.journal.fail = true;
    await expect(f.channel.enqueue(async () => prompt("one"))).rejects.toThrow("storage");
    await f.channel.flush(); expect(f.api.enqueue).not.toHaveBeenCalled();
  });
  it("preserves FIFO across slow attachment preparation and concurrent Send calls", async () => {
    const f = fixture(), file = defer<CloudV2Prompt>();
    const first = f.channel.enqueue(() => file.promise), second = f.channel.enqueue(async () => prompt("two"));
    file.resolve(prompt("one")); await Promise.all([first, second]); await f.channel.flush();
    expect(f.order).toEqual(["one", "two"]);
  });
  it("reuses the same id and bytes after a committed response is lost and the app restarts", async () => {
    const f = fixture(), real = f.api.enqueue.getMockImplementation()!;
    f.api.enqueue.mockImplementationOnce(async body => { await real(body); throw new TypeError("network disconnected"); });
    await f.channel.enqueue(async () => prompt("one")); await f.channel.flush();
    expect(f.channel.snapshot.entries[0]?.phase).toBe("uncertain");
    const reopened = f.make(); await reopened.flush();
    expect(f.order).toEqual(["one"]); expect(f.api.enqueue).toHaveBeenCalledTimes(2);
    expect(f.api.enqueue.mock.calls.map(call => call[0])).toEqual([prompt("one"), prompt("one")]);
    expect(reopened.snapshot.entries[0]?.phase).toBe("saved");
  });
  it("keeps a message over 8 MiB out of the journal and off the network", async () => {
    const f = fixture();
    const payload = { ...prompt("one"), prompt: [{ type: "text" as const, text: "é".repeat(4 * 1024 * 1024) }] };
    await expect(f.channel.enqueue(async () => payload)).rejects.toThrow("This message is too large.");
    await f.channel.flush();
    expect(f.channel.snapshot.entries).toEqual([]);
    expect(f.api.enqueue).not.toHaveBeenCalled();
  });
  it("explains a 413 once and never automatically resends it, even after restart", async () => {
    const f = fixture();
    f.api.enqueue.mockRejectedValueOnce({ status: 413 });
    await f.channel.enqueue(async () => prompt("one"));
    await f.channel.flush();
    expect(f.channel.needsDelivery).toBe(false);
    const reopened = f.make();
    await reopened.flush();
    expect(reopened.snapshot.entries).toMatchObject([{ phase: "refused", failure: "This message is too large." }]);
    expect(f.api.enqueue).toHaveBeenCalledOnce();
  });
  it("keeps a refused message visible and allows later messages to send", async () => {
    const f = fixture(); f.api.enqueue.mockRejectedValueOnce(Object.assign(new Error("private diagnostic"), { status: 409 }));
    await f.channel.enqueue(async () => prompt("one")); await f.channel.enqueue(async () => prompt("two")); await f.channel.flush();
    expect(f.channel.snapshot.entries[0]).toMatchObject({ phase: "refused", payload: prompt("one"), failure: expect.stringMatching(/retry/i) });
    expect(JSON.stringify(f.channel.snapshot)).not.toContain("private diagnostic"); expect(f.order).toEqual(["two"]);
  });
  it("restores a failed workspace refusal without storing diagnostics or replaying it", async () => {
    const f = fixture();
    f.api.enqueue.mockRejectedValueOnce(Object.assign(new Error("private diagnostic"), { status: 409, code: "workspace_unavailable" }));
    await f.channel.enqueue(async () => prompt("one")); await f.channel.flush();
    const restored = f.make();
    await restored.flush();
    expect(restored.snapshot.entries[0]).toMatchObject({ phase: "refused", refusal: { code: "workspace_unavailable" },
      failure: "This message wasn't accepted. Retry to send it again." });
    expect(JSON.stringify(restored.snapshot)).not.toContain("private diagnostic");
    expect(f.api.enqueue).toHaveBeenCalledTimes(1);
  });
  it.each([401, 403])("keeps the access refusal for %i", async status => {
    const f = fixture();
    f.api.enqueue.mockRejectedValueOnce({ status, code: "workspace_unavailable" });
    await f.channel.enqueue(async () => prompt("one")); await f.channel.flush();
    expect(f.channel.snapshot.entries[0]?.failure).toBe("This message wasn't sent. Check your cloud access and retry.");
    expect(f.channel.snapshot.entries[0]?.refusal).toBeUndefined();
  });
  it("keeps the original message for a later send when the queue is full", async () => {
    const f = fixture();
    f.api.enqueue.mockRejectedValueOnce({ status: 429, code: "prompt_outbox_full" });
    await f.channel.enqueue(async () => prompt("one")); await f.channel.flush();
    expect(f.channel.snapshot.entries[0]?.phase).toBe("uncertain");
    await f.channel.flush();
    expect(f.order).toEqual(["one"]);
  });
  it("keeps a shared workspace's 'connect your agent account' refusal with its agent, and never sends it", async () => {
    const f = fixture();
    f.api.enqueue.mockRejectedValueOnce(Object.assign(new Error("Connect your claude account"), { status: 409, code: "agent_login_required", agent: "claude" }));
    await f.channel.enqueue(async () => prompt("one")); await f.channel.flush();
    expect(f.channel.snapshot.entries[0]).toMatchObject({ phase: "refused", refusal: { code: "agent_login_required", agent: "claude" },
      failure: "Connect your Claude account to send messages in this workspace." });
    expect(f.order).toEqual([]);
  });
  it("Creator pays: names whose login is missing (the Creator's, or the sender's own), and a workspace with no Creator", async () => {
    const cases: Array<[Record<string, unknown>, Record<string, unknown>, string]> = [
      [{ code: "agent_login_required", agent: "claude", loginRequiredFrom: "creator" }, { code: "agent_login_required", agent: "claude", loginRequiredFrom: "creator" },
        "The workspace's Creator needs to connect Claude before messages can run here."],
      [{ code: "agent_login_required", agent: "codex", loginRequiredFrom: "self" }, { code: "agent_login_required", agent: "codex", loginRequiredFrom: "self" },
        "Connect your Codex account to send messages in this workspace."],
      [{ code: "workspace_creator_required" }, { code: "workspace_creator_required" }, "This workspace has no Creator. An admin can reassign it."],
    ];
    for (const [body, refusal, failure] of cases) {
      const f = fixture();
      f.api.enqueue.mockRejectedValueOnce(Object.assign(new Error("refused"), { status: 409, ...body }));
      await f.channel.enqueue(async () => prompt("one")); await f.channel.flush();
      expect(f.channel.snapshot.entries[0]).toMatchObject({ phase: "refused", refusal, failure });
      expect(f.order).toEqual([]);
    }
  });
  it("restores committed remote work on another app and settles a mid-turn worker restart as interrupted", async () => {
    const f = fixture(); await f.api.enqueue(prompt("one")); f.rows.get("one")!.state = "accepted";
    await f.channel.refresh(true); expect(f.channel.snapshot.entries[0]?.state).toBe("accepted");
    f.rows.get("one")!.state = "interrupted"; await f.channel.refresh();
    expect(f.channel.snapshot.entries[0]).toMatchObject({ state: "interrupted", payload: prompt("one") });
    expect(f.api.enqueue).toHaveBeenCalledTimes(1);
    expect(f.api.list).toHaveBeenLastCalledWith("0", false);
  });
  it("keeps a failed start's cause on a cancellation, including one a pushed receipt already settled", async () => {
    const f = fixture(); await f.api.enqueue(prompt("one")); await f.api.enqueue(prompt("two"));
    await f.channel.refresh(true);
    Object.assign(f.rows.get("one")!, { state: "cancelled", cancelRequested: true, startFailed: true });
    await f.channel.refresh();
    expect(f.channel.snapshot.entries.find(entry => entry.payload.userMessageId === "one")).toMatchObject({ state: "cancelled", startFailed: true });
    await f.channel.applyReceipt({ type: "CLOUD_PROMPT_RECEIPT", chatId: owner.chatId, revision: 1, epoch: "0", userMessageId: "two",
      sequence: "2", state: "cancelled", cancelRequested: true });
    Object.assign(f.rows.get("two")!, { state: "cancelled", cancelRequested: true, startFailed: true });
    await f.channel.refresh(true);
    expect(f.channel.snapshot.entries.find(entry => entry.payload.userMessageId === "two")).toMatchObject({ state: "cancelled", startFailed: true });
  });
  it("learns an automatic stop's cause for a cancellation a pushed receipt already settled, and asks for it", async () => {
    const f = fixture(); await f.api.enqueue(prompt("one"));
    await f.channel.refresh(true);
    await expect(f.channel.applyReceipt({ type: "CLOUD_PROMPT_RECEIPT", chatId: owner.chatId, revision: 1, epoch: "0", userMessageId: "one",
      sequence: "1", state: "cancelled", cancelRequested: true })).resolves.toMatchObject({ outcome: "applied", repair: expect.any(String) });
    Object.assign(f.rows.get("one")!, { state: "cancelled", cancelRequested: true, cancelCause: "worker_silent" });
    await f.channel.refresh();
    expect(f.channel.snapshot.entries[0]).toMatchObject({ state: "cancelled", cancelCause: "worker_silent" });
    // A known cause is final: later reads start at the cursor again.
    f.api.list.mockClear(); await f.channel.refresh();
    expect(f.api.list.mock.calls).toEqual([["1", false]]);
  });
  it("learns that a failed message's turn began for a failure a pushed receipt already settled, and asks once", async () => {
    const f = fixture(); await f.api.enqueue(prompt("one"));
    await f.channel.refresh(true);
    await expect(f.channel.applyReceipt({ type: "CLOUD_PROMPT_RECEIPT", chatId: owner.chatId, revision: 1, epoch: "0", userMessageId: "one",
      sequence: "1", state: "failed", cancelRequested: false })).resolves.toMatchObject({ outcome: "applied", repair: expect.any(String) });
    Object.assign(f.rows.get("one")!, { state: "failed", cancelRequested: false, begun: true });
    await f.channel.refresh();
    expect(f.channel.snapshot.entries[0]).toMatchObject({ state: "failed", begun: true });
    f.api.list.mockClear(); await f.channel.refresh();
    expect(f.api.list.mock.calls).toEqual([["1", false]]);
  });
  it("looks once for whether a failed message began, and keeps it undelivered when none did", async () => {
    const f = fixture(); await f.api.enqueue(prompt("one"));
    await f.channel.refresh(true);
    await f.channel.applyReceipt({ type: "CLOUD_PROMPT_RECEIPT", chatId: owner.chatId, revision: 1, epoch: "0", userMessageId: "one",
      sequence: "1", state: "failed", cancelRequested: false });
    Object.assign(f.rows.get("one")!, { state: "failed", cancelRequested: false });
    expect(f.channel.causeUnread).toBe(true);
    await f.channel.refresh();
    expect(f.channel.causeUnread).toBe(false);
    expect(f.channel.snapshot.entries[0]).not.toHaveProperty("begun");
  });
  it("keeps the cause a held read names when a later Stop crosses it", async () => {
    const f = fixture(); await f.channel.enqueue(async () => prompt("one")); await f.channel.enqueue(async () => prompt("two"));
    await f.channel.flush(); await f.channel.refresh(true);
    Object.assign(f.rows.get("one")!, { state: "cancelled", cancelCause: "worker_silent" });
    await f.channel.applyReceipt({ type: "CLOUD_PROMPT_RECEIPT", chatId: owner.chatId, revision: 1, epoch: "0", userMessageId: "one",
      sequence: "1", state: "cancelled", cancelRequested: false });
    // The cause read's response is held while this Mac's Stop moves the conversation to a new epoch.
    const held = { epoch: "0", items: [...f.rows.values()].map(row => ({ ...structuredClone(row), payload: null })), nextAfter: null as string | null };
    const gate = defer<typeof held>(); f.api.list.mockImplementationOnce(() => gate.promise);
    const read = f.channel.refresh(false, "cause");
    await f.channel.stop(); await f.channel.flush();
    expect(f.channel.snapshot.epoch).toBe("1");
    gate.resolve(held); await read;
    expect(f.channel.snapshot.entries.find(entry => entry.payload.userMessageId === "one")).toMatchObject({ state: "cancelled", cancelCause: "worker_silent" });
  });
  it("looks for a cause again after a stale read that did not name it", async () => {
    const f = fixture(); await f.channel.enqueue(async () => prompt("one")); await f.channel.flush(); await f.channel.refresh(true);
    await f.channel.applyReceipt({ type: "CLOUD_PROMPT_RECEIPT", chatId: owner.chatId, revision: 1, epoch: "0", userMessageId: "one",
      sequence: "1", state: "cancelled", cancelRequested: false });
    const held = { epoch: "0", items: [] as CloudV2PromptStatus[], nextAfter: null as string | null };
    const gate = defer<typeof held>(); f.api.list.mockImplementationOnce(() => gate.promise);
    const read = f.channel.refresh(false, "cause");
    await f.channel.stop(); await f.channel.flush();
    gate.resolve(held); await read;
    expect(f.channel.causeUnread).toBe(true);
    Object.assign(f.rows.get("one")!, { state: "cancelled", cancelCause: "idle_stop" });
    f.api.list.mockClear(); await f.channel.refresh();
    expect(f.api.list.mock.calls[0]).toEqual(["0", false]);
    expect(f.channel.snapshot.entries[0]).toMatchObject({ cancelCause: "idle_stop" });
  });
  // N8: a routine read starts at the cursor, past a cancellation already settled without its cause (pushed, or read
  // before the control plane recorded it). Each such cancellation is re-read once per channel, never imported anew.
  it("re-reads a cancellation settled without its cause once, and learns a failed start", async () => {
    const f = fixture(); await f.api.enqueue(prompt("one")); await f.api.enqueue(prompt("two"));
    await f.channel.refresh(true);
    Object.assign(f.rows.get("one")!, { state: "cancelled", cancelRequested: true });
    await f.channel.refresh();
    expect(f.channel.snapshot.entries.find(entry => entry.payload.userMessageId === "one")).toMatchObject({ state: "cancelled" });
    // The cause arrives later; the next routine read reaches back for it once.
    Object.assign(f.rows.get("one")!, { startFailed: true });
    f.api.list.mockClear(); await f.channel.refresh();
    expect(f.api.list.mock.calls[0]).toEqual(["0", false]);
    expect(f.channel.snapshot.entries.find(entry => entry.payload.userMessageId === "one")).toMatchObject({ state: "cancelled", startFailed: true });
    // Without a cause, the re-read is not repeated by the same channel.
    Object.assign(f.rows.get("two")!, { state: "cancelled", cancelRequested: true });
    await f.channel.refresh(); await f.channel.refresh();
    f.api.list.mockClear(); await f.channel.refresh();
    expect(f.api.list.mock.calls).toEqual([["2", false]]);
    // A new channel (a relaunch) re-reads it once more, after a backfill.
    Object.assign(f.rows.get("two")!, { startFailed: true });
    const next = f.make(); f.api.list.mockClear(); await next.refresh();
    expect(f.api.list.mock.calls[0]).toEqual(["1", false]);
    expect(next.snapshot.entries.find(entry => entry.payload.userMessageId === "two")).toMatchObject({ startFailed: true });
  });
  // A full recovery read already returns every cancelled row with its cause, if any: one that saw the row needs no
  // payload-free walk of the same history after it. A stale page, or a read that never reached the row, still does.
  const settledByPush = async () => {
    const f = fixture(); await f.channel.enqueue(async () => prompt("one")); await f.channel.enqueue(async () => prompt("two"));
    await f.channel.flush(); await f.channel.refresh(true);
    Object.assign(f.rows.get("one")!, { state: "cancelled", cancelRequested: false });
    await f.channel.applyReceipt({ type: "CLOUD_PROMPT_RECEIPT", chatId: owner.chatId, revision: 1, epoch: "0", userMessageId: "one",
      sequence: "1", state: "cancelled", cancelRequested: false });
    expect(f.channel.causeUnread).toBe(true); f.api.list.mockClear();
    return f;
  };
  it("counts a complete payload read that saw a cancelled row as having looked for its cause", async () => {
    const f = await settledByPush();
    await f.channel.refresh(true);
    expect(f.channel.causeUnread).toBe(false);
    f.api.list.mockClear(); await f.channel.refresh();
    expect(f.api.list.mock.calls).toEqual([["1", false]]);
  });
  it("still looks for a cause after a stale payload read, or one that did not reach the row", async () => {
    const stale = await settledByPush();
    // A page served from before this Mac's Stop still shows the row, but cannot settle anything.
    const held = { epoch: "0", nextAfter: null, items: [...stale.rows.values()].map(row => structuredClone(row)) };
    await stale.channel.stop(); await stale.channel.flush(); stale.api.list.mockClear();
    stale.api.list.mockResolvedValueOnce(held);
    await stale.channel.refresh(true);
    expect(stale.api.list).toHaveBeenCalledTimes(1);
    expect(stale.channel.snapshot.epoch).toBe("1"); expect(stale.channel.causeUnread).toBe(true);
    const missed = await settledByPush();
    // Another device's payload is fetched from the cursor, past this cancellation.
    await missed.channel.refresh("cursor");
    expect(missed.api.list.mock.calls).toEqual([["1", true]]); expect(missed.channel.causeUnread).toBe(true);
  });
  it("re-reads only to name a cause: a settled row this journal no longer holds is not imported or fetched", async () => {
    const f = fixture(); for (const id of ["one", "two", "three"]) await f.api.enqueue(prompt(id));
    await f.channel.refresh(true);
    Object.assign(f.rows.get("one")!, { state: "cancelled", cancelRequested: true });
    Object.assign(f.rows.get("two")!, { state: "cancelled", cancelRequested: true });
    await f.channel.refresh();
    // "two" expired from this device's journal; "one" is still owed its cause.
    await f.journal.change(owner, record => ({ ...record, entries: record.entries.filter(entry => entry.payload.userMessageId !== "two") }));
    const next = f.make(); f.api.list.mockClear(); await next.refresh();
    expect(f.api.list.mock.calls).toEqual([["0", false]]);
    expect(next.snapshot.entries.map(entry => entry.payload.userMessageId)).toEqual(["one", "three"]);
  });
  it("recovers pending receipts without filling the retry journal with completed native history", async () => {
    const f = fixture(); f.journal.maxEntries = 2;
    for (const id of ["old-one", "old-two", "old-three"]) {
      await f.api.enqueue(prompt(id)); f.rows.get(id)!.state = "completed";
    }
    await expect(f.channel.refresh()).resolves.toBeUndefined();
    expect(f.api.list).toHaveBeenCalledExactlyOnceWith("0", false);
    expect(f.channel.snapshot.entries).toEqual([]);
    await f.api.enqueue(prompt("active")); f.rows.get("active")!.state = "accepted";
    await f.api.enqueue(prompt("refused")); f.rows.get("refused")!.state = "failed";
    await expect(f.channel.refresh(true)).resolves.toBeUndefined();
    expect(f.channel.snapshot.entries.map(entry => entry.payload.userMessageId)).toEqual(["active", "refused"]);
    expect(f.channel.snapshot.entries[1]?.state).toBe("failed");
    expect(f.channel.snapshot.cursor).toBe("5");
    f.rows.get("active")!.state = "interrupted";
    await f.channel.refresh();
    expect(f.channel.snapshot.entries[0]?.state).toBe("interrupted");
    expect(f.api.enqueue).toHaveBeenCalledTimes(5);
  });
  it("Stop resolves ambiguous POSTs, persists its epoch, and never cancels a future send on retry", async () => {
    const f = fixture(), enqueue = f.api.enqueue.getMockImplementation()!, stop = f.api.stop.getMockImplementation()!;
    f.api.enqueue.mockImplementationOnce(async body => { await enqueue(body); throw new TypeError("lost reply"); });
    await f.channel.enqueue(async () => prompt("one")); await f.channel.flush();
    await f.channel.stop(); await f.channel.enqueue(async () => prompt("two"));
    f.api.stop.mockImplementationOnce(async epoch => { await stop(epoch); throw new TypeError("lost stop reply"); });
    await f.channel.flush(); expect(f.api.stop).toHaveBeenCalledWith("0"); expect(f.order).toEqual(["one"]);
    const reopened = f.make(); await reopened.flush();
    expect(f.api.stop.mock.calls).toEqual([["0"], ["0"]]); expect(f.order).toEqual(["one", "two"]);
    expect(f.rows.get("two")?.receipt.epoch).toBe("1"); expect(reopened.snapshot.stop).toBeUndefined();
  });
  it("Stop cancels never-submitted work and settles with nothing running", async () => {
    const f = fixture(); await f.channel.enqueue(async () => prompt("one")); await f.channel.stop(); await f.channel.flush();
    expect(f.api.enqueue).not.toHaveBeenCalled(); expect(f.channel.snapshot.entries[0]?.state).toBe("cancelled");
    expect(f.channel.snapshot.stop).toBeUndefined();
  });
  it("uses cancellation custody rather than optional presentation to keep a restored Retry Stop behind a future send", async () => {
    const f = fixture();
    await f.channel.enqueue(async () => prompt("one")); await f.channel.flush();
    f.rows.get("one")!.state = "accepted"; await f.channel.refresh();
    await f.channel.stop({ id: "first-stop", turnId: "one", requestedAt: 2, startedAt: 1 }); await f.channel.flush();
    await f.channel.enqueue(async () => prompt("two"));
    await f.journal.change(owner, record => ({ ...record, entries: record.entries.map(entry => ({ ...entry, presentation: undefined })) }));
    const reopened = f.make();
    await reopened.stop({ id: "restored-stop", turnId: "one", requestedAt: 3, startedAt: 1 }); await reopened.flush();
    expect(f.api.stop.mock.calls).toEqual([["0"]]);
    expect(f.order).toEqual(["one", "two"]);
    expect(f.rows.get("two")?.receipt.epoch).toBe("1");
  });
  it("does not cancel future private sends when retrying the same unconfirmed Stop", async () => {
    const f = fixture(), stop = f.api.stop.getMockImplementation()!;
    await f.channel.enqueue(async () => prompt("one")); await f.channel.flush();
    const intent = { id: "stop", turnId: "one", requestedAt: 2, startedAt: 1 };
    await f.channel.stop(intent);
    f.api.stop.mockImplementationOnce(async epoch => { await stop(epoch); throw new TypeError("lost reply"); });
    await f.channel.flush();
    await f.channel.enqueue(async () => prompt("two"));
    await f.channel.stop(intent); await f.channel.flush();
    expect(f.api.stop.mock.calls).toEqual([["0"], ["0"]]);
    expect(f.order).toEqual(["one", "two"]);
    expect(f.rows.get("two")?.receipt.epoch).toBe("1");
  });
  it("blocks dispatch as soon as Stop is requested, even while its private fence waits for attachment preparation", async () => {
    const f = fixture(); await f.channel.enqueue(async () => prompt("one"));
    const attachment = defer<CloudV2Prompt>();
    const next = f.channel.enqueue(() => attachment.promise), stop = f.channel.stop();
    await f.channel.flush(); expect(f.api.enqueue).not.toHaveBeenCalled();
    attachment.resolve(prompt("two")); await Promise.all([next, stop]); await f.channel.flush();
    expect(f.api.enqueue).not.toHaveBeenCalled(); expect(f.channel.snapshot.entries.every(row => row.state === "cancelled")).toBe(true);
  });
  it("fences stale callbacks and submissions through account A → B → A, with backend/owner isolation", async () => {
    const f = fixture(), response = defer<CloudV2PromptReceipt>();
    await f.channel.enqueue(async () => prompt("one")); f.api.enqueue.mockImplementationOnce(() => response.promise);
    const pending = f.channel.flush(); await vi.waitFor(() => expect(f.api.enqueue).toHaveBeenCalled());
    f.retire(); const before = f.changed.mock.calls.length;
    response.resolve({ workspaceId: owner.workspaceId, chatId: owner.chatId, userMessageId: "one", sequence: "1", epoch: "0", acceptedAt: new Date(1).toISOString(), workspaceState: "running" });
    await pending; expect(f.changed.mock.calls).toHaveLength(before);
    await expect(f.channel.enqueue(async () => prompt("two"))).rejects.toThrow(/account|owner/i);
    for (const other of [{ ...owner, accountId: "account-b" }, { ...owner, backend: "https://other.example.test" }, { ...owner, organizationId: "other" }])
      expect((await f.journal.read(other)).entries).toEqual([]);
  });
  it("refuses changed payload replays and foreign chat receipts", async () => {
    const f = fixture(); await f.channel.enqueue(async () => prompt("one"));
    await expect(f.channel.enqueue(async () => ({ ...prompt("one"), model: "different" }))).rejects.toThrow(/changed/i);
    const real = f.api.enqueue.getMockImplementation()!;
    f.api.enqueue.mockImplementationOnce(async body => ({ ...await real(body), chatId: "foreign" }));
    await f.channel.flush(); expect(f.channel.snapshot.entries[0]?.phase).toBe("uncertain");
  });
  it("cannot roll back a committed Stop with a status page read before the fence", async () => {
    const f = fixture(); await f.channel.enqueue(async () => prompt("one")); await f.channel.flush();
    const old = { epoch: "0", items: [structuredClone(f.rows.get("one")!)], nextAfter: null }, gate = defer<typeof old>();
    f.api.list.mockImplementationOnce(() => gate.promise);
    const refreshing = f.channel.refresh(); await vi.waitFor(() => expect(f.api.list).toHaveBeenCalled());
    await f.channel.stop(); await f.channel.flush();
    expect(f.channel.snapshot.entries[0]?.state).toBe("cancelled");
    gate.resolve(old); await refreshing;
    expect(f.channel.snapshot).toMatchObject({ epoch: "1", entries: [{ state: "cancelled" }] });
  });
  it("can recover from transient private storage unavailability before submission", async () => {
    const f = fixture(), read = f.journal.read.bind(f.journal);
    vi.spyOn(f.journal, "read").mockRejectedValueOnce(new Error("Private storage unavailable")).mockImplementation(read);
    await expect(f.channel.enqueue(async () => prompt("one"))).rejects.toThrow("storage");
    await f.channel.enqueue(async () => prompt("one")); await f.channel.flush(); expect(f.order).toEqual(["one"]);
  });
});

it("drops a private send offline and never withdraws a steer", async () => {
  const f = fixture();
  await f.channel.enqueue(async () => prompt("first"));
  await f.channel.enqueue(async () => ({ ...prompt("steer"), mode: "steer" }));
  expect(await f.channel.takeBack("first")).toBe(true);
  expect(await f.channel.takeBack("steer")).toBe(false);
  await f.channel.flush();
  expect(f.order).toEqual(["steer"]);
  expect(f.api.takeBack).not.toHaveBeenCalled();
});

it("keeps an unconfirmed send until the server agrees and never revives a withdrawal", async () => {
  const f = fixture();
  await f.channel.enqueue(async () => prompt("saved"));
  await f.channel.flush();
  f.api.takeBack.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(false);
  await expect(f.channel.takeBack("saved")).rejects.toThrow("offline");
  expect(await f.channel.takeBack("saved")).toBe(false);
  expect(f.channel.snapshot.entries[0].state).toBe("queued");
  expect(await f.channel.takeBack("saved")).toBe(true);
  await f.channel.refresh(true);
  expect(f.channel.snapshot.entries[0]).toMatchObject({ state: "cancelled", takeBack: "withdrawn" });
  expect(f.api.stop).not.toHaveBeenCalled();
});

it("does not enqueue a private send that was removed before a second window claimed delivery", async () => {
  const f = fixture(), other = f.make();
  await f.channel.enqueue(async () => prompt("held"));
  expect(await other.takeBack("held")).toBe(true);
  await f.channel.flush();
  expect(f.api.enqueue).not.toHaveBeenCalled();
});

it("requires a reply for an uncertain send and hides a withdrawal made on another device", async () => {
  const f = fixture();
  await f.channel.enqueue(async () => prompt("uncertain"));
  f.api.enqueue.mockRejectedValueOnce(new Error("lost"));
  await f.channel.flush();
  await f.channel.takeBack("uncertain");
  expect(f.api.takeBack).toHaveBeenCalledWith("uncertain");
  await f.channel.enqueue(async () => prompt("second"));
  await f.channel.flush();
  const row = f.rows.get("second")!;
  Object.assign(row, { state: "cancelled", cancelRequested: true, cancelCause: "user", takeBack: "withdrawn", payload: null });
  await f.channel.refresh();
  expect(f.channel.snapshot.entries[1].takeBack).toBe("withdrawn");
});

it("keeps a confirmed withdrawal when the original send times out afterwards", async () => {
  const f = fixture(), started = defer<void>(), reply = defer<void>();
  f.api.enqueue.mockImplementationOnce(async () => {
    started.resolve();
    await reply.promise;
    throw new Error("timeout");
  });
  await f.channel.enqueue(async () => prompt("held"));
  const delivery = f.channel.flush();
  await started.promise;
  expect(await f.channel.takeBack("held")).toBe(true);
  reply.resolve();
  await delivery;
  expect(f.channel.snapshot.entries[0]).toMatchObject({ phase: "saved", takeBack: "withdrawn" });
  expect(f.channel.needsDelivery).toBe(false);
});

it("hands an offline Edit to one window and removes the unsent entry", async () => {
  const f = fixture(), other = f.make();
  await f.channel.enqueue(async () => prompt("private"));
  expect(await f.channel.takeBack("private", true)).toBe(true);
  expect(await other.claimEdit("private")).toMatchObject({ userMessageId: "private" });
  expect(await f.channel.claimEdit("private")).toBeUndefined();
  expect(f.channel.snapshot.entries).toEqual([]);
  expect(f.api.takeBack).not.toHaveBeenCalled();
});
