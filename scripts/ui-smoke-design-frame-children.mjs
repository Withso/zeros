import { expect } from "@playwright/test";
import { designFrameElementBox, designLayoutMenuState, editLayer, openLayersDrawer, showPropertiesTab, waitForDesignInspectorSelection } from "./ui-smoke-design-helpers.mjs";

// An empty authored frame exercises the real creation path, unlike the seeded
// landing page. All source edits go through the harness's in-memory Design API.
export async function runDesignFrameChildrenSmoke({ page, waitFor, check }) {
  const origin = new URL(page.url()).origin;
  await page.goto(
    `${origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html?emptyFrame`,
    { waitUntil: "networkidle" },
  );
  await openLayersDrawer(page);
  const layers = page.locator("[data-design-sidebar-panel]");
  const layout = page.locator("[data-design-floating-panel][aria-label=Properties]");
  const frame = page.locator('[data-design-frame="home.html"]');
  const runtime = () =>
    page.frameLocator(
      '[data-design-frame="home.html"] iframe[data-design-document-buffer="displayed"][data-design-document-ready]',
    );
  const committed = async (action) => {
    const root = runtime().locator('[data-oid="home-main"]');
    const before = await root.evaluate(
      (el) => el.ownerDocument.defaultView.__zerosDesignSourceVersion,
    );
    await action();
    await waitFor(
      () =>
        root.evaluate(
          (el, before) =>
            el.ownerDocument.defaultView.__zerosDesignSourceVersion !== before,
          before,
        ),
      "frame-style-committed",
    );
  };
  await frame.locator("[data-design-frame-label]").click();
  await waitFor(
    () => runtime().locator('[data-oid="home-main"]').count(),
    "empty-frame-runtime",
  );
  check(
    "an empty canvas frame has no duplicate root layer or child controls",
    (await layers.locator('[data-design-layer-id="home-main"]').count()) ===
      0 &&
      (await designLayoutMenuState(page, "Align children left")) === "absent" &&
      (await page.locator("[data-design-layout-constraints]").count()) === 0,
  );
  const frameCount = await page.locator("[data-design-frame]").count();
  const draw = async () => {
    await page.getByRole("button", { name: "Frame tool", exact: true }).click();
    const bounds = await frame.boundingBox();
    await page.mouse.move(
      bounds.x + bounds.width * 0.25,
      bounds.y + bounds.height * 0.25,
    );
    await page.mouse.down();
    await page.mouse.move(
      bounds.x + bounds.width * 0.6,
      bounds.y + bounds.height * 0.5,
      { steps: 6 },
    );
    await page.mouse.up();
  };
  // Sample every painted state from release until the child is confirmed: a
  // drawn child paints in its live document at once, and neither Layers nor
  // the inspector may fall back to a loading or empty view meanwhile.
  await page.evaluate(() => {
    const probe = { states: [], buffers: new Set(), done: false };
    window.__designChildCreation = probe;
    const sample = () => {
      const layers = document.querySelector("[data-design-sidebar-panel]");
      const header = document.querySelector("[data-design-inspector-header]")?.getAttribute("data-design-selection-type") ?? "";
      probe.states.push({
        pending: [...(layers?.querySelectorAll("span") ?? [])].some((span) => /^Loading/.test(span.textContent ?? "")),
        empty: header === "Nothing selected" || header === "Page",
      });
      for (const iframe of document.querySelectorAll('[data-design-frame="home.html"] iframe[data-design-document-buffer]'))
        probe.buffers.add(iframe);
      if (!probe.done) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
  await draw();
  await waitFor(
    () => runtime().locator('[data-oid="home-main"] > [data-oid]').count(),
    "drawn-child-frame",
  );
  const childId = await runtime()
    .locator('[data-oid="home-main"] > [data-oid]')
    .getAttribute("data-oid");
  check(
    "drawing inside a frame creates one real child, not another canvas document",
    (await page.locator("[data-design-frame]").count()) === frameCount,
  );
  await waitFor(
    () => layers.locator(`[data-design-layer-id="${childId}"][aria-selected="true"]`).count(),
    "drawn-child-layer-selected",
  );
  await page.waitForTimeout(300);
  const creation = await page.evaluate(() => {
    const probe = window.__designChildCreation;
    probe.done = true;
    return {
      pending: probe.states.some((state) => state.pending),
      empty: probe.states.some((state) => state.empty),
      buffers: probe.buffers.size,
    };
  });
  check(
    "a drawn child paints in place: no document reload, loading row or empty inspector",
    creation.buffers === 1 && !creation.pending && !creation.empty,
    JSON.stringify(creation),
  );
  const childRow = layers.locator(`[data-design-layer-id="${childId}"]`);
  await editLayer(page, childRow);
  check(
    "the new empty child starts with None and offers no children's actions",
    (await layout
      .getByRole("button", { name: "Auto layout: None", exact: true })
      .getAttribute("aria-pressed")) === "true" &&
      (await designLayoutMenuState(page, "Align children left")) === "absent",
  );
  await frame.locator("[data-design-frame-label]").click();
  check(
    "a frame with a real child offers its children's actions in None",
    (await designLayoutMenuState(page, "Align children left")) === "enabled" &&
      (await designLayoutMenuState(page, "Resize to fit")) === "enabled",
  );
  for (const [targetId, otherId, mode, display] of [
    ["home-main", childId, "Vertical", "flex"],
    [childId, "home-main", "Grid", "grid"],
    ["home-main", childId, "None", "block"],
  ]) {
    if (targetId === "home-main")
      await frame.locator("[data-design-frame-label]").click();
    else await editLayer(page, childRow);
    const other = runtime().locator(`[data-oid="${otherId}"]`);
    const before = await other.evaluate((el) => el.style.display);
    await committed(() =>
      layout
        .getByRole("button", { name: `Auto layout: ${mode}`, exact: true })
        .click(),
    );
    check(
      `${mode} applies only to its selected frame`,
      await waitFor(
        async () =>
          (await runtime()
            .locator(`[data-oid="${targetId}"]`)
            .evaluate(
              (el, display) => el.style.display === display,
              display,
            )) &&
          (await other.evaluate(
            (el, before) => el.style.display === before,
            before,
          )),
        `isolated-${mode}`,
      ),
    );
  }
  const root = runtime().locator('[data-oid="home-main"]');
  const child = runtime().locator(`[data-oid="${childId}"]`);
  const rootStyle = await root.evaluate((el) => el.style.cssText);
  await editLayer(page, childRow);
  await committed(() =>
    page.locator("[data-design-position-section]").getByRole("button", { name: "Rotate 90° clockwise" }).click(),
  );
  await committed(() =>
    layout.getByRole("switch", { name: "Clip content", exact: true }).click(),
  );
  check(
    "rotation and clipping on a child leave the parent's declarations unchanged",
    await root.evaluate((el, before) => el.style.cssText === before, rootStyle),
  );
  await openLayersDrawer(page);
  const canvasRow = layers.locator('[data-design-frame-row="home.html"]');
  await canvasRow.click({ position: { x: 80, y: 14 } });
  if ((await canvasRow.getAttribute("aria-expanded")) !== "true")
    await canvasRow.locator("[data-layer-disclosure]").click();
  await expect(childRow).toBeVisible();
  await showPropertiesTab(page);
  const childStyle = await child.evaluate((el) => el.style.cssText);
  await committed(() =>
    layout.getByRole("switch", { name: "Clip content", exact: true }).click(),
  );
  const opacity = page
    .locator("[data-design-inspector]")
    .getByLabel("Opacity", { exact: true });
  await opacity.fill("70");
  await committed(() => opacity.press("Enter"));
  check(
    "parent clipping and opacity edits do not rewrite child styles",
    await child.evaluate(
      (el, before) => el.style.cssText === before,
      childStyle,
    ),
  );
  await committed(async () => {
    await layout
      .getByRole("button", { name: "Auto layout: Vertical", exact: true })
      .evaluate((button) => button.click());
    await editLayer(page, childRow);
  });
  check(
    "switching selection during a style commit preserves the original target",
    (await root.evaluate((el) => el.style.display === "flex")) &&
      (await child.evaluate((el) => el.style.display === "grid")),
  );
  await committed(() =>
    page.locator("[data-design-position-section]").getByRole("button", { name: "Rotate 90° clockwise" }).click(),
  );
  await committed(() =>
    page.locator("[data-design-position-section]").getByRole("button", { name: "Rotate 90° clockwise" }).click(),
  );
  await committed(() =>
    page.locator("[data-design-position-section]").getByRole("button", { name: "Rotate 90° clockwise" }).click(),
  );
  // Draw inside the existing child at its current painted position; its Grid
  // layout accepts the new frame in flow while that frame starts with None.
  const childBounds = await designFrameElementBox(runtime().owner(), child);
  await page.getByRole("button", { name: "Frame tool", exact: true }).click();
  await page.mouse.move(childBounds.x + 8, childBounds.y + 8);
  await page.mouse.down();
  await page.mouse.move(childBounds.x + 35, childBounds.y + 30, { steps: 5 });
  await page.mouse.up();
  await waitFor(
    () => runtime().locator(`[data-oid="${childId}"] > [data-oid]`).count(),
    "nested-frame-child",
  );
  check(
    "drawing inside a Grid child inserts into that child and defaults the new frame to None",
    await runtime()
      .locator(`[data-oid="${childId}"] > [data-oid]`)
      .evaluate(
        (el) =>
          el.style.display === "block" && el.style.position === "relative",
      ),
  );
  await editLayer(page, childRow);
  await waitForDesignInspectorSelection(page);
  check(
    "the grid child exposes both axes of child alignment",
    (await layout.getByRole("group", { name: "Align children across", exact: true }).count()) === 1 &&
      (await layout.getByRole("group", { name: "Align children down", exact: true }).count()) === 1,
  );

  // A new top-level frame keeps its drawn rectangle until its document or
  // pixels paint, and is selected together with its full inspector.
  const empty = await page.evaluate(() => {
    const canvas = document.querySelector("[data-design-canvas-viewport]").getBoundingClientRect();
    const clear = (x, y) => {
      const hit = document.elementFromPoint(x, y);
      return hit && !hit.closest("[data-design-frame], [data-design-controls], [data-design-floating-panel], button");
    };
    for (let y = canvas.top + 120; y < canvas.bottom - 200; y += 40)
      for (let x = canvas.left + 80; x < canvas.right - 520; x += 40)
        if (clear(x, y) && clear(x + 160, y + 140) && clear(x + 80, y + 70)) return { x, y };
    return null;
  });
  check("the canvas has room to draw a top-level frame", Boolean(empty));
  if (!empty) return;
  const before = new Set(await page.locator("[data-design-frame]").evaluateAll(
    (frames) => frames.map((frame) => frame.getAttribute("data-design-frame")),
  ));
  await page.evaluate((known) => {
    const probe = { blank: 0, fallback: 0, created: null, done: false };
    window.__designFrameCreation = probe;
    const sample = () => {
      const article = [...document.querySelectorAll("[data-design-frame]")]
        .find((frame) => !known.includes(frame.getAttribute("data-design-frame")));
      const draft = document.querySelector("[data-design-creation-draft]");
      const painted = article?.querySelector('iframe[data-design-document-buffer="displayed"][data-design-document-ready], [data-design-source-ready], [data-design-frame-pixels-ready]');
      if (article) probe.created = article.getAttribute("data-design-frame");
      if (article && !painted && (!draft || getComputedStyle(draft).display === "none")) probe.blank++;
      const inspector = document.querySelector("[data-design-inspector]");
      if (inspector?.querySelector("[data-design-inspector-header]")?.getAttribute("data-design-selection-type") === "Frame" &&
          !inspector.querySelector("[data-design-size-section]")) probe.fallback++;
      if (!probe.done) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  }, [...before]);
  await page.getByRole("button", { name: "Frame tool", exact: true }).click();
  await page.mouse.move(empty.x, empty.y);
  await page.mouse.down();
  await page.mouse.move(empty.x + 160, empty.y + 140, { steps: 6 });
  await page.mouse.up();
  // The Design tab stays shown, so the selection is read on the canvas and
  // the inspector; its Layers row is checked once the probe ends.
  const createdSelected = await waitFor(async () => {
    const created = await page.evaluate(() => window.__designFrameCreation.created);
    return created && (await page.locator(`[data-design-frame="${created}"][data-design-frame-selected]`).count()) === 1 &&
      (await page.locator('[data-design-inspector-header][data-design-selection-type="Frame"]').count()) === 1 &&
      (await layout.count()) === 1;
  }, "top-level-frame-selected");
  check("a new top-level frame is selected with its Layout section", createdSelected);
  await page.waitForTimeout(300);
  const topLevel = await page.evaluate(() => {
    const probe = window.__designFrameCreation;
    probe.done = true;
    return probe;
  });
  check(
    "a new top-level frame never blinks empty or shows the fallback inspector",
    Boolean(topLevel.created) && topLevel.blank === 0 && topLevel.fallback === 0,
    JSON.stringify(topLevel),
  );
  await openLayersDrawer(page);
  check(
    "the new top-level frame's Layers row is selected",
    (await page.locator(`[data-design-frame-row="${topLevel.created}"][aria-selected="true"]`).count()) === 1,
  );
  await drawnInFlow({ page, check, origin });
}

/** A rectangle drawn into a row or column joins it where it was drawn. */
async function drawnInFlow({ page, check, origin }) {
  await page.goto(
    `${origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html?layoutGestures`,
    { waitUntil: "networkidle" },
  );
  await openLayersDrawer(page);
  const frame = page.locator('[data-design-frame="home.html"]');
  const shown = frame.locator('iframe[data-design-document-buffer="displayed"][data-design-document-ready]').contentFrame();
  const order = () => shown.locator('[data-oid="home-hero"]')
    .evaluate((hero) => [...hero.children].map((child) => child.dataset.oid.replace(/-.{36}$/, "")));
  const layer = (id) => page.locator(`[data-design-sidebar-panel] [data-design-layer-id^="${id}"]`);
  const draw = async (from) => {
    await page.getByRole("button", { name: "Rectangle tool", exact: true }).click();
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(from.x + 50, from.y + 20, { steps: 6 });
    await expect.poll(order).toContain("rectangle");
    const during = await order();
    await page.mouse.up();
    await expect(layer("rectangle-")).toHaveAttribute("aria-selected", "true");
    return during;
  };
  await shown.locator('[data-oid="home-action"]').waitFor();
  const last = await shown.locator('[data-oid="home-action"]').boundingBox();
  const between = ["home-heading", "home-copy", "rectangle", "home-action"];
  const during = await draw({ x: last.x - 2, y: last.y + 6 });
  check("a rectangle drawn before a row's last layer is there from the first picture on",
    JSON.stringify(during) === JSON.stringify(between), JSON.stringify(during));
  await expect.poll(order).toEqual(between);
  check("a drawn rectangle is called Rectangle", /^Rectangle/.test((await layer("rectangle-").innerText()).trim()));
  const history = async (key, wanted) => {
    await page.locator("[data-design-canvas-viewport]").focus();
    await page.keyboard.press(key);
    await expect.poll(order).toEqual(wanted);
  };
  await history("ControlOrMeta+z", ["home-heading", "home-copy", "home-action"]);
  await history("ControlOrMeta+Shift+z", between);
  await history("ControlOrMeta+z", ["home-heading", "home-copy", "home-action"]);
  // Until an Undo has landed, a drawing shows as an outline and joins on release.
  await expect.poll(() => page.evaluate(async () => {
    const { designHistoryRunning } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-cache.ts");
    return Boolean(designHistoryRunning("ws_design_harness"));
  })).toBe(false);
  check("Undo takes a drawn rectangle away and Redo puts it back in its place", true);
  // The edge of what is selected is no handle for a drawing tool.
  await layer("home-action").click();
  await expect(page.locator('[data-design-element-overlay="home-action"]')).toBeVisible();
  await draw({ x: last.x - 1, y: last.y + 20 });
  await expect.poll(order).toEqual(between);
  check("a rectangle can begin on the edge of the selected layer",
    await shown.locator('[data-oid="home-action"]').evaluate((el) => el.style.width) === "100px");
}
