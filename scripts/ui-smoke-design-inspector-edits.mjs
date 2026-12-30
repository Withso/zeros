import { expect } from "@playwright/test";
import { addDesignSection, editLayer, openLayersDrawer, showPropertiesTab, pressDesignScrub } from "./ui-smoke-design-helpers.mjs";

async function openHeading(page) {
  await page.goto(
    `${new URL(page.url()).origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html`,
    { waitUntil: "networkidle" },
  );
  await openLayersDrawer(page);
  await editLayer(page, page.locator('[data-design-sidebar-panel] [data-design-layer-id="home-heading"]'));
}

const writes = (page) =>
  page.evaluate(
    () =>
      (window.__zerosHarnessDesignShortcutOperations ?? []).filter(
        (op) => op === "style:end",
      ).length,
  );

async function savedStyle(page, property) {
  return page.evaluate(async (property) => {
    const { designFrame } =
      await import("/apps/desktop/src/renderer/platform/git.ts");
    const { source } = await designFrame("ws_design_harness", "home.html");
    return new DOMParser()
      .parseFromString(source, "text/html")
      .querySelector('[data-oid="home-heading"]')
      .style.getPropertyValue(property);
  }, property);
}

export async function runDesignTransformCommitSmoke({ page, check }) {
  await openHeading(page);
  // The heading has no transform, so its section is added: that opens the
  // editor the empty section's + used to open.
  await addDesignSection(page, "Transform");
  const x = page.getByRole("textbox", { name: "Translate X", exact: true });
  await x.focus();
  await x.press("ArrowUp");
  await x.press("Enter");
  await expect.poll(() => writes(page)).toBe(1);
  await expect
    .poll(() => savedStyle(page, "transform"))
    .toBe("translate(1px, 0px)");
  const scrubLabel = page.getByRole("button", { name: "Scrub Translate X", exact: true });
  await x.focus();
  const start = await pressDesignScrub(page, scrubLabel);
  await page.mouse.move(
    start.x + 40,
    start.y,
    { steps: 5 },
  );
  await page.mouse.up();
  await x.press("Tab");
  await expect.poll(() => writes(page)).toBe(2);
  await expect
    .poll(() => savedStyle(page, "transform"))
    .toBe("translate(21px, 0px)");
  await x.focus();
  await x.press("ArrowUp");
  await x.press("Escape");
  await expect(x).toHaveValue("21");
  await expect
    .poll(() => savedStyle(page, "transform"))
    .toBe("translate(21px, 0px)");
  expect(await writes(page)).toBe(2);
  check(
    "transform scrubs and arrow steps save once; Escape restores the committed value",
    true,
  );
}

/** A scrub's value previews in the same frame the shared pointer owner
 * samples its move, as a canvas drag does; a second wait for the next frame
 * added a frame of lag to every inspector scrub. Ordering, not a timing
 * threshold: at most the sampling frame may run between move and request. */
export async function runDesignScrubLeadingPreviewSmoke({ page, check }) {
  await openHeading(page);
  await page.evaluate(async () => {
    const { designFrameRuntime } = await import("/apps/desktop/src/renderer/platform/bridge/design-frame-runtime.ts");
    const runtime = designFrameRuntime("ws_design_harness", "home.html");
    const state = { tick: 0, moveTick: -1, previews: [] };
    window.__scrubOrdering = state;
    const count = () => { state.tick += 1; requestAnimationFrame(count); };
    requestAnimationFrame(count);
    window.addEventListener("pointermove", () => { state.moveTick = state.tick; }, true);
    const previewGeometry = runtime.previewGeometry.bind(runtime);
    runtime.previewGeometry = (...args) => {
      state.previews.push({ tick: state.tick, moveTick: state.moveTick });
      return previewGeometry(...args);
    };
  });
  const sizeLabel = page.getByRole("button", { name: "Scrub Size", exact: true });
  const start = await pressDesignScrub(page, sizeLabel);
  await page.mouse.move(start.x + 12, start.y);
  await expect.poll(() => page.evaluate(() => window.__scrubOrdering.previews.length)).toBeGreaterThan(0);
  const first = await page.evaluate(() => window.__scrubOrdering.previews[0]);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  expect(first.tick - first.moveTick, JSON.stringify(first)).toBeLessThanOrEqual(1);
  check("an inspector scrub previews in the frame its move is sampled, not a frame later", true);
}

export async function runDesignColorInputRacesSmoke({ page, check }) {
  await openHeading(page);
  await page.evaluate(() => {
    window.__zerosHarnessStyleDelay = 1200;
  });
  const hex = page.getByRole("textbox", { name: "Color", exact: true });
  const alpha = page.getByRole("textbox", {
    name: "Color opacity",
    exact: true,
  });
  // The panel shows the opacity field for a partially transparent color.
  await hex.fill("FF0000CC");
  await hex.press("Enter");
  await alpha.fill("50");
  await alpha.press("Enter");
  await expect.poll(() => writes(page), { timeout: 8000 }).toBe(2);
  await expect
    .poll(() => savedStyle(page, "color"))
    .toMatch(/^rgba\(255, 0, 0, 0\.5[0-9]*\)$/);
  await expect(hex).toHaveValue("FF0000");
  await expect(alpha).toHaveValue("50");
  await alpha.fill("25");
  await alpha.press("Enter");
  await hex.fill("00FF00");
  await hex.press("Enter");
  await expect.poll(() => writes(page), { timeout: 8000 }).toBe(4);
  await expect
    .poll(() => savedStyle(page, "color"))
    .toMatch(/^rgba\(0, 255, 0, 0\.25[0-9]*\)$/);
  await hex.focus();
  await page.evaluate(async () => {
    const { designWorkspaceSnapshotCache, updateDesignNodeStylesCached } =
      await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-cache.ts");
    const workspaceId = "ws_design_harness";
    const frame = designWorkspaceSnapshotCache
      .peekSnapshot(workspaceId)
      .data.frames.find((item) => item.file === "home.html");
    await updateDesignNodeStylesCached(workspaceId, {
      frame: frame.file,
      sourceVersion: frame.sourceVersion,
      nodeId: "home-heading",
      styles: { color: "blue" },
    });
  });
  await expect(alpha).toHaveCount(0);
  await hex.press("Tab");
  await expect(hex).toHaveValue("0000FF");
  expect(await writes(page)).toBe(5);
  expect(await savedStyle(page, "color")).toBe("blue");
  check(
    "successive hex and opacity edits preserve both channels while saves are pending",
    true,
  );
}

/** A focused Style field showing its committed value has no text history of
 * its own: Command-Z there reaches the design, and the field shows what the
 * undo left behind. */
export async function runDesignFieldHistorySmoke({ page, check }) {
  // This harness keeps a source history, so an undo really restores the style.
  await page.goto(
    `${new URL(page.url()).origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html?layoutGestures`,
    { waitUntil: "networkidle" },
  );
  await openLayersDrawer(page);
  await editLayer(page, page.locator('[data-design-sidebar-panel] [data-design-layer-id="home-heading"]'));
  const width = page.getByRole("textbox", { name: "W", exact: true });
  await expect(width).toHaveValue("100");
  for (const expected of ["101px", "102px"]) {
    await width.focus();
    await width.press("ArrowUp");
    await width.press("Enter");
    await expect.poll(() => savedStyle(page, "width")).toBe(expected);
  }
  await width.focus();
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => savedStyle(page, "width")).toBe("101px");
  await expect(width).toHaveValue("101");
  // The step takes focus off the field; the next one still belongs to Design.
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => savedStyle(page, "width")).toBe("100px");
  await expect(width).toHaveValue("100");
  await width.focus();
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect.poll(() => savedStyle(page, "width")).toBe("101px");
  await expect(width).toHaveValue("101");

  await addDesignSection(page, "Transform");
  const y = page.getByRole("textbox", { name: "Translate Y", exact: true });
  for (const expected of ["translate(0px, 1px)", "translate(0px, 2px)"]) {
    await y.focus();
    await y.press("ArrowUp");
    await y.press("Enter");
    await expect.poll(() => savedStyle(page, "transform")).toBe(expected);
  }
  await y.focus();
  await page.keyboard.press("ControlOrMeta+z");
  await expect
    .poll(() => savedStyle(page, "transform"))
    .toBe("translate(0px, 1px)");
  // The popover is still open; it shows what the undo left.
  await expect(y).toHaveValue("1");
  // Shift+A adds auto layout from the canvas; in a field it is a capital A.
  await y.focus();
  await y.press("Shift+A");
  await expect(y).toHaveValue("1A");
  await y.press("Escape");
  await expect(y).toHaveValue("1");
  await expect
    .poll(() => savedStyle(page, "transform"))
    .toBe("translate(0px, 1px)");
  // The next edit builds on what the undo left; a stale popover draft would
  // write the undone 2px back.
  const x = page.getByRole("textbox", { name: "Translate X", exact: true });
  await x.focus();
  await x.press("ArrowUp");
  await x.press("Enter");
  await expect
    .poll(() => savedStyle(page, "transform"))
    .toBe("translate(1px, 1px)");
  check(
    "undo and redo work from a focused Style field, which shows the result; typing there stays typing",
    true,
  );
}

/** An open fill popover holds its gradient draft back from outside values;
 * the person's own undo is not an outside value. */
export async function runDesignFillHistorySmoke({ page, check }) {
  await page.goto(
    `${new URL(page.url()).origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html?layoutGestures`,
    { waitUntil: "networkidle" },
  );
  await openLayersDrawer(page);
  await editLayer(page, page.locator('[data-design-sidebar-panel] [data-design-layer-id="home-heading"]'));
  await page.getByRole("button", { name: "Edit fill", exact: true }).click();
  const popover = page.locator("[data-design-popover]");
  await popover.getByRole("button", { name: "Gradient", exact: true }).click();
  await expect
    .poll(() => savedStyle(page, "background-image"))
    .toMatch(/^linear-gradient\(/);
  const angle = popover.getByRole("textbox", {
    name: "Gradient angle value",
    exact: true,
  });
  for (const degrees of ["45", "90"]) {
    await angle.fill(degrees);
    await angle.press("Enter");
    await expect
      .poll(() => savedStyle(page, "background-image"))
      .toMatch(new RegExp(`^linear-gradient\\(${degrees}deg,`));
  }
  await popover.getByRole("button", { name: "Start stop", exact: true }).focus();
  await page.keyboard.press("ControlOrMeta+z");
  await expect
    .poll(() => savedStyle(page, "background-image"))
    .toMatch(/^linear-gradient\(45deg,/);
  await expect(popover).toBeVisible();
  await expect(angle).toHaveValue("45");
  // The next edit builds on what the undo left, not on the undone 90deg.
  await popover.getByRole("button", { name: "Start stop", exact: true }).focus();
  await popover
    .getByRole("combobox", { name: "Gradient type", exact: true })
    .click();
  await page.getByRole("option", { name: "Radial", exact: true }).click();
  await expect
    .poll(() => savedStyle(page, "background-image"))
    .toMatch(/^radial-gradient\(/);
  await popover.getByRole("combobox", { name: "Gradient type", exact: true }).click();
  await page.getByRole("option", { name: "Linear", exact: true }).click();
  await expect
    .poll(() => savedStyle(page, "background-image"))
    .toMatch(/^linear-gradient\(45deg,/);
  check(
    "undo with the fill popover open shows the undone gradient there, and the next edit builds on it",
    true,
  );
}


async function waitForHeadingNudgeReady(page) {
  await page.waitForFunction(async () => {
    const [cache, runtimes, store, ui] = await Promise.all([
      import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-cache.ts"),
      import("/apps/desktop/src/renderer/platform/bridge/design-frame-runtime.ts"),
      import("/apps/desktop/src/renderer/features/design-workspace/state/design-runtime-store.ts"),
      import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-ui.ts"),
    ]);
    const frame = cache.designWorkspaceSnapshotCache.getSnapshot("ws_design_harness").data
      ?.frames.find((candidate) => candidate.file === "home.html");
    const runtime = runtimes.designFrameRuntime("ws_design_harness", "home.html");
    const state = store.designRuntimeFrameState("ws_design_harness", "home.html");
    const view = ui.designWorkspaceView("ws_design_harness");
    const details = state?.detailsByNode["home-heading"];
    return Boolean(frame && runtime?.sourceVersion === frame.sourceVersion &&
      state?.sourceVersion === frame.sourceVersion && details?.sourceVersion === frame.sourceVersion &&
      details.parentCoordinateSpace !== null && view.selectedNodeIds.includes("home-heading"));
  });
}

async function runDesignCanvasFocusReturnSmoke({ page, check }) {
  // The shell folds the sidebar with ⌘B. It listens from the start, so it
  // hears every key before the canvas does.
  await page.addInitScript(() => {
    window.__sidebarFolds = 0;
    window.addEventListener("keydown", (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key === "b" && !event.defaultPrevented) window.__sidebarFolds++;
    });
  });
  await page.goto(
    `${new URL(page.url()).origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html?autoLayout`,
    { waitUntil: "networkidle" },
  );
  await openLayersDrawer(page);
  await editLayer(page, page.locator('[data-design-sidebar-panel] [data-design-layer-id="home-heading"]'));
  await waitForHeadingNudgeReady(page);
  const size = page.getByRole("textbox", { name: "Size", exact: true });
  await expect(size).toBeEnabled();
  const canvasFocused = () =>
    page.evaluate(() => document.activeElement?.closest?.("[data-design-canvas-viewport]") !== null);
  const transactions = () =>
    page.evaluate(() => (window.__zerosHarnessWorkbenchOperations ?? []).filter((operation) => operation === "design.transaction.apply").length);
  const transactionBase = await transactions();
  await size.fill("20");
  await size.press("Enter");
  await expect.poll(canvasFocused).toBe(true);
  await expect.poll(() => writes(page)).toBe(1);
  check("Enter commits an inspector field and returns focus to the canvas", true);

  await size.fill("21");
  await size.press("Escape");
  await expect.poll(canvasFocused).toBe(true);
  expect(await writes(page)).toBe(1);
  check("Escape reverts an inspector field and returns focus to the canvas", true);

  await page.evaluate(() => {
    window.__zerosHarnessDesignTransactionGate = new Promise((resolve) => {
      window.__zerosReleaseFocusReturnNudge = () => {
        delete window.__zerosHarnessDesignTransactionGate;
        resolve();
      };
    });
  });
  await page.keyboard.press("ArrowRight");
  await expect.poll(transactions).toBe(transactionBase + 1);
  await page.keyboard.press("ArrowRight");
  await page.waitForTimeout(300);
  expect(await transactions()).toBe(transactionBase + 1);
  await page.evaluate(() => window.__zerosReleaseFocusReturnNudge());
  await expect.poll(transactions).toBe(transactionBase + 2);
  check("arrows nudge after an inspector commit, including while the prior move settles", true);

  await editLayer(page, page.locator('[data-design-sidebar-panel] [data-design-layer-id="home-heading"]'));
  await waitForHeadingNudgeReady(page);
  await page.keyboard.press("ArrowRight");
  await expect.poll(transactions).toBe(transactionBase + 3);
  check("a pointer-clicked Layers row hands arrows to canvas nudging", true);

  const weight = () => page.frameLocator('[data-design-frame="home.html"] iframe[data-design-document-ready]').first()
    .locator('[data-oid="home-heading"]').evaluate((node) => getComputedStyle(node).fontWeight);
  await waitForHeadingNudgeReady(page);
  const plain = await weight();
  await page.keyboard.press("ControlOrMeta+b");
  await expect.poll(weight).not.toBe(plain);
  check("the bold key changes the selected text and leaves the sidebar alone", await page.evaluate(() => window.__sidebarFolds) === 0);
  await page.locator('[data-design-frame="home.html"] [data-design-frame-label]').click();
  await page.keyboard.press("ControlOrMeta+b");
  check("without a text the same key is the sidebar's", await page.evaluate(() => window.__sidebarFolds) === 1);

  // In the moment after the click the canvas doesn't know the layer yet.
  const folded = await page.evaluate(async () => {
    const { useDesignWorkspaceUiStore } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-ui.ts");
    const canvas = document.querySelector("[data-design-canvas-viewport]");
    canvas.focus();
    useDesignWorkspaceUiStore.getState().setSelection("ws_design_harness", "pricing.html", "pricing-heading");
    canvas.dispatchEvent(new KeyboardEvent("keydown", { key: "b", code: "KeyB", metaKey: true, bubbles: true, cancelable: true }));
    return window.__sidebarFolds;
  });
  check("the key right after a click never folds the sidebar", folded === 1);
}

/** Design inspector fields ring on mouse focus too, as in Figma. */
export async function runDesignFieldMouseFocusSmoke({ page, check }) {
  await page.goto(
    `${new URL(page.url()).origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html?layoutGestures`,
    { waitUntil: "networkidle" },
  );
  await openLayersDrawer(page);
  await editLayer(page, page.locator('[data-design-sidebar-panel] [data-design-layer-id="home-heading"]'));
  const width = page.getByRole("textbox", { name: "W", exact: true });
  await expect(width).toHaveValue("100");
  // "ring" is the exact inset accent edge; "none" is the field's rest.
  const ring = () =>
    width.evaluate((input) => {
      const probe = document.createElement("span");
      probe.style.boxShadow = "inset 0 0 0 1px var(--accent)";
      input.closest("[data-design-inspector]").append(probe);
      const edge = getComputedStyle(probe).boxShadow;
      probe.remove();
      const shadow = getComputedStyle(input.closest(".zd-field")).boxShadow;
      return shadow === edge ? "ring" : shadow;
    });
  check("an inspector field shows no ring at rest", (await ring()) === "none");
  await width.click();
  await expect(width).toBeFocused();
  // The ring eases in, so wait for it to settle rather than read it once.
  const settles = (want) =>
    expect
      .poll(ring)
      .toBe(want)
      .then(() => true, () => false);
  check("clicking an inspector field rings it in the accent edge", await settles("ring"));
  await width.press("Escape");
  await width.blur();
  check("the ring leaves with focus", await settles("none"));
}

export async function runDesignInspectorEditsSmoke(context) {
  await runDesignCanvasFocusReturnSmoke(context);
  await runDesignTransformCommitSmoke(context);
  await runDesignFieldHistorySmoke(context);
  await runDesignFieldMouseFocusSmoke(context);
  await runDesignFillHistorySmoke(context);
  await runDesignScrubLeadingPreviewSmoke(context);
  await runDesignColorInputRacesSmoke(context);
  await runDesignPaintRemovalSmoke(context);
  await runDesignMixedSelectionSmoke(context);
}

/** Two text layers that differ read Mixed everywhere they differ, never a
 * single value; one edit then sets both. */
export async function runDesignMixedSelectionSmoke({ page, check }) {
  await openHeading(page);
  await openLayersDrawer(page);
  await page
    .locator('[data-design-sidebar-panel] [data-design-layer-id="home-copy"]')
    .click({ modifiers: ["Shift"] });
  await showPropertiesTab(page);
  const inspector = page.locator("[data-design-inspector]");
  const width = inspector.getByRole("textbox", { name: "W", exact: true });
  const fill = inspector
    .getByRole("textbox", { name: "Color", exact: true });
  await expect(width).toHaveValue("");
  await expect(width).toHaveAttribute("placeholder", "Mixed");
  await expect(fill).toHaveValue("");
  await expect(fill).toHaveAttribute("placeholder", "Mixed");
  await expect(
    inspector.locator("[data-design-style-property=color] [data-design-color-mixed]"),
  ).toHaveCount(1);
  check("two differing text layers read Mixed for W and Color, behind a neutral swatch", true);
  await fill.fill("112233");
  await fill.press("Enter");
  const runtime = page.frameLocator(
    '[data-design-frame="home.html"] iframe[data-design-document-buffer="displayed"][data-design-document-ready]',
  );
  for (const id of ["home-heading", "home-copy"])
    await expect
      .poll(() =>
        runtime.locator(`[data-oid="${id}"]`).evaluate((element) => getComputedStyle(element).color),
      )
      .toBe("rgb(17, 34, 51)");
  await expect(fill).toHaveValue(/^112233$/i);
  check("a colour typed over Mixed sets every selected layer and ends Mixed", true);
}

export async function runDesignPaintRemovalSmoke({ page, check }) {
  await openHeading(page);
  await page.evaluate(async () => {
    const { designWorkspaceSnapshotCache, updateDesignNodeStylesCached } =
      await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-cache.ts");
    const workspaceId = "ws_design_harness";
    const frame = designWorkspaceSnapshotCache
      .peekSnapshot(workspaceId)
      .data.frames.find((item) => item.file === "home.html");
    await updateDesignNodeStylesCached(workspaceId, {
      frame: frame.file,
      sourceVersion: frame.sourceVersion,
      nodeId: "home-hero",
      styles: { border: "2px solid red", background: "blue" },
    });
  });
  await editLayer(page, page.locator('[data-design-sidebar-panel] [data-design-layer-id="home-hero"]'));
  // Position lives in Stroke settings with the style and per-side widths.
  await page
    .getByRole("button", { name: "Stroke settings", exact: true })
    .click();
  await page
    .getByRole("combobox", { name: "Stroke position", exact: true })
    .click();
  await page.getByRole("option", { name: "Outside", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Remove stroke", exact: true }),
  ).toHaveCount(0);
  const removeOutline = page.getByRole("button", {
    name: "Remove outline",
    exact: true,
  });
  await expect(removeOutline).toBeVisible();
  await removeOutline.click();
  await expect(removeOutline).toHaveCount(0);
  const removeFill = page.getByRole("button", {
    name: "Remove fill",
    exact: true,
  });
  await removeFill.click();
  await expect(removeFill).toHaveCount(0);
  check(
    "moving and removing shorthand paint clears its original stroke and fill rows",
    true,
  );
}
