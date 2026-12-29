import ts from "typescript";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { it, expect } from "vitest";

const root = "packages/protocol/src/drive";
const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".ts"));
it.each(files)("keeps drive/%s free of engine, clock and filesystem dependencies", (file) => {
  const source = readFileSync(join(root, file), "utf8");
  const imports = ts.preProcessFile(source).importedFiles;
  for (const { fileName: path } of imports)
    expect(["diff", "../workspace-paths", ...files.map((f) => "./" + f.slice(0, -3))]).toContain(path);
  expect(source).not.toMatch(
    /\bBuffer\b|Date\.now|new Date\(\s*\)|performance\.now|Math\.random|randomUUID|require\(|import\(/,
  );
});
