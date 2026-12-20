import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { expect, it } from "vitest";

// Only src/design-server/ may name the desktop Design engine, through its alias; the build fails if
// that bundle reaches any other desktop file (scripts/design-engine.mjs).
it("keeps the shipped worker independent of the Local engine and UI", async () => {
  const violations: string[] = [];
  const designEngine = fileURLToPath(new URL("../design-server/", import.meta.url));
  async function visit(directory: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.name === "__tests__") continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (path.endsWith(".ts")) {
        let text = await readFile(path, "utf8");
        if (path.startsWith(designEngine)) text = text.replace(/(["'])@zeros\/design-engine\/[A-Za-z0-9/_-]+\1/g, '""');
        if (/(?:from\s+|import\s*\(|require\s*\()["'][^"']*(?:desktop|engine\/|renderer\/)/.test(text)) violations.push(path);
      }
    }
  }
  await visit(fileURLToPath(new URL("../", import.meta.url)));
  expect(violations).toEqual([]);
});
