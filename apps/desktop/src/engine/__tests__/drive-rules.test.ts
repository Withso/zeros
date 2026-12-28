import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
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
it.each([
  "Basic settings are on the first page",
  "The basic structure is done",
  "Bearer authentication is used",
  "Authorization: handled in auth.ts",
  "token: see 1Password",
  "password: in the vault",
  "Secret: ask Ana",
  "token = getToken()",
  "API_KEY=<your key>",
  "npm_config_registry_url is set",
  "use hf_hub_download_to_dir here",
  "token: abcdefghijklmnopqrst",
  "token: 12345678901234567890",
  "token: /home/1abcdefghijklmnopqrs/path",
  "password: abcdefghijklmnopqrst1.example",
  "npm_" + "a".repeat(36),
])("allows documentation %s", (text) => expect(() => checkContent(Buffer.from(text))).not.toThrow());

it.each([
  ["glpat-", 20],
  ["hf_", 34],
  ["npm_", 36],
  ["pscale_" + "tkn_", 43],
  ["pscale_" + "pw_", 43],
  ["pscale_" + "oauth_", 43],
  ["z0d_", 43],
  ["zws_", 43],
  ["zeros-cloud-token.", 63],
  ["Bearer ", 20],
  ["Basic ", 20],
  ["token: ", 20],
  ["password=", 20],
  ['"api_key":"', 20],
  ["pk_" + "live_", 24],
  ["sk-", 20],
] as const)("filters provider credentials starting with %s", (prefix, length) => {
  expect(() => checkContent(Buffer.from(prefix + "a".repeat(length - 1) + "1"))).toThrow();
});

it("accepts the repository's tracked Markdown", () => {
  const paths = execFileSync("git", ["ls-files", "-z", "*.md"], { encoding: "utf8" }).split("\0").filter(Boolean);
  expect(paths.length).toBeGreaterThan(0);
  expect(
    paths.filter((path) => {
      try {
        checkContent(readFileSync(path));
        return false;
      } catch {
        return true;
      }
    }),
  ).toEqual([]);
});

it("combines additions to 2,000 lines independently of wall time", () => {
  let tick = 0;
  const now = () => (tick += 1000);
  const text = Array.from({ length: 2000 }, (_, i) => i + "\n").join("");
  const clock = vi.spyOn(Date, "now").mockImplementation(now);
  const timer = vi.spyOn(performance, "now").mockImplementation(now);
  try {
    const out = mergeLines(Buffer.from(text), Buffer.from(text + "one\n"), Buffer.from(text + "two\n"));
    expect(out && Buffer.from(out).toString()).toBe(text + "one\ntwo\n");
  } finally {
    clock.mockRestore();
    timer.mockRestore();
  }
});

it.each(["decide", "names", "merge"])("keeps %s free of engine, clock and filesystem dependencies", (file) => {
  const source = readFileSync("apps/desktop/src/engine/drive/" + file + ".ts", "utf8");
  const imports = Array.from(source.matchAll(/^import .*from\s+["']([^"']+)["']/gm), (match) => match[1]);
  for (const path of imports) expect(["diff", "@zeros/protocol/workspace-paths", "./names", "./merge"]).toContain(path);
  expect(source).not.toMatch(/Date\.now|randomUUID|require\(|import\(/);
});
