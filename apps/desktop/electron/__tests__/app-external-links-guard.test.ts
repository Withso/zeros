// The main window's window-open handler opens nothing in the person's
// browser: a Browser preview page's popup can look exactly like an app link
// (no referrer, the app focused), so the app opens its own links from the
// renderer through the validated shell command
// (renderer/platform/external-links.ts). These guards fail when either side
// slips back.

import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const DESKTOP = path.resolve(__dirname, "..", "..");
const RENDERER = path.join(DESKTOP, "src", "renderer");

/** platform/app.ts: shellOpenUrl's fallback outside Electron, where a new tab is the browser's own. */
const ALLOWED = new Set([path.join(RENDERER, "platform", "app.ts")]);
const WINDOW_OPEN = /\b(?:window|globalThis|self|top|parent)\s*(?:\?\.)?\s*\.\s*open\s*(?:\?\.)?\s*\(/;

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      return name === "__tests__" || name === "harnesses" ? [] : sources(full);
    }
    return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [full] : [];
  });
}

describe("app links never depend on the window-open handler", () => {
  it("app code opens web links through shellOpenUrl, not window.open", () => {
    const offenders = sources(RENDERER)
      .filter((file) => !ALLOWED.has(file))
      .flatMap((file) =>
        readFileSync(file, "utf8")
          .split("\n")
          .map((line, index) => ({ line, index }))
          .filter(({ line }) => WINDOW_OPEN.test(line.replace(/\/\/.*$/, "")))
          .map(({ index }) => `${path.relative(DESKTOP, file)}:${index + 1}`),
      );
    expect(offenders).toEqual([]);
  });

  it("the main window's window-open handler never opens the person's browser", () => {
    const main = readFileSync(path.join(DESKTOP, "electron", "main.ts"), "utf8");
    const start = main.indexOf("win.webContents.setWindowOpenHandler(");
    expect(start).toBeGreaterThan(-1);
    const end = main.indexOf("\n  });", start);
    const handler = main.slice(start, end);
    expect(handler).toContain("frameAsks.popup(");
    expect(handler).not.toMatch(/openExternal|shell\./);
  });
});
