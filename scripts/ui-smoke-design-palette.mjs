import { expect } from "@playwright/test";

// ⌘K over the new Design tab (a staff switch, off by default): the commands
// that fit the selection, and every frame and layer by name, on any page.
// DESIGN_PALETTE_SHOTS=<dir> saves pictures for review.
const HARNESS = "apps/desktop/src/renderer/harnesses/harness-design-workspace.html";

export async function runDesignPaletteSmoke({ page, check }) {
  const origin = new URL(page.url()).origin;
  const canvas = page.locator("[data-design-canvas-viewport]");
  const dialog = page.getByRole("dialog");
  const shot = async (name) => {
    if (process.env.DESIGN_PALETTE_SHOTS) await page.screenshot({ path: `${process.env.DESIGN_PALETTE_SHOTS}/${name}.png` });
  };
  const open = async (query, workspace = "ws_design_harness") => {
    await page.goto(`${origin}/${HARNESS}?${query}&newDesignTab&panelClosed&palette`, { waitUntil: "networkidle" });
    await page.locator("[data-design-frame] iframe[data-design-document-ready]").first().waitFor({ timeout: 30_000 });
    await page.evaluate((id) => window.__zerosHarnessDesignSurface.ui.getState().setViewport(id, { zoom: 0.5, panX: 300, panY: 120 }), workspace);
  };
  const view = (workspace = "ws_design_harness") => page.evaluate((id) => {
    const { selectedFrame, selectedNodeId, zoom, activePageId, propertiesOpen } = window.__zerosHarnessDesignSurface.ui.getState().byWorkspace[id];
    return { frame: selectedFrame, node: selectedNodeId ?? null, zoom, page: activePageId ?? null, panel: propertiesOpen };
  }, workspace);
  const close = async () => {
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    // The dialog hands the keys back a moment after it is gone.
    await expect.poll(() => page.evaluate(() => document.activeElement !== document.body)).toBe(true);
  };
  const rows = () => dialog.getByRole("option");
  const ask = async (words = "") => {
    await page.keyboard.press("ControlOrMeta+k");
    await expect(dialog).toBeVisible();
    if (words) await page.keyboard.type(words);
  };
  const go = async (words) => {
    await ask(words);
    await expect(rows().first()).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(dialog).toHaveCount(0);
  };

  await open("layoutGestures");
  await expect.poll(() => page.evaluate(async () => {
    const { useDesignRuntimeStore } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-runtime-store.ts");
    return Boolean(useDesignRuntimeStore.getState().byWorkspace.ws_design_harness?.frames["pricing.html"]?.snapshot);
  }), { timeout: 15_000 }).toBe(true);
  await page.locator('[data-design-frame="home.html"] [data-design-frame-label]').click();
  await ask();
  await expect(dialog.getByRole("button", { name: "Design", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(rows().filter({ hasText: "Rename" })).toHaveCount(1);
  check("⌘K opens on the few usual commands for the selection", await rows().count() < 10 && await rows().filter({ hasText: "Bold" }).count() === 0);
  await shot("1-frame");
  await close();

  await go("lets talk");
  await expect.poll(async () => (await view()).node).toBe("pricing-custom-price");
  await expect(canvas).toBeFocused();
  check("a layer is found by its words, selected, and the canvas has the keys", (await view()).frame === "pricing.html");
  await ask("pric");
  await expect(rows().first()).toContainText("Pricing");
  await shot("2-search");
  await page.keyboard.press("Enter");
  await expect.poll(view).toMatchObject({ frame: "pricing.html", node: null });
  check("a frame is found by its name", true);

  await go("zoom to 100");
  await expect.poll(async () => (await view()).zoom).toBe(1);
  await canvas.press("-");
  await expect.poll(async () => (await view()).zoom).toBeLessThan(1);
  await canvas.press("+");
  await expect.poll(async () => (await view()).zoom).toBe(1);
  check("commands run on the canvas, and + and − zoom", true);
  await go("zoom to 50");
  await expect.poll(async () => (await view()).zoom).toBe(0.5);
  await go("zoom to 100");
  await expect.poll(async () => (await view()).zoom).toBe(1);
  await go("full style");
  await expect.poll(async () => (await view()).panel).toBe(true);
  await go("full style");
  await expect.poll(async () => (await view()).panel).toBe(false);
  await page.evaluate(() => window.__zerosHarnessDesignSurface.ui.getState().setViewport("ws_design_harness", { zoom: 1, panX: -4000, panY: -3000 }));
  await go("rename");
  const name = page.locator('[data-design-frame="pricing.html"] input');
  await expect(name).toBeFocused();
  await expect(name).toBeInViewport();
  await name.fill("Plans");
  await name.press("Enter");
  await expect(canvas).toBeFocused();
  await ask("plans");
  await expect(rows().filter({ hasText: /^Plans$/ })).toHaveCount(1);
  check("Rename types on the frame's name, gives the keys back, and the new name is found", true);
  await close();

  await go("lets talk");
  await expect.poll(async () => (await view()).node).toBe("pricing-custom-price");
  await ask("flip horizontal");
  await expect(rows().first()).toContainText("Flip horizontal");
  await page.keyboard.press("Enter");
  const price = () => page.frameLocator('[data-design-frame="pricing.html"] iframe[data-design-document-buffer="displayed"]')
    .locator('[data-oid="pricing-custom-price"]').evaluate((element) => getComputedStyle(element).transform + getComputedStyle(element).scale);
  await expect.poll(price).toMatch(/-1/);
  check("what the panel arranges can be asked for too, also while it is closed", !(await view()).panel);
  // Faster than any hand: in the very moment the layer is selected.
  await page.evaluate(async () => {
    const state = "/apps/desktop/src/renderer/features/design-workspace/state";
    const { selectDesignTargets } = await import(`${state}/design-selection.ts`);
    const { readDesignPalette } = await import(`${state}/design-palette-source.ts`);
    const { useDesignRuntimeStore } = await import(`${state}/design-runtime-store.ts`);
    const { ui } = window.__zerosHarnessDesignSurface, workspaceId = "ws_design_harness", { folder } = useDesignRuntimeStore.getState().byWorkspace[workspaceId];
    const select = (nodeId) => selectDesignTargets({ workspaceId, folder, targets: [{ frame: "pricing.html", ...(nodeId && { nodeId }) }] });
    await select();
    await new Promise((resolve) => { setTimeout(resolve, 500); });
    const command = readDesignPalette().entries.find(({ id }) => id === "design:arrange-flip-vertical");
    void select("pricing-custom-price");
    do await new Promise((resolve) => { setTimeout(resolve); }); while (ui.getState().byWorkspace[workspaceId].selectedNodeId !== "pricing-custom-price");
    command.run();
  });
  await expect.poll(price).toBe("none-1");
  check("a command chosen while the panel turns to a new layer still runs", true);
  await page.evaluate(async () => {
    const { selectDesignTargets } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-selection.ts");
    await selectDesignTargets({ workspaceId: "ws_design_harness", folder: "/fixture", targets: [{ frame: "home.html" }, { frame: "pricing.html" }] });
  });
  await ask("rotate");
  await expect(dialog.getByText("No results found.")).toBeVisible();
  check("but not for one of several frames only", true);
  await close();

  await page.evaluate(() => {
    const field = Object.assign(document.createElement("textarea"), { id: "beside" });
    document.body.append(field);
    field.focus();
  });
  await ask();
  await expect(dialog.getByRole("button", { name: "All", exact: true })).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.type("plans");
  await expect(rows().filter({ hasText: /^Plans$/ })).toHaveCount(1);
  check("beside the tab, as in the chat, ⌘K opens on All and still finds what the tab has",
    await dialog.getByRole("button", { name: "Design", exact: true }).count() === 1);
  await close();
  await page.evaluate(() => document.getElementById("beside").remove());
  await canvas.focus();

  await ask("zzzzqqq");
  await expect(rows()).toHaveCount(0);
  check("nothing found says so", await dialog.getByText("No results found.").count() === 1);
  await close();
  await expect(canvas).toBeFocused();
  check("closing gives the canvas its keys back", true);

  const PAGES = "ws_design_pages_harness";
  await open("pages=1", PAGES);
  const first = (await view(PAGES)).page;
  await canvas.focus();
  await page.keyboard.press("l");
  await page.getByRole("button", { name: /^Page: / }).click();
  await page.getByRole("menuitem", { name: "New page", exact: true }).click();
  await expect.poll(async () => (await view(PAGES)).page).not.toBe(first);
  await ask("launch home");
  await expect(rows().first()).toContainText("Page 1");
  await shot("3-pages");
  await page.keyboard.press("Enter");
  await expect.poll(() => view(PAGES)).toMatchObject({ page: first, frame: "page-1/home.html" });
  check("a frame of another page opens that page", true);
  await go("page 2");
  await expect.poll(async () => (await view(PAGES)).page).not.toBe(first);
  await go("explore");
  await expect.poll(() => view(PAGES)).toMatchObject({ page: first, frame: "page-1/home.html" });
  await expect.poll(async () => (await view(PAGES)).node).not.toBe(null);
  check("so does a layer of another page, and it is selected", true);
  await go("page 2");
  await expect.poll(async () => (await view(PAGES)).page).not.toBe(first);
  check("another page is one ⌘K away", true);
  await go("rename page");
  const title = page.getByRole("textbox", { name: "Page title" });
  await expect(title).toBeFocused();
  await title.fill("Drafts");
  await title.press("Enter");
  await expect(page.getByRole("button", { name: "Page: Drafts" })).toBeVisible();
  await go("delete page");
  await expect.poll(async () => (await view(PAGES)).page).toBe(first);
  await ask("delete page");
  await expect(rows()).toHaveCount(0);
  check("so are a page's name and its end, but the last page stays", true);
  await close();
  await go("switch design");
  await expect(page.getByRole("menu")).toBeVisible();
  check("and the list of Design folders", true);
}
