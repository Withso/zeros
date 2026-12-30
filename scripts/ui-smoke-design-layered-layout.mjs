import { expect } from "@playwright/test";
import { clickFramePlay, editLayer, openLayersDrawer, waitForDesignInspectorSelection, showPropertiesTab } from "./ui-smoke-design-helpers.mjs";

/** A CSS-authored background and flow content must survive actual inspector
 * actions, source transactions, layer rename, history and whole-frame Play. */
export async function runDesignLayeredLayoutSmoke({ page, check }) {
  const origin = new URL(page.url()).origin;
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(
    `${origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html?layeredLayout&layoutGestures`,
    { waitUntil: "networkidle" },
  );
  await openLayersDrawer(page);
  const frame = page.locator('[data-design-frame="home.html"]');
  const frameRow = page.locator('[data-design-frame-row="home.html"]');
  const content = page.frameLocator(
    '[data-design-frame="home.html"] iframe[data-design-document-buffer="displayed"][data-design-document-ready]',
  );
  const root = content.locator('[data-oid="home-main"]');
  const backdrop = content.locator('[data-oid="home-field"]');
  const copy = content.locator('[data-oid="home-hero"]');
  const heading = content.locator('[data-oid="home-heading"]');
  const layout = page.locator("[data-design-floating-panel][aria-label=Properties]");
  await expect(root).toBeAttached();
  await editLayer(page, frameRow);
  await waitForDesignInspectorSelection(page);
  // Use the user's actual frame dimensions through the real geometry fields.
  for (const [label, value] of [
    ["W", "960"],
    ["H", "600"],
  ]) {
    await layout.getByLabel(label, { exact: true }).fill(value);
    await layout.getByLabel(label, { exact: true }).press("Enter");
    await expect
      .poll(() =>
        root.evaluate(
          (element, label) =>
            Math.round(
              element.getBoundingClientRect()[
                label === "W" ? "width" : "height"
              ],
            ),
          label,
        ),
      )
      .toBe(Number(value));
  }
  const composition = async () => {
    const state = await root.evaluate((element) => {
      const box = element.getBoundingClientRect();
      const layers = ["home-heading", "home-mark-b"].map((id) => {
        const layer = element.querySelector(`[data-oid="${id}"]`);
        const rect = layer.getBoundingClientRect();
        return (
          rect.top >= box.top &&
          rect.bottom < box.bottom &&
          getComputedStyle(layer).opacity === "1"
        );
      });
      const backdrop = element.querySelector('[data-oid="home-field"]');
      const fixed = element.querySelector('[data-oid="home-fixed"]');
      return (
        layers.every(Boolean) &&
        getComputedStyle(backdrop).position === "absolute" &&
        getComputedStyle(fixed).position === "fixed"
      );
    });
    expect(state).toBe(true);
  };
  await composition();
  check(
    "delayed entrance animations leave text and selection geometry visible while editing",
    true,
  );

  for (const [label, display] of [
    ["Vertical", "flex"],
    ["None", "block"],
    ["Horizontal", "flex"],
    ["None", "block"],
    ["Grid", "grid"],
  ]) {
    await layout
      .getByRole("button", { name: `Auto layout: ${label}`, exact: true })
      .click();
    await expect
      .poll(() => root.evaluate((element) => getComputedStyle(element).display))
      .toBe(display);
    await composition();
  }
  check(
    "Auto layout toggles preserve background overlays, fixed layers and content inside a clipped frame",
    true,
  );
  expect(await backdrop.getAttribute("style")).toBeNull();
  check(
    "layout changes do not persist positioning or fixed dimensions onto the authored background",
    true,
  );

  await openLayersDrawer(page);
  await frameRow.focus();
  await page.keyboard.press("ControlOrMeta+z");
  await expect
    .poll(() => root.evaluate((element) => getComputedStyle(element).display))
    .toBe("block");
  await composition();
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect
    .poll(() => root.evaluate((element) => getComputedStyle(element).display))
    .toBe("grid");
  await composition();

  // Two quick steps of history: the first one lands while the second is only
  // painted. The panel stays usable all the while, and a click in it counts.
  await showPropertiesTab(page);
  const none = layout.getByRole("button", { name: "Auto layout: None", exact: true });
  await expect(none).toBeEnabled();
  await page.waitForTimeout(800);
  await page.evaluate(() => {
    window.__layoutButtonLost = 0;
    new MutationObserver(() => {
      const button = document.querySelector('[aria-label="Auto layout: None"]');
      if (!button || button.disabled) window.__layoutButtonLost++;
    }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["disabled"] });
  });
  await page.keyboard.press("ControlOrMeta+z");
  await expect
    .poll(() => root.evaluate((element) => getComputedStyle(element).display))
    .toBe("block");
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect
    .poll(() => root.evaluate((element) => getComputedStyle(element).display))
    .toBe("grid");
  await page.waitForTimeout(1_200);
  check("the style panel stays usable between two quick steps of Undo and Redo",
    (await page.evaluate(() => window.__layoutButtonLost)) === 0);

  // Undo pressed while the latest layout edit is still saving must not paint
  // a predicted inverse under that edit: the edit would record the predicted
  // pixels as its baseline and Undo would land on an older layout.
  await none.click();
  await expect
    .poll(() => root.evaluate((element) => getComputedStyle(element).display))
    .toBe("block");
  await composition();
  await page.waitForTimeout(800);
  await page.evaluate(() => { window.__zerosHarnessStyleDelay = 400; });
  await layout.getByRole("button", { name: "Auto layout: Vertical", exact: true }).click();
  await expect
    .poll(() => root.evaluate((element) => getComputedStyle(element).display))
    .toBe("flex");
  await openLayersDrawer(page);
  await frameRow.focus();
  await page.keyboard.press("ControlOrMeta+z");
  await expect
    .poll(() => root.evaluate((element) => getComputedStyle(element).display))
    .toBe("block");
  await page.waitForTimeout(600);
  check(
    "Undo pressed while a layout edit is still saving restores that edit's own baseline",
    (await root.evaluate((element) => getComputedStyle(element).display)) === "block",
  );
  await page.evaluate(() => { window.__zerosHarnessStyleDelay = 50; });
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect
    .poll(() => root.evaluate((element) => getComputedStyle(element).display))
    .toBe("flex");
  await showPropertiesTab(page);
  await layout.getByRole("button", { name: "Auto layout: Grid", exact: true }).click();
  await expect
    .poll(() => root.evaluate((element) => getComputedStyle(element).display))
    .toBe("grid");
  await composition();
  check(
    "Undo and Redo restore the composition through the real source history lane",
    true,
  );

  await openLayersDrawer(page);
  if ((await frameRow.getAttribute("aria-expanded")) !== "true")
    await frameRow.locator("[data-layer-disclosure]").click();
  const backgroundRow = page.locator('[data-design-layer-id="home-field"]');
  await backgroundRow.locator("[data-design-layer-name]").dblclick();
  const name = page.getByRole("textbox", { name: "Layer name", exact: true });
  await name.fill("Background orbs");
  await name.press("Enter");
  await expect(backgroundRow.locator("[data-design-layer-name]")).toHaveText(
    "Background orbs",
  );
  await composition();
  check(
    "renaming an overlay changes its label without changing the artboard layout",
    true,
  );

  await clickFramePlay(page, "home.html");
  await expect
    .poll(() =>
      heading.evaluate((element) =>
        element
          .getAnimations()
          .some((animation) => animation.playState === "running"),
      ),
    )
    .toBe(true);
  await clickFramePlay(page, "home.html");
  await expect
    .poll(() =>
      heading.evaluate((element) => getComputedStyle(element).opacity),
    )
    .toBe("1");
  await composition();
  check(
    "stopping Play restores visible text after delayed looping animations",
    true,
  );

  const before = await copy.evaluate((element) =>
    element.getBoundingClientRect().toJSON(),
  );
  // Play left the Layers tab for the header's Play button.
  await openLayersDrawer(page);
  // Renaming a second layer exercises the saved-generation path again.
  const copyRow = page.locator('[data-design-layer-id="home-hero"]');
  const displayedBuffer =
    '[data-design-frame="home.html"] iframe[data-design-document-buffer="displayed"]';
  const previousBuffer = await page.locator(displayedBuffer).elementHandle();
  await copyRow.press("F2");
  await name.fill("Content");
  await name.press("Enter");
  await expect(copyRow.locator("[data-design-layer-name]")).toHaveText(
    "Content",
  );
  // The layer name updates a few frames before the saved document becomes the
  // displayed buffer; measuring in that window reads a frame being detached.
  await expect
    .poll(() =>
      page.evaluate(
        ([selector, previous]) => {
          const shown = document.querySelector(selector);
          return shown !== previous && !!shown?.hasAttribute("data-design-document-ready");
        },
        [displayedBuffer, previousBuffer],
      ),
    )
    .toBe(true);
  expect(
    await copy.evaluate((element) => element.getBoundingClientRect().toJSON()),
  ).toEqual(before);
  check("saved layer renames retain measured content bounds", true);
}
