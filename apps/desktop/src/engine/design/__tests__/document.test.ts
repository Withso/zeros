import { createDesignWebDocumentState, mutateDesignNodeStyles } from "@zeros/design-web";
import { useLegacyDesignStorage } from "./storage-fixtures";
import { parseCanvasFixture, writeDesignFixtureFile as writeFile } from "./storage-fixtures";
import { encodeCanvasFile } from "../canvas-file";
import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parse } from "parse5";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  captureDesignFrameRestorePoint,
  createDesignFrame,
  createDesignPage,
  transferDesignNode,
  restoreDesignFrameChanges,
  deleteDesignFrame,
  DESIGN_DIRECTORY_NAME,
  duplicateDesignFrame,
  healDesignOids,
  initializeDesignDocument,
  insertDesignAsset,
  lintDesignDocument,
  listDesignAssets,
  prepareDesignAssetInsertion,
  listDesignFrames,
  readDesignElementOffsetMap,
  readDesignFrame,
  readDesignFrameRenderIdentity,
  readDesignWorkspaceSnapshot,
  readDesignTokens,
  readDesignTokensDocument,
  renameDesignFrame,
  restoreDesignFrame,
  setDesignNodeText,
  updateDesignFrameGeometry,
  updateDesignNodeStyles,
  updateDesignToken,
  writeDesignNodeHtml,
} from "../document";
import { withDesignDocumentWrite } from "../document-write-lock";
import { designDocumentMetadataPath } from "../metadata";
import {
  resetDesignRuntimeAuditsForTests,
  setDesignRuntimeAudit,
} from "../runtime-audits";

/** Manual tokens a test needs; a new directory's tokens.css has none. */
const TYPED_TOKENS = `@property --bg1 { syntax: "<color>"; inherits: true; initial-value: white; }
@property --fg1 { syntax: "<color>"; inherits: true; initial-value: black; }
:root { --bg1: white; --fg1: black; --accent: royalblue; }
body { color: var(--fg1); background: var(--bg1); }
`;

describe("design document", () => {
  let root: string;

  beforeEach(async () => {
    resetDesignRuntimeAuditsForTests();
    root = await mkdtemp(path.join(tmpdir(), "zeros-design-document-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it.each(["frame", "canvas", "clipboard"])("carries just the copied subtree's styles to %s", async kind => {
    const from = await createDesignFrame(root, { title: "From" });
    const to = await createDesignFrame(root, { title: "To" });
    const source = '<!doctype html><html><head><style>[data-oid=page]{color:teal;font-family:serif;background:red}' +
      '[data-oid=page] > [data-oid=card]{padding:11px}[data-oid=card] b{margin:0}' +
      '@media screen{[data-oid=label]{font-size:18px}}[data-oid=other]{opacity:.5}</style></head>' +
      '<body><main data-oid="page"><div data-oid="card"><b data-oid="label">Text</b></div><aside data-oid="other">Stay</aside></main></body></html>';
    const sourcePath = path.join(root, DESIGN_DIRECTORY_NAME, from.file);
    await writeFile(sourcePath, source);
    const { sourceVersion } = await readDesignFrameRenderIdentity(root, from.file);
    if (kind === "clipboard") await writeFile(sourcePath, source.replace("teal", "navy"));
    const before = await captureDesignFrameRestorePoint(root, to.file);
    const copy = await transferDesignNode(root, {
      frame: from.file, sourceVersion,
      nodeId: "card", duplicateNodeId: "copy",
      ...(kind === "clipboard" ? { cutSource: source } : {}),
      ...(kind === "canvas" ? {} : { destinationFrame: to.file,
        destinationSourceVersion: (await readDesignFrameRenderIdentity(root, to.file)).sourceVersion,
        parentId: "::zeros-document-body" }),
      geometry: { x: 800, y: 50, w: 100, h: 80, z: 1 },
    });
    const saved = (await captureDesignFrameRestorePoint(root, copy.frame)).source;
    expect(saved).toContain('[data-oid="copy"]{padding:11px}');
    const state = createDesignWebDocumentState({ documentId: "copy", entryFile: "index.html", files: { "index.html": saved } });
    const edited = mutateDesignNodeStyles(state, { nodeId: "copy", styles: { padding: null } });
    expect(edited.files["index.html"]).not.toContain("padding:11px");
    expect(saved).toContain('[data-oid="copy"] b{margin:0}');
    expect(saved).toContain('@media screen{[data-oid="copy-label"]{font-size:18px}}');
    expect(saved).toMatch(/color:\s*teal/);
    expect(saved).toMatch(/font-family:\s*serif/);
    expect(saved).not.toMatch(/opacity:\.5|background:red|data-oid=page/);
    await restoreDesignFrameChanges(root, copy.changes, "undo");
    expect(await captureDesignFrameRestorePoint(root, to.file)).toEqual(before);
    expect(await readFile(sourcePath, "utf8")).toBe(kind === "clipboard" ? source.replace("teal", "navy") : source);
  });

  it.each(["canvas", "frame"])("copies a nested layer to %s without changing its original, with exact undo", async destination => {
    const from = await createDesignFrame(root, { title: "Source" });
    const to = await createDesignFrame(root, { title: "Destination" });
    await writeFile(path.join(root, DESIGN_DIRECTORY_NAME, from.file), '<!doctype html><html><head></head><body><div data-oid="moving"><span data-oid="label">Keep</span></div></body></html>');
    const original = await captureDesignFrameRestorePoint(root, from.file);
    const beforeTo = await captureDesignFrameRestorePoint(root, to.file);
    const copy = await transferDesignNode(root, {
      frame: from.file, sourceVersion: (await readDesignFrameRenderIdentity(root, from.file)).sourceVersion,
      nodeId: "moving", duplicateNodeId: "copy",
      ...(destination === "frame" ? { destinationFrame: to.file, destinationSourceVersion: (await readDesignFrameRenderIdentity(root, to.file)).sourceVersion,
        parentId: "::zeros-document-body" } : {}),
      geometry: { x: 700, y: 50, w: 100, h: 80, z: 1 },
    });
    expect(copy.nodeId).toBe("copy");
    expect(await captureDesignFrameRestorePoint(root, from.file)).toEqual(original);
    expect((await captureDesignFrameRestorePoint(root, copy.frame)).source).toContain('data-oid="copy-label"');
    expect(copy.changes).toHaveLength(1);
    await restoreDesignFrameChanges(root, copy.changes, "undo");
    expect(await captureDesignFrameRestorePoint(root, from.file)).toEqual(original);
    expect(await captureDesignFrameRestorePoint(root, to.file)).toEqual(beforeTo);
    await restoreDesignFrameChanges(root, copy.changes, "redo");
    expect((await captureDesignFrameRestorePoint(root, copy.frame)).source).toContain('data-oid="copy"');
  });

  it("numbers copies on their page while keeping file names independent of display titles", async () => {
    const original = await createDesignFrame(root, { title: "Task" });
    const first = await duplicateDesignFrame(root, original.file);
    const second = await duplicateDesignFrame(root, first.file);
    const third = await duplicateDesignFrame(root, second.file);
    const fourth = await duplicateDesignFrame(root, original.file);
    expect([first.title, second.title, third.title, fourth.title]).toEqual([
      "Task copy", "Task copy 2", "Task copy 3", "Task copy 4",
    ]);
    expect(first.file).toBe("page-1/task-copy.html");
    expect(second.file).toBe("page-1/task-copy-copy.html");
    expect(fourth.file).toBe("page-1/task-copy-2.html");
    expect((await captureDesignFrameRestorePoint(root, third.file)).source).toContain("<title>Task copy 3</title>");
    const other = await createDesignPage(root, { title: "Review" });
    expect((await duplicateDesignFrame(root, original.file, { pageId: other.id })).title).toBe("Task copy");
    await renameDesignFrame(root, first.file, "Today");
    expect(await listDesignFrames(root)).toContainEqual(expect.objectContaining({ file: first.file, title: "Today" }));
  });

  it("leaves space for the number when a frame already has a full-length title", async () => {
    const original = await createDesignFrame(root, { title: "T".repeat(120) });
    const first = await duplicateDesignFrame(root, original.file);
    const second = await duplicateDesignFrame(root, first.file);
    const third = await duplicateDesignFrame(root, second.file);
    expect(first.title).toMatch(/ copy$/);
    expect(second.title).toMatch(/ copy 2$/);
    expect(third.title).toMatch(/ copy 3$/);
    for (const copy of [first, second, third]) expect(copy.title.length).toBeLessThanOrEqual(120);
  });

  it("places a duplicate beside its original, past any frame in the way", async () => {
    const original = await createDesignFrame(root, { title: "Original" });
    const other = await createDesignFrame(root, { title: "Other" });
    const gap = 120;
    // The person moved frames since they were created: the slot beside the
    // original is taken, and the grid slot for a third frame is not free.
    await updateDesignFrameGeometry(root, original.file, { x: 200, y: 900, w: original.width, h: original.height, z: original.z });
    await updateDesignFrameGeometry(root, other.file, { x: 200 + original.width + gap, y: 950, w: other.width, h: other.height, z: other.z });
    const copy = await duplicateDesignFrame(root, original.file);
    const frames = await listDesignFrames(root);
    const placed = frames.find((frame) => frame.file === copy.file)!;
    expect(placed).toMatchObject({ x: 200 + original.width + gap + other.width + gap, y: 900, width: original.width, height: original.height });
    for (const frame of frames) {
      if (frame.file === copy.file) continue;
      const overlaps = placed.x < frame.x + frame.width && frame.x < placed.x + placed.width &&
        placed.y < frame.y + frame.height && frame.y < placed.y + placed.height;
      expect(overlaps, frame.file).toBe(false);
    }
  });

  it("duplicates a frame at the released geometry in its single history entry", async () => {
    const original = await createDesignFrame(root, { title: "Original" });
    const sourceVersion = (await readDesignFrameRenderIdentity(root, original.file)).sourceVersion;
    const geometry = { x: 803, y: -103, w: original.width, h: original.height, z: 2 };
    const copy = await duplicateDesignFrame(root, original.file, { geometry, sourceVersion });
    expect(await captureDesignFrameRestorePoint(root, copy.file)).toMatchObject({ geometry });
    await expect(duplicateDesignFrame(root, original.file, { geometry, sourceVersion: "0".repeat(24) })).rejects.toThrow(/changed/i);
  });

  it("pastes a cut frame from its captured source at the requested geometry", async () => {
    const original = await createDesignFrame(root, { title: "Original" });
    // A resized frame: its size lives in the canvas, which the cut removes.
    const geometry = { x: 40, y: 60, w: original.width + 37, h: original.height + 21, z: 0 };
    await updateDesignFrameGeometry(root, original.file, geometry);
    const restore = await captureDesignFrameRestorePoint(root, original.file);
    const sourceVersion = (await readDesignFrameRenderIdentity(root, original.file)).sourceVersion;
    await deleteDesignFrame(root, original.file);
    await expect(duplicateDesignFrame(root, original.file, { geometry, sourceVersion })).rejects.toThrow();
    await expect(duplicateDesignFrame(root, original.file, { geometry, sourceVersion: "0".repeat(24), cutSource: restore.source }))
      .rejects.toThrow(/changed/i);
    const cut = { geometry, sourceVersion, cutSource: restore.source, cutFrameId: original.frameId };
    const pasted = await duplicateDesignFrame(root, original.file, cut);
    expect(pasted.file).toBe(original.file);
    expect(pasted.frameId).toBe(original.frameId);
    expect((await captureDesignFrameRestorePoint(root, pasted.file)).source).toBe(restore.source);
    expect(pasted).toMatchObject({ title: "Original", x: 40, y: 60, width: geometry.w, height: geometry.h });
    expect(await listDesignFrames(root)).toHaveLength(1);
    const second = await duplicateDesignFrame(root, original.file, cut);
    expect(second.frameId).not.toBe(original.frameId);
    expect(second.file).not.toBe(pasted.file);
  });

  it("restores a cut text frame with its original filename casing and canvas kind", async () => {
    const seed = await createDesignFrame(root, { seed: { kind: "text", nodeId: "label", text: "Heading", fixedSize: false } });
    const point = await captureDesignFrameRestorePoint(root, seed.file);
    await deleteDesignFrame(root, seed.file);
    const file = seed.file.replace(/[^/]+$/, "Heading.HTML");
    const original = await restoreDesignFrame(root, { ...point, file });
    const { sourceVersion } = await readDesignFrameRenderIdentity(root, file);
    await deleteDesignFrame(root, file);
    const cut = { cutFrameId: original.frameId, cutKind: original.kind, cutSource: point.source, geometry: point.geometry, sourceVersion };
    expect(await duplicateDesignFrame(root, file, cut)).toMatchObject({ file, kind: "text", frameId: original.frameId });
    expect(await duplicateDesignFrame(root, file, cut)).toMatchObject({ file: file.replace(".HTML", "-2.HTML"), kind: "text" });
  });

  it("creates a frame around captured markup, checked like any HTML write", async () => {
    const html = '<div data-zd-captured="localhost:5173"><style>.card{padding:16px}</style><section class="card"><h2>Plans</h2></section></div>';
    const frame = await createDesignFrame(root, { title: "Card — captured", seed: { kind: "capture", html } });
    const { source } = await captureDesignFrameRestorePoint(root, frame.file);
    expect(frame.kind).toBe("frame");
    expect(source).toMatch(/<main data-oid="f-[0-9a-f]{8}-main"[^>]*><div data-zd-captured="localhost:5173"/);
    // The new elements take layer ids; the root keeps its own.
    expect(source).toMatch(/<section class="card" data-oid="[^"]+"><h2 data-oid="[^"]+">Plans<\/h2>/);
    await expect(createDesignFrame(root, { seed: { kind: "capture", html: "<div><script>steal()</script></div>" } }))
      .rejects.toThrow(/Active design element/);
    await expect(createDesignFrame(root, { seed: { kind: "capture", html: '<img src="https://evil.test/a.png">' } }))
      .rejects.toThrow(/inside the design document/);
    expect(await listDesignFrames(root)).toHaveLength(1);
  });

  it("accepts an earlier client's cut payload without explicit identity metadata", async () => {
    const frame = await createDesignFrame(root, { title: "Earlier client" });
    const point = await captureDesignFrameRestorePoint(root, frame.file);
    const { sourceVersion } = await readDesignFrameRenderIdentity(root, frame.file);
    await deleteDesignFrame(root, frame.file);
    expect(await duplicateDesignFrame(root, frame.file, { geometry: point.geometry, sourceVersion, cutSource: point.source }))
      .toMatchObject({ file: frame.file, title: "Earlier client", kind: "frame" });
  });

  it("restores a cut frame's canvas name independently of its HTML title", async () => {
    const frame = await createDesignFrame(root, { title: "Performance 1" });
    const html = '<!doctype html><html><head><title>Card</title></head><body><p data-oid="label">Card</p></body></html>';
    await writeFile(path.join(root, DESIGN_DIRECTORY_NAME, frame.file), html);
    const captured = await captureDesignFrameRestorePoint(root, frame.file);
    const { sourceVersion } = await readDesignFrameRenderIdentity(root, frame.file);
    await deleteDesignFrame(root, frame.file);
    const paste = { sourceVersion, geometry: captured.geometry, cutFrameId: frame.frameId, cutSource: html, cutTitle: frame.title };
    const restored = await duplicateDesignFrame(root, frame.file, paste);
    expect(restored.title).toBe("Performance 1");
    expect((await listDesignFrames(root))[0]?.title).toBe("Performance 1");
    expect((await captureDesignFrameRestorePoint(root, restored.file)).source).toBe(html);
  });

  it("detaches and reattaches a child atomically with exact structural undo", async () => {
    const frame = await createDesignFrame(root);
    const before = await readDesignFrame(root, frame.file);
    const rootId = before.source.match(/data-oid="([^"]+)"/)?.[1];
    expect(rootId).toBeTruthy();
    await writeDesignNodeHtml(root, {
      frame: frame.file,
      sourceVersion: before.sourceVersion,
      nodeId: rootId!,
      html: '<div data-oid="moving" style="width:100px;height:80px;background:red"><span data-oid="label">Keep</span></div>',
      mode: "append",
    });
    const original = await captureDesignFrameRestorePoint(root, frame.file);
    const identity = await readDesignFrameRenderIdentity(root, frame.file);
    const detached = await transferDesignNode(root, {
      frame: frame.file,
      sourceVersion: identity.sourceVersion,
      nodeId: "moving",
      geometry: { x: 700, y: 50, w: 100, h: 80, z: 1 },
    });
    expect((await listDesignFrames(root)).length).toBe(2);
    expect(
      (await captureDesignFrameRestorePoint(root, frame.file)).source,
    ).not.toContain('data-oid="moving"');
    expect(
      (await captureDesignFrameRestorePoint(root, detached.frame)).source,
    ).toContain('data-oid="label"');
    await restoreDesignFrameChanges(root, detached.changes, "undo");
    expect(await captureDesignFrameRestorePoint(root, frame.file)).toEqual(
      original,
    );
    expect((await listDesignFrames(root)).length).toBe(1);
    await restoreDesignFrameChanges(root, detached.changes, "redo");
    const movedIdentity = await readDesignFrameRenderIdentity(
      root,
      detached.frame,
    );
    const destination = await readDesignFrameRenderIdentity(root, frame.file);
    const attached = await transferDesignNode(root, {
      frame: detached.frame,
      sourceVersion: movedIdentity.sourceVersion,
      nodeId: "moving",
      destinationFrame: frame.file,
      destinationSourceVersion: destination.sourceVersion,
      parentId: rootId!,
      styles: { position: "relative", width: "100px", height: "80px" },
      geometry: { x: 0, y: 0, w: 100, h: 80, z: 1 },
    });
    expect((await listDesignFrames(root)).length).toBe(1);
    expect(
      (await captureDesignFrameRestorePoint(root, frame.file)).source,
    ).toContain('data-oid="moving"');
    await restoreDesignFrameChanges(root, attached.changes, "undo");
    expect((await listDesignFrames(root)).length).toBe(2);
  });

  it.each([
    '<!doctype html><html><head><title>Destination</title></head><body><main data-oid="destination">Keep</main></body></html>',
    '<!doctype html><html><body><main data-oid="destination">Keep</main></body></html>',
    '<!doctype html><body><main data-oid="destination">Keep</main></body>',
  ])(
    "preserves stylesheet dependencies and document mode during a transfer into %s",
    async (destinationSource) => {
      const from = await createDesignFrame(root, { title: "Source" });
      const to = await createDesignFrame(root, { title: "Destination" });
      const style = "<style>.heading { color: red; font-size: 40px; }</style>";
      const link = '<link rel="stylesheet" href="./tokens.css">';
      const source = `<!doctype html><html><head>${style}${link}</head><body><h1 data-oid="moving" class="heading">Move me</h1><p>Stay</p></body></html>`;
      const fromPath = path.join(root, DESIGN_DIRECTORY_NAME, from.file);
      const toPath = path.join(root, DESIGN_DIRECTORY_NAME, to.file);
      await writeFile(fromPath, source);
      await writeFile(toPath, destinationSource);
      const fromIdentity = await readDesignFrameRenderIdentity(root, from.file);
      const toIdentity = await readDesignFrameRenderIdentity(root, to.file);

      const result = await transferDesignNode(root, {
        frame: from.file,
        sourceVersion: fromIdentity.sourceVersion,
        nodeId: "moving",
        destinationFrame: to.file,
        destinationSourceVersion: toIdentity.sourceVersion,
        parentId: "destination",
        geometry: { x: 0, y: 0, w: 100, h: 80, z: 1 },
      });
      const saved = await readFile(toPath, "utf8");
      expect(saved).toContain('class="heading">Move me</h1>');
      expect(saved).toContain(style);
      expect(saved).toContain(link);
      expect(parse(saved).mode).toBe("no-quirks");
      expect(await readFile(fromPath, "utf8")).not.toContain('data-oid="moving"');
      await restoreDesignFrameChanges(root, result.changes, "undo");
      expect(await readFile(fromPath, "utf8")).toBe(source);
      expect(await readFile(toPath, "utf8")).toBe(destinationSource);
    },
  );

  it("seeds the portable HTML/CSS document and discovers stable frame geometry", async () => {
    const result = await initializeDesignDocument(root);
    expect(result.created).toEqual(
      expect.arrayContaining([`${DESIGN_DIRECTORY_NAME}/tokens.css`]),
    );
    const canvasSeed = parseCanvasFixture(
      await readFile(
        designDocumentMetadataPath(root, DESIGN_DIRECTORY_NAME),
        "utf8",
      ),
    ) as Record<string, unknown>;
    expect(canvasSeed).toMatchObject({
      version: 3,
      foundation: {
        schemaVersion: 1,
        parameters: [],
        variants: [],
        components: [],
      },
    });

    const created = await createDesignFrame(root, {
      title: "Landing page",
      geometry: { x: 125, y: -40, w: 640, h: 360, z: 7 },
    });
    expect(created.file).toBe("page-1/landing-page.html");
    expect(created).toMatchObject({
      x: 125,
      y: -40,
      width: 640,
      height: 360,
      z: 7,
      nodeCount: 1,
      // The seeded root is the frame itself: Layers lists nothing under it.
      layerCount: 0,
    });
    const listed = (await readDesignWorkspaceSnapshot(root)).frames.find(
      (frame) => frame.file === created.file,
    );
    expect(listed).toMatchObject({ nodeCount: 1, layerCount: 0 });
    const source = await readFile(
      path.join(root, DESIGN_DIRECTORY_NAME, created.file),
      "utf8",
    );
    expect(source).not.toContain('name="zeros-frame"');
    expect(source).not.toContain("width=640,height=360");
    expect(source).toContain('href="../tokens.css"');
    expect(source).toMatch(/<main\b[^>]*style="[^"]*display:block/);
    expect(source).toContain("height:100vh;");
    expect(source).toContain("background-color:#ffffff; opacity:1;"); // check:ui ignore-line -- authored frame defaults.
    expect(source).toContain("data-zeros-frame-root");
    expect(source).not.toContain("<script");
    expect(source).toMatch(/<main\b[^>]*>\s*<\/main>/);
    expect(source).not.toContain("<h1");
    expect(source).not.toContain("<p");
    expect(source).not.toMatch(/\bchat\b/i);
    expect(source).not.toMatch(
      /<(?:html|head|meta|link|title|style|body)\b[^>]*\bdata-oid=/i,
    );
    const tokens = await readFile(
      path.join(root, DESIGN_DIRECTORY_NAME, "tokens.css"),
      "utf8",
    );
    expect(tokens).not.toContain("body [data-oid]");
    expect(tokens).not.toMatch(/^\s*\[data-oid\]/m);

    await updateDesignFrameGeometry(root, created.file, {
      x: 240,
      y: 80,
      w: 1280,
      h: 720,
      z: 3,
    });
    const frames = await listDesignFrames(root);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({
      file: created.file,
      title: "Landing page",
      x: 240,
      y: 80,
      width: 1280,
      height: 720,
      z: 3,
    });
  });

  it("atomically creates transparent top-level text with stable source ownership", async () => {
    const created = await createDesignFrame(root, {
      title: "Canvas text",
      geometry: { x: 125, y: 80, w: 180, h: 32, z: 4 },
      seed: {
        kind: "text",
        nodeId: "text-loose-1",
        text: "Loose <text> & source",
        fixedSize: false,
      },
    });
    const source = await readFile(
      path.join(root, DESIGN_DIRECTORY_NAME, created.file),
      "utf8",
    );

    expect(created).toMatchObject({
      kind: "text",
      x: 125,
      y: 80,
      width: 180,
      height: 32,
      nodeCount: 1,
      layerCount: 1,
    });
    expect(source).not.toContain("zeros-frame");
    expect(source).toContain('data-oid="text-loose-1"');
    expect(source).toContain("Loose &lt;text&gt; &amp; source");
    expect(source).toMatch(/background:\s*transparent\s*!important/);
    expect(source).not.toContain("Shape this frame");
  });

  it("migrates version-1 canvas metadata forward without losing geometry", async () => {
    await mkdir(path.join(root, DESIGN_DIRECTORY_NAME), { recursive: true });
    const directory = path.join(root, DESIGN_DIRECTORY_NAME);
    await writeFile(
      path.join(directory, "legacy.html"),
      '<!doctype html><html><head><meta name="zeros-frame" content="title=Legacy"></head><body><main data-oid="legacy">Legacy</main></body></html>',
      "utf8",
    );
    await writeFile(
      path.join(directory, ".zeros-canvas.json"),
      `${JSON.stringify({
        version: 1,
        frames: {
          "legacy.html": { x: 40, y: 50, w: 800, h: 600, z: 2 },
        },
      })}\n`,
      "utf8",
    );

    await expect(updateDesignFrameGeometry(root, "legacy.html", { x: 75 })).rejects.toThrow(/not found|stale/);
    await updateDesignFrameGeometry(root, "page-1/legacy.html", { x: 75 });
    const migrated = parseCanvasFixture(
      await readFile(
        designDocumentMetadataPath(root, DESIGN_DIRECTORY_NAME),
        "utf8",
      ),
    ) as Record<string, unknown>;
    expect(migrated).toMatchObject({
      version: 3,
      frames: {
        "page-1/legacy.html": { x: 75, y: 50, w: 800, h: 600, z: 2 },
      },
      foundation: { schemaVersion: 1 },
    });
  });

  it.each(["3", null])(
    "fails closed for a non-numeric canvas version (%j)",
    async (version) => {
      await initializeDesignDocument(root);
      const target = path.join(
        root,
        ...path
          .relative(
            root,
            designDocumentMetadataPath(root, DESIGN_DIRECTORY_NAME),
          )
          .split(path.sep),
      );
      const unsupported = JSON.stringify({ version, frames: {} });
      await writeFile(target, unsupported, "utf8");

      await expect(readDesignWorkspaceSnapshot(root)).rejects.toThrow(
        "Unsupported design canvas version",
      );
      expect(await readFile(target, "utf8")).toBe(unsupported);
    },
  );

  it("heals missing and duplicate data-oid values without rewriting the document", () => {
    const source =
      '<!doctype html><html><body><main data-oid="same"><h1>Hello</h1><p data-oid="same">World</p></main></body></html>';
    const healed = healDesignOids(source);

    expect(healed.changed).toBe(true);
    expect(healed.fixed.filter((fix) => fix.kind === "missing")).toHaveLength(
      1,
    );
    expect(healed.fixed.filter((fix) => fix.kind === "duplicate")).toHaveLength(
      1,
    );
    expect(healed.html).toContain("<h1 data-oid=");
    const ids = [...healed.html.matchAll(/data-oid="([^"]+)"/g)].map(
      (match) => match[1],
    );
    expect(new Set(ids).size).toBe(ids.length);
    expect(healed.html.replace(/ data-oid="[^"]+"/g, "")).toBe(
      source.replace(/ data-oid="[^"]+"/g, ""),
    );
  });

  it("numbers generated oid collisions from the stable base", () => {
    const template =
      '<!doctype html><html><body><div data-oid="aaaaaaaaaaa"></div><div data-oid="aaaaaaaaaaa-2"></div><h1>Target</h1></body></html>';
    const generated = [
      ...healDesignOids(template).html.matchAll(/data-oid="([^"]+)"/g),
    ][2]?.[1];
    expect(generated).toMatch(/^o-[a-f0-9]{9}$/);

    const collisionSource = template
      .replace("aaaaaaaaaaa", generated!)
      .replace("aaaaaaaaaaa-2", `${generated!}-2`);
    const healed = healDesignOids(collisionSource);
    const ids = [...healed.html.matchAll(/data-oid="([^"]+)"/g)].map(
      (match) => match[1],
    );

    expect(ids[2]).toBe(`${generated}-3`);
  });

  it("heals an unquoted duplicate data-oid once and stays idempotent", () => {
    const source =
      "<!doctype html><html><body><main data-oid=shared><p data-oid=shared>Copy</p></main></body></html>";

    const healed = healDesignOids(source);
    const ids = [...healed.html.matchAll(/data-oid=([^\s>]+)/g)].map((match) =>
      match[1]?.replace(/["']/g, ""),
    );

    expect(healed.changed).toBe(true);
    expect(new Set(ids).size).toBe(2);
    expect(healDesignOids(healed.html)).toMatchObject({
      html: healed.html,
      changed: false,
      fixed: [],
    });
  });

  it("rewrites a blank data-oid in place and stays idempotent", () => {
    const source =
      '<!doctype html><html><body><div data-oid></div><span data-oid="   ">Copy</span></body></html>';

    const first = healDesignOids(source);
    const second = healDesignOids(first.html);

    expect(first.changed).toBe(true);
    expect(first.fixed).toEqual([
      expect.objectContaining({ kind: "missing" }),
      expect.objectContaining({ kind: "missing" }),
    ]);
    expect(first.html.match(/\bdata-oid\b/g)).toHaveLength(2);
    expect(first.html).not.toMatch(/data-oid(?:\s|>)/);
    expect(second).toMatchObject({ html: first.html, changed: false, fixed: [] });
    // Healing hands back the parse of the text it returns: here the source's
    // own tree with the ids and locations moved, exactly as parsing builds it.
    expect(second.document).toBeDefined();
    expect(first.document).toEqual(parse(first.html, { sourceCodeLocationInfo: true }));
  });

  it("reports a blank data-oid exactly once before healing", async () => {
    await initializeDesignDocument(root);
    const target = path.join(root, DESIGN_DIRECTORY_NAME, "page-1/blank-oid.html");
    await writeFile(
      target,
      "<!doctype html><html><body><div data-oid></div></body></html>",
      "utf8",
    );

    useLegacyDesignStorage(root, DESIGN_DIRECTORY_NAME, ".zeros/design-dir.toml");
    const report = await lintDesignDocument(root, "blank-oid.html", {
      healOids: false,
    });

    expect(
      report.violations.filter((violation) =>
        ["oid-missing", "oid-duplicate"].includes(violation.ruleId),
      ),
    ).toEqual([
      expect.objectContaining({
        ruleId: "oid-missing",
        message: "<div> is missing a stable data-oid.",
      }),
    ]);
  });

  it("returns post-heal oid lint while preserving the healed count", async () => {
    await initializeDesignDocument(root);
    const target = path.join(root, DESIGN_DIRECTORY_NAME, "page-1/healed-report.html");
    await writeFile(
      target,
      '<!doctype html><html><body><main data-oid="same"><h1>Missing</h1><p data-oid="same">Duplicate</p></main></body></html>',
      "utf8",
    );

    useLegacyDesignStorage(root, DESIGN_DIRECTORY_NAME, ".zeros/design-dir.toml");
    const before = await lintDesignDocument(root, "healed-report.html", {
      healOids: false,
    });
    expect(
      before.violations.filter((violation) =>
        ["oid-missing", "oid-duplicate"].includes(violation.ruleId),
      ),
    ).toHaveLength(2);

    const after = await lintDesignDocument(root);
    expect(after.healedOids).toBe(2);
    expect(
      after.violations.filter((violation) =>
        ["oid-missing", "oid-duplicate"].includes(violation.ruleId),
      ),
    ).toEqual([]);
  });

  it("requires stable ids only on rendered elements inside the body", async () => {
    await initializeDesignDocument(root);
    await writeFile(
      path.join(root, DESIGN_DIRECTORY_NAME, "page-1/visual-nodes.html"),
      `<!doctype html>
<html>
  <head>
    <meta name="zeros-frame" content="title=Visual nodes">
    <style>main { display: flex; }</style>
  </head>
  <body>
    <main data-oid="main"><h1>Heading</h1></main>
  </body>
</html>`,
      "utf8",
    );

    useLegacyDesignStorage(root, DESIGN_DIRECTORY_NAME, ".zeros/design-dir.toml");
    const report = await lintDesignDocument(root, "visual-nodes.html", {
      healOids: false,
    });
    const missing = report.violations.filter(
      (violation) => violation.ruleId === "oid-missing",
    );

    expect(missing).toEqual([
      expect.objectContaining({
        message: "<h1> is missing a stable data-oid.",
        line: 8,
      }),
    ]);
  });

  it("reports stable safety and token rule ids with useful locations", async () => {
    await initializeDesignDocument(root);
    await writeFile(
      path.join(root, DESIGN_DIRECTORY_NAME, "page-1/unsafe.html"),
      `<!doctype html>
<html>
  <head><link rel="stylesheet" href="https://cdn.example.com/a.css"></head>
  <body data-oid="body"><button data-oid="button" onclick="go()" style="color:var(--not-real)">Go</button><script>go()</script></body>
</html>`,
      "utf8",
    );

    const report = await lintDesignDocument(root, "page-1/unsafe.html", {
      healOids: false,
    });
    const ids = report.violations.map((violation) => violation.ruleId);
    expect(ids).toEqual(
      expect.arrayContaining([
        "no-script",
        "no-event-handlers",
        "local-refs-only",
        "no-external-url",
        "unknown-token",
      ]),
    );
    expect(report.violations.every((violation) => violation.line >= 1)).toBe(
      true,
    );
    expect(
      report.violations.find(
        (violation) => violation.ruleId === "unknown-token",
      )?.severity,
    ).toBe("warning");
  });

  it("lets a text link lead to a web address, in a frame and in a component", async () => {
    await initializeDesignDocument(root);
    const lint = async (name: string, link: string) => {
      await mkdir(path.join(root, DESIGN_DIRECTORY_NAME, "components"), { recursive: true });
      await writeFile(path.join(root, DESIGN_DIRECTORY_NAME, `components/${name}.html`), `<!doctype html><html><head></head><body><p data-zid="text">${link}</p></body></html>`);
      await writeFile(path.join(root, DESIGN_DIRECTORY_NAME, `page-1/${name}.html`),
        `<!doctype html><html><head></head><body><p data-oid="text">Read ${link}.</p><zd-${name} data-oid="copy"></zd-${name}></body></html>`);
      const report = await lintDesignDocument(root, `page-1/${name}.html`, { healOids: false });
      return report.violations.filter(({ severity }) => severity === "error").map(({ ruleId }) => ruleId);
    };
    expect(await lint("web", '<a data-zid="link" href="https://example.com/more">more</a>')).toEqual([]);
    expect(await lint("script", '<a data-zid="link" href="javascript:alert(1)">more</a>'))
      .toEqual(expect.arrayContaining(["no-external-url", "component-invalid"]));
    expect(await lint("picture", '<img data-zid="picture" src="https://example.com/a.png" alt="">'))
      .toEqual(expect.arrayContaining(["no-external-url", "component-invalid"]));
  });

  it("accepts frame-local custom properties and advises only truly unknown tokens", async () => {
    await initializeDesignDocument(root);
    await writeFile(
      path.join(root, DESIGN_DIRECTORY_NAME, "page-1/local-tokens.html"),
      `<!doctype html><html><head><style>:root { --frame-accent: rebeccapurple; }</style></head>
<body><main data-oid="main" style="color:var(--frame-accent); border-color:var(--missing-accent)">Local</main></body></html>`,
      "utf8",
    );

    const report = await lintDesignDocument(root, "page-1/local-tokens.html", {
      healOids: false,
    });
    const unknown = report.violations.filter(
      (violation) => violation.ruleId === "unknown-token",
    );

    expect(unknown).toEqual([
      expect.objectContaining({
        severity: "warning",
        message: expect.stringContaining("--missing-accent"),
      }),
    ]);
  });

  it("treats a var() with a fallback as an optional hook, not an unknown token", async () => {
    // The app's file-type icons paint with var(--zeros-fi, var(--zeros-fi-blue)):
    // --zeros-fi is an override hook that is deliberately undeclared, and
    // declaring it (the old advice) would recolour every icon.
    await initializeDesignDocument(root);
    await writeFile(
      path.join(root, DESIGN_DIRECTORY_NAME, "page-1/optional-hooks.html"),
      `<!doctype html><html><head><style>:root { --frame-accent: rebeccapurple; }</style></head>
<body><main data-oid="main" style="color:var(--icon-hook, var(--frame-accent)); background:var( --tint-hook ,transparent); border-color:var(--missing-accent)">Hooks</main></body></html>`,
      "utf8",
    );

    const report = await lintDesignDocument(root, "page-1/optional-hooks.html", {
      healOids: false,
    });
    const unknown = report.violations.filter(
      (violation) => violation.ruleId === "unknown-token",
    );

    expect(unknown).toEqual([
      expect.objectContaining({
        message: expect.stringContaining("--missing-accent"),
      }),
    ]);
  });

  it("rejects unsafe, cyclic, and symlinked component definitions", async () => {
    await initializeDesignDocument(root);
    const components = path.join(root, DESIGN_DIRECTORY_NAME, "components");
    await mkdir(components, { recursive: true });
    await writeFile(
      path.join(components, "card.html"),
      "<!doctype html><html><body><article><script>bad()</script><zd-card></zd-card></article></body></html>",
    );
    const outside = path.join(root, "escape.html");
    await writeFile(
      outside,
      "<!doctype html><html><body><p>Outside</p></body></html>",
    );
    await symlink(outside, path.join(components, "escape.html"));
    const frame = await createDesignFrame(root, { title: "Components" });
    const target = path.join(root, DESIGN_DIRECTORY_NAME, frame.file);
    await writeFile(
      target,
      (await readFile(target, "utf8")).replace(
        "</main>",
        '<zd-card data-oid="card"></zd-card><zd-escape data-oid="escape"></zd-escape></main>',
      ),
    );

    const report = await lintDesignDocument(root, frame.file, {
      healOids: false,
    });

    expect(
      report.violations.filter(
        (violation) => violation.ruleId === "component-invalid",
      ),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          message: expect.stringMatching(/HTML and CSS only/),
        }),
        expect.objectContaining({
          message: expect.stringMatching(/cycle|depth/i),
        }),
      ]),
    );
    // A refused definition says why, rather than claiming nothing defines it.
    expect(report.violations).toContainEqual(
      expect.objectContaining({
        ruleId: "component-invalid",
        oid: "escape",
        message: expect.stringMatching(/components\/escape\.html cannot be used: it resolves outside the Design folder/),
      }),
    );
    expect(report.violations).not.toContainEqual(
      expect.objectContaining({ ruleId: "component-undefined", oid: "escape" }),
    );
  });

  it("lints zd-* tags as instances only in light content, where they expand", async () => {
    await initializeDesignDocument(root);
    const frame = await createDesignFrame(root, { title: "Shadow components" });
    const target = path.join(root, DESIGN_DIRECTORY_NAME, frame.file);
    await writeFile(
      target,
      (await readFile(target, "utf8")).replace(
        "</main>",
        '<x-panel data-oid="panel"><template shadowrootmode="open"><zd-missing data-oid="inside">x</zd-missing></template></x-panel><zd-absent data-oid="outside"></zd-absent></main>',
      ),
    );

    const report = await lintDesignDocument(root, frame.file, { healOids: false });

    expect(
      report.violations
        .filter((violation) => violation.ruleId === "component-undefined")
        .map((violation) => violation.oid),
    ).toEqual(["outside"]);
  });

  it("keeps legacy component definitions without data-zid saveable", async () => {
    await initializeDesignDocument(root);
    const components = path.join(root, DESIGN_DIRECTORY_NAME, "components");
    await writeFile(
      path.join(components, "legacy-card.html"),
      "<!doctype html><html><body><article><span>Legacy</span></article></body></html>",
      "utf8",
    );
    const frame = await createDesignFrame(root, { title: "Legacy component" });
    const target = path.join(root, DESIGN_DIRECTORY_NAME, frame.file);
    await writeFile(
      target,
      (await readFile(target, "utf8")).replace(
        "</main>",
        '<zd-legacy-card data-oid="legacy-card"></zd-legacy-card></main>',
      ),
      "utf8",
    );

    const report = await lintDesignDocument(root, frame.file, {
      healOids: false,
    });

    expect(
      report.violations.filter(
        (violation) => violation.ruleId === "component-invalid",
      ),
    ).toEqual([]);
  });

  it("merges only exact-generation runtime lint warnings", async () => {
    await initializeDesignDocument(root);
    const frame = await createDesignFrame(root, { title: "Audit" });
    const identity = await readDesignFrameRenderIdentity(root, frame.file);
    setDesignRuntimeAudit({
      workspacePath: root,
      frame: frame.file,
      sourceVersion: identity.sourceVersion,
      warnings: [
        {
          ruleId: "contrast",
          severity: "warning",
          message: "Text contrast is 2.0:1.",
          file: frame.file,
          line: 8,
          column: 5,
          oid: "heading",
          fix: "Increase contrast.",
        },
      ],
    });
    expect(
      (await lintDesignDocument(root, frame.file)).violations.map(
        (violation) => violation.ruleId,
      ),
    ).toContain("contrast");
    expect(
      (await readDesignWorkspaceSnapshot(root)).lint.violations.map(
        (violation) => violation.ruleId,
      ),
    ).toContain("contrast");

    const target = path.join(root, DESIGN_DIRECTORY_NAME, frame.file);
    await writeFile(
      target,
      `${await readFile(target, "utf8")}\n<!-- changed -->\n`,
    );
    expect(
      (await lintDesignDocument(root, frame.file)).violations.map(
        (violation) => violation.ruleId,
      ),
    ).not.toContain("contrast");
  });

  it("seeds no placeholder tokens, and new frames take the app's background once its styles are synced", async () => {
    await initializeDesignDocument(root);
    expect((await readDesignTokensDocument(root)).tokens).toEqual([]);
    const plain = await createDesignFrame(root, { title: "Plain" });
    expect(await readFile(path.join(root, DESIGN_DIRECTORY_NAME, plain.file), "utf8")).toContain("background-color:#ffffff;"); // check:ui ignore-line -- authored frame defaults.
    const canvasFile = path.join(root, DESIGN_DIRECTORY_NAME, "meta/canvas.json");
    const canvas = JSON.parse(await readFile(canvasFile, "utf8"));
    canvas.styles = [{ id: "app", kind: "css", path: "styles/app.css" }];
    await writeFile(canvasFile, JSON.stringify(canvas, null, 2));
    const synced = await createDesignFrame(root, { title: "Synced" });
    const source = await readFile(path.join(root, DESIGN_DIRECTORY_NAME, synced.file), "utf8");
    expect(source).not.toContain("background-color");
    expect(source).toContain("box-sizing:border-box; opacity:1;");
  });

  it("parses typed tokens and counts their use across frames and stylesheets", async () => {
    await initializeDesignDocument(root);
    await writeFile(path.join(root, DESIGN_DIRECTORY_NAME, "tokens.css"), TYPED_TOKENS);
    await mkdir(path.join(root, DESIGN_DIRECTORY_NAME, "assets"), {
      recursive: true,
    });
    await writeFile(
      path.join(root, DESIGN_DIRECTORY_NAME, "page-1/one.html"),
      '<!doctype html><html><body data-oid="body" style="color:var(--fg1); background:var(--bg1)"></body></html>',
      "utf8",
    );
    const tokens = await readDesignTokens(root);
    expect(tokens.find((token) => token.name === "--fg1")).toMatchObject({
      syntax: "<color>",
      usageCount: 2,
    });
    expect(tokens.find((token) => token.name === "--bg1")?.usageCount).toBe(2);
  });

  it("reads a token's description from the comment attached to its declaration", async () => {
    await initializeDesignDocument(root);
    await writeFile(
      path.join(root, DESIGN_DIRECTORY_NAME, "tokens.css"),
      [
        ":root {",
        "  /* App canvas */",
        "  --bg1: white;",
        "  --bg2: whitesmoke; /* Raised surfaces and the composer */",
        "  --bg3: gainsboro; /* trailing wins */",
        "  /* <b>Not markup</b>   spread",
        "     over lines */",
        "  --fg1: black;",
        "  /* Detached by a blank line */",
        "",
        "  --fg2: dimgray;",
        `  --fg3: gray; /* ${"x".repeat(200)} */`,
        "  --border1: silver; /* belongs to border1 */",
        "  --border2: darkgray;",
        "}",
        '[data-zd-theme="dark"] {',
        "  --bg1: black; /* Theme comments never replace the base one */",
        "  --accent: tomato; /* Only a theme declares this */",
        "}",
      ].join("\n"),
    );
    const tokens = new Map(
      (await readDesignTokensDocument(root)).tokens.map((token) => [token.name, token.description]),
    );
    expect(tokens.get("--bg1")).toBe("App canvas");
    expect(tokens.get("--bg2")).toBe("Raised surfaces and the composer");
    expect(tokens.get("--bg3")).toBe("trailing wins");
    expect(tokens.get("--fg1")).toBe("<b>Not markup</b> spread over lines");
    expect(tokens.get("--fg2")).toBeUndefined();
    expect(tokens.get("--fg3")).toHaveLength(120);
    // A trailing comment on the line above belongs to that line's declaration.
    expect(tokens.get("--border1")).toBe("belongs to border1");
    expect(tokens.get("--border2")).toBeUndefined();
    expect(tokens.get("--accent")).toBe("Only a theme declares this");
  });

  it("round-trips base and per-theme token values with an exact generation", async () => {
    await initializeDesignDocument(root);
    const tokenPath = path.join(root, DESIGN_DIRECTORY_NAME, "tokens.css");
    await writeFile(
      tokenPath,
      `${TYPED_TOKENS}\n[data-zd-theme="dark"] {\n  --bg1: midnightblue;\n}\n`,
    );
    const before = await readDesignTokensDocument(root);
    expect(before.themes).toEqual(["dark"]);
    expect(before.tokens.find((token) => token.name === "--bg1")).toMatchObject(
      {
        value: "white",
        themeValues: { dark: "midnightblue" },
      },
    );

    const updated = await updateDesignToken(root, {
      name: "--bg1",
      theme: "dark",
      value: "darkslategray",
      sourceVersion: before.sourceVersion,
    });
    expect(updated.changed).toBe(true);
    expect(updated.document.sourceVersion).not.toBe(before.sourceVersion);
    expect(
      updated.document.tokens.find((token) => token.name === "--bg1")
        ?.themeValues.dark,
    ).toBe("darkslategray");
    expect(await readFile(tokenPath, "utf8")).toContain(
      "  --bg1: darkslategray;",
    );

    await expect(
      updateDesignToken(root, {
        name: "--bg1",
        theme: null,
        value: "white",
        sourceVersion: before.sourceVersion,
      }),
    ).rejects.toThrow(/changed before/i);
  });

  it("returns one aggregate renderer snapshot and renames a frame by targeted splices", async () => {
    await initializeDesignDocument(root);
    const created = await createDesignFrame(root, { title: "Pricing" });

    const renamed = await renameDesignFrame(
      root,
      created.file,
      "Pricing $& plans",
    );
    expect(renamed.title).toBe("Pricing $& plans");

    const snapshot = await readDesignWorkspaceSnapshot(root);
    expect(snapshot.frames).toHaveLength(1);
    expect(snapshot.frames[0]).toMatchObject({
      file: created.file,
      title: "Pricing $& plans",
    });
    expect(snapshot.frames[0]).not.toHaveProperty("source");
    expect(snapshot.frames[0]).not.toHaveProperty("srcDoc");
    expect(snapshot.frames[0]).not.toHaveProperty("tree");
    const hydrated = await readDesignFrame(root, created.file);
    expect(hydrated.source).toContain("<!doctype html>");
    expect(hydrated.sourceVersion).toBe(snapshot.frames[0]?.sourceVersion);
    expect(hydrated.srcDoc).toContain("Content-Security-Policy");
    expect(hydrated.srcDoc).toContain("data-zeros-design-runtime");
    expect(hydrated.srcDoc).toContain("script-src 'sha256-");
    expect(hydrated.srcDoc).not.toContain("nonce=");
    expect(hydrated.srcDoc).toContain(
      `window.__zerosDesignSourceVersion="${snapshot.frames[0]!.sourceVersion}"`,
    );
    expect(hydrated.srcDoc).toContain('oid.replace(/["\\\\]/g, "\\\\$&")');
    expect(hydrated.srcDoc).not.toContain("\\</body>");
    expect(hydrated.srcDoc).not.toContain("allow-same-origin");
    // A new directory has no placeholder Manual tokens; it offers to sync
    // the application's styles instead.
    expect(snapshot.tokens).toEqual([]);
    expect(snapshot.lint.checkedFiles).toEqual([created.file]);
  });

  it("keeps healthy frames available when sibling frames exceed render budgets", async () => {
    await initializeDesignDocument(root);
    const healthy = await createDesignFrame(root, { title: "Healthy" });
    const oversized = await createDesignFrame(root, { title: "Oversized" });
    const stylesheetHeavy = await createDesignFrame(root, {
      title: "Stylesheet heavy",
    });
    const directory = path.join(root, DESIGN_DIRECTORY_NAME);
    await writeFile(path.join(directory, "tokens.css"), TYPED_TOKENS);
    await writeFile(
      path.join(directory, oversized.file),
      `<!doctype html><html><head><meta name="zeros-frame" content="title=Oversized"></head><body><main data-oid="oversized">${"x".repeat(2 * 1024 * 1024)}</main></body></html>`,
      "utf8",
    );
    await writeFile(
      path.join(directory, stylesheetHeavy.file),
      `<!doctype html><html><head><meta name="zeros-frame" content="title=Stylesheet heavy">${'<link rel="stylesheet" href="./tokens.css">'.repeat(129)}</head><body><main data-oid="stylesheet-heavy">Heavy</main></body></html>`,
      "utf8",
    );

    const snapshot = await readDesignWorkspaceSnapshot(root);

    expect(snapshot.frames.map((frame) => frame.file)).toEqual([healthy.file]);
    expect(
      snapshot.lint.violations.filter(
        (violation) => violation.ruleId === "render-budget",
      ),
    ).toEqual([
      expect.objectContaining({ file: oversized.file, severity: "error" }),
      expect.objectContaining({
        file: stylesheetHeavy.file,
        severity: "error",
      }),
    ]);
    expect(snapshot.tokens.length).toBeGreaterThan(0);
  });

  it("blocks forms, nested frames, and workers in inline frame documents", async () => {
    await initializeDesignDocument(root);
    await createDesignFrame(root, { title: "Restricted frame" });

    const summary = (await readDesignWorkspaceSnapshot(root)).frames[0]!;
    const srcDoc = (await readDesignFrame(root, summary.file)).srcDoc;

    expect(srcDoc).toContain("form-action 'none'");
    expect(srcDoc).toContain("frame-src 'none'");
    expect(srcDoc).toContain("worker-src 'none'");
  });

  it("maps stable oids to exact parse5 source ranges for future surgical writes", async () => {
    await initializeDesignDocument(root);
    await writeFile(
      path.join(root, DESIGN_DIRECTORY_NAME, "page-1/offsets.html"),
      `<!doctype html>
<html data-oid="page">
  <body data-oid="body">
    <main data-oid="hero"><h1 data-oid="heading">Hello</h1></main>
  </body>
</html>`,
      "utf8",
    );

    const offsets = await readDesignElementOffsetMap(root, "page-1/offsets.html");
    const hero = offsets.find((entry) => entry.oid === "hero");
    const heading = offsets.find((entry) => entry.oid === "heading");

    expect(hero).toMatchObject({
      tag: "main",
      startLine: 4,
      startColumn: 5,
    });
    expect(heading?.startOffset).toBeGreaterThan(hero?.startOffset ?? 0);
    expect(heading?.endOffset).toBeLessThan(hero?.endOffset ?? Infinity);
    expect(heading?.startTag).toEqual(
      expect.objectContaining({
        startOffset: expect.any(Number),
        endOffset: expect.any(Number),
      }),
    );
  });

  it("changes the rendered source version when linked CSS changes", async () => {
    await initializeDesignDocument(root);
    await createDesignFrame(root, { title: "Styled" });
    const before = (await readDesignWorkspaceSnapshot(root)).frames[0]!;
    expect(
      await readDesignFrameRenderIdentity(root, before.file),
    ).toMatchObject({
      file: before.file,
      sourceVersion: before.sourceVersion,
    });
    await writeFile(
      path.join(root, DESIGN_DIRECTORY_NAME, "tokens.css"),
      "\n:root { --accent: var(--fg2); }\n",
      { flag: "a" },
    );

    const after = (await readDesignWorkspaceSnapshot(root)).frames[0]!;
    expect(after.modifiedAt).toBe(before.modifiedAt);
    expect(after.sourceVersion).not.toBe(before.sourceVersion);
    expect(
      (await readDesignFrameRenderIdentity(root, after.file)).sourceVersion,
    ).toBe(after.sourceVersion);

    await updateDesignFrameGeometry(root, after.file, {
      x: after.x,
      y: after.y,
      w: after.width + 1,
      h: after.height,
      z: after.z,
    });
    const resized = (await readDesignWorkspaceSnapshot(root)).frames[0]!;
    expect(resized.sourceVersion).not.toBe(after.sourceVersion);
  });

  it("does not inline or parse stylesheet symlinks that escape the design directory", async () => {
    await initializeDesignDocument(root);
    const directory = path.join(root, DESIGN_DIRECTORY_NAME);
    const outsideStyles = path.join(root, "outside-secret.css");
    await writeFile(
      outsideStyles,
      ":root { --outside-secret: should-not-leak; }",
      "utf8",
    );
    await symlink(outsideStyles, path.join(directory, "linked-secret.css"));
    await writeFile(
      path.join(directory, "page-1/linked.html"),
      '<!doctype html><html><head><link rel="stylesheet" href="../linked-secret.css"></head><body data-oid="body"></body></html>',
      "utf8",
    );

    const snapshot = await readDesignWorkspaceSnapshot(root);
    expect(
      (await readDesignFrame(root, snapshot.frames[0]!.file)).srcDoc,
    ).not.toContain("--outside-secret");

    await rm(path.join(directory, "tokens.css"));
    await symlink(outsideStyles, path.join(directory, "tokens.css"));
    expect(await readDesignTokens(root)).toEqual([]);
  });

  it("refuses explicit frame operations on symlinks", async () => {
    await initializeDesignDocument(root);
    const directory = path.join(root, DESIGN_DIRECTORY_NAME);
    const outsideFrame = path.join(root, "outside-secret.html");
    const outsideSource =
      '<!doctype html><html><head><meta name="zeros-frame" content="title=Outside"></head><body>private</body></html>';
    await writeFile(outsideFrame, outsideSource, "utf8");
    await symlink(outsideFrame, path.join(directory, "outside.html"));

    await expect(
      lintDesignDocument(root, "outside.html", { healOids: false }),
    ).rejects.toThrow("Design frame not found");
    await expect(
      renameDesignFrame(root, "outside.html", "Leaked"),
    ).rejects.toThrow("Design frame not found");
    await expect(
      readDesignElementOffsetMap(root, "outside.html"),
    ).rejects.toThrow("Design frame not found");
    await expect(
      updateDesignFrameGeometry(root, "outside.html", { x: 20 }),
    ).rejects.toThrow("Design frame not found");
    expect(await readFile(outsideFrame, "utf8")).toBe(outsideSource);
  });

  it("keeps observational snapshots from healing source or persisting auto-placement", async () => {
    await initializeDesignDocument(root);
    const directory = path.join(root, DESIGN_DIRECTORY_NAME);
    const source =
      '<!doctype html><html><head><meta name="zeros-frame" content="width=800,height=600,title=Remote"></head><body><main>Remote</main></body></html>';
    await writeFile(path.join(directory, "page-1/remote.html"), source, "utf8");
    const canvasBefore = await readFile(
      designDocumentMetadataPath(root, DESIGN_DIRECTORY_NAME),
      "utf8",
    );

    const snapshot = await readDesignWorkspaceSnapshot(root, {
      writeBack: false,
    });

    expect(snapshot.frames[0]?.file).toBe("page-1/remote.html");
    expect(
      snapshot.lint.violations.some((item) => item.ruleId === "oid-missing"),
    ).toBe(false);
    expect(await readFile(path.join(directory, "page-1/remote.html"), "utf8")).toBe(
      source,
    );
    expect(
      await readFile(
        designDocumentMetadataPath(root, DESIGN_DIRECTORY_NAME),
        "utf8",
      ),
    ).toBe(canvasBefore);
  });

  it("fails closed without replacing malformed canvas metadata", async () => {
    await initializeDesignDocument(root);
    const target = designDocumentMetadataPath(root, DESIGN_DIRECTORY_NAME);
    const malformed = 'format = "zeros-design"\n[document';
    await writeFile(target, malformed, "utf8");

    await expect(readDesignWorkspaceSnapshot(root)).rejects.toThrow();
    expect(await readFile(target, "utf8")).toBe(malformed);
  });

  it("preserves extension metadata when updating a frame", async () => {
    const frame = await createDesignFrame(root, { title: "Extensions" });
    const target = designDocumentMetadataPath(root, DESIGN_DIRECTORY_NAME);
    const original = parseCanvasFixture(await readFile(target, "utf8"));
    original.extension = { revision: 7 };
    original.frames[frame.file].extension = "geometry";
    original.frame_info[frame.file].extension = "frame";
    await writeFile(
      target,
      encodeCanvasFile(original, { version: 2 }),
    );
    await updateDesignFrameGeometry(root, frame.file, { x: 200 });
    const saved = parseCanvasFixture(await readFile(target, "utf8"));
    expect(saved.extension).toEqual(original.extension);
    expect(saved.frames[frame.file].extension).toBe("geometry");
    expect(saved.frame_info[frame.file].extension).toBe("frame");
  });

  it.each([null, [], { x: "bad", y: 0, w: 800, h: 600, z: 0 }])(
    "refuses malformed current frame geometry without rewriting it (%j)",
    async (geometry) => {
      const frame = await createDesignFrame(root);
      const target = designDocumentMetadataPath(root, DESIGN_DIRECTORY_NAME);
      const original = JSON.parse(await readFile(target, "utf8"));
      original.frames[Object.keys(original.frames)[0]] = geometry;
      const source = JSON.stringify(original);
      await writeFile(target, source);
      await expect(
        updateDesignFrameGeometry(root, frame.file, { x: 200 }),
      ).rejects.toThrow(/geometry/i);
      expect(await readFile(target, "utf8")).toBe(source);
    },
  );

  it("surgically updates inline styles and rejects stale or injected declarations", async () => {
    await initializeDesignDocument(root);
    const created = await createDesignFrame(root, { title: "Inspector" });
    const beforeSummary = (await readDesignWorkspaceSnapshot(root)).frames[0]!;
    const before = await readDesignFrame(root, beforeSummary.file);
    const sourceBefore = before.source;
    const main = before.tree[0];
    expect(main?.tag).toBe("main");

    const mutation = await updateDesignNodeStyles(root, {
      frame: created.file,
      nodeId: main!.oid!,
      sourceVersion: before.sourceVersion,
      styles: {
        padding: "32px",
        "background-color": "var(--bg2)",
      },
    });

    expect(mutation.changed).toBe(true);
    expect(mutation.frame.sourceVersion).not.toBe(before.sourceVersion);
    expect(mutation.frame.source).toBe(
      sourceBefore.replace(
        "background-color:#ffffff; opacity:1;", // check:ui ignore-line -- authored frame defaults.
        "background-color:var(--bg2); opacity:1; padding:32px;",
      ),
    );
    expect(
      mutation.lint.violations.filter((item) => item.severity === "error"),
    ).toEqual([]);

    const sourceAfter = mutation.frame.source;
    await expect(
      updateDesignNodeStyles(root, {
        frame: created.file,
        nodeId: main!.oid!,
        sourceVersion: before.sourceVersion,
        styles: { color: "red" },
      }),
    ).rejects.toThrow("changed before the mutation");
    await expect(
      updateDesignNodeStyles(root, {
        frame: created.file,
        nodeId: main!.oid!,
        sourceVersion: mutation.frame.sourceVersion,
        styles: { color: "red; position:fixed" },
      }),
    ).rejects.toThrow("Invalid CSS value");
    expect(
      await readFile(
        path.join(root, DESIGN_DIRECTORY_NAME, created.file),
        "utf8",
      ),
    ).toBe(sourceAfter);
  });

  it("allows a safe structured edit when an unrelated lint error already exists", async () => {
    await initializeDesignDocument(root);
    const created = await createDesignFrame(root, { title: "Legacy error" });
    const target = path.join(root, DESIGN_DIRECTORY_NAME, created.file);
    await writeFile(
      target,
      (await readFile(target, "utf8")).replace(
        "</body>",
        "<script>legacy()</script></body>",
      ),
    );
    const beforeSummary = (
      await readDesignWorkspaceSnapshot(root, {
        writeBack: false,
      })
    ).frames[0]!;
    const before = await readDesignFrame(root, beforeSummary.file, 4, {
      writeBack: false,
    });
    const main = before.tree[0]!;

    const mutation = await updateDesignNodeStyles(root, {
      frame: created.file,
      nodeId: main.oid!,
      sourceVersion: before.sourceVersion,
      styles: { padding: "24px" },
    });

    expect(mutation.changed).toBe(true);
    expect(mutation.frame.source).toContain("<script>legacy()</script>");
    expect(
      mutation.lint.violations.some(
        (violation) => violation.ruleId === "no-script",
      ),
    ).toBe(true);
  });

  it("does not treat oid healing as a newly introduced legacy error", async () => {
    await initializeDesignDocument(root);
    const created = await createDesignFrame(root, { title: "Legacy oid" });
    const target = path.join(root, DESIGN_DIRECTORY_NAME, created.file);
    await writeFile(
      target,
      (await readFile(target, "utf8")).replace(
        "</body>",
        '<img src="https://example.invalid/legacy.png" alt="Legacy"></body>',
      ),
    );
    const beforeSummary = (
      await readDesignWorkspaceSnapshot(root, {
        writeBack: false,
      })
    ).frames[0]!;
    const before = await readDesignFrame(root, beforeSummary.file, 4, {
      writeBack: false,
    });
    const main = before.tree[0]!;

    const mutation = await updateDesignNodeStyles(root, {
      frame: created.file,
      nodeId: main.oid!,
      sourceVersion: before.sourceVersion,
      styles: { padding: "32px" },
    });

    expect(mutation.changed).toBe(true);
    expect(mutation.frame.source).toContain("https://example.invalid");
  });

  it("sanitizes parser-decoded active content before composing a frame", async () => {
    await initializeDesignDocument(root);
    await writeFile(
      path.join(root, DESIGN_DIRECTORY_NAME, "page-1/encoded.html"),
      `<!doctype html><html><head><meta http-equiv="refresh" content="0;url=https://evil.invalid"><meta http-equiv="Content-Security-Policy" content="script-src *"></head><body>
<a data-oid="link" href="java&#x73;cript:alert(1)" oNcLiCk=alert(2)>Open</a>
<svg><a data-oid="svg-link" xlink:href="j&#x61;vascript:alert(4)">SVG</a></svg>
<iframe data-oid="frame" srcdoc="&lt;script&gt;alert(3)&lt;/script&gt;"></iframe>
<script>window.pwned = true</script></body></html>`,
      "utf8",
    );

    const rendered = (
      await readDesignFrame(root, "page-1/encoded.html", 4, { writeBack: false })
    ).srcDoc;

    expect(rendered).not.toMatch(/javascript\s*:/i);
    expect(rendered).not.toMatch(/\sonclick\s*=/i);
    expect(rendered).not.toMatch(/\sxlink:href\s*=/i);
    expect(rendered).not.toMatch(/\ssrcdoc\s*=/i);
    expect(rendered).not.toMatch(/<iframe\b/i);
    expect(rendered).not.toContain("window.pwned");
    expect(rendered).not.toMatch(/http-equiv=["']?refresh/i);
    expect(rendered.match(/Content-Security-Policy/g)).toHaveLength(1);
  });

  it("inlines stylesheets independent of attribute order and escapes raw-text closure", async () => {
    await initializeDesignDocument(root);
    const fixtureColor = "rgb(1, 2, 3)"; // check:ui ignore-line (authored CSS fixture)
    await writeFile(
      path.join(root, DESIGN_DIRECTORY_NAME, "ordered.css"),
      `.ordered { color: ${fixtureColor}; } /* </style><script>bad()</script> */`,
      "utf8",
    );
    await writeFile(
      path.join(root, DESIGN_DIRECTORY_NAME, "page-1/ordered.html"),
      '<!doctype html><html><head><link href="../ordered.css" media="all" rel="preload stylesheet"></head><body><main class="ordered" data-oid="root">Styled</main></body></html>',
      "utf8",
    );

    const rendered = (
      await readDesignFrame(root, "page-1/ordered.html", 4, { writeBack: false })
    ).srcDoc;
    expect(rendered).toContain(`color: ${fixtureColor}`);
    expect(rendered).toContain("<\\/style><script>bad()");
    expect(rendered).not.toContain("</style><script>bad()");
  });

  it("removes every non-raster data URL while retaining bounded image payloads", async () => {
    await initializeDesignDocument(root);
    await writeFile(
      path.join(root, DESIGN_DIRECTORY_NAME, "page-1/data-urls.html"),
      `<!doctype html><html><body><main data-oid="main">
<iframe data-oid="plain" src="data:text/plain,active"></iframe>
<img data-oid="svg" src="data:image/svg+xml,%3Csvg%20onload=alert(1)%3E">
<img data-oid="png" src="data:image/png;base64,iVBORw==">
</main></body></html>`,
      "utf8",
    );

    const rendered = (
      await readDesignFrame(root, "page-1/data-urls.html", 4, { writeBack: false })
    ).srcDoc;

    expect(rendered).not.toContain("data:text/plain");
    expect(rendered).not.toMatch(/\bsrc=["']data:image\/svg\+xml/i);
    expect(rendered).toContain("data:image/png;base64,iVBORw==");
  });

  it("serializes oid-healing lint with document mutations", async () => {
    await initializeDesignDocument(root);
    await createDesignFrame(root, { title: "Locked lint" });
    let release!: () => void;
    const blocker = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const holding = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const first = withDesignDocumentWrite(root, async () => {
      entered();
      await blocker;
    });
    await holding;

    let settled = false;
    const lint = lintDesignDocument(root).finally(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);

    release();
    await first;
    await expect(lint).resolves.toMatchObject({ healedOids: 0 });
  });

  it("edits direct text and appends healed safe HTML without reserializing the frame", async () => {
    await initializeDesignDocument(root);
    const created = await createDesignFrame(root, { title: "Checkout" });
    const beforeSummary = (await readDesignWorkspaceSnapshot(root)).frames[0]!;
    const before = await readDesignFrame(root, beforeSummary.file);
    const main = before.tree[0];
    const seededHeading = await writeDesignNodeHtml(root, {
      frame: created.file,
      nodeId: main!.oid!,
      sourceVersion: before.sourceVersion,
      mode: "append",
      html: "<h1>Checkout</h1>",
    });
    const heading = seededHeading.frame.tree[0]?.children[0];

    const textMutation = await setDesignNodeText(root, {
      frame: created.file,
      nodeId: heading!.oid!,
      sourceVersion: seededHeading.frame.sourceVersion,
      text: "Pay < securely & quickly",
    });
    expect(textMutation.frame.source).toContain(
      ">Pay &lt; securely &amp; quickly</h1>",
    );

    const htmlMutation = await writeDesignNodeHtml(root, {
      frame: created.file,
      nodeId: main!.oid!,
      sourceVersion: textMutation.frame.sourceVersion,
      mode: "append",
      html: "<button>Pay now</button>",
    });
    expect(htmlMutation.frame.source).toMatch(
      /<button data-oid="o-[^"]+">Pay now<\/button><\/main>/,
    );
    expect(htmlMutation.frame.nodeCount).toBe(
      seededHeading.frame.nodeCount + 1,
    );

    await expect(
      writeDesignNodeHtml(root, {
        frame: created.file,
        nodeId: main!.oid!,
        sourceVersion: htmlMutation.frame.sourceVersion,
        mode: "append",
        html: '<img src="https://example.com/tracker.png"><script>bad()</script>',
      }),
    ).rejects.toThrow("no-script");
    await expect(
      setDesignNodeText(root, {
        frame: created.file,
        nodeId: main!.oid!,
        sourceVersion: htmlMutation.frame.sourceVersion,
        text: "Would discard children",
      }),
    ).rejects.toThrow("contains element children");
  });

  it.each([
    { kind: "frame" as const, w: 390, h: 844 },
    { kind: "text" as const, w: 180, h: 32 },
  ])(
    "duplicates a $kind using its saved dimensions",
    async ({ kind, w, h }) => {
      const original = await createDesignFrame(root, {
        title: "Original",
        geometry: { w, h },
        ...(kind === "text"
          ? {
              seed: {
                kind,
                nodeId: "original-text",
                text: "Canvas text",
                fixedSize: true,
              },
            }
          : {}),
      });

      const copy = await duplicateDesignFrame(root, original.file);
      expect(copy).toMatchObject({ kind, width: w, height: h });

      await updateDesignFrameGeometry(root, original.file, {
        x: original.x,
        y: original.y,
        w: w + 40,
        h: h + 20,
        z: original.z,
      });
      const resizedCopy = await duplicateDesignFrame(root, original.file);
      expect(resizedCopy).toMatchObject({
        kind,
        width: w + 40,
        height: h + 20,
      });
      expect(await listDesignFrames(root)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ file: copy.file, width: w, height: h }),
          expect.objectContaining({
            file: resizedCopy.file,
            width: w + 40,
            height: h + 20,
          }),
        ]),
      );
    },
  );

  it("duplicates and deletes frames while keeping canvas state exact", async () => {
    await initializeDesignDocument(root);
    const original = await createDesignFrame(root, { title: "Receipt" });
    const copy = await duplicateDesignFrame(root, original.file);

    expect(copy.file).toBe("page-1/receipt-copy.html");
    expect(copy.title).toBe("Receipt copy");
    expect((await listDesignFrames(root)).map((frame) => frame.file)).toEqual([
      original.file,
      copy.file,
    ]);

    const source = await readFile(
      path.join(root, DESIGN_DIRECTORY_NAME, original.file),
      "utf8",
    );
    const deleted = await deleteDesignFrame(root, original.file);
    expect(deleted).toMatchObject({
      file: original.file,
      source,
      geometry: {
        x: original.x,
        y: original.y,
        w: original.width,
        h: original.height,
        z: original.z,
      },
    });
    expect((await listDesignFrames(root)).map((frame) => frame.file)).toEqual([
      copy.file,
    ]);
    await expect(
      readDesignElementOffsetMap(root, original.file),
    ).rejects.toThrow("Design frame not found");

    await restoreDesignFrame(root, deleted);
    expect(
      await readFile(
        path.join(root, DESIGN_DIRECTORY_NAME, original.file),
        "utf8",
      ),
    ).toBe(source);
    expect(
      (await listDesignFrames(root)).find(
        (frame) => frame.file === original.file,
      ),
    ).toMatchObject({
      x: original.x,
      y: original.y,
      width: original.width,
      height: original.height,
      z: original.z,
    });
  });

  it("refuses to restore a frame back over a file that already exists", async () => {
    await initializeDesignDocument(root);
    const frame = await createDesignFrame(root, { title: "Occupied" });
    const restorePoint = await captureDesignFrameRestorePoint(root, frame.file);

    // The frame is still on disk, so the atomic `wx` create must lose rather
    // than overwrite it — the same refusal the removed pre-check produced,
    // now without a stat-then-write window in between.
    await expect(restoreDesignFrame(root, restorePoint)).rejects.toThrow(
      `Design frame already exists: ${frame.file}`,
    );
    expect(
      await readFile(
        path.join(root, DESIGN_DIRECTORY_NAME, frame.file),
        "utf8",
      ),
    ).toBe(restorePoint.source);
  });

  it("discovers safe local image assets, inlines them for rendering, and inserts them by oid", async () => {
    await initializeDesignDocument(root);
    const created = await createDesignFrame(root, { title: "Gallery" });
    const directory = path.join(root, DESIGN_DIRECTORY_NAME);
    const assetFile = path.join(directory, "assets", "mark.png");
    await writeFile(assetFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    expect(await listDesignAssets(root)).toEqual([
      expect.objectContaining({
        path: "assets/mark.png",
        name: "mark.png",
        mimeType: "image/png",
        dataUrl: "data:image/png;base64,iVBORw==",
      }),
    ]);

    const before = (await readDesignWorkspaceSnapshot(root)).frames[0]!;
    const mutation = await insertDesignAsset(root, {
      frame: created.file,
      sourceVersion: before.sourceVersion,
      assetPath: "assets/mark.png",
      x: 48,
      y: 72,
    });
    expect(mutation.frame.source).toContain('src="../assets/mark.png"');
    expect(mutation.frame.source).toContain("left:48px; top:72px;");
    expect(mutation.frame.srcDoc).toContain(
      'src="data:image/png;base64,iVBORw=="',
    );

    const versionBeforeAssetEdit = mutation.frame.sourceVersion;
    await writeFile(assetFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01]));
    const afterAssetEdit = (await readDesignWorkspaceSnapshot(root)).frames[0]!;
    expect(afterAssetEdit.sourceVersion).not.toBe(versionBeforeAssetEdit);
  });

  it("inserts an asset into light content when a shadow root renders a main first", async () => {
    await initializeDesignDocument(root);
    const created = await createDesignFrame(root, { title: "Shell" });
    const directory = path.join(root, DESIGN_DIRECTORY_NAME);
    await writeFile(path.join(directory, "assets", "mark.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await writeFile(
      path.join(directory, created.file),
      '<!doctype html><html><head></head><body><app-shell data-oid="shell"><template shadowrootmode="open"><main>Shadow</main></template></app-shell><main data-oid="light">Light</main></body></html>',
    );

    const offsets = await readDesignElementOffsetMap(root, created.file);
    expect(offsets.filter((offset) => offset.shadow).map((offset) => offset.tag)).toEqual(["main"]);
    const frame = (await readDesignWorkspaceSnapshot(root)).frames.find((item) => item.file === created.file)!;
    const prepared = await prepareDesignAssetInsertion(root, {
      frame: created.file,
      sourceVersion: frame.sourceVersion,
      assetPath: "assets/mark.png",
      x: 0,
      y: 0,
    });
    expect(prepared.nodeId).toBe("light");
  });

  it("bounds repeated asset expansion before it can exhaust renderer memory", async () => {
    await initializeDesignDocument(root);
    const directory = path.join(root, DESIGN_DIRECTORY_NAME);
    await writeFile(
      path.join(directory, "assets", "large.png"),
      Buffer.alloc(1024 * 1024, 1),
    );
    const images = Array.from(
      { length: 13 },
      (_, index) => `<img data-oid="image-${index}" src="../assets/large.png">`,
    ).join("");
    await writeFile(
      path.join(directory, "page-1/bounded.html"),
      `<!doctype html><html><head><meta name="zeros-frame" content="width=800,height=600,title=Bounded"></head><body><main data-oid="main">${images}</main></body></html>`,
      "utf8",
    );

    await expect(
      readDesignFrame(root, "page-1/bounded.html", 4, { writeBack: false }),
    ).rejects.toThrow(/per-frame (?:inline budget|render limit)/);
  });
});
