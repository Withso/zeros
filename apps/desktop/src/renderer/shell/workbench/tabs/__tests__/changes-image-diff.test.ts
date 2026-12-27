import { beforeEach, describe, expect, it, vi } from "vitest";
import { readWorkspaceBlobImage, readWorkspaceFile } from "@/renderer/platform/files";
import { isChangesImage, loadChangesImages, patchBlobIds, svgPicture } from "../changes-image-diff";
import type { ChangedFile } from "../changes-parse";

vi.mock("@/renderer/platform/files", () => ({ readWorkspaceBlobImage: vi.fn(), readWorkspaceFile: vi.fn() }));

const image = (path: string, tag: string, blob?: string) => ({ kind: "image" as const, path, bytes: tag.length, dataUrl: `data:image/png;base64,${tag}`, ...(blob ? { blobId: blob } : {}) });
const file = (extra: Partial<ChangedFile> = {}): ChangedFile =>
  ({ path: "assets/logo.png", status: "modified", additions: 0, deletions: 0, patch: "", binary: true, ...extra }) as ChangedFile;
const modified = "diff --git a/assets/logo.png b/assets/logo.png\nindex 1a2b3c4..5d6e7f8 100644\nBinary files a/assets/logo.png and b/assets/logo.png differ\n";

beforeEach(() => {
  vi.mocked(readWorkspaceBlobImage).mockReset();
  vi.mocked(readWorkspaceFile).mockReset();
});

describe("patchBlobIds", () => {
  it("names both sides, and no side for an added or deleted file", () => {
    expect(patchBlobIds(modified)).toEqual({ before: "1a2b3c4", after: "5d6e7f8" });
    expect(patchBlobIds("new file mode 100644\nindex 0000000..5d6e7f8\n")).toEqual({ before: null, after: "5d6e7f8" });
    expect(patchBlobIds("deleted file mode 100644\nindex 1a2b3c4..0000000\n")).toEqual({ before: "1a2b3c4", after: null });
    expect(patchBlobIds("Binary files differ\n")).toBeNull();
  });

  it("treats raster images as pictures and leaves SVG its text diff", () => {
    expect(isChangesImage("a/b.PNG")).toBe(true);
    expect(isChangesImage("icon.webp")).toBe(true);
    expect(isChangesImage("icon.svg")).toBe(false);
  });
});

describe("svgPicture", () => {
  it("draws the source as it is, with its size in bytes", () => {
    const source = "<svg><text>Größe #1 100%</text></svg>";
    const picture = svgPicture(source) as { src: string; bytes: number };
    expect(picture.bytes).toBe(Buffer.byteLength(source));
    expect(picture.src).toMatch(/^data:image\/svg\+xml;charset=utf-8;base64,/);
    expect(Buffer.from(picture.src.split(",")[1]!, "base64").toString()).toBe(source);
  });
});

describe("loadChangesImages", () => {
  it("reads both sides of a commit by blob id, the old one at its old path", async () => {
    vi.mocked(readWorkspaceBlobImage).mockImplementation(async (_cwd, path, blob) => image(path, blob, `${blob}000`));
    const images = await loadChangesImages("/repo", file({ oldPath: "old/logo.png" }), { workspaceId: "w", path: "assets/logo.png", diffScope: "commit", diffSha: "abc" }, modified);
    expect(images).toEqual({
      before: { src: "data:image/png;base64,1a2b3c4", bytes: 7 },
      after: { src: "data:image/png;base64,5d6e7f8", bytes: 7 },
    });
    expect(readWorkspaceBlobImage).toHaveBeenCalledWith("/repo", "old/logo.png", "1a2b3c4");
  });

  it("reads a working-tree side Git has not stored from disk, but only for working-tree comparisons", async () => {
    vi.mocked(readWorkspaceBlobImage).mockImplementation(async (_cwd, path, blob) =>
      blob === "5d6e7f8" ? { kind: "error", path, bytes: 0, error: "This version isn't stored in Git." } : image(path, blob, blob));
    vi.mocked(readWorkspaceFile).mockResolvedValue(image("assets/logo.png", "disk"));
    const query = { workspaceId: "w", path: "assets/logo.png", diffScope: "uncommitted" as const };
    expect((await loadChangesImages("/repo", file(), query, modified)).after).toEqual({ src: "data:image/png;base64,disk", bytes: 4 });
    expect((await loadChangesImages("/repo", file(), { ...query, diffScope: "staged" }, modified)).after)
      .toEqual({ unavailable: "This version isn't stored in Git." });
  });

  it("never shows an older runtime's current file as an earlier version", async () => {
    vi.mocked(readWorkspaceBlobImage).mockImplementation(async (_cwd, path) => image(path, "current"));
    expect(await loadChangesImages("/repo", file(), { workspaceId: "w", path: "assets/logo.png", diffScope: "commit", diffSha: "abc" }, modified)).toEqual({
      before: { unavailable: "Update Zeros on this workspace to see earlier versions." },
      after: { unavailable: "Update Zeros on this workspace to see earlier versions." },
    });
  });

  it("shows an untracked image from disk and an oversized side as a note", async () => {
    vi.mocked(readWorkspaceFile).mockResolvedValue({ kind: "too-large", path: "assets/logo.png", bytes: 9e6 });
    expect(await loadChangesImages("/repo", file({ status: "untracked", binary: false }), { workspaceId: "w", path: "assets/logo.png" }, ""))
      .toEqual({ after: { unavailable: "This image is too large to show." } });
    vi.mocked(readWorkspaceFile).mockResolvedValue({ kind: "error", path: "assets/logo.png", bytes: 0, error: "file no longer exists on disk" });
    expect(await loadChangesImages("/repo", file({ status: "untracked", binary: false }), { workspaceId: "w", path: "assets/logo.png" }, ""))
      .toEqual({ after: { unavailable: "This file no longer exists on disk." } });
    expect(readWorkspaceBlobImage).not.toHaveBeenCalled();
  });
});
