import { describe, expect, it } from "vitest";

import type { DriveChatChange, DriveFile } from "../../../platform/drive";
import {
  answeredUploads,
  chatChangeText,
  deletionTitle,
  driveSize,
  groupDriveBin,
  groupDriveFiles,
  mergeDriveChanges,
  refusalText,
  unavailableText,
  uploadFailureText,
  writerName,
} from "../drive-model";

const now = new Date(2026, 11, 29, 16).getTime();
const DAY = 86_400_000;
const file = (path: string, age = 0, more: Partial<DriveFile> = {}): DriveFile => ({
  fileId: path, versionId: `${path}@1`, path, bytes: 10, when: now - age, who: "claude", chatId: null, versions: 1, ...more,
});
const paths = (files: DriveFile[]) => files.map((entry) => entry.path);

describe("the list", () => {
  it("puts what agents read first on top, then the days, newest first", () => {
    const groups = groupDriveFiles(
      [file("old.md", 9 * DAY), file("AGENTS.md", 40 * DAY), file("b.md", DAY), file("a.md"), file("MEMORY.md", 2 * DAY), file("notes/MEMORY.md")],
      now,
    );
    expect(groups.map((group) => [group.label, paths(group.files)])).toEqual([
      ["Agents read first", ["MEMORY.md", "AGENTS.md"]],
      ["Today", ["a.md", "notes/MEMORY.md"]],
      ["Yesterday", ["b.md"]],
      ["Last 30 days", ["old.md"]],
    ]);
  });

  it("puts changed files over the listed ones and leaves deleted ones out", () => {
    const listed = [file("a.md"), file("b.md"), file("c.md")];
    const changed = [file("b.md", 0, { versionId: "b.md@2" }), file("c.md", 0, { groupId: "g" }), file("d.md")];
    const merged = mergeDriveChanges(listed, changed);
    expect(paths(merged).sort()).toEqual(["a.md", "b.md", "d.md"]);
    expect(merged.find((entry) => entry.path === "b.md")!.versionId).toBe("b.md@2");
  });

  it("names writers and small sizes", () => {
    expect(["person", "app", "claude", "someone-new"].map(writerName)).toEqual(["You", "Zeros", "Claude", "Agent"]);
    expect(driveSize(640)).toBe("640 B");
    expect(driveSize(48_200)).toBe("48 KB");
  });
});

describe("the bin", () => {
  it("keeps one entry for each deletion, with its whole count", () => {
    const groups = groupDriveBin([
      file("run-1.csv", 0, { groupId: "many", groupCount: 34 }),
      file("run-2.csv", 0, { groupId: "many", groupCount: 34 }),
      file("notes/plan.md", DAY, { groupId: "one", groupCount: 1 }),
    ]);
    expect(groups.map((group) => [group.groupId, group.count, deletionTitle(group)])).toEqual([
      ["many", 34, "34 files"],
      ["one", 1, "plan.md"],
    ]);
  });
});

describe("adding files", () => {
  const taken = [
    { source: "/Users/sam/src/a.md", path: "src/a.md", code: "taken" as const, versionId: "a1" },
    { source: "/Users/sam/top.md", path: "top.md", code: "taken" as const, versionId: "t1" },
    { source: "/Users/sam/src/b.md", path: "src/b.md", code: "taken" as const, versionId: "b1" },
  ];
  // The engine names a file after its last part, so each answer names the folder it was found in.
  it("answers for a dropped folder inside that folder", () => {
    expect(answeredUploads(taken, "replace")).toEqual([
      { folder: "src", sources: [{ source: "/Users/sam/src/a.md", replace: "a1" }, { source: "/Users/sam/src/b.md", replace: "b1" }] },
      { folder: "", sources: [{ source: "/Users/sam/top.md", replace: "t1" }] },
    ]);
    expect(answeredUploads(taken, "both")).toEqual([
      { folder: "src", sources: [{ source: "/Users/sam/src/a.md", keepBoth: true }, { source: "/Users/sam/src/b.md", keepBoth: true }] },
      { folder: "", sources: [{ source: "/Users/sam/top.md", keepBoth: true }] },
    ]);
  });

  it("says why a file or a whole drop stayed out", () => {
    expect(refusalText("a/server.txt", "key")).toBe("server.txt looks like it holds a key or password.");
    expect(uploadFailureText("full")).toBe("The Drive holds up to 10,000 files.");
    expect(uploadFailureText("io")).toBeUndefined();
  });
});

it("says where a project has no Drive, and nothing for a failure", () => {
  expect(unavailableText("cloud")).toContain("in the cloud");
  expect(unavailableText("organization")).toContain("organization");
  expect(unavailableText("remote")).toContain("another computer");
  expect(unavailableText("io")).toBeNull();
});

it("puts one answer into one line", () => {
  const change = (kind: DriveChatChange["kind"], path = "notes/MEMORY.md"): DriveChatChange => ({ fileId: path, path, before: "1", after: "2", kind });
  expect(chatChangeText([change("changed")], false)).toBe("Changed MEMORY.md in the Drive");
  expect(chatChangeText([change("added")], false)).toBe("Added MEMORY.md to the Drive");
  expect(chatChangeText([change("deleted")], false)).toBe("Deleted MEMORY.md from the Drive");
  expect(chatChangeText([change("changed")], true)).toBe("Undid the change to MEMORY.md");
  expect(chatChangeText([change("changed"), change("added", "b")], false)).toBe("Changed 2 files in the Drive");
  expect(chatChangeText([change("changed"), change("added", "b")], true)).toBe("Undid 2 Drive changes");
});
