import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  LAYOUT_RECIPES_FILE,
  layoutRecipeDocumentIsCurrent,
  renderLayoutRecipeDocument,
} from "../design-system/layout-recipes.mjs";
import {
  agentBrief,
  checkGeneratedDocs,
  generatedFiles,
} from "../design-system/build-design-docs.mjs";

const TEMPLATE = `# Layout recipes

### Panel or pane

{{recipe:panelOrPane}}

### Stat card or chart

{{recipe:statCardOrChart}}
`;

const FIXTURE = `export const layoutRecipeSnippets = {
  panelOrPane: (
    <Surface kind="canvas" as="section" />
  ),
  statCardOrChart: (
    <section className="bg-bg1-raised border-border1 rounded-xl border p-3">
      <span>12%</span>
    </section>
  ),
};
`;

const EXPECTED = [
  "# Layout recipes",
  "",
  "### Panel or pane",
  "",
  "```tsx",
  '<Surface kind="canvas" as="section" />',
  "```",
  "",
  "### Stat card or chart",
  "",
  "```tsx",
  '<section className="bg-bg1-raised border-border1 rounded-xl border p-3">',
  "  <span>12%</span>",
  "</section>",
  "```",
  "",
].join("\n");

const ROOT = process.cwd();

describe("typed layout recipe docs", () => {
  it("renders fenced snippets from the typed JSX fixture", () => {
    expect(renderLayoutRecipeDocument(TEMPLATE, FIXTURE)).toBe(EXPECTED);
  });

  it("detects stale markdown after a fixture prop changes", () => {
    const generated = renderLayoutRecipeDocument(TEMPLATE, FIXTURE);
    const changedFixture = FIXTURE.replace('kind="canvas"', 'kind="raised"');

    expect(layoutRecipeDocumentIsCurrent(TEMPLATE, FIXTURE, generated)).toBe(
      true,
    );
    expect(
      layoutRecipeDocumentIsCurrent(TEMPLATE, changedFixture, generated),
    ).toBe(false);
  });

  it("rejects recipe keys that are missing from the template", () => {
    expect(() =>
      renderLayoutRecipeDocument("# Layout\n{{recipe:panelOrPane}}", FIXTURE),
    ).toThrow(/statCardOrChart.*template/i);
  });

  it("keeps the always-loaded brief short and checks the generated reference", () => {
    const brief = agentBrief(ROOT);
    const reference = generatedFiles(ROOT)[LAYOUT_RECIPES_FILE];

    expect(brief).toContain("never invent a primitive");
    expect(brief).toContain("`agents/skills/zeros-ui-layout-recipes.md`");
    expect(brief).not.toContain("### Panel or pane");
    expect(brief).toContain("Related aiforui.dev sources:");
    expect(brief.indexOf("Related aiforui.dev sources:")).toBeLessThan(
      brief.indexOf("## Layout recipes"),
    );
    expect(reference).toContain('<Surface kind="canvas"');
    expect(
      checkGeneratedDocs(ROOT).filter(
        (violation) => violation.file === LAYOUT_RECIPES_FILE,
      ),
    ).toEqual([]);
  });

  it("reports stale generated recipe markdown", () => {
    const expected = generatedFiles(ROOT)[LAYOUT_RECIPES_FILE];
    const tempRoot = mkdtempSync(join(tmpdir(), "zeros-layout-recipes-"));
    const recipePath = join(tempRoot, LAYOUT_RECIPES_FILE);

    try {
      mkdirSync(dirname(recipePath), { recursive: true });
      writeFileSync(
        recipePath,
        expected.replace('kind="canvas"', 'kind="raised"'),
      );

      const violations = checkGeneratedDocs(tempRoot, {
        [LAYOUT_RECIPES_FILE]: expected,
      });
      expect(violations.map((violation) => violation.file)).toContain(
        LAYOUT_RECIPES_FILE,
      );
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
