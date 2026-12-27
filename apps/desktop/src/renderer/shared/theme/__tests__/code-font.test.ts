// @vitest-environment jsdom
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
