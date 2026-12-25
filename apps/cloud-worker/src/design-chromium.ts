import { inspectDesignStyles } from "./design-inspection";
import { randomUUID, createHash } from "node:crypto";
import { DesignLiveFeed } from "./design-live-feed";
import { LiveBrowser, type LiveRequest } from "./design-live";
import { existsSync } from "node:fs";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { DESIGN_LIMITS, DESIGN_LAYER_PROPERTIES, DESIGN_RUNTIME_STYLE_PROPERTIES, type DesignLayers, type DesignLayerBox } from "@zeros/protocol/cloud-design";
import { DESIGN_SURFACE_STATIC_CSS } from "@zeros/protocol/design-surface";
import { designCaptureSheetDocument, type DesignCaptureSheet } from "@zeros/design-runtime/capture-sheet";
import { designMeasureScript, drawDesignMeasurement, type DesignMeasurement, type DesignMeasureRequest } from "@zeros/design-runtime/agent-measure";
import { DESIGN_STATIC_RENDER_CSS, type DesignBatchCaptureRequest, type DesignCaptureRequest } from "@zeros/protocol/design-capture";
import { drawDesignSheets } from "./design-capture-sheets";
import type { PreviewHost, SheetItem } from "./design-preview";

const ORIGIN = "https://preview.invalid/";
const POLICY = "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'; sandbox";
const IDLE_MS = 30_000;

export function previewExecutable() {
  return ["/opt/zeros/design-chromium", "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find(path => existsSync(path));
}

/** The Cloud Computer image supplies Chromium. No downloads, debug ports, user
 * profiles, checkout URLs or inherited provider environment. The older previews
 * take turns; the Design engine's pictures are drawn beside them. */
export class ChromiumPreview implements PreviewHost {
  private readonly live = new LiveBrowser();

  private playing?: { owner: string; token: string; context: BrowserContext; feed: DesignLiveFeed; expiry?: NodeJS.Timeout };

  async next(owner: string, token: string, signal: AbortSignal) {
    const playing = this.playing;
    if (playing?.owner !== owner || playing.token !== token) {
      const next = this.live.next(owner, token, signal);
      if (this.live.watching(owner, token)) this.retireWhenIdle();
      return next;
    }
    clearTimeout(playing.expiry);
    playing.expiry = setTimeout(() => { void this.release(owner, token); }, 9000).unref();
    this.retireWhenIdle();
    return playing.feed.next(signal);
  }

  private async stopPlayback() {
    const previous = this.playing;
    this.playing = undefined;
    if (previous) {
      clearTimeout(previous.expiry);
      previous.feed.reset();
      await previous.context.close().catch(() => {});
    }
  }

  async release(owner: string, token: string) {
    if (this.playing?.owner === owner && this.playing.token === token) return this.stopPlayback();
    await this.live.release(owner, token);
  }

  interact(request: LiveRequest, signal: AbortSignal) {
    return this.withBrowser(signal, async browser => {
      if (request.input.kind === "open") await this.stopPlayback();
      return this.live.apply(browser, request, signal);
    });
  }

  play(owner: string, source: string, viewport: { width: number; height: number }, signal: AbortSignal) {
    return this.withBrowser(signal, async browser => {
      await this.stopPlayback();
      await this.live.close();
      const { sanitizeDesignFrameMarkup } = await import("@zeros/design-runtime/source");
      const html = sanitizeDesignFrameMarkup(source);
      const context = await browser.newContext({ viewport, javaScriptEnabled: false, serviceWorkers: "block", offline: true,
        acceptDownloads: false, deviceScaleFactor: Math.min(1, 1280 / Math.max(viewport.width, viewport.height)) });
      const cancel = () => { void context.close().catch(() => {}); };
      signal.addEventListener("abort", cancel, { once: true });
      try {
        signal.throwIfAborted();
        await context.route("**/*", route => route.abort());
        const page = await context.newPage();
        await page.setContent(html, { timeout: 4000 });
        const bytes = await page.screenshot({ type: "png", timeout: 4000 });
        if (bytes.length * 4 > DESIGN_LIMITS.pngChars * 3) throw new Error("Animation too large.");
        const feed = new DesignLiveFeed(await context.newCDPSession(page));
        await feed.start();
        signal.throwIfAborted();
        const token = randomUUID();
        const expiry = setTimeout(() => { void this.release(owner, token); }, 9000).unref();
        this.playing = { owner, token, feed, context, expiry };
        return { session: token, revision: createHash("sha256").update(bytes).digest("hex"), png: bytes.toString("base64") };
      } catch (error) { cancel(); throw error; }
      finally { signal.removeEventListener("abort", cancel); }
    });
  }

  private browser?: Browser;
  private starting?: Promise<Browser>;
  private idle?: NodeJS.Timeout;
  private working = 0;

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
    this.idle = setTimeout(() => {
      if (this.working) this.retireWhenIdle();
      else void this.dispose();
    }, IDLE_MS).unref();
  }

  async captureSheet(sheet: DesignCaptureSheet, items: Map<string, SheetItem>, signal: AbortSignal) {
    signal.throwIfAborted();
    const html = designCaptureSheetDocument(sheet, items, "light", 1);
    return this.withBrowser(signal, browser => this.rasterize(browser, html, { width: sheet.width, height: sheet.height }, 1, signal, true));
  }

  private async withBrowser<T>(signal: AbortSignal, run: (browser: Browser) => Promise<T>) {
    signal.throwIfAborted();
    clearTimeout(this.idle);
    this.working++;
    try {
      const browser = await this.open();
      signal.throwIfAborted();
      return await run(browser);
    } finally {
      this.working--;
      this.retireWhenIdle();
    }
  }

  /** Names this browser in every picture it draws for the Design engine: a picture stored under another name is drawn again. */
  private rendererOf(browser: Browser) { return `cloud/chromium-${browser.version()}`; }

  renderer(signal: AbortSignal) {
    return this.withBrowser(signal, async browser => this.rendererOf(browser));
  }

  drawBatch(input: DesignBatchCaptureRequest, signal: AbortSignal) {
    return this.withBrowser(signal, async browser => ({ renderer: this.rendererOf(browser), items: await drawDesignSheets(browser, input, signal) }));
  }

  /** One frame, at up to the full capture size. */
  async draw(input: DesignCaptureRequest, signal: AbortSignal) {
    const { renderer, items: [picture] } = await this.drawBatch({ version: 1, revision: input.revision, colorScheme: input.colorScheme, stylesheets: {},
      items: [{ id: "frame", html: input.html, viewport: input.layoutViewport ?? { width: input.width, height: input.height },
        maxDimension: Math.max(input.width, input.height) }] }, signal);
    if (!picture || "error" in picture) throw new Error(picture?.error ?? "Design capture failed.");
    return { bytes: picture.bytes, renderer };
  }

  /** Where a frame's layers are drawn on this machine, with a picture when one is asked for. */
  async measure(input: DesignMeasureRequest, signal: AbortSignal): Promise<DesignMeasurement> {
    const { insertDesignHeadMarkup, sanitizeDesignFrameMarkup } = await import("@zeros/design-runtime/source");
    const html = insertDesignHeadMarkup(sanitizeDesignFrameMarkup(input.html), `<style>${DESIGN_STATIC_RENDER_CSS}</style>`);
    return this.withBrowser(signal, browser => this.withPage(browser, html, { width: input.width, height: input.height }, 1, signal, false,
      async page => {
        const measurement = await page.evaluate<DesignMeasurement>(designMeasureScript(input.styles));
        if (!input.picture) return measurement;
        const debug = await page.context().newCDPSession(page);
        return drawDesignMeasurement(input, measurement, (method, params) => debug.send(method, params as never));
      }, input.colorScheme));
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

  async inspectStyles(source: string, viewport: { width: number; height: number }, signal: AbortSignal,
    target: import("@zeros/protocol/cloud-design").DesignInspectionTarget) {
    const { insertDesignHeadMarkup, sanitizeDesignFrameMarkup } = await import("@zeros/design-runtime/source");
    const html = insertDesignHeadMarkup(sanitizeDesignFrameMarkup(source), `<style data-zeros-preview-reset>${DESIGN_SURFACE_STATIC_CSS}</style>`);
    const scale = Math.min(1, 1280 / Math.max(viewport.width, viewport.height));
    return this.withBrowser(signal, browser => this.withPage(browser, html, viewport, scale, signal, false, async page => {
      const inspection = await inspectDesignStyles(page, target);
      const bytes = await page.screenshot({ type: "png", animations: "disabled", timeout: 4000 });
      const png = bytes.toString("base64");
      if (png.length > DESIGN_LIMITS.pngChars || png.length + Buffer.byteLength(JSON.stringify(inspection)) > DESIGN_LIMITS.bytes - 1024)
        throw new Error("Layer preview too large.");
      return { inspection, png, revision: createHash("sha256").update(bytes).digest("hex") };
    }));
  }

  async inspect(source: string, viewport: { width: number; height: number }, signal: AbortSignal, tools: boolean | 2 = false) {
    const { insertDesignHeadMarkup, sanitizeDesignFrameMarkup } = await import("@zeros/design-runtime/source");
    const html = insertDesignHeadMarkup(sanitizeDesignFrameMarkup(source), `<style>${DESIGN_SURFACE_STATIC_CSS}</style>`);
    return this.withBrowser(signal, browser => this.withPage(browser, html, viewport, 1, signal, false,
      page => page.evaluate(async ({ properties, inspector, compact }) => {
        await document.fonts.ready;
        const boxes: (DesignLayerBox & { id: string })[] = [];
        const styleTable: NonNullable<DesignLayers["styleTable"]> = [];
        const rows = new Map<string, number>();
        const bases = new Map<string, number>();
        let remaining = 384 * 1024;
        for (const element of Array.from(document.querySelectorAll("[data-oid]"))) {
          if (boxes.length >= 2048) break;
          const id = element.getAttribute("data-oid")!;
          if (!id || id.length > 256) continue;
          const host = getComputedStyle(element);
          const target = host.display === "contents" && element.hasAttribute("data-zd-instance") ? element.firstElementChild : element;
          if (!target) continue;
          const css = getComputedStyle(target);
          const { x, y, width, height } = target.getBoundingClientRect();
          if (width <= 0 || height <= 0 || css.visibility !== "visible" || css.pointerEvents === "none" ||
              Math.max(Math.abs(x), Math.abs(y), width, height) > 1_000_000) continue;
          const computed: DesignLayerBox["computed"] = {};
          for (const key of properties) {
            const value = css.getPropertyValue(key);
            if (value && value.length <= 256) computed[key] = value;
          }
          let styleIndex: number | undefined;
          let styleBase: number | undefined;
          if (inspector) {
            const styles: NonNullable<DesignLayers["styleTable"]>[number] = {};
            // Repeated cards and chart bars differ mostly in size. Compare
            // against one full record per tag without chaining references.
            const group = target.localName;
            styleBase = compact ? bases.get(group) : undefined;
            const base = styleBase === undefined ? undefined : styleTable[styleBase];
            for (const key of inspector) {
              const value = css[key];
              const safe = value && value.length <= 512 && !/url\s*\(/i.test(value) ? value : "";
              if (safe !== (base?.[key] ?? "")) styles[key] = safe;
            }
            const signature = JSON.stringify(styles);
            styleIndex = rows.get(signature);
            if (styleIndex === undefined && remaining >= signature.length) {
              remaining -= signature.length;
              styleIndex = styleTable.length;
              rows.set(signature, styleIndex);
              styleTable.push(styles);
            }
            if (compact && !base && styleIndex !== undefined && bases.size < 32)
              bases.set(group, styleIndex);
          }
          const match = /^(-?\d+)px(?: (-?\d+)px)?$/.exec(css.translate);
          const offset = css.translate === "none" ? { x: 0, y: 0 }
            : match ? { x: Number(match[1]), y: Number(match[2] ?? 0) } : undefined;
          const movable = offset && target === element && css.display !== "inline" && css.transform === "none" &&
            Math.max(Math.abs(offset.x), Math.abs(offset.y)) <= 1_000_000;
          boxes.push({ id, x, y, width, height, computed, styleIndex, styleBase, order: Number(css.zIndex) || 0, ...(movable ? { offset } : {}) });
        }
        return { boxes, ...(inspector ? { styleTable } : {}) };
      }, { properties: DESIGN_LAYER_PROPERTIES, compact: tools === 2, inspector: tools ? DESIGN_RUNTIME_STYLE_PROPERTIES : null })));
  }

  private rasterize(browser: Browser, html: string, viewport: { width: number; height: number }, scale: number, signal: AbortSignal, sheet = false) {
    return this.withPage(browser, html, viewport, scale, signal, sheet,
      page => page.screenshot({ type: "png", animations: "disabled", timeout: 4000 }));
  }

  private async withPage<T>(browser: Browser, html: string, viewport: { width: number; height: number },
    scale: number, signal: AbortSignal, sheet: boolean, read: (page: Page) => Promise<T>, colorScheme: "light" | "dark" = "light") {
    signal.throwIfAborted();
    const context = await browser.newContext({
      viewport, deviceScaleFactor: scale, javaScriptEnabled: false, serviceWorkers: "block",
      offline: true, acceptDownloads: false, reducedMotion: "reduce", colorScheme,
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
      return await read(page);
    } finally {
      signal.removeEventListener("abort", cancel);
      await context.close().catch(() => {});
    }
  }

  async dispose() {
    clearTimeout(this.idle);
    await this.live.close();
    await this.stopPlayback();
    if (this.starting) await this.starting.catch(() => {});
    const browser = this.browser;
    this.browser = undefined;
    await browser?.close().catch(() => {});
  }
}
