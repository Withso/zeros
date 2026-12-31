// Gate 2.6c: remote Create drafts are saved here, one per account, Mac and
// repository, and never touch the Local/Cloud Create drafts. The Local/Cloud
// carry is never used across machines.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createComposerDrafts } from "../../../state/create-composer-drafts";
import { REMOTE_CREATE_DRAFTS_KEY, RemoteCreateDrafts } from "../remote-create-drafts";

const scope = (account: string, hostId: string, repositoryId: string | null) => ({ account, hostId, repositoryId });

afterEach(() => {
  vi.restoreAllMocks();
});

describe("remote Create drafts", () => {
  it("keeps one draft per account, Mac and repository", () => {
    const drafts = new RemoteCreateDrafts();
    drafts.set(scope("a", "mac1", "web"), { text: "one" });
    drafts.set(scope("a", "mac1", "docs"), { text: "two" });
    drafts.set(scope("a", "mac2", "web"), { text: "three" });
    drafts.set(scope("b", "mac1", "web"), { text: "four" });
    expect(drafts.get(scope("a", "mac1", "web"))).toEqual({ text: "one" });
    expect(drafts.get(scope("b", "mac1", "web"))).toEqual({ text: "four" });
    expect(drafts.get(scope("a", "mac1", null))).toBeUndefined();
    drafts.forget("a", "mac1");
    expect(drafts.get(scope("b", "mac1", "web"))).toEqual({ text: "four" });
    expect(drafts.size()).toBe(2);
    drafts.set(scope("a", "mac2", "web"), { text: "" });
    expect(drafts.size()).toBe(1);
  });

  it("reads what an older version wrote, and writes what an older version reads", () => {
    const disk = new Map<string, string>(), storage = { getItem: (key: string) => disk.get(key) ?? null, setItem: (key: string, value: string) => { disk.set(key, value); } };
    const web = scope("a", "mac1", "web"), key = JSON.stringify(["a", "mac1", "web"]);
    disk.set(REMOTE_CREATE_DRAFTS_KEY, JSON.stringify([[key, "Fix it"]]));
    const drafts = new RemoteCreateDrafts(storage), choice = { agent: "codex", modelId: "deep", effort: "high" };
    expect(drafts.get(web)).toEqual({ text: "Fix it" });
    expect(drafts.hasDraft("a", id => id === "mac1")).toBe(true);
    expect(drafts.hasDraft("a", id => id === "mac2")).toBe(false);
    expect(drafts.hasDraft("b", id => id === "mac1")).toBe(false);
    drafts.set(web, { text: "Fix it", choice });
    drafts.flush();
    // It takes the first four of a row: name, text, files, and since when they wait. The last one only as a number.
    expect(JSON.parse(disk.get(REMOTE_CREATE_DRAFTS_KEY)!)).toEqual([[key, "Fix it", [], null, choice]]);
    expect(new RemoteCreateDrafts(storage).get(web)).toEqual({ text: "Fix it", choice });
    disk.set(REMOTE_CREATE_DRAFTS_KEY, JSON.stringify([[key, "Fix it", [], null, { agent: 3 }]]));
    expect(new RemoteCreateDrafts(storage).get(web)).toEqual({ text: "Fix it" });
  });

  it("keeps the text and gives up the files of an account that left this Mac, also on disk", () => {
    const disk = new Map<string, string>(), storage = { getItem: (key: string) => disk.get(key) ?? null, setItem: (key: string, value: string) => { disk.set(key, value); } };
    const file = (n: number) => ({ attachmentId: `00000000-0000-4000-8000-00000000000${n}`, name: "shot.png", mimeType: "image/png", size: 3, sourceRecoveryId: `source-${n}` });
    const drafts = new RemoteCreateDrafts(storage), choice = { agent: "codex", modelId: null };
    drafts.set(scope("a", "mac1", "web"), { text: "Look at this", files: [file(1)], choice });
    drafts.set(scope("a", "mac2", null), { text: "", files: [file(2)] });
    drafts.move(scope("a", "mac1", null), "chat", [file(3)]);
    drafts.set(scope("a", "mac1", "docs"), { text: "Words alone" });
    drafts.set(scope("b", "mac1", "web"), { text: "Theirs", files: [file(4)] });
    expect(drafts.dropFiles(account => account === "c")).toEqual([]);
    expect(drafts.dropFiles(account => account === "a")).toEqual(["source-1", "source-2", "source-3"]);
    for (const now of [drafts, new RemoteCreateDrafts(storage)]) {
      expect(now.get(scope("a", "mac1", "web"))).toEqual({ text: "Look at this", choice });
      expect(now.get(scope("a", "mac1", "docs"))).toEqual({ text: "Words alone" });
      expect(now.get(scope("b", "mac1", "web"))).toEqual({ text: "Theirs", files: [file(4)] });
      expect(now.size()).toBe(3);
    }
    drafts.flush();
  });

  it("drops them when main says who left: one that signed out, or everyone who isn't signed in", async () => {
    const heard = new Map<string, (payload: unknown) => void>(), discarded: string[][] = [];
    vi.resetModules();
    vi.doMock("../../../platform/runtime", async original => ({ ...await original<object>(), nativeListen: async (name: string, handler: (payload: unknown) => void) => { heard.set(name, handler); return () => {}; } }));
    vi.doMock("../../agent/attachment-sources", () => ({ discardAttachmentSources: async (ids: string[]) => { discarded.push(ids); } }));
    try {
      const { createDrafts } = await import("../remote-create-drafts"), files = (id: string) => [{ attachmentId: "00000000-0000-4000-8000-000000000001", name: "shot.png", mimeType: "image/png", size: 3, sourceRecoveryId: id }];
      for (const account of ["a", "b", "c"]) createDrafts.set(scope(account, "mac1", "web"), { text: account, files: files(account) });
      heard.get("message-files-left")!({ signedOut: "a" });
      expect(createDrafts.all().map(draft => !!draft.files)).toEqual([false, true, true]);
      heard.get("message-files-left")!({ held: ["c", "d"] });
      expect(createDrafts.all().map(draft => !!draft.files)).toEqual([false, false, true]);
      expect(discarded).toEqual([["a"], ["b"]]);
    } finally {
      vi.doUnmock("../../../platform/runtime");
      vi.doUnmock("../../agent/attachment-sources");
      vi.resetModules();
    }
  });

  it("has the text again after a restart, until its Mac is forgotten", () => {
    vi.useFakeTimers();
    const disk = new Map<string, string>(), storage = { getItem: (key: string) => disk.get(key) ?? null, setItem: vi.fn((key: string, value: string) => { disk.set(key, value); }) };
    const drafts = new RemoteCreateDrafts(storage);
    for (const text of ["F", "Fi", "Fix"]) drafts.set(scope("a", "mac1", "web"), { text });
    drafts.set(scope("b", "mac2", "web"), { text: "other" });
    expect(storage.setItem).not.toHaveBeenCalled();
    vi.advanceTimersByTime(300);
    expect(storage.setItem).toHaveBeenCalledOnce();
    drafts.set(scope("a", "mac1", "web"), { text: "Fix the menu" });
    // The window closes before the next save was due.
    drafts.flush();
    const next = new RemoteCreateDrafts(storage);
    expect([next.get(scope("a", "mac1", "web")), next.get(scope("b", "mac2", "web"))]).toEqual([{ text: "Fix the menu" }, { text: "other" }]);
    next.forget("a", "mac1");
    expect(disk.get(REMOTE_CREATE_DRAFTS_KEY)).not.toContain("Fix the menu");
    expect(new RemoteCreateDrafts(storage).size()).toBe(1);
    for (const broken of ["{", "null", '[["x","y"],3]']) {
      disk.set(REMOTE_CREATE_DRAFTS_KEY, broken);
      expect(new RemoteCreateDrafts(storage).size()).toBe(0);
    }
    vi.useRealTimers();
  });

  it("keeps what it can read of a message's files, and nothing that an earlier app would show as a message", () => {
    const disk = new Map<string, string>(), storage = { getItem: (key: string) => disk.get(key) ?? null, setItem: (key: string, value: string) => { disk.set(key, value); } };
    const file = (n: number) => ({ attachmentId: `66666666-6666-4666-8666-66666666666${n}`, name: `${n}.png`, mimeType: "image/png", size: 3, sourceRecoveryId: `77777777-7777-4777-8777-77777777777${n}` });
    const drafts = new RemoteCreateDrafts(storage), web = scope("a", "mac1", "web");
    drafts.set(web, { text: "Look", files: [file(1)] });
    drafts.set(scope("a", "mac1", "docs"), { text: "", files: [file(2)] });
    drafts.move(web, "remote:mac1:ws:chat", [file(3), file(4)]);
    const rows = JSON.parse(disk.get(REMOTE_CREATE_DRAFTS_KEY)!) as [string, string, unknown[]][];
    // An earlier app reads the key and the text, and leaves out a row without one.
    expect(rows.map(([, text]) => text)).toEqual(["Look", "", ""]);
    rows[0]![2].push({ ...file(5), name: "../a.png" }, null, { ...file(6), sourceRecoveryId: 1 });
    disk.set(REMOTE_CREATE_DRAFTS_KEY, JSON.stringify(rows));
    const next = new RemoteCreateDrafts(storage);
    expect([next.get(web), next.get(scope("a", "mac1", "docs"))]).toEqual([{ text: "Look", files: [file(1)] }, { text: "", files: [file(2)] }]);
    // Only what is in a new chat's box already is on its way.
    expect([1, 2, 3, 4].map(n => next.going(file(n).attachmentId)?.name)).toEqual([undefined, undefined, "3.png", "4.png"]);
    for (const n of [1, 3]) next.gone(file(n).attachmentId);
    expect([next.get(web)?.files, next.going(file(3).attachmentId), next.going(file(4).attachmentId)]).toEqual([[file(1)], undefined, file(4)]);
    next.gone(file(4).attachmentId);
    expect(next.size()).toBe(2);
    next.move(web, "remote:mac1:ws:chat", [file(3)]);
    next.forget("a", "mac1");
    expect(next.size()).toBe(0);
  });

  it("keeps a long draft whole: the host's prompt limit is enforced at Create, never by cutting text", () => {
    const drafts = new RemoteCreateDrafts();
    const text = "a".repeat(150_000);
    drafts.set(scope("a", "mac1", "web"), { text });
    expect(drafts.get(scope("a", "mac1", "web"))?.text).toBe(text);
  });

  it("never writes to the Local/Cloud Create drafts", () => {
    const set = vi.spyOn(createComposerDrafts, "set");
    const carry = vi.spyOn(createComposerDrafts, "carry");
    const drafts = new RemoteCreateDrafts();
    drafts.set(scope("a", "mac1", "web"), { text: "secret plan" });
    drafts.forget("a", "mac1");
    expect(set).not.toHaveBeenCalled();
    expect(carry).not.toHaveBeenCalled();
  });
});

it("moves words with their files and model after a text that waits there, never to another account or computer", () => {
  const drafts = new RemoteCreateDrafts(), file = (attachmentId: string) => ({ attachmentId, sourceRecoveryId: attachmentId }) as never;
  const from = { account: "me", hostId: "mac", repositoryId: "tools" }, to = { ...from, repositoryId: "web" }, choice = { agent: "codex", modelId: "deep" };
  drafts.set(from, { text: "Plan it", files: [file("plan")], choice });
  for (const elsewhere of [{ ...to, hostId: "studio" }, { ...to, account: "you" }, from]) expect(drafts.moveInto(from, elsewhere)).toBe(false);
  expect([drafts.size(), drafts.get(from)?.text]).toEqual([1, "Plan it"]);
  drafts.set(to, { text: "Fix the menu", files: [file("menu")] });
  expect(drafts.moveInto(from, to)).toBe(true);
  expect(drafts.all()).toEqual([{ text: "Fix the menu\n\nPlan it", files: [file("menu"), file("plan")], choice }]);
  expect(drafts.moveInto(from, to)).toBe(false);
});

it("pushes out nobody's text while it moves one", () => {
  const drafts = new RemoteCreateDrafts();
  for (let n = 0; n < 64; n++) drafts.set({ account: "me", hostId: "mac", repositoryId: `r${n}` }, { text: `Text ${n}` });
  expect(drafts.moveInto({ account: "me", hostId: "mac", repositoryId: "r9" }, { account: "me", hostId: "mac", repositoryId: "new" })).toBe(true);
  expect([drafts.size(), drafts.get({ account: "me", hostId: "mac", repositoryId: "r0" })?.text]).toEqual([64, "Text 0"]);
});
