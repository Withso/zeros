import { createHash } from "node:crypto";
import { designCaptureSheetUrl, type DesignBatchCaptureRequest } from "@zeros/protocol/design-capture";
import { afterEach, expect, it, vi } from "vitest";
import { ChromiumPreview } from "../design-chromium";
import { decodePng } from "./png-fixture";

const signal = new AbortController().signal;
const launched = vi.hoisted(() => ({ browser: undefined as unknown }));
vi.mock("playwright-core", async load => {
  const actual = await load<typeof import("playwright-core")>();
  return { ...actual, chromium: { launch: (options: object) => launched.browser ?? actual.chromium.launch(options) } };
});
vi.mock("node:fs", async load => {
  const actual = await load<typeof import("node:fs")>();
  return { ...actual, existsSync: (path: string) => !!launched.browser || actual.existsSync(path) };
});

afterEach(() => { launched.browser = undefined; vi.useRealTimers(); });

const css = "body{margin:0;background:rgb(255,0,0)}";
const hash = createHash("sha256").update(css).digest("hex");
const document = (head: string, body = "") => `<!doctype html><html><head>${head}</head><body>${body}</body></html>`;
const batch = (items: DesignBatchCaptureRequest["items"], colorScheme: "light" | "dark" = "light"): DesignBatchCaptureRequest =>
  ({ version: 1, revision: "one", colorScheme, stylesheets: { [hash]: css }, items });

it("keeps the browser while a group is drawn and lets it go when nothing is", async () => {
  vi.useFakeTimers();
  const close = vi.fn(async () => {});
  let fail!: (error: Error) => void;
  launched.browser = { isConnected: () => true, version: () => "1", close,
    newContext: () => new Promise((_resolve, reject) => { fail = reject; }) };
  const host = new ChromiumPreview();
  const drawing = host.drawBatch(batch([{ id: "a", html: document(""), viewport: { width: 100, height: 100 }, maxDimension: 64 }]), signal);
  await vi.waitFor(() => expect(fail).toBeTruthy());
  // Another request ends meanwhile and arms the browser's idle time.
  await host.renderer(signal);
  await vi.advanceTimersByTimeAsync(45_000);
  expect(close).not.toHaveBeenCalled();
  fail(new Error("No page."));
  expect(await drawing).toEqual({ renderer: "cloud/chromium-1", items: [{ id: "a", error: "No page." }] });
  await vi.advanceTimersByTimeAsync(45_000);
  expect(close).toHaveBeenCalledTimes(1);
});

/** The color in the middle of a picture, transparent or not. */
const color = (bytes: Uint8Array) => {
  const { width, height, channels, pixels } = decodePng(bytes), at = ((height >> 1) * width + (width >> 1)) * channels;
  return [...pixels.subarray(at, at + channels), ...(channels === 3 ? [255] : [])];
};

it.runIf(process.env.ZEROS_TEST_DESIGN_CHROMIUM === "1")("draws each frame of a group at its own size, with its stylesheet, theme and transparency, and nothing from outside", async () => {
  const host = new ChromiumPreview();
  const link = `<link rel="stylesheet" href="${designCaptureSheetUrl(hash)}">`;
  const theme = "<style>body{background:rgb(0,0,255)}@media (prefers-color-scheme:dark){body{background:rgb(0,255,0)}}</style>";
  const frame = { viewport: { width: 640, height: 400 }, maxDimension: 128 };
  try {
    const { items, renderer } = await host.drawBatch(batch([
      { ...frame, id: "linked", html: document(link) },
      { ...frame, id: "theme", html: document(theme) },
      { ...frame, id: "clear", html: document("") },
      { ...frame, id: "width", html: document("<style>@media (min-width:700px){body{background:rgb(0,0,9)}}</style>"), viewport: { width: 700, height: 350 } },
      { ...frame, id: "closed", html: document(`<style>@import "https://example.com/a.css";body{background:rgb(1,2,3)}</style>`,
        `<img src="https://example.com/a.png"><script>document.body.style.background="rgb(9,9,9)"</script>`) },
    ]), signal);
    expect(renderer).toMatch(/^cloud\/chromium-[\d.]+$/);
    const pictures = new Map(items.map(item => [item.id, (item as { bytes: Uint8Array }).bytes]));
    expect(["linked", "width"].map(id => decodePng(pictures.get(id)!))).toMatchObject([{ width: 128, height: 80 }, { width: 128, height: 64 }]);
    expect(["linked", "theme", "clear", "width", "closed"].map(id => color(pictures.get(id)!)))
      .toEqual([[255, 0, 0, 255], [0, 0, 255, 255], [0, 0, 0, 0], [0, 0, 9, 255], [1, 2, 3, 255]]);
    const [dark] = (await host.drawBatch(batch([{ ...frame, id: "theme", html: document(theme) }], "dark"), signal)).items;
    expect(color((dark as { bytes: Uint8Array }).bytes)).toEqual([0, 255, 0, 255]);

    const single = await host.draw({ version: 1, revision: "one", html: document("<style>@media (min-width:1600px){body{background:rgb(5,6,7)}}</style>"),
      width: 1280, height: 720, layoutViewport: { width: 1600, height: 900 }, maxDimension: 1280, colorScheme: "light" }, signal);
    expect(decodePng(single.bytes)).toMatchObject({ width: 1280, height: 720 });
    expect(color(single.bytes)).toEqual([5, 6, 7, 255]);

    const stop = new AbortController();
    const stopped = host.drawBatch(batch([{ ...frame, id: "a", html: document(link) }]), stop.signal);
    stop.abort(new Error("stopped"));
    await expect(stopped).rejects.toThrow("stopped");
  } finally {
    await host.dispose();
  }
}, 30_000);

it.runIf(process.env.ZEROS_TEST_DESIGN_CHROMIUM === "1")("measures a frame's layers at its own size and scheme, with nothing from outside and no scripts", async () => {
  const host = new ChromiumPreview();
  const html = document("<style>body{margin:0}main{height:50px;animation:grow 1s infinite}@keyframes grow{to{height:90px}}@media(prefers-color-scheme:dark){main{height:70px}}</style>",
    '<main data-oid="root"></main><img data-oid="outside" src="https://example.com/a.png" style="display:none"><script>document.body.textContent = ""</script>');
  const input = { version: 1 as const, revision: "one", html, width: 3000, height: 200, colorScheme: "light" as const };
  try {
    expect(await host.measure({ ...input, styles: "root" }, signal)).toMatchObject({ layers: [["root", 0, 0, 3000, 50]], styles: { display: "block" } });
    expect((await host.measure({ ...input, colorScheme: "dark" }, signal)).layers).toEqual([["root", 0, 0, 3000, 70]]);
    const { picture } = await host.measure({ ...input, html: html.replace("main{", "main{background:rgb(1,2,3);width:200px;"), picture: { layer: "root", maxSize: 300 } }, signal);
    expect(picture).toMatchObject({ width: 300, height: 75, scale: 1.5 });
    expect(color(Buffer.from(picture!.data, "base64"))).toEqual([1, 2, 3, 255]);
    const { audit } = await host.measure({ ...input, html: html.replace("<main data-oid=\"root\">", "$&Text").replace("main{", "main{color:white;"), audit: true }, signal);
    expect(audit).toMatchObject([{ ruleId: "contrast", oid: "root", message: expect.stringContaining("1.00:1") }]);
  } finally { await host.dispose(); }
});
