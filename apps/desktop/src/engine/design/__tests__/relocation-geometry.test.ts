import { mutateDesignNodeDuplicateSource } from "@zeros/design-web";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium } from "@playwright/test";
import { expect, it } from "vitest";
import { captureDesignFrameRestorePoint, createDesignFrame, DESIGN_DIRECTORY_NAME, readDesignFrameRenderIdentity, restoreDesignFrameChanges, transferDesignNode } from "../document";
import { DESIGN_RUNTIME_SOURCE, type DesignRuntimeNodeDetails } from "@zeros/protocol/design-runtime";
import { designRelocationStyles } from "@zeros/protocol/design-relocation";
import { designNodeRelocation } from "../../../renderer/features/design-workspace/design-movement-geometry";

it("preserves all four painted corners and inherited appearance after a reflected affine extraction", async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), "zeros-relocation-geometry-"));
  const browser = await chromium.launch({ headless: true });
  try {
    const frame = await createDesignFrame(workspace);
    const source = '<!doctype html><html><head></head><body style="margin:0"><main style="position:relative;width:400px;height:400px;transform:rotate(30deg) scale(-2,3);color:navy;font-size:30px;--accent:red" data-oid="parent"><div data-oid="child" style="position:absolute;left:40px;top:60px;margin:20px 5px;width:100px;height:80px;transform:rotate(15deg);background:var(--accent)"><span data-oid="label">Keep</span></div></main></body></html>';
    await writeFile(path.join(workspace, DESIGN_DIRECTORY_NAME, frame.file), source);
    const page = await browser.newPage();
    const measure = async (html: string) => {
      await page.setContent(html);
      return page.evaluate(() => {
        const node = document.querySelector<HTMLElement>('[data-oid="child"]')!;
        const rect = node.getBoundingClientRect();
        const computed = getComputedStyle(node);
        const corners = [[0, 0], [100, 0], [100, 80], [0, 80]].map(([x, y]) => {
          const point = document.createElement("i");
          point.style.cssText = `position:absolute;left:${x}px;top:${y}px;width:0;height:0`;
          node.append(point);
          const box = point.getBoundingClientRect(); point.remove();
          return { x: box.x, y: box.y };
        });
        return { corners, rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height }, inheritedStyles: { color: computed.color, "font-size": computed.fontSize, "--accent": computed.getPropertyValue("--accent") }, background: computed.backgroundColor };
      });
    };
    const before = await measure(source);
    const [p, q, , s] = before.corners;
    const matrix = [(q.x - p.x) / 100, (q.y - p.y) / 100, (s.x - p.x) / 80, (s.y - p.y) / 80, p.x - before.rect.x, p.y - before.rect.y] as [number, number, number, number, number, number];
    const identity = await readDesignFrameRenderIdentity(workspace, frame.file);
    const result = await transferDesignNode(workspace, { frame: frame.file, sourceVersion: identity.sourceVersion, nodeId: "child", geometry: { x: before.rect.x, y: before.rect.y, w: before.rect.width, h: before.rect.height, z: 1 }, relocation: { width: 100, height: 80, matrix, inheritedStyles: before.inheritedStyles } });
    const saved = await captureDesignFrameRestorePoint(workspace, result.frame);
    const after = await measure(await readFile(path.join(workspace, DESIGN_DIRECTORY_NAME, result.frame), "utf8"));
    expect(after.inheritedStyles).toEqual(before.inheritedStyles);
    expect(after.background).toBe(before.background);
    for (let i = 0; i < 4; i++) {
      expect(Math.abs(after.corners[i].x + saved.geometry.x - before.corners[i].x)).toBeLessThan(0.5);
      expect(Math.abs(after.corners[i].y + saved.geometry.y - before.corners[i].y)).toBeLessThan(0.5);
    }
  } finally { await browser.close(); await rm(workspace, { recursive: true, force: true }); }
});

it("admits the complete runtime appearance through preview, extraction and exact undo within 64 styles", async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), "zeros-runtime-relocation-"));
  const browser = await chromium.launch({ headless: true });
  try {
    const frame = await createDesignFrame(workspace);
    const source = '<!doctype html><html><head><style>body{margin:0}td{border:4px solid red;width:40px;height:30px}</style></head><body><main data-oid="parent" style="position:relative;width:800px;height:600px;border-collapse:collapse;border-spacing:20px 15px;color:navy;font-size:30px;--accent:red"><div data-oid="child" style="position:absolute;left:70px;top:80px;right:12px;bottom:15px;width:240px;height:150px;margin:20px;margin-left:30px;background:var(--accent)"><table data-oid="table"><tbody data-oid="tbody"><tr data-oid="row"><td data-oid="cell-a">A</td><td data-oid="cell-b">B</td></tr></tbody></table></div></main></body></html>';
    const file = path.join(workspace, DESIGN_DIRECTORY_NAME, frame.file);
    await writeFile(file, source);
    const identity = await readDesignFrameRenderIdentity(workspace, frame.file);
    const beforePoint = await captureDesignFrameRestorePoint(workspace, frame.file);
    const page = await browser.newPage();
    await page.setContent(source);
    const details = await page.evaluate(({ runtime, sourceVersion }) => new Promise<DesignRuntimeNodeDetails>((resolve, reject) => {
      Object.assign(window, { __zerosDesignSourceVersion: sourceVersion });
      const channel = new MessageChannel();
      const pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
      let request = 0;
      const ask = (method: string, args: unknown) => new Promise((resolve, reject) => {
        const requestId = String(++request);
        pending.set(requestId, { resolve, reject });
        channel.port1.postMessage({ protocol: "zeros-design-runtime", version: 2, type: "request", sourceVersion, requestId, method, args });
      });
      Object.assign(window, { __relocationRequest: ask });
      const timeout = window.setTimeout(() => reject(new Error("Runtime measurement timed out")), 3000);
      channel.port1.onmessage = ({ data }) => {
        if (data.event === "ready") {
          void ask("getNodeDetails", { nodeId: "child", relocation: true }).then((value) => {
            window.clearTimeout(timeout);
            resolve(value as DesignRuntimeNodeDetails);
          }, reject);
        } else if (data.type === "response") {
          const reply = pending.get(data.requestId);
          pending.delete(data.requestId);
          if (reply) {
            if (data.ok) reply.resolve(data.result);
            else reply.reject(new Error(data.error?.message));
          }
        }
      };
      channel.port1.start();
      new Function(runtime)();
      window.postMessage({ protocol: "zeros-design-runtime", version: 2, type: "handshake", sourceVersion }, "*", [channel.port2]);
    }), { runtime: DESIGN_RUNTIME_SOURCE, sourceVersion: identity.sourceVersion });
    const measure = () => page.evaluate(() => {
      const child = document.querySelector<HTMLElement>('[data-oid="child"]')!;
      const table = document.querySelector<HTMLElement>('[data-oid="table"]')!;
      const style = getComputedStyle(table), rect = table.getBoundingClientRect(), root = child.getBoundingClientRect();
      return { borderCollapse: style.borderCollapse, borderSpacing: style.borderSpacing, width: rect.width, height: rect.height, localX: rect.x - root.x, localY: rect.y - root.y, color: style.color, fontSize: style.fontSize, background: getComputedStyle(child).backgroundColor };
    });
    const before = await measure();
    expect(details.relocationContext?.unsupported).toEqual([]);
    // Only what the layer's own context sets beyond its frame's body travels.
    const parent = await page.evaluate(() => {
      const style = getComputedStyle(document.querySelector('[data-oid="parent"]')!);
      return { color: style.color, "font-size": style.fontSize, "border-collapse": style.borderCollapse, "border-spacing": style.borderSpacing };
    });
    expect(details.relocationContext!.inheritedStyles).toMatchObject({ ...parent, "--accent": "red" });
    expect(parent).toMatchObject({ "font-size": "30px", "border-collapse": "collapse", "border-spacing": "20px 15px" });
    expect(Object.keys(details.relocationContext!.inheritedStyles).length).toBeLessThan(12);
    const relocation = designNodeRelocation(details, { x: 0, y: 0 });
    const styles = designRelocationStyles(relocation);
    expect(Object.keys(styles).length).toBeLessThanOrEqual(64);
    expect(styles["--accent"]).toBe("red");
    await page.evaluate(async (styles) => {
      const ask = (window as unknown as { __relocationRequest: (method: string, args: unknown) => Promise<unknown> }).__relocationRequest;
      await ask("previewLayout", { updates: [{ nodeId: "child", styles }], nodeIds: ["child"], children: false });
    }, styles);
    expect(await measure()).toEqual(before);
    await page.evaluate(async () => {
      const ask = (window as unknown as { __relocationRequest: (method: string, args: unknown) => Promise<unknown> }).__relocationRequest;
      await ask("clearPreviewStyles", { nodeId: "child" });
    });
    expect(await page.locator('[data-oid="child"]').evaluate((node) => ({ x: node.getBoundingClientRect().x, y: node.getBoundingClientRect().y }))).toEqual({ x: details.rect.x, y: details.rect.y });
    const result = await transferDesignNode(workspace, { frame: frame.file, sourceVersion: identity.sourceVersion, nodeId: "child", relocation, movementGuard: { sourceVersion: identity.sourceVersion, geometry: beforePoint.geometry }, geometry: { x: details.rect.x, y: details.rect.y, w: details.rect.width, h: details.rect.height, z: 1 } });
    const saved = await captureDesignFrameRestorePoint(workspace, result.frame);
    await page.setContent(saved.source);
    expect(await measure()).toEqual(before);
    expect(await page.locator('[data-oid="child"]').evaluate((node) => ({ x: node.getBoundingClientRect().x, y: node.getBoundingClientRect().y }))).toEqual({ x: 0, y: 0 });
    await restoreDesignFrameChanges(workspace, result.changes, "undo");
    expect(await readFile(file, "utf8")).toBe(source);
    const excessive = { ...details, relocationContext: { ...details.relocationContext!, inheritedStyles: { ...details.relocationContext!.inheritedStyles, ...Object.fromEntries(Array.from({ length: 60 }, (_, index) => [`--extra-${index}`, "red"])) } } };
    // A context beyond the bound carries its first values instead of refusing.
    expect(Object.keys(designRelocationStyles(designNodeRelocation(excessive, { x: 0, y: 0 }))).length).toBeLessThanOrEqual(64);
    await expect(transferDesignNode(workspace, { frame: frame.file, sourceVersion: identity.sourceVersion, nodeId: "child", relocation: { ...relocation, inheritedStyles: excessive.relocationContext.inheritedStyles }, geometry: { x: 0, y: 0, w: 240, h: 150, z: 1 } })).rejects.toThrow(/bounded|64|style/i);
    expect(await readFile(file, "utf8")).toBe(source);
  } finally {
    await browser.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

it("preserves the pasted card's inherited type without changing an existing card", async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), "zeros-copy-card-"));
  const browser = await chromium.launch({ headless: true });
  try {
    const from = await createDesignFrame(workspace);
    const to = await createDesignFrame(workspace);
    const source = '<!doctype html><html><head><style>[data-oid=page]{font-family:monospace;color:teal}' +
      '[data-oid=page] > .card{padding:12px}.card b{font-size:22px}@media print{[data-oid=page]{color:red}}</style></head>' +
      '<body><main data-oid="page" style="letter-spacing:3px"><section data-oid="card" class="card">' +
      '<style>.card b{word-spacing:6px}</style><b data-oid="title">A</b></section></main></body></html>';
    const target = '<!doctype html><html><head></head><body><section data-oid="card" class="card"><b data-oid="title">B</b></section></body></html>';
    await writeFile(path.join(workspace, DESIGN_DIRECTORY_NAME, from.file), source);
    await writeFile(path.join(workspace, DESIGN_DIRECTORY_NAME, to.file), target);
    const page = await browser.newPage();
    const measure = async (html: string, id: string) => {
      await page.setContent(html);
      return page.evaluate(layer => {
        const card = document.querySelector(`[data-oid="${layer}"]`)!;
        const { color, fontSize, fontFamily, letterSpacing, wordSpacing } = getComputedStyle(card.querySelector("b")!);
        return { color, fontSize, fontFamily, letterSpacing, wordSpacing, padding: getComputedStyle(card).padding };
      }, id);
    };
    const original = await measure(source, "card");
    const other = await measure(target, "card");
    await transferDesignNode(workspace, {
      frame: from.file, sourceVersion: (await readDesignFrameRenderIdentity(workspace, from.file)).sourceVersion,
      nodeId: "card", duplicateNodeId: "pasted", destinationFrame: to.file,
      destinationSourceVersion: (await readDesignFrameRenderIdentity(workspace, to.file)).sourceVersion,
      parentId: "::zeros-document-body", geometry: { x: 0, y: 0, w: 100, h: 80, z: 1 },
    });
    const saved = (await captureDesignFrameRestorePoint(workspace, to.file)).source;
    expect(await measure(saved, "card")).toEqual(other);
    expect(await measure(saved, "pasted")).toEqual(original);
    const again = mutateDesignNodeDuplicateSource(saved, "pasted", "another");
    expect(await measure(again, "another")).toEqual(original);
  } finally {
    await browser.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

it("keeps the cascade and child boundaries when a pasted layer travels again", async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), "zeros-paste-"));
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    const make = async (css: string, body: string) => {
      const { file } = await createDesignFrame(workspace);
      await writeFile(path.join(workspace, DESIGN_DIRECTORY_NAME, file),
        `<!doctype html><html><head><style>${css}</style></head><body>${body}</body></html>`);
      return file;
    };
    const from = await make(
      ".page .title{font-size:48px}.title{font-size:20px}.page > .card{padding:32px}.card{padding:8px}" +
      ".page > *{margin:16px}.card{color:teal}.page{.card{.title{word-spacing:5px}}}" +
      ":is(.page,.sheet) .card{border:2px solid red}:where(.page) .title{letter-spacing:2px}div .title{line-height:60px}",
      '<div class="page" data-oid="page"><section data-oid="card" class="card">' +
      '<span data-oid="title" class="title">Title</span><div data-oid="inner" class="card"></div></section></div>',
    );
    const to = await make(".card{padding:3px}.title{font-size:11px;word-spacing:1px}",
      '<main data-oid="dest"><section class="card"><span class="title">Other</span></section></main>');
    const third = await make("", '<main data-oid="dest"></main>');
    const version = async (file: string) => (await readDesignFrameRenderIdentity(workspace, file)).sourceVersion;
    const paste = async (frame: string, destinationFrame: string, nodeId: string, duplicateNodeId: string) =>
      transferDesignNode(workspace, { frame, destinationFrame, nodeId, duplicateNodeId, parentId: "dest",
        sourceVersion: await version(frame), destinationSourceVersion: await version(destinationFrame),
        geometry: { x: 0, y: 0, w: 120, h: 80, z: 1 } });
    const measure = async (file: string, selector: string) => {
      await page.setContent((await captureDesignFrameRestorePoint(workspace, file)).source);
      return page.locator(selector).evaluateAll(nodes => nodes.map(node => {
        const { color, fontSize, padding, margin, borderTopWidth, wordSpacing, letterSpacing, lineHeight } = getComputedStyle(node);
        return { color, fontSize, padding, margin, borderTopWidth, wordSpacing, letterSpacing, lineHeight };
      }));
    };
    const before = await measure(from, ".card, .title");
    const existing = await measure(to, ".card, .title");
    await paste(from, to, "card", "pasted");
    expect.soft(await measure(to, ".card, .title")).toEqual([...existing, ...before]);
    await paste(to, third, "pasted-title", "again");
    expect(await measure(third, ".title")).toEqual([before[1]]);
  } finally {
    await browser.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

it("pastes a row with its source position styles, including rules on its children", async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), "zeros-paste-row-"));
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const make = async (body: string) => {
      const { file } = await createDesignFrame(workspace);
      await writeFile(path.join(workspace, DESIGN_DIRECTORY_NAME, file), `<!doctype html><html><head></head><body>${body}</body></html>`);
      return file;
    };
    const row = (id: string) => `<div class="item" data-oid="${id}"><span data-oid="${id}-text">Row</span></div>`;
    const from = await make(`<style>
      .list > .item:first-child { background: gold }
      .list > .item:last-child { border-radius: 2px 20px }
      .item:only-child { color: red }
      .item:nth-child(even) { padding: 12px }
      .item:nth-last-child(2n + 1) span:first-child { letter-spacing: 3px }
      .item:first-of-type { font-size: 21px }
      .item:nth-of-type(2) { border: 4px solid black }
      .item:last-of-type { word-spacing: 5px }
    </style><section class="list" data-oid="list">${row("first")} <!-- gap --> ${row("middle")}<hr>${row("last")}</section>`);
    const version = async (file: string) => (await readDesignFrameRenderIdentity(workspace, file)).sourceVersion;
    const look = async (file: string, id: string) => {
      await page.setContent((await captureDesignFrameRestorePoint(workspace, file)).source);
      return page.locator(`[data-oid="${id}"]`).evaluate(node => {
        const { backgroundColor, borderRadius, color, padding, fontSize, borderWidth, wordSpacing } = getComputedStyle(node);
        return { backgroundColor, borderRadius, color, padding, fontSize, borderWidth, wordSpacing,
          letterSpacing: getComputedStyle(node.firstElementChild!).letterSpacing };
      });
    };
    for (const nodeId of ["middle", "first", "last"]) {
      const destinationFrame = await make('<main data-oid="dest"></main>');
      await transferDesignNode(workspace, { frame: from, destinationFrame, nodeId, duplicateNodeId: "pasted", parentId: "dest",
        sourceVersion: await version(from), destinationSourceVersion: await version(destinationFrame),
        geometry: { x: 0, y: 0, w: 120, h: 80, z: 1 } });
      expect.soft(await look(destinationFrame, "pasted"), nodeId).toEqual(await look(from, nodeId));
    }
  } finally {
    await browser.close();
    await rm(workspace, { recursive: true, force: true });
  }
});
