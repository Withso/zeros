import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agentRuntimeCredits, packageVersionAbove } from "../agent-runtime-versions";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe("About Zeros agent runtime credits", () => {
  it("lists each resolved runtime in one line", () => {
    expect(agentRuntimeCredits({ claude: "2.1.341", codex: "0.175.0", cursor: "1.5.6" }))
      .toBe("Claude Code 2.1.341 · Codex 0.175.0 · Cursor SDK 1.5.6");
    expect(agentRuntimeCredits({ claude: null, codex: "0.175.0", cursor: null })).toBe("Codex 0.175.0");
    expect(agentRuntimeCredits({ claude: null, codex: null, cursor: null })).toBe("");
  });

  it("reads a non-exported package version above its entry, skipping nested manifests", () => {
    const root = mkdtempSync(path.join(tmpdir(), "zeros-runtime-version-"));
    roots.push(root);
    const dist = path.join(root, "node_modules/@cursor/sdk/dist/cjs");
    mkdirSync(dist, { recursive: true });
    writeFileSync(path.join(root, "node_modules/@cursor/sdk/package.json"), JSON.stringify({ name: "@cursor/sdk", version: "1.5.6" }));
    writeFileSync(path.join(dist, "package.json"), JSON.stringify({ type: "commonjs" }));
    expect(packageVersionAbove(path.join(dist, "index.js"), "@cursor/sdk")).toBe("1.5.6");
    expect(packageVersionAbove(path.join(root, "missing/index.js"), "@cursor/sdk")).toBeNull();
  });

  it("reads the real bundled Cursor SDK", async () => {
    const { createRequire } = await import("node:module");
    const entry = createRequire(import.meta.url).resolve("@cursor/sdk");
    expect(packageVersionAbove(entry, "@cursor/sdk")).toMatch(/^\d+\.\d+\.\d+/);
  });
});
