import { expect } from "@playwright/test";
import { runDesignRadiusCardSmoke } from "./ui-smoke-design-radius-card.mjs";

// The full panel of the new Design tab (a staff switch, off by default): every
// property a layer can have, in one column, what isn't set with a plus.
// DESIGN_PANEL_SHOTS=<dir> saves pictures for review.
const HARNESS = "apps/desktop/src/renderer/harnesses/harness-design-workspace.html";

export async function runDesignFullPanelSmoke({ page, check }) {
  const origin = new URL(page.url()).origin;
  const canvas = page.locator("[data-design-canvas-viewport]").first();
  const panel = page.locator('[data-design-inspector][data-design-inspector-view="panel"]');
  const shot = async (name) => {
    if (process.env.DESIGN_PANEL_SHOTS) await page.screenshot({ path: `${process.env.DESIGN_PANEL_SHOTS}/${name}.png` });
  };
  const open = async (query) => {
    await page.goto(`${origin}/${HARNESS}?${query}&panelClosed`, { waitUntil: "networkidle" });
    await page.locator('[data-design-frame="home.html"] iframe[data-design-document-ready]').first().waitFor({ timeout: 30_000 });
    await page.evaluate(() => {
      const ui = window.__zerosHarnessDesignSurface.ui.getState();
      ui.setViewport("ws_design_harness", { zoom: 0.4, panX: 60, panY: 120 });
      ui.setPanels("ws_design_harness", { propertiesOpen: false, layersDrawerOpen: false });
    });
  };
  const select = async (...nodes) => {
    await page.evaluate(async (ids) => {
      const { selectDesignTargets } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-selection.ts");
      const { useDesignRuntimeStore } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-runtime-store.ts");
      const { folder } = useDesignRuntimeStore.getState().byWorkspace.ws_design_harness;
      await selectDesignTargets({ workspaceId: "ws_design_harness", folder, targets: ids.map((nodeId) => ({ frame: "home.html", nodeId })) });
    }, nodes);
    await page.waitForTimeout(400);
  };
  const row = (name) => panel.locator(`[data-design-card-row="${name}"]`).first();
  const parts = () => panel.locator("[data-design-panel-group]").evaluateAll((all) => all.map((part) => part.dataset.designPanelGroup).join(" "));
  const focused = () => page.evaluate(() => {
    const at = document.activeElement;
    return `${at.closest("[data-design-card-row]")?.dataset.designCardRow}: ${at.value || at.getAttribute("aria-label")}`;
  });
  const scrolled = () => panel.locator("[data-radix-scroll-area-viewport]").first().evaluate((view) => view.scrollTop);

  // Three boxes in a row.
  await open("layoutGestures&newDesignTab");
  await select("home-heading");
  await canvas.focus();
  await page.keyboard.press("Shift+S");
  await expect(panel).toBeVisible();
  check("a box shows its layout first, then every other part", await parts() === "Layout Size Position Look Text Motion More styles Export" &&
    await panel.locator('[role="tab"]').count() === 0);
  await shot("1-box");

  for (const name of ["Stroke", "Outline", "Drop shadow", "Layer blur", "Background blur", "Transition", "Smallest", "Largest"]) {
    await expect(row(name).getByRole("button", { name: `Add ${name.toLowerCase()}` })).toBeAttached();
  }
  check("what isn't set stands in its place with a plus", true);

  await row("Stroke").getByRole("button").click();
  await expect.poll(focused).toBe("Stroke: 1");
  await page.keyboard.type("3");
  await page.keyboard.press("Tab");
  const frame = page.locator('[data-design-frame="home.html"] iframe[data-design-document-buffer="displayed"]').first().contentFrame();
  const border = () => frame.locator('[data-oid="home-heading"]').evaluate((node) => getComputedStyle(node).borderTopWidth);
  await expect.poll(border).toBe("3px");
  await shot("2-stroke");
  await row("Stroke").getByRole("button", { name: "Remove stroke" }).click();
  await expect.poll(border).toBe("0px");
  await expect.poll(focused).toBe("Stroke: Add stroke");
  await canvas.focus();
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(border).toBe("3px");
  check("a plus adds it with the number ready, a minus takes it away, one step back each", true);

  await panel.locator('[data-design-panel-group="Text"] button').first().click();
  await expect(row("Font")).toBeVisible();
  await row("Color").scrollIntoViewIfNeeded();
  const at = await scrolled();
  const windows = await page.locator("[role=dialog]").count();
  await row("Color").getByRole("button").first().click();
  const colors = panel.locator('[data-design-card="beside"]');
  await expect(colors.getByText("Custom", { exact: true })).toBeVisible();
  const [side, card] = [await panel.boundingBox(), await colors.boundingBox()], stayed = await row("Color").isVisible();
  await shot("3-color");
  await page.keyboard.press("Escape");
  await expect(colors).toHaveCount(0);
  check("a color opens beside the panel, whose rows stay", card.x + card.width <= side.x && stayed && windows === 0 && await scrolled() === at);

  await panel.getByRole("button", { name: "Rarely used: Text" }).click();
  await expect(row("Hyphens")).toBeVisible();
  await shot("4-rare");

  const unit = panel.getByRole("combobox", { name: "Unit for Size" });
  const written = () => frame.locator('[data-oid="home-heading"]').evaluate((node) => getComputedStyle(node).fontSize);
  const pixels = Number.parseFloat(await written());
  check("pixels go without saying", await unit.count() === 0);
  await panel.getByRole("textbox", { name: "Size", exact: true }).focus();
  await expect(unit).toHaveText("px");
  await unit.click();
  await shot("5-unit");
  await page.getByRole("option", { name: "rem" }).click();
  await expect.poll(async () => Math.abs(Number.parseFloat(await panel.getByRole("textbox", { name: "Size", exact: true }).inputValue()) - pixels / 16) < 0.01).toBe(true);
  await expect(panel.getByRole("textbox", { name: "Size", exact: true })).toBeFocused();
  await canvas.focus();
  await expect(unit).toHaveText("rem");
  await expect.poll(async () => Math.abs(Number.parseFloat(await written()) - pixels) < 0.2).toBe(true);
  check("while a value is edited its unit is a menu that converts it", true);
  await shot("6-rem");

  await select("home-copy");
  await row("Free in its frame").scrollIntoViewIfNeeded();
  const place = () => row("Smallest").evaluate((node) => node.offsetTop);
  const first = await place();
  await select("home-heading");
  check("a row stands at the same place for a layer of the same kind", await place() === first);

  const width = panel.getByRole("textbox", { name: "W", exact: true }), kept = await width.inputValue();
  const error = page.locator('[data-design-field-message="error"]');
  for (const words of ["auto", "calc(100% - 20px)"]) {
    await width.fill(words);
    await page.keyboard.press("Enter");
    const refusal = `Width takes a number here. Kept ${kept}.`;
    await expect(panel.getByRole("status").filter({ hasText: refusal })).toBeVisible();
    await expect(error).toHaveText(refusal);
    await expect(error).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(error).toHaveCount(0);
    await expect(width).toHaveValue(kept);
    check(`Escape dismisses the refusal of ${words} and keeps the selected layer`,
      await page.evaluate(() => window.__zerosHarnessDesignSurface.ui.getState().byWorkspace.ws_design_harness.selectedNodeId) === "home-heading");
  }
  await page.locator('[data-design-frame="pricing.html"] [data-design-frame-label]').click();
  await width.fill("1200px");
  await page.keyboard.press("Enter");
  await expect.poll(async () => page.locator('[data-design-frame="pricing.html"]').evaluate((node) => node.style.width)).toBe("1200px");
  check("a size takes numbers, also with px behind, and says so to anything else", await width.inputValue() === "1200");

  await select("home-heading", "home-copy");
  await expect(panel.locator("[data-design-inspector-title]")).toHaveText("2 layers");
  check("several layers share the panel", (await parts()).endsWith("Look Text Motion More styles Export"));

  await panel.getByRole("button", { name: "Close the full panel" }).click();
  await expect(panel).toBeHidden();
  check("its cross closes it", true);

  await open("newDesignTab");
  await select("home-heading");
  await canvas.focus();
  await page.keyboard.press("Shift+S");
  await expect(row("Font")).toBeVisible();
  check("a text shows its text first", (await parts()).startsWith("Text Size Position Look"));
  await panel.getByRole("button", { name: "Rarely used: Text" }).click();
  await expect(row("Hyphens")).toBeVisible();
  await shot("7-text");
  await select("home-copy");
  await expect(row("Hyphens")).toBeVisible();
  check("what is rarely used opens in its place and stays open", true);

  await panel.getByRole("button", { name: "Rarely used: Text" }).click();
  await panel.getByRole("button", { name: "More layout actions" }).click();
  await expect(page.getByRole("menuitem", { name: "Resize to fill" })).toBeVisible();
  await page.keyboard.press("Escape");
  check("a text can still be resized to fill what is around it", true);

  // Two texts, one with a background of its own.
  await select("home-copy", "home-action");
  await expect(row("Background").getByPlaceholder("Mixed")).toBeVisible();
  check("layers that differ say so instead of offering a plus", await row("Background").getByRole("button", { name: "Add background" }).count() === 0);
  await shot("8-mixed");

  await open("styleOrigins&componentOptions&newDesignTab");
  await select("home-composer");
  await canvas.focus();
  await page.keyboard.press("Shift+S");
  await expect(panel.getByText("Toolbar", { exact: true })).toBeVisible();
  check("a copy shows its controls, not the parts of its main", await parts() === "Size Export");
  await shot("9-copy");

  await open("layoutGestures");
  await page.evaluate(() => window.__zerosHarnessDesignSurface.ui.getState().setPanels("ws_design_harness", { propertiesOpen: true }));
  const today = page.locator("[data-design-inspector]");
  await expect(today.getByRole("tab").first()).toBeVisible();
  check("with the switch off the panel is as it was", await today.locator("[data-design-panel-group]").count() === 0);

  await runDesignRadiusCardSmoke({ page, check });
}
