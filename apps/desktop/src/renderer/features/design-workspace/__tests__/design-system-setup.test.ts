import { describe, expect, it } from "vitest";
import { designSystemSetupSteps } from "../design-system-setup";
import { designSystemBlankName } from "../design-system-view";
import { parseDesignSystemTokens } from "../design-system-files";

const states = (steps: ReturnType<typeof designSystemSetupSteps>) => steps.map((step) => `${step.id}:${step.state}`);

describe("designSystemSetupSteps", () => {
  it("starts with Colors being written and the rest waiting", () => {
    const steps = designSystemSetupSteps(null, null);
    expect(states(steps)).toEqual(["colors:working", "scales:waiting", "components:waiting", "usage:waiting", "overview:waiting"]);
    expect(steps[0]?.detail).toBe("Token files and style sheets");
  });

  it("marks each written section done with what it found, and writes the first open one", () => {
    const tokens = parseDesignSystemTokens(JSON.stringify({
      color: {
        themes: [{ id: "dark", name: "Dark" }, { id: "light", name: "Light" }],
        tokens: [{ name: "bg1", value: { dark: "black", light: "white" }, usage: "Backdrop." }, { name: "fg1", value: { dark: "white" } }],
      },
      spacing: { tokens: [{ name: "space-1", value: "4px" }] },
    }));
    const steps = designSystemSetupSteps(tokens, null);
    expect(states(steps)).toEqual(["colors:done", "scales:done", "components:working", "usage:done", "overview:waiting"]);
    expect(steps.map((step) => step.detail)).toEqual([
      "2 tokens, Dark and Light", "1 token", "UI components and their variants", "1 note", "Principles and rules already in the repo",
    ]);
  });

  it("counts type styles as written scales and a README as the Overview", () => {
    const tokens = parseDesignSystemTokens(JSON.stringify({
      type: { families: { sans: "system-ui" }, groups: [{ name: "Chrome", family: "sans", styles: [{ name: "text-xs", fontSize: "13px" }] }] },
    }));
    const steps = designSystemSetupSteps(tokens, "# North One");
    expect(states(steps)).toEqual(["colors:working", "scales:done", "components:waiting", "usage:waiting", "overview:done"]);
    expect(steps[1]?.detail).toBe("1 type style");
  });
});

describe("designSystemBlankName", () => {
  it("names a blank system after its Design directory", () => {
    expect(designSystemBlankName("North One - Design")).toBe("North One");
    expect(designSystemBlankName("apps/site/Marketing - design/")).toBe("Marketing");
    expect(designSystemBlankName("design")).toBe("design");
    expect(designSystemBlankName(" - Design")).toBe("Design system");
  });
});
