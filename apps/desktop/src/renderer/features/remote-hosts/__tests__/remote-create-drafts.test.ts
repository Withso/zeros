// Gate 2.6c: remote Create drafts are saved here, one per account, Mac and
// repository, and never touch the Local/Cloud Create drafts. Moving work to a
// Mac copies the text only: the original stays, attachments don't travel, and
// the Local/Cloud carry is never used across machines.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createComposerDrafts, type CreateComposerDraft } from "../../../state/create-composer-drafts";
import { copyDraftText, copyTextToRemote, REMOTE_CREATE_DRAFTS_KEY, RemoteCreateDrafts } from "../remote-create-drafts";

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
    drafts.retainAccount("a");
    expect(drafts.get(scope("b", "mac1", "web"))).toBeUndefined();
    expect(drafts.size()).toBe(3);
    drafts.forgetHost("mac1");
    expect(drafts.size()).toBe(1);
    drafts.set(scope("a", "mac2", "web"), { text: "" });
    expect(drafts.size()).toBe(0);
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
    next.retainHosts(new Set(["mac2"]));
    expect(disk.get(REMOTE_CREATE_DRAFTS_KEY)).not.toContain("Fix the menu");
    expect(new RemoteCreateDrafts(storage).size()).toBe(1);
    for (const broken of ["{", "null", '[["x","y"],3]']) {
      disk.set(REMOTE_CREATE_DRAFTS_KEY, broken);
      expect(new RemoteCreateDrafts(storage).size()).toBe(0);
    }
    vi.useRealTimers();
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
    drafts.forgetHost("mac1");
    expect(set).not.toHaveBeenCalled();
    expect(carry).not.toHaveBeenCalled();
  });

  it("Copy text to a Mac copies the text only, keeps the original, and never carries the Local draft", () => {
    const carry = vi.spyOn(createComposerDrafts, "carry");
    const local: CreateComposerDraft = {
      text: "Refactor the parser",
      attachments: [{ id: "f1", name: "spec.pdf", mimeType: "application/pdf", size: 3, kind: "file", data: "" } as CreateComposerDraft["attachments"][number]],
      json: { type: "doc" },
      additionalDirectories: ["/Users/me/other"],
    };
    const before = structuredClone(local);
    const drafts = new RemoteCreateDrafts();
    expect(copyTextToRemote(drafts, local, scope("a", "mac1", "web"))).toBe(true);
    expect(drafts.get(scope("a", "mac1", "web"))).toEqual({ text: "Refactor the parser" });
    expect(local).toEqual(before);
    expect(carry).not.toHaveBeenCalled();
    // Text already there stays above the copy; blank text copies nothing.
    copyTextToRemote(drafts, { text: "And add tests" }, scope("a", "mac1", "web"));
    expect(drafts.get(scope("a", "mac1", "web"))).toEqual({ text: "Refactor the parser\n\nAnd add tests" });
    expect(copyDraftText({ text: "   " })).toBeNull();
  });
});
