import { expect } from "@playwright/test";
import { designCanvasPoint, editLayer, openLayersDrawer, pressDesignScrub } from "./ui-smoke-design-helpers.mjs";

async function openDesign(page) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(
    `${new URL(page.url()).origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html`,
    { waitUntil: "networkidle" },
  );
  await openLayersDrawer(page);
  // Previous workbench scenarios persist their camera. Keep each gesture's
  // hit targets on screen regardless of that caller's viewport and framing.
  await page.evaluate(async () => {
    const { useDesignWorkspaceUiStore } =
      await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-ui.ts");
    useDesignWorkspaceUiStore.getState().setViewport("ws_design_harness", {
      zoom: 0.25,
      panX: 64,
      panY: 96,
    });
  });
  await editLayer(page, page.locator('[data-design-layer-id="home-heading"]'));
  await expect(
    page.getByRole("textbox", { name: "Size", exact: true }),
  ).toHaveValue("88");
}

const styleWrites = (page) =>
  page.evaluate(
    () =>
      (window.__zerosHarnessDesignShortcutOperations ?? []).filter(
        (op) => op === "style:end",
      ).length,
  );

export async function runDesignCameraHandoffSmoke({ page, check }) {
  await openDesign(page);
  const canvas = page.locator("[data-design-canvas-viewport]");
  const point = await designCanvasPoint(page, { empty: true });
  const camera = () =>
    page.locator("[data-design-canvas-world]").evaluate((world) => {
      const matrix = new DOMMatrix(getComputedStyle(world).transform);
      return { zoom: matrix.a, panX: matrix.e, panY: matrix.f };
    });
  const nearCamera = (value) =>
    Object.fromEntries(
      Object.entries(value).map(([key, number]) => [
        key,
        expect.closeTo(number, 3),
      ]),
    );
  const injectWheelBeforePan = () =>
    canvas.evaluate((element) => {
      element.addEventListener(
        "pointerdown",
        (event) => {
          // Dispatch in the same task so the hand begins before wheel's 80ms store
          // settlement, regardless of the test runner's transport latency.
          element.dispatchEvent(
            new WheelEvent("wheel", {
              bubbles: true,
              cancelable: true,
              ctrlKey: true,
              deltaY: -40,
              clientX: event.clientX,
              clientY: event.clientY,
            }),
          );
          const world = element.querySelector("[data-design-canvas-world]");
          const matrix = new DOMMatrix(getComputedStyle(world).transform);
          window.__zerosCameraHandoffStart = {
            zoom: matrix.a,
            panX: matrix.e,
            panY: matrix.f,
          };
        },
        { capture: true, once: true },
      );
    });
  await page.mouse.move(point.x, point.y);
  await injectWheelBeforePan();
  await page.mouse.down({ button: "middle" });
  const start = await page.evaluate(() => window.__zerosCameraHandoffStart);
  await page.mouse.move(point.x + 60, point.y + 30);
  await expect
    .poll(camera)
    .toEqual(
      nearCamera({ ...start, panX: start.panX + 60, panY: start.panY + 30 }),
    );
  await page.mouse.up({ button: "middle" });
  await page.waitForTimeout(120);
  expect(await camera()).toEqual(
    nearCamera({ ...start, panX: start.panX + 60, panY: start.panY + 30 }),
  );

  await injectWheelBeforePan();
  await page.mouse.down({ button: "middle" });
  const cancelStart = await page.evaluate(
    () => window.__zerosCameraHandoffStart,
  );
  await page.mouse.move(point.x + 110, point.y + 50);
  await page.keyboard.press("Escape");
  await page.mouse.up({ button: "middle" });
  await expect.poll(camera).toEqual(nearCamera(cancelStart));
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const { designWorkspaceView } =
          await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-ui.ts");
        const { zoom, panX, panY } = designWorkspaceView("ws_design_harness");
        return { zoom, panX, panY };
      }),
    )
    .toEqual(nearCamera(cancelStart));
  check(
    "hand panning continues the painted wheel camera and Escape restores that exact camera",
    true,
  );
}

export async function runDesignInspectorScrubIntegritySmoke({ page, check }) {
  await openDesign(page);
  // W shows the measured number; its sizing word keeps the mode.
  const width = page.getByRole("textbox", { name: "W", exact: true });
  const widthSizing = page.getByRole("button", { name: /^Width sizing: / });
  await expect(width).toHaveValue("900");
  await expect(widthSizing).toHaveAccessibleName("Width sizing: Fill");
  await page.getByRole("button", { name: "Scrub W", exact: true }).click();
  await expect(width).toHaveValue("900");
  await expect(widthSizing).toHaveAccessibleName("Width sizing: Fill");
  expect(await styleWrites(page)).toBe(0);

  const size = page.getByRole("textbox", { name: "Size", exact: true });
  const scrub = page.getByRole("button", { name: "Scrub Size", exact: true });
  await scrub.scrollIntoViewIfNeeded();
  for (const cancellation of ["escape", "blur", "capture"]) {
    const start = await pressDesignScrub(page, scrub);
    await page.mouse.move(start.x + 24, start.y);
    await expect(size).toHaveValue("112");
    if (cancellation === "escape") await page.keyboard.press("Escape");
    else if (cancellation === "blur")
      await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    else await scrub.dispatchEvent("lostpointercapture", { pointerId: 1 });
    await page.mouse.up();
    await expect(size).toHaveValue("88");
    expect(await styleWrites(page)).toBe(0);
  }
  const start = await pressDesignScrub(page, scrub);
  await page.mouse.move(start.x + 12, start.y);
  await page.mouse.up();
  await expect(size).toHaveValue("100");
  await expect.poll(() => styleWrites(page)).toBe(1);
  check(
    "inspector scrub clicks preserve Fill/Hug; cancelled drags restore the value without a write",
    true,
  );
}

export async function runDesignMarqueeSelectionRaceSmoke({ page, check }) {
  await openDesign(page);
  const frame = await page
    .locator('[data-design-frame="home.html"]')
    .boundingBox();
  await page.evaluate(async () => {
    const { designFrameRuntime } =
      await import("/apps/desktop/src/renderer/platform/bridge/design-frame-runtime.ts");
    const runtime = designFrameRuntime("ws_design_harness", "home.html");
    const inspect = runtime.getElementsInRect.bind(runtime);
    runtime.getElementsInRect = async (...args) => {
      runtime.getElementsInRect = inspect;
      const details = await inspect(...args);
      return new Promise((resolve) => {
        window.__zerosReleaseMarquee = () => resolve(details);
      });
    };
  });
  await page.mouse.move(frame.x + frame.width - 8, frame.y + frame.height - 8);
  await page.mouse.down();
  await page.mouse.move(frame.x + 8, frame.y + 8, {
    steps: 3,
  });
  await page.mouse.up();
  await expect
    .poll(() => page.evaluate(() => typeof window.__zerosReleaseMarquee))
    .toBe("function");
  await editLayer(page, page.locator('[data-design-layer-id="home-copy"]'));
  await page.evaluate(async () => {
    window.__zerosReleaseMarquee();
    await new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve)),
    );
  });
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const { designWorkspaceView } =
          await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-ui.ts");
        return designWorkspaceView("ws_design_harness").selectedNodeIds;
      }),
    )
    .toEqual(["home-copy"]);
  check(
    "a delayed marquee result cannot replace a newer Layers selection",
    true,
  );
}

/** An edit made the frame load again, and an undo brought its generation back
 * before the new document was shown. */
export async function runDesignAbandonedReplacementSmoke({ page, check }) {
  await openDesign(page);
  const painted = () => page.frameLocator('[data-design-frame="home.html"] iframe[data-design-document-buffer="displayed"]')
    .locator('[data-oid="home-heading"]').evaluate((node) => getComputedStyle(node).opacity).catch(() => null);
  for (const edit of ["shown", "taken over"]) for (const replacement of ["mounted", "connected"]) {
    const reached = await page.evaluate(async ([edit, replacement]) => {
      const id = "ws_design_harness", file = "home.html", base = "/apps/desktop/src/renderer/";
      const { designFrameDocumentCache, designWorkspaceSnapshotCache } = await import(`${base}features/design-workspace/state/design-workspace-cache.ts`);
      const { designFrameRuntime } = await import(`${base}platform/bridge/design-frame-runtime.ts`);
      const before = designWorkspaceSnapshotCache.peekSnapshot(id).data;
      const { sourceVersion } = before.frames.find((frame) => frame.file === file);
      window.__zerosNextGeneration = (window.__zerosNextGeneration ?? 0) + 1;
      const next = String(window.__zerosNextGeneration).padStart(24, "c");
      const key = [...designFrameDocumentCache.keys()].find((entry) => entry.includes(file) && entry.includes(sourceVersion));
      const authored = designFrameDocumentCache.peekSnapshot(key).data;
      designFrameDocumentCache.setData(key.replace(sourceVersion, next), { ...authored, sourceVersion: next, srcDoc: authored.srcDoc.replaceAll(sourceVersion, next) });
      const runtime = designFrameRuntime(id, file);
      if (edit === "shown") await runtime.previewStyles("home-heading", { opacity: "0.5" });
      else void runtime.commitStyles([{ nodeId: "home-heading", styles: { opacity: "0.5" } }], next).catch(() => {});
      designWorkspaceSnapshotCache.setData(id, { ...before, frames: before.frames.map((frame) => frame.file === file ? { ...frame, sourceVersion: next } : frame) });
      const there = () => replacement === "mounted"
        ? document.querySelector(`[data-design-frame="${file}"] iframe[data-design-document-buffer="incoming"]`) !== null
        : designFrameRuntime(id, file) !== runtime;
      const until = performance.now() + 5_000;
      while (!there() && performance.now() < until) await new Promise((resolve) => setTimeout(resolve, 0));
      const reached = there();
      designWorkspaceSnapshotCache.setData(id, before);
      return reached;
    }, [edit, replacement]);
    await expect.poll(painted).toBe("1");
    await expect.poll(() => page.evaluate(async () => {
      const { designFrameRuntime } = await import("/apps/desktop/src/renderer/platform/bridge/design-frame-runtime.ts");
      return designFrameRuntime("ws_design_harness", "home.html")?.sourceVersion;
    })).toBe("a".repeat(24));
    check(`an undo that overtakes a ${replacement} replacement also takes back an edit that was ${edit}`, reached);
  }
  // A document that has to load again: the undo went back to one that doesn't
  // answer, or the next generation couldn't be read the first time.
  for (const [name, unanswered] of [["one that doesn't answer", true], ["one whose replacement failed once", false]]) {
    const result = await page.evaluate(async (unanswered) => {
      const id = "ws_design_harness", file = "home.html", base = "/apps/desktop/src/renderer/";
      const { designFrameDocumentCache, designWorkspaceSnapshotCache } = await import(`${base}features/design-workspace/state/design-workspace-cache.ts`);
      const { designFrameRuntime } = await import(`${base}platform/bridge/design-frame-runtime.ts`);
      const { getActiveBridge } = await import(`${base}platform/bridge/active-bridge.ts`);
      const documents = `[data-design-frame="${file}"] iframe`;
      const shown = () => document.querySelector(`${documents}[data-design-document-ready]`);
      const before = designWorkspaceSnapshotCache.peekSnapshot(id).data;
      const { sourceVersion } = before.frames.find((frame) => frame.file === file);
      const next = (unanswered ? "d" : "e").repeat(24);
      const key = [...designFrameDocumentCache.keys()].find((entry) => entry.includes(file) && entry.includes(sourceVersion));
      const authored = designFrameDocumentCache.peekSnapshot(key).data;
      const changed = { ...authored, sourceVersion: next, srcDoc: authored.srcDoc.replaceAll(sourceVersion, next) };
      const generation = (value) => designWorkspaceSnapshotCache.setData(id, { ...before, frames: before.frames.map((frame) => frame.file === file ? { ...frame, sourceVersion: value } : frame) });
      const runtime = designFrameRuntime(id, file), first = shown();
      const bridge = getActiveBridge(), request = bridge.request;
      const until = performance.now() + 15_000;
      let failed = 0;
      try {
        if (unanswered) {
          designFrameDocumentCache.setData(key.replace(sourceVersion, next), changed);
          runtime.restoreGeneration = runtime.getSnapshot = () => Promise.reject(new Error("The document does not answer."));
        } else bridge.request = async (message, ...args) => {
          if (message.op === "design.snapshot") return { type: "WORKSPACE_RESPONSE", result: { snapshot: designWorkspaceSnapshotCache.peekSnapshot(id).data } };
          if (message.op !== "design.frame" || message.params.frame !== file) return request.call(bridge, message, ...args);
          if (failed) return { type: "WORKSPACE_RESPONSE", result: { frame: changed } };
          failed += 1;
          throw new Error("Frame is temporarily unavailable.");
        };
        generation(next);
        if (unanswered) {
          while (!document.querySelector(`${documents}[data-design-document-buffer="incoming"]`) && performance.now() < until) await new Promise((resolve) => setTimeout(resolve, 0));
          generation(sourceVersion);
        }
        let blank = 0;
        while ((shown() === first || !shown()) && performance.now() < until) {
          if (!shown()) blank += 1;
          await new Promise((resolve) => requestAnimationFrame(resolve));
        }
        return { blank, failed, replaced: first !== null && shown() !== null && shown() !== first && designFrameRuntime(id, file) !== runtime,
          sourceVersion: designFrameRuntime(id, file)?.sourceVersion === (unanswered ? sourceVersion : next), documents: document.querySelectorAll(documents).length };
      } finally {
        bridge.request = request;
        generation(sourceVersion);
      }
    }, unanswered);
    check(`a frame stays on the canvas while its document loads again: ${name}`,
      result.blank === 0 && result.replaced && result.sourceVersion && result.documents === 1 && (unanswered || result.failed > 0), JSON.stringify(result));
    await expect.poll(() => page.evaluate(async () => {
      const { designFrameRuntime } = await import("/apps/desktop/src/renderer/platform/bridge/design-frame-runtime.ts");
      return designFrameRuntime("ws_design_harness", "home.html")?.sourceVersion;
    })).toBe("a".repeat(24));
  }
}

/** A field paints its frame before the save; the undo arrives with the save. */
export async function runDesignFrameFieldUndoSmoke({ page, check }) {
  await page.setViewportSize({ width: 1440, height: 900 });
  // A page reopened from its saved state holds edits back until it is ready.
  await page.evaluate(() => localStorage.clear());
  await page.goto(`${new URL(page.url()).origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html?layoutGestures&measureManipulation&engineDelayMs=60`, { waitUntil: "networkidle" });
  await page.evaluate(async () => {
    const base = "/apps/desktop/src/renderer/features/design-workspace/state/";
    const { selectDesignTargets } = await import(`${base}design-selection.ts`);
    await selectDesignTargets({ workspaceId: "ws_design_harness", folder: "/fixture", targets: [{ frame: "home.html" }] });
  });
  const place = () => page.locator('[data-design-frame="home.html"]').evaluate(({ style }) => [style.left, style.width]);
  const settled = () => page.evaluate(async () => {
    const { hasPendingDesignEdits } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-cache.ts");
    return !hasPendingDesignEdits("ws_design_harness");
  });
  const before = await place();
  for (const [name, value, painted] of [["W", "1000", [before[0], "1000px"]], ["X", "40", ["40px", before[1]]]]) {
    const field = page.getByRole("textbox", { name, exact: true });
    await expect(field).toBeVisible();
    const known = await field.inputValue();
    await field.fill(value);
    await field.press("Enter");
    await expect.poll(place).toEqual(painted);
    await page.locator("[data-design-canvas-viewport]").focus();
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(settled).toBe(true);
    await expect.poll(place).toEqual(before);
    await expect(field).toHaveValue(known);
    check(`an undo that overtakes the save of a frame's ${name} field also takes back its picture and its number`, true);
  }
  const width = page.getByRole("textbox", { name: "W", exact: true });
  const known = await width.inputValue();
  for (const value of ["1000", known]) {
    await width.fill(value);
    await width.press("Enter");
  }
  await expect.poll(settled).toBe(true);
  await expect.poll(place).toEqual(before);
  await expect(width).toHaveValue(known);
  check("a value typed back while the new one is still being saved is a change too", true);
  await page.evaluate(() => localStorage.clear());
}

/** Escape gives the keys to the canvas with the next picture, which may be
 * late. A field that is typed in by then keeps them. */
export async function runDesignFieldEscapeSmoke({ page, check }) {
  await openDesign(page);
  const canvas = page.locator("[data-design-canvas-viewport]");
  const field = page.getByRole("textbox", { name: "Size", exact: true });
  await field.click();
  await page.keyboard.press("Escape");
  await expect(canvas).toBeFocused();
  await page.evaluate(() => {
    const later = [], native = window.requestAnimationFrame;
    window.requestAnimationFrame = (callback) => later.push(callback);
    window.__zerosPaintLate = () => {
      window.requestAnimationFrame = native;
      for (const callback of later) callback(performance.now());
    };
  });
  await field.focus();
  await page.keyboard.press("Escape");
  await field.focus();
  await page.evaluate(() => window.__zerosPaintLate());
  await expect(field).toBeFocused();
  check("Escape gives the keys to the canvas, but never out of a field typed in by then", true);
}

/** Taking hold of another layer closes the field somebody types in. The words
 * are saved and drawn anew while the pointer already drags. */
export async function runDesignDragAfterTypingSmoke({ page, check }) {
  await page.goto(`${new URL(page.url()).origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html?autoLayout&measureManipulation&engineDelayMs=80`, { waitUntil: "networkidle" });
  await openLayersDrawer(page);
  const frame = page.locator('[data-design-frame="home.html"]');
  const runtime = frame.frameLocator('iframe[data-design-document-buffer="displayed"]');
  const layer = (name) => runtime.locator(`[data-oid="home-${name}"]`);
  const editor = page.locator("[data-design-inline-text-editor]");
  await layer("copy").waitFor();
  for (const [name, leave] of [["heading", null], ["action", "Escape"]]) {
    await page.locator('[data-design-sidebar-panel] [data-design-layer-id="home-copy"]').click();
    await page.locator("[data-design-canvas-viewport]").focus();
    await page.keyboard.press("Enter");
    await expect(editor).toBeFocused();
    await page.keyboard.press("ControlOrMeta+End");
    await page.keyboard.type(` ${name}`);
    const before = await layer(name).boundingBox();
    const x = before.x + before.width / 2, y = before.y + before.height / 2;
    if (leave) await page.keyboard.press(leave);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y + 40, { steps: 5 });
    await page.mouse.up();
    await expect(layer("copy")).toContainText(name);
    await expect.poll(async () => Math.round(((await layer(name).boundingBox())?.y ?? 0) - before.y)).toBe(40);
  }
  check("a layer dragged right after typing in another one goes along, and the words are saved", true);
  await page.locator('[data-design-sidebar-panel] [data-design-layer-id="home-copy"]').click();
  await page.locator("[data-design-canvas-viewport]").focus();
  await page.keyboard.press("Enter");
  await expect(editor).toBeFocused();
  await page.keyboard.type("Frame");
  await page.keyboard.press("Escape");
  const before = await frame.boundingBox(), label = await frame.locator("[data-design-frame-label]").boundingBox();
  await page.mouse.move(label.x + 8, label.y + label.height / 2);
  await page.mouse.down();
  await page.mouse.move(label.x + 48, label.y + label.height / 2, { steps: 5 });
  await page.mouse.up();
  await expect(layer("copy")).toContainText("Frame");
  await page.waitForTimeout(400);
  await expect.poll(async () => Math.round((await frame.boundingBox()).x - before.x)).toBe(40);
  await expect(page.locator("[data-sonner-toast]")).toHaveCount(0);
  check("so does its frame", true);
}

/** With slow saves, as in the cloud, an undo is on its way for a while. */
export async function runDesignDragAfterUndoSmoke({ page, check }) {
  const ID = "ws_design_harness";
  const layer = (name) => page.locator('[data-design-frame="home.html"] iframe[data-design-document-buffer="displayed"]').contentFrame().locator(`[data-oid="home-${name}"]`);
  const left = () => page.evaluate(() => new DOMParser().parseFromString(window.__zerosHarnessHomeSource(), "text/html").querySelector('[data-oid="home-action"]').style.left);
  // The undo before the change is saved, and while it lands.
  for (const [key, delay, ...gaps] of [["ArrowDown", 300, 0, 60], ["ControlOrMeta+d", 80, 200, 215]]) for (const gap of gaps) {
    await page.goto(`${new URL(page.url()).origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html?autoLayout&layoutGestures&measureManipulation&newDesignTab&panelClosed&engineDelayMs=${delay}`, { waitUntil: "networkidle" });
    const box = await layer("action").boundingBox();
    const from = { x: box.x + box.width / 2, y: box.y + box.height / 2 }, before = await left();
    await page.evaluate((id) => window.__zerosHarnessDesignSurface.ui.getState().setSelection(id, "home.html", "home-heading"), ID);
    await page.locator('[data-design-element-overlay="home-heading"]').waitFor();
    await page.locator("[data-design-canvas-viewport]").focus();
    await page.keyboard.press(key);
    await page.waitForTimeout(60);
    await page.keyboard.press("ControlOrMeta+z");
    await page.waitForTimeout(gap);
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(from.x + 16, from.y + 20, { steps: 3 });
    await page.mouse.up();
    await expect.poll(left).not.toBe(before);
    await expect(page.locator("[data-sonner-toast]")).toHaveCount(0);
    await expect.poll(() => page.evaluate((id) => window.__zerosHarnessDesignSurface.ui.getState().byWorkspace[id].selectedNodeId, ID)).toBe("home-action");
  }
  check("a layer dragged right after an undo goes along, however slow the saves are", true);
}

/** A second text is typed in, or the same one again, while the words of the
 * first are being saved and the frame loads anew. */
export async function runDesignTypingOnSmoke({ page, check }) {
  const { origin } = new URL(page.url());
  const open = async (query) => {
    await page.goto(`${origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html?autoLayout&layoutGestures&measureManipulation${query}`, { waitUntil: "networkidle" });
    await layer("copy").waitFor();
  };
  const loaded = page.locator('[data-design-frame="home.html"] iframe[data-design-document-buffer="displayed"]');
  const layer = (name) => loaded.contentFrame().locator(`[data-oid="home-${name}"]`);
  const editor = page.locator('[data-design-inline-text-editor][aria-busy="false"]');
  const version = () => loaded.getAttribute("data-design-document-source-version");
  const select = (name) => page.evaluate(async (nodeId) => {
    const { selectDesignTargets } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-selection.ts");
    const { useDesignRuntimeStore } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-runtime-store.ts");
    const workspaceId = "ws_design_harness", { folder } = useDesignRuntimeStore.getState().byWorkspace[workspaceId];
    await selectDesignTargets({ workspaceId, folder, targets: [{ frame: "home.html", nodeId }] });
    document.querySelector("[data-design-canvas-viewport]").focus();
  }, `home-${name}`);
  const type = async (words) => {
    await expect(page.locator("[data-design-canvas-viewport]")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(editor).toBeFocused();
    await page.keyboard.type(words);
  };
  await open("&engineDelayMs=200");
  const before = await version();
  await select("copy");
  await type(" one");
  await page.keyboard.press("Escape");
  await type(" two");
  await page.keyboard.press("Escape");
  await select("action");
  await type(" three");
  await expect.poll(version).not.toBe(before);
  await expect(layer("copy")).toHaveText("Copy one two");
  await expect(editor).toBeFocused();
  await expect(layer("action")).toHaveCSS("-webkit-text-fill-color", "rgba(0, 0, 0, 0)");
  check("a text typed in while the frame loads the words before it is shown once", true);
  await page.keyboard.press("Escape");
  await expect(editor).toHaveCount(0);
  await expect(layer("action")).toHaveText("Action three");
  await expect(layer("action")).not.toHaveCSS("-webkit-text-fill-color", "rgba(0, 0, 0, 0)");
  check("words typed in the same text again, or in the next one, before the first are saved are kept", true);
  // Not every undo comes before the document with the words is shown.
  await open("&newDesignTab&panelClosed&engineDelayMs=80");
  for (let round = 0; round < 4; round++) {
    await select("action");
    await type(" four");
    await page.keyboard.press("Escape");
    await page.keyboard.press("ControlOrMeta+z");
    await expect(editor).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => window.__zerosHarnessHomeSource().includes("four"))).toBe(false);
    await expect(layer("action")).toHaveText("Action");
    await expect(layer("action")).not.toHaveCSS("-webkit-text-fill-color", "rgba(0, 0, 0, 0)");
  }
  check("an undo right after typing takes the words off the canvas too", true);
  // Not one key waits for the canvas here, on a computer and in the cloud.
  const saved = () => page.evaluate(async () => {
    const cache = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-cache.ts");
    return !cache.hasPendingDesignEdits("ws_design_harness") && !cache.designHistoryRunning("ws_design_harness");
  });
  const quick = async (words) => {
    await page.keyboard.press("Enter");
    await page.keyboard.type(words);
    await page.keyboard.press("Escape");
  };
  for (const query of ["&engineDelayMs=80", "&newDesignTab&panelClosed&engineDelayMs=300"]) {
    await open(query);
    await select("action");
    await type(" one");
    await page.keyboard.press("Escape");
    await expect.poll(saved).toBe(true);
    await page.keyboard.press("ControlOrMeta+z");
    await quick(" two");
    await expect.poll(saved).toBe(true);
    await expect(layer("action")).toHaveText("Action two");
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(saved).toBe(true);
    await page.keyboard.press("ControlOrMeta+Shift+z");
    await quick(" three");
    await quick(" 4");
    await quick(" 5");
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(saved).toBe(true);
    await expect(layer("action")).toHaveText("Action two three 4");
    await expect(editor).toHaveCount(0);
  }
  check("no word is lost or comes back when typing follows undo, redo or Escape at once", true);
  await open("&newDesignTab&panelClosed&engineDelayMs=300");
  await select("action");
  await type(" new");
  await page.keyboard.press("Escape");
  await page.keyboard.press("ControlOrMeta+z");
  await type(" two");
  await page.keyboard.press("Escape");
  await expect(editor).toHaveCount(0);
  await expect(layer("action")).toHaveText("Action two");
  check("words taken back stay away when typing goes on during the undo", true);
  await select("action");
  await type(" five");
  // The pretend agent can only write a file that no save is about to replace.
  await expect.poll(() => page.evaluate(() => window.__zerosHarnessHomeSource())).toMatch(/>Action two</);
  await page.evaluate(() => window.__zerosHarnessWriteHome((source) => source.replace(">Heading<", ">Agent<")));
  await expect(layer("heading")).toHaveText("Agent");
  await expect(layer("action")).toHaveCSS("-webkit-text-fill-color", "rgba(0, 0, 0, 0)");
  await page.keyboard.type(" six");
  await page.keyboard.press("Escape");
  await expect(editor).toHaveCount(0);
  await expect(layer("action")).toHaveText("Action two five six");
  await expect(layer("heading")).toHaveText("Agent");
  check("words typed while an agent writes the same frame are saved beside its change", true);
  // A frame that loads anew has no document to show and no layers read.
  await page.evaluate(async () => {
    const { useDesignRuntimeStore } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-runtime-store.ts");
    useDesignRuntimeStore.getState().dropFrameDetails("ws_design_harness", "home.html");
  });
  await page.keyboard.press("Enter");
  await page.keyboard.type(" and");
  await expect(editor).toHaveText("Action two five six and");
  check("Enter and the first letters open a text whose layer is still being read", true);
  await page.locator('[data-design-frame="home.html"]').evaluate(async (frame) => {
    for (const ready of ["data-design-document-ready", "data-design-frame-pixels-ready"]) for (const shown of frame.querySelectorAll(`[${ready}]`)) {
      shown.removeAttribute(ready);
      setTimeout(() => shown.setAttribute(ready, ""), 150);
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  });
  await page.keyboard.type(" on");
  await expect(editor).toHaveText("Action two five six and on");
  await page.keyboard.press("Escape");
  await expect(editor).toHaveCount(0);
  await expect(layer("action")).toHaveText("Action two five six and on");
  check("a text field stays while its frame loads anew", true);
  // Hiding is on the canvas only, so no document the frame loads knows of it.
  for (const shown of [false, true]) {
    await select("copy");
    await page.keyboard.press("Shift+h");
    await expect(layer("copy")).toBeVisible({ visible: shown });
    await select("action");
    await type(" and");
    const older = await version();
    await page.keyboard.press("Escape");
    await expect.poll(version).not.toBe(older);
    await expect(page.locator("[data-design-inline-text-editor]")).toHaveCount(0);
    await expect(layer("copy")).toBeVisible({ visible: shown });
  }
  check("a hidden layer stays hidden when words load the frame anew, until it is shown", true);
  await select("action");
  await type(" seven");
  await page.evaluate(() => window.__zerosHarnessWriteHome((source) => {
    const page = new DOMParser().parseFromString(source, "text/html");
    page.querySelector('[data-oid="home-action"]').remove();
    return `<!doctype html>${page.documentElement.outerHTML}`;
  }));
  await expect(layer("action")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByText("This text is no longer in the frame")).toBeVisible();
  await expect(page.locator("[data-design-inline-text-editor]")).toHaveCount(0);
  check("a text an agent took away meanwhile ends its field", await page.getByRole("button", { name: "Copy your words" }).isVisible());
  // Today's Design tab and the new one edit a text in two ways.
  for (const tab of ["", "&newDesignTab&panelClosed"]) {
    await open(`${tab}&engineDelayMs=80`);
    await select("action");
    await page.evaluate(() => { window.__zerosHarnessRefuseTextEdits = true; });
    await type(" refused");
    await page.keyboard.press("Escape");
    await expect(page.getByText("The save was refused.")).toBeVisible();
    await expect(editor).toHaveText(/ refused$/);
    // The field paints the words, so the frame's own may not show under them.
    await page.waitForTimeout(300);
    await expect(layer("action")).toHaveCSS("-webkit-text-fill-color", "rgba(0, 0, 0, 0)");
    await page.evaluate(() => { window.__zerosHarnessRefuseTextEdits = false; });
    await editor.focus();
    await page.keyboard.press("Escape");
    await expect(page.locator("[data-design-inline-text-editor]")).toHaveCount(0);
    await expect(layer("action")).toHaveText(/ refused$/);
    await expect(layer("action")).not.toHaveCSS("-webkit-text-fill-color", "rgba(0, 0, 0, 0)");
  }
  check("words of a refused save are shown once, and can be saved again", true);
}

// Words that couldn't be saved say so at their text, for as long as that is so.
/** A save that arrives while its answer is lost says "Not saved" too. A new
 * text has no layer to write into again, so it could come twice. */
async function runLostAnswersSmoke({ page, check, url, field, sign, again, layer }) {
  const canvas = page.locator("[data-design-canvas-viewport]");
  const lose = (value) => page.evaluate((losing) => { window.__loseAnswers = losing; }, value);
  const inFile = (text) => page.evaluate((words) => window.__zerosHarnessHomeSource().split(`>${words}<`).length - 1, text);
  const type = async (text, x, y) => {
    await expect(async () => {
      await canvas.focus();
      await page.keyboard.press("t");
      await expect(canvas).toHaveAttribute("data-design-active-tool", "text", { timeout: 300 });
    }).toPass({ timeout: 10_000 });
    await page.mouse.click(x, y);
    await expect(field).toBeFocused();
    await page.keyboard.type(text);
    await lose(true);
    await page.keyboard.press("Escape");
    await expect(sign).toBeVisible();
    await lose(false);
  };
  const typeOn = async (text) => {
    await field.click();
    await page.keyboard.press("ControlOrMeta+End");
    await page.keyboard.type(text);
    await page.keyboard.press("Escape");
  };
  for (const tab of ["", "&newDesignTab&panelClosed"]) {
    const name = tab ? "directory named" : "older directory";
    await page.goto(`${url}?layoutGestures&measureManipulation&engineDelayMs=80${tab}`, { waitUntil: "networkidle" });
    await page.evaluate(async () => {
      const { getActiveBridge } = await import("/apps/desktop/src/renderer/platform/bridge/active-bridge.ts");
      const bridge = getActiveBridge(), request = bridge.request.bind(bridge);
      bridge.request = async (message, ...rest) => {
        const saves = ["design.node.html", "design.frame.create", "design.transaction.apply"].includes(message.op);
        if (saves && window.__slowSaves) await new Promise((done) => setTimeout(done, window.__slowSaves));
        const answer = await request(message, ...rest);
        if (saves && window.__loseAnswers) throw new Error("The connection was lost.");
        return answer;
      };
    });
    const main = await layer("main").boundingBox(), right = main.x + main.width * 0.85;
    await type("Fresh", right, main.y + main.height * 0.3);
    const width = async () => (await sign.boundingBox()).width, before = await width();
    await page.evaluate(() => { window.__slowSaves = 900; });
    await typeOn("er");
    await expect(sign.getByRole("status", { name: "Saving" }).or(sign.locator("[data-zeros-loader]")).first()).toBeVisible();
    check(`the sign keeps its size while it saves (${name})`, Math.abs(await width() - before) < 1, `${before} ${await width()}`);
    await expect(field).toHaveCount(0);
    await page.evaluate(() => { window.__slowSaves = 0; });
    check(`a new text whose first save had arrived takes the words typed since (${name})`, await inFile("Fresh") === 0 && await inFile("Fresher") === 1);
    await expect(page.getByText("Couldn’t save your words")).toHaveCount(0, { timeout: 1_500 });
    await type("Second", right, main.y + main.height * 0.6);
    await again.click();
    await expect(field).toHaveCount(0);
    check(`and comes once when nothing was typed since (${name})`, await inFile("Second") === 1);

    await page.evaluate(() => window.__zerosHarnessDesignSurface.ui.getState().setViewport("ws_design_harness", { zoom: 0.3, panX: 80, panY: 60 }));
    const room = await canvas.boundingBox(), texts = page.locator('[data-design-frame-kind="text"]');
    const shown = () => texts.locator("iframe[data-design-document-buffer='displayed']").last().contentFrame().locator("body");
    await type("Loose", room.x + 160, room.y + room.height - 180);
    await again.click();
    await expect(field).toHaveCount(0);
    await expect(shown()).toHaveText("Loose");
    await type("Looser", room.x + 420, room.y + room.height - 180);
    await typeOn(" still");
    await expect(field).toHaveCount(0);
    await expect(shown()).toHaveText("Looser still");
    check(`the same beside the frames (${name})`, await texts.count() === 2, String(await texts.count()));
  }
}

export async function runDesignUnsavedWordsSmoke({ page, check }) {
  const field = page.locator("[data-design-inline-text-editor]"), sign = page.locator("[data-design-unsaved-words]");
  const again = sign.getByRole("button", { name: "Try again" });
  const refused = page.getByText("The save was refused.");
  const refuse = (value) => page.evaluate((refusing) => { window.__zerosHarnessRefuseTextEdits = refusing; }, value);
  const url = `${new URL(page.url()).origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html`;
  const layer = (id) => page.locator('[data-design-frame$="home.html"] iframe[data-design-document-buffer="displayed"]').contentFrame().locator(`[data-oid="home-${id}"]`);
  const twice = async (id) => {
    const box = await layer(id).boundingBox();
    await page.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2);
  };
  const start = (id) => expect(async () => {
    await twice(id);
    await expect(field).toBeFocused({ timeout: 700 });
  }).toPass();
  const leaveUnsaved = async (words) => {
    await start("action");
    await page.keyboard.press("ControlOrMeta+End");
    await page.keyboard.type(words);
    await refuse(true);
    await page.keyboard.press("Escape");
    await expect(sign).toBeVisible();
  };
  for (const tab of ["", "&newDesignTab&panelClosed"]) {
    const name = tab ? "directory named" : "older directory";
    await page.goto(`${url}?autoLayout&layoutGestures&measureManipulation&folders&engineDelayMs=80${tab}`, { waitUntil: "networkidle" });
    await leaveUnsaved(" one");
    await expect(refused).toBeVisible();
    await expect(refused).toHaveCount(0, { timeout: 15_000 });
    await expect(sign).toContainText("Not saved");
    await expect(field).toHaveText(/ one$/);
    await again.click();
    await expect(refused).toBeVisible();
    await expect(sign).toBeVisible();
    check(`words of a refused save say so longer than the message does (${name})`, await again.isEnabled());

    const above = await layer("action").boundingBox();
    await page.evaluate(() => window.__zerosHarnessWriteHome((source) => source.replace("</style>", "[data-oid=home-main]{padding-top:140px!important}</style>")));
    await expect.poll(async () => Math.round((await layer("action").boundingBox()).y - above.y)).not.toBe(0);
    const off = async () => {
      const [text, typed] = [await layer("action").boundingBox(), await field.boundingBox()];
      return Math.hypot(text.x - typed.x, text.y - typed.y);
    };
    await expect.poll(off).toBeLessThan(1);
    check(`and stay with their text when that gets another place (${name})`, true);

    // The second one opens the text it has selected.
    await twice("copy");
    await page.waitForTimeout(600);
    await twice("copy");
    await page.keyboard.type("no");
    await page.waitForTimeout(400);
    await expect(field).toHaveText(/ one$/);
    await expect(sign).toBeVisible();
    await refuse(false);
    await page.waitForTimeout(200);
    await twice("copy");
    await page.keyboard.type(" two");
    await expect(field).toHaveText(/ two$/);
    await expect(sign).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(field).toHaveCount(0);
    await expect(layer("action")).toHaveText(/ one$/);
    await expect(layer("copy")).toHaveText(/ two$/);
    check(`another text takes the field only once they are saved (${name})`, true);

    await leaveUnsaved(" three");
    await page.keyboard.press("Enter");
    await expect(field).toBeFocused();
    await page.keyboard.type(" four");
    await refuse(false);
    await again.click();
    await expect(field).toHaveCount(0);
    await expect(layer("action")).toHaveText(/ three four$/);
    check(`Enter goes on typing in them, and Try again saves them (${name})`, true);

    await leaveUnsaved(" five");
    await refuse(false);
    await page.evaluate(() => { window.__zerosHarnessConnection("disconnected"); });
    await page.waitForTimeout(200);
    await expect(sign).toBeVisible();
    await page.evaluate(() => { window.__zerosHarnessConnection("connected"); });
    await expect(field).toHaveCount(0);
    await expect(layer("action")).toHaveText(/ five$/);
    check(`they are saved once the connection is back (${name})`, true);

    await leaveUnsaved(" six");
    await refuse(false);
    await page.keyboard.press("Delete");
    await expect(field).toHaveCount(0);
    await expect(page.getByText("This text is no longer in the frame")).toHaveCount(1);
    await expect(sign).toHaveCount(0);
    check(`words whose text is deleted can be copied (${name})`, await page.getByRole("button", { name: "Copy your words" }).isVisible());

    await page.goto(`${url}?autoLayout&layoutGestures&measureManipulation&selectionReferences&engineDelayMs=80${tab}`, { waitUntil: "networkidle" });
    await start("action");
    await page.keyboard.type("Typed");
    await page.evaluate(() => window.__zerosHarnessUseFrames([]));
    await expect(field).toHaveCount(0);
    await expect(page.getByText("This frame is no longer on the page")).toBeVisible();
    check(`and words of a frame that somebody deletes meanwhile (${name})`, await page.getByRole("button", { name: "Copy your words" }).isVisible());
  }
  await runLostAnswersSmoke({ page, check, url, field, sign, again, layer });
  await page.goto(`${url}?pages=1&pagesHistory=1&engineDelayMs=80`, { waitUntil: "networkidle" });
  const canvas = page.locator("[data-design-canvas-viewport]"), room = await canvas.boundingBox();
  await refuse(true);
  await canvas.focus();
  await page.keyboard.press("t");
  await page.mouse.click(room.x + 200, room.y + room.height - 250);
  await expect(field).toBeFocused();
  await page.keyboard.type("Loose words");
  await page.keyboard.press("Escape");
  await expect(sign).toBeVisible();
  await refuse(false);
  await again.click();
  await expect(field).toHaveCount(0);
  await expect(page.locator("[data-design-frame] iframe[data-design-document-buffer='displayed']").last().contentFrame().getByText("Loose words")).toBeVisible();
  check("a new text beside the frames keeps its words too", true);
  await leaveUnsaved(" seven");
  await page.getByRole("button", { name: /^Page: / }).click();
  await page.getByRole("menuitem", { name: "New page", exact: true }).click();
  await expect(field).toHaveCount(0);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]).catch(() => {});
  await page.getByRole("button", { name: "Copy your words" }).click();
  check("and so can words of a page that is left", await page.evaluate(() => navigator.clipboard.readText()).then((words) => words.endsWith(" seven")));
}

// A click that misses the text leaves it. The words typed then are meant for it.
export async function runDesignWordsWithoutTextSmoke({ page, check }) {
  for (const tab of ["", "&newDesignTab&panelClosed"]) {
    await page.goto(`${new URL(page.url()).origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html?autoLayout&layoutGestures&measureManipulation${tab}`, { waitUntil: "networkidle" });
    const canvas = page.locator("[data-design-canvas-viewport]");
    const shown = page.locator('[data-design-frame="home.html"] iframe[data-design-document-buffer="displayed"][data-design-document-ready]').contentFrame();
    const text = await shown.locator('[data-oid="home-action"]').boundingBox();
    await expect(async () => {
      await page.mouse.dblclick(text.x + text.width / 2, text.y + text.height / 2);
      await expect(page.locator("[data-design-inline-text-editor]")).toBeFocused({ timeout: 700 });
    }).toPass();
    await page.mouse.click(text.x + text.width / 2, text.y + text.height + 14);
    await expect(page.locator("[data-design-inline-text-editor]")).toHaveCount(0);
    await page.waitForTimeout(400);
    const before = await shown.locator("body").innerHTML();
    await page.keyboard.type("After this, start.", { delay: 60 });
    await page.keyboard.press("Backspace");
    await expect(canvas).toHaveAttribute("data-design-active-tool", "select");
    await expect(page.locator("[data-design-card]")).toHaveCount(0);
    await page.waitForTimeout(500);
    expect(await shown.locator("body").innerHTML()).toBe(before);
    await page.waitForTimeout(600);
    await page.keyboard.press("r");
    await expect(canvas).toHaveAttribute("data-design-active-tool", "rectangle");
    const frame = page.locator('[data-design-frame="home.html"]'), width = (await frame.boundingBox()).width;
    for (const [zoom, larger] of [["Shift+Digit0", true], ["Shift+Digit1", false]]) {
      await page.keyboard.press("v");
      await page.keyboard.press(zoom);
      await expect.poll(async () => (await frame.boundingBox()).width > width * 2).toBe(larger);
      await expect(canvas).toHaveAttribute("data-design-active-tool", "select");
      await page.waitForTimeout(400);
    }
  }
  check("words typed beside a text neither change the design nor take a tool, and a single letter still does", true);
}

export async function runDesignInteractionIntegritySmoke(context) {
  await runDesignCameraHandoffSmoke(context);
  await runDesignAbandonedReplacementSmoke(context);
  await runDesignMarqueeSelectionRaceSmoke(context);
  await runDesignInspectorScrubIntegritySmoke(context);
  await runDesignFrameFieldUndoSmoke(context);
  await runDesignFieldEscapeSmoke(context);
  await runDesignDragAfterTypingSmoke(context);
  await runDesignDragAfterUndoSmoke(context);
  await runDesignTypingOnSmoke(context);
  await runDesignUnsavedWordsSmoke(context);
  await runDesignWordsWithoutTextSmoke(context);
}
