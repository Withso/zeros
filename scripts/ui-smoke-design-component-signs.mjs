import { expect } from "@playwright/test";

// The signs of components in the new Design tab (a staff switch, off by
// default): the main component, a variant and an instance carry their own
// sign at the name, in Layers and on the card, and the sign of a selected
// instance leads to its main.
// DESIGN_COMPONENT_SIGNS_SHOTS=<dir> saves pictures for review.
const HARNESS = "apps/desktop/src/renderer/harnesses/harness-design-workspace.html";
const WORKSPACE = "ws_design_harness";

export async function runDesignComponentSignsSmoke({ page, check }) {
  const origin = new URL(page.url()).origin;
  const canvas = page.locator("[data-design-canvas-viewport]");
  const label = (file) => page.locator(`[data-design-frame="${file}"] [data-design-frame-label]`);
  const row = (id) => page.locator(`[data-design-layer-id="${id}"]`);
  const tools = page.locator("[data-design-selection-tools]");
  const sign = (name) => ({ name, exact: true });
  const shot = async (name) => {
    if (process.env.DESIGN_COMPONENT_SIGNS_SHOTS) await page.screenshot({ path: `${process.env.DESIGN_COMPONENT_SIGNS_SHOTS}/${name}.png` });
  };
  const view = () => page.evaluate((id) => {
    const { selectedFrame, selectedNodeId } = window.__zerosHarnessDesignSurface.ui.getState().byWorkspace[id];
    return `${selectedFrame} ${selectedNodeId}`;
  }, WORKSPACE);
  const showVariant = (name) => page.evaluate(async ([id, variant]) => {
    const variants = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-component-variants.ts");
    variants.showDesignComponentVariant(id, "pricing.html", variant);
  }, [WORKSPACE, name]);

  await page.goto(`${origin}/${HARNESS}?styleOrigins&componentOptions&newDesignTab&panelClosed`, { waitUntil: "networkidle" });
  await page.locator('[data-design-frame="home.html"] iframe[data-design-document-ready]').first().waitFor({ timeout: 30_000 });
  await page.evaluate(([id]) => window.__zerosHarnessDesignSurface.ui.getState().setViewport(id, { zoom: 0.5, panX: 300, panY: 120 }), [WORKSPACE]);
  await expect(label("pricing.html").getByRole("img", sign("Main component"))).toHaveCount(1);
  check("a main component has its sign at the name, an ordinary frame has none", await label("home.html").getByRole("img").count() === 0);

  await label("home.html").click();
  await page.keyboard.press("l");
  if (!(await row("home-composer").count())) await row("home-main").locator("[data-layer-disclosure]").click();
  await row("home-composer").click();
  await expect(row("home-composer").getByRole("img", sign("Instance"))).toHaveCount(1);
  const toMain = tools.getByRole("button", { name: "Go to main component" });
  await expect(toMain).toBeVisible();
  check("a selected instance has its sign first in the tools, and no name on the canvas",
    await tools.getByRole("button").first().getAttribute("aria-label") === "Go to main component" &&
      await page.locator("[data-design-selection-identity]").count() === 0);
  await canvas.focus();
  await page.keyboard.press("s");
  const card = page.locator('[data-design-card="style"]');
  await expect(card.locator("[data-design-inspector-header]").getByRole("img", sign("Instance"))).toHaveCount(1);
  await shot("1-instance");
  await row("home-composer").locator("[data-layer-disclosure]").click();
  await page.locator('[data-design-layer-id^="::zeros-part:"]').first().click();
  await expect(toMain).toBeVisible();
  check("a part of an instance leads to its main as well", true);
  await row("home-composer").click();
  await toMain.click();
  await expect.poll(view).toBe("pricing.html null");
  await expect(toMain).toHaveCount(0);
  check("the sign selects the main component, which has no way to itself", true);

  const pickInstance = async () => {
    await label("home.html").click();
    await expect.poll(view).toBe("home.html null");
    // The cards this frame had come back by themselves.
    await page.waitForTimeout(300);
    if (!(await page.locator('[data-design-card="layers"]').count())) await page.keyboard.press("l");
    await row("home-composer").click();
    await expect(toMain).toBeVisible();
  };
  await pickInstance();
  const place = await toMain.boundingBox();
  await page.mouse.move(place.x + place.width / 2, place.y + place.height / 2);
  await expect(page.getByText("Chat composer/Default · Go to main component", { exact: true }).first()).toBeVisible();
  await page.mouse.dblclick(place.x + place.width / 2, place.y + place.height / 2, { delay: 40 });
  await expect.poll(view).toBe("pricing.html null");
  await page.waitForTimeout(200);
  check("a double click on the sign, which says the name when pointed at, ends at the main too", await view() === "pricing.html null");
  await pickInstance();
  await toMain.focus();
  await page.keyboard.press("Enter");
  await expect.poll(view).toBe("pricing.html null");
  await expect(canvas).toBeFocused();
  check("Enter on the sign leaves the keys with the canvas", true);

  await pickInstance();
  const read = (whole) => page.evaluate(async ([id, ready]) => {
    const { designWorkspaceSnapshotCache: cache } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-cache.ts");
    const { preparation: _, ...data } = cache.peekSnapshot(id).data;
    cache.setData(id, ready ? data : { ...data, preparation: { revision: "r".repeat(64), epoch: 2, errors: {},
      current: data.frames.filter(({ file }) => file !== "home.html").map(({ file }) => file),
      descriptions: data.frames.map(({ sourceVersion: _s, nodeCount: _n, layerCount: _l, modifiedAt: _m, instances: _i, ...rest }) => ({ ...rest, preparation: "unprepared" })) } });
  }, [WORKSPACE, whole]);
  const wide = (await tools.boundingBox()).width;
  await read(false);
  await page.waitForTimeout(300);
  check("the sign stays while the frame's file is read again", await toMain.isVisible() && (await tools.boundingBox()).width === wide);
  await read(true);
  await toMain.click();
  await expect.poll(view).toBe("pricing.html null");

  await showVariant("compact");
  await expect(label("pricing.html").getByRole("img", sign("Variant"))).toHaveCount(1);
  await expect(label("pricing.html")).toContainText("Chat composer/Compact");
  await canvas.focus();
  await page.keyboard.press("l");
  await page.keyboard.press("s");
  await expect(page.locator('[data-design-frame-row="pricing.html"]').getByRole("img", sign("Variant"))).toHaveCount(1);
  await expect(card.locator("[data-design-inspector-header]").getByRole("img", sign("Variant"))).toHaveCount(1);
  check("a main that shows a variant carries the variant's sign at the name, in Layers and on the card", true);
  await shot("2-variant");

  await page.goto(`${origin}/${HARNESS}?styleOrigins&componentOptions`, { waitUntil: "networkidle" });
  await label("pricing.html").waitFor();
  await showVariant("compact");
  await expect(label("pricing.html")).toContainText("Chat composer/Compact");
  check("without the switch the signs are today's",
    await label("pricing.html").locator("svg.lucide-component").count() === 1 && await label("pricing.html").getByRole("img").count() === 0);
}
