import { afterEach, expect, it, vi } from "vitest";
import { CloudPromptCoordinator } from "../cloud-prompt-coordinator";
import { emptyPromptJournal, promptOwnerKey, type CloudPromptApi, type CloudPromptJournal, type CloudPromptOwner, type PromptJournalRecord } from "../cloud-prompt-channel";
import { CloudPromptSyncMetrics, type CloudPromptSyncWindow } from "../cloud-prompt-sync-metrics";

const owner: CloudPromptOwner = { backend: "https://api.example.test", accountId: "account", organizationId: "org", workspaceId: "workspace", chatId: "chat" };
const receipt = { workspaceId: owner.workspaceId, chatId: owner.chatId, userMessageId: "one", sequence: "1", epoch: "0", acceptedAt: new Date(0).toISOString(), workspaceState: "running" as const };
function journal(): CloudPromptJournal {
  const records = new Map<string, PromptJournalRecord>();
  return { read: async key => records.get(promptOwnerKey(key)) ?? emptyPromptJournal(key),
    change: async (key, update) => { const value = update(records.get(promptOwnerKey(key)) ?? emptyPromptJournal(key)); records.set(promptOwnerKey(key), value); return value; },
    owners: async () => [...records.values()].map(record => record.owner), erase: async key => { records.delete(promptOwnerKey(key)); } };
}
afterEach(() => vi.useRealTimers());

it("summarizes one active minute of counts and starts a new window afterwards", () => {
  let now = 0; const windows: CloudPromptSyncWindow[] = [];
  const metrics = new CloudPromptSyncMetrics(window => windows.push(window), () => now);
  metrics.read("gap"); metrics.read("gap"); metrics.read("safety"); metrics.readFailed();
  metrics.frame("applied"); metrics.frame("stale"); metrics.repair("unknown");
  now = 59_999; metrics.frame("applied"); expect(windows).toEqual([]);
  now = 60_000; metrics.read("focus");
  expect(windows).toEqual([{ windowMs: 60_000, reads: { gap: 2, safety: 1 }, failedReads: 1, frames: { applied: 2, stale: 1, ignored: 0 }, repairs: { unknown: 1 } }]);
  metrics.flush();
  expect(windows[1]).toEqual({ windowMs: 0, reads: { focus: 1 }, failedReads: 0, frames: { applied: 0, stale: 0, ignored: 0 }, repairs: {} });
  expect(JSON.stringify(windows)).not.toMatch(/chat|workspace|account/);
});

it("counts each status read by its cause, with and without push", async () => {
  vi.useFakeTimers();
  let pushed = false; const reads: string[] = [];
  const metrics = new CloudPromptSyncMetrics(() => {}, () => 0);
  vi.spyOn(metrics, "read").mockImplementation(cause => { reads.push(cause); });
  const coordinator = new CloudPromptCoordinator(journal(), () => {}, () => false, () => !pushed, () => pushed, metrics);
  const api: CloudPromptApi = { enqueue: vi.fn(async () => receipt), stop: vi.fn(),
    list: vi.fn(async () => ({ epoch: "0", nextAfter: null, queueRevision: 1, items: [{ receipt, state: "accepted" as const, cancelRequested: false, payload: null }] })) };
  const chat = coordinator.channel(owner, api, () => true, vi.fn());
  await chat.enqueue(async () => ({ chatId: owner.chatId, userMessageId: "one", agentId: "codex", prompt: [{ type: "text", text: "ok" }], startedAt: 1 }));
  await coordinator.flush(chat); await vi.advanceTimersByTimeAsync(0);
  coordinator.wake(chat, false, "event"); await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(16_100);
  expect(reads).toEqual(["sendFollowUp", "event", "poll"]);
  pushed = true; reads.length = 0;
  coordinator.wake(chat); await vi.advanceTimersByTimeAsync(0);
  expect(reads).toEqual([]);
  await vi.advanceTimersByTimeAsync(120_100);
  expect(reads).toEqual(["safety"]);
  coordinator.receipt(chat, { type: "CLOUD_PROMPT_RECEIPT", chatId: "chat", revision: 4, epoch: "0" }); await vi.advanceTimersByTimeAsync(0);
  coordinator.receipt(chat, { type: "CLOUD_PROMPT_RECEIPT", chatId: "chat", revision: 6, epoch: "0", userMessageId: "else", sequence: "2", state: "queued", cancelRequested: false });
  await vi.advanceTimersByTimeAsync(0);
  coordinator.resync(() => true); await vi.advanceTimersByTimeAsync(0);
  expect(reads).toEqual(["safety", "gap", "foreignPayload", "resync"]);
  coordinator.stop();
});
