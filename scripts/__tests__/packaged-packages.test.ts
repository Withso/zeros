import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { build, type Plugin } from "esbuild";
import yaml from "js-yaml";
import { expect, it } from "vitest";
import electron from "../../apps/desktop/electron/tsup.config";

const config = yaml.load(readFileSync("electron-builder.yml", "utf8")) as { files: string[]; asarUnpack: string[] };
const FOLDER = "**/node_modules/";
const named = (globs: string[], prefix: string) => globs.filter((glob) => glob.startsWith(prefix + FOLDER))
  .map((glob) => glob.slice((prefix + FOLDER).length).replace(/\/\*\*(?:\/\*)?$/, ""));
const packageOf = (id: string) => id.split("/").slice(0, id.startsWith("@") ? 2 : 1).join("/");
const matches = (pattern: string, name: string) => pattern.includes("*")
  ? name.startsWith(pattern.slice(0, pattern.indexOf("*"))) : name === pattern || name.startsWith(pattern + "/");

/** The packages the main process, its preloads and the recorder ask for when they run. */
async function loaded(): Promise<Set<string>> {
  if (Array.isArray(electron) || typeof electron === "function") throw Error("Expected one build configuration");
  const { dependencies } = JSON.parse(readFileSync("package.json", "utf8")) as { dependencies: Record<string, string> };
  const bundled = (id: string) => electron.noExternal!.some((rule) => typeof rule === "string" ? matches(rule, id) : rule.test(id));
  const packages = new Set<string>();
  // As tsup does: a dependency stays outside the bundle unless the configuration takes it in.
  const outside: Plugin = { name: "outside", setup(run) {
    run.onResolve({ filter: /^[^./]/ }, ({ path: id, kind }) => {
      if (kind === "entry-point" || id.startsWith("node:") || bundled(id) || !dependencies[packageOf(id)]) return;
      packages.add(packageOf(id));
      return { path: id, external: true };
    });
  } };
  await build({
    entryPoints: electron.entry as Record<string, string>, outdir: "unused", bundle: true, write: false,
    format: "cjs", platform: "node", target: "node20", external: ["electron"], logLevel: "silent",
    plugins: [...electron.esbuildPlugins ?? [], outside],
  });
  return packages;
}

/** Those packages and everything they ask for in turn. */
function closure(roots: Iterable<string>): Map<string, string> {
  const seen = new Map<string, string>(), folders = new Set<string>();
  const visit = (name: string, from: string, by: string) => {
    for (let folder = from; ; folder = path.dirname(folder)) {
      const found = path.join(folder, "node_modules", name);
      if (existsSync(path.join(found, "package.json"))) {
        const real = realpathSync(found);
        seen.set(name, by);
        if (folders.has(real)) return;
        folders.add(real);
        const manifest = JSON.parse(readFileSync(path.join(real, "package.json"), "utf8"));
        for (const next of Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies, ...manifest.optionalDependencies }))
          visit(next, real, name);
        return;
      }
      // Another platform's package, or an optional peer.
      if (folder === path.dirname(folder)) return void seen.set(name, by);
    }
  };
  for (const root of roots) visit(root, process.cwd(), "the app");
  return seen;
}

it("leaves no package out of the app that one of its processes loads", async () => {
  const left = named(config.files, "!").filter((name) => !/^@(?:anthropic-ai|openai)\//.test(name));
  const main = await loaded();
  // The anchors of this check: without them it would pass on an empty list.
  expect([...main]).toEqual(expect.arrayContaining(["electron-updater", "better-sqlite3", "@trycua/cua-driver", "@cursor/sdk"]));
  expect(left).toEqual(expect.arrayContaining(["mermaid", "@shikijs", "cytoscape-*"]));
  // The helper processes load theirs from outside the archive.
  const helpers = named(config.asarUnpack, "");
  const needed = closure([...main, ...helpers.filter((name) => !/^@[^/]+$/.test(name))]);
  for (const scope of helpers) needed.set(scope, "asarUnpack");

  expect([...needed].filter(([name]) => left.some((pattern) => matches(pattern, name)))
    .map(([name, by]) => `${name}, for ${by}`)).toEqual([]);
});
