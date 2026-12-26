import type { Browser } from "playwright-core";
import { DESIGN_CAPTURE_SHEET_LOADED_SCRIPT, designCaptureSheetDocumentInTurns, layoutDesignCaptureSheets, type DesignCaptureSheet } from "@zeros/design-runtime/capture-sheet";
import type { DesignBatchCaptureRequest } from "@zeros/protocol/design-capture";
import { cutPictures, workSlices } from "./design-picture-cut";

type Item = DesignBatchCaptureRequest["items"][number];
export type DrawnPicture = { id: string; bytes: Uint8Array } | { id: string; error: string };

const ORIGIN = "https://preview.invalid/";
const STYLESHEETS = `${ORIGIN}css/`;
/** The sheet keeps its origin, so readiness can look into its frames. Nothing in it or in them runs a script. */
const POLICY = `default-src 'none'; script-src 'none'; style-src 'unsafe-inline' ${STYLESHEETS}; img-src data:; font-src data:; base-uri 'none'; form-action 'none'; frame-src 'self'; sandbox allow-same-origin`;
const STEP_MS = 20_000;

async function drawSheet(browser: Browser, sheet: DesignCaptureSheet, items: ReadonlyMap<string, Item>, input: DesignBatchCaptureRequest, signal: AbortSignal) {
  const html = await designCaptureSheetDocumentInTurns(workSlices(signal), sheet, items, input.colorScheme, 1, STYLESHEETS);
  const context = await browser.newContext({
    viewport: { width: sheet.width, height: sheet.height }, deviceScaleFactor: 1, javaScriptEnabled: false, serviceWorkers: "block",
    offline: true, acceptDownloads: false, reducedMotion: "reduce", colorScheme: input.colorScheme,
  });
  const cancel = () => { void context.close().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    signal.throwIfAborted();
    context.setDefaultTimeout(STEP_MS);
    let served = false;
    // The batch's own document and stylesheets. Everything else is refused, and the context is offline.
    await context.route("**/*", route => {
      const url = route.request().url();
      if (url === ORIGIN && !served) {
        served = true;
        return route.fulfill({ contentType: "text/html; charset=utf-8", headers: { "Content-Security-Policy": POLICY }, body: html });
      }
      const hash = url.startsWith(STYLESHEETS) ? url.slice(STYLESHEETS.length) : "";
      return Object.hasOwn(input.stylesheets, hash)
        ? route.fulfill({ contentType: "text/css; charset=utf-8", body: input.stylesheets[hash]! }) : route.abort();
    });
    const page = await context.newPage();
    await page.goto(ORIGIN);
    if (await page.evaluate<number>(DESIGN_CAPTURE_SHEET_LOADED_SCRIPT) !== sheet.cells.length) throw new Error("A frame did not load.");
    return await page.screenshot({ type: "png", animations: "disabled", omitBackground: true });
  } finally {
    signal.removeEventListener("abort", cancel);
    await context.close().catch(() => {});
  }
}

/** Many frames in one document and one screenshot, as the desktop's capture windows draw them. Sheets take turns: a second page
 * at once saves little time and takes a core from the agents on this machine. */
export async function drawDesignSheets(browser: Browser, input: DesignBatchCaptureRequest, signal: AbortSignal): Promise<DrawnPicture[]> {
  const items = new Map(input.items.map(item => [item.id, item]));
  const pictures: DrawnPicture[] = [];
  for (const sheet of layoutDesignCaptureSheets(input.items)) {
    signal.throwIfAborted();
    try {
      const shot = await drawSheet(browser, sheet, items, input, signal);
      const alone = sheet.cells.length === 1;
      const cut = alone ? [shot] : await cutPictures(shot, sheet.cells, signal);
      sheet.cells.forEach((cell, index) => pictures.push({ id: cell.id, bytes: cut[index]! }));
    } catch (error) {
      signal.throwIfAborted();
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 500) || "Design capture failed.";
      for (const cell of sheet.cells) pictures.push({ id: cell.id, error: message });
    }
  }
  return pictures;
}
