import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const here = path.resolve(import.meta.dirname, "../../../../..");

/**
 * An older release's own app controller and host, built from its checkout
 * with its own protocol package, so both versions run beside each other in one test.
 */
export async function olderRelease(checkout: string) {
  const protocol = path.join(checkout, "packages/protocol");
  const exported = (JSON.parse(fs.readFileSync(path.join(protocol, "package.json"), "utf8")) as { exports: Record<string, string | Record<string, string>> }).exports;
  const out = fs.mkdtempSync(path.join(here, "node_modules/.cache-older-"));
  try {
    const outfile = path.join(out, "older.mjs");
    await build({
      stdin: { resolveDir: checkout, loader: "ts", contents: `
        export { RemoteCreateFlow } from "./apps/desktop/src/renderer/features/remote-hosts/remote-create";
        export { testController, socketCarrier, pairWithHarness } from "./apps/desktop/electron/remote-hosts/__tests__/controller-fixtures";
        export { startHarness } from "./apps/desktop/src/engine/transport/__tests__/remote-host-fixtures";
        export { runInternalHost } from "./apps/desktop/src/engine/host/internal-launch";
        export { runRelayHost } from "./apps/desktop/src/engine/host/relay-host";
        export { openHostStateDb } from "./apps/desktop/src/engine/host/host-db";` },
      outfile, bundle: true, platform: "node", format: "esm", logLevel: "silent", external: ["better-sqlite3", "vitest", "electron", "node-pty", "@cursor/sdk", "jsonc-parser"],
      define: { "import.meta.env": "{}" },
      nodePaths: [path.join(here, "node_modules"), path.join(here, "packages/protocol/node_modules")],
      banner: { js: `import { createRequire as __older } from "node:module"; const require = __older(import.meta.url);` },
      plugins: [{ name: "older-protocol", setup(on) {
        on.onResolve({ filter: /^@zeros\/protocol(\/|$)/ }, ({ path: asked }) => {
          const entry = exported[`.${asked.slice("@zeros/protocol".length)}`];
          const file = typeof entry === "string" ? entry : entry && Object.values(entry).at(-1);
          return file ? { path: path.join(protocol, file) } : { errors: [{ text: `${asked} is not in that release` }] };
        });
      } }],
    });
    return await import(/* @vite-ignore */ pathToFileURL(outfile).href) as typeof import("./controller-fixtures") &
      Pick<typeof import("../../../src/engine/transport/__tests__/remote-host-fixtures"), "startHarness"> & Pick<typeof import("../../../src/engine/host/host-db"), "openHostStateDb"> &
      Pick<typeof import("../../../src/engine/host/internal-launch"), "runInternalHost"> & Pick<typeof import("../../../src/engine/host/relay-host"), "runRelayHost"> & {
        RemoteCreateFlow: new (ops: object, input: object) => { run(): Promise<unknown> };
      };
  } finally { fs.rmSync(out, { recursive: true, force: true }); }
}
