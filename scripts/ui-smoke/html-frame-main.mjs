import { fileURLToPath } from "node:url";
import { build } from "esbuild";

/** What main runs in the app and in a page of an HTML file or artifact: the dev server doesn't hand out main's own files. */
export async function htmlFrameMainScripts() {
  const { outputFiles: [bundle] } = await build({
    stdin: { contents: 'export * from "./html-frame-alone-script"; export { PICKER_SCRIPT } from "./iframe-picker-script";',
      resolveDir: fileURLToPath(new URL("../../apps/desktop/electron", import.meta.url)) },
    bundle: true, format: "esm", write: false,
  });
  return import(`data:text/javascript;base64,${Buffer.from(bundle.contents).toString("base64")}`);
}
