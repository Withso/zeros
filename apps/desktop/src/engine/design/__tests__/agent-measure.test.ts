import { designFrameLayers, designFrameLookRows } from "@zeros/design-runtime/agent-look";
import { designMeasuredBoxes, type DesignMeasurement } from "@zeros/design-runtime/agent-measure";
import { formatDesignLook } from "@zeros/design-runtime/agent-tools";
import { afterEach, expect, it, vi } from "vitest";
import { measureDesignFrame } from "../capture-client";
import { startDesignCaptureService, type DesignCaptureService, type DesignMeasureHost } from "../capture-service";
import { expandDesignComponentsHtml } from "../components";
import { healDesignOids } from "../node-identities";
import { designTestBrowser } from "./design-test-browser";

const { measure: inBrowser, colors } = designTestBrowser();
const services: DesignCaptureService[] = [];
afterEach(async () => { await Promise.all(services.splice(0).map(service => service.stop())); });

const start = async (measure?: DesignMeasureHost) => {
  const service = await startDesignCaptureService(async () => { throw new Error("No picture."); }, undefined, undefined, undefined, measure);
  services.push(service);
  return service;
};
const page = (body: string, css = "") => `<!doctype html><html><head><style>*{margin:0;box-sizing:border-box;font:16px/20px monospace}${css}</style></head><body>${body}</body></html>`;
const measure = async (html: string, more: Partial<Parameters<typeof measureDesignFrame>[0]> = {}) =>
  (await measureDesignFrame({ revision: "one", html, width: 400, height: 300, ...more }, undefined, await start(inBrowser)))!;

it("puts the real size of every layer on its line, also for placed components and layers without an id", async () => {
  const button = '<!doctype html><html><head></head><body><button data-oid="send" style="display:block;width:90px;height:30px"><b data-oid="label">Go</b></button></body></html>';
  const source = page(`<main data-oid="root" data-name="Page">
<zd-button data-oid="send"></zd-button>
<p style="height:40px">One</p><p data-oid="row" style="height:20px">Two</p><p data-oid="row" style="height:24px">Three</p>
<div data-oid="group" style="display:contents"><i data-oid="inside" style="display:block;height:10px"></i></div>
<div data-oid="off" style="display:none"><div data-oid="deep" style="display:contents"><i data-oid="deeper">Off</i></div></div>
<p data-oid="unseen" style="visibility:hidden">Unseen</p>
<details data-oid="more"><summary data-oid="head" style="height:20px">More</summary><p data-oid="folded">Folded</p></details>
</main>`);
  const registry = new Map([["button", "ui/button.html"]]);
  const html = await expandDesignComponentsHtml("/work", healDesignOids(source).html, { "ui/button.html": button }, "home.html", { registry });
  expect(html.match(/data-oid="send"/g)).toHaveLength(2);
  const layers = designFrameLayers(source);
  const rows = designFrameLookRows(layers, { depth: 3, boxes: designMeasuredBoxes(await measure(html)), components: registry })!;
  expect(formatDesignLook("home.html", rows).replace(/#o-\w+/, "#derived").split("\n")).toEqual([
    "home.html",
    ' #root main 0,0 400x164 name="Page" L1',
    "  #send zd-button 0,0 90x30 component=ui/button.html L2",
    '  #derived p 0,30 400x40 "One" L3',
    '  #row p 0,70 400x20 "Two" L3',
    '  #row~2 p 0,90 400x24 "Three" L3',
    "  #group div L4",
    "   #inside i 0,114 400x10 L4",
    "  #off div hidden L5",
    "   #deep div hidden +1 L5",
    '  #unseen p "Unseen" hidden L6',
    '  #more details 0,144 400x20 L7',
    '   #head summary 0,144 400x20 "More" L7',
    '   #folded p "Folded" hidden L7',
  ]);
});

it("lays a frame out at the asked width and scheme, with its own scripts off", async () => {
  const html = page('<main data-oid="root" style="height:50px"><p data-oid="dark" class="dark">Dark</p></main><script>document.body.textContent = ""</script>',
    ".dark{display:none}@media(prefers-color-scheme:dark){.dark{display:block}}@media(max-width:390px){main{width:100px}}");
  expect((await measure(html)).layers).toEqual([["root", 0, 0, 400, 50]]);
  expect((await measure(html, { width: 390, colorScheme: "dark" })).layers).toEqual([["root", 0, 0, 100, 50], ["dark", 0, 0, 100, 20]]);
});

it("tells the computed styles that say something, for one layer", async () => {
  const html = page('<main data-oid="root" class="card"><p data-oid="text">Text</p></main>', ".card{display:flex;gap:8px;padding:4px 8px;color:teal;border:1px solid navy}");
  expect((await measure(html)).styles).toBeUndefined();
  const { styles } = await measure(html, { styles: "root" });
  expect(styles).toMatchObject({ display: "flex", gap: "8px", padding: "4px 8px", color: expect.stringContaining("0, 128, 128"), "font-size": "16px", "border-top": expect.stringMatching(/^1px solid .*0, 0, 128/) });
  for (const plain of ["position", "margin", "min-height", "opacity", "flex-direction", "background-color", "box-shadow"]) expect(styles).not.toHaveProperty(plain);
  // An item of a flex box has other plain values.
  expect((await measure(html, { styles: "text" })).styles).not.toHaveProperty("min-height");
  expect((await measure(html, { styles: "gone" })).styles).toBeUndefined();
});

it("pictures a frame on white, and a layer at twice its size with only what can be seen of it", async () => {
  const html = page(`<div data-oid="card"></div><div data-oid="low"></div><div data-oid="edge"></div><p data-oid="empty"></p><p data-oid="off" hidden>Off</p>`, `
    div{position:absolute}
    [data-oid=card]{left:100px;top:50px;width:40px;height:20px;background:linear-gradient(90deg,red 50%,blue 50%)}
    [data-oid=low]{left:0;top:700px;width:10px;height:10px;background:lime}
    [data-oid=edge]{left:380px;top:280px;width:50px;height:50px;background:blue}`);
  const red = [255, 0, 0, 255], blue = [0, 0, 255, 255], white = [255, 255, 255, 255];
  const picture = async (picture: { layer?: string; maxSize: number }, more = {}) => (await measure(html, { picture, ...more })).picture;

  const small = (await picture({ maxSize: 1280 }))!;
  expect(small).toMatchObject({ width: 800, height: 600, scale: 2 });
  expect(await colors(small.data, [[0, 0], [210, 110], [270, 110], [290, 110]])).toEqual([white, red, blue, white]);
  const large = (await picture({ maxSize: 1000 }, { width: 2000, height: 1000 }))!;
  expect(large).toMatchObject({ width: 1000, height: 500, scale: 0.5 });
  expect(await colors(large.data, [[55, 30], [65, 30]])).toEqual([red, blue]);
  expect(await picture({ maxSize: 1280 }, { width: 700 })).toMatchObject({ width: 700, height: 300, scale: 1 });

  const card = (await picture({ layer: "card", maxSize: 1280 }))!;
  expect(card).toMatchObject({ width: 80, height: 40, scale: 2 });
  expect(await colors(card.data, [[1, 1], [78, 38]])).toEqual([red, blue]);
  expect(await picture({ layer: "card", maxSize: 64 })).toMatchObject({ width: 64, height: 32 });
  expect(await picture({ layer: "edge", maxSize: 1280 })).toMatchObject({ width: 40, height: 40 });
  expect(await picture({ layer: "low", maxSize: 1280 }, { height: 800 })).toMatchObject({ width: 20, height: 20 });
  for (const layer of ["low", "empty", "off", "gone"]) expect(await picture({ layer, maxSize: 1280 })).toBeUndefined();
});

it("gives the canvas's own warnings, from the same load as the sizes and the picture", async () => {
  const html = page('<main data-oid="root" style="height:30px;padding-left:7px"><p data-oid="faint">Faint</p><p data-oid="tall" style="height:60px">Tall</p></main>', "[data-oid=faint]{color:gainsboro}");
  const { layers, picture, audit } = await measure(html, { picture: { layer: "faint", maxSize: 1280 }, audit: true });
  expect(layers).toHaveLength(3);
  expect(picture).toMatchObject({ height: 40 });
  expect(audit!.map(({ oid, ruleId }) => `${oid} ${ruleId}`).sort()).toEqual(["::zeros-document-body overflow", "faint contrast", "root overflow", "root spacing-scale"]);
  expect((await measure(html)).audit).toBeUndefined();
});

it("makes a picture smaller until its file fits", async () => {
  const noise = `<svg data-oid="noise" width="1200" height="1200"><filter id="n"><feTurbulence baseFrequency="0.9"/></filter><rect width="1200" height="1200" filter="url(#n)"/></svg>`;
  const { picture } = await measure(page(noise), { width: 1200, height: 1200, picture: { maxSize: 2048 } });
  expect(picture!.scale).toBeLessThan(1);
  expect(picture!.width).toBe(Math.round(1200 * picture!.scale));
  expect(Buffer.from(picture!.data, "base64").byteLength).toBeGreaterThan(200 * 1024);
});

it("measures a large frame in one answer", async () => {
  const { layers } = await measure(page(Array.from({ length: 5_000 }, (_, index) => `<p data-oid="row-${index}">Row</p>`).join("")));
  expect(layers).toHaveLength(5_000);
  expect(layers.at(-1)).toEqual(["row-4999", 0, 4_999 * 20, 400, 20]);
});

it("takes the browser's one place, gives it back after a failure and has none without a host", async () => {
  const input = { revision: "one", html: "<p></p>", width: 10, height: 10 };
  let finish!: (value: DesignMeasurement) => void;
  const host = vi.fn<DesignMeasureHost>(() => new Promise(resolve => { finish = resolve; }));
  const service = await start(host);
  const first = measureDesignFrame(input, undefined, service);
  await vi.waitFor(() => expect(host).toHaveBeenCalledTimes(1));
  const second = measureDesignFrame({ ...input, revision: "two" }, undefined, service);
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(host).toHaveBeenCalledTimes(1);
  finish({ layers: [["a"]] });
  expect(await first).toEqual({ layers: [["a"]] });
  await vi.waitFor(() => expect(host).toHaveBeenCalledTimes(2), 3_000);
  finish({ layers: [["b"]] });
  expect(await second).toEqual({ layers: [["b"]] });

  host.mockRejectedValueOnce(new Error("Gone."));
  await expect(measureDesignFrame(input, undefined, service)).rejects.toThrow("This frame could not be measured.");
  host.mockResolvedValueOnce({ layers: [] });
  expect(await measureDesignFrame(input, undefined, service)).toEqual({ layers: [] });

  await expect(measureDesignFrame(input, undefined, await start())).rejects.toThrow("This frame could not be measured.");
  expect(await measureDesignFrame(input, undefined, null)).toBeNull();
});

it("stops the page's work when the agent's call ends", async () => {
  const stopped = vi.fn();
  const host = vi.fn<DesignMeasureHost>((_input, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => { stopped(); reject(signal.reason); }, { once: true });
  }));
  const call = new AbortController();
  const measuring = measureDesignFrame({ revision: "one", html: "<p></p>", width: 10, height: 10 }, call.signal, await start(host));
  await vi.waitFor(() => expect(host).toHaveBeenCalled());
  call.abort(new Error("Turn ended."));
  await expect(measuring).rejects.toThrow("Turn ended.");
  await vi.waitFor(() => expect(stopped).toHaveBeenCalled());
});
