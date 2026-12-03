import type { IncomingMessage, ServerResponse } from "node:http";
import type { Plugin } from "vite";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import { HOME_HTML, HOME_JSON_LD } from "./src/home/markup";
import { developmentFileBoundary, developmentServerOptions } from "../../scripts/dev-server-policy.mjs";

const marketingServeRoots = ["src", "public", "index.html", "node_modules", "../../node_modules", "../../packages/zeros-logo-particles"].map(dir => path.resolve(__dirname, dir));

// Zeros development ports must not overlap:
//   marketing site → 3000 (this file)
//   web hub         → 8788 (apps/web)
//   desktop renderer→ 5193 (root vite.config.ts)
//
// Pinned with strictPort so a port collision fails loudly instead
// of silently falling back to 5174 — that fallback used to leave
// the marketing site occupying 5173, the Mac app's old default,
// causing Electron to load this site as the Mac app UI.
// See apps/desktop/electron/main.ts DEV_URL.

const PREVIEW_QUERY = "v=plain";
const NO_STORE =
  "no-store, no-cache, must-revalidate, max-age=0";

function pathOf(url: string | undefined): string {
  return (url ?? "/").split("?")[0] ?? "/";
}

function isDocumentRequest(req: IncomingMessage): boolean {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  const path = pathOf(req.url);
  return path === "/" || path === "/index.html";
}

/** Dev-only: Cursor's forwarded Simple Browser keeps a stale module graph
 *  (ASCII hero) after HMR. New document URL + no-store + new entry file. */
function marketingPreviewBust(): Plugin {
  return {
    name: "zeros-marketing-preview-bust",
    apply: "serve",
    transformIndexHtml(html) {
      const withMeta = html.includes('name="zeros-preview"')
        ? html
        : html.replace(
            "</head>",
            `    <meta name="zeros-preview" content="plain-hero" />\n  </head>`,
          );
      const withEntry = withMeta.replace(
        /src="\/src\/main\.tsx[^"]*"/,
        `src="/src/boot.tsx?${PREVIEW_QUERY}"`,
      );
      if (withEntry.includes("location.replace")) return withEntry;
      return withEntry.replace(
        '<div id="root"></div>',
        `<script>if(!/[?&]v=plain/.test(location.search)){const u=new URL(location.href);u.searchParams.set("v","plain");location.replace(u.href)}</script>\n    <div id="root"></div>`,
      );
    },
    configureServer(server) {
      server.middlewares.use(
        (req: IncomingMessage, res: ServerResponse, next: () => void) => {
          res.setHeader("Cache-Control", NO_STORE);
          res.setHeader("Pragma", "no-cache");
          res.setHeader("Expires", "0");
          if (isDocumentRequest(req)) {
            const setHeader = res.setHeader.bind(res);
            res.setHeader = ((
              name: string,
              value: number | string | readonly string[],
            ) => {
              if (String(name).toLowerCase() === "etag") return res;
              return setHeader(name, value);
            }) as typeof res.setHeader;
          }
          next();
        },
      );
    },
  };
}

/** Build-only: ships the homepage as real HTML so crawlers that do not run
 *  JavaScript still read it. `index.html` (served at `/`) carries the
 *  prerendered homepage and its structured data; `spa.html` keeps the empty
 *  shell for the other client routes (see public/_redirects and the web
 *  middleware), so they never serve the homepage's copy. Without JavaScript
 *  the scroll reveals stay visible and the desktop-sized previews are clipped
 *  to their column instead of widening the page. */
function prerenderHome(): Plugin {
  let outDir = "dist";
  return {
    name: "zeros-marketing-prerender-home",
    apply: "build",
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    closeBundle() {
      const file = path.join(outDir, "index.html");
      const shell = readFileSync(file, "utf8");
      if (!shell.includes('<div id="root"></div>')) throw new Error("prerender: missing #root in index.html");
      writeFileSync(path.join(outDir, "spa.html"), shell);
      const head = [
        ...HOME_JSON_LD.map((json) => `<script type="application/ld+json" data-home-ld>${json}</script>`),
        "<noscript><style>.zh .rv{opacity:1;transform:none}.zh .fit{overflow:hidden}</style></noscript>",
      ].join("\n    ");
      writeFileSync(
        file,
        shell
          .replace("</head>", `    ${head}\n  </head>`)
          .replace('<div id="root"></div>', `<div id="root"><div class="zh">${HOME_HTML}</div></div>`),
      );
    },
  };
}

export default defineConfig({
  plugins: [developmentFileBoundary(marketingServeRoots), react(), tailwindcss(), marketingPreviewBust(), prerenderHome()],
  server: {
    ...developmentServerOptions(marketingServeRoots),
    port: 3000,
    strictPort: true,
    headers: {
      "Cache-Control": NO_STORE,
      Pragma: "no-cache",
      Expires: "0",
    },
  },
});
