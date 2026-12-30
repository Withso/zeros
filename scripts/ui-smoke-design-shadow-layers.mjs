import { editLayer, openLayersDrawer } from "./ui-smoke-design-helpers.mjs";
// Shadow-root layers and the More styles section, driven with real pointer
// and keyboard input on the production Design workspace renderer (fixture I/O).
// The fixture frame renders its visible content from a declarative shadow
// root, as markup serialized from a web component does, and authors a class
// rule beside a universal reset.

export async function runDesignShadowLayersSmoke({ page, check }) {
  const origin = new URL(page.url()).origin;
  await page.goto(
    `${origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html?shadowContent`,
    { waitUntil: "networkidle" },
  );
  await openLayersDrawer(page);
  const layers = page.locator("[data-design-sidebar-panel]");
  const frameRow = layers.locator('[data-design-frame-row="home.html"]');
  await frameRow.waitFor({ state: "visible", timeout: 20_000 });
  if ((await frameRow.getAttribute("aria-expanded")) !== "true")
    await frameRow.locator("[data-layer-disclosure]").first().click();
  for (const oid of ["home-card", "home-diff", "home-diff-pre"]) {
    const row = layers.locator(`[data-design-layer-row="${oid}"]`);
    await row.waitFor({ state: "visible", timeout: 15_000 });
    await row.locator("[data-layer-disclosure]").first().click();
  }
  const line = layers.locator('[data-design-layer-row="home-diff-line"]');
  await line.waitFor({ state: "visible", timeout: 15_000 });
  check(
    "Layers list the content a declarative shadow root renders",
    (await line.textContent())?.includes("const value = 1;") === true,
  );

  const inspector = page.locator("[data-design-inspector]");
  await editLayer(page, layers.locator('[data-design-layer-row="home-diff-pre"]'));
  const text = inspector.locator('[data-design-panel-group="Text"]');
  const addText = text.getByRole("button", { name: "Add text", exact: true });
  if (await addText.isVisible()) await addText.click();
  const fill = text.locator('[data-design-style-property="color"] input').first();
  await fill.waitFor({ state: "visible", timeout: 15_000 });
  check(
    "the inspector reads a shadow layer's own text fill",
    (await fill.inputValue()) === "DCDCDC",
  );

  await editLayer(page, layers.locator('[data-design-layer-row="home-card"]'));
  const advanced = inspector.locator("[data-design-advanced-section]");
  await advanced
    .locator('[data-design-advanced-property="cursor"]')
    .waitFor({ state: "visible", timeout: 15_000 });
  const rows = await advanced
    .locator("[data-design-advanced-property]")
    .evaluateAll((elements) =>
      elements.map((element) => element.getAttribute("data-design-advanced-property")),
    );
  check(
    "More styles lists authored properties without dedicated controls and hides shared resets",
    JSON.stringify(rows) === JSON.stringify(["cursor", "user-select", "--card-gap"]),
  );
  // The markup owns its classes: More styles lists declarations only, and
  // never a class field, read-only or otherwise.
  check(
    "More styles never lists the layer's classes",
    (await advanced.locator("[data-design-advanced-classes]").count()) === 0 &&
      (await advanced.getByLabel("class", { exact: true }).count()) === 0 &&
      !(await advanced.innerText()).includes("border-border1"),
  );

  await advanced.getByRole("button", { name: "Add style" }).click();
  const name = advanced.getByLabel("Property name");
  await name.fill("color: red");
  check(
    "More styles refuses a property name that is not a CSS property",
    await advanced.getByRole("button", { name: "Add declaration" }).isDisabled(),
  );
  const nameState = () => name.evaluate((input) => ({
    invalid: input.getAttribute("aria-invalid"),
    focused: input.ownerDocument.activeElement === input,
  }));
  // Typed keys only, so nothing refocuses the field between the checks.
  await name.fill("color");
  await page.keyboard.press("Backspace");
  const misspelled = await nameState();
  await page.keyboard.type("r");
  const corrected = await nameState();
  check(
    "More styles keeps focus in the name field while it marks and clears an unknown property",
    misspelled.invalid === "true" && misspelled.focused && corrected.invalid === "false" && corrected.focused,
    JSON.stringify({ misspelled, corrected }),
  );
  await name.fill("colr");
  await advanced.getByLabel("Property value").fill("red");
  check(
    "More styles refuses a property the browser does not implement",
    await advanced.getByRole("button", { name: "Add declaration" }).isDisabled(),
  );
  await name.fill("pointer-events");
  await advanced.getByLabel("Property value").fill("none");
  check(
    "More styles enables a named property with a value",
    !(await advanced.getByRole("button", { name: "Add declaration" }).isDisabled()),
  );
  await name.press("Escape");
  check(
    "Escape discards the new property row",
    (await advanced.getByLabel("Property name").count()) === 0,
  );
}
