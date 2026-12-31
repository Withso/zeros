import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { expect, it } from "vitest";

const DESKTOP = resolve(import.meta.dirname, "../../..");
const sources = (at: string): string[] => statSync(at).isFile() ? [at] : readdirSync(at, { withFileTypes: true }).flatMap(({ name }) => name === "__tests__" || !(name.includes(".") ? /\.tsx?$/.test(name) : true) ? [] : sources(join(at, name)));

/** Every file that these use, whichever way. */
function used(...from: string[]): string[] {
  const seen = new Set<string>(), next = from.flatMap(at => sources(join(DESKTOP, at)));
  for (let file; (file = next.pop());) {
    if (seen.has(file)) continue;
    seen.add(file);
    for (const [, to] of readFileSync(file, "utf8").matchAll(/(?:from|import)\s*\(?\s*"(\.[^"]+)"/g)) {
      const at = resolve(dirname(file), to!), found = [at, `${at}.ts`, `${at}.tsx`, join(at, "index.ts")].find(path => existsSync(path) && statSync(path).isFile());
      if (found) next.push(found);
    }
  }
  return [...seen].map(file => relative(DESKTOP, file));
}
const pages = (files: string[]) => files.filter(file => /remote-hosts\/(page-|remote-pages)|host\/(preview|port-listeners)|shared\/remote-pages/.test(file));

it("gives agents' own browser and tools no way to another computer's pages, its servers or their session", () => {
  // The looks see what the app itself uses, so that they would see it here too.
  expect(pages(used("electron/ipc/commands/remote-hosts.ts")).length).toBeGreaterThan(5);
  const agents = used("electron/browser/service.ts", "src/engine/agent-control", "src/engine/agents", "src/engine/local-orchestration");
  expect(agents.length).toBeGreaterThan(500);
  expect(pages(agents)).toEqual([]);
}, 30_000);
