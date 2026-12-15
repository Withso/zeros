import { expect } from "@playwright/test";

/* global getComputedStyle */

// DESIGN_SYSTEM_SHOTS=<dir> saves a picture of each state for review.
const shot = (page, name) =>
  process.env.DESIGN_SYSTEM_SHOTS ? page.screenshot({ path: `${process.env.DESIGN_SYSTEM_SHOTS}/${name}.png` }) : null;

/** The Design system view: missing folder, the folder's sections, a component
 * preview that runs no script, and the way back to the canvas. */
export async function runDesignSystemSmoke({ page, check }) {
  const origin = new URL(page.url()).origin;
  const harness = `${origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html`;
  const trigger = page.locator("[data-design-system-trigger]");
  const view = page.locator("[data-design-system-view]");

  await page.goto(harness, { waitUntil: "networkidle" });
  await trigger.click();
  await expect(view).toHaveAttribute("data-design-system-status", "missing");
  check(
    "a directory with no design-system folder offers Set up from this repo",
    await view.getByRole("button", { name: "Set up from this repo" }).isVisible(),
  );
  await shot(page, "missing");
  await view.press("Escape");
  await expect(view).toHaveCount(0);
  check("Escape returns to the canvas", await page.locator("[data-design-canvas-viewport]").isVisible());

  await page.goto(`${harness}?designSystem`, { waitUntil: "networkidle" });
  await trigger.click();
  await expect(view).toHaveAttribute("data-design-system-status", "ready");
  check("the trigger shows the view is open", (await trigger.getAttribute("aria-pressed")) === "true");
  check(
    "the overview card shows the system's name, its line and its README",
    (await view.locator("[data-design-system-overview] h2").first().innerText()) === "North One" &&
      (await view.locator("[data-design-system-summary]").innerText()) === "A quiet, neutral-first system, read from this repo." &&
      (await view.getByRole("heading", { name: "Principles" }).isVisible()),
  );
  const sections = await view.locator("[data-design-system-section]").evaluateAll((rows) =>
    rows.map((row) => `${row.getAttribute("data-design-system-section")}${row.hasAttribute("data-design-system-section-empty") ? ":0" : ""}`),
  );
  check(
    "the list shows every section in order; ones with nothing yet show 0",
    JSON.stringify(sections) === JSON.stringify([
      "overview", "color", "typography", "spacing", "radius", "shadow:0", "fontWeight:0", "controlSize:0", "zIndex:0", "duration:0",
      "components", "files",
    ]),
    JSON.stringify(sections),
  );
  const header = page.locator("[data-design-directory-header]");
  check(
    "the top bar says Design system and hides the zoom",
    (await header.locator("[data-design-system-crumb]").innerText()) === "Design system" &&
      (await header.getByRole("button", { name: /zoom/i }).count()) === 0,
  );
  check("the list's foot says when the folder was read", /^Read (just now|\dm ago)$/.test(await view.locator("[data-design-system-foot]").innerText()),
    await view.locator("[data-design-system-foot]").innerText());
  check("Ask agent floats over the section", await view.locator("[data-design-system-change]").isVisible());
  const search = view.getByRole("textbox", { name: "Search the design system" });
  await search.fill("space");
  const found = await view.locator("[data-design-system-section]").evaluateAll((rows) => rows.map((row) => row.getAttribute("data-design-system-section")));
  check("search keeps the sections whose name or tokens match", JSON.stringify(found) === JSON.stringify(["spacing"]), JSON.stringify(found));
  await search.press("Escape");
  check("Escape in the search clears it and keeps the view", (await search.inputValue()) === "" && (await view.count()) === 1);
  await view.locator('[data-design-system-section="shadow"]').click();
  check("an empty section offers to ask the agent for it", await view.getByRole("button", { name: "Ask agent to add" }).isVisible());
  await view.locator('[data-design-system-section="overview"]').click();
  check("the properties panel stays hidden behind the view", (await page.locator("[data-design-workspace-surface]").getAttribute("data-design-panel")) === "closed");

  await shot(page, "overview");
  await view.locator('[data-design-system-section="color"]').click();
  await shot(page, "colors");
  const pressed = await view.locator('[data-design-system-section][aria-pressed="true"]').evaluateAll((rows) =>
    rows.map((row) => `${row.getAttribute("data-design-system-section")}:${getComputedStyle(row).backgroundColor}`),
  );
  check("only the open section's row is selected", pressed.length === 1 && pressed[0].startsWith("color:"), JSON.stringify(pressed));
  const accent = view.locator('[data-design-system-token="accent"]');
  check(
    "a theme with no value of its own inherits the first theme's",
    (await accent.innerText()).includes("Inherits Dark"),
    await accent.innerText(),
  );
  const swatch = await view
    .locator('[data-design-system-token="bg1"] [role="cell"] span[aria-hidden]')
    .first()
    .evaluate((node) => getComputedStyle(node).backgroundColor);
  check("colour tokens draw their value as a swatch", swatch === "rgb(0, 0, 0)", swatch);

  await view.locator('[data-design-system-section="components"]').click();
  await view.locator('[data-design-system-component="Button"]').click();
  const preview = view.locator("[data-design-system-preview]");
  await expect(preview).toBeVisible();
  await shot(page, "component");
  check("a preview runs no script", (await preview.getAttribute("sandbox")) === "");
  const height = (await preview.boundingBox())?.height ?? 0;
  check("a preview takes its card height hint", Math.abs(height - 120) < 1, String(height));
  const padding = await page
    .frameLocator("[data-design-system-preview]")
    .locator("button")
    .evaluate((node) => getComputedStyle(node).paddingLeft);
  check("a preview gets the folder's shared preview.css", padding === "8px", padding);
  await view.press("Escape");
  check("Escape leaves a component before it leaves the view", await view.locator('[data-design-system-component="Button"]').isVisible());

  await page.getByRole("button", { name: "Toggle properties panel" }).click();
  await expect(view).toHaveCount(0);
  check(
    "Properties closes the view and opens the panel",
    (await page.locator("[data-design-workspace-surface]").getAttribute("data-design-panel")) === "open",
  );
}
