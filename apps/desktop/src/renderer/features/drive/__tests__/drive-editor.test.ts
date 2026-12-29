import { expect, it, vi } from "vitest";
import { DriveDraft, pendingDraft } from "../drive-draft";
import { deletionTitle, groupDriveBin } from "../drive-model";
import type { DriveFile } from "../../../platform/drive";

const text = (content: string, n: number) => ({
  content,
  kind: "text" as const,
  path: "a",
  bytes: content.length,
  versionId: String(n),
  media: { version: String(n), mimeType: "text/plain" },
});
it("retains failed edits while another file is open and adopts an idle writer without saving it again", async () => {
  const draft = new DriveDraft("one", async () => {
    throw Error("Drive unavailable");
  });
  draft.receive(text("before", 1));
  draft.receive(text("agent", 2));
  expect(draft.snapshot().text).toBe("agent");
  draft.type("kept");
  await draft.flush();
  new DriveDraft("two", async () => text("", 1)).receive(text("other", 1));
  expect(pendingDraft("one")?.snapshot()).toMatchObject({ error: "Drive unavailable", text: "kept" });
});
it("keeps the old base when both changed the same line", async () => {
  let base = "";
  const draft = new DriveDraft("overlap", async (input) => {
    base = input.base;
    return text(input.text, 3);
  });
  draft.receive(text("old", 1));
  draft.type("local");
  draft.receive(text("remote", 2));
  await draft.flush();
  expect(base).toBe("1");
  expect(pendingDraft("overlap")).toBeUndefined();
});
it("shows one folder name for a group across bin pages", () => {
  const group = groupDriveBin(
    ["a", "b"].map((path) => ({ path, groupId: "group", groupFolder: "old/notes", groupCount: 501 }) as DriveFile),
  );
  expect(group).toHaveLength(1);
  expect(deletionTitle(group[0]!)).toBe("notes");
  expect(group[0]!.count).toBe(501);
});
it("waits for two quiet seconds and drains the last keystrokes on departure during a save", async () => {
  vi.useFakeTimers();
  try {
    let finish!: () => void;
    const saved: string[] = [];
    const draft = new DriveDraft("delayed", async ({ text: value }) => {
      saved.push(value);
      if (saved.length === 1)
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
      return text(value, saved.length + 1);
    });
    draft.receive(text("", 1));
    draft.type("a");
    await vi.advanceTimersByTimeAsync(1000);
    draft.type("ab");
    await vi.advanceTimersByTimeAsync(1999);
    expect(saved).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    draft.type("abc");
    void draft.flush();
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(saved).toEqual(["ab", "abc"]);
  } finally {
    vi.useRealTimers();
  }
});
it("keeps native quit waiting for the pending save and the last keystroke after leaving", async () => {
  let quit: (() => Promise<void>) | undefined;
  const stop = vi.fn();
  vi.stubGlobal("window", {
    __ZEROS_NATIVE__: {
      beforeQuit(callback: () => Promise<void>) {
        quit = callback;
        return stop;
      },
    },
  });
  try {
    const saved: string[] = [];
    let resume!: () => void;
    const draft = new DriveDraft("closing", async ({ text: value }) => {
      if (!saved.length)
        await new Promise<void>((resolve) => {
          resume = resolve;
        });
      saved.push(value);
      return text(value, saved.length + 1);
    });
    draft.receive(text("", 1));
    draft.type("first");
    void draft.flush();
    draft.type("first last");
    draft.leave();
    expect(quit).toBeDefined();
    const done = quit!();
    resume();
    await done;
    expect(saved).toEqual(["first", "first last"]);
    expect(stop).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllGlobals();
  }
});
