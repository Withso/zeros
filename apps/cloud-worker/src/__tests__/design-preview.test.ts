import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DesignReplySchema, DesignRequestSchema } from "@zeros/protocol/cloud-design";
import { ChromiumPreview } from "../design-chromium";
import { DesignPreviews, designPreviewUnderPressure } from "../design-preview";
import { FileService } from "../workspace/files";
import { WorkspaceScope } from "../workspace/scope";

const workspaceId = randomUUID(), repository = "org/web";
const params = { workspaceId, repository };
const base = { type: "WORKSPACE_REQUEST", id: randomUUID() } as const;
const catalog = { ...base, op: "design.preview.catalog", params } as const;
const png = Buffer.from("89504e470d0a1a0a", "hex");
const capture = vi.fn(async (_html: string, _viewport: { width: number; height: number }, _signal: AbortSignal, _maxDimension?: number) => png);
let root: string, directory: string, files: FileService, previews: DesignPreviews;
const live = () => true;
const signal = new AbortController().signal;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "design-preview-"));
  execFileSync("git", ["init", "-q", root]);
  files = new FileService(new WorkspaceScope({ id: workspaceId, organizationId: randomUUID(), checkoutPath: root,
    repository, branch: "branch", baseBranch: "main" }));
  directory = join(root, "nested/Design");
  await mkdir(join(directory, "meta"), { recursive: true });
  await mkdir(join(directory, "pages"));
  await writeFile(join(directory, "meta/design.toml"), 'format = "zeros-design"\nversion = 3\nid = "design_demo"\ncanvas = "canvas.json"\n');
  await writeFile(join(directory, "meta/canvas.json"), JSON.stringify({
    version: 2, styles: [{ id: "app", kind: "tailwind", path: "theme.css" }],
    pages: [{ id: "home", title: "Home", folder: "pages", frames: ["a", "card"] }],
    frames: {
      a: { source: "pages/main.html", kind: "html", x: 0, y: 0, width: 240, height: 180, title: "Main" },
      card: { source: "pages/card.html", kind: "html", component: "card", x: 0, y: 0, width: 200, height: 120, title: "Card" },
    },
  }));
  await writeFile(join(directory, "pages/main.html"), '<link rel="stylesheet" href="../tokens.css"><zd-card></zd-card><script>danger()</script>');
  await writeFile(join(directory, "pages/card.html"), '<!doctype html><html><body><div class="flex">Private content</div></body></html>');
  await writeFile(join(directory, "tokens.css"), "body{color:tomato}");
  await writeFile(join(root, "theme.css"), '@import "tailwindcss";:root{--brand:orange}');
  capture.mockClear();
  previews = new DesignPreviews({ capture, dispose: async () => {} });
});
afterEach(async () => {
  await previews.dispose();
  await rm(root, { recursive: true, force: true });
});

async function renderRequest() {
  const result = await previews.run(files, catalog, live, signal);
  if (!("directories" in result)) throw new Error("Missing catalog");
  expect(result.directories).toHaveLength(1);
  expect(JSON.stringify(result)).not.toMatch(/\.html|Private content|theme.css/);
  const { directory, directoryId, revision } = result.directories[0]!;
  expect(directory).toBe("nested/Design");
  return { ...base, op: "design.preview.render", params: { ...params, directory, directoryId, revision, frameId: "a" } } as const;
}

it("discovers registered scenes, expands dependencies in the VM and only reuses an unchanged frame", async () => {
  const request = await renderRequest();
  expect(capture).not.toHaveBeenCalled();
  const result = await previews.run(files, request, live, signal);
  expect(Object.keys(result).sort()).toEqual(["png", "revision"]);
  const [html, viewport] = capture.mock.calls[0]!;
  expect(viewport).toEqual({ width: 240, height: 180 });
  expect(html).toContain("Private content");
  expect(html).toContain("tomato");
  expect(html).toContain("orange");
  expect(html).toContain(".flex");
  expect(html).not.toContain("danger()");
  expect(await previews.run(files, request, live, signal)).toEqual(result);
  if (!("png" in result)) throw new Error("Missing image");
  const refresh = { ...request, params: { ...request.params, knownRevision: result.revision } };
  expect(await previews.run(files, refresh, live, signal)).toEqual({ unchanged: true, revision: result.revision });
  expect(capture).toHaveBeenCalledTimes(1);
  await writeFile(join(directory, "tokens.css"), "body{color:seagreen}");
  expect(await previews.run(files, refresh, live, signal)).not.toEqual(result);
  expect(capture).toHaveBeenCalledTimes(2);
});

it("rejects stale registrations, aliases, missing frames and cancelled requests before capturing", async () => {
  const request = await renderRequest();
  for (const changes of [{ directoryId: "design_other" }, { revision: "0".repeat(64) }, { frameId: "missing" }]) {
    await expect(previews.run(files, { ...request, params: { ...request.params, ...changes } }, live, signal)).rejects.toThrow();
  }
  await expect(previews.run(files, request, live, AbortSignal.abort())).rejects.toThrow();
  const path = join(directory, "pages/main.html");
  await rm(path);
  await symlink("card.html", path);
  await expect(previews.run(files, request, live, signal)).rejects.toThrow();
  expect(capture).not.toHaveBeenCalled();
});

it("aborts a running capture and discards queued work at teardown", async () => {
  const request = await renderRequest();
  capture.mockImplementationOnce((_html, _viewport, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error("Cancelled")), { once: true });
  }));
  const first = previews.run(files, request, live, signal);
  const queued = previews.run(files, request, live, signal);
  const results = Promise.allSettled([first, queued]);
  await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(1));
  await previews.dispose();
  expect((await results).map(result => result.status)).toEqual(["rejected", "rejected"]);
  expect(capture).toHaveBeenCalledTimes(1);
});

it.runIf(process.env.ZEROS_TEST_DESIGN_CHROMIUM === "1")("renders a bounded PNG with the installed sandboxed browser", async () => {
  previews = new DesignPreviews(new ChromiumPreview());
  const result = await previews.run(files, await renderRequest(), live, signal);
  DesignReplySchema.parse({ type: "WORKSPACE_RESPONSE", requestId: base.id, result });
  if (!("png" in result)) throw new Error("Missing image");
  const bytes = Buffer.from(result.png, "base64");
  expect(bytes.subarray(0, 8)).toEqual(png);
  expect([bytes.readUInt32BE(16), bytes.readUInt32BE(20)]).toEqual([240, 180]);
  const a = await renderRequest();
  const mini = await previews.run(files, { ...a, params: { ...a.params, maxDimension: 64 } }, live, signal);
  if (!("png" in mini)) throw new Error("Missing miniature");
  const thumbnail = Buffer.from(mini.png, "base64");
  expect([thumbnail.readUInt32BE(16), thumbnail.readUInt32BE(20)]).toEqual([64, 48]);
  bytes.writeUInt32BE(100_000, 16);
  expect(DesignReplySchema.safeParse({ type: "WORKSPACE_RESPONSE", requestId: base.id,
    result: { ...result, png: bytes.toString("base64") } }).success).toBe(false);
}, 20_000);

it("reuses a revisited frame only while every VM input still matches", async () => {
  const a = await renderRequest();
  const b = { ...a, params: { ...a.params, frameId: "card" } };
  const first = await previews.run(files, a, live, signal);
  await previews.run(files, b, live, signal);
  expect(await previews.run(files, a, live, signal)).toEqual(first);
  expect(capture).toHaveBeenCalledTimes(2);
  await writeFile(join(directory, "pages/card.html"), '<!doctype html><html><body>Changed</body></html>');
  await previews.run(files, a, live, signal);
  expect(capture.mock.calls.at(-1)![0]).toContain("Changed");
  await writeFile(join(root, "theme.css"), "body{background:yellow}");
  await previews.run(files, a, live, signal);
  expect(capture.mock.calls.at(-1)![0]).toContain("yellow");
  await rm(join(directory, "pages/main.html"));
  await expect(previews.run(files, a, live, signal)).rejects.toThrow();
  expect(capture).toHaveBeenCalledTimes(4);
});

it("rechecks absent dependencies and never reuses a frame after replacement with a link", async () => {
  const a = await renderRequest();
  const css = join(directory, "tokens.css");
  await rm(css);
  await previews.run(files, a, live, signal);
  await writeFile(css, "body{color:magenta}");
  await previews.run(files, a, live, signal);
  expect(capture.mock.calls.at(-1)![0]).toContain("magenta");
  await rm(css);
  await symlink(join(root, "theme.css"), css);
  await previews.run(files, a, live, signal);
  expect(capture.mock.calls.at(-1)![0]).not.toContain("magenta");
  expect(capture).toHaveBeenCalledTimes(3);
});

it("negotiates canvas geometry and keeps preview sizes independent", async () => {
  const legacy = await previews.run(files, catalog, live, signal);
  const result = await previews.run(files, { ...catalog, params: { ...params, canvas: true } }, live, signal);
  if (!("directories" in result && "directories" in legacy)) throw new Error("Missing catalog");
  const first = result.directories[0]!.pages[0]!.frames[0]!;
  expect(first.placement).toEqual({ x: 0, y: 0, z: 0 });
  expect(legacy.directories[0]!.pages[0]!.frames[0]).not.toHaveProperty("placement");
  DesignReplySchema.parse({ type: "WORKSPACE_RESPONSE", requestId: base.id, result });
  const request = await renderRequest();
  const detail = await previews.run(files, request, live, signal);
  if (!("png" in detail)) throw new Error("Missing image");
  const small = { ...request, params: { ...request.params, maxDimension: 128 as const, knownRevision: detail.revision } };
  const image = await previews.run(files, small, live, signal);
  expect(image).toHaveProperty("png");
  expect(capture.mock.calls.at(-1)?.[3]).toBe(128);
  await previews.run(files, request, live, signal);
  expect(capture).toHaveBeenCalledTimes(2);
});

async function sheetRequest() {
  const { directory, directoryId, revision } = (await renderRequest()).params;
  return { ...base, op: "design.preview.sheet" as const, params: { ...params, directory, directoryId, revision,
    maxDimension: 64 as const, items: [{ frameId: "a" }, { frameId: "card" }] } };
}

it("bounds sheets and forbids duplicate ids or oversized tiers", async () => {
  const sheet = await sheetRequest();
  expect(DesignRequestSchema.safeParse(sheet).success).toBe(true);
  for (const change of [{ maxDimension: 1280 }, { items: [] }, { items: [sheet.params.items[0], sheet.params.items[0]] },
    { items: Array.from({ length: 25 }, (_, n) => ({ frameId: "f" + n })) }]) {
    expect(DesignRequestSchema.safeParse({ ...sheet, params: { ...sheet.params, ...change } }).success).toBe(false);
  }
});

it.runIf(process.env.ZEROS_TEST_DESIGN_CHROMIUM === "1")("captures two real cells and rechecks dependencies before reusing either", async () => {
  previews = new DesignPreviews(new ChromiumPreview());
  const sheet = await sheetRequest();
  const first = await previews.run(files, sheet, live, signal);
  if (!("tiles" in first) || !first.sheet) throw new Error("Missing sheet");
  DesignReplySchema.parse({ type: "WORKSPACE_RESPONSE", requestId: base.id, result: first });
  expect(first.tiles).toMatchObject([
    { frameId: "a", crop: { x: 0, y: 0, width: 64, height: 48 } },
    { frameId: "card", crop: { x: 64, y: 0, width: 64, height: 38 } },
  ]);
  const bytes = Buffer.from(first.sheet, "base64");
  expect([bytes.readUInt32BE(16), bytes.readUInt32BE(20)]).toEqual([128, 48]);
  const items = first.tiles.map(({ frameId, revision }) => ({ frameId, knownRevision: revision }));
  const refresh = { ...sheet, params: { ...sheet.params, items } };
  const warm = await previews.run(files, refresh, live, signal);
  expect(warm).not.toHaveProperty("sheet");
  await writeFile(join(directory, "tokens.css"), "body{background:hotpink}");
  const changed = await previews.run(files, refresh, live, signal);
  if (!("tiles" in changed)) throw new Error("Missing tiles");
  expect(changed.tiles[0]!.revision).not.toBe(first.tiles[0]!.revision);
  expect(changed.tiles[1]!).not.toHaveProperty("crop");
  expect(changed.tiles[1]!.revision).toBe(first.tiles[1]!.revision);
  await expect(previews.run(files, { ...sheet, params: { ...sheet.params, revision: "0".repeat(64) } }, live, signal)).rejects.toThrow();
}, 30_000);

it("reuses a complete sheet only after verifying every source, including shared inputs", async () => {
  const captureSheet = vi.fn().mockResolvedValue(png);
  previews = new DesignPreviews({ capture, captureSheet, dispose: async () => {} });
  const sheet = await sheetRequest();
  const first = await previews.run(files, sheet, live, signal);
  expect(await previews.run(files, sheet, live, signal)).toEqual(first);
  await previews.run(files, { ...sheet, params: { ...sheet.params, items: [...sheet.params.items].reverse() } }, live, signal);
  expect(captureSheet).toHaveBeenCalledOnce();
  await writeFile(join(directory, "pages/card.html"), "<html><body>updated</body></html>");
  await previews.run(files, sheet, live, signal);
  expect(captureSheet).toHaveBeenCalledTimes(2);
  await writeFile(join(root, "theme.css"), "body{color:green}");
  await previews.run(files, sheet, live, signal);
  expect(captureSheet).toHaveBeenCalledTimes(3);
});

it("keeps valid neighbours when a sheet includes a missing source", async () => {
  const captureSheet = vi.fn().mockResolvedValue(png);
  previews = new DesignPreviews({ capture, captureSheet, dispose: async () => {} });
  const sheet = await sheetRequest();
  await rm(join(directory, "pages/main.html"));
  const result = await previews.run(files, sheet, live, signal);
  expect(result).toMatchObject({ tiles: [{ frameId: "card" }] });
  expect(captureSheet).toHaveBeenCalledOnce();
});

it("returns a valid prefix when a combined PNG cannot fit the socket", async () => {
  const captureSheet = vi.fn().mockResolvedValueOnce(Buffer.alloc(1_500_000)).mockResolvedValueOnce(png);
  previews = new DesignPreviews({ capture, captureSheet, dispose: async () => {} });
  const result = await previews.run(files, await sheetRequest(), live, signal);
  expect(result).toMatchObject({ processed: 1, tiles: [{ frameId: "a" }], sheet: png.toString("base64") });
  expect(captureSheet).toHaveBeenCalledTimes(2);
});

it("prepares the next small sheet during capture without opening a second capture", async () => {
  let release!: () => void;
  const captureSheet = vi.fn().mockImplementationOnce(() => new Promise<Buffer>(resolve => {
    release = () => resolve(png);
  })).mockResolvedValue(png);
  previews = new DesignPreviews({ capture, captureSheet, dispose: async () => {} }, () => false);
  const request = await sheetRequest();
  const first = previews.run(files, request, live, signal);
  await vi.waitFor(() => expect(captureSheet).toHaveBeenCalledOnce());
  const read = vi.spyOn(files, "readDesignText");
  const next = previews.run(files, { ...request, params: { ...request.params, maxDimension: 32 } }, live, signal);
  try {
    await vi.waitFor(() => expect(read).toHaveBeenCalled());
    expect(captureSheet).toHaveBeenCalledOnce();
  } finally {
    release();
    await Promise.all([first, next]);
  }
  expect(captureSheet).toHaveBeenCalledTimes(2);
});

it("rechecks unchanged neighbours without preparing their HTML after an edit or regrouping", async () => {
  const runtime = await import("@zeros/design-runtime/snapshot-runtime");
  const prepare = vi.spyOn(runtime, "createSnapshotRuntime");
  const captureSheet = vi.fn().mockResolvedValue(png);
  previews = new DesignPreviews({ capture, captureSheet, dispose: async () => {} });
  try {
    const request = await sheetRequest();
    const result = await previews.run(files, request, live, signal);
    if (!("tiles" in result)) throw new Error("Missing sheet");
    const items = result.tiles.map(tile => ({ frameId: tile.frameId, knownRevision: tile.revision }));
    prepare.mockClear();
    await writeFile(join(directory, "tokens.css"), "body{color:green}");
    const changed = await previews.run(files, { ...request, params: { ...request.params, items } }, live, signal);
    if (!("tiles" in changed)) throw new Error("Missing changed sheet");
    expect(changed.tiles.filter(tile => tile.crop).map(tile => tile.frameId)).toEqual(["a"]);
    expect(prepare).toHaveBeenCalledOnce();
    prepare.mockClear();
    await previews.run(files, { ...request, params: { ...request.params, items: items.slice(1) } }, live, signal);
    expect(prepare).not.toHaveBeenCalled();
    await writeFile(join(root, "theme.css"), "body{color:orange}");
    await previews.run(files, { ...request, params: { ...request.params, items: items.slice(1) } }, live, signal);
    expect(prepare).toHaveBeenCalledOnce();
  } finally { prepare.mockRestore(); }
});

it("keeps preparation serial when the worker is under memory pressure", async () => {
  let release!: () => void;
  const captureSheet = vi.fn().mockImplementationOnce(() => new Promise<Buffer>(resolve => {
    release = () => resolve(png);
  })).mockResolvedValue(png);
  previews = new DesignPreviews({ capture, captureSheet, dispose: async () => {} }, () => true);
  const request = await sheetRequest();
  const first = previews.run(files, request, live, signal);
  await vi.waitFor(() => expect(captureSheet).toHaveBeenCalledOnce());
  const read = vi.spyOn(files, "readDesignText");
  const next = previews.run(files, { ...request, params: { ...request.params, maxDimension: 32 } }, live, signal);
  try {
    await new Promise(resolve => setImmediate(resolve));
    expect(read).not.toHaveBeenCalled();
  } finally {
    release();
    await Promise.all([first, next]);
  }
  expect(captureSheet).toHaveBeenCalledTimes(2);
});

it("isolates an unreadable dependency during cell verification from healthy neighbours", async () => {
  const captureSheet = vi.fn().mockResolvedValue(png);
  previews = new DesignPreviews({ capture, captureSheet, dispose: async () => {} });
  const request = await sheetRequest();
  const result = await previews.run(files, request, live, signal);
  if (!("tiles" in result)) throw new Error("Missing sheet");
  const items = result.tiles.map(tile => ({ frameId: tile.frameId, knownRevision: tile.revision }));
  await writeFile(join(directory, "tokens.css"), Buffer.alloc(25 * 1024 * 1024));
  const checked = await previews.run(files, { ...request, params: { ...request.params, items } }, live, signal);
  expect(checked).toEqual({ tiles: [{ frameId: "card", revision: result.tiles[1]!.revision }], processed: 2 });
  expect(captureSheet).toHaveBeenCalledOnce();
});

it("allows the ordinary working set to overlap but respects low VM headroom", () => {
  const MiB = 1024 * 1024;
  expect(designPreviewUnderPressure(600 * MiB, 3000 * MiB)).toBe(false);
  expect(designPreviewUnderPressure(300 * MiB, 900 * MiB)).toBe(true);
  expect(designPreviewUnderPressure(800 * MiB, 3000 * MiB)).toBe(true);
});

it("overlaps initial browser startup with the first placed catalog only, never refresh or memory pressure", async () => {
  const warm = vi.fn();
  const host = { capture, warm, captureSheet: vi.fn(), dispose: async () => {} };
  const placed = { ...catalog, params: { ...params, canvas: true, sheets: true } } as const;
  previews = new DesignPreviews(host, () => false);
  await previews.run(files, catalog, live, signal);
  expect(warm).not.toHaveBeenCalled();
  await previews.run(files, placed, live, signal);
  expect(warm).toHaveBeenCalledOnce();
  await previews.run(files, placed, live, signal);
  expect(warm).toHaveBeenCalledOnce();
  await previews.dispose();
  previews = new DesignPreviews(host, () => true);
  await previews.run(files, placed, live, signal);
  expect(warm).toHaveBeenCalledOnce();
  expect(capture).not.toHaveBeenCalled();
});

it.runIf(process.env.ZEROS_TEST_DESIGN_CHROMIUM)("measures authored nested boxes and computed styles in the sandbox without executing authored scripts", async () => {
  const request = await renderRequest();
  await writeFile(join(directory, "pages/main.html"), '<style>body{margin:0}p{margin:0;font-size:22px}</style><main><p data-oid="heading">Title</p></main><script>document.body.remove()</script>');
  await previews.dispose();
  previews = new DesignPreviews(new ChromiumPreview());
  const info = await previews.inspect(files, request.params, live, signal);
  expect(info.boxes.find(item => item.id === "heading")).toMatchObject({
    x: 0, y: 0, width: 240, computed: { "font-size": "22px" },
  });
  expect(info.boxes).toHaveLength(2);
});

it("exposes declared component controls and changes only the requested instance", async () => {
  const { DesignLayerStore } = await import("@zeros/design-runtime/layer-document");
  const { designFiles } = await import("../design");
  const store = new DesignLayerStore();
  const request = await renderRequest();
  const target = { ...request.params, layout: true } as const;
  const source = '<template data-zd-options><zd-option name="label" type="text" default="Card"></zd-option></template><div>{{ label }}</div>';
  await writeFile(join(directory, "pages/card.html"), source);
  const host = designFiles({ files }, live);
  const inspect = (optionsOnly: boolean) => previews.inspect(files, target, live, signal, optionsOnly);
  const doc = await store.layers(host, { ...base, op: "design.layers.read", params: target }, live, inspect);
  const card = doc.layers[0]!;
  expect(card.options).toEqual([{ name: "label", value: "Card", fallback: "Card", overridden: false }]);
  const apply = (options: Record<string, string>) => store.layers(host, { ...base, op: "design.layers.apply",
    params: { ...target, nodeId: card.id, expectedRevision: doc.revision, patch: { options } } }, live, inspect);
  await expect(apply({ hidden: "true" })).rejects.toThrow();
  const result = await apply({ label: "Changed" });
  expect(result.layers[0]?.options?.[0]?.value).toBe("Changed");
  expect(await files.readDesignText("nested/Design/pages/card.html")).toBe(source);
});

it("holds a Design write while the checkout has an unmerged entry", async () => {
  const file = "nested/Design/pages/main.html";
  const original = await files.readDesignText(file);
  const hash = execFileSync("git", ["hash-object", "-w", file], { cwd: root, encoding: "utf8" }).trim();
  execFileSync("git", ["update-index", "--index-info"], { cwd: root, input: "100644 " + hash + " 2\t" + file + "\n" });
  expect(await files.replaceDesignText(file, original, "replacement", live)).toBe(false);
  const conflicted = await previews.run(files, { ...catalog, params: { ...params, canvas: true, tools: true } }, live, signal);
  expect(conflicted).toMatchObject({ conflicts: [file] });
  expect(await files.readDesignText(file)).toBe(original);
  execFileSync("git", ["add", file], { cwd: root });
  expect(await files.replaceDesignText(file, original, "replacement", live)).toBe(true);
});

it.runIf(process.env.ZEROS_TEST_DESIGN_CHROMIUM)("shares style records for hundreds of distinct bar heights without losing later controls", async () => {
  const request = await renderRequest();
  const source = Array.from({ length: 320 }, (_, i) =>
    '<div data-oid="item-' + i + '" style="height:' + (i + 1) + 'px"></div>').join("");
  await writeFile(join(directory, "pages/main.html"), source);
  await previews.dispose();
  previews = new DesignPreviews(new ChromiumPreview());
  const result = await previews.inspect(files, { ...request.params, tools: 2 }, live, signal);
  expect(result.boxes).toHaveLength(320);
  expect(result.boxes.filter(box => box.styleIndex !== undefined)).toHaveLength(320);
  const last = result.boxes.at(-1)!;
  const styles = { ...result.styleTable![last.styleBase!], ...result.styleTable![last.styleIndex!] };
  expect(styles).toMatchObject({ height: "320px", display: "block" });
  expect(Buffer.byteLength(JSON.stringify(result.styleTable))).toBeLessThan(100 * 1024);
});

it("projects live cards only to capable desktops and captures on explicit request inside the VM", async () => {
  const path = join(directory, "meta/canvas.json");
  const canvas = JSON.parse(await readFile(path, "utf8"));
  const url = "http://localhost:5173/demo";
  canvas.pages[0].items = [{ kind: "live", id: "site", x: 12, y: 14, width: 640, height: 480, url }];
  await writeFile(path, JSON.stringify(canvas));
  const fetchPage = vi.fn(async () => new Response("<main>Preview</main>", { headers: { "Content-Type": "text/html" } }));
  vi.stubGlobal("fetch", fetchPage);
  try {
    const old = await previews.run(files, catalog, live, signal);
    expect(JSON.stringify(old)).not.toContain("localhost");
    const result = await previews.run(files, { ...catalog, params: { ...params, canvas: true, board: true } }, live, signal);
    if (!("directories" in result)) throw Error();
    expect(result.board).toBe(true);
    expect(result.directories[0]?.pages[0]?.items?.[0]?.kind).toBe("live");
    expect(fetchPage).not.toHaveBeenCalled();
    const { directory: folder, directoryId, revision } = result.directories[0]!;
    const input = { ...params, directory: folder, directoryId, revision, pageId: "home", itemId: "site", url };
    const request = { ...base, op: "design.preview.live", params: input } as const;
    await expect(previews.run(files, { ...request, params: { ...input, url: "http://localhost:9999" } }, live, signal)).rejects.toThrow();
    expect(fetchPage).not.toHaveBeenCalled();
    await previews.run(files, request, live, signal);
    expect(fetchPage).toHaveBeenCalledWith(new URL("http://127.0.0.1:5173/demo"), expect.objectContaining({ redirect: "error" }));
    expect(capture.mock.calls[0]?.[0]).toContain("Preview");
  } finally { vi.unstubAllGlobals(); }
});

it.each([
  ["http://localhost:41783/", 600],
  ["http://127.0.0.1:80/", 600],
  ["https://localhost:5173/", 600],
  ["http://localhost:5173/", 16_384],
] as const)("rejects unavailable Live Page targets before fetching (%s, %i)", async (url, width) => {
  const path = join(directory, "meta/canvas.json");
  const canvas = JSON.parse(await readFile(path, "utf8"));
  canvas.pages[0].items = [{ kind: "live", id: "site", x: 0, y: 0, width, height: 2048, url }];
  await writeFile(path, JSON.stringify(canvas));
  const result = await previews.run(files, { ...catalog, params: { ...params, canvas: true, board: true } }, live, signal);
  if (!("directories" in result)) throw Error();
  const { directory: folder, directoryId, revision } = result.directories[0]!;
  const fetchPage = vi.fn();
  vi.stubGlobal("fetch", fetchPage);
  try {
    await expect(previews.run(files, { ...base, op: "design.preview.live",
      params: { ...params, directory: folder, directoryId, revision, pageId: "home", itemId: "site", url } }, live, signal)).rejects.toThrow();
    expect(fetchPage).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
  } finally { vi.unstubAllGlobals(); }
});

it("only removes the exact created HTML and refuses an occupied or redirected path", async () => {
  const path = "nested/Design/pages/created.html";
  const newFrame = "<main>Created</main>";
  expect(await files.changeDesignFrame(path, newFrame, true, live)).toBe(true);
  expect(await files.changeDesignFrame(path, "other", true, live)).toBe(false);
  expect(await files.changeDesignFrame(path, newFrame, false, () => false)).toBe(false);
  expect(await files.changeDesignFrame(path, "other", false, live)).toBe(false);
  expect(await files.readDesignText(path)).toBe(newFrame);
  expect(await files.changeDesignFrame(path, newFrame, false, live)).toBe(true);
  await symlink("main.html", join(root, path));
  const main = "nested/Design/pages/main.html";
  const before = await files.readDesignText(main);
  await expect(files.changeDesignFrame(path, before, false, live).catch(() => false)).resolves.toBe(false);
  expect(await files.readDesignText(main)).toBe(before);
});

it.runIf(process.env.ZEROS_TEST_DESIGN_CHROMIUM)("interacts with one explicit VM page, picks without clicking and rejects retired inputs", async () => {
  const { createServer } = await import("node:http");
  const hits: string[] = [];
  const server = createServer((req, res) => {
    hits.push(req.url!);
    if (req.url === "/app.js") {
      res.setHeader("content-type", "application/javascript");
      res.end('document.querySelector("button").onclick = e => { e.target.textContent = "Done"; }; setInterval(() => fetch("/pulse"), 75);');
    } else {
      res.setHeader("content-type", "text/html");
      res.end('<style>body{padding:12px;font-size:22px}button{font-size:18px}</style><button style="display:block;width:160px;height:100px">Save</button><script src="/app.js"></script><img src="http://localhost:41783/block"><iframe src="/frame"></iframe>');
    }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw Error();
    const url = "http://localhost:" + addr.port + "/";
    const path = join(directory, "meta/canvas.json");
    const canvas = JSON.parse(await readFile(path, "utf8"));
    canvas.pages[0].items = [{ kind: "live", id: "site", x: 0, y: 0, width: 640, height: 480, url }];
    await writeFile(path, JSON.stringify(canvas));
    previews = new DesignPreviews(new ChromiumPreview());
    const result = await previews.run(files, { ...catalog, params: { ...params, canvas: true, board: true, interaction: true } }, live, signal);
    if (!("directories" in result)) throw Error();
    const { directory: folder, directoryId, revision } = result.directories[0]!;
    expect(result.interaction).toBe(true);
    expect(result.directories[0]?.pages[0]?.frames[0]?.file).toBe("pages/main.html");
    expect(hits).toEqual([]);
    const issue = async (input: unknown) => {
      const request = DesignRequestSchema.parse({ ...base, op: "design.preview.live",
        params: { ...params, directory: folder, directoryId, revision, pageId: "home", itemId: "site", url, input } });
      if (request.op !== "design.preview.live") throw Error();
      const reply = await previews.run(files, request, live, signal);
      DesignReplySchema.parse({ type: "WORKSPACE_RESPONSE", requestId: base.id, result: reply });
      return reply;
    };
    const send = async (input: unknown) => {
      const reply = await issue(input);
      if (!("png" in reply)) throw Error();
      return reply;
    };
    const first = await send({ kind: "open" });
    expect(first.session).toBeTruthy();
    await new Promise(resolve => setTimeout(resolve, 100));
    const atRest = hits.length;
    await new Promise(resolve => setTimeout(resolve, 350));
    expect(hits).toHaveLength(atRest);
    const point = { x: 40, y: 30 };
    const picked = await send({ kind: "pick", session: first.session, ...point });
    expect(picked.png === first.png).toBe(true);
    expect(picked.pick).toMatchObject({ tag: "button", width: 160, height: 100 });
    const clicked = await send({ kind: "click", session: picked.session, ...point });
    expect(clicked.png === first.png).toBe(false);
    await expect(send({ kind: "click", session: picked.session, ...point })).rejects.toThrow();
    const snap = await send({ kind: "capture", session: clicked.session, point });
    expect(snap.fragment).toContain("Done");
    expect(snap.fragment).not.toMatch(/padding:\s*12px/);
    expect(snap.fragment).toContain("font-size: 18px");
    expect(snap.fragment).not.toContain("<script");
    expect(hits.filter(path => path !== "/pulse")).toEqual(["/", "/app.js"]);
    expect(await issue({ kind: "close", session: snap.session })).toEqual({ unchanged: true, revision });
    await expect(send({ kind: "pick", session: snap.session, ...point })).rejects.toThrow();
  } finally { server.closeAllConnections(); server.close(); }
});

it.runIf(process.env.ZEROS_TEST_DESIGN_CHROMIUM)("plays authored CSS on one registered frame and retires its stream on Stop", async () => {
  previews = new DesignPreviews(new ChromiumPreview());
  await writeFile(join(directory, "pages/main.html"), '<style>@keyframes pulse{from{background:red}to{background:blue}}body{animation:pulse 1s infinite alternate}</style><script>document.body.style.animation="none"</script>');
  const req = await renderRequest();
  const play = async (playback: unknown) => {
    const parsed = DesignRequestSchema.parse({ ...req, params: { ...req.params, playback } });
    if (parsed.op !== "design.preview.render") throw Error();
    return previews.run(files, parsed, live, signal);
  };
  const first = await play({ kind: "start" });
  if (!("png" in first) || !first.session) throw Error();
  const next = await play({ kind: "next", session: first.session });
  expect("png" in next && next.png !== first.png).toBe(true);
  await play({ kind: "close", session: first.session });
  await expect(play({ kind: "next", session: first.session })).rejects.toThrow();
});

it.runIf(process.env.ZEROS_TEST_DESIGN_CHROMIUM)("holds a pseudo state on one measured node, reports its variable and never poisons the static picture", async () => {
  previews = new DesignPreviews(new ChromiumPreview());
  await writeFile(join(directory, "pages/main.html"), '<style>:root{--accent:#ff0000}button:hover{color:var(--accent)}</style><button data-oid="trigger">Hello</button><img src="data:,">');
  const req = await renderRequest();
  const inspect = async (state: string) => {
    const parsed = DesignRequestSchema.parse({ ...req, params: { ...req.params, inspect: { nodeId: "trigger", state } } });
    if (parsed.op !== "design.preview.render") throw Error();
    return previews.run(files, parsed, live, signal);
  };
  const held = await inspect("hover");
  if (!("inspection" in held) || !held.inspection) throw Error();
  expect(held.inspection.properties).toContainEqual(expect.objectContaining({
    property: "color", source: "button:hover", authored: "var(--accent)", value: "rgb(255, 0, 0)",
  }));
  expect(held.inspection.variables).toContainEqual({ name: "--accent", value: "#ff0000" });
  expect(held.inspection.issues.length).toBeGreaterThan(0);
  const normal = await inspect("normal");
  if (!("png" in normal)) throw Error();
  expect(normal.png).not.toBe(held.png);
}, 20_000);

it("uses exact checkout directories for registration and rename, without replacing existing paths", async () => {
  const { designFiles } = await import("../design");
  const { DesignBoardStore } = await import("@zeros/design-runtime/board");
  const store = new DesignBoardStore(), host = designFiles({ files }, live);
  const run = (action: import("@zeros/protocol/cloud-design").DesignLibraryAction) => {
    const parsed = DesignRequestSchema.parse({ ...base, op: "design.library", params: { workspaceId, repository, action } });
    if (parsed.op !== "design.library") throw Error();
    return store.library(host, parsed.params.action, live);
  };
  const created = await run({ kind: "new", directory: "Project Design" });
  expect(DesignReplySchema.safeParse({ type: "WORKSPACE_RESPONSE", requestId: base.id, result: created }).success).toBe(true);
  expect((await run({ ...created, kind: "styles" })).styles?.css).toBe((await import("@zeros/design-runtime/document-seeds")).TOKENS_SEED);
  await expect(run({ ...created, kind: "rename", name: "nested" })).rejects.toThrow();
  const renamed = await run({ ...created, kind: "rename", name: "Updated" });
  expect(await files.designDirectories()).toContain("Updated");
  await symlink(join(root, "Updated"), join(root, "Alias"));
  await expect(run({ ...renamed, directory: "Alias", kind: "unregister" })).rejects.toThrow();
  await run({ ...renamed, kind: "unregister" });
  expect(await files.designDirectories()).not.toContain("Updated");
  expect(await readFile(join(root, "Updated/rules.md"), "utf8")).toContain("Design");
  expect(await run({ kind: "register", directory: "Updated" })).toEqual(renamed);
});
