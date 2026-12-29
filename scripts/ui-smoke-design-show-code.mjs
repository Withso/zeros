import { expectOpenedDesignSource } from "./ui-smoke-design-helpers.mjs";
import { expect } from "@playwright/test";

// "Show the code" in the new Design tab: the
// file of a layer or of a value opens in Files at its line, and the panel,
// which has no code any more, still shows every value a file sets.
// DESIGN_CODE_SHOTS=<dir> saves pictures for review.
const HARNESS = "apps/desktop/src/renderer/harnesses/harness-design-workspace.html";

export async function runDesignShowCodeSmoke({ page, check }) {
  const origin = new URL(page.url()).origin;
  const canvas = page.locator("[data-design-canvas-viewport]");
  const panel = page.locator("[data-design-inspector]");
  const more = panel.locator("[data-design-advanced-section]");
  const shot = async (name) => {
    if (process.env.DESIGN_CODE_SHOTS) await page.screenshot({ path: `${process.env.DESIGN_CODE_SHOTS}/${name}.png` });
  };
  const open = async (query) => {
    await page.goto(`${origin}/${HARNESS}?${query}&newDesignTab&panelClosed`, { waitUntil: "networkidle" });
    await page.locator('[data-design-frame="home.html"] iframe[data-design-document-ready]').first().waitFor({ timeout: 30_000 });
    await page.evaluate(() => {
      const ui = window.__zerosHarnessDesignSurface.ui.getState();
      ui.setViewport("ws_design_harness", { zoom: 0.5, panX: 100, panY: 120 });
      ui.setPanels("ws_design_harness", { propertiesOpen: false, layersDrawerOpen: false });
    });
  };
  const point = async (id) => {
    const frame = page.locator('[data-design-frame="home.html"] iframe[data-design-document-buffer="displayed"]').first();
    const box = await frame.boundingBox();
    const rect = await frame.contentFrame().locator(`[data-oid="${id}"]`).evaluate((node) => {
      const at = node.getBoundingClientRect();
      return { x: at.x / innerWidth, y: at.y / innerHeight, width: at.width / innerWidth, height: at.height / innerHeight };
    });
    return [box.x + (rect.x + rect.width / 2) * box.width, box.y + (rect.y + rect.height / 2) * box.height];
  };
  const select = async (id) => {
    await page.keyboard.down("ControlOrMeta");
    await page.mouse.click(...await point(id));
    await page.keyboard.up("ControlOrMeta");
    await expect.poll(() => page.evaluate(() => window.__zerosHarnessDesignSurface.ui.getState().byWorkspace.ws_design_harness.selectedNodeId)).toBe(id);
  };
  const menu = async (id) => {
    await page.mouse.click(...await point(id), { button: "right" });
    await page.getByRole("menuitem", { name: "Show the code" }).click();
  };

  await open("styleOrigins&componentOptions&palette");
  await menu("home-calc");
  await expectOpenedDesignSource(page, /^North One - Design\/home\.html <div data-oid="home-calc"/);
  check("a right-click opens the file at the layer", true);

  await select("home-legacy");
  await page.keyboard.press("ControlOrMeta+k");
  await page.keyboard.type("code");
  await expect(page.getByRole("option").first()).toContainText("Show the code");
  await page.keyboard.press("Enter");
  await expectOpenedDesignSource(page, /<div data-oid="home-legacy"/);
  check("⌘K opens the file of what is selected", true);

  await select("home-calc");
  await page.keyboard.press("Shift+S");
  const width = panel.locator('[data-design-style-property="width"]').first();
  await expect(width).toHaveAttribute("data-design-origin", "computed");
  check("the panel has no code of its own", await panel.locator('[role="tab"]:visible').count() === 0);
  await width.locator("button.zd-field-scrub").click();
  await expect(page.locator("[data-design-style-card]")).toBeVisible();
  await shot("1-value");
  await page.locator('[data-design-card-action="code"]').click();
  await expectOpenedDesignSource(page, /home\.html width: calc\(100% - 48px\)/);
  check("a value opens its rule, at the line that says it", await page.locator("[data-design-style-card]").count() === 0);

  const written = (property) => more.locator(`[data-design-advanced-property="${property}"] input`);
  await written("width").scrollIntoViewIfNeeded();
  await expect(written("width")).toHaveValue("calc(100% - 48px)");
  await shot("2-more");
  await written("width").fill("calc(100% - )");
  await expect(written("width")).toHaveAttribute("aria-invalid", "true");
  await written("width").press("Escape");
  await expect(written("width")).toHaveValue("calc(100% - 48px)");
  await written("width").blur();
  await page.mouse.move(5, 5);
  await written("width").hover();
  await expect(page.locator("[data-design-style-card]")).toBeVisible();
  await page.locator('[data-design-card-action="code"]').click();
  await expectOpenedDesignSource(page, /home\.html width: calc\(100% - 48px\)/);
  check("a value the browser works out stands below as written, with the way to its line", true);

  // The browser reports a value and a selector in its own spelling.
  const lines = await page.evaluate(async () => {
    const { designRulePlace } = await import("/apps/desktop/src/renderer/features/design-workspace/design-code-place.ts");
    const css = [
      ".a { background: #fec }",
      "@media (max-width: 300px) { .a { background: #135 } }",
      ".b { width: 50% }",
      "@media (max-width: 300px) { .b { width: 50% } }",
      "@supports (display: nothing) { .b { width: 50% } }",
      "DIV.c:nth-child(even) { top: .5rem }",
    ].join("\n");
    const line = (selector, property, value, width = 1280) => designRulePlace(css, { selector, property, value, size: { width, height: 800 } }, false)?.line;
    return [line(".a", "background-color", "rgb(255, 238, 204)"), line(".a", "background-color", "rgb(17, 51, 85)", 280),
      line(".b", "width", "50%"), line(".b", "width", "50%", 280), line("div.c:nth-child(2n)", "top", "0.5rem")];
  });
  check("the rule that counts in the frame is found, however it is written", lines.join() === "1,2,3,4,6" && await page.locator("body > iframe").count() === 0);

  await open("layoutGestures");
  await select("home-heading");
  await page.keyboard.press("Shift+S");
  await expect(written("flex-shrink")).toHaveValue("0");
  await written("flex-shrink").scrollIntoViewIfNeeded();
  const inline = (property) => page.locator('[data-design-frame="home.html"] iframe[data-design-document-buffer="displayed"]').first().contentFrame()
    .locator('[data-oid="home-heading"]').evaluate((node, name) => node.style.getPropertyValue(name), property);
  await more.getByRole("button", { name: "Add style" }).click();
  const property = more.getByLabel("Property name");
  await property.fill("posi");
  expect(await property.evaluate((field) =>
    Array.from(field.list.options, (option) => option.value))).toContain("position");
  await property.fill("position");
  await more.getByLabel("Property value").fill("sticky");
  await page.keyboard.press("Enter");
  await expect.poll(() => inline("position")).toBe("sticky");
  await expect(written("position")).toHaveValue("sticky");
  const heading = page.frameLocator('[data-design-frame="home.html"] iframe[data-design-document-buffer="displayed"]').first().locator('[data-oid="home-heading"]');
  await expect(heading).toHaveCSS("position", "sticky");
  const savedPosition = () => page.evaluate(async () => {
    const { readWorkspaceFile } = await import("/apps/desktop/src/renderer/platform/files.ts");
    const { content } = await readWorkspaceFile("/tmp/north-one", "North One - Design/home.html");
    return new DOMParser().parseFromString(content, "text/html")
      .querySelector('[data-oid="home-heading"]').style.position;
  });
  await expect.poll(savedPosition).toBe("sticky");
  await written("position").fill("static");
  await written("position").press("Enter");
  await expect.poll(() => inline("position")).toBe("static");
  await expect(written("position")).toHaveCount(0);
  await expect.poll(savedPosition).toBe("static");
  await expect(heading).not.toHaveCSS("position", "sticky");
  check("a value no control has, such as sticky, is typed and changed there", true);
  await more.getByRole("button", { name: "Remove flex-shrink" }).click();
  await expect.poll(() => inline("flex-shrink")).toBe("");
  check("and taken back", true);
}
