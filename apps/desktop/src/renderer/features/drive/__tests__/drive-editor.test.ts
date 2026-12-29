import { expect, it } from "vitest";
import { DriveDraft, pendingDraft, historyRows } from "../drive-draft";
import { deletionTitle, groupDriveBin } from "../drive-model";
import type { DriveFile, DriveVersion } from "../../../platform/drive";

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
it("groups uninterrupted stretches of person saves and preserves every stored version", () => {
  const saved = (number: number, minutes: number, who = "person") =>
    ({ number, when: minutes * 60000, kind: "saved", who }) as DriveVersion;
  const raw = [
    saved(8, 52),
    saved(7, 44),
    saved(6, 35),
    saved(5, 24),
    saved(4, 23, "claude"),
    saved(3, 22),
    { ...saved(2, 21), kind: "restored" as const },
    saved(1, 20),
  ];
  expect(historyRows(raw).map((v) => v.number)).toEqual([8, 5, 4, 3, 2, 1]);
  expect(raw).toHaveLength(8);
});
it("shows one folder name for a group across bin pages", () => {
  const group = groupDriveBin(
    ["a", "b"].map((path) => ({ path, groupId: "group", groupFolder: "old/notes", groupCount: 501 }) as DriveFile),
  );
  expect(group).toHaveLength(1);
  expect(deletionTitle(group[0]!)).toBe("notes");
  expect(group[0]!.count).toBe(501);
});
