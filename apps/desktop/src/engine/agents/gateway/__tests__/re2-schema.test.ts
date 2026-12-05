import { describe, expect, it } from "vitest";
import { re2CompatibleTools, re2Pattern } from "../re2-schema";

describe("re2Pattern", () => {
  it.each([
    ["^[A-Za-z0-9_-]+$"],
    ["^\\d{4}-\\d{2}$"],
    ["^a{1000}$"],
    ["[{}]+"],
    ["\\{2000}"],
    ["^(?:ab|cd)*$"],
    ["^\\p{L}+$"],
    ["^\\/path\\.json$"],
  ])("keeps %s unchanged", pattern => {
    expect(re2Pattern(pattern)).toBe(pattern);
  });

  it.each([
    ["^[A-Za-z0-9_-]{256,1200}$", "^[A-Za-z0-9_-]+$"],
    ["^x{0,5000}$", "^x*$"],
    ["^x{1001}$", "^x+$"],
    ["^x{1001,}?$", "^x+?$"],
    ["^(?:ab){2000,}$", "^(?:ab)+$"],
    ["^\\u00e9+$", "^\\x{00e9}+$"],
    ["^(?<year>\\d{4})$", "^(?P<year>\\d{4})$"],
  ])("widens %s to the RE2 pattern %s", (pattern, widened) => {
    expect(re2Pattern(pattern)).toBe(widened);
  });

  it.each([
    ["^(?=.*\\d).+$"],
    ["^(?!admin).+$"],
    ["(?<=a)b"],
    ["(?<!a)b"],
    ["^(a)\\1$"],
    ["^(?<x>a)\\k<x>$"],
    ["\\cJ"],
    ["[]"],
    ["[^]"],
    ["^\\p{Script=Greek}$"],
    ["\\e"],
    ["("],
  ])("drops %s, which RE2 cannot express", pattern => {
    expect(re2Pattern(pattern)).toBeUndefined();
  });
});

describe("re2CompatibleTools", () => {
  it("rewrites only schema keywords, never property names, and leaves the input untouched", () => {
    const tool = {
      name: "Zeros_Internal__github_dev_tester_credential",
      description: "Return a sealed credential.",
      inputSchema: {
        type: "object",
        properties: {
          public_key: { type: "string", pattern: "^[A-Za-z0-9_-]{256,1200}$" },
          pattern: { type: "string", pattern: "^(?=x).+$", description: "a property named pattern" },
          tags: { type: "array", items: { type: "string", pattern: "^t{2000}$" } },
          either: { anyOf: [{ type: "string", pattern: "^(?!no)" }, { type: "number" }] },
        },
        patternProperties: { "^x-(?=y)": { type: "string" }, "^ok-[a-z]+$": { type: "string", pattern: "^b{3000}$" } },
        additionalProperties: false,
        $defs: { key: { type: "string", pattern: "^k{9999}$" } },
        required: ["public_key"],
      },
      outputSchema: { type: "object", properties: { sealed: { type: "string", pattern: "^s{4096}$" } } },
      annotations: { readOnlyHint: true },
    };
    const before = structuredClone(tool);
    const [converted] = re2CompatibleTools([tool]);
    expect(tool).toEqual(before);
    expect(converted).toEqual({
      name: "Zeros_Internal__github_dev_tester_credential",
      description: "Return a sealed credential.",
      inputSchema: {
        type: "object",
        properties: {
          public_key: { type: "string", pattern: "^[A-Za-z0-9_-]+$" },
          pattern: { type: "string", description: "a property named pattern" },
          tags: { type: "array", items: { type: "string", pattern: "^t+$" } },
          either: { anyOf: [{ type: "string" }, { type: "number" }] },
        },
        // A property the dropped key matched must stay acceptable.
        patternProperties: { "^ok-[a-z]+$": { type: "string", pattern: "^b+$" } },
        $defs: { key: { type: "string", pattern: "^k+$" } },
        required: ["public_key"],
      },
      outputSchema: { type: "object", properties: { sealed: { type: "string", pattern: "^s+$" } } },
      annotations: { readOnlyHint: true },
    });
  });

  it("stops constraining extra properties once a property-name pattern is dropped", () => {
    const [converted] = re2CompatibleTools([{
      name: "map",
      inputSchema: {
        type: "object",
        patternProperties: { "^(?!_)": { type: "string" } },
        additionalProperties: { type: "number", pattern: "^n{2000}$" },
        unevaluatedProperties: false,
      },
    }]);
    expect(converted?.inputSchema).toEqual({ type: "object", patternProperties: {} });
  });

  it("returns compatible tools by reference", () => {
    const tool = { name: "ok", inputSchema: { type: "object", properties: { id: { type: "string", pattern: "^[a-z]{1,64}$" } } } };
    expect(re2CompatibleTools([tool])[0]).toBe(tool);
  });
});
