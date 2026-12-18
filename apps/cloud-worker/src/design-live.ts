import { createHash, randomUUID } from "node:crypto";
import type { Browser, CDPSession, Page } from "playwright-core";
import { designLiveCaptureHtml } from "@zeros/design-runtime/live-capture";
import { DESIGN_LIMITS, type DesignLiveInput, type DesignPreviewImage } from "@zeros/protocol/cloud-design";
import { LiveNetwork, vmAddress } from "./design-live-network";
import { DesignLiveFeed } from "./design-live-feed";
import { DesignSourceConflict } from "@zeros/design-runtime/source-store";

const POLICY = "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
  "font-src 'self' data:; connect-src 'self'; frame-src 'none'; base-uri 'none'; form-action 'none'; sandbox allow-scripts allow-same-origin";

type Session = { watch?: boolean; feed?: DesignLiveFeed; network: LiveNetwork; lifecycle: CDPSession; owner: string; token: string; page: Page; stop: AbortController };
type Size = { width: number; height: number };
export type LiveRequest = {
  owner: string; url: string; viewport: Size; html?: string; cookies?: string[]; input: DesignLiveInput;
};

// A live app has an ephemeral browser context of its own. Chromium stays
// offline. Only the explicitly opened VM server is reachable.
async function start(browser: Browser, request: LiveRequest, signal: AbortSignal): Promise<Session> {
  const { url, owner, viewport, html } = request;
  const address = vmAddress(url);
  const app = request.input.kind === "open" && request.input.app === true;
  const policy = app ? POLICY.replace("form-action 'none'", "form-action 'self'").replace("allow-scripts", "allow-forms allow-scripts")
    .replace("connect-src 'self'", "connect-src 'self' ws://" + address.host) : POLICY;
  const context = await browser.newContext({ viewport, deviceScaleFactor: Math.min(1, 1280 / Math.max(viewport.width, viewport.height)),
    offline: true, serviceWorkers: "block", acceptDownloads: false, reducedMotion: app ? "no-preference" : "reduce" });
  const stop = new AbortController();
  const abort = () => { stop.abort(); void context.close().catch(() => {}); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    const page = await context.newPage();
    const network = new LiveNetwork(context, address.origin, app, stop.signal);
    let first = true;
    await context.route("**/*", async route => {
      try {
        const req = route.request();
        if (req.frame() !== page.mainFrame() || vmAddress(req.url()).origin !== address.origin) throw Error();
        if (first && (req.resourceType() !== "document" || html === undefined)) throw Error();
        const initial = first;
        first = false;
        const { body, status, contentType, cookies } = initial
          ? { body: Buffer.from(html!), status: 200, contentType: "text/html", cookies: request.cookies }
          : await network.resource(req);
        await route.fulfill({ body, status, contentType, headers: { "Content-Security-Policy": policy,
          "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
          ...(app && cookies?.length ? { "Set-Cookie": cookies.join("\n") } : {}) } });
      } catch { await route.abort().catch(() => {}); }
    });
    await context.routeWebSocket("**/*", socket => network.connect(socket));
    page.setDefaultTimeout(4500);
    await page.goto(address.href, { waitUntil: "load" });
    const lifecycle = await context.newCDPSession(page);
    return { network, lifecycle, feed: app ? new DesignLiveFeed(lifecycle) : undefined, owner, page, stop, token: randomUUID() };
  } catch (error) { abort(); throw error; }
  finally { signal.removeEventListener("abort", abort); }
}

async function pickElement(page: Page, point: { x: number; y: number } | undefined, capture: boolean) {
  const result = await page.evaluate(({ point, capture }) => {
    const element = point ? document.elementFromPoint(point.x, point.y) : document.body;
    if (!element) return null;
    const { x, y, width, height } = element.getBoundingClientRect();
    const path: string[] = [];
    for (let node: Element | null = element; node && path.length < 16; node = node.parentElement) {
      const name = CSS.escape(node.localName);
      if (node.id) { path.unshift("#" + CSS.escape(node.id)); break; }
      const index = node.parentElement ? Array.from(node.parentElement.children).indexOf(node) + 1 : 1;
      path.unshift(name + ":nth-child(" + index + ")");
    }
    const pick = { selector: path.join(" > ").slice(0, 1024), x, y, width: Math.max(1, Math.round(width)), height: Math.max(1, Math.round(height)), tag: element.localName };
    if (!capture) return { pick };
    // Applying the whole document stylesheet to one element also moves
    // the new frame's body. Resolve inherited values before detaching it.
    if (element.outerHTML.length > 256 * 1024 || element.querySelectorAll("*").length > 512) return null;
    const copy = element.cloneNode(true) as HTMLElement;
    const originals = [element, ...Array.from(element.querySelectorAll("*"))];
    const copies = [copy, ...Array.from(copy.querySelectorAll("*"))];
    const properties = [
      "display", "box-sizing", "width", "height", "margin", "padding", "color", "background-color", "border",
      "border-radius", "text-align", "text-decoration", "letter-spacing", "font-family", "font-size", "font-weight",
      "font-style", "line-height", "white-space", "flex-direction", "flex-wrap", "align-items", "justify-content",
      "gap", "grid-template-columns", "grid-template-rows", "overflow", "opacity", "box-shadow",
    ];
    for (const [index, node] of copies.entries()) {
      const computed = getComputedStyle(originals[index]!);
      node.removeAttribute("style");
      if (node instanceof HTMLInputElement) node.removeAttribute("value");
      if (node instanceof HTMLTextAreaElement) node.textContent = "";
      if (!(node instanceof HTMLElement)) continue;
      for (const property of properties) {
        const value = computed.getPropertyValue(property);
        if (value.length <= 256) node.style.setProperty(property, value);
      }
      if (!index) node.style.margin = "0";
    }
    const wrapper = document.createElement("div");
    if (element === document.body) {
      wrapper.style.cssText = copy.style.cssText;
      wrapper.append(...Array.from(copy.childNodes));
    }
    const html = element === document.body ? wrapper.outerHTML : copy.outerHTML;
    if (html.length > 256 * 1024) return null;
    return { pick, html, css: "html,body{margin:0;padding:0}" };
  }, { point, capture });
  if (!result) throw new Error("Pick a smaller part.");
  if (!capture) return { pick: result.pick };
  const fragment = designLiveCaptureHtml({ html: result.html!, css: result.css!, name: "Captured page", url: page.url() });
  if (fragment.length > DESIGN_LIMITS.source) throw new Error("Capture too large.");
  return { pick: result.pick, fragment };
}

export class LiveBrowser {
  private active?: Session;
  private idle?: NodeJS.Timeout;
  private rest?: NodeJS.Timeout;
  private pausing?: Promise<void>;

  watching(owner: string, token: string) {
    return this.active?.owner === owner && this.active.token === token && this.active.watch;
  }

  private extend(current: Session) {
    clearTimeout(this.rest);
    clearTimeout(this.idle);
    // A lost viewer stops renewing the feed even if its close message never arrives.
    this.rest = setTimeout(() => {
      if (this.active === current) this.pausing = this.pause(current).catch(() => this.release(current.owner, current.token));
    }, 8000).unref();
    this.idle = setTimeout(() => { void this.release(current.owner, current.token); }, 30000).unref();
  }

  next(owner: string, session: string, signal: AbortSignal) {
    const current = this.active;
    if (current?.owner !== owner || current.token !== session || !current.feed) return Promise.reject(new DesignSourceConflict());
    if (current.watch) this.extend(current);
    return current.feed.next(signal);
  }

  private async pause(current: Session) {
    current.watch = false;
    current.network.pause();
    await current.feed?.pause();
    await current.lifecycle.send("Emulation.setScriptExecutionDisabled", { value: true });
  }

  async release(owner: string, token: string) {
    if (this.active?.owner === owner && this.active.token === token) await this.close();
  }

  async close() {
    clearTimeout(this.rest);
    clearTimeout(this.idle);
    const current = this.active;
    this.active = undefined;
    current?.feed?.reset();
    current?.stop.abort();
    await current?.page.context().close().catch(() => {});
  }

  async apply(browser: Browser, request: LiveRequest, signal: AbortSignal): Promise<DesignPreviewImage> {
    const { owner, input, viewport } = request;
    if (input.kind === "open") {
      await this.close();
      this.active = await start(browser, request, signal);
    }
    const current = this.active;
    if (!current || current.owner !== owner || (input.kind !== "open" && input.session !== current.token))
      throw new DesignSourceConflict();
    clearTimeout(this.rest);
    clearTimeout(this.idle);
    current.feed?.reset();
    await this.pausing;
    if (input.kind === "close" || input.kind === "next") throw new DesignSourceConflict();
    const abort = () => { if (this.active === current) void this.close(); };
    signal.addEventListener("abort", abort, { once: true });
    try {
      signal.throwIfAborted();
      const { page, lifecycle, network } = current;
      network.active = true;
      if (input.kind !== "open") await lifecycle.send("Emulation.setScriptExecutionDisabled", { value: false });
      const point = "x" in input ? input : input.kind === "capture" ? input.point : undefined;
      if (point && (point.x >= viewport.width || point.y >= viewport.height)) throw new DesignSourceConflict();
      let details: Partial<DesignPreviewImage> = {};
      switch (input.kind) {
        case "watch":
          if (!current.feed) throw new DesignSourceConflict();
          current.watch = input.enabled;
          break;
        case "click": await page.mouse.click(input.x, input.y); break;
        case "scroll":
          await page.mouse.move(input.x, input.y);
          await page.mouse.wheel(input.dx, input.dy);
          break;
        case "type": await page.keyboard.insertText(input.text); break;
        case "key":
          if (input.key.length === 1) await page.keyboard.insertText(input.key);
          else await page.keyboard.press(input.key);
          break;
        case "pick": case "capture": details = await pickElement(page, point, input.kind === "capture"); break;
      }
      await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
      const bytes = await page.screenshot({ type: "png", animations: current.feed ? "allow" : "disabled", timeout: 4000 });
      if (current.feed && input.kind !== "pick" && input.kind !== "capture" && !(input.kind === "watch" && !input.enabled)) {
        await current.feed.start();
        this.rest = setTimeout(() => {
          if (this.active === current) this.pausing = this.pause(current).catch(abort);
        }, 3000).unref();
      } else await this.pause(current);
      if (bytes.length * 4 > DESIGN_LIMITS.pngChars * 3) throw Error();
      signal.throwIfAborted();
      // Each command consumes its ticket. An old click cannot be replayed
      // against a newer document or a newly opened tab with the same URL.
      current.token = randomUUID();
      this.idle = setTimeout(abort, 30_000).unref();
      if (current.watch) this.extend(current);
      return { ...details, png: bytes.toString("base64"), revision: createHash("sha256").update(bytes).digest("hex"), session: current.token };
    } catch (error) { abort(); throw error; }
    finally { signal.removeEventListener("abort", abort); }
  }
}
