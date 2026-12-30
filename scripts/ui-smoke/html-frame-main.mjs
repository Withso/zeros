import { fileURLToPath } from "node:url";
import { build } from "esbuild";

/** What main runs in the app and in a page of an HTML file or artifact, and its rule for pictures: the dev server doesn't hand
 * out main's own files. */
export async function htmlFrameMainScripts() {
  const { outputFiles: [bundle] } = await build({
    stdin: { contents: 'export * from "./html-frame-alone-script"; export { PICKER_SCRIPT } from "./iframe-picker-script"; export { withCaptureBudget } from "./page-part-capture";',
      resolveDir: fileURLToPath(new URL("../../apps/desktop/electron", import.meta.url)) },
    bundle: true, format: "esm", write: false,
    // The rule needs nothing of the app. The pictures themselves are the scenario's.
    plugins: [{ name: "no-app", setup: (on) => {
      on.onResolve({ filter: /^electron$/ }, () => ({ path: "electron", namespace: "no-app" }));
      on.onLoad({ filter: /.*/, namespace: "no-app" }, () => ({ contents: "export const screen = undefined;" }));
    } }],
  });
  return import(`data:text/javascript;base64,${Buffer.from(bundle.contents).toString("base64")}`);
}
