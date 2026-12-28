import { expect, it } from "vitest";
import { mergeLines } from "../drive/merge";
import { checkContent, checkPath, pathKey } from "../drive/names";

it.each([
  ["", "a\n", "b\n", "a\nb\n"],
  ["a\nb\n", "A\nb\n", "a\nB\n", "A\nB\n"],
  ["a\n", "a\nb\n", "a\nc\n", "a\nb\nc\n"],
  ["a", "a\nb", "a\nc", "a\nb\nc"],
  ["a\nb", "a\nx\nb", "a\ny\nb", "a\nx\ny\nb"],
  ["a", "x", "y", null],
  ["a\nb\nc", "a\nc", "a\nB\nc", null],
])("combines %j / %j / %j", (base, left, right, expected) => {
  const out = mergeLines(Buffer.from(base!), Buffer.from(left!), Buffer.from(right!));
  expect(out && Buffer.from(out).toString()).toBe(expected);
});

it.each([
  "",
  "/a",
  "a//b",
  "../a",
  "a/./b",
  "a/../b",
  "a\\b",
  "a/.hidden",
  "a/NODE_MODULES/b",
  "nul.txt",
  "com¹",
  "a.",
  "a ",
  "a?b",
  "a:b",
  "x".repeat(256),
  "é".repeat(128),
  "x\0b",
  "id_rsa",
  "key.pem",
  "private/credentials.yml",
  "private.key",
  "zeros-dev-env.json",
])("refuses %j", (name) => {
  expect(() => checkPath(name)).toThrow();
});
it("compares case folded canonical names", () => {
  expect(pathKey("Straße/É")).toBe(pathKey("STRASSE/e\u0301"));
});
it.each([
  "102d86812fc57aa8d573e2c0d90f2dc90217358a",
  "9daf010e-cf52-42ae-a1ee-48d81d83f86a",
  "dev@example.com",
  "TODO: rotate the key",
  "notes on API tokens",
])("allows ordinary notes %s", (text) => {
  expect(() => checkContent(Buffer.from(text))).not.toThrow();
});

it.each(["sk-estimator-doc-link", "sk-parallel-item-very-long-name", "sk-short1"])("allows markup %s", (text) => {
  expect(() => checkContent(Buffer.from(text))).not.toThrow();
});
it.each(["glpat-", "hf_", "npm_", "pscale_", "z0d_", "zws_", "zeros-cloud-token.", "Bearer ", "pk_" + "live_", "sk-"])(
  "filters provider credentials starting with %s",
  (prefix) => {
    expect(() => checkContent(Buffer.from(prefix + "1".repeat(64)))).toThrow();
  },
);
