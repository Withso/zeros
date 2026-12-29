import { expect } from "@playwright/test";

// The four corners of a radius: a card of their own in the new Design tab, from
// the full panel and from the small card. In today's tab they open in the panel.
const HARNESS = "apps/desktop/src/renderer/harnesses/harness-design-workspace.html";
const ID = "ws_design_harness";

export async function runDesignRadiusCardSmoke({ page, check }) {
  const origin = new URL(page.url()).origin;
  const canvas = page.locator("[data-design-canvas-viewport]").first();
  const box = page.locator('[data-design-frame="home.html"] iframe[data-design-document-buffer="displayed"]').first().contentFrame().locator('[data-oid="home-heading"]');
  const radii = () => box.evaluate((node) => {
    const style = getComputedStyle(node);
    return ["TopLeft", "TopRight", "BottomLeft", "BottomRight"].map((corner) => Number.parseFloat(style[`border${corner}Radius`])).join();
  }).catch(() => "");
  const open = async (query) => {
    await page.goto(`${origin}/${HARNESS}?layoutGestures&panelClosed${query}`, { waitUntil: "networkidle" });
    await page.locator('[data-design-frame="home.html"] iframe[data-design-document-ready]').first().waitFor({ timeout: 30_000 });
    await page.evaluate((id) => {
      const ui = window.__zerosHarnessDesignSurface.ui.getState();
      ui.setViewport(id, { zoom: 0.4, panX: 60, panY: 120 });
      ui.setPanels(id, { propertiesOpen: false, layersDrawerOpen: false });
      window.__zerosHarnessWriteHome((source) => source.replace(/(data-oid="home-heading" style="[^"]*)"/, '$1;border-radius:16px"'));
    }, ID);
    await expect.poll(radii).toBe("16,16,16,16");
    await page.evaluate(async (workspaceId) => {
      const state = "/apps/desktop/src/renderer/features/design-workspace/state";
      const [{ selectDesignTargets }, { useDesignRuntimeStore }] = await Promise.all([import(`${state}/design-selection.ts`), import(`${state}/design-runtime-store.ts`)]);
      const { folder } = useDesignRuntimeStore.getState().byWorkspace[workspaceId];
      await selectDesignTargets({ workspaceId, folder, targets: [{ frame: "home.html", nodeId: "home-heading" }] });
    }, ID);
    await canvas.focus();
  };

  for (const [name, key, view] of [["the full panel", "Shift+S", '[data-design-inspector-view="panel"]'], ["the small card", "s", '[data-design-card="style"]']]) {
    await open("&newDesignTab");
    await page.keyboard.press(key);
    const from = page.locator(view).first(), card = page.locator('[data-design-card="beside"]');
    const one = from.locator('[data-design-style-property="border-radius"]').first(), button = from.getByRole("button", { name: "Independent corners" });
    const corner = (label) => card.getByRole("textbox", { name: `${label} radius` });
    const segment = (label) => card.getByRole("button", { name: label });
    await expect(one.locator("input")).toHaveValue("16");
    /** Where the rows stand, from the radius on. */
    const rows = () => from.locator("[data-design-style-property]").evaluateAll((all, below) =>
      all.filter((field) => !field.closest('[data-design-card="beside"]')).map((field) => Math.round(field.getBoundingClientRect().top - below)), 0);
    const before = JSON.stringify(await rows());

    await button.click();
    await expect(card).toBeVisible();
    await expect(card.locator("[data-design-card-head]")).toContainText("Radius");
    await expect(segment("Each corner")).toHaveAttribute("aria-pressed", "true");
    for (const label of ["Top left", "Top right", "Bottom left", "Bottom right"]) await expect(corner(label)).toHaveValue("16");
    check(`${name}: the button beside the radius opens its four corners as a card`, true);

    await corner("Top left").fill("40");
    await corner("Top left").press("Enter");
    await expect.poll(radii).toBe("40,16,16,16");
    await expect(one.locator("input")).toHaveValue("");
    await expect(one.getByPlaceholder("Mixed")).toBeVisible();
    await expect(card).toBeVisible();
    const after = JSON.stringify(await rows());
    check(`${name}: one corner changes alone, the row says Mixed, and no row moves`, after === before, `${before} ${after}`);

    await segment("One radius").click();
    await expect.poll(radii).toBe("40,40,40,40");
    await expect(one.locator("input")).toHaveValue("40");
    await expect(corner("Top left")).toHaveCount(0);
    check(`${name}: "One radius" gives all corners the first one`, true);

    await segment("Each corner").click();
    await expect(corner("Bottom right")).toHaveValue("40");
    await corner("Bottom right").focus();
    await page.keyboard.press("Escape");
    await expect(card).toHaveCount(0);
    await expect(button).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(corner("Bottom right")).toBeVisible();
    check(`${name}: the keyboard closes the card and opens it again`, true);
  }

  await open("");
  await page.evaluate((id) => window.__zerosHarnessDesignSurface.ui.getState().setPanels(id, { propertiesOpen: true }), ID);
  await page.getByRole("button", { name: "Independent corners" }).click();
  await expect(page.locator('[data-design-inspector] [data-design-style-property="border-top-left-radius"]')).toBeVisible();
  check("today's tab: the corners open in the panel, as before", await page.locator('[data-design-card="beside"]').count() === 0);
}
