import { describe, expect, it } from "vitest";

import {
  designComponentOptionsBrief,
  designComponentOptionsFixBrief,
  designComputedValueBrief,
  designControlBoundValueBrief,
  designForcedValueBrief,
  designSourceFixBrief,
  designSyncBrief,
  designTidyBrief,
  designWarningsBrief,
} from "../design-agent-brief";

const source = {
  id: "app",
  title: "App styles",
  kind: "tailwind",
  path: "src/index.css",
  status: "error" as const,
  messages: [
    { level: "info" as const, text: "Compiled with Tailwind CSS 4.2.1." },
    { level: "error" as const, text: "src/index.css does not exist.", action: "agent" as const },
  ],
  themes: [],
  tokens: [],
  bytes: 0,
  revision: null,
};

describe("Design agent briefs", () => {
  it("asks for syncing set up through the skill, with the directory and what exists", () => {
    const empty = designSyncBrief("Shop - Design", []);
    expect(empty.label).toBe("Set up style syncing");
    expect(empty.text).toContain('Set up style syncing for the Design directory "Shop - Design".');
    expect(empty.text).toContain('Follow "Sync the application\'s styles" in the Zeros Design skill');
    expect(empty.text).toContain('"Shop - Design/meta/canvas.json"');
    expect(empty.text).toContain("`zeros-engine design styles`");
    expect(empty.text).toContain("Ask before changing application code.");
    expect(empty.text).toContain("declares no style sources yet");
    const existing = designSyncBrief("Shop - Design", [source]);
    expect(existing.label).toBe("Update style syncing");
    expect(existing.text).toContain('- "app" ("tailwind", "src/index.css"): error — "src/index.css does not exist."');
    expect(existing.text).not.toContain("Compiled with Tailwind");
  });

  it("names the one source to fix and what it reports", () => {
    const brief = designSourceFixBrief("Shop - Design", source);
    expect(brief.label).toBe("Fix style source App styles");
    expect(brief.text).toContain('The style source "app" in the Design directory "Shop - Design" needs fixing:');
    expect(brief.text).toContain("src/index.css does not exist.");
    expect(brief.text).toContain("Ask before changing application code.");
  });

  it("names the fonts list when App fonts needs fixing", () => {
    const brief = designSourceFixBrief("Shop - Design", { ...source, id: "@fonts", title: "App fonts", kind: "fonts", path: "fonts/Brand.woff2" });
    expect(brief.text).toContain('The App fonts (the `fonts` list) in the Design directory "Shop - Design" need fixing:');
  });

  it("asks for a forced value to be freed, naming the layer, property, rule, source and value", () => {
    const brief = designForcedValueBrief({
      directory: "Shop - Design",
      frame: "home.html",
      layer: "Card",
      nodeId: "home-card",
      property: "border-radius",
      label: "Corner radius",
      value: "4px",
      rule: ".legacy-card",
      source: "App styles",
    });
    expect(brief.label).toBe("Change Corner radius on Card");
    expect(brief.text).toContain('"home.html" in the Design directory "Shop - Design"');
    expect(brief.text).toContain('layer "Card" (data-oid "home-card")');
    expect(brief.text).toContain('"border-radius": "4px"');
    expect(brief.text).toContain('".legacy-card" in "App styles"');
    expect(brief.text).toContain("!important");
    expect(brief.text).toContain("Remove the !important, or move the value");
    expect(brief.text).toContain("Ask before changing application code.");
    // Without a named source the rule stands alone.
    expect(designForcedValueBrief({ directory: "D", frame: "f.html", layer: "L", nodeId: "n", property: "color", label: "Text color", value: "red", rule: ".x" }).text)
      .toContain('forced by ".x" with !important');
  });

  it("asks to change a value a control sets on the main, naming the main, the layer, the property and the controls", () => {
    const brief = designControlBoundValueBrief({
      directory: "Shop - Design", file: "badge.html", title: "Badge", layer: "Dot", nodeId: "badge-dot",
      property: "background-color", label: "Fill", controls: ["Tone", "Ink"],
    });
    expect(brief.label).toBe("Change Fill on Badge");
    expect(brief.text).toContain('main component "Badge" ("badge.html" in the Design directory "Shop - Design")');
    expect(brief.text).toContain('layer "Dot" (data-oid "badge-dot")');
    expect(brief.text).toContain('"background-color"');
    expect(brief.text).toContain('the controls "Tone" and "Ink"');
    expect(brief.text).toContain("Ask me what to change first");
    expect(brief.text).toContain("Do not stage or commit.");
    expect(designControlBoundValueBrief({ directory: "D", file: "f.html", title: "T", layer: "L", nodeId: "n", property: "color", label: "Text", controls: ["Ink"] }).text)
      .toContain('the control "Ink"');
  });

  it("asks to change a value written with a CSS function on a layer with no CSS tab", () => {
    const brief = designComputedValueBrief({ directory: "Shop - Design", frame: "button.html", layer: "Label", nodeId: "btn-label",
      property: "width", label: "Width", value: "calc(100% - 24px)" });
    expect(brief.label).toBe("Change Width on Label");
    expect(brief.text).toContain('"button.html" in the Design directory "Shop - Design"');
    expect(brief.text).toContain('layer "Label" (data-oid "btn-label")');
    expect(brief.text).toContain('"width": "calc(100% - 24px)"');
    expect(brief.text).toContain("Ask me what to change first");
    expect(brief.text).toContain("Ask before changing application code.");
  });

  it("asks to tidy a frame's changes made by hand through the skill, listing each one", () => {
    const brief = designTidyBrief({
      directory: "Shop - Design",
      frame: "sign-in.html",
      changes: [
        { oid: "send", layer: "Send", property: "border-radius", value: "8px",
          replaced: { value: "var(--radius-md)", selector: ".btn" } },
        { oid: "card", layer: "Card", property: "gap", value: "12px",
          replaced: { component: "card", value: "8px", selector: ".card" } },
      ],
    });
    expect(brief.label).toBe("Tidy 2 changes in sign-in.html");
    expect(brief.text).toContain('"sign-in.html" in the Design directory "Shop - Design"');
    expect(brief.text).toContain('Follow "Tidy changes made by hand" in the Zeros Design skill');
    expect(brief.text).toContain('- "Send" (data-oid "send"): "border-radius": "8px" over "var(--radius-md)" from ".btn"');
    expect(brief.text).toContain('- "Card" (data-oid "card"): "gap": "12px" over "8px" from the component "card"');
    expect(brief.text).toContain("The frame must look the same. Do not stage or commit.");
    expect(brief.text).toContain("Ask before changing application code.");
    expect(designTidyBrief({ directory: "D", frame: "a.html", changes: [{ oid: "x", layer: "X", property: "gap", value: "1px", replaced: { value: "2px" } }] }).label)
      .toBe("Tidy 1 change in a.html");
  });

  it("asks to fix the warnings of a page, each with its place", () => {
    const finding = { ruleId: "contrast", severity: "warning" as const, message: "Text contrast is 3:1.", file: "home.html", line: 12, column: 1, oid: "copy", fix: "Use a darker color." };
    const one = designWarningsBrief("Shop - Design", [finding]), two = designWarningsBrief("Shop - Design", [finding, { ...finding, oid: undefined, line: 30 }]);
    expect(one.label).toBe("Fix 1 warning in the design");
    expect(two.label).toBe("Fix 2 warnings in the design");
    expect(two.text).toContain('"home.html" line 12 (data-oid "copy"), "contrast": "Text contrast is 3:1." "Use a darker color."');
    expect(two.text).toContain('"home.html" line 30, "contrast"');
    expect(two.text).toContain("Do not stage or commit.");
  });

  it("asks to change a component's options through the skill, naming the frame", () => {
    const brief = designComponentOptionsBrief({ directory: "Shop - Design", frame: "chat/composer.html", title: "Chat composer" });
    expect(brief.label).toBe("Change the options of Chat composer");
    expect(brief.text).toContain('the component "Chat composer" ("chat/composer.html") in the Design directory "Shop - Design"');
    expect(brief.text).toContain('Follow "Change a component\'s options" in the Zeros Design skill');
    expect(brief.text).toContain("Ask me what to change first.");
  });

  it("asks to fix options that could not be applied, with what the frame shows and each problem", () => {
    const brief = designComponentOptionsFixBrief({
      directory: "D", frame: "chat/composer.html", title: "Chat composer", shows: "defaults",
      problems: [{ line: 4, message: 'Unknown name widht.' }, { line: 9, message: "width must be a number from 640 to 1440; 9000 does not fit." }],
    });
    expect(brief.label).toBe("Fix the options of Chat composer");
    expect(brief.text).toContain("could not be applied; the frame shows the component's defaults.");
    expect(brief.text).toContain('Follow "Fix a component\'s options" in the Zeros Design skill');
    expect(brief.text).toContain('- line 4: "Unknown name widht."');
    expect(designComponentOptionsFixBrief({ directory: "D", frame: "a.html", title: "A", shows: "last-good", problems: [] }).text)
      .toContain("the frame shows its last good render. Run design validate to see why.");
    expect(designComponentOptionsFixBrief({ directory: "D", frame: "a.html", title: "A", shows: "nothing", problems: [] }).text)
      .toContain("could not be applied; the frame shows nothing in its place. Run design validate to see why.");
  });
});

describe("asking for a new control from an instance", () => {
  it("names the main and its file, the layer when one is selected, and points at the skill's heading", async () => {
    const { designComponentAddControlBrief } = await import("../design-agent-brief");
    const brief = designComponentAddControlBrief({ directory: "Zeros - Design", file: "options/button.html", title: "Button",
      layer: { id: "btn-label", name: "Label" } });
    expect(brief.label).toBe("Add a control to Button");
    expect(brief.text).toContain('"options/button.html"');
    expect(brief.text).toContain('for its layer "Label" (data-oid "btn-label")');
    expect(brief.text).toContain('Follow "Change a component\'s options" in the Zeros Design skill');
    expect(designComponentAddControlBrief({ directory: "", file: "b.html", title: "B" }).text).not.toContain("for its layer");
  });
});
