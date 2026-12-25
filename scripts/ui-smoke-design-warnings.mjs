import { expect } from "@playwright/test";

// The new Design tab (a staff switch, off by default): the warnings of the
// page are away until a person asks for them with ⌘K.
// DESIGN_WARNING_SHOTS=<dir> saves pictures for review.
const HARNESS = "apps/desktop/src/renderer/harnesses/harness-design-workspace.html";
const ID = "ws_design_harness";

export async function runDesignWarningsSmoke({ page, check }) {
  const origin = new URL(page.url()).origin;
  const canvas = page.locator("[data-design-canvas-viewport]");
  const card = page.locator('[data-design-card="warnings"]');
  const row = card.locator("[data-design-warning]");
  const outline = (id) => page.locator(`[data-design-element-overlay="${id}"]`);
  const shot = async (name) => {
    if (process.env.DESIGN_WARNING_SHOTS) await page.screenshot({ path: `${process.env.DESIGN_WARNING_SHOTS}/${name}.png` });
  };
  const ask = async (words) => {
    await canvas.focus();
    await page.keyboard.press("Control+k");
    await page.getByRole("combobox").fill(words);
    await page.getByRole("option", { name: words }).click();
  };

  await page.goto(`${origin}/${HARNESS}?newDesignTab&panelClosed&palette&warnings`, { waitUntil: "networkidle" });
  await page.locator('[data-design-frame="pricing.html"] iframe[data-design-document-ready]').first().waitFor({ timeout: 30_000 });
  await page.evaluate((id) => window.__zerosHarnessDesignSurface.ui.getState().setViewport(id, { zoom: 0.35, panX: 60, panY: 120 }), ID);
  check("the canvas says nothing of warnings by itself",
    await card.count() === 0 && await page.locator("[data-design-page-findings]").count() === 0 &&
    await page.locator("[data-design-workspace-surface]").getByText(/warning/i).filter({ visible: true }).count() === 0);

  await ask("Show the warnings");
  await expect(card).toHaveCSS("opacity", "1");
  await expect(card.getByText("1 error and 6 warnings")).toBeVisible();
  check("one problem of a frame is one line, errors first", await row.count() === 4 &&
    /token doesn’t exist/.test(await row.first().innerText()) && /3 layers in Pricing/.test(await row.last().innerText()), (await row.allInnerTexts()).join(" / "));
  await shot("1-list");
  const [box, bar] = [await card.boundingBox(), await page.locator("[data-design-canvas-tools], .zd-design-bar").first().boundingBox()];
  check("it stands above the bar", box.y + box.height <= bar.y, `${box.y + box.height} ${bar.y}`);

  await row.last().click();
  await expect(outline("pricing-start-copy")).toBeVisible();
  await expect(row.last()).toContainText("1 of 3 layers in Pricing");
  await row.last().click();
  await expect(outline("pricing-scale-copy")).toBeVisible();
  await expect(row.last()).toHaveAttribute("aria-current", "true");
  await shot("2-layer");
  await row.last().click();
  await row.last().click();
  await expect(outline("pricing-start-copy")).toBeVisible();
  check("a click goes to the layer, the next one to the next", true);

  await page.evaluate((id) => window.__zerosHarnessDesignSurface.ui.getState().setViewport(id, { zoom: 0.35, panX: 3000, panY: 120 }), ID);
  await row.first().click();
  await expect(outline("pricing-custom")).toBeVisible();
  const clear = async () => {
    const [layer, list] = [await outline("pricing-custom").boundingBox(), await card.boundingBox()];
    return layer.x > 0 && layer.x + layer.width <= list.x;
  };
  await expect.poll(clear).toBe(true);
  check("a layer out of view comes beside the list, not below it", true);

  await canvas.focus();
  await page.keyboard.press("Shift+S");
  await expect(card).toHaveCount(0);
  await expect(page.locator("[data-design-frame-lint]")).toBeVisible();
  await page.keyboard.press("Shift+S");
  await expect(card).toBeVisible();
  check("the full panel takes its place and leads to the warnings too", true);

  await page.keyboard.press("s");
  await expect(page.locator('[data-design-card="style"]')).toHaveCSS("opacity", "1");
  check("the small style card leaves them out", await page.locator("[data-design-frame-lint]").count() === 0);
  await page.keyboard.press("s");

  await ask("Hide the warnings");
  await expect(card).toHaveCount(0);
  check("asked again, they are away", true);

  await page.goto(`${origin}/${HARNESS}?panelClosed&warnings`, { waitUntil: "networkidle" });
  await page.locator("[data-design-canvas-viewport]").waitFor();
  check("with the switch off the dot at the panel's button says it, as before", await page.locator("[data-design-page-findings]").count() === 1);
}
