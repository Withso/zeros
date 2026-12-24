/* global document, getComputedStyle, window */
import { expect } from "@playwright/test";

// The marks of the new Design tab (a staff switch, off by default) on what is
// selected: corner points, and the spaces a card's row points at.
// DESIGN_CANVAS_MARKS_SHOTS=<dir> saves pictures for review.
const HARNESS = "apps/desktop/src/renderer/harnesses/harness-design-workspace.html";
const WORKSPACE = "ws_design_harness";
const CORNERS = ["top-left", "top-right", "bottom-right", "bottom-left"];

export async function runDesignCanvasMarksSmoke({ page, check }) {
  const origin = new URL(page.url()).origin;
  const frame = page.locator('[data-design-frame="home.html"]');
  const node = (id) => page.frameLocator('[data-design-frame="home.html"] iframe[data-design-document-buffer="displayed"]').locator(`[data-oid="${id}"]`);
  const points = frame.locator("[data-design-corner-points]");
  const point = (corner) => points.locator(`[data-design-radius-handle="${corner}"]`);
  const outline = (id) => frame.locator(`[data-design-element-overlay="${id}"]`);
  const lit = (name = "lit") => points.evaluate((root, mark) =>
    [...root.children].filter((child) => mark in child.dataset).map((child) => child.dataset.designRadiusHandle).join(), name);
  const radii = (id = "home-hero") => node(id).evaluate((element) => {
    const style = getComputedStyle(element);
    return [style.borderTopLeftRadius, style.borderTopRightRadius, style.borderBottomRightRadius, style.borderBottomLeftRadius].join(" ");
  });
  const middle = async (locator) => { const at = await locator.boundingBox(); return { x: at.x + at.width / 2, y: at.y + at.height / 2 }; };
  const marks = () => page.evaluate(() => [...document.querySelectorAll("[data-design-inline-spacing-line]")]
    .filter((line) => { const style = getComputedStyle(line); return style.opacity === "1" && style.visibility === "visible"; })
    .map((line) => { const mark = line.closest("[data-design-inline-spacing]"); return mark.dataset.designInlineGapRegion ?? mark.dataset.designInlineSpacing; }));
  const shot = async (name) => {
    if (process.env.DESIGN_CANVAS_MARKS_SHOTS) await page.screenshot({ path: `${process.env.DESIGN_CANVAS_MARKS_SHOTS}/${name}.png` });
  };
  const view = (value) => page.evaluate(([id, next]) => window.__zerosHarnessDesignSurface.ui.getState().setViewport(id, next), [WORKSPACE, value]);
  /** Ctrl and a click take the layer under the pointer, however deep. */
  const select = async (id, inset = 4) => {
    const zoom = await page.evaluate((workspace) => window.__zerosHarnessDesignSurface.ui.getState().byWorkspace[workspace].zoom, WORKSPACE);
    const at = await node(id).evaluate((element) => { const { x, y, height } = element.getBoundingClientRect(); return { x, y, height }; });
    const canvas = await frame.locator('iframe[data-design-document-buffer="displayed"]').boundingBox();
    await page.keyboard.down("Control");
    await page.mouse.click(canvas.x + (at.x + inset) * zoom, canvas.y + (at.y + at.height / 2) * zoom);
    await page.keyboard.up("Control");
    await expect(outline(id)).toHaveAttribute("data-design-selected-element", "");
  };

  await page.goto(`${origin}/${HARNESS}?layoutGestures&newDesignTab&panelClosed`, { waitUntil: "networkidle" });
  await page.locator('[data-design-frame="home.html"] iframe[data-design-document-ready]').first().waitFor({ timeout: 30_000 });
  await view({ zoom: 1, panX: 200, panY: 90 });
  await select("home-hero");
  await page.mouse.move(5, 300);
  await expect(points).toHaveCSS("opacity", "0");
  const box = await outline("home-hero").boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height * 0.7);
  await expect(points).toHaveCSS("opacity", "1");
  const places = async () => Promise.all(CORNERS.map(async (corner) => {
    const at = await middle(point(corner));
    return [Math.min(at.x - box.x, box.x + box.width - at.x), Math.min(at.y - box.y, box.y + box.height - at.y)].map(Math.round).join();
  }));
  check("the four corner points show with the pointer on the layer, 16 px inside", (await places()).join(" ") === "16,16 16,16 16,16 16,16", (await places()).join(" "));

  const at = await middle(point("top-left"));
  await page.mouse.move(at.x, at.y);
  await expect.poll(() => lit()).toBe(CORNERS.join());
  await page.keyboard.down("Shift");
  await expect.poll(() => lit()).toBe("top-left,top-right");
  await page.keyboard.down("Alt");
  await expect.poll(() => lit()).toBe("top-left,bottom-left");
  await page.keyboard.up("Shift");
  await expect.poll(() => lit()).toBe("top-left");
  await page.keyboard.up("Alt");
  check("Shift, Option and both choose the row, the corner and the side", true);

  const source = () => outline("home-hero").getAttribute("data-design-overlay-source-version"), first = await source();
  await page.mouse.down();
  await page.mouse.move(at.x + 30, at.y + 30, { steps: 6 });
  await expect.poll(() => radii()).toBe("30px 30px 30px 30px");
  check("no point moves while one is pulled", (await places()).join(" ") === "16,16 16,16 16,16 16,16" && await lit("pulled") === CORNERS.join(), JSON.stringify([await places(), await lit("pulled")]));
  await shot("1-pulled");
  await page.keyboard.down("Shift");
  await expect.poll(() => radii()).toBe("30px 30px 0px 0px");
  await page.keyboard.up("Shift");
  await page.keyboard.down("Alt");
  await expect.poll(() => radii()).toBe("30px 0px 0px 0px");
  await page.mouse.up();
  await page.keyboard.up("Alt");
  check("a key let go of while pulling leaves nothing behind", await radii() === "30px 0px 0px 0px", await radii());
  await expect.poll(source).not.toBe(first);
  await page.keyboard.press("Control+z");
  await expect.poll(() => radii()).toBe("0px 0px 0px 0px");
  // The outline reads the source of before again a moment later.
  await expect.poll(source).toBe(first);
  check("one pull is one undo", true);

  await page.mouse.move(at.x, at.y);
  await page.mouse.down();
  await page.mouse.move(at.x + 24, at.y + 24, { steps: 4 });
  await expect.poll(() => radii()).toBe("24px 24px 24px 24px");
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect.poll(() => radii()).toBe("0px 0px 0px 0px");
  check("Escape gives the corners back", await outline("home-hero").count() === 1);
  await page.mouse.click(at.x, at.y);
  await expect(points.getByRole("textbox")).toBeFocused();
  await page.keyboard.type("12");
  await page.keyboard.press("Enter");
  await expect.poll(() => radii()).toBe("12px 12px 12px 12px");
  await expect(page.locator("[data-design-canvas-viewport]")).toBeFocused();
  check("a click opens the number, Enter keeps it and the canvas has the keyboard", true);

  await expect(point("top-left")).toHaveAttribute("aria-valuenow", "12");
  await point("top-left").focus();
  for (const key of ["ArrowUp", "Shift+ArrowUp", "ArrowUp", "ArrowDown"]) await page.keyboard.press(key);
  await expect.poll(() => radii()).toBe("23px 23px 23px 23px");
  await page.keyboard.press("Control+z");
  await expect.poll(() => radii()).toBe("12px 12px 12px 12px");
  await page.keyboard.press("Control+z");
  await expect.poll(() => radii()).toBe("0px 0px 0px 0px");
  check("quick steps with the arrow keys are one undo", true);

  // 120 px from one gap to the next: close together at 30%.
  await view({ zoom: 0.3, panX: 200, panY: 200 });
  await page.waitForTimeout(500);
  const small = await outline("home-hero").boundingBox();
  const gaps = async (x) => {
    await page.mouse.move(small.x + small.width * x, small.y + small.height * 0.7);
    await page.waitForTimeout(80);
    return (await marks()).filter((mark) => !mark.startsWith("padding"));
  };
  const near = [await gaps(0.2), await gaps(0.6)];
  check("of gaps close together only the nearest has a mark", near.every((names) => names.length === 1) && near[0][0] !== near[1][0], JSON.stringify(near));

  // A layer of 80 px has points, and still room to take hold of it.
  const short = (await node("home-hero").evaluate((element) => Math.min(element.offsetWidth, element.offsetHeight)));
  await view({ zoom: 82 / short, panX: 200, panY: 200 });
  await page.waitForTimeout(500);
  const slight = await outline("home-hero").boundingBox();
  await page.mouse.move(slight.x + slight.width / 2, slight.y + slight.height / 2);
  await expect(points).toHaveCSS("opacity", "1");
  const free = await page.evaluate(({ x, y, height }) => [0.4, 0.5, 0.6].every((share) => !document.elementFromPoint(x + 16, y + height * share)?.closest("[data-design-radius-handle]")), slight);
  check("on a small layer the points leave its middle free", free && await point("top-left").evaluate((dot) => Math.round(dot.getBoundingClientRect().width)) === 14, JSON.stringify(slight));
  await view({ zoom: 78 / short, panX: 200, panY: 200 });
  await expect(points).toHaveCount(0);
  check("a layer that is smaller still has none", true);

  await view({ zoom: 0.6, panX: 300, panY: 90 });
  await page.waitForTimeout(500);
  await select("home-heading");
  await page.locator("[data-design-canvas-viewport]").focus();
  await page.keyboard.press("s");
  const card = page.locator('[data-design-card="style"]');
  await expect(card).toBeVisible();
  await page.waitForTimeout(500);
  const gap = await middle(card.getByRole("textbox", { name: "Gap", exact: true }));
  await page.mouse.move(gap.x, gap.y);
  await expect.poll(async () => (await marks()).length).toBe(2);
  check("a row of what holds the layer shows that space on the canvas", (await marks()).every((mark) => !mark.startsWith("padding")), JSON.stringify(await marks()));
  const lines = () => page.locator("[data-design-pointed-spaces] [data-design-inline-gap-region]").evaluateAll((all) => all.map((line) => Math.round(line.getBoundingClientRect().width)));
  const before = await lines();
  await page.mouse.down();
  await page.mouse.move(gap.x + 40, gap.y, { steps: 6 });
  await expect.poll(async () => (await lines())[0]).toBeGreaterThan(before[0]);
  await shot("2-parent-gap");
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await page.mouse.move(5, 300);
  await expect(page.locator("[data-design-pointed-spaces]")).toHaveCount(0);
  check("it follows a pull and goes with the pointer", true);
}
