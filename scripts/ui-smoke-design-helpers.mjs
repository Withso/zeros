import { expect } from "@playwright/test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
/* global document, innerWidth, innerHeight, window */

/** An icon of the Design set names itself nowhere in its markup, so its own
 * drawing at the large size of an empty state finds it. */
export function designEmptyStateIcon(scope, Icon) {
  const [, drawing] = renderToStaticMarkup(createElement(Icon, { size: 24 })).match(/ d="([^"]+)"/);
  return scope.locator(`svg:has(path[d="${drawing}"])`);
}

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
            !hit.closest("[data-design-controls]") &&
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
      bottom: visible('[aria-label="Canvas tools"]')?.top ?? bounds.bottom,
    };
  });
}

/** The full panel adds each property in its own row. */
export async function addDesignSection(page, title) {
  await showPropertiesTab(page);
  const label = { Typography: "text", Transform: "transform", Shadow: "drop shadow", Blur: "layer blur" }[title];
  if (!label) throw new Error("Unknown Design property " + title);
  await page.getByRole("complementary", { name: "Properties" })
    .getByRole("button", { name: "Add " + label, exact: true }).click();
}

/** The panel follows a new selection one painted frame after its outline. */
export async function waitForDesignInspectorSelection(page) {
  await page.locator("[data-design-selection-settling]").waitFor({ state: "detached" });
}

/** Fixture setup for tests that need rows from several frames. A selection
 * would open just its frame, so restore it after opening the page card.
 * Tests of opening the card itself use the toolbar or L. */
export async function openLayersDrawer(page) {
  await page.locator("[data-design-new-tab]:visible").first().waitFor();
  if (await page.locator('[data-design-card="layers"][data-design-card-page]:visible').count()) return;
  await page.evaluate(async () => {
    const { closeDesignCard, toggleDesignLayersCard } =
      await import("/apps/desktop/src/renderer/features/design-workspace/state/design-cards.ts");
    const { useDesignWorkspaceUiStore: ui } =
      await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-ui.ts");
    const id = document.querySelector("[data-design-workspace-surface]:not([inert])").dataset.designWorkspaceId;
    closeDesignCard(id, "layers");
    const { byWorkspace } = ui.getState(), view = byWorkspace[id];
    ui.setState({ byWorkspace: { ...byWorkspace, [id]: { ...view, frameSelected: false, selectedNodeIds: [], selectionRemoved: false } } });
    toggleDesignLayersCard(id);
    ui.setState({ byWorkspace });
  });
  // The card shows once it has asked the canvas for room.
  await page.locator('[data-design-card-page]:not([data-aside]) [role="tree"]:visible').first().waitFor({ state: "visible", timeout: 15_000 });
  await waitForDesignCanvasGlide(page);
}

/** A card that opens without room moves the canvas sideways, and its new place
 * is stored at the end. Until then the glide overwrites a stored camera, and a
 * key or the wheel stops the canvas halfway. */
async function waitForDesignCanvasGlide(page) {
  await page.evaluate(async () => {
    const { isDesignCanvasGliding } = await import("/apps/desktop/src/renderer/features/design-workspace/design-canvas-room.ts");
    const world = document.querySelector("[data-design-workspace-surface]:not([inert]) [data-design-canvas-world]");
    while (world?.isConnected && isDesignCanvasGliding(world)) await new Promise((next) => window.requestAnimationFrame(next));
  });
}

/** Set up a gesture on the home frame without covering the pointer target
 * or moving a fixed camera to reveal the selection in the Layers card. */
export async function selectForGesture(page, id, other) {
  await page.evaluate(async (nodeIds) => {
    const { selectDesignNodes } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-selection.ts");
    const { designWorkspaceSnapshotCache } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-cache.ts");
    const workspaceId = "ws_design_harness";
    const snapshot = designWorkspaceSnapshotCache.getSnapshot(workspaceId).data;
    await selectDesignNodes({
      workspaceId,
      folder: snapshot.lint.workspacePath,
      frame: snapshot.frames.find(frame => frame.file === "home.html"),
      nodeIds,
      reveal: false,
      explicit: true,
    });
  }, other ? [id, other] : [id]);
  await expect(page.locator(other
    ? "[data-design-multi-selection]"
    : `[data-design-element-overlay="${id}"][data-design-selected-element]`)).toHaveCount(1);
}

/** Open the home fixture's disclosure when a page card starts folded. */
export async function openHomeLayers(page) {
  await openLayersDrawer(page);
  const home = page.locator('[data-design-frame-row="home.html"]');
  if ((await home.getAttribute("aria-expanded")) !== "true") {
    await home.locator("[data-layer-disclosure]").click();
    await expect(home).toHaveAttribute("aria-expanded", "true");
  }
}

export async function closeLayersCard(page) {
  const close = page.getByRole("button", { name: "Close Layers", exact: true });
  await close.click();
  await close.waitFor({ state: "hidden" });
}

export async function openThemeEditor(page, owner = page) {
  const canvas = owner.locator("[data-design-canvas-viewport]:visible").first();
  await canvas.focus();
  await page.keyboard.press("Alt+t");
  await page.getByRole("dialog", { name: "Theme editor" }).waitFor();
  return canvas;
}

/** Pick a row in the Layers card, then show the panel that edits it. */
export async function editLayer(page, row, tab = "Design") {
  if (!(await row.isVisible())) await openLayersDrawer(page);
  await row.click();
  await showPropertiesTab(page, tab);
}

/** Properties and the Layers card can be visible together. Component
 * controls appear directly in the inspector for the selected component. */
export async function showPropertiesTab(page, name = "Design") {
  const toggle = page.getByRole("button", { name: "Toggle properties panel" }).locator("visible=true").first();
  if ((await toggle.getAttribute("aria-pressed")) !== "true") await toggle.click();
  const panel = page.getByRole("complementary", { name: "Properties", exact: true });
  await panel.waitFor();
  await waitForDesignInspectorSelection(page);
  if (name === "Controls") await panel.locator("[data-design-component-options]:visible").first().waitFor();
}

/** One snapshot of Layout's More layout actions menu as [text, disabled]
 * rows, or [] when the layer has no such menu. The rows follow fresh runtime
 * details, so separate reads of one row could straddle a re-render. */
export async function designLayoutMenuRows(page) {
  const trigger = page
    .locator("[data-design-floating-panel][aria-label=Properties]")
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

/** The Play or Stop toggle of a frame in the Properties panel header (Q3:
 * frame labels carry the name only). */
export function framePlayToggle(page, file) {
  return page.locator(`[data-design-inspector-header] [data-design-frame-play="${file}"]`);
}

/** Toggles a frame's playback from the panel header. To play, it selects the
 * frame and opens the Properties panel first, as a person would. */
export async function clickFramePlay(page, file) {
  const toggle = framePlayToggle(page, file);
  if ((await toggle.count()) && (await toggle.getAttribute("aria-pressed")) === "true") {
    await toggle.click();
    return;
  }
  // Open the panel and select the frame, as its label would.
  await page.evaluate((file) => {
    const { ui } = window.__zerosHarnessDesignSurface;
    // The pages fixture runs under its own workspace id.
    const workspaceId = Object.keys(ui.getState().byWorkspace).find((id) => id.startsWith("ws_design"));
    ui.getState().setPanels(workspaceId, { propertiesOpen: true });
    const view = ui.getState().byWorkspace[workspaceId];
    if (view.selectedFrame !== file || !view.frameSelected || view.selectedNodeId) {
      ui.getState().setSelection(workspaceId, file, null, undefined, { frameSelected: true });
    }
  }, file);
  // The header, and Play in it, shows under Design, not under Layers (S4).
  await showPropertiesTab(page);
  if (!(await toggle.waitFor({ state: "visible", timeout: 2_000 }).then(() => true, () => false))) {
    await page.locator(`[data-design-frame="${file}"] [data-design-frame-label]`).click();
  }
  await toggle.click();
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

export async function beginDesignSourceRefresh(page) {
  // A file change first leaves the last picture on screen while its new
  // source is prepared. The selection stays, but its outline is replaced.
  await page.evaluate(async () => {
    const { snapshots } = window.__zerosHarnessDesignSurface;
    const { normalizeDesignPagesSnapshot } = await import("/packages/protocol/src/design-pages.ts");
    const data = snapshots.peekSnapshot("ws_design_harness").data;
    snapshots.setData("ws_design_harness", { ...data, preparation: {
      revision: "c".repeat(64), epoch: 100, errors: {},
      current: data.frames.filter(frame => frame.file !== "home.html").map(frame => frame.file),
      descriptions: normalizeDesignPagesSnapshot(data).frames.map(({ sourceVersion, ...frame }) =>
        ({ ...frame, preparation: "unprepared" })),
    } });
  });
  await page.locator('[data-design-frame="home.html"][data-design-preparing]').waitFor({ state: "attached" });
}

/** Drawing tools are on the bar. Hand, Note and Live page are in its menu. */
export async function chooseMoreTool(page, name) {
  const more = page.getByRole("toolbar", { name: "Canvas tools" })
    .getByRole("button", { name: "More tools", exact: true });
  await more.click();
  await page.getByRole("menuitem", { name }).click();
  // The bar takes the tool a moment after its menu is gone. Asking the agent
  // is no tool: the chat box shows that it began.
  if (name !== "Ask agent") await expect(more).toHaveAttribute("data-active", "");
}

/** The words at the place that opened last, read from the file itself. */
export async function expectOpenedDesignSource(page, words) {
  await expect.poll(() => page.evaluate(async () => {
    const [, path, line, column] = /^(.*):(\d+):(\d*)$/.exec(window.__zerosHarnessOpenedFiles.at(-1) ?? "") ?? [];
    if (!path) return null;
    const { readWorkspaceFile } = await import("/apps/desktop/src/renderer/platform/files.ts");
    const { content } = await readWorkspaceFile("/tmp/north-one", path);
    return `${path} ${content.split("\n")[line - 1].slice((column || 1) - 1).trim()}`;
  }), { timeout: 15_000 }).toMatch(words);
}
