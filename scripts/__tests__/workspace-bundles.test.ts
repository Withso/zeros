import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import engine from "../../tsup.config";
import electron from "../../apps/desktop/electron/tsup.config";

const { dependencies } = JSON.parse(readFileSync("package.json", "utf8"));
const libraries = Object.keys(dependencies).filter((name) => name.startsWith("@zeros/"));

for (const [name, config] of Object.entries({ engine, electron })) {
  it(`bundles workspace TypeScript in the ${name} CommonJS output`, () => {
    for (const target of [config].flat()) {
      if (typeof target === "function") throw Error("Resolve the build configuration before checking it");
      for (const library of libraries) {
        for (const id of [library, library + "/subpath"]) {
          const bundled = target.noExternal?.some((rule) =>
            typeof rule === "string" ? id === rule || id.startsWith(rule + "/") : rule.test(id),
          );
          expect(bundled, id).toBe(true);
        }
      }
    }
  });
}
