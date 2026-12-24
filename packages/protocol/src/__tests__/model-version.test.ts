import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { modelNeedsNewerProgram } from "../model-version";

const model = { minCliVersion: "2.1.354" };

describe("a model only a newer program knows", () => {
  it.each(["2.1.353", "2.0.999", "1.9.400", "0.3.353", "0.3.99"])("isn't offered on %s", version => {
    expect(modelNeedsNewerProgram(model, version)).toBe(true);
  });
  it.each(["2.1.354", "2.1.1000", "2.2.0", "3.0.0", "0.3.354", "0.3.1000"])("is offered on %s", version => {
    expect(modelNeedsNewerProgram(model, version)).toBe(false);
  });
  it("is offered while the version is unknown, and a model without a minimum always", () => {
    for (const version of [undefined, null, "", "unknown"]) expect(modelNeedsNewerProgram(model, version)).toBe(false);
    expect(modelNeedsNewerProgram({}, "2.1.0")).toBe(false);
  });
  it("reads the pinned library's version as the program it ships", () => {
    const entry = createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk");
    const { version, claudeCodeVersion } = JSON.parse(readFileSync(join(dirname(entry), "package.json"), "utf8"));
    expect(modelNeedsNewerProgram({ minCliVersion: claudeCodeVersion }, version)).toBe(false);
    const next = claudeCodeVersion.replace(/\d+$/, (patch: string) => String(Number(patch) + 1));
    expect(modelNeedsNewerProgram({ minCliVersion: next }, version)).toBe(true);
  });
});
