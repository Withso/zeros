import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { build } from "esbuild";
import { load as parse } from "js-yaml";
import { afterEach, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "../..");
let dir = "";
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

it("ships the app without source maps and keeps the main process' own beside each release", () => {
  const config = parse(readFileSync(path.join(root, "electron-builder.yml"), "utf8")) as { files: string[] };
  expect(config.files).toContain("!**/*.map");
  for (const workflow of ["release-alpha.yml", "release.yml"]) {
    const { jobs } = parse(readFileSync(path.join(root, ".github/workflows", workflow), "utf8")) as { jobs: Record<string, { steps: { name?: string; with?: Record<string, unknown> }[] }> };
    expect(jobs.build!.steps.find(step => step.name === "Save source maps")?.with).toMatchObject({ path: "dist-electron/*.map", "if-no-files-found": "error", "retention-days": 90 });
  }
});

it("turns a stack trace of a built file back into source lines", async () => {
  dir = mkdtempSync(path.join(tmpdir(), "stack-"));
  writeFileSync(path.join(dir, "fail.ts"), "type Word = string;\n\nexport function fail(word: Word): never {\n  throw new Error(word);\n}\nfail('no');\n");
  await build({ entryPoints: [path.join(dir, "fail.ts")], outfile: path.join(dir, "main.cjs"), platform: "node", format: "cjs", bundle: true, sourcemap: true });
  const stack = spawnSync(process.execPath, [path.join(dir, "main.cjs")], { encoding: "utf8" }).stderr;
  expect(stack).toMatch(/at fail \(.*main\.cjs:\d+:\d+\)/);
  const readable = execFileSync(process.execPath, [path.join(root, "scripts/readable-stack.mjs"), dir], { input: stack, encoding: "utf8" });
  expect(readable).toContain("at fail (fail.ts:4:9)");
  expect(readable).not.toMatch(/main\.cjs:\d+:\d+/);
});
