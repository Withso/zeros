import { expect, it } from "vitest";
import { cursorContextWindow, modelContextOptions, parseContextSize } from "../model-context";

it("reads a Cursor selection's explicit context size before the curated default", () => {
  expect(cursorContextWindow({ id: "grok-4.7" })).toBe(256_000);
  expect(cursorContextWindow({ id: "grok-4.7", params: [{ id: "context", value: "500k" }] })).toBe(500_000);
  expect(cursorContextWindow({ id: "future-model", params: [{ id: "context_window", value: "1M" }] })).toBe(1_000_000);
  expect(cursorContextWindow({ id: "composer-2.5" })).toBeUndefined();
  expect(cursorContextWindow({ id: "grok-4.7", params: [{ id: "effort", value: "200k" }] })).toBe(256_000);
});

it.each([["256k", 256_000], ["500K", 500_000], ["1.5M", 1_500_000], ["200000", 200_000], ["200000 tokens", 200_000],
  ["large", undefined], ["12", undefined], ["", undefined], [null, undefined]] as const)("parses %s", (value, tokens) => {
  expect(parseContextSize(value)).toBe(tokens);
});

it("offers a Context choice only when a model advertises two or more sizes", () => {
  const model = (values: Array<{ value: string; label?: string }>, defaultValue?: string) => ({
    parameters: [{ id: "reasoning", values: [{ value: "high" }] }, { id: "context", values }],
    variants: defaultValue ? [{ isDefault: true, parameters: [{ id: "context", value: defaultValue }] }] : [],
  });
  expect(modelContextOptions(model([{ value: "256k" }, { value: "1m" }, { value: "1m" }], "256k"))).toEqual({
    parameterId: "context", defaultValue: "256k",
    options: [{ value: "256k", label: "256K" }, { value: "1m", label: "1M" }],
  });
  // Opaque wire values keep the provider's label; an unlisted default is dropped.
  expect(modelContextOptions(model([{ value: "medium", label: "200K" }, { value: "large", label: "Max" }], "huge"))).toEqual({
    parameterId: "context", options: [{ value: "medium", label: "200K" }, { value: "large", label: "Max" }],
  });
  expect(modelContextOptions(model([{ value: "256k" }]))).toBeNull();
  expect(modelContextOptions({ parameters: [{ id: "reasoning", values: [{ value: "low" }, { value: "high" }] }] })).toBeNull();
  expect(modelContextOptions(null)).toBeNull();
});

it("rejects long or whitespace-padded provider labels without backtracking", () => {
  expect(parseContextSize(`0${"\t".repeat(50_000)}x`)).toBeUndefined();
  expect(parseContextSize(`1${" ".repeat(40)}M`)).toBeUndefined();
  expect(parseContextSize("1 M tokens")).toBe(1_000_000);
});
