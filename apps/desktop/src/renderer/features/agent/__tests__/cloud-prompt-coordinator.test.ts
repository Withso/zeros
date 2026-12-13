import { afterEach, describe, expect, it, vi } from "vitest";
import { CloudPromptCoordinator } from "../cloud-prompt-coordinator";
import { withCloudTurnPresentation } from "../cloud-turn-presentation";
import { emptyPromptJournal, promptOwnerKey, type CloudPromptApi, type CloudPromptJournal, type CloudPromptOwner, type PromptJournalRecord } from "../cloud-prompt-channel";

const owner: CloudPromptOwner = { backend: "https://api.example.test", accountId: "account", organizationId: "org", workspaceId: "workspace", chatId: "chat" };
const defer = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; };
function fixture() {
  const records = new Map<string, PromptJournalRecord>();
  const journal: CloudPromptJournal = {
    read: async key => records.get(promptOwnerKey(key)) ?? emptyPromptJournal(key),
    change: async (key, update) => { const value = update(records.get(promptOwnerKey(key)) ?? emptyPromptJournal(key)); records.set(promptOwnerKey(key), value); return value; },
    owners: async () => [...records.values()].map(record => record.owner),
    erase: async key => { records.delete(promptOwnerKey(key)); },
  };
  return { records, journal, coordinator: new CloudPromptCoordinator(journal) };
}
const emptyPage = { epoch: "0", items: [], nextAfter: null };
function api(): CloudPromptApi { return { enqueue: vi.fn(), list: vi.fn(async () => emptyPage), stop: vi.fn() }; }
afterEach(() => vi.useRealTimers());

describe("cloud prompt coordinator", () => {
  it("bounds all concurrent requests across repeated wake calls, and releases the next waiting chat promptly", async () => {
    vi.useFakeTimers();
    const f = fixture(), gate = defer<typeof emptyPage>();
    let active = 0, peak = 0;
    const apis = Array.from({ length: 8 }, () => ({ ...api(), list: vi.fn(async () => {
      peak = Math.max(peak, ++active); const result = await gate.promise; active--; return result;
    }) }));
    const chats = apis.map((value, i) => f.coordinator.channel({ ...owner, chatId: String(i) }, value, () => true, vi.fn()));
    for (const chat of chats.slice(0, 4)) f.coordinator.wake(chat);
    await vi.advanceTimersByTimeAsync(0); expect(active).toBe(4);
    for (const chat of chats.slice(4)) f.coordinator.wake(chat);
    await vi.advanceTimersByTimeAsync(0); expect(peak).toBe(4);
    gate.resolve(emptyPage); await vi.advanceTimersByTimeAsync(1);
    expect(apis.every(value => vi.mocked(value.list).mock.calls.length === 1)).toBe(true);
    f.coordinator.stop();
  });
  it("folds refresh requests that arrive within a second of a status read into one follow-up read", async () => {
    vi.useFakeTimers();
    const f = fixture(), value = api(), gate = defer<typeof emptyPage>();
    vi.mocked(value.list).mockImplementationOnce(() => gate.promise);
    const chat = f.coordinator.channel(owner, value, () => true, vi.fn());
    f.coordinator.wake(chat, true); await vi.advanceTimersByTimeAsync(0);
    expect(value.list).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(200); f.coordinator.wake(chat, true);
    gate.resolve(emptyPage); await vi.advanceTimersByTimeAsync(100);
    f.coordinator.wake(chat, true); await vi.advanceTimersByTimeAsync(100);
    expect(value.list).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(value.list).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5_000);
    f.coordinator.wake(chat, true); await vi.advanceTimersByTimeAsync(0);
    expect(value.list).toHaveBeenCalledTimes(3);
    f.coordinator.stop();
  });
  it("does not poll idle chats, and fences a pending response after owner erasure", async () => {
    vi.useFakeTimers();
    const f = fixture(), value = api(), changed = vi.fn(), chat = f.coordinator.channel(owner, value, () => true, changed);
    f.coordinator.wake(chat); await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(60_000); expect(value.list).toHaveBeenCalledTimes(1);
    const gate = defer<typeof emptyPage>(); vi.mocked(value.list).mockImplementationOnce(() => gate.promise);
    f.coordinator.wake(chat); await vi.advanceTimersByTimeAsync(0);
    await f.coordinator.erase(owner); const before = changed.mock.calls.length;
    gate.resolve(emptyPage); await vi.advanceTimersByTimeAsync(1);
    expect(changed).toHaveBeenCalledTimes(before); expect(f.records.size).toBe(0);
    f.coordinator.stop();
  });
  it("reloads private pending work after restart and never sends through a retired account generation", async () => {
    vi.useFakeTimers();
    const f = fixture(), value = api(); let current = true;
    const chat = f.coordinator.channel(owner, value, () => current, vi.fn());
    await chat.enqueue(async () => ({ chatId: owner.chatId, userMessageId: "saved", agentId: "codex", prompt: [{ type: "text", text: "ok" }], startedAt: 1 }));
    current = false; f.coordinator.wake(chat); await vi.advanceTimersByTimeAsync(10_000);
    expect(value.enqueue).not.toHaveBeenCalled();
    const next = api(); vi.mocked(next.enqueue).mockResolvedValue({ workspaceId: owner.workspaceId, chatId: owner.chatId, userMessageId: "saved", sequence: "1", epoch: "0", acceptedAt: new Date(0).toISOString(), workspaceState: "running" });
    const replacement = f.coordinator.channel(owner, next, () => true, vi.fn());
    f.coordinator.wake(replacement); await vi.advanceTimersByTimeAsync(0);
    expect(next.enqueue).toHaveBeenCalledTimes(1); f.coordinator.stop();
  });
});

it("commits Send without waiting for an already-running history/status read", async () => {
  vi.useFakeTimers(); const f = fixture(), value = api(), history = defer<typeof emptyPage>();
  vi.mocked(value.list).mockImplementationOnce(() => history.promise);
  const chat = f.coordinator.channel(owner, value, () => true, vi.fn());
  f.coordinator.wake(chat, true); await vi.advanceTimersByTimeAsync(0); expect(value.list).toHaveBeenCalledOnce();
  const receipt = { workspaceId: owner.workspaceId, chatId: owner.chatId, userMessageId: "now", sequence: "1", epoch: "0", acceptedAt: new Date(0).toISOString(), workspaceState: "running" as const };
  vi.mocked(value.enqueue).mockResolvedValue(receipt);
  await chat.enqueue(async () => ({ chatId: owner.chatId, userMessageId: "now", agentId: "codex", prompt: [{ type: "text", text: "ok" }], startedAt: 1 }));
  let committed = false; const sending = f.coordinator.flush(chat).then(() => { committed = true; });
  await vi.advanceTimersByTimeAsync(0);
  expect(value.enqueue).toHaveBeenCalledOnce(); expect(committed).toBe(true);
  history.resolve(emptyPage); await sending; f.coordinator.stop();
});

it("does not re-read a committed prompt's status while its workspace is not ready, and resumes on readiness", async () => {
    vi.useFakeTimers();
    let waking = true;
    const records = new Map<string, PromptJournalRecord>();
    const journal: CloudPromptJournal = {
      read: async key => records.get(promptOwnerKey(key)) ?? emptyPromptJournal(key),
      change: async (key, update) => { const value = update(records.get(promptOwnerKey(key)) ?? emptyPromptJournal(key)); records.set(promptOwnerKey(key), value); return value; },
      owners: async () => [...records.values()].map(record => record.owner),
      erase: async key => { records.delete(promptOwnerKey(key)); },
    };
    const coordinator = new CloudPromptCoordinator(journal, () => {}, () => waking);
    const value = api();
    const receipt = { workspaceId: owner.workspaceId, chatId: owner.chatId, userMessageId: "saved", sequence: "1", epoch: "0", acceptedAt: new Date(0).toISOString(), workspaceState: "stopped" as const };
    vi.mocked(value.enqueue).mockResolvedValue(receipt);
    vi.mocked(value.list).mockResolvedValue({ epoch: "0", nextAfter: null, items: [{ receipt, state: "queued", cancelRequested: false, payload: null }] });
    const chat = coordinator.channel(owner, value, () => true, vi.fn());
    await chat.enqueue(async () => ({ chatId: owner.chatId, userMessageId: "saved", agentId: "codex", prompt: [{ type: "text", text: "ok" }], startedAt: 1 }));
    coordinator.wake(chat); await vi.advanceTimersByTimeAsync(0);
    // Delivery still happens while waking; only the status re-reads park.
    expect(value.enqueue).toHaveBeenCalledTimes(1);
    const reads = vi.mocked(value.list).mock.calls.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(vi.mocked(value.list).mock.calls.length).toBe(reads);
    waking = false; coordinator.refreshPending(); await vi.advanceTimersByTimeAsync(0);
    expect(vi.mocked(value.list).mock.calls.length).toBe(reads + 1);
    coordinator.stop();
  });

it("re-reads a running prompt's status every 15 s while the live connection delivers its turn events, and every 2 s without it", async () => {
  vi.useFakeTimers();
  let live = true;
  const records = new Map<string, PromptJournalRecord>();
  const journal: CloudPromptJournal = {
    read: async key => records.get(promptOwnerKey(key)) ?? emptyPromptJournal(key),
    change: async (key, update) => { const value = update(records.get(promptOwnerKey(key)) ?? emptyPromptJournal(key)); records.set(promptOwnerKey(key), value); return value; },
    owners: async () => [...records.values()].map(record => record.owner),
    erase: async key => { records.delete(promptOwnerKey(key)); },
  };
  const coordinator = new CloudPromptCoordinator(journal, () => {}, () => false, () => live);
  const value = api();
  const receipt = { workspaceId: owner.workspaceId, chatId: owner.chatId, userMessageId: "running", sequence: "1", epoch: "0", acceptedAt: new Date(0).toISOString(), workspaceState: "running" as const };
  vi.mocked(value.enqueue).mockResolvedValue(receipt);
  vi.mocked(value.list).mockResolvedValue({ epoch: "0", nextAfter: null, items: [{ receipt, state: "accepted", cancelRequested: false, payload: null }] });
  const chat = coordinator.channel(owner, value, () => true, vi.fn());
  await chat.enqueue(async () => ({ chatId: owner.chatId, userMessageId: "running", agentId: "codex", prompt: [{ type: "text", text: "ok" }], startedAt: 1 }));
  await coordinator.flush(chat); await vi.advanceTimersByTimeAsync(0);
  const reads = () => vi.mocked(value.list).mock.calls.length, first = reads();
  // Connected: a turn event wakes the read at once; the timer is only a safety net.
  await vi.advanceTimersByTimeAsync(14_000); expect(reads()).toBe(first);
  await vi.advanceTimersByTimeAsync(2_000); expect(reads()).toBe(first + 1);
  coordinator.wake(chat); await vi.advanceTimersByTimeAsync(0); expect(reads()).toBe(first + 2);
  // The connection drops: the next read comes within 2 s, not at the end of the longer wait.
  live = false; await vi.advanceTimersByTimeAsync(2_100); expect(reads()).toBe(first + 3);
  await vi.advanceTimersByTimeAsync(2_100); expect(reads()).toBe(first + 4);
  coordinator.stop();
});

it("retries an undelivered Send every 2 s even while the live connection is up", async () => {
  vi.useFakeTimers();
  const f = fixture(), value = api();
  const coordinator = new CloudPromptCoordinator(f.journal, () => {}, () => false, () => true);
  vi.mocked(value.enqueue).mockRejectedValueOnce(new TypeError("Failed to fetch"))
    .mockResolvedValue({ workspaceId: owner.workspaceId, chatId: owner.chatId, userMessageId: "retry", sequence: "1", epoch: "0", acceptedAt: new Date(0).toISOString(), workspaceState: "running" });
  const chat = coordinator.channel(owner, value, () => true, vi.fn());
  await chat.enqueue(async () => ({ chatId: owner.chatId, userMessageId: "retry", agentId: "codex", prompt: [{ type: "text", text: "ok" }], startedAt: 1 }));
  await coordinator.flush(chat).catch(() => {}); await vi.advanceTimersByTimeAsync(0);
  expect(value.enqueue).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(2_100);
  expect(value.enqueue).toHaveBeenCalledTimes(2);
  coordinator.stop();
});

// A conversation whose message "one" (sequence 1) is accepted, on a read that covered queue revision 1.
const causeReceipt = (chatId: string) => ({ workspaceId: owner.workspaceId, chatId, userMessageId: "one", sequence: "1", epoch: "0",
  acceptedAt: new Date(0).toISOString(), workspaceState: "running" as const });
const causeRow = (chatId: string, state: "accepted" | "cancelled", cancelCause?: "worker_silent") =>
  ({ receipt: causeReceipt(chatId), state, cancelRequested: false, payload: null, ...(cancelCause ? { cancelCause } : {}) });
async function seedAccepted(f: ReturnType<typeof fixture>, key: CloudPromptOwner): Promise<void> {
  await f.journal.change(key, record => ({ ...record, nextOrder: 1, cursor: "1", entries: [{ order: 0, phase: "saved", state: "accepted",
    cancelRequested: false, receipt: causeReceipt(key.chatId), updatedAt: 0,
    payload: { chatId: key.chatId, userMessageId: "one", agentId: "codex", prompt: [{ type: "text", text: "ok" }], startedAt: 1 } }] }));
}
const pushedCancel = (chatId: string) => ({ type: "CLOUD_PROMPT_RECEIPT" as const, chatId, revision: 2, epoch: "0", userMessageId: "one",
  sequence: "1", state: "cancelled" as const, cancelRequested: false });

it("backs off a cause read that keeps getting stale pages after one immediate follow-up", async () => {
  vi.useFakeTimers();
  const f = fixture(), value = api();
  await seedAccepted(f, owner);
  vi.mocked(value.list).mockResolvedValueOnce({ epoch: "0", nextAfter: null, queueRevision: 1, items: [causeRow(owner.chatId, "accepted")] });
  const chat = f.coordinator.channel(owner, value, () => true, vi.fn());
  f.coordinator.wake(chat, false, "focus"); await vi.advanceTimersByTimeAsync(0);
  // A Stop elsewhere moves the conversation to epoch 1; every page a slow replica serves still predates it.
  await f.journal.change(owner, record => ({ ...record, epoch: "1" }));
  const stale = { epoch: "0", nextAfter: null, items: [] };
  for (let i = 0; i < 12; i++) vi.mocked(value.list).mockResolvedValueOnce(stale);
  vi.mocked(value.list).mockResolvedValue({ epoch: "1", nextAfter: null, items: [causeRow(owner.chatId, "cancelled", "worker_silent")] });
  const reads = () => vi.mocked(value.list).mock.calls.length, before = reads();
  f.coordinator.receipt(chat, { ...pushedCancel(owner.chatId), epoch: "1" });
  await vi.advanceTimersByTimeAsync(15);
  // The cause read and one immediate follow-up; no further read while each learns nothing.
  expect(reads() - before).toBe(2);
  await vi.advanceTimersByTimeAsync(1_900); expect(reads() - before).toBe(2);
  // Then 2 s, 4 s, ... up to the 60 s bound between reads (2+4+8+16+32+6×60 s), until a current page names the cause.
  await vi.advanceTimersByTimeAsync(400_000); expect(reads() - before).toBe(12);
  await vi.advanceTimersByTimeAsync(60_000); expect(reads() - before).toBe(13);
  expect(chat.snapshot.entries[0]).toMatchObject({ state: "cancelled", cancelCause: "worker_silent" });
  await vi.advanceTimersByTimeAsync(600_000); expect(reads() - before).toBe(13);
  f.coordinator.stop();
});

it("keeps a closed conversation's owed cause read when its channel is evicted and reopened", async () => {
  vi.useFakeTimers();
  const f = fixture(), open = new Set([owner.chatId]);
  const coordinator = new CloudPromptCoordinator(f.journal, () => {}, () => false, () => false, () => false, undefined, () => undefined,
    key => open.has(key.chatId));
  await seedAccepted(f, owner);
  const value = api();
  vi.mocked(value.list).mockResolvedValueOnce({ epoch: "0", nextAfter: null, queueRevision: 1, items: [causeRow(owner.chatId, "accepted")] });
  const chat = coordinator.channel(owner, value, () => true, vi.fn());
  coordinator.wake(chat, false, "focus"); await vi.advanceTimersByTimeAsync(0);
  // The pushed cancellation owes a read for its cause; this Mac is offline, and the conversation is closed.
  vi.mocked(value.list).mockRejectedValue(new TypeError("Failed to fetch"));
  coordinator.receipt(chat, pushedCancel(owner.chatId)); await vi.advanceTimersByTimeAsync(0);
  expect(value.list).toHaveBeenCalledTimes(2);
  open.delete(owner.chatId); await vi.advanceTimersByTimeAsync(10_000);
  expect(value.list).toHaveBeenCalledTimes(2);
  // Sixty-three more conversations fill the bound; the sixty-fifth evicts the closed one.
  for (let i = 0; i < 64; i++) coordinator.channel({ ...owner, chatId: `other-${i}` }, api(), () => true, vi.fn());
  expect(coordinator.owns(chat)).toBe(false);
  // Reopened, still offline: the first read fails, and the cause read stays owed until one succeeds.
  open.add(owner.chatId);
  const next = api();
  vi.mocked(next.list).mockRejectedValueOnce(new TypeError("Failed to fetch"))
    .mockResolvedValue({ epoch: "0", nextAfter: null, items: [causeRow(owner.chatId, "cancelled", "worker_silent")] });
  const reopened = coordinator.channel(owner, next, () => true, vi.fn());
  coordinator.wake(reopened, true, "focus"); await vi.advanceTimersByTimeAsync(0);
  expect(next.list).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(70_000);
  expect(reopened.snapshot.entries[0]).toMatchObject({ state: "cancelled", cancelCause: "worker_silent" });
  coordinator.stop();
});

it("owes a reopened conversation's cause read from its journal however many closed ones were evicted before it", async () => {
  vi.useFakeTimers();
  const f = fixture(), open = new Set<string>();
  const coordinator = new CloudPromptCoordinator(f.journal, () => {}, () => false, () => false, () => false, undefined, () => undefined,
    key => open.has(key.chatId));
  // 1,088 conversations each take a pushed cancellation while closed; all but the last 64 are evicted.
  for (let i = 0; i < 1_088; i++) {
    const key = { ...owner, chatId: `c${i}` }, value = api();
    await seedAccepted(f, key);
    vi.mocked(value.list).mockResolvedValue({ epoch: "0", nextAfter: null, queueRevision: 1, items: [causeRow(key.chatId, "accepted")] });
    const chat = coordinator.channel(key, value, () => true, vi.fn());
    open.add(key.chatId); coordinator.wake(chat, false, "focus"); await vi.advanceTimersByTimeAsync(0);
    open.delete(key.chatId); coordinator.receipt(chat, pushedCancel(key.chatId)); await vi.advanceTimersByTimeAsync(0);
    expect(value.list).toHaveBeenCalledTimes(1);
  }
  // The oldest is reopened offline: its first read fails, and the cause read stays owed until one succeeds.
  const first = { ...owner, chatId: "c0" }, next = api();
  vi.mocked(next.list).mockRejectedValueOnce(new TypeError("Failed to fetch"))
    .mockResolvedValue({ epoch: "0", nextAfter: null, items: [causeRow(first.chatId, "cancelled", "worker_silent")] });
  open.add(first.chatId);
  const reopened = coordinator.channel(first, next, () => true, vi.fn());
  coordinator.wake(reopened, true, "focus"); await vi.advanceTimersByTimeAsync(0);
  expect(next.list).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(70_000);
  expect(reopened.snapshot.entries[0]).toMatchObject({ state: "cancelled", cancelCause: "worker_silent" });
  coordinator.stop();
});

// This Mac's Stop first saves an optimistic ending; once its cancellation is confirmed, the receipt's ending replaces it
// and keeps the Stop's operation id (withCloudTurnPresentation), which is what a relaunch reads back.
const ownStop = { source: "stop" as const, status: "cancelled" as const, stopReason: "cancelled" as const, operationId: "stop", startedAt: 0, endedAt: 1 };
const confirmedStop = withCloudTurnPresentation({ one: ownStop }, "one",
  { source: "receipt", status: "cancelled", stopReason: "cancelled", startedAt: 0, endedAt: 2 }).one!;
// Exempt only when the control plane said this Mac's Stop applied (stopApplied); its ending alone does not prove it.
it.each([["optimistic", ownStop, true, 1], ["confirmed", confirmedStop, true, 1], ["unproven", confirmedStop, false, 2]] as const)(
  "owes a cause read for a reopened conversation's Stop ending only without the control plane's proof (%s)", async (_, presentation, applied, reads) => {
  vi.useFakeTimers();
  const f = fixture(), value = api();
  await seedAccepted(f, owner);
  await f.journal.change(owner, record => ({ ...record, entries: record.entries.map(entry => ({ ...entry, state: "cancelled" as const,
    cancelRequested: true, presentation, ...(applied ? { stopApplied: true as const } : {}) })) }));
  vi.mocked(value.list).mockRejectedValue(new TypeError("Failed to fetch"));
  const chat = f.coordinator.channel(owner, value, () => true, vi.fn());
  f.coordinator.wake(chat, true, "focus"); await vi.advanceTimersByTimeAsync(0);
  expect(value.list).toHaveBeenCalledTimes(1);
  // Unproven: the failed read is retried once 2 s later (then backs off); proven: never.
  await vi.advanceTimersByTimeAsync(3_000);
  expect(value.list).toHaveBeenCalledTimes(reads);
  f.coordinator.stop();
});

it("rewrites only the entries a Stop changes, so other saved messages keep their retention", async () => {
  vi.useFakeTimers();
  const f = fixture(), value = api();
  await seedAccepted(f, owner);
  await f.journal.change(owner, record => ({ ...record, nextOrder: 2, entries: [...record.entries, { ...record.entries[0]!, order: 1,
    state: "completed" as const, receipt: { ...causeReceipt(owner.chatId), userMessageId: "old", sequence: "2" },
    payload: { ...record.entries[0]!.payload, userMessageId: "old" } }] }));
  const old = f.records.get(promptOwnerKey(owner))!.entries[1]!;
  vi.mocked(value.stop).mockResolvedValue({ chatId: owner.chatId, epoch: "1", applied: true });
  const chat = f.coordinator.channel(owner, value, () => true, vi.fn());
  await chat.stop({ id: "stop", turnId: "one", requestedAt: 2, startedAt: 1 }); await chat.flush();
  const after = f.records.get(promptOwnerKey(owner))!;
  expect(after.epoch).toBe("1"); expect(after.entries[0]).toMatchObject({ cancelRequested: true, stopApplied: true });
  expect(after.entries[1]).toBe(old);
  f.coordinator.stop();
});
