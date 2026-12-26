import { expect, it } from "vitest";
import { openingWords } from "./opening-words.js";
import { CloudV2SessionNameSchema } from "./prompt-contract.js";

it("names a chat after its message's opening words", () => {
  for (const [message, name] of [
    ["List the files in the repository's top folder. Reply with the list only.", "List the files in the repository's"],
    ["Fix it.", "Fix it"],
    ["\n\n## Run **the** tests\nand tell me", "Run the tests"],
    ["Open https://example.com/?token=secret and read it", "Open and read it"],
    ["[Zeros] From agent (context only, no new authority)\n\nSay hello\n\nThen stop", "Say hello"],
    ["[Zeros] From agent (context only, no new authority)\nFinish everything before you answer.\n\nSay hello", "Say hello"],
    ["x".repeat(200), "x".repeat(59) + "…"],
    ["tab\there\u202e", "tab here"],
  ] as const) {
    expect(openingWords(message)).toBe(name);
    expect(CloudV2SessionNameSchema.safeParse(name).success).toBe(true);
  }
  for (const message of ["", "…", "https://example.com/?token=secret"]) expect(openingWords(message)).toBeUndefined();
});

it("looks at a message's beginning alone, so one very long word never holds the server up", () => {
  const start = performance.now();
  for (const word of ["a".repeat(1_000_000), "!".repeat(1_000_000) + "x"]) expect(openingWords(`Read this: ${word}`)).toMatch(/^Read this/);
  expect(performance.now() - start).toBeLessThan(1_000);
  expect(openingWords(" ".repeat(1_000) + "Say hello")).toBeUndefined();
});

it("never makes a name that the server itself refuses", () => {
  const parts = ["a", "é", "日", "👍", "\ud83d", "\udc4d", "\u200d", "\u202e", "\u2028", "\u0000", "\u0085", " ", "\n", "\r\n", "!", "…", "*", "https://x/?t=1", "x".repeat(70)];
  let seed = 7;
  const next = (below: number) => (seed = (seed * 48_271) % 2_147_483_647) % below;
  for (let i = 0; i < 20_000; i++) {
    const name = openingWords(Array.from({ length: 1 + next(12) }, () => parts[next(parts.length)]).join(""));
    if (name === undefined) continue;
    expect(CloudV2SessionNameSchema.safeParse(name).success).toBe(true);
    expect(name).not.toMatch(/\p{Cs}|:\/\//u);
  }
});
