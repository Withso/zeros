/* global DOMParser, Event, crypto, getComputedStyle, window */
import { expect } from "@playwright/test";
import { designFrameElementBox, editLayer, openLayersDrawer, showPropertiesTab, pressDesignScrub } from "./ui-smoke-design-helpers.mjs";

export async function runDesignLayoutGesturesSmoke({ page, check }) {
  const origin = new URL(page.url()).origin;
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto(
    `${origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html?layoutGestures`,
    { waitUntil: "networkidle" },
  );
  await openLayersDrawer(page);
  const runtime = page.frameLocator(
    '[data-design-frame="home.html"] iframe[data-design-document-buffer="displayed"][data-design-document-ready]',
  );
  const hero = runtime.locator('[data-oid="home-hero"]');
  const heading = runtime.locator('[data-oid="home-heading"]');
  const layout = page.locator("[data-design-floating-panel][aria-label=Properties]");
  const select = (id) =>
    editLayer(page, page.locator(`[data-design-sidebar-panel] [data-design-layer-id="${id}"]`));
  await select("home-hero");
  await expect(page.locator("[data-design-lint-review]")).toHaveCount(0);
  await expect(
    page.locator(
      '[data-design-element-overlay="home-hero"] [data-design-inline-gap-region]',
    ),
  ).toHaveCount(2);
  check("automatic layout exposes inline gap controls on its parent", true);
  await layout
    .getByRole("button", { name: "Independent padding", exact: true })
    .click();
  await showPropertiesTab(page);
  const padding = layout.getByLabel("Left padding", { exact: true });
  await padding.fill("21.7");
  await padding.press("Enter");
  await expect(padding).toHaveValue("22");
  const scrubLabel = layout.getByRole("button", { name: "Scrub Left padding", exact: true });
  await page.keyboard.down("Shift");
  const start = await pressDesignScrub(page, scrubLabel);
  await page.mouse.move(
    start.x + 4,
    start.y,
    { steps: 4 },
  );
  await page.mouse.up();
  await page.keyboard.up("Shift");
  await expect(padding).toHaveValue("62");
  await expect
    .poll(() => hero.evaluate((el) => getComputedStyle(el).paddingLeft))
    .toBe("62px");
  check("padding commits whole pixels and Shift scrubbing moves in tens", true);

  const nestedBox = await designFrameElementBox(runtime.owner(), heading);
  await page.keyboard.down("ControlOrMeta");
  await page.mouse.click(
    nestedBox.x + nestedBox.width / 2,
    nestedBox.y + nestedBox.height / 2,
  );
  await page.keyboard.up("ControlOrMeta");
  await openLayersDrawer(page);
  await expect(
    page.locator('[data-design-layer-id="home-heading"][aria-selected="true"]'),
  ).toBeVisible();
  const peerBox = await designFrameElementBox(runtime.owner(), runtime.locator('[data-oid="home-copy"]'));
  await page.mouse.click(
    peerBox.x + peerBox.width / 2,
    peerBox.y + peerBox.height / 2,
  );
  await expect(
    page.locator('[data-design-layer-id="home-copy"][aria-selected="true"]'),
  ).toBeVisible();
  check(
    "flow drag handles preserve deep selection and ordinary peer clicks",
    true,
  );

  await select("home-heading");
  await layout
    .getByRole("combobox", { name: "Width sizing", exact: true })
    .click();
  await expect(
    page.getByRole("option", { name: "Hug", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("option", { name: "Fill", exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  const dragTo = async (target) => {
    const source = await page
      .locator('[data-design-element-overlay="home-heading"]')
      .boundingBox();
    await page.mouse.move(
      source.x + source.width / 2,
      source.y + source.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(target.x, target.y, { steps: 12 });
    await page.mouse.up();
  };
  const last = await designFrameElementBox(runtime.owner(), runtime.locator('[data-oid="home-action"]'));
  await dragTo({ x: last.x + last.width * 0.8, y: last.y + last.height / 2 });
  await expect
    .poll(() =>
      hero.evaluate((el) =>
        [...el.children].map((child) => child.getAttribute("data-oid")),
      ),
    )
    .toEqual(["home-copy", "home-action", "home-heading"]);
  // A reorder in flow saves only the move: the layer already computes every
  // positional value the drop previewed, and the canvas keeps none of them.
  const positional = ["position", "left", "top", "right", "bottom", "order"];
  const unset = positional.map(() => "");
  await showPropertiesTab(page);
  await expect
    .poll(() =>
      page.evaluate((properties) => {
        const node = new DOMParser()
          .parseFromString(window.__zerosHarnessHomeSource(), "text/html")
          .querySelector('[data-oid="home-heading"]');
        return properties.map((property) => node.style.getPropertyValue(property));
      }, positional),
    )
    .toEqual(unset);
  await expect
    .poll(() =>
      heading.evaluate(
        (el, properties) =>
          properties.map((property) => el.style.getPropertyValue(property)),
        positional,
      ),
    )
    .toEqual(unset);
  check(
    "dragging a flow child reorders siblings without positional offsets",
    true,
  );

  const parent = await designFrameElementBox(runtime.owner(), hero);
  await dragTo({
    x: parent.x + parent.width + 70,
    y: parent.y + parent.height / 2,
  });
  await expect
    .poll(() =>
      heading.evaluate((el) => el.parentElement.getAttribute("data-oid")),
    )
    .toBe("home-main");
  await expect
    .poll(() => heading.evaluate((el) => getComputedStyle(el).position))
    .toBe("absolute");
  const topGuide = page.locator(
    '[data-design-parent-guides="home-heading"] [data-design-parent-guide="top"]',
  );
  const parentGuides = page.locator(
    '[data-design-parent-guides="home-heading"]',
  );
  const mainWidth = await runtime
    .locator('[data-oid="home-main"]')
    .evaluate((el) => el.getBoundingClientRect().width);
  await expect
    .poll(async () =>
      Number(await parentGuides.getAttribute("data-parent-width")),
    )
    .toBe(mainWidth);
  await expect(topGuide).toBeVisible();
  const topDistance = async () => (await topGuide.boundingBox())?.height ?? 0;
  // The document is the reference while a preceding drag's inspector snapshot
  // catches up. Do not capture a transient guide value as the cancel target.
  const initialNodeBox = await designFrameElementBox(runtime.owner(), heading);
  const initialParentBox = await designFrameElementBox(runtime.owner(), runtime.locator('[data-oid="home-main"]'));
  const restingDistance = initialNodeBox.y - initialParentBox.y;
  const freeY = page.locator("[data-design-position-section]").getByLabel("Y", { exact: true });
  await freeY.evaluate((input) => {
    input.dataset.dragIdentity = "free-y";
  });
  const freeBox = await page
    .locator('[data-design-element-overlay="home-heading"]')
    .boundingBox();
  await page.mouse.move(
    freeBox.x + freeBox.width / 2,
    freeBox.y + freeBox.height / 2,
  );
  await page.mouse.down();
  await page.mouse.move(
    freeBox.x + freeBox.width / 2,
    freeBox.y + freeBox.height / 2 + 24,
    { steps: 4 },
  );
  await expect.poll(topDistance).toBeGreaterThan(restingDistance + 12);
  await expect(freeY).toHaveAttribute("data-drag-identity", "free-y");
  await expect
    .poll(
      async () =>
        Number(await freeY.inputValue()) -
        (await heading.evaluate((el) =>
          Math.round(parseFloat(getComputedStyle(el).top)),
        )),
    )
    .toBe(0);
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await page.mouse.up();
  await expect
    .poll(async () => Math.abs((await topDistance()) - restingDistance))
    .toBeLessThan(1.5);
  check(
    "free-position drag paints its parent distance guides and cancellation restores them",
    true,
  );
  await dragTo({ x: parent.x + 100, y: parent.y + 70 });
  await expect
    .poll(() =>
      heading.evaluate((el) => el.parentElement.getAttribute("data-oid")),
    )
    .toBe("home-hero");
  await expect
    .poll(() => heading.evaluate((el) => getComputedStyle(el).position))
    .toBe("relative");
  check(
    "leaving and reentering a parent changes hierarchy and restores flow",
    true,
  );

  // The harness deliberately holds history replies for half a second. The
  // visible inverse must paint first, retaining the exact iframe and element.
  await select("home-heading");
  const width = layout.getByLabel("W", { exact: true });
  await width.fill("160");
  await width.press("Enter");
  await expect
    .poll(() => heading.evaluate((el) => getComputedStyle(el).width))
    .toBe("160px");
  // The optimistic width can paint while its save still owns the history queue.
  const settled = () => page.waitForFunction(() =>
    !window.__zerosHarnessDesignSurface.measurement.editing("ws_design_harness"),
  );
  await settled();
  await heading.evaluate((el) => {
    window.__layoutRetainedElement = el;
  });
  await page.locator("[data-design-canvas-viewport]").focus();
  await page.keyboard.press("Control+z");
  await expect
    .poll(() => heading.evaluate((el) => getComputedStyle(el).width), {
      timeout: 300,
      intervals: [10],
    })
    .toBe("100px");
  const operations = await page.evaluate(() =>
    window.__zerosHarnessDesignShortcutOperations.slice(-4),
  );
  check(
    "undo paints before the delayed persistence reply",
    operations.at(-1) === "history:waiting",
    JSON.stringify(operations),
  );
  await settled();
  await expect
    .poll(() => heading.evaluate((el) => el === window.__layoutRetainedElement))
    .toBe(true);
  await page.keyboard.press("Control+Shift+z");
  await expect
    .poll(() => heading.evaluate((el) => getComputedStyle(el).width), {
      timeout: 300,
      intervals: [10],
    })
    .toBe("160px");
  await settled();
  check(
    "redo retains the mounted document and selected element",
    await heading.evaluate((el) => el === window.__layoutRetainedElement),
  );

  // A real cross-document transfer takes much longer than a preview. Its
  // pixels must stay at the drop, including every frame before confirmation.
  await select("home-heading");
  // Layout choices save as transactions; hold the first one at the host.
  const designTransactions = () =>
    page.evaluate(() => window.__zerosHarnessDesignTransactions ?? 0);
  const beforeSizing = await designTransactions();
  const settledSizing = await page.evaluate(
    () =>
      window.__zerosHarnessDesignShortcutOperations.filter(
        (op) => op === "transaction:end",
      ).length,
  );
  await page.evaluate(() => {
    window.__zerosHarnessDesignTransactionGate = new Promise((resolve) => {
      window.__layoutReleaseSizingSave = resolve;
    });
  });
  await layout
    .getByRole("combobox", { name: "Width sizing", exact: true })
    .click();
  await page
    .getByRole("option", { name: "Fill", exact: true })
    .click();
  await expect
    .poll(() => heading.evaluate((el) => getComputedStyle(el).flexGrow))
    .toBe("1");
  await expect.poll(designTransactions).toBe(beforeSizing + 1);
  await layout
    .getByRole("combobox", { name: "Width sizing", exact: true })
    .click();
  await page
    .getByRole("option", { name: "Fixed", exact: true })
    .click();
  await expect
    .poll(() => heading.evaluate((el) => getComputedStyle(el).flexGrow), {
      timeout: 300,
      intervals: [10],
    })
    .toBe("0");
  check(
    "a second sizing choice paints while the first choice is still saving",
    (await designTransactions()) === beforeSizing + 1,
  );
  await page.evaluate(() => {
    window.__zerosHarnessDesignTransactionGate = undefined;
    window.__layoutReleaseSizingSave();
  });
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          window.__zerosHarnessDesignShortcutOperations.filter(
            (op) => op === "transaction:end",
          ).length,
      ),
    )
    .toBe(settledSizing + 2);
  await expect
    .poll(() => heading.evaluate((el) => getComputedStyle(el).flexGrow))
    .toBe("0");
  await page.evaluate(() => {
    window.__zerosHarnessStyleDelay = 50;
  });
  await heading.evaluate((el) => { window.__layoutRapidHistoryElement = el; });
  await page.locator("[data-design-canvas-viewport]").focus();
  await page.keyboard.press("Control+z");
  await page.keyboard.press("Control+z");
  await expect
    .poll(() => heading.evaluate((el) => getComputedStyle(el).width), {
      timeout: 300,
      intervals: [10],
    })
    .toBe("160px");
  check("two quick undo commands paint both inverses before persistence", true);
  await page.waitForTimeout(1100);
  expect(await heading.evaluate((el) => el === window.__layoutRapidHistoryElement)).toBe(true);
  check("rapid history confirmation preserves the document's stored generations", true);
  const undoneWidth = await heading.evaluate(
    (el) => getComputedStyle(el).width,
  );
  await page.keyboard.press("Control+Shift+z");
  await page.keyboard.press("Control+Shift+z");
  await expect
    .poll(() => heading.evaluate((el) => getComputedStyle(el).width), {
      timeout: 300,
      intervals: [10],
    })
    .not.toBe(undoneWidth);
  await expect
    .poll(() => heading.evaluate((el) => getComputedStyle(el).flexGrow), {
      timeout: 300,
      intervals: [10],
    })
    .toBe("0");
  check(
    "two quick redo commands paint both forward changes before persistence",
    true,
  );
  await page.waitForTimeout(1100);
  // The drag reuses exact-revision cached pixels: createDesignDragPresentation
  // reads the runtime store's node (or whole-frame) screenshot for the live
  // runtime's source version. Wait for exactly that state, once the live and
  // persisted versions agree, instead of treating a fixed delay as proof.
  // Undo/redo can invalidate a selection-triggered capture, so request one
  // while none is cached or queued, but never await it inside the probe:
  // captures share one idle-gated background lane, so an awaited capture let
  // one slow lane consume the whole budget, hid pixels the product's own
  // captures published meanwhile, and timed out without saying what it was
  // waiting on. (Re-requesting a queued key also moves it to the back.)
  const dragPixels = (describe = false) =>
    page.evaluate(async (describe) => {
      const workspaceId = "ws_design_harness";
      const [selection, cache, store, runtimes, background] = await Promise.all(
        [
          import("/apps/desktop/src/renderer/features/design-workspace/state/design-selection.ts"),
          import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-cache.ts"),
          import("/apps/desktop/src/renderer/features/design-workspace/state/design-runtime-store.ts"),
          import("/apps/desktop/src/renderer/platform/bridge/design-frame-runtime.ts"),
          import("/apps/desktop/src/renderer/features/design-workspace/state/design-background-work.ts"),
        ],
      );
      const snapshot =
        cache.designWorkspaceSnapshotCache.getSnapshot(workspaceId).data;
      const frame = snapshot.frames.find((item) => item.file === "home.html");
      const live = runtimes.designFrameRuntime(
        workspaceId,
        frame.file,
      )?.sourceVersion;
      const images =
        store.designRuntimeFrameState(workspaceId, frame.file)
          ?.screenshotsByNode ?? {};
      const settled = live === frame.sourceVersion;
      const ready =
        settled &&
        [images["home-heading"], images[""]].some(
          (image) => image?.sourceVersion === live,
        );
      const lane = background.designBackgroundWork;
      if (describe) {
        return {
          persisted: frame.sourceVersion,
          live: live ?? null,
          cached: Object.fromEntries(
            Object.entries(images).map(([node, image]) => [
              node || "(frame)",
              image?.sourceVersion,
            ]),
          ),
          captureInFlight: Boolean(window.__layoutDragPixelsCapture),
          lane: {
            queued: [...lane.pending.keys()].map((key) =>
              key.replaceAll("\0", " "),
            ),
            running: lane.running,
            paused: lane.active,
            quietForMs: Math.max(0, lane.quietUntil - Date.now()),
          },
        };
      }
      const queued = lane.pending?.has?.(
        `capture:${workspaceId}\0${frame.file}\0home-heading`,
      );
      if (settled && !ready && !queued)
        window.__layoutDragPixelsCapture ??= selection
          .captureDesignRuntimeScreenshot(
            workspaceId,
            snapshot.lint.workspacePath,
            frame.file,
            frame.sourceVersion,
            "home-heading",
            1,
          )
          .catch(() => null)
          .finally(() => {
            window.__layoutDragPixelsCapture = undefined;
          });
      return ready;
    }, describe);
  try {
    // A stale capture can occupy the lane before the current one starts;
    // each runtime screenshot has a 12s budget. Keep the exact-version check.
    await expect.poll(() => dragPixels(), { timeout: 30_000 }).toBe(true);
  } catch (error) {
    const state = await dragPixels(true).catch((reason) => ({
      unavailable: reason.message,
    }));
    throw new Error(
      `${error.message}\nexact-revision drag pixels: ${JSON.stringify(state)}`,
    );
  }
  const sourceFrame = await page
    .locator('[data-design-frame="home.html"]')
    .boundingBox();
  const sourceBox = await designFrameElementBox(runtime.owner(), heading);
  const destination = {
    x: sourceFrame.x + sourceFrame.width / 2,
    y: sourceFrame.y + sourceFrame.height + 50,
  };
  await page.mouse.move(
    sourceBox.x + sourceBox.width / 2,
    sourceBox.y + sourceBox.height / 2,
  );
  await page.mouse.down();
  await page.mouse.move(destination.x, destination.y, { steps: 12 });
  const dragPaint = page.locator('[data-design-drag-preview="home-heading"]');
  await expect(dragPaint).toBeVisible({ timeout: 300 });
  await expect(dragPaint.locator("img")).toBeVisible();
  await page.mouse.up();
  await expect
    .poll(() =>
      page.evaluate(() => window.__zerosHarnessDesignShortcutOperations.at(-1)),
    )
    .toBe("transfer:waiting");
  await page.waitForTimeout(200);
  await expect(dragPaint).toBeVisible();
  const retained = await dragPaint.boundingBox();
  check(
    "cross-frame drop keeps its pixels at the pointer before persistence",
    Math.abs(retained.x + retained.width / 2 - destination.x) < 2 &&
      Math.abs(retained.y + retained.height / 2 - destination.y) < 2,
  );
  await expect
    .poll(() => heading.evaluate((el) => getComputedStyle(el).opacity))
    .toBe("0");
  const detached = page.locator(
    '[data-design-frame="detached.html"] iframe[data-design-document-buffer="displayed"][data-design-document-ready]',
  );
  await expect(detached).toBeVisible();
  await expect(dragPaint).toHaveCount(0);
  await expect(
    page
      .frameLocator(
        '[data-design-frame="detached.html"] iframe[data-design-document-buffer="displayed"]',
      )
      .locator('[data-oid="home-heading"]'),
  ).toBeVisible();
  check(
    "confirmed cross-frame transfer releases its cover only after the destination is ready",
    true,
  );

  await page.goto(
    `${origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html?layoutGestures&rejectTransfer`,
    { waitUntil: "networkidle" },
  );
  await openLayersDrawer(page);
  const movableFrame = page.locator('[data-design-frame="home.html"]');
  const initialFrame = await movableFrame.boundingBox();
  const moveFrame = async () => {
    const label = await movableFrame
      .locator("[data-design-frame-label]")
      .boundingBox();
    await page.mouse.move(
      label.x + label.width / 2,
      label.y + label.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(
      label.x + label.width / 2 + 40,
      label.y + label.height / 2 + 20,
      { steps: 4 },
    );
    await page.mouse.up();
  };
  await page.keyboard.down("Control");
  await moveFrame();
  await moveFrame();
  await page.keyboard.up("Control");
  await expect
    .poll(
      async () =>
        Math.round((await movableFrame.boundingBox()).x - initialFrame.x),
      { timeout: 300, intervals: [10] },
    )
    .toBe(80);
  await page.waitForTimeout(1500);
  await expect
    .poll(async () =>
      Math.round((await movableFrame.boundingBox()).x - initialFrame.x),
    )
    .toBe(80);
  check(
    "back-to-back frame drags start at the visible position and survive older save replies",
    true,
  );
  await select("home-heading");
  await expect
    .poll(() => heading.evaluate((el) => getComputedStyle(el).width))
    .toBe("100px");
  const failedFrame = await page
    .locator('[data-design-frame="home.html"]')
    .boundingBox();
  const failedStart = await designFrameElementBox(runtime.owner(), heading);
  await page.mouse.move(
    failedStart.x + failedStart.width / 2,
    failedStart.y + failedStart.height / 2,
  );
  await page.mouse.down();
  await page.mouse.move(
    failedFrame.x + failedFrame.width / 2,
    failedFrame.y + failedFrame.height + 50,
    { steps: 12 },
  );
  await expect(dragPaint).toBeVisible();
  await page.mouse.up();
  await expect(
    page.getByText("Couldn’t move the layer", { exact: true }),
  ).toBeVisible();
  await expect(dragPaint).toHaveCount(0);
  await expect
    .poll(() => heading.evaluate((el) => getComputedStyle(el).opacity))
    .toBe("1");
  await expect
    .poll(() =>
      heading.evaluate((el) => el.parentElement.getAttribute("data-oid")),
    )
    .toBe("home-hero");
  await expect(page.locator('[data-design-frame="detached.html"]')).toHaveCount(
    0,
  );
  check(
    "a failed transfer restores the original layer and releases its temporary pixels",
    true,
  );

  await page.goto(
    `${origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html?layoutGestures=1&measureManipulation=1&engineDelayMs=0`,
    { waitUntil: "networkidle" },
  );
  await openLayersDrawer(page);
  await select("home-heading");
  const children = () =>
    hero.evaluate((el) => [...el.children].map((child) => child.getAttribute("data-oid")).join());
  const placeOf = () =>
    page.evaluate(() => {
      const node = new DOMParser()
        .parseFromString(window.__zerosHarnessHomeSource(), "text/html")
        .querySelector('[data-oid="home-heading"]');
      return [[...node.parentElement.children].indexOf(node), node.style.left].join();
    });
  await page.locator("[data-design-canvas-viewport]").focus();
  await page.keyboard.press("ArrowRight");
  // Arrows reorder children within a flex row, leaving pixel offsets unset.
  await expect.poll(placeOf).toBe("1,");
  await page.evaluate(() =>
    window.__zerosHarnessDesignSurface.measurement.hold("design.history.undo"),
  );
  await page.keyboard.press("ControlOrMeta+Z");
  await page.waitForFunction(() =>
    window.__zerosHarnessDesignSurface.measurement.requests.some(
      (request) => request.op === "design.history.undo" && request.released === null,
    ),
  );
  const behind = await designFrameElementBox(runtime.owner(), runtime.locator('[data-oid="home-action"]'));
  await dragTo({ x: behind.x + behind.width * 0.8, y: behind.y + behind.height / 2 });
  await page.keyboard.press("ArrowLeft");
  await page.evaluate(() =>
    window.__zerosHarnessDesignSurface.measurement.release("design.history.undo"),
  );
  await expect.poll(placeOf).toBe("1,");
  await expect.poll(children).toBe("home-copy,home-heading,home-action");
  await expect
    .poll(() => heading.evaluate((el) => [el.style.order, el.style.translate, el.style.zIndex].join()))
    .toBe(",,");
  await expect(page.locator("[data-sonner-toast]")).toHaveCount(0);
  check(
    "an arrow key right after a drag waits for it, also while an undo is still being saved",
    true,
  );

  const styled = () => heading.evaluate((el) => el.getAttribute("style"));
  const held = await page
    .locator('[data-design-element-overlay="home-heading"]')
    .boundingBox();
  await page.mouse.move(held.x + held.width / 2, held.y + held.height / 2);
  await page.mouse.down();
  await page.mouse.move(held.x - 40, held.y + held.height / 2, { steps: 8 });
  await page.evaluate(async () => {
    const folder = "/apps/desktop/src/renderer/features/design-workspace/state";
    const { applyDesignEditCached, designWorkspaceSnapshotCache } = await import(`${folder}/design-workspace-cache.ts`);
    const frame = designWorkspaceSnapshotCache.peekSnapshot("ws_design_harness")
      .data.frames.find(({ file }) => file === "home.html");
    await applyDesignEditCached("ws_design_harness", frame, {
      schemaVersion: 1, transactionId: `other:${crypto.randomUUID()}`, actor: { kind: "human", id: "other" },
      intent: "Fade", createdAt: Date.now(),
      operations: [{ operationId: crypto.randomUUID(), type: "node.set-styles", nodeId: "home-copy",
        styles: { opacity: "0.5" }, scope: "auto", responsiveContext: "base", stateContext: "default" }],
    });
  });
  // Keep the drag in the flex row at the current fit zoom.
  const beforeCopy = await designFrameElementBox(runtime.owner(), runtime.locator('[data-oid="home-copy"]'));
  await page.mouse.move(beforeCopy.x + beforeCopy.width * 0.2, beforeCopy.y + beforeCopy.height / 2, { steps: 4 });
  await page.mouse.up();
  const written = () =>
    page.evaluate(() => {
      const root = new DOMParser().parseFromString(window.__zerosHarnessHomeSource(), "text/html");
      const node = root.querySelector('[data-oid="home-heading"]');
      return [node.getAttribute("style"), [...node.parentElement.children].map((child) => child.getAttribute("data-oid")).join()];
    });
  const plain = (text) => text.replace(/[\s;]/g, "");
  await expect
    .poll(async () => {
      const [style, order] = await written();
      return plain(await styled()) === plain(style) && (await children()) === order;
    })
    .toBe(true);
  await expect
    .poll(async () => {
      const [outline, box] = [
        await page.locator('[data-design-element-overlay="home-heading"]').boundingBox(),
        await designFrameElementBox(runtime.owner(), heading),
      ];
      return Math.max(Math.abs(outline.x - box.x), Math.abs(outline.y - box.y)) < 2;
    })
    .toBe(true);
  check(
    "a drag that another edit overtakes leaves nothing of itself on the canvas",
    true,
  );

  // Dropped in its own place, then clicked while that drop still saves.
  await page.waitForTimeout(500);
  const rest = await page.locator('[data-design-element-overlay="home-heading"]').boundingBox();
  const point = [rest.x + rest.width / 2, rest.y + rest.height / 2];
  await page.mouse.move(...point);
  await page.mouse.down();
  await page.mouse.move(point[0] + 26, point[1] + 5, { steps: 8 });
  await page.mouse.up();
  await page.keyboard.down("Control");
  await page.mouse.click(...point);
  await page.keyboard.up("Control");
  await page.waitForTimeout(500);
  await expect.poll(async () => plain(await styled()) === plain((await written())[0])).toBe(true);
  check("a click right after a drop leaves none of the drag's styles on the canvas", true);
}
