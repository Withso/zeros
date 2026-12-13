/* global document, getComputedStyle, innerWidth, innerHeight */
export async function designFrameElementBox(iframe, element) {
  // Playwright's cross-frame boundingBox applies iframe CSS zoom twice. Map
  // the authored viewport into the actual outer rectangle, including the
  // canvas transform and the document's inverse density transform.
  const local = await element.evaluate((node) => {
    const rect = node.getBoundingClientRect();
    return {
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height,
      viewportWidth: innerWidth,
      viewportHeight: innerHeight,
    };
  });
  const outer = await iframe.evaluate((node) =>
    node.getBoundingClientRect().toJSON(),
  );
  if (
    !local.viewportWidth ||
    !local.viewportHeight ||
    !outer.width ||
    !outer.height
  )
    throw new Error("The Design document has no painted viewport.");
  return {
    x: outer.x + local.x * outer.width / local.viewportWidth,
    y: outer.y + local.y * outer.height / local.viewportHeight,
    width: local.width * outer.width / local.viewportWidth,
    height: local.height * outer.height / local.viewportHeight,
  };
}

// Canvas coordinates must exclude floating chrome even though it shares the
// viewport's rectangle. Never fall back to a point that hits a control.
export async function designCanvasPoint(
  page,
  { selector, empty = false } = {},
) {
  const point = await page.evaluate(
    ({ selector, empty }) => {
      const canvas = document.querySelector("[data-design-canvas-viewport]");
      const bounds = canvas.getBoundingClientRect();
      const targetBounds = selector
        ? document.querySelector(selector)?.getBoundingClientRect()
        : bounds;
      if (!targetBounds) return null;
      const left = Math.max(bounds.left, targetBounds.left) + 12;
      const right = Math.min(bounds.right, targetBounds.right) - 12;
      const top = Math.max(bounds.top, targetBounds.top) + 12;
      const bottom = Math.min(bounds.bottom, targetBounds.bottom) - 12;
      if (right <= left || bottom <= top) return null;
      for (const fy of [0.5, 1, 0, 0.25, 0.75]) {
        for (const fx of [0.5, 0, 1, 0.25, 0.75]) {
          const x = left + (right - left) * fx;
          const y = top + (bottom - top) * fy;
          const hit = document.elementFromPoint(x, y);
          if (
            hit &&
            canvas.contains(hit) &&
            !hit.closest(
              "[data-design-controls], [data-design-motion-timeline]",
            ) &&
            (!empty || !hit.closest("[data-design-frame]")) &&
            (!selector || hit.closest(selector))
          )
            return { x, y };
        }
      }
      return null;
    },
    { selector, empty },
  );
  if (!point)
    throw new Error(
      `No unobscured ${empty ? "empty " : ""}canvas point${selector ? ` in ${selector}` : ""}`,
    );
  return point;
}

export async function designCanvasSafeRect(page) {
  return page.evaluate(() => {
    const canvas = document.querySelector("[data-design-canvas-viewport]");
    const surface = canvas.closest("[data-design-workspace-surface]");
    const bounds = canvas.getBoundingClientRect();
    const visible = (selector) => {
      const element = surface.querySelector(selector);
      const rect = element?.getBoundingClientRect();
      return rect?.width && rect.height ? rect : null;
    };
    return {
      left: bounds.left,
      top: visible("[data-design-directory-header]")?.bottom ?? bounds.top,
      right: visible("[data-design-floating-panel]")?.left ?? bounds.right,
      bottom: Math.min(
        visible('[aria-label="Canvas tools"]')?.top ?? bounds.bottom,
        visible("[data-design-motion-timeline]")?.top ?? bounds.bottom,
      ),
    };
  });
}

/** Adds a Style section's first value. An empty section is one row with its
 * own plus (Stroke, Shadow, Blur, Transition, Motion, More styles), which
 * runs the section's add: Shadow adds a drop shadow, Blur a layer blur.
 * Typography on a non-text layer and Transform draw nothing while unused and
 * are added from the Add property menu (Transform opens its editor). */
export async function addDesignSection(page, title) {
  if (title === "Typography" || title === "Transform") {
    await page
      .locator("[data-design-add-property]")
      .getByRole("button", { name: "Add property", exact: true })
      .click();
    await page.getByRole("menuitem", { name: title, exact: true }).click();
    return;
  }
  const section = page
    .locator("[data-design-inspector] section.zd-section")
    .filter({ has: page.getByRole("heading", { name: title, exact: true }) });
  await section
    .locator(".zd-section-header")
    .getByRole("button", { name: /^Add / })
    .click();
}

/** The Style panel follows a new selection one painted frame after its
 * outline; read it only once it shows that selection. */
export async function waitForDesignInspectorSelection(page) {
  await page.locator("[data-design-selection-settling]").waitFor({ state: "detached" });
}

/** The Layers tree is a drawer at the foot of the Style panel, closed by
 * default. Opens the panel and the drawer (when they are not open already)
 * and waits for the tree.
 * The click is dispatched on the element so neither the pointer nor focus
 * moves: smokes that open the drawer as setup still assert on both. */
export async function openLayersDrawer(page) {
  // The drawer lives in the properties panel, which a new view keeps closed.
  const toggle = page
    .getByRole("button", { name: "Toggle properties panel" })
    .locator("visible=true")
    .first();
  await toggle.waitFor({ state: "visible", timeout: 15_000 });
  if ((await toggle.getAttribute("aria-pressed")) !== "true") {
    await toggle.evaluate((element) => element.click());
  }
  const fold = page.locator("[data-design-layers-fold]:visible").first();
  await fold.waitFor({ state: "visible", timeout: 15_000 });
  if ((await fold.getAttribute("aria-expanded")) !== "true") {
    await fold.evaluate((element) => element.click());
  }
  await page
    .locator('[data-design-sidebar-panel] [role="tree"]:visible')
    .first()
    .waitFor({ state: "visible", timeout: 15_000 });
}

/** One snapshot of Layout's More layout actions menu as [text, disabled]
 * rows, or [] when the layer has no such menu. The rows follow fresh runtime
 * details, so separate reads of one row could straddle a re-render. */
export async function designLayoutMenuRows(page) {
  const trigger = page
    .locator("[data-design-layout-section]")
    .getByRole("button", { name: "More layout actions" });
  if ((await trigger.count()) === 0) return [];
  await trigger.click();
  const menu = page.getByRole("menu");
  await menu.waitFor();
  const rows = await menu.evaluate((element) =>
    [...element.querySelectorAll('[role="menuitem"]')].map((item) => [
      item.textContent.trim(),
      item.getAttribute("aria-disabled") === "true",
    ]),
  );
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "detached" });
  return rows;
}

/** "enabled", "disabled" or "absent" for one More layout actions row. */
export async function designLayoutMenuState(page, name) {
  const row = (await designLayoutMenuRows(page)).find(([text]) => text === name);
  return !row ? "absent" : row[1] ? "disabled" : "enabled";
}

/** A frame's Play shows only while the frame has a selection or plays.
 * Select inside the frame below Play first, as a pointer does; its name may
 * lie outside the view. */
export async function clickFramePlay(play) {
  const shown = () => play.evaluate(button => getComputedStyle(button.parentElement).clip === "auto");
  if (!(await shown())) {
    const box = await play.locator("xpath=ancestor::article[@data-design-frame][1]").boundingBox();
    await play.page().mouse.click(box.x + box.width - 12, box.y + 12);
    await play.page().waitForFunction(button => getComputedStyle(button.parentElement).clip === "auto", await play.elementHandle());
  }
  await play.click();
}

// Press an inspector "Scrub …" label and prove its gesture began. hover() waits
// until the label is visible, stable and the element at its centre, so the
// press lands on it; a box read once and pressed later can be stale on a slow
// runner. Every scrub gesture sets the body's ew-resize cursor as it begins, so
// a press that did not start one fails here, naming what it landed on.
export async function pressDesignScrub(page, scrub) {
  await scrub.hover();
  const box = await scrub.boundingBox();
  const start = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await page.mouse.down();
  try {
    await page.waitForFunction(() => document.body.style.cursor === "ew-resize", null, { timeout: 2_000 });
  } catch {
    const facts = await page.evaluate(([x, y]) => {
      const element = document.elementFromPoint(x, y);
      const label = element?.closest("button.zd-field-scrub");
      const name = (node) => node
        ? `${node.tagName.toLowerCase()}${node.getAttribute("aria-label") ? `[aria-label="${node.getAttribute("aria-label")}"]` : ""}`
        : "nothing";
      return { atPress: name(element), onScrub: Boolean(label), label: name(label), disabled: label?.disabled ?? null };
    }, [start.x, start.y]);
    const scrubName = await scrub.getAttribute("aria-label");
    throw new Error(facts.onScrub && facts.label.includes(`"${scrubName}"`)
      ? `${scrubName} was pressed but its gesture did not begin: ${JSON.stringify({ ...facts, box })}`
      : `the press landed on ${facts.atPress}, not ${scrubName}: ${JSON.stringify({ ...facts, box })}`);
  }
  return start;
}
