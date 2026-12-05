import { expect, it } from "vitest";
import { cursorContextWindow, parseContextSize } from "../model-context";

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
