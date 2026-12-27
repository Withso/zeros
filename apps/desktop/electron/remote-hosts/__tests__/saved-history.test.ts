import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { expect, it, onTestFinished, vi } from "vitest";
import type { RemoteAccessFrame } from "@zeros/protocol/remote-authority";
import { tempDir } from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import type { RemoteScope } from "../controller";
import { SavedHistory } from "../saved-history";
import { createWorkspaceStorage } from "../workspace-storage";
import { fixtureSealing } from "./controller-fixtures";

const scope: RemoteScope = {
  placement: "remote", accountId: "account", owner: "personal", ownerId: "account", projectId: "web", repositoryId: "web",
  workspaceId: randomUUID(), chatId: randomUUID(), hostId: randomUUID(), profileId: randomUUID(), deviceId: randomUUID(), pairingId: "pairing",
  grantEpoch: 1, bindingGeneration: 1, accessRevision: "r1",
};
const page = { method: "history" as const, messages: [{ id: "m1", role: "user" as const, text: "private" }], before: null };
const frame = (kind: "personal" | "organization", change: Partial<RemoteAccessFrame> = {}): RemoteAccessFrame => ({
  type: "access", account: null, machine: { kind, offlineHistory: "allowed" }, expiresInMs: 1_000, changed: [], removed: [], ...change,
});

function fixture() {
  const dir = tempDir("zsh-");
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const clock = { now: 1_000_000 };
  const cache = createWorkspaceStorage(dir, fixtureSealing(), () => clock.now).cache;
  const history = new SavedHistory({ account: () => scope.accountId!, cache: () => cache, now: () => clock.now });
  history.start();
  history.connecting(scope.hostId);
  const read = () => history.read(scope, () => true, false, async () => ({ ok: false }));
  return { cache, clock, history, read };
}

it("lets a personal computer's chats open for as long as they are kept, whatever the host's own limit", async () => {
  const { history, clock, read } = fixture();
  history.access(scope.hostId, frame("personal"));
  expect(history.openUntil(scope.hostId)).toBeUndefined();
  await history.save(scope, page);
  clock.now += 10 * 24 * 60 * 60_000;
  expect(await read()).toEqual(page);
});

it("extends pages the host confirmed when it says it may go on longer, and no page it hasn't confirmed on this connection", async () => {
  const { history, clock, read, cache } = fixture();
  history.access(scope.hostId, frame("organization"));
  await history.save(scope, page);
  const renewed = vi.spyOn(cache, "renew");
  history.access(scope.hostId, frame("organization", { expiresInMs: 9_000 }));
  await vi.waitFor(() => expect(renewed).toHaveBeenCalledOnce());
  await renewed.mock.results[0]!.value;
  clock.now += 5_000;
  expect(await read()).toEqual(page);
  history.connecting(scope.hostId);
  history.access(scope.hostId, frame("organization", { expiresInMs: 90_000 }));
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(renewed).toHaveBeenCalledOnce();
});

it("forgets an organization's rules once the computer belongs to nobody", () => {
  const { history } = fixture();
  history.access(scope.hostId, frame("organization", { machine: { kind: "organization", offlineHistory: "prohibited" } }));
  expect([history.prohibits(scope.hostId), history.openUntil(scope.hostId)]).toEqual([true, 1_001_000]);
  history.unenrolled(scope.hostId);
  expect([history.savesFor(scope.hostId), history.openUntil(scope.hostId)]).toEqual([true, undefined]);
});

it("saves nothing of a computer before it said whose it is, and still opens what it saved", async () => {
  const { history, cache, read } = fixture();
  expect(await history.save(scope, page)).toBe(false);
  await cache.store(scope, page);
  expect([history.savesFor(scope.hostId), history.opensFor(scope.hostId)]).toEqual([false, true]);
  expect(await read()).toEqual(page);
});

it("deletes the chats of a person's own computer at once when an organization takes it over, whatever its rule", async () => {
  const { history, cache } = fixture();
  history.access(scope.hostId, frame("personal"));
  await history.save(scope, page);
  history.access(scope.hostId, frame("organization"));
  expect(await cache.saved({ accountId: scope.accountId })).toEqual([]);
  // Not seen before in this launch, the page itself says that it had no limit.
  await cache.store(scope, page);
  await cache.renew(scope, 9_000_000);
  expect(await cache.saved({ accountId: scope.accountId })).toEqual([]);
});

it("opens and saves nothing while what had to go is still there, and removes it at the next try", async () => {
  const { history, cache, read } = fixture();
  history.access(scope.hostId, frame("personal"));
  await history.save(scope, page);
  const clear = vi.spyOn(cache, "clear").mockImplementation(() => { throw new Error("The disk is away."); });
  history.access(scope.hostId, frame("personal", { changed: [{ workspaceId: scope.workspaceId, accessRevision: "r2" }] }));
  expect(await read()).toBeNull();
  expect(await history.save({ ...scope, chatId: randomUUID() }, page)).toBe(false);
  expect(history.clear()).toBe(false);
  clear.mockRestore();
  expect(await read()).toBeNull();
  expect(await cache.saved({ accountId: scope.accountId })).toEqual([]);
  expect(await history.save(scope, page)).toBe(true);
});
