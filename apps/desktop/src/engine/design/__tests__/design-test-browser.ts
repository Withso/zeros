import { chromium, type Browser } from "@playwright/test";
import { readDesignPage } from "@zeros/design-runtime/agent-page";
import { DESIGN_STATIC_RENDER_CSS } from "@zeros/protocol/design-capture";
import { afterAll, beforeAll } from "vitest";
import type { DesignMeasureHost } from "../capture-service";
import { insertDesignHeadMarkup, sanitizeDesignFrameMarkup } from "../source";

/** One browser for a test file. `measure` loads a page as both hosts do, with
 * the frame's own scripts off, and `colors` reads a picture's pixels. */
export function designTestBrowser() {
  let browser: Browser;
  beforeAll(async () => { browser = await chromium.launch(); });
  afterAll(async () => { await browser.close(); });

  const measure: DesignMeasureHost = async (input, signal) => {
    const context = await browser.newContext({ viewport: { width: input.width, height: input.height }, javaScriptEnabled: false, colorScheme: input.colorScheme });
    try {
      signal.throwIfAborted();
      const page = await context.newPage();
      await page.setContent(insertDesignHeadMarkup(sanitizeDesignFrameMarkup(input.html), `<style>${DESIGN_STATIC_RENDER_CSS}</style>`));
      const debug = await context.newCDPSession(page);
      return await readDesignPage(input, { evaluate: script => page.evaluate(script), debug: (method, params) => debug.send(method, params as never) });
    } finally { await context.close(); }
  };

  const colors = async (png: string, points: readonly (readonly [number, number])[]): Promise<number[][]> => {
    const page = await browser.newPage();
    try {
      return await page.evaluate(async ({ png, points }) => {
        const image = new Image();
        image.src = `data:image/png;base64,${png}`;
        await image.decode();
        const context = new OffscreenCanvas(image.width, image.height).getContext("2d")!;
        context.drawImage(image, 0, 0);
        return points.map(([x, y]) => [...context.getImageData(x, y, 1, 1).data]);
      }, { png, points });
    } finally { await page.close(); }
  };

  return { measure, colors };
}
