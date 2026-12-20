import { existsSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

// The worker runs the desktop's Design engine (apps/desktop/src/engine/design)
// with this VM's implementations of the engine services it reaches through
// `design/host/`. Nothing else of the desktop engine may enter the bundle.
const worker = fileURLToPath(new URL("../", import.meta.url));
const repository = resolve(worker, "../..");
export const DESIGN_ENGINE = join(repository, "apps/desktop/src/engine/design");
const DESKTOP_HOST = join(DESIGN_ENGINE, "host");
const WORKER_HOST = join(worker, "src/design-server/host");
/** Dependency-free desktop modules Design code imports directly. */
const LEAVES = new Set([join(repository, "apps/desktop/src/engine/git/errors.ts")]);

/** The worker's implementation of one desktop host module, or undefined for any other file. */
export function designHostSubstitute(path) {
  if (!path || resolve(path, "..") !== DESKTOP_HOST || !path.endsWith(".ts")) return undefined;
  const substitute = join(WORKER_HOST, basename(path));
  if (!existsSync(substitute)) throw new Error(`The cloud worker has no Design host module for ${basename(path)}.`);
  return substitute;
}

/** Bundled desktop files outside the Design engine and its leaves, as repository-relative paths. */
export function designEngineViolations(inputs) {
  return inputs.map(input => resolve(repository, input)).filter(path => {
    if (!path.startsWith(join(repository, "apps/desktop") + sep)) return false;
    if (LEAVES.has(path)) return false;
    return !path.startsWith(DESIGN_ENGINE + sep) || path.startsWith(DESKTOP_HOST + sep);
  }).map(path => relative(repository, path));
}

/** esbuild: the `@zeros/design-engine/*` alias and the host substitution. */
export const designEnginePlugin = {
  name: "zeros-design-engine",
  setup(build) {
    build.onResolve({ filter: /^@zeros\/design-engine\// }, async args => {
      // build.resolve runs the plugins again, so a `host/` module is substituted below.
      const resolved = await build.resolve(`./${args.path.slice("@zeros/design-engine/".length)}`, { resolveDir: DESIGN_ENGINE, kind: args.kind, importer: args.importer });
      return { path: resolved.path, namespace: resolved.namespace, external: resolved.external, sideEffects: resolved.sideEffects, errors: resolved.errors, warnings: resolved.warnings };
    });
    // The worker's own dependencies serve Design code: Docker installs only the worker's packages, and they are the versions it ships.
    build.onResolve({ filter: /^[^./]/ }, async args => {
      if (args.pluginData === "zeros-design-dependency" || !args.importer.startsWith(DESIGN_ENGINE + sep) || args.path.startsWith("node:")) return undefined;
      const resolved = await build.resolve(args.path, { resolveDir: worker, kind: args.kind, importer: args.importer, pluginData: "zeros-design-dependency" });
      return { path: resolved.path, namespace: resolved.namespace, external: resolved.external, sideEffects: resolved.sideEffects, errors: resolved.errors, warnings: resolved.warnings };
    });
    build.onResolve({ filter: /\/host\/[^/]+$/ }, async args => {
      if (args.pluginData === "zeros-design-host") return undefined;
      const resolved = await build.resolve(args.path, { resolveDir: args.resolveDir, kind: args.kind, importer: args.importer, pluginData: "zeros-design-host" });
      const substitute = resolved.errors.length ? undefined : designHostSubstitute(resolved.path);
      return substitute ? { path: substitute } : undefined;
    });
  },
};

/** Vite (Vitest): the same alias and substitution. */
export function designEngineVitePlugin() {
  return {
    name: "zeros-design-engine",
    enforce: "pre",
    async resolveId(source, importer, options) {
      if (source.startsWith("@zeros/design-engine/"))
        source = join(DESIGN_ENGINE, source.slice("@zeros/design-engine/".length));
      else if (!/\/host\/[^/]+$/.test(source)) return null;
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      return resolved ? designHostSubstitute(resolved.id) ?? resolved : null;
    },
  };
}
