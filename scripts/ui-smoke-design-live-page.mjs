/* global localStorage, window, getComputedStyle */
import { expect } from "@playwright/test";

// DESIGN_LIVE_SHOTS=<dir> saves a picture of the placed page for review.
const shot = (page, name) =>
  process.env.DESIGN_LIVE_SHOTS ? page.screenshot({ path: `${process.env.DESIGN_LIVE_SHOTS}/${name}.png` }) : null;

// Live pages (harness `?pages`): the Live page tool asks for an address on
// this computer, refuses any other host, and places the running page on the
// canvas in one write. Selecting it shows Pick, Reload and Make frame; a page
// read from the canvas file waits for Load page; Delete removes it. Make frame needs the Electron picker, so unit tests cover the
// capture and the engine covers the frame it writes.
export async function runDesignLivePageSmoke({ page, check }) {
  const origin = new URL(page.url()).origin;
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html?pages=1`, { waitUntil: "networkidle" });
  const storage = await page.evaluate(() => Object.entries(localStorage));
  try {
    await page.evaluate(() => localStorage.clear());
    await page.reload({ waitUntil: "networkidle" });
    const viewport = page.locator("[data-design-canvas-viewport]");
    await expect(page.locator('[data-design-frame="page-1/home.html"] iframe[data-design-document-ready]')).toBeVisible();
    const writes = () => page.evaluate(() => window.__zerosHarnessPages.calls.filter((call) => call.op === "design.canvas.item.put").length);
    const before = await writes();

    await page.getByRole("toolbar", { name: "Canvas tools" }).getByRole("button", { name: "Live page tool", exact: true }).click();
    const box = await viewport.boundingBox();
    await page.mouse.click(box.x + 120, box.y + 120);
    const dialog = page.getByRole("dialog", { name: "Add a live page" });
    await expect(dialog).toBeVisible();
    await shot(page, "live-page-address");
    const address = dialog.getByRole("textbox", { name: "Page address" });
    check("the address starts from the usual dev server", (await address.inputValue()) === "http://localhost:5173");
    await address.fill("https://example.com/");
    await address.press("Enter");
    await expect(dialog.getByRole("alert")).toContainText("this computer");
    check("a page on another host is refused before anything is written", (await writes()) === before);

    // The app's own origin is refused, so serve the fixture under another host name.
    const fixtureOrigin = origin.replace("127.0.0.1", "localhost");
    const url = `${fixtureOrigin}/apps/desktop/src/renderer/harnesses/harness-live-page-fixture.html`;
    await address.fill(url);
    await address.press("Enter");
    const live = page.locator('[data-design-canvas-item-kind="live"]');
    await expect(live).toBeVisible();
    check("the live page is placed in one write", (await writes()) === before + 1);
    const frame = live.locator("iframe[data-design-canvas-live-frame]");
    check("the item shows the running page", (await frame.getAttribute("src")) === url);
    await expect.poll(() => page.frameLocator('[data-design-canvas-item-kind="live"] iframe').locator("#plans h2").textContent()).toBe("Plans");
    check("the page loads inside the canvas", true);

    await expect(live.getByRole("button", { name: "Make frame of page" })).toBeVisible();
    check(
      "a selected live page offers Pick, Reload and Make frame",
      (await live.getByRole("button", { name: "Pick a part" }).isVisible()) && (await live.getByRole("button", { name: "Reload page" }).isVisible()),
    );
    await shot(page, "live-page-selected");
    check("the selected page takes clicks", (await frame.evaluate((node) => getComputedStyle(node).pointerEvents)) === "auto");
    const label = live.locator("[data-design-live-label]");
    const host = new URL(url).host;
    check("the page's label says Live and its address, with a running dot",
      /^Live/.test(await label.innerText()) && (await label.locator("[data-design-live-address]").innerText()).startsWith(host) &&
        (await label.locator("[data-design-live-status]").getAttribute("data-design-live-status")) === "running",
      await label.innerText());
    const labelBox = await label.boundingBox();
    await page.evaluate(() => {
      const state = window.__zerosHarnessDesignSurface.ui.getState();
      const id = Object.keys(state.byWorkspace).find((key) => key.startsWith("ws_design"));
      const { zoom, panX, panY } = state.byWorkspace[id];
      state.setViewport(id, { zoom: zoom / 2, panX, panY });
    });
    await page.waitForTimeout(200);
    check("the label keeps its screen size when the canvas zooms out",
      Math.abs((await label.boundingBox()).height - labelBox.height) < 1, JSON.stringify([labelBox.height, (await label.boundingBox()).height]));

    // A canvas file can come from anyone: after a reload the same page waits
    // for a click before it reaches the local server.
    await page.reload({ waitUntil: "networkidle" });
    await expect(live).toBeVisible();
    const load = live.getByRole("button", { name: "Load page" });
    await expect(load).toBeVisible();
    await shot(page, "live-page-shared");
    check("a live page from the canvas file waits for Load page", (await live.locator("iframe").count()) === 0);
    await load.click();
    await expect(live.locator("iframe[data-design-canvas-live-frame]")).toHaveAttribute("src", url);
    check("Load page shows the running page", true);

    await live.locator("[data-design-live-label]").click({ position: { x: 4, y: 4 } });
    await expect(live.getByRole("button", { name: "Make frame of page" })).toBeVisible();
    await viewport.focus();
    await page.keyboard.press("Delete");
    await expect(live).toHaveCount(0);
    check("Delete removes the live page", true);

    await page.getByRole("toolbar", { name: "Canvas tools" }).getByRole("button", { name: "Live page tool", exact: true }).click();
    await page.mouse.click(box.x + 120, box.y + 120);
    const own = page.getByRole("dialog", { name: "Add a live page" }).getByRole("textbox", { name: "Page address" });
    await own.fill(`${origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html`);
    await own.press("Enter");
    await expect(live).toContainText("Zeros can't show itself here.");
    check("the app's own address never loads inside the canvas", (await live.locator("iframe").count()) === 0);
    await live.locator("[data-design-live-label]").click({ position: { x: 4, y: 4 } });
    await viewport.focus();
    await page.keyboard.press("Delete");
    await expect(live).toHaveCount(0);

    // A server that never answers: once the load window passes, the page says
    // so in place, and Edit address points it somewhere else.
    const hung = `${fixtureOrigin}/__zeros-live-hung/`;
    await page.route("**/__zeros-live-hung/**", () => {});
    await page.getByRole("toolbar", { name: "Canvas tools" }).getByRole("button", { name: "Live page tool", exact: true }).click();
    await page.mouse.click(box.x + 120, box.y + 120);
    const hungAddress = page.getByRole("dialog", { name: "Add a live page" }).getByRole("textbox", { name: "Page address" });
    await hungAddress.fill(hung);
    await hungAddress.press("Enter");
    const problem = live.locator("[data-design-live-problem]");
    await expect(problem).toBeVisible({ timeout: 45_000 });
    check("a page whose server never answers says so in place, with a red dot",
      (await problem.innerText()).includes("taking too long") &&
        (await live.locator("[data-design-live-status]").getAttribute("data-design-live-status")) === "down",
      await problem.innerText());
    await shot(page, "live-page-down");
    const writesBeforeEdit = await writes();
    await problem.getByRole("button", { name: "Edit address" }).click();
    const edit = page.getByRole("dialog", { name: "Edit the live page address" }).getByRole("textbox", { name: "Page address" });
    check("Edit address starts from the page's own address", (await edit.inputValue()) === hung);
    await edit.fill(url);
    await edit.press("Enter");
    await expect(problem).toHaveCount(0);
    await expect.poll(() => page.frameLocator('[data-design-canvas-item-kind="live"] iframe').locator("#plans h2").textContent()).toBe("Plans");
    check("a new address is one write and loads the page", (await writes()) === writesBeforeEdit + 1);
    await page.unroute("**/__zeros-live-hung/**");
  } finally {
    await page.evaluate((entries) => {
      localStorage.clear();
      for (const [key, value] of entries) localStorage.setItem(key, value);
    }, storage);
  }
}
