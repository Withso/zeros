import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scanModelIds } from "../models-verify.mjs";

const dirs: string[] = [];
const binary = (contents: string) => {
  const dir = mkdtempSync(join(tmpdir(), "models-scan-"));
  dirs.push(dir);
  const path = join(dir, "claude");
  writeFileSync(path, Buffer.from(contents, "latin1"));
  return path;
};
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("scanModelIds", () => {
  it("separates model IDs the string table packs back to back", () => {
    const ids = scanModelIds(binary("\0GIT_SHALLOW_FILEclaude-haiku-5-5claude-sonnet-5-5AZURE_POD\0"));
    expect(ids).toContain("claude-haiku-5-5");
    expect(ids).toContain("claude-sonnet-5-5");
  });

  it("does not let a longer ID prove a shorter one exists", () => {
    expect(scanModelIds(binary("\0claude-opus-5-55\0"))).not.toContain("claude-opus-5-5");
  });
});
