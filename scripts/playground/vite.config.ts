// Zeros Playground: a static build of real renderer components with synthetic
// fixtures, published as a private artifact for design review. Development
// only; it never ships in the app. Build with `pnpm playground:build`.
import { defineConfig } from "vite";
import fs from "node:fs";
import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";

const root = path.resolve(__dirname, "../..");

// Same transform as the app's vite.config.ts: CanvasKit's glue script exposes a
// global, which becomes the module's default export.
const CANVASKIT_GLUE = "/apps/desktop/src/renderer/features/design-workspace/gpu/canvaskit/canvaskit.js";
function canvasKitModule() {
  return {
    name: "playground-canvaskit-module",
    transform(code: string, id: string) {
      if (!id.split("?", 1)[0]!.replaceAll("\\", "/").endsWith(CANVASKIT_GLUE)) return null;
      return { code: `${code}\nexport default CanvasKitInit;\n`, map: null };
    },
  };
}

// Artifact text files may not carry raw control bytes or U+FFFD. Minified vendor code
// keeps some inside string and regex literals, where a \uNNNN escape is equal.
function escapeControlBytes() {
  return {
    name: "playground-escape-control-bytes",
    closeBundle() {
      const dir = path.resolve(root, "dist-playground/assets");
      for (const name of fs.readdirSync(dir)) {
        if (!/\.(m?js|css)$/.test(name)) continue;
        const file = path.join(dir, name);
        const text = fs.readFileSync(file, "utf8");
        const escaped = text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ufffd]/g,
          (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
        if (escaped !== text) fs.writeFileSync(file, escaped);
      }
    },
  };
}

const playground = path.resolve(root, "apps/desktop/src/renderer/playground");

export default defineConfig({
  root: playground,
  envDir: root,
  base: "./",
  plugins: [react(), tailwindcss(), canvasKitModule(), escapeControlBytes()],
  resolve: {
    alias: { "@": path.resolve(root, "apps/desktop/src") },
    dedupe: ["@codemirror/state", "@codemirror/view", "@codemirror/language", "@lezer/highlight"],
  },
  build: {
    outDir: path.resolve(root, "dist-playground"),
    emptyOutDir: true,
    chunkSizeWarningLimit: 8000,
    rollupOptions: {
      input: {
        index: path.resolve(playground, "index.html"),
        today: path.resolve(playground, "today-app.html"),
      },
      // An artifact holds at most a few hundred files, so syntax grammars and
      // vendor code are grouped instead of one chunk per dynamic import.
      output: {
        manualChunks(id: string) {
          if (/[\\/](shiki|@shikijs|oniguruma|vscode-textmate)/.test(id)) return "syntax";
          if (/[\\/]@codemirror[\\/]legacy-modes[\\/]/.test(id)) return "legacy-modes";
          if (/[\\/]@pierre[\\/]theme[\\/]/.test(id)) return "pierre-themes";
          return undefined;
        },
      },
    },
  },
  worker: {
    format: "es",
    plugins: () => [canvasKitModule()],
    rollupOptions: { output: { inlineDynamicImports: true } },
  },
  assetsInclude: ["**/*.svg", "**/*.csv"],
});
