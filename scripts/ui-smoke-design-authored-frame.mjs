import { expect } from "@playwright/test";
import {
  designLayoutMenuState,
  editLayer, openHomeLayers, openLayersDrawer, showPropertiesTab,
} from "./ui-smoke-design-helpers.mjs";
// An unmarked, visibly smaller HTML root must remain a real layer beneath the
// canvas frame. Exercise both rows through the production inspector and API.
export async function runDesignAuthoredFrameSmoke({ page, waitFor, check }) {
  await page.goto(
    `${new URL(page.url()).origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html?authoredFrame`,
    { waitUntil: "networkidle" },
  );
  await openLayersDrawer(page);
  const layers = page.locator("[data-design-sidebar-panel]");
  const frame = page.locator('[data-design-frame="home.html"]');
  const label = frame.locator("[data-design-frame-label]");
  const layout = page.locator("[data-design-floating-panel][aria-label=Properties]");
  const position = page.locator("[data-design-position-section]");
  const runtime = page.frameLocator(
    '[data-design-frame="home.html"] iframe[data-design-document-buffer="displayed"][data-design-document-ready]',
  );
  const body = runtime.locator("body");
  const red = runtime.locator('[data-oid="home-main"]');
  const row = layers.locator('[data-design-layer-id="home-main"]');
  const childRow = layers.locator('[data-design-layer-id="red-child"]');
  const committed = async (action) => {
    const before = await body.evaluate(
      (el) => el.ownerDocument.defaultView.__zerosDesignSourceVersion,
    );
    await action();
    await waitFor(
      () =>
        body.evaluate(
          (el, before) =>
            el.ownerDocument.defaultView.__zerosDesignSourceVersion !== before,
          before,
        ),
      "authored-frame-commit",
    );
  };
  await label.click();
  await waitFor(() => red.count(), "authored-frame-ready");
  const canvasRow = layers.locator('[data-design-frame-row="home.html"]');
  if ((await canvasRow.getAttribute("aria-expanded")) !== "true")
    await canvasRow.press("ArrowRight");
  await row.waitFor({ state: "visible" });
  check(
    "the visible red frame remains a separate layer under the canvas frame",
    (await row.count()) === 1 &&
      (await row.getAttribute("aria-selected")) === "false",
  );
  await showPropertiesTab(page);
  check(
    "the canvas frame with an authored child offers its children's actions in None, and no constraints of its own",
    (await designLayoutMenuState(page, "Align children left")) === "enabled" &&
      (await position.locator("[data-design-layout-constraints]").count()) === 0,
  );
  await editLayer(page, row);
  // A blocking lint error reads message first, then its line (decision D7).
  await page.evaluate(async () => {
    const { designWorkspaceSnapshotCache } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-cache.ts");
    const snapshot = designWorkspaceSnapshotCache.peekSnapshot("ws_design_harness").data;
    designWorkspaceSnapshotCache.setData("ws_design_harness", { ...snapshot, lint: { ...snapshot.lint, violations: [{
      ruleId: "spacing-scale", severity: "error", message: "Spacing is off the 4px scale: marginLeft=2px.",
      file: "home.html", line: 12, column: 1, oid: "home-main" }] } });
  });
  const blocking = page.locator("[data-design-lint-blocking]");
  await blocking.waitFor({ state: "visible" });
  check(
    "a blocking lint row says the message first and the line after",
    (await blocking.innerText()).replace(/\s+/g, " ").trim() === "Spacing is off the 4px scale: marginLeft=2px · Line 12",
  );
  await page.evaluate(async () => {
    const { designWorkspaceSnapshotCache } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-cache.ts");
    const snapshot = designWorkspaceSnapshotCache.peekSnapshot("ws_design_harness").data;
    designWorkspaceSnapshotCache.setData("ws_design_harness", { ...snapshot, lint: { ...snapshot.lint, violations: [] } });
  });
  await blocking.waitFor({ state: "detached" });
  // Tab back into the tree. A pointer-focused row gives arrows to the canvas.
  await row.press("Tab");
  await page.keyboard.press("Shift+Tab");
  await expect(row).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await childRow.waitFor({ state: "visible" });
  check(
    "expanding the authored frame reveals its own child layer",
    (await row.getAttribute("aria-selected")) === "true" &&
      (await canvasRow.getAttribute("aria-selected")) === "false",
  );
  await editLayer(page, childRow);
  check(
    "an empty, freely placed child offers no children's actions but its own constraints",
    (await designLayoutMenuState(page, "Align children left")) === "absent" &&
      (await position.locator("[data-design-layout-constraints]").count()) === 1,
  );
  for (const [target, other, mode, display] of [
    ["canvas", red, "Vertical", "flex"],
    ["red", body, "Grid", "grid"],
    ["canvas", red, "None", "block"],
  ]) {
    if (target === "canvas") {
      await label.click();
      await showPropertiesTab(page);
    } else await editLayer(page, row);
    const before = await other.evaluate((el) => el.style.display);
    await committed(() =>
      layout
        .getByRole("button", { name: `Auto layout: ${mode}`, exact: true })
        .click(),
    );
    check(
      `${mode} edits the ${target} frame without rewriting the other frame`,
      (await (target === "canvas" ? body : red).evaluate(
        (el, display) => getComputedStyle(el).display === display,
        display,
      )) &&
        (await other.evaluate(
          (el, before) => el.style.display === before,
          before,
        )),
    );
  }
  await label.click();
  const redBefore = await red.evaluate((el) => el.style.cssText);
  await committed(() =>
    layout.getByRole("switch", { name: "Clip content", exact: true }).click(),
  );
  const revealChildren = async () => {
    await openHomeLayers(page);
    if (await row.getAttribute("aria-expanded") !== "true") await row.locator("[data-layer-disclosure]").click();
    await expect(childRow).toBeVisible();
  };
  await revealChildren();
  check(
    "canvas clipping preserves the authored frame's styles and layer rows",
    (await red.evaluate(
      (el, before) => el.style.cssText === before,
      redBefore,
    )) &&
      (await row.isVisible()) &&
      (await childRow.isVisible()),
  );
  const grandchildBefore = await runtime
    .locator('[data-oid="red-child"]')
    .evaluate((el) => el.style.cssText);
  await showPropertiesTab(page);
  await committed(async () => {
    await layout.getByRole("button", { name: "More layout actions" }).click();
    await page
      .getByRole("menuitem", { name: "Align children top", exact: true })
      .click();
  });
  check(
    "canvas alignment moves its direct frame without rewriting the grandchild",
    (await red.evaluate(
      (el) => Math.abs(el.getBoundingClientRect().top) < 1,
    )) &&
      (await runtime
        .locator('[data-oid="red-child"]')
        .evaluate(
          (el, before) => el.style.cssText === before,
          grandchildBefore,
        )),
  );
  await editLayer(page, row);
  const height = layout.getByLabel("H", { exact: true });
  const heightReady = await waitFor(
    async () => (await height.inputValue()) === "64",
    "authored-frame-height-input",
  );
  check("the inspector targets the authored frame before resizing", heightReady);
  if (!heightReady) return;
  await height.fill("900");
  await committed(() => height.press("Enter"));
  const heightApplied = await waitFor(
    () => red.evaluate((el) => el.style.height === "900px"),
    "authored-frame-height-committed",
  );
  check("the authored frame grows to 900px before hit testing", heightApplied);
  if (!heightApplied) return;
  await page.getByLabel("Design canvas", { exact: true }).focus();
  await page.keyboard.press("Escape");
  const fullBounds = await frame.boundingBox();
  await page.mouse.click(
    fullBounds.x + fullBounds.width * 0.5,
    fullBounds.y + fullBounds.height * 0.5,
  );
  await openHomeLayers(page);
  check(
    "the outer frame takes precedence over a viewport-sized authored child",
    (await canvasRow.getAttribute("aria-selected")) === "true",
  );
  await page.keyboard.down("ControlOrMeta");
  await page.mouse.click(
    fullBounds.x + fullBounds.width * 0.5,
    fullBounds.y + fullBounds.height * 0.5,
  );
  await page.keyboard.up("ControlOrMeta");
  await waitFor(
    () => row.getAttribute("aria-selected").then((value) => value === "true"),
    "authored-frame-deep-selection",
  );
  check(
    "a viewport-sized authored frame stays selectable on the canvas",
    (await row.getAttribute("aria-selected")) === "true",
  );
  await showPropertiesTab(page);
  await height.fill("64");
  await committed(() => height.press("Enter"));
  // Draw on the white portion, outside the red layer: this belongs to the
  // canvas body, not to the first main element elsewhere in the document.
  await page.getByRole("button", { name: "Frame tool", exact: true }).click();
  const bounds = await frame.boundingBox();
  await page.mouse.move(
    bounds.x + bounds.width * 0.3,
    bounds.y + bounds.height * 0.5,
  );
  await page.mouse.down();
  await page.mouse.move(
    bounds.x + bounds.width * 0.5,
    bounds.y + bounds.height * 0.7,
    { steps: 5 },
  );
  await page.mouse.up();
  await waitFor(
    () => runtime.locator("body > div[data-oid]").count(),
    "authored-frame-sibling-created",
  );
  await revealChildren();
  check(
    "drawing on the canvas background adds a sibling without replacing existing layers",
    (await red.count()) === 1 &&
      (await runtime.locator('[data-oid="red-child"]').count()) === 1 &&
      (await row.isVisible()) &&
      (await childRow.isVisible()),
  );
}
