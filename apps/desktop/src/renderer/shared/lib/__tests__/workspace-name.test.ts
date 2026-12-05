import { expect, it } from "vitest";
import { distinctUntitledLabel } from "../workspace-name";

// Regression (U1): two new workspaces both read "Untitled" in the sidebar; only hover or the header told them apart.
it("names an untitled workspace with its number", () => {
  expect(distinctUntitledLabel("Untitled", 33)).toBe("Untitled w-33");
  expect(distinctUntitledLabel("Untitled", 34)).toBe("Untitled w-34");
});

it("leaves titled, unnumbered and older rows as they were", () => {
  expect(distinctUntitledLabel("Fix the parser", 33)).toBe("Fix the parser");
  expect(distinctUntitledLabel("Untitled", null)).toBe("Untitled");
  expect(distinctUntitledLabel("Untitled", undefined)).toBe("Untitled");
  expect(distinctUntitledLabel("feature/branch", 12)).toBe("feature/branch");
});
