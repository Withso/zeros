import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants, copyFileSync, fstatSync, openSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceScope } from "@zeros/protocol/workspace-client";
import { tempDir } from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import { createWorkspaceStorage, forgetSaved } from "../workspace-storage";
import { fixtureSealing } from "./controller-fixtures";

const identity = {
  accountId: "account-one", deviceId: randomUUID(), owner: "personal", ownerId: randomUUID(),
  projectId: "project", repositoryId: "repository", workspaceId: randomUUID(), chatId: "chat-one", accessRevision: "v1",
} as const;
const remote = {
  ...identity, placement: "remote", pairingId: randomUUID(), hostId: randomUUID(), profileId: randomUUID(),
  grantEpoch: 1, bindingGeneration: 1,
} as const;
const draft = { operationId: randomUUID(), text: "private draft" };
const picture = { attachmentId: randomUUID(), name: "plan.png", mimeType: "image/png", size: 12 };
const page = { method: "history" as const, messages: [{ id: "m1", role: "agent" as const, text: "private answer" }], before: null };

const dirs: string[] = [];
function fixture(sealing = fixtureSealing()) {
  const dir = tempDir("zws-");
  dirs.push(dir);
  const clock = { now: Date.now() };
  const open = () => createWorkspaceStorage(dir, sealing, () => clock.now);
  const files = () => readdirSync(dir).filter(name => name !== "workspace-history-off").map(name => join(dir, name));
  return { dir, files, open, sealing, clock, ...open() };
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function gate() {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  return { ready, release, pause: () => { entered(); return held; } };
}

it("retains a failed draft only after a receipt and never loses it when sealing fails", async () => {
  const { queue, open, files, sealing } = fixture();
  const id = draft.operationId;
  await queue.putUnsent(remote, draft);
  await queue.claimUnsent(remote, id);
  await queue.retainFailedDraft(remote, id);
  expect(await queue.failedDrafts(remote)).toEqual([]);
  await queue.noteReceipt(remote, id);
  vi.spyOn(sealing, "seal").mockRejectedValueOnce(new Error(draft.text));
  await expect(queue.retainFailedDraft(remote, id)).rejects.toThrow("Workspace storage unavailable");
  expect(await queue.list(remote)).toEqual([{ ...draft, state: "uncertain", receiptHeld: true }]);
  expect(await queue.canRetry(remote, id)).toBe(false);
  await queue.retainFailedDraft(remote, id);
  await queue.retainFailedDraft(remote, id);
  expect(await open().queue.failedDrafts(remote)).toEqual([draft]);
  expect(await open().queue.list(remote)).toEqual([]);
  expect(files()).toHaveLength(1);
  expect(readFileSync(files()[0]!, "utf8")).not.toContain(draft.text);
  expect(await queue.dismissFailedDraft(remote, id)).toBe(true);
  expect(files()).toEqual([]);
});

it("keeps a message's files with it until it is sent, through an edit, a claim and its return", async () => {
  const { queue, open, files } = fixture(), id = draft.operationId, other = { ...picture, attachmentId: randomUUID(), name: "notes.md" };
  await queue.putUnsent(remote, { ...draft, modeId: "plan", files: [picture, other] });
  expect(readFileSync(files()[0]!, "utf8")).not.toContain("plan.png");
  expect(await open().queue.list(remote)).toEqual([{ ...draft, modeId: "plan", files: [picture, other], state: "unsent" }]);
  // An edit says which files are left. It runs with what it was written with.
  await queue.putUnsent(remote, { ...draft, files: [other] });
  expect(await open().queue.list(remote)).toEqual([{ ...draft, modeId: "plan", files: [other], state: "unsent" }]);
  await queue.putUnsent(remote, draft);
  expect((await open().queue.list(remote))[0]).toEqual({ ...draft, modeId: "plan", state: "unsent" });
  // Without a word, but never with nothing.
  await queue.putUnsent(remote, { operationId: id, text: "", files: [picture] });
  for (const nothing of [{ text: "" }, { text: " \n" }, { text: "", files: [] }]) await expect(queue.putUnsent(remote, { operationId: id, ...nothing })).rejects.toThrow("Workspace storage unavailable");
  expect(await queue.claimUnsent(remote, id)).toEqual({ operationId: id, text: "", modeId: "plan", files: [picture] });
  await queue.noteReceipt(remote, id);
  await queue.retainFailedDraft(remote, id);
  expect(await open().queue.failedDrafts(remote)).toEqual([{ operationId: id, text: "", files: [picture] }]);
});

describe("workspace names", () => {
  const host = { accountId: "account-one", hostId: remote.hostId };
  const row = (n: number) => ({
    workspaceId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, name: "zeros/\u5de5".repeat(70), github: null, updatedAt: n,
    repository: { repositoryId: "web", name: "web" },
  });
  const list = (count: number) => ({ pairingId: "pairing", enrolled: false, organizationId: null, workspaces: Array.from({ length: count }, (_, n) => row(n)) });

  it("hold 200 workspaces of each computer for each account, encrypted, and are written only when they differ", async () => {
    const { names, open, files, sealing, clock, cache } = fixture(), seal = vi.spyOn(sealing, "seal");
    await names.update(host, () => list(200));
    await expect(names.update(host, () => list(201))).rejects.toThrow("Workspace storage unavailable");
    await names.update({ ...host, accountId: "account-two" }, () => list(1));
    clock.now += 1_000;
    await names.update(host, before => ({ ...list(200), workspaces: before!.workspaces }));
    expect(seal).toHaveBeenCalledTimes(2);
    expect(await open().names.list("account-one")).toEqual([{ ...list(200), ...host, savedAt: clock.now - 1_000 }]);
    expect(files().every(file => !readFileSync(file, "utf8").includes("zeros/"))).toBe(true);
    cache.keep(false);
    cache.clear(host);
    expect(await names.list("account-one")).toHaveLength(1);
    open().forgetHost(host);
    expect([await names.list("account-one"), await names.list("account-two")]).toMatchObject([[], [{ workspaces: [{}] }]]);
  });

  it("leave out a damaged file, and replace it with the next list", async () => {
    const { names, files } = fixture();
    await names.update(host, () => list(2));
    await names.update({ ...host, hostId: randomUUID() }, () => list(1));
    const [file] = files().filter(name => name.endsWith(".sealed") && statSync(name).size > 0).sort((a, b) => statSync(b).size - statSync(a).size);
    writeFileSync(file!, "damaged", { mode: 0o600 });
    expect((await names.list("account-one")).map(each => each.workspaces.length)).toEqual([1]);
    let before: unknown;
    await names.update(host, read => { before = read; return list(3); });
    expect(before).toBeNull();
    expect((await names.list("account-one")).map(each => each.workspaces.length).sort()).toEqual([1, 3]);
  });

  it("aren't written after access ended while they were being encrypted", async () => {
    const { names, open, sealing } = fixture(), wait = gate(), seal = sealing.seal.bind(sealing);
    vi.spyOn(sealing, "seal").mockImplementationOnce(async text => { await wait.pause(); return seal(text); });
    const writing = names.update(host, () => list(1));
    await wait.ready;
    open().names.clear(host);
    wait.release();
    await writing;
    expect(await names.list("account-one")).toEqual([]);
  });
});

it("never moves recovery text to a scope changed while opening the queue", async () => {
  const { queue, sealing } = fixture();
  const target = { ...remote };
  await queue.putUnsent(target, draft);
  await queue.claimUnsent(target, draft.operationId);
  await queue.noteReceipt(target, draft.operationId);
  const unseal = sealing.unseal.bind(sealing);
  vi.spyOn(sealing, "unseal").mockImplementationOnce(value => {
    target.workspaceId = randomUUID();
    return unseal(value);
  });
  await expect(queue.retainFailedDraft(target, draft.operationId)).rejects.toThrow("Workspace storage unavailable");
  expect(await queue.failedDrafts(target)).toEqual([]);
  expect(await queue.list(remote)).toEqual([{ ...draft, state: "uncertain", receiptHeld: true }]);
});

describe("device prompt queue", () => {
  it.each(["a".repeat(100_000), "🙂".repeat(25_000), "字".repeat(33_333) + "a"])(
    "keeps the host byte limit through sealing, reopening and refused oversize edits %#", async text => {
      const { queue, cache, open } = fixture();
      const saved = { ...page, messages: [{ ...page.messages[0]!, text }] };
      await queue.putUnsent(remote, { ...draft, text });
      await cache.store(remote, saved);
      await expect(queue.putUnsent(remote, { ...draft, text: text + "!" })).rejects.toThrow();
      await expect(cache.store(remote, { ...saved, messages: [{ ...saved.messages[0]!, text: text + "!" }] })).rejects.toThrow();
      expect(await open().queue.list(remote)).toEqual([{ ...draft, text, state: "unsent" }]);
      expect(await open().cache.read(remote)).toEqual(saved);
    },
  );

  it("edits in order, durably cancels and claims once across competing clients and restart", async () => {
    const { queue, open } = fixture();
    const next = { operationId: randomUUID(), text: "second" };
    // An edit names none of what the message runs with, and keeps what it was written with.
    const edited = { ...draft, text: "edited", modeId: "plan", modelId: "opus", effort: null, speed: "fast" as const };
    await queue.putUnsent(remote, { ...edited, text: draft.text });
    await queue.putUnsent(remote, next);
    await queue.putUnsent(remote, { ...draft, text: "edited" });
    expect(await open().queue.list(remote)).toEqual([{ ...edited, state: "unsent" }, { ...next, state: "unsent" }]);
    expect(await queue.claimUnsent(remote, next.operationId)).toBeNull();
    expect(await queue.cancelUnsent(remote, draft.operationId)).toBe(true);
    const other = open().queue;
    expect(await other.claimUnsent(remote, draft.operationId)).toBeNull();
    const claims = await Promise.all([queue.claimUnsent(remote, next.operationId), other.claimUnsent(remote, next.operationId)]);
    expect(claims.filter(Boolean)).toEqual([next]);
    const resumed = open().queue;
    expect(await resumed.cancelUnsent(remote, next.operationId)).toBe(false);
    await expect(resumed.putUnsent(remote, { ...next, text: "overwrite" })).rejects.toThrow();
    expect(await resumed.claimUnsent(remote, next.operationId)).toBeNull();
    expect(await resumed.list(remote)).toEqual([{ ...next, state: "uncertain" }]);
    await resumed.settle(remote, next.operationId);
    expect(await open().queue.list(remote)).toEqual([]);
  });

  it("blocks later delivery behind an uncertain send until its original ID settles", async () => {
    const { queue, open } = fixture();
    const later = { operationId: randomUUID(), text: "later" };
    await queue.putUnsent(remote, draft);
    await queue.putUnsent(remote, later);
    await queue.claimUnsent(remote, draft.operationId);
    const restarted = open().queue;
    await restarted.settle({ ...remote, chatId: "chat-two" }, draft.operationId);
    expect(await restarted.claimUnsent(remote, later.operationId)).toBeNull();
    await restarted.settle(remote, draft.operationId);
    expect(await restarted.claimUnsent(remote, later.operationId)).toEqual(later);
  });

  it("keeps what the host queued and lets later prompts follow it, until each starts or is dropped", async () => {
    const { queue, open } = fixture();
    const second = { operationId: randomUUID(), text: "second", modeId: "plan", modelId: null }, third = { operationId: randomUUID(), text: "third" };
    for (const item of [draft, second, third]) await queue.putUnsent(remote, item);
    await queue.noteWaiting(remote, draft.operationId);
    expect((await queue.list(remote))[0]).toEqual({ ...draft, state: "unsent" });
    await queue.claimUnsent(remote, draft.operationId);
    await queue.noteWaiting(remote, draft.operationId);
    expect(await open().queue.list(remote)).toEqual([{ ...draft, state: "waiting", receiptHeld: true }, { ...second, state: "unsent" }, { ...third, state: "unsent" }]);
    expect(await queue.claimUnsent(remote, third.operationId)).toBeNull();
    expect(await queue.claimUnsent(remote, second.operationId)).toEqual(second);
    expect(await queue.claimUnsent(remote, third.operationId)).toBeNull();
    await queue.noteWaiting(remote, second.operationId);
    // What waits on the host can't be edited, sent again or let go as if it were only here.
    await expect(queue.putUnsent(remote, { ...second, text: "changed" })).rejects.toThrow();
    expect(await queue.cancelUnsent(remote, second.operationId)).toBe(false);
    expect(await queue.dismissUncertain(remote, second.operationId)).toBe(false);
    expect(await queue.canRetry(remote, second.operationId)).toBe(false);
    await queue.retainFailedDraft(remote, second.operationId);
    await queue.settle(remote, draft.operationId);
    expect(await open().queue.list(remote)).toEqual([{ ...third, state: "unsent" }]);
    expect(await queue.failedDrafts(remote)).toEqual([{ operationId: second.operationId, text: "second" }]);
  });

  it("never treats an unreadable queue as empty or overwrites it", async () => {
    const { dir, queue, files } = fixture();
    await queue.putUnsent(remote, draft);
    const original = readFileSync(files()[0]!);
    const foreign = createWorkspaceStorage(dir, fixtureSealing()).queue;
    await expect(foreign.list(remote)).rejects.toThrow();
    await expect(foreign.putUnsent(remote, { ...draft, text: "replacement" })).rejects.toThrow();
    expect(readFileSync(files()[0]!).equals(original)).toBe(true);
    expect(await queue.claimUnsent(remote, draft.operationId)).toEqual(draft);
  });

  it("does not settle an unsent draft or lose concurrent writes", async () => {
    const { open, queue } = fixture();
    const drafts = Array.from({ length: 5 }, (_, i) => ({ operationId: randomUUID(), text: String(i) }));
    await Promise.all(drafts.map(item => open().queue.putUnsent(remote, item)));
    await queue.settle(remote, drafts[0]!.operationId);
    expect((await queue.list(remote)).map(row => row.text)).toEqual(["0", "1", "2", "3", "4"]);
    const [cancel, claim] = await Promise.all([
      queue.cancelUnsent(remote, drafts[0]!.operationId), open().queue.claimUnsent(remote, drafts[0]!.operationId),
    ]);
    expect([cancel, claim]).toEqual([true, null]);
  });

  it("separates destinations, and saved history by access, and refuses non-Remote or malformed drafts", async () => {
    const { queue, cache } = fixture();
    await queue.putUnsent(remote, draft);
    await cache.store(remote, page);
    for (const change of [
      { accountId: "other" }, { workspaceId: randomUUID() }, { chatId: "second" }, { hostId: randomUUID() }, { profileId: randomUUID() },
    ]) {
      const other = { ...remote, ...change };
      expect(await queue.list(other)).toEqual([]);
      expect(await queue.claimUnsent(other, draft.operationId)).toBeNull();
      expect(await cache.read(other)).toBeNull();
      await cache.purge(other);
    }
    for (const change of [
      { deviceId: randomUUID() }, { owner: "organization" as const }, { ownerId: randomUUID() }, { projectId: "p2" }, { repositoryId: "r2" },
      { accessRevision: "v2" }, { pairingId: randomUUID() }, { grantEpoch: 2 }, { bindingGeneration: 2 },
    ]) {
      const other = { ...remote, ...change };
      expect(await cache.read(other)).toBeNull();
      await cache.purge(other);
    }
    const local = { ...identity, placement: "local", profileId: remote.profileId } as const;
    // @ts-expect-error The runtime boundary must also reject Local drafts.
    await expect(queue.putUnsent(local, draft)).rejects.toThrow();
    await expect(queue.putUnsent(remote, { ...draft, text: "  " })).rejects.toThrow();
    await expect(queue.putUnsent(remote, { ...draft, operationId: "../invalid" })).rejects.toThrow();
    expect(await queue.list(remote)).toEqual([{ ...draft, state: "unsent" }]);
    expect(await cache.read(remote)).toEqual(page);
  });

  it.each([{ accessRevision: "v2" }, { grantEpoch: 2 }, { owner: "organization" as const }, { ownerId: randomUUID() }, { projectId: "p2" }])(
    "keeps a prompt in view, editable and sendable after access changes %#", async change => {
      const { queue, open } = fixture();
      const other = { operationId: randomUUID(), text: "cancel me" };
      await queue.putUnsent(remote, draft);
      await queue.putUnsent(remote, other);
      const changed = { ...remote, ...change };
      const later = open().queue;
      expect(await later.list(changed)).toEqual([{ ...draft, state: "unsent" }, { ...other, state: "unsent" }]);
      expect(await later.cancelUnsent(changed, other.operationId)).toBe(true);
      await later.putUnsent(changed, { ...draft, text: "edited" });
      expect(await later.claimUnsent(changed, draft.operationId)).toEqual({ ...draft, text: "edited" });
    },
  );

  it.each([
    [{ pairingId: randomUUID(), deviceId: randomUUID() }, "pairing-changed"], [{ bindingGeneration: 2 }, "workspace-changed"],
  ] as const)("holds a prompt written for another %o until the person saves it again", async (change, held) => {
    const { queue, open } = fixture();
    const next = { operationId: randomUUID(), text: "second" };
    await queue.putUnsent(remote, draft);
    const changed = { ...remote, ...change };
    const later = open().queue;
    await later.putUnsent(changed, next);
    expect(await later.list(changed)).toEqual([{ ...draft, state: "unsent", held }, { ...next, state: "unsent" }]);
    expect(await later.claimUnsent(changed, draft.operationId)).toBeNull();
    expect(await later.claimUnsent(changed, next.operationId)).toBeNull();
    await later.putUnsent(changed, draft);
    expect(await later.list(changed)).toEqual([{ ...draft, state: "unsent" }, { ...next, state: "unsent" }]);
    expect(await later.claimUnsent(changed, draft.operationId)).toEqual(draft);
  });

  it("never offers a possibly sent prompt again under another pairing, and lets the person dismiss it", async () => {
    const { queue } = fixture();
    const next = { operationId: randomUUID(), text: "second" };
    await queue.putUnsent(remote, draft);
    await queue.claimUnsent(remote, draft.operationId);
    const changed = { ...remote, pairingId: randomUUID(), deviceId: randomUUID() };
    await queue.putUnsent(changed, next);
    expect(await queue.list(changed)).toEqual([{ ...draft, state: "uncertain", held: "pairing-changed" }, { ...next, state: "unsent" }]);
    expect(await queue.canRetry(changed, draft.operationId)).toBe(false);
    await expect(queue.putUnsent(changed, draft)).rejects.toThrow();
    expect(await queue.dismissUncertain(changed, next.operationId)).toBe(false);
    expect(await queue.dismissUncertain(changed, draft.operationId)).toBe(true);
    expect(await queue.claimUnsent(changed, next.operationId)).toEqual(next);
  });

  it("says the queue is full, keeps what it holds, and can still send the first prompt", async () => {
    const { queue, open } = fixture();
    const add = (text: string) => queue.putUnsent(remote, { operationId: randomUUID(), text });
    await queue.putUnsent(remote, draft);
    for (const size of [30_000, 1_000, 30, 1]) {
      let error: unknown;
      for (let i = 0; i < 60 && !error; i++) await add("x".repeat(size)).catch(e => { error = e; });
      expect(error).toMatchObject({ code: "full" });
    }
    const saved = await open().queue.list(remote);
    expect(saved[0]).toEqual({ ...draft, state: "unsent" });
    await expect(queue.putUnsent(remote, { ...draft, text: "y".repeat(1_000) })).rejects.toMatchObject({ code: "full" });
    expect(await open().queue.list(remote)).toEqual(saved);
    // Sending the first prompt writes more state into the same full file.
    expect(await queue.claimUnsent(remote, draft.operationId)).toEqual(draft);
    await queue.noteReceipt(remote, draft.operationId);
    await queue.settle(remote, draft.operationId);
    await add("room again");
  });

  it("says the keychain is locked, without echoing the prompt", async () => {
    const { queue, sealing } = fixture();
    sealing.setAvailable(false);
    const error = await queue.putUnsent(remote, draft).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "locked", message: "Workspace storage unavailable." });
    expect(JSON.stringify(error)).not.toContain(draft.text);
  });

  it("does not return a claim or destroy the prior draft if the sealed save fails", async () => {
    const { queue, open, sealing } = fixture();
    await queue.putUnsent(remote, draft);
    vi.spyOn(sealing, "seal").mockRejectedValueOnce(new Error(draft.text));
    await expect(queue.claimUnsent(remote, draft.operationId)).rejects.toThrow(/^Workspace storage unavailable/);
    expect(await open().queue.list(remote)).toEqual([{ ...draft, state: "unsent" }]);
    vi.mocked(sealing.seal).mockResolvedValueOnce(Buffer.from("unreadable"));
    await expect(queue.claimUnsent(remote, draft.operationId)).rejects.toThrow();
    expect(await queue.claimUnsent(remote, draft.operationId)).toEqual(draft);
  });

  it("rejects a claim if its access changes while sealing", async () => {
    const { queue, sealing, open } = fixture();
    const current = { ...remote, grantEpoch: 1 };
    await queue.putUnsent(current, draft);
    const wait = gate(), encrypt = sealing.seal.bind(sealing);
    vi.spyOn(sealing, "seal").mockImplementationOnce(async text => { await wait.pause(); return encrypt(text); });
    const claim = queue.claimUnsent(current, draft.operationId);
    await wait.ready;
    current.grantEpoch++;
    wait.release();
    await expect(claim).rejects.toThrow();
    expect(await open().queue.list(remote)).toEqual([{ ...draft, state: "unsent" }]);
    expect(await queue.list(current)).toEqual([{ ...draft, state: "unsent" }]);
  });

  it.skipIf(process.getuid?.() === 0)("keeps the prior state if the directory cannot be synced", async () => {
    const { queue, sealing, dir, open } = fixture();
    await queue.putUnsent(remote, draft);
    const encrypt = sealing.seal.bind(sealing);
    vi.spyOn(sealing, "seal").mockImplementationOnce(async text => {
      chmodSync(dir, 0o300);
      return encrypt(text);
    });
    try { await expect(queue.claimUnsent(remote, draft.operationId)).rejects.toThrow(); }
    finally { chmodSync(dir, 0o700); }
    expect(await open().queue.list(remote)).toEqual([{ ...draft, state: "unsent" }]);
  });

  it("reseals on key rotation without making an uncertain send eligible again", async () => {
    const { queue, cache, sealing, open } = fixture();
    await queue.putUnsent(remote, draft);
    await queue.claimUnsent(remote, draft.operationId);
    await cache.store(remote, page);
    const seals = sealing.seals;
    sealing.rotate = true;
    expect(await queue.list(remote)).toEqual([{ ...draft, state: "uncertain" }]);
    expect(await cache.read(remote)).toEqual(page);
    expect(sealing.seals).toBe(seals + 2);
    expect(await open().queue.claimUnsent(remote, draft.operationId)).toBeNull();
  });

  it("never publishes a stale queue read after cancellation", async () => {
    const { open, queue, sealing } = fixture();
    await queue.putUnsent(remote, draft);
    const wait = gate(), decrypt = sealing.unseal.bind(sealing);
    vi.spyOn(sealing, "unseal").mockImplementationOnce(async bytes => { await wait.pause(); return decrypt(bytes); });
    const read = queue.list(remote);
    await wait.ready;
    try { await open().queue.cancelUnsent(remote, draft.operationId); } finally { wait.release(); }
    expect(await read).toEqual([]);
  });
});

describe("encrypted history", () => {
  it("stores only explicitly supplied pages and purges history independently even with a locked keychain", async () => {
    const { queue, cache, sealing, files, open } = fixture();
    await queue.putUnsent(remote, draft);
    expect(await cache.read(remote)).toBeNull();
    await cache.store(remote, page);
    expect(files()).toHaveLength(2);
    for (const file of files()) {
      const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      let record: string;
      try {
        expect(fstatSync(fd).mode & 0o777).toBe(0o600);
        record = file + readFileSync(fd, "utf8");
      } finally {
        closeSync(fd);
      }
      for (const secret of [remote.accountId, remote.chatId, remote.profileId, draft.operationId, draft.text, page.messages[0]!.text])
        expect(record).not.toContain(secret);
    }
    const fresh = open();
    expect(await fresh.cache.read(remote)).toEqual(page);
    sealing.setAvailable(false);
    await expect(fresh.cache.read(remote)).rejects.toThrow();
    await expect(fresh.queue.list(remote)).rejects.toThrow();
    await fresh.cache.purge(remote);
    sealing.setAvailable(true);
    expect(await cache.read(remote)).toBeNull();
    expect(await queue.list(remote)).toHaveLength(1);
  });

  it("keeps a bounded set of pages across Local, historical organization-local, Cloud and Remote scopes", async () => {
    const { cache, open, files, clock } = fixture();
    const local = { ...identity, placement: "local", accountId: null, profileId: remote.profileId } as const;
    const scopes: WorkspaceScope[] = [local, { ...local, owner: "organization", accountId: "member" },
      { ...identity, placement: "cloud", owner: "organization" }, remote];
    for (const scope of scopes) await cache.store(scope, page);
    await cache.purge(local);
    for (const scope of scopes.slice(1)) expect(await cache.read(scope)).toEqual(page);
    for (let i = 0; i < 34; i++) { clock.now += 1; await cache.store({ ...remote, chatId: "chat" + i }, page); }
    expect(files().length).toBeLessThanOrEqual(32);
    expect(await open().cache.read(remote)).toBeNull();
    expect(await open().cache.read({ ...remote, chatId: "chat33" })).toEqual(page);
  });

  it("clears everything saved from one host, whatever access it was saved under, even with a locked keychain", async () => {
    const { cache, queue, sealing, open, files } = fixture();
    const others = [{ ...remote, hostId: randomUUID() }, { ...remote, accountId: "other" },
      { ...identity, placement: "cloud", owner: "organization" } as const];
    const saved = [remote, { ...remote, accessRevision: "v2" }, { ...remote, grantEpoch: 2, pairingId: randomUUID() },
      { ...remote, workspaceId: randomUUID() }, { ...remote, chatId: "second" }];
    for (const scope of [...saved, ...others]) await cache.store(scope, page);
    await queue.putUnsent(remote, draft);
    copyFileSync(files().find(name => name.includes("history"))!, join(files()[0]!, "..", "unrelated"));
    sealing.setAvailable(false);
    open().cache.clear({ accountId: remote.accountId, hostId: remote.hostId });
    sealing.setAvailable(true);
    for (const scope of saved) expect(await cache.read(scope)).toBeNull();
    for (const scope of others) expect(await cache.read(scope)).toEqual(page);
    expect(await queue.list(remote)).toHaveLength(1);
    expect(files().filter(name => name.endsWith("unrelated"))).toHaveLength(1);
  });

  it("clears one workspace or one chat of a host and nothing beside it", async () => {
    const { cache } = fixture();
    const chat = { ...remote, chatId: "second" }, elsewhere = { ...remote, workspaceId: randomUUID() };
    const { accountId, hostId, workspaceId, chatId } = remote;
    for (const scope of [remote, chat, elsewhere]) await cache.store(scope, page);
    cache.clear({ accountId, hostId, workspaceId, chatId });
    expect(await cache.read(remote)).toBeNull();
    expect(await cache.read(chat)).toEqual(page);
    cache.clear({ accountId, hostId, workspaceId });
    expect(await cache.read(chat)).toBeNull();
    expect(await cache.read(elsewhere)).toEqual(page);
  });

  it("stops opening an organization's page at its end, and once the clock is set back, until it is saved again", async () => {
    const { cache, open, clock } = fixture();
    const saved = clock.now, openUntil = saved + 1_000;
    await cache.store(remote, page, { openUntil });
    clock.now = openUntil - 1;
    expect(await open().cache.read(remote)).toEqual(page);
    for (const now of [openUntil, saved - 1]) {
      clock.now = now;
      expect(await open().cache.read(remote)).toBeNull();
      expect(await open().cache.saved({ accountId: remote.accountId, hostId: remote.hostId })).toEqual([remote]);
    }
    await cache.store(remote, page, { openUntil: openUntil + 1_000 });
    clock.now = openUntil;
    expect(await cache.read(remote)).toEqual(page);
    const own = { ...remote, chatId: "personal" };
    await cache.store(own, page);
    clock.now = saved - 1;
    expect(await cache.read(own)).toEqual(page);
  });

  it("removes a page thirty days after it was saved, also one never opened again and with a locked keychain", async () => {
    const { cache, open, clock, sealing, files } = fixture();
    const day = 24 * 60 * 60_000;
    await cache.store(remote, page);
    clock.now += 30 * day - 1_000;
    sealing.rotate = true;
    expect(await cache.read(remote)).toEqual(page);
    sealing.rotate = false;
    await cache.store({ ...remote, chatId: "second" }, page);
    clock.now += 2_000;
    sealing.setAvailable(false);
    await open().cache.saved({ accountId: remote.accountId }).catch(() => {});
    sealing.setAvailable(true);
    expect(await cache.saved({ accountId: remote.accountId })).toEqual([{ ...remote, chatId: "second" }]);
    expect(files()).toHaveLength(1);
    expect(await cache.read(remote)).toBeNull();
  });

  it("never opens a page older than thirty days whose file looks newer", async () => {
    const { cache, clock, files } = fixture();
    await cache.store(remote, page);
    clock.now += 31 * 24 * 60 * 60_000;
    utimesSync(files()[0]!, clock.now / 1_000, clock.now / 1_000);
    expect(await cache.read(remote)).toBeNull();
    expect(files()).toEqual([]);
  });

  it("keeps at most eight megabytes of pages, the newest ones", async () => {
    const { cache, clock, files } = fixture();
    const messages = Array.from({ length: 6 }, (_, i) => ({ ...page.messages[0]!, id: "m" + i, text: "x".repeat(90_000) }));
    const chats = Array.from({ length: 16 }, (_, i) => ({ ...remote, chatId: "chat" + i }));
    for (const scope of chats) { clock.now += 1_000; await cache.store(scope, { ...page, messages }); }
    const size = files().reduce((sum, file) => sum + statSync(file).size, 0);
    expect(size).toBeLessThanOrEqual(8 * 1024 * 1024);
    expect(await cache.read(chats[0]!)).toBeNull();
    expect(await cache.read(chats.at(-1)!)).toEqual({ ...page, messages });
    expect(files().length).toBeGreaterThan(8);
  });

  it("saves until it is turned off, which stays so and removes what is saved and what is still being saved", async () => {
    const { cache, open, files, sealing, queue } = fixture();
    await queue.putUnsent(remote, draft);
    expect(cache.kept()).toBe(true);
    await cache.store(remote, page);
    open().cache.keep(false);
    await cache.store(remote, page);
    expect(files().filter(name => name.includes("history"))).toEqual([]);
    expect(open().cache.kept()).toBe(false);
    cache.keep(true);
    await cache.store(remote, page);
    expect(await open().cache.read(remote)).toEqual(page);
    const wait = gate(), encrypt = sealing.seal.bind(sealing);
    vi.spyOn(sealing, "seal").mockImplementationOnce(async text => { await wait.pause(); return encrypt(text); });
    const saving = cache.store({ ...remote, chatId: "second" }, page);
    await wait.ready;
    sealing.setAvailable(false);
    try { open().cache.keep(false); } finally { wait.release(); }
    sealing.setAvailable(true);
    await saving.catch(() => {});
    expect(files().filter(name => name.includes("history"))).toEqual([]);
    expect(await cache.read(remote)).toBeNull();
    cache.keep(true);
    expect(await cache.read(remote)).toBeNull();
    expect(await queue.list(remote)).toHaveLength(1);
  });

  it("removes at the next start what turning it off left behind", async () => {
    const { dir, cache, files } = fixture();
    await cache.store(remote, page);
    writeFileSync(join(dir, "workspace-history-off"), "off", { mode: 0o600 });
    expect(await cache.read(remote)).toBeNull();
    cache.tidy();
    expect(files()).toEqual([]);
  });

  it("renews how long an organization's page opens without making it newer, and never a page replaced meanwhile", async () => {
    const { cache, clock, sealing } = fixture();
    const shown = [{ msgId: "host:workspace/1\n:7", createdAt: 5 }];
    await cache.store(remote, { ...page, shown }, { openUntil: clock.now + 1_000 });
    const saved = clock.now;
    clock.now += 2_000;
    expect(await cache.read(remote)).toBeNull();
    await cache.renew(remote, clock.now + 1_000);
    expect(await cache.read(remote)).toEqual({ ...page, shown });
    const wait = gate(), encrypt = sealing.seal.bind(sealing);
    vi.spyOn(sealing, "seal").mockImplementationOnce(async text => { await wait.pause(); return encrypt(text); });
    const renewing = cache.renew(remote, clock.now + 5_000);
    await wait.ready;
    try { await cache.purge(remote); } finally { wait.release(); }
    await renewing;
    expect(await cache.read(remote)).toBeNull();
    await cache.store(remote, page);
    clock.now = saved + 31 * 24 * 60 * 60_000 + 2_000;
    await cache.renew(remote, undefined);
    expect(await cache.read(remote)).toBeNull();
  });

  it("names what is saved for one owner, leaving out what can't be read", async () => {
    const { cache, files } = fixture();
    const { accountId, hostId, workspaceId } = remote;
    const second = { ...remote, chatId: "second" }, elsewhere = { ...remote, workspaceId: randomUUID() };
    for (const scope of [remote, second, elsewhere, { ...remote, hostId: randomUUID() }, { ...remote, accountId: "other" }])
      await cache.store(scope, page);
    const sorted = (scopes: readonly WorkspaceScope[]) => scopes.map(scope => scope.workspaceId + scope.chatId).sort();
    expect(sorted(await cache.saved({ accountId, hostId }))).toEqual(sorted([remote, second, elsewhere]));
    expect(sorted(await cache.saved({ accountId, hostId, workspaceId }))).toEqual(sorted([remote, second]));
    await cache.purge(second);
    writeFileSync(files().find(name => name.includes("history"))!, "damaged", { mode: 0o600 });
    expect((await cache.saved({ accountId })).length + (await cache.saved({ accountId: "other" })).length).toBe(3);
  });

  it("blocks a page still being sealed when its host is cleared", async () => {
    const { cache, open, sealing, files } = fixture();
    const wait = gate(), encrypt = sealing.seal.bind(sealing);
    vi.spyOn(sealing, "seal").mockImplementationOnce(async text => { await wait.pause(); return encrypt(text); });
    const saving = cache.store(remote, page);
    await wait.ready;
    try { open().cache.clear({ accountId: remote.accountId, hostId: remote.hostId }); } finally { wait.release(); }
    await saving;
    expect(files()).toEqual([]);
  });

  it("discards a late decrypted page after purge and blocks a late first save", async () => {
    const { open, cache, sealing } = fixture();
    await cache.store(remote, page);
    const wait = gate(), decrypt = sealing.unseal.bind(sealing);
    vi.spyOn(sealing, "unseal").mockImplementationOnce(async bytes => { await wait.pause(); return decrypt(bytes); });
    const reading = cache.read(remote);
    await wait.ready;
    try { await open().cache.purge(remote); } finally { wait.release(); }
    expect(await reading).toBeNull();
    const saving = gate(), encrypt = sealing.seal.bind(sealing);
    vi.spyOn(sealing, "seal").mockImplementationOnce(async text => { await saving.pause(); return encrypt(text); });
    const pending = cache.store(remote, page);
    await saving.ready;
    try { await open().cache.purge(remote); } finally { saving.release(); }
    await pending;
    expect(await open().cache.read(remote)).toBeNull();
  });

  it("keeps the newer save if an earlier one finishes last and refuses oversized replacements", async () => {
    const { cache, open, sealing } = fixture();
    const wait = gate(), encrypt = sealing.seal.bind(sealing);
    vi.spyOn(sealing, "seal").mockImplementationOnce(async text => { await wait.pause(); return encrypt(text); });
    const older = cache.store(remote, page);
    await wait.ready;
    const latest = { ...page, before: "previous" };
    try { await open().cache.store(remote, latest); } finally { wait.release(); }
    await older;
    const huge = Array.from({ length: 100 }, (_, i) => ({ ...page.messages[0]!, id: "m" + i, text: "x".repeat(16_384) }));
    await expect(cache.store(remote, { ...page, messages: huge })).rejects.toThrow();
    expect(await open().cache.read(remote)).toEqual(latest);
  });

  it("purges a crash remnant for this page and leaves other entries alone", async () => {
    const { cache, files } = fixture();
    await cache.store(remote, page);
    const file = files()[0]!;
    const other = { ...remote, chatId: "other" };
    await cache.store(other, page);
    copyFileSync(file, file + ".tmp");
    await cache.purge(remote);
    expect(files()).toHaveLength(1);
    expect(await cache.read(other)).toEqual(page);
  });

  it("refuses mismatched ciphertext and preserves the last good page on a failed replacement", async () => {
    const { dir, cache, sealing, files } = fixture();
    await cache.store(remote, page);
    const file = files()[0]!;
    const other = fixture(sealing);
    await other.cache.store(remote, page);
    copyFileSync(file, other.files()[0]!);
    await expect(other.cache.read(remote)).rejects.toThrow();
    const alternate = { ...remote, accountId: "other" };
    await cache.store(alternate, page);
    copyFileSync(file, files().find(name => name !== file)!);
    await expect(cache.read(alternate)).rejects.toThrow();
    vi.spyOn(sealing, "seal").mockRejectedValueOnce(new Error("secret"));
    await expect(cache.store(remote, { ...page, messages: [] })).rejects.toThrow();
    expect(await cache.read(remote)).toEqual(page);
    rmSync(file);
    const target = join(dir, "outside");
    writeFileSync(target, "untouched", { mode: 0o600 });
    symlinkSync(target, file);
    await expect(cache.store(remote, page)).rejects.toThrow();
    expect(readFileSync(target, "utf8")).toBe("untouched");
    chmodSync(dir, 0o755);
    await expect(cache.read(remote)).rejects.toThrow();
  });
});

describe("a half-written message", () => {
  const chat = (n: number) => ({ ...remote, chatId: `chat-${n}` });
  it("is kept encrypted for one account, computer and chat, through a restart, until it is removed", async () => {
    const { dir, queue, open, files } = fixture();
    expect(await queue.draft(remote)).toBeNull();
    await queue.keepDraft(remote, null);
    expect(files()).toEqual([]);
    await queue.keepDraft(remote, { text: "half a " });
    await queue.keepDraft(remote, { text: "half a sentence" });
    expect(files().map(file => readFileSync(file, "utf8")).join()).not.toContain("half");
    // Access that changed, or a computer added again, takes nobody's words away.
    expect(await open().queue.draft({ ...remote, pairingId: randomUUID(), accessRevision: "v2" } as never)).toEqual({ text: "half a sentence" });
    for (const other of [{ accountId: "account-two" }, { hostId: randomUUID() }, { chatId: "chat-two" }]) expect(await queue.draft({ ...remote, ...other })).toBeNull();
    // Nor does signing out, or removing the computer: they have no other copy.
    forgetSaved(dir, remote.accountId);
    open().forgetHost({ accountId: remote.accountId, hostId: remote.hostId });
    expect(await open().queue.draft(remote)).toEqual({ text: "half a sentence" });
    expect([await queue.list(remote), await queue.chats(remote)]).toEqual([[], []]);
    await queue.keepDraft(remote, null);
    expect([await open().queue.draft(remote), files()]).toEqual([null, []]);
  });

  it("isn't written once its account has gone, and a damaged one is replaced", async () => {
    const { queue, files } = fixture();
    await expect(queue.keepDraft(remote, { text: "late" }, () => false)).rejects.toMatchObject({ code: "unavailable" });
    expect(files()).toEqual([]);
    await queue.keepDraft(remote, { text: "before" });
    writeFileSync(files()[0]!, "not sealed");
    expect(await queue.draft(remote)).toBeNull();
    await queue.keepDraft(remote, { text: "after" });
    expect(await queue.draft(remote)).toEqual({ text: "after" });
  });

  it("remembers its files with it, also without a word, and reads what a version before them kept", async () => {
    const { queue, open, files, sealing } = fixture(), written = { text: "look at ", files: [picture] };
    await queue.keepDraft(remote, written);
    expect(readFileSync(files()[0]!, "utf8")).not.toContain("plan.png");
    expect(await open().queue.draft(remote)).toEqual(written);
    await queue.keepDraft(remote, { text: "", files: [picture] });
    expect(await open().queue.draft(remote)).toEqual({ text: "", files: [picture] });
    // A text alone stands as that version wrote it, so it still reads this one.
    const seal = vi.spyOn(sealing, "seal");
    await queue.keepDraft(remote, { text: "half", files: [] });
    expect(JSON.parse(seal.mock.calls[0]![0])).toMatchObject({ data: "half" });
    expect(await open().queue.draft(remote)).toEqual({ text: "half" });
    await expect(queue.keepDraft(remote, { text: "", files: [{ ...picture, name: "../plan.png" }] })).rejects.toThrow("Workspace storage unavailable");
    expect(await open().queue.draft(remote)).toEqual({ text: "half" });
  });

  it("is kept for the two hundred chats written in last", async () => {
    const { queue, files } = fixture();
    for (let n = 0; n < 200; n++) await queue.keepDraft(chat(n), { text: `text ${n}` });
    for (const file of files()) utimesSync(file, 1_000, 1_000);
    await queue.keepDraft(chat(0), { text: "text 0, longer" });
    await queue.keepDraft(chat(200), { text: "text 200" });
    expect([files().length, await queue.draft(chat(0)), await queue.draft(chat(200))]).toEqual([200, { text: "text 0, longer" }, { text: "text 200" }]);
  });
});

it("names the chats one account has prompts for on one computer, and no other's", async () => {
  const { queue, open, files } = fixture();
  const here = { accountId: remote.accountId, hostId: remote.hostId, profileId: remote.profileId };
  expect(await queue.chats(here)).toEqual([]);
  const other = { ...remote, chatId: "chat-two" };
  for (const scope of [remote, other, { ...remote, accountId: "account-two" }, { ...remote, hostId: randomUUID() }])
    await queue.putUnsent(scope, { ...draft, operationId: randomUUID() });
  const { workspaceId } = remote;
  const both = [{ workspaceId, chatId: "chat-one" }, { workspaceId, chatId: "chat-two" }];
  expect([...await open().queue.chats(here)].sort((a, b) => a.chatId.localeCompare(b.chatId))).toEqual(both);

  const before = files();
  await queue.putUnsent({ ...remote, chatId: "chat-three" }, { ...draft, operationId: randomUUID() });
  const added = files().find(file => !before.includes(file))!;
  writeFileSync(added, "not sealed");
  expect([...await queue.chats(here)].sort((a, b) => a.chatId.localeCompare(b.chatId))).toEqual(both);
});

it("takes back the send of a prompt the host never started, also behind one that waits there", async () => {
  const { queue } = fixture();
  const [first, second, third] = [randomUUID(), randomUUID(), randomUUID()] as const;
  for (const operationId of [first, second, third]) await queue.putUnsent(remote, { ...draft, operationId });
  await queue.claimUnsent(remote, first);
  await queue.noteWaiting(remote, first);
  await queue.claimUnsent(remote, second);
  await queue.restoreUnsent(remote, third);
  await queue.restoreUnsent(remote, second);
  expect((await queue.list(remote)).map(item => [item.operationId, item.state])).toEqual([[first, "waiting"], [second, "unsent"], [third, "unsent"]]);
  await queue.claimUnsent(remote, second);
  await queue.noteReceipt(remote, second);
  await queue.restoreUnsent(remote, second);
  expect((await queue.list(remote))[1]).toMatchObject({ state: "uncertain", receiptHeld: true });
});

it("finds only a sendable queue head for the current pairing after restart", async () => {
  const { queue, open } = fixture();
  const pending = (deviceId = remote.deviceId, generation = 1) => open().queue.chats(remote, {
    deviceId, pairingId: remote.pairingId, binding: () => generation,
  });
  await queue.keepDraft(remote, { text: "draft" });
  expect(await pending()).toEqual([]);
  await queue.putUnsent(remote, draft);
  expect(await pending()).toHaveLength(1);
  expect(await pending(randomUUID())).toEqual([]);
  expect(await pending(undefined, 2)).toEqual([]);
  await queue.claimUnsent(remote, draft.operationId);
  await queue.putUnsent(remote, { ...draft, operationId: randomUUID() });
  expect(await pending()).toEqual([]);
});
