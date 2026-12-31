import { expect } from "@playwright/test";
import { runDesignLayeredLayoutSmoke } from "./ui-smoke-design-layered-layout.mjs";
import { editLayer, openLayersDrawer, waitForDesignInspectorSelection } from "./ui-smoke-design-helpers.mjs";

// Real runtime measurements prove resizing behavior; no authored Design files
// are touched. The document and its mutation/history lane are the app harness.
export async function runDesignAutoLayoutSmoke({ page, check }) {
  await runDesignLayeredLayoutSmoke({ page, check });
  const origin = new URL(page.url()).origin;
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(
    `${origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html?autoLayout=1`,
    { waitUntil: "networkidle" },
  );
  await openLayersDrawer(page);
  const layers = page.locator("[data-design-sidebar-panel]");
  const layout = page.locator("[data-design-floating-panel][aria-label=Properties]");
  const editor = page.locator("[data-design-style-editor]");
  const runtime = page.frameLocator(
    '[data-design-frame="home.html"] iframe[data-design-document-buffer="displayed"][data-design-document-ready]',
  );
  const hero = runtime.locator('[data-oid="home-hero"]');
  const heading = runtime.locator('[data-oid="home-heading"]');
  const select = async (id) => {
    await editLayer(page, layers.locator(`[data-design-layer-id="${id}"]`));
    await waitForDesignInspectorSelection(page);
    await expect(editor).toBeVisible();
  };
  const sizingButton = (dimension) =>
    layout.getByRole("combobox", { name: `${dimension} sizing`, exact: true });
  const sizing = async (dimension, name) => {
    await sizingButton(dimension).click();
    await page.getByRole("option", { name, exact: true }).click();
  };
  // Seed both the saved fixture and iframe from the same source. Patching only
  // the live DOM let a later save/revalidation restore unrelated fixture CSS.
  await select("home-hero");
  await expect(page.locator("[data-design-lint-review]")).toHaveCount(0);

  await expect(
    layout.getByRole("button", { name: "Auto layout: None", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  check(
    "None keeps geometry and its fixed sizing word visible and has no gap or added sizing limits",
    (await layout.getByLabel("W", { exact: true }).count()) === 1 &&
      (await layout.getByLabel("Gap", { exact: true }).count()) === 0 &&
      (await sizingButton("Width").innerText()) === "Fixed" &&
      (await layout.locator("[data-design-layout-limits]").count()) === 0,
  );
  await layout
    .getByRole("button", { name: "Auto layout: Vertical", exact: true })
    .click();
  await expect
    .poll(() => hero.evaluate((element) => getComputedStyle(element).display))
    .toBe("flex");
  await expect
    .poll(() =>
      heading.evaluate((element) => getComputedStyle(element).position),
    )
    .toBe("relative");
  await expect(layout.getByLabel("Horizontal padding", { exact: true })).toBeVisible();
  check(
    "enabling auto layout includes previously drawn children in flow",
    true,
  );
  await sizing("Width", "Hug");
  await expect
    .poll(() =>
      hero.evaluate((element) => element.getBoundingClientRect().width),
    )
    .toBe(80);
  await sizingButton("Width").click();
  check(
    "parent resizing exposes Hug and optional limits without Fill",
    (await page.getByRole("option", { name: "Hug", exact: true }).count()) ===
      1 &&
      (await page
        .getByRole("option", { name: "Fill", exact: true })
        .count()) === 0,
  );
  await page.keyboard.press("Escape");
  await layout.getByRole("button", { name: "Add smallest", exact: true }).click();
  const minimum = layout.getByLabel("Smallest width", { exact: true });
  await minimum.fill("120");
  await expect
    .poll(() =>
      hero.evaluate((element) => element.getBoundingClientRect().width),
    )
    .toBe(80);
  await minimum.press("Enter");
  await expect
    .poll(() =>
      hero.evaluate((element) => element.getBoundingClientRect().width),
    )
    .toBe(120);
  check(
    "Hug respects an added minimum and typing stays local until Enter",
    true,
  );
  await layout
    .getByRole("button", { name: "Remove smallest", exact: true })
    .click();
  await sizing("Width", "Fixed");
  await layout.getByLabel("W", { exact: true }).fill("300");
  await layout.getByLabel("W", { exact: true }).press("Enter");
  await layout.getByLabel("Horizontal padding", { exact: true }).fill("16");
  await layout.getByLabel("Horizontal padding", { exact: true }).press("Enter");
  await expect
    .poll(() =>
      hero.evaluate((element) => [
        element.style.paddingLeft,
        element.style.paddingRight,
      ]),
    )
    .toEqual(["16px", "16px"]);
  await layout
    .getByRole("button", { name: "Independent padding", exact: true })
    .click();
  await layout.getByLabel("Right padding", { exact: true }).fill("24");
  await layout.getByLabel("Right padding", { exact: true }).press("Enter");
  await expect
    .poll(() =>
      hero.evaluate((element) => [
        element.style.paddingLeft,
        element.style.paddingRight,
      ]),
    )
    .toEqual(["16px", "24px"]);
  check("padding supports paired axes and independent sides", true);
  await select("home-heading");
  check(
    "text keeps its own color and cannot be converted to a layout container",
    (await layout
      .getByRole("group", { name: "Auto layout", exact: true })
      .count()) === 0 &&
      (await editor.locator('[data-design-style-property="color"]').count()) ===
        1 &&
      (await editor
        .locator('[data-design-style-property="background-color"]')
        .count()) === 0,
  );
  const fill = editor.getByLabel("Color", { exact: true });
  await fill.fill("#112233");
  await fill.press("Enter");
  await expect
    .poll(() => heading.evaluate((element) => getComputedStyle(element).color))
    .toBe("rgb(17, 34, 51)");
  await sizing("Width", "Fill");
  await expect
    .poll(() =>
      heading.evaluate((element) => element.getBoundingClientRect().width),
    )
    .toBe(260);
  check(
    "Fill stretches a text child across the available padded width",
    await heading.evaluate(
      (element) =>
        element.tagName === "H1" &&
        getComputedStyle(element).position !== "absolute" &&
        getComputedStyle(element).backgroundColor === "rgba(0, 0, 0, 0)",
    ),
  );
  await sizingButton("Height").press("Enter");
  await expect(page.getByRole("listbox")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(sizingButton("Height")).toBeFocused();
  await select("home-hero");
  await layout.getByLabel("Gap", { exact: true }).fill("12");
  await layout.getByLabel("Gap", { exact: true }).press("Enter");
  const align = (place) => layout.getByRole("button", { name: `Align children ${place}`, exact: true });
  await align("right").click();
  await expect.poll(() => hero.evaluate((el) => el.style.alignItems)).toBe("flex-end");
  await align("bottom").click();
  await expect
    .poll(() =>
      hero.evaluate((element) => [
        element.style.alignItems,
        element.style.justifyContent,
      ]),
    )
    .toEqual(["flex-end", "flex-end"]);
  // A keyboard entry into the group gives its arrows to the buttons.
  await align("center").press("Tab");
  await expect(align("right")).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(align("center")).toBeFocused();
  await expect(align("center")).toHaveAttribute("aria-pressed", "true");
  await expect(align("bottom")).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => hero.evaluate((el) => el.style.alignItems)).toBe("center");
  check("each alignment axis keeps its own selection when an arrow moves focus", true);
  await layout.getByRole("switch", { name: "Spread evenly", exact: true }).click();
  await expect
    .poll(() =>
      hero.evaluate((element) => [
        getComputedStyle(element).justifyContent,
        getComputedStyle(element).rowGap,
      ]),
    )
    .toEqual(["space-between", "0px"]);
  await expect(
    layout.getByRole("button", { name: "Gap: Auto", exact: true }).first(),
  ).toBeVisible();
  await expect(align("middle")).toBeDisabled();
  await align("center").press("ArrowRight");
  await expect(align("right")).toBeFocused();
  await align("right").press("ArrowLeft");
  await expect(align("center")).toBeFocused();
  check(
    "Auto spacing releases the numeric gap and keeps keyboard focus on available alignment points",
    true,
  );
  await layout
    .getByRole("button", { name: "Gap: Auto", exact: true })
    .first()
    .click();

  await layout
    .getByRole("button", { name: "Auto layout: Horizontal", exact: true })
    .click();
  await expect
    .poll(() =>
      heading.evaluate((element) => getComputedStyle(element).flexGrow),
    )
    .toBe("1");
  await select("home-heading");
  await sizing("Width", "Fixed");
  await expect
    .poll(() =>
      heading.evaluate((element) => getComputedStyle(element).flexGrow),
    )
    .toBe("0");
  await select("home-hero");
  await layout
    .getByRole("button", { name: "Auto layout: Grid", exact: true })
    .click();
  await layout.getByLabel("Columns", { exact: true }).fill("2");
  await layout.getByLabel("Columns", { exact: true }).press("Enter");
  await expect
    .poll(() => hero.evaluate((element) => getComputedStyle(element).display))
    .toBe("grid");
  await select("home-heading");
  await sizing("Width", "Fill");
  await expect
    .poll(() => heading.evaluate((element) => element.style.justifySelf))
    .toBe("stretch");
  check("Fill uses growth on a flex main axis and stretch in grid cells", true);
  await select("home-hero");
  await layout
    .getByRole("button", { name: "Auto layout: None", exact: true })
    .click();
  await expect
    .poll(() => heading.evaluate((element) => element.style.position))
    .toBe("absolute");
  check(
    "removing auto layout freezes child geometry without hiding the frame",
    await hero.evaluate((element) => element.getBoundingClientRect().width > 0),
  );
  check(
    "the narrow inspector has consistent type and no horizontal overflow",
    await layout.evaluate((element) => {
      const input = element.querySelector('input[aria-label="Opacity"]');
      return (
        element.clientWidth > 0 && element.scrollWidth <= element.clientWidth &&
        getComputedStyle(input).fontSize === "13px" &&
        !getComputedStyle(input).fontFamily.toLowerCase().includes("mono")
      );
    }),
  );
  await editor.getByLabel("Opacity", { exact: true }).fill("75");
  await editor.getByLabel("Opacity", { exact: true }).press("Enter");
  await expect
    .poll(() => hero.evaluate((element) => getComputedStyle(element).opacity))
    .toBe("0.75");
  check("opacity uses percentages while persisting the CSS scalar", true);
  // A canvas frame's geometry and authored root must agree after changing
  // resizing modes; otherwise the iframe clips the newly sized content.
  await page.goto(
    `${origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html`,
    { waitUntil: "networkidle" },
  );
  await openLayersDrawer(page);
  const root = runtime.locator('[data-oid="home-main"]');
  await root.evaluate((element) => {
    element.style.cssText =
      "display:flex;flex-direction:column;align-items:flex-start;width:300px;height:240px;min-height:0;padding:0;box-sizing:border-box";
    [...element.children].forEach((child) => {
      child.style.cssText =
        "position:relative;flex:0 0 auto;width:200px;height:80px;min-width:0;max-width:none;margin:0;padding:0;box-sizing:border-box";
    });
  });
  await editLayer(page, layers.locator('[data-design-frame-row="home.html"]'));
  await sizing("Width", "Hug");
  const canvas = page.locator('[data-design-frame="home.html"]');
  await expect
    .poll(() => canvas.evaluate((el) => parseFloat(el.style.width)))
    .toBe(200);
  await layout.getByLabel("Horizontal padding", { exact: true }).fill("20");
  await layout.getByLabel("Horizontal padding", { exact: true }).press("Enter");
  await expect
    .poll(() => root.evaluate((el) => el.style.paddingLeft))
    .toBe("20px");
  await expect
    .poll(async () =>
      Math.abs(
        (await root.evaluate((el) => el.getBoundingClientRect().width)) -
          (await canvas.evaluate((el) => parseFloat(el.style.width))),
      ),
    )
    .toBeLessThan(1);
  await layout.getByLabel("W", { exact: true }).fill("640");
  await layout.getByLabel("W", { exact: true }).press("Enter");
  await expect
    .poll(() => root.evaluate((el) => el.getBoundingClientRect().width))
    .toBe(640);
  await expect
    .poll(() => canvas.evaluate((el) => parseFloat(el.style.width)))
    .toBe(640);
  check(
    "canvas frame sizing updates its viewport and authored root together",
    true,
  );
  await layout
    .getByRole("switch", { name: "Wrap", exact: true })
    .click();
  const crossGap = layout.getByLabel("Column gap", { exact: true });
  await expect(crossGap).toBeVisible();
  const rowGap = layout.getByLabel("Row gap", { exact: true });
  await rowGap.fill("12");
  await rowGap.press("Enter");
  await crossGap.fill("8");
  await crossGap.press("Enter");
  await expect
    .poll(() =>
      root.evaluate((el) => [
        getComputedStyle(el).rowGap,
        getComputedStyle(el).columnGap,
      ]),
    )
    .toEqual(["12px", "8px"]);
  check(
    "wrapped vertical flow keeps main and cross-axis gaps independent",
    true,
  );
  await runDesignNestedOffsetsSmoke({ page, check });
}

/** Frames nested by an older build were placed by a translate beside a box
 * at 0, 0. The canvas must stay true to their CSS: X and Y read where they
 * are drawn, and vertical auto layout stacks them from the parent's top-left
 * edge instead of keeping the old offset (the owner's 2026-10-28 report). */
export async function runDesignNestedOffsetsSmoke({ page, check }) {
  const origin = new URL(page.url()).origin;
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(
    `${origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html?nestedOffsets=1`,
    { waitUntil: "networkidle" },
  );
  await openLayersDrawer(page);
  const layers = page.locator("[data-design-sidebar-panel]");
  const layout = page.locator("[data-design-floating-panel][aria-label=Properties]");
  const position = page.locator("[data-design-position-section]");
  const editor = page.locator("[data-design-style-editor]");
  const runtime = page.frameLocator(
    '[data-design-frame="home.html"] iframe[data-design-document-buffer="displayed"][data-design-document-ready]',
  );
  const hero = runtime.locator('[data-oid="home-hero"]');
  const select = async (id) => {
    await editLayer(page, layers.locator(`[data-design-layer-id="${id}"]`));
    await waitForDesignInspectorSelection(page);
    await expect(editor).toBeVisible();
  };
  await select("home-heading");
  await expect(position.getByLabel("X", { exact: true })).toHaveValue("66");
  await expect(position.getByLabel("Y", { exact: true })).toHaveValue("223");
  check("a layer an older nesting placed by a translate reads the X and Y it is drawn at", true);

  await select("home-hero");
  await layout
    .getByRole("button", { name: "Auto layout: Vertical", exact: true })
    .click();
  await expect
    .poll(() => hero.evaluate((element) => getComputedStyle(element).display))
    .toBe("flex");
  const geometry = () =>
    hero.evaluate((parent) => {
      const box = (element) => {
        const rect = element.getBoundingClientRect();
        return { x: rect.x, y: rect.y, height: rect.height, transform: getComputedStyle(element).transform };
      };
      const [first, second] = [...parent.children];
      return { parent: box(parent), first: box(first), second: box(second), gap: Number.parseFloat(getComputedStyle(parent).rowGap) || 0 };
    });
  await expect
    .poll(async () => {
      const { parent, first, second, gap } = await geometry();
      return (
        Math.abs(first.x - parent.x) < 0.5 &&
        Math.abs(first.y - parent.y) < 0.5 &&
        Math.abs(second.x - parent.x) < 0.5 &&
        Math.abs(second.y - (first.y + first.height + gap)) < 0.5 &&
        first.transform === "none" &&
        second.transform === "none"
      );
    })
    .toBe(true);
  await select("home-heading");
  await expect(position.getByRole("switch", { name: "Free in its frame" })).toHaveAttribute("aria-checked", "false");
  await expect(position.getByLabel("X", { exact: true })).toHaveCount(0);
  await expect(position.getByLabel("Y", { exact: true })).toHaveCount(0);
  check("vertical auto layout stacks nested frames from the parent's top-left, without their old offsets", true);

  // The frame itself is a document: nothing past its edges is drawn on the
  // canvas. Its Clip content stays its own overflow and says so.
  await page.locator('[data-design-frame="home.html"] [data-design-frame-label]').click();
  const clip = layout.getByRole("switch", { name: "Clip content", exact: true });
  await expect(clip).toBeEnabled();
  const note = page.getByRole("tooltip").filter({ hasText: "The canvas always clips a frame" });
  await clip.hover();
  await expect(note).toBeVisible();
  // A layer inside it has no such note.
  await select("home-hero");
  await clip.hover();
  await expect(note).toHaveCount(0);
  check("a frame's Clip content explains that the canvas always clips a frame at its edges", true);
}
