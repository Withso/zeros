import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseDesignSystemTokens } from "../design-system-files";
import { designSystemAddBrief } from "../design-agent-brief";
import { designSystemCheckoutPath, designSystemOverviewSwatches, designSystemReadAgo, designSystemReadmeExcerpt, designSystemViewSections } from "../design-system-view";

const system = parseDesignSystemTokens(JSON.stringify({
  name: "Acme",
  description: "Quiet and dense.",
  radius: { tokens: [{ name: "radius-sm", value: "4px" }] },
  spacing: { tokens: [{ name: "space-1", value: "4px" }, { name: "space-2", value: "8px" }] },
  elevation: { tokens: [{ name: "lift-1", value: "1" }] },
  color: {
    themes: [{ id: "dark", name: "Dark" }, { id: "light", name: "Light" }],
    tokens: [
      { name: "bg1", value: { dark: "black", light: "white" } },
      { name: "accent", value: { dark: "royalblue" } },
      { name: "accent-2", value: { dark: "royalblue" } },
    ],
  },
}))!;

describe("designSystemViewSections", () => {
  it("lists every section in a fixed order; empty ones are marked and Files carries its count", () => {
    const sections = designSystemViewSections(system, 3);
    expect(sections.map((section) => section.id)).toEqual([
      "overview", "color", "typography", "spacing", "radius", "shadow", "fontWeight", "controlSize", "zIndex", "duration",
      "elevation", "components", "assets", "files",
    ]);
    expect(sections.filter((section) => section.empty).map((section) => section.id)).toEqual([
      "typography", "shadow", "fontWeight", "controlSize", "zIndex", "duration", "components", "assets",
    ]);
    expect(designSystemViewSections(system, 3, 2).find((section) => section.id === "assets")).toEqual({ id: "assets", label: "Assets", count: null, empty: false });
    expect(sections.at(-1)).toEqual({ id: "files", label: "Files", count: 3, empty: false });
    expect(sections.find((section) => section.id === "shadow")?.label).toBe("Shadows");
  });

  it("puts files' spellings of known scales on their fixed rows", () => {
    const aliased = parseDesignSystemTokens(JSON.stringify({
      name: "Aliased",
      shadows: { tokens: [{ name: "shadow-1", value: "0 1px 2px black" }] },
      "z-index": { tokens: [{ name: "z-menu", value: "10" }] },
      radii: { tokens: [] },
      typography: { families: { sans: "Inter" } },
    }))!;
    const sections = designSystemViewSections(aliased, 0);
    expect(sections.filter((section) => section.label === "Shadows")).toEqual([{ id: "shadows", label: "Shadows", count: null, empty: false }]);
    expect(sections.find((section) => section.id === "z-index")?.empty).toBe(false);
    expect(sections.find((section) => section.label === "Corner radius")?.empty).toBe(true);
    // Families alone are typography.
    expect(sections.find((section) => section.id === "typography")?.empty).toBe(false);
    expect(sections.map((section) => section.id).slice(-3)).toEqual(["components", "assets", "files"]);
  });

  it("reads the description under the name", () => {
    expect(system.description).toBe("Quiet and dense.");
  });
});

describe("designSystemOverviewSwatches", () => {
  // Node has no CSS.supports; every named colour here is a real one.
  beforeEach(() => vi.stubGlobal("CSS", { supports: () => true }));
  afterEach(() => vi.unstubAllGlobals());
  it("draws each colour once, from the first theme", () => {
    expect(designSystemOverviewSwatches(system)).toEqual(["black", "royalblue"]);
  });
});

describe("designSystemReadAgo", () => {
  it("says how long ago the folder was read", () => {
    expect(designSystemReadAgo(0, 30_000)).toBe("just now");
    expect(designSystemReadAgo(0, 4 * 60_000)).toBe("4m ago");
    expect(designSystemReadAgo(0, 125 * 60_000)).toBe("2h ago");
    expect(designSystemReadAgo(0, 50 * 60 * 60_000)).toBe("2d ago");
  });
});

describe("designSystemAddBrief", () => {
  it("asks the agent to add a missing section and to ask first", () => {
    const brief = designSystemAddBrief({ directory: "design", section: "Shadows" });
    expect(brief.label).toBe("Add Shadows to the design system");
    expect(brief.text).toContain('add "Shadows" to the design system "design/design-system"');
    expect(brief.text).toContain("ask me what should go in before you edit");
  });
});

describe("designSystemReadmeExcerpt", () => {
  it("keeps the opening of a README, without its title or later sections", () => {
    expect(designSystemReadmeExcerpt("# Button\r\n\r\nThe one button.\r\n\r\n- Primary\r\n\r\n## Sizes\r\n\r\n28px")).toBe("The one button.\n\n- Primary");
    expect(designSystemReadmeExcerpt("No title here.")).toBe("No title here.");
    // A title straight into a section: the first section's text.
    expect(designSystemReadmeExcerpt("\n# Button\n## Variants\nPrimary and ghost.\n## Sizes\n28")).toBe("Primary and ghost.");
    expect(designSystemReadmeExcerpt("\uFEFF---\ntitle: Button\n---\n# Button\n\nOne button.")).toBe("One button.");
    expect(designSystemReadmeExcerpt("Button\n======\n\nOne button.\n\nSizes\n-----\n28")).toBe("One button.");
    expect(designSystemReadmeExcerpt("# Button\n\nRun:\n\n```sh\n# install\npnpm i\n```\n\n## Next")).toBe("Run:\n\n```sh\n# install\npnpm i\n```");
    expect(designSystemReadmeExcerpt("# Button")).toBe("");
  });
});

describe("designSystemCheckoutPath", () => {
  it("keeps paths inside the checkout and refuses the rest", () => {
    expect(designSystemCheckoutPath("./src/ui/button.tsx")).toBe("src/ui/button.tsx");
    expect(designSystemCheckoutPath("../other/button.tsx")).toBeNull();
    expect(designSystemCheckoutPath("/etc/hosts")).toBeNull();
    expect(designSystemCheckoutPath("C:\\x.tsx")).toBeNull();
  });
});
