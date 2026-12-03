import { beforeEach, describe, expect, it, vi } from "vitest";

import { loadWorkspaceFileRead } from "../../../workspace-file-data-cache";
import { buildUntrackedFiles } from "../changes-untracked-files";

vi.mock("../../../workspace-file-data-cache", () => ({
  loadWorkspaceFileRead: vi.fn(),
}));

beforeEach(() => {
  vi.mocked(loadWorkspaceFileRead).mockReset();
});

describe("untracked file line counts", () => {
  it("leaves counts unknown when the content exceeds the read limit", async () => {
    vi.mocked(loadWorkspaceFileRead).mockResolvedValue({
      kind: "too-large",
      path: "large.txt",
      bytes: 52_900_000,
    });

    const [file] = await buildUntrackedFiles("/repo", ["large.txt"]);

    expect(file).toMatchObject({
      status: "untracked",
      additions: 0,
      deletions: 0,
      lineCountsKnown: false,
      binary: false,
    });
  });

  it("counts lines when untracked text can be read", async () => {
    vi.mocked(loadWorkspaceFileRead).mockResolvedValue({
      kind: "text",
      path: "small.txt",
      bytes: 10,
      content: "one\ntwo\n",
    });

    const [file] = await buildUntrackedFiles("/repo", ["small.txt"]);

    expect(file).toMatchObject({
      additions: 2,
      deletions: 0,
      lineCountsKnown: true,
    });
  });
});
