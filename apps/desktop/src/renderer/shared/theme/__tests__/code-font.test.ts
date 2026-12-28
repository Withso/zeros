// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { acceptPersonalPreferences, pendingPreferences } from "../../../platform/personal-preferences";
import { getCodeFont, setCodeFont } from "../code-font";

it("keeps a newer choice in memory if saving fails or an earlier write finishes", () => {
  const storage = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error(); });
  try {
    setCodeFont("Menlo");
    const first = pendingPreferences();
    setCodeFont('Mono ", serif');
    acceptPersonalPreferences({ code_font: { v: 1, family: "Menlo" } }, first);
    expect(getCodeFont()).toBe('Mono ", serif');
    expect(document.documentElement.style.getPropertyValue("--code-family")).toBe(JSON.stringify(getCodeFont()));
    setCodeFont(null);
    expect(document.documentElement.hasAttribute("data-code-font")).toBe(false);
  } finally {
    storage.mockRestore();
  }
});

const source = (path: string) => readFileSync("apps/desktop/src/renderer/" + path, "utf8");

it.each([
  "features/settings/providers-panel.tsx",
  "shell/repository-icon-dialog.tsx",
  "features/design-workspace/design-page-picker.tsx",
])("keeps path labels in %s on Geist Mono", path => {
  for (const [tag] of source(path).matchAll(/<code\b[^>]*>/g)) expect(tag).toContain("font-mono");
});

it("keeps symbols separate in Design's own monospace editors", () => {
  expect(source("features/design-workspace/design-computed-css-editor.tsx"))
    .toMatch(/fontFamily: "var\(--font-mono\)",\s*fontVariantLigatures: "none"/);
  const css = source("features/design-workspace/design-theme-editor.css");
  for (const [rule] of css.matchAll(/[^{}]*font-family: var\(--font-mono\);[^{}]*/g)) {
    expect(rule).toContain("font-variant-ligatures: none");
  }
});
