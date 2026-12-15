import { describe, expect, it } from "vitest";

import { designSystemFileGroups, designSystemFileKind, designSystemFileShownIn, designSystemFileSize } from "../design-system-files-view";

const root = "Design/design-system";

describe("designSystemFileGroups", () => {
  it("puts folders first with their counts, then top-level files by what they are", () => {
    const groups = designSystemFileGroups([
      `${root}/tokens.json`,
      `${root}/README.md`,
      `${root}/components/Button/README.md`,
      `${root}/components/Button/preview.html`,
      `${root}/components/bundle.css`,
      `${root}/assets/logo.svg`,
      `${root}/preview.css`,
      `${root}/notes.bin`,
      "Design/other.md",
    ], root);
    expect(groups.folders.map((folder) => [folder.name, folder.count])).toEqual([["assets", 1], ["components", 3]]);
    // Inside a folder: folders, then files, by name.
    expect(groups.folders[1].children.map((child) => child.name)).toEqual(["Button", "bundle.css"]);
    expect(groups.documents.map((file) => file.name)).toEqual(["README.md"]);
    expect(groups.data.map((file) => file.name)).toEqual(["tokens.json"]);
    expect(groups.styles.map((file) => file.name)).toEqual(["preview.css"]);
    expect(groups.other.map((file) => file.name)).toEqual(["notes.bin"]);
  });
});

describe("file words", () => {
  it("names what a file is, where it shows and its size", () => {
    expect(designSystemFileKind("preview.html")).toBe("HTML page");
    expect(designSystemFileKind("logo.svg")).toBe("Image");
    expect(designSystemFileShownIn("README.md")).toEqual({ label: "Overview", section: "overview" });
    expect(designSystemFileShownIn("components/Button/README.md")?.section).toBe("components");
    expect(designSystemFileShownIn("assets/logo.svg")).toEqual({ label: "Assets", section: "assets" });
    expect(designSystemFileSize(719)).toBe("719 B");
    expect(designSystemFileSize(18 * 1024)).toBe("18 KB");
  });
});
