import { existsSync } from "node:fs";
import type { Browser } from "playwright-core";
import { DESIGN_LIMITS } from "@zeros/protocol/cloud-design";
import { DESIGN_SURFACE_STATIC_CSS } from "@zeros/protocol/design-surface";
import { designCaptureSheetDocument, type DesignCaptureSheet } from "@zeros/design-runtime/capture-sheet";
import type { PreviewHost, SheetItem } from "./design-preview";

const ORIGIN = "https://preview.invalid/";
const POLICY = "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'; sandbox";
const IDLE_MS = 30_000;

export function previewExecutable() {
  return ["/opt/zeros/design-chromium", "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find(path => existsSync(path));
}

/** The Cloud Computer image supplies Chromium. No downloads, debug ports, user
 * profiles, checkout URLs or inherited provider environment. Called serially. */
export class ChromiumPreview implements PreviewHost {
  private browser?: Browser;
  private starting?: Promise<Browser>;
  private idle?: NodeJS.Timeout;

  private async start() {
    const executablePath = previewExecutable();
    if (!executablePath) throw new Error("Cloud Computer needs Chromium.");
    const { chromium } = await import("playwright-core");
    return chromium.launch({
      executablePath, chromiumSandbox: true, headless: true, timeout: 5000,
      env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
      handleSIGINT: false, handleSIGHUP: false, handleSIGTERM: false,
    });
  }

  private open(): Promise<Browser> {
    if (this.browser?.isConnected()) return Promise.resolve(this.browser);
    return this.starting ??= this.start().then(browser => this.browser = browser)
      .finally(() => { this.starting = undefined; });
  }

  warm() {
    if (this.browser?.isConnected() || this.starting) return;
    // A cancelled preparation may never reach capture, so arm retirement now.
    this.retireWhenIdle();
    void this.open().catch(() => {});
  }

  private retireWhenIdle() {
    clearTimeout(this.idle);
    this.idle = setTimeout(() => { void this.dispose(); }, IDLE_MS).unref();
  }

  async captureSheet(sheet: DesignCaptureSheet, items: Map<string, SheetItem>, signal: AbortSignal) {
    signal.throwIfAborted();
    const html = designCaptureSheetDocument(sheet, items, "light", 1);
    return this.withBrowser(signal, browser => this.rasterize(browser, html, { width: sheet.width, height: sheet.height }, 1, signal, true));
  }

  private async withBrowser(signal: AbortSignal, run: (browser: Browser) => Promise<Buffer>) {
    signal.throwIfAborted();
    clearTimeout(this.idle);
    const browser = await this.open();
    try {
      signal.throwIfAborted();
      return await run(browser);
    } finally {
      this.retireWhenIdle();
    }
  }

  async capture(source: string, viewport: { width: number; height: number }, signal: AbortSignal, maxDimension: number = DESIGN_LIMITS.maxEdge) {
    return this.withBrowser(signal, async browser => {
      const scale = Math.min(1, Math.min(maxDimension, DESIGN_LIMITS.maxEdge) / Math.max(viewport.width, viewport.height), Math.sqrt(2_000_000 / (viewport.width * viewport.height)));
      const { insertDesignHeadMarkup, sanitizeDesignFrameMarkup } = await import("@zeros/design-runtime/source");
      const html = insertDesignHeadMarkup(sanitizeDesignFrameMarkup(source), `<style>${DESIGN_SURFACE_STATIC_CSS}</style>`);
      const image = await this.rasterize(browser, html, viewport, scale, signal);
      // A photographic frame may not compress like a UI. Keep its CSS viewport
      // and reduce only raster resolution for one last bounded capture.
      if (image.byteLength * 4 <= DESIGN_LIMITS.pngChars * 3) return image;
      return await this.rasterize(browser, html, viewport, scale * 0.4, signal);
    });
  }

  private async rasterize(browser: Browser, html: string, viewport: { width: number; height: number }, scale: number, signal: AbortSignal, sheet = false) {
    signal.throwIfAborted();
    const context = await browser.newContext({
      viewport, deviceScaleFactor: scale, javaScriptEnabled: false, serviceWorkers: "block",
      offline: true, acceptDownloads: false, reducedMotion: "reduce",
    });
    const cancel = () => { void context.close().catch(() => {}); };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      signal.throwIfAborted();
      let served = false;
      await context.route("**/*", async route => {
        if (served || route.request().url() !== ORIGIN || route.request().resourceType() !== "document") return route.abort();
        served = true;
        await route.fulfill({ contentType: "text/html; charset=utf-8", headers: { "Content-Security-Policy": sheet ? POLICY + "; frame-src 'self'" : POLICY }, body: html });
      });
      const page = await context.newPage();
      await page.goto(ORIGIN, { timeout: 4000 });
      return await page.screenshot({ type: "png", animations: "disabled", timeout: 4000 });
    } finally {
      signal.removeEventListener("abort", cancel);
      await context.close().catch(() => {});
    }
  }

  async dispose() {
    clearTimeout(this.idle);
    if (this.starting) await this.starting.catch(() => {});
    const browser = this.browser;
    this.browser = undefined;
    await browser?.close().catch(() => {});
  }
}
