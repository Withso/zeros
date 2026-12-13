import { runDesignFloatingChromeSmoke } from "./ui-smoke-design-floating-chrome.mjs";
import { runDesignFloatingChromeEdgesSmoke } from "./ui-smoke-design-floating-chrome-edges.mjs";
import { addDesignSection, designCanvasPoint, designFrameElementBox, openLayersDrawer, waitForDesignInspectorSelection } from "./ui-smoke-design-helpers.mjs";
import { shiftClickDesignGroupMember } from "./ui-smoke-design-group-selection.mjs";
import { expect } from "@playwright/test";
import { runDesignWorkbenchSmoke } from "./ui-smoke-design-workbench.mjs";
// Design-workspace portion of the real-browser interaction contract. Keeping
// it beside (rather than embedded in) ui-smoke-composer lets the design surface
// grow independently from the coding-agent/GitHub smoke path.

import { runDesignLayoutGesturesSmoke } from "./ui-smoke-design-layout-gestures.mjs";
import { runDesignInspectorRacesSmoke } from "./ui-smoke-design-inspector-races.mjs";
import { runDesignInspectorEditsSmoke } from "./ui-smoke-design-inspector-edits.mjs";
import { runDesignInspectorShortcutsSmoke } from "./ui-smoke-design-inspector-shortcuts.mjs";
import { runDesignAutoLayoutSmoke } from "./ui-smoke-design-auto-layout.mjs";
import { runDesignLayoutSmoke } from "./ui-smoke-design-layout.mjs";
import { runDesignFrameRecoverySmoke } from "./ui-smoke-design-frame-recovery.mjs";
import { runDesignLayoutChildrenSmoke } from "./ui-smoke-design-layout-children.mjs";
import { runDesignFrameChildrenSmoke } from "./ui-smoke-design-frame-children.mjs";
import { runDesignAuthoredFrameSmoke } from "./ui-smoke-design-authored-frame.mjs";
import { runDesignLoadingEditsSmoke } from "./ui-smoke-design-loading-edits.mjs";
import { runDesignSelectionSmoke } from "./ui-smoke-design-selection.mjs";
import { runDesignSpacingSmoke } from "./ui-smoke-design-spacing.mjs";
import { runDesignInlineToolsSmoke } from "./ui-smoke-design-inline-tools.mjs";
import { runDesignCameraSmoke } from "./ui-smoke-design-camera.mjs";
import { runDesignPreviewSmoke } from "./ui-smoke-design-preview.mjs";
import { runDesignInteractionIntegritySmoke } from "./ui-smoke-design-interaction-integrity.mjs";
import { runDesignPanelIntegritySmoke } from "./ui-smoke-design-panel-integrity.mjs";
import { runDesignCanvasRefinementsSmoke } from "./ui-smoke-design-canvas-refinements.mjs";
import { runDesignMotionRefinementsSmoke } from "./ui-smoke-design-motion-refinements.mjs";
import { runDesignStyleRefinementsSmoke } from "./ui-smoke-design-style-refinements.mjs";
import { runDesignPagesSmoke } from "./ui-smoke-design-pages.mjs";

export async function runDesignWorkspaceSmoke({ page, waitFor, check }) {
  await runDesignFloatingChromeSmoke({ page, waitFor, check });
  await runDesignFloatingChromeEdgesSmoke({ page, waitFor, check });
  await runDesignWorkbenchSmoke({ page, check });
  await runDesignSelectionSmoke({ page, waitFor, check });
  await runDesignAutoLayoutSmoke({ page, check });
  await runDesignSpacingSmoke({ page, check });
  await runDesignLayoutGesturesSmoke({ page, check });
  await runDesignInspectorRacesSmoke({ page, check });
  await runDesignInspectorEditsSmoke({ page, check });
  await runDesignInspectorShortcutsSmoke({ page, check });
  await runDesignLayoutSmoke({ page, waitFor, check });
  await runDesignLayoutChildrenSmoke({ page, waitFor, check });
  await runDesignFrameChildrenSmoke({ page, waitFor, check });
  await runDesignAuthoredFrameSmoke({ page, waitFor, check });
  await runDesignLoadingEditsSmoke({ page, waitFor, check });
  await runDesignFrameRecoverySmoke({ page, check });
  await runDesignInlineToolsSmoke({ page, waitFor, check });
  await runDesignCameraSmoke({ page, waitFor, check });
  await runDesignPreviewSmoke({ page, check });
  await runDesignInteractionIntegritySmoke({ page, check });
  await runDesignPanelIntegritySmoke({ page, check });
  await runDesignCanvasRefinementsSmoke({ page, check });
  await runDesignMotionRefinementsSmoke({ page, check });
  await runDesignStyleRefinementsSmoke({ page, check });
  await runDesignPagesSmoke({ page, check });
  await runDesignWorkspaceCanvasSmoke({ page, waitFor, check });
}

/** Retained from the retired cloud Design directory smoke: the Local Design
 * menu takes Escape at its first focus and releases the native overlay. */
/** The Layers drawer starts closed: one header row naming where the selection
 * sits, with no tree rendered behind it. Leaves the drawer open. */
export async function checkLayersDrawerDefault({ page, check }) {
  const fold = page.locator("[data-design-layers-fold]");
  const tree = page.locator('[data-design-sidebar-panel] [role="tree"]');
  await fold.waitFor({ state: "visible", timeout: 15_000 });
  check(
    "the Layers drawer starts closed as a header button without a rendered tree",
    (await fold.getAttribute("aria-expanded")) === "false" &&
      (await fold.getAttribute("aria-controls")) === null &&
      (await tree.count()) === 0 &&
      (await page.locator("[data-design-layer-id]").count()) === 0 &&
      // The 40px header and the slot's 1px top rule.
      (await page.locator("[data-design-layers-slot]").boundingBox()).height <= 41,
  );
  await fold.click();
  await tree.waitFor({ state: "visible" });
  const controls = await fold.getAttribute("aria-controls");
  check(
    "the drawer header opens the tree it controls",
    (await fold.getAttribute("aria-expanded")) === "true" &&
      !!controls &&
      (await page.locator(`[id="${controls}"] [role="tree"]`).count()) === 1,
  );
  await page.locator('[data-design-layer-id="home-heading"]').click();
  await fold.click();
  await tree.waitFor({ state: "detached" });
  const path = (await page.locator("[data-design-layers-path]").textContent())?.trim();
  check(
    "closed, the drawer names where the selection sits",
    !!path && path.endsWith("Make the next move unmistakable.") && path.includes("›"),
    path,
  );
  await fold.click();
  await tree.waitFor({ state: "visible" });
  // The drawer's state belongs to the workspace's saved view.
  check(
    "the drawer's open state is saved with the workspace view",
    await page.evaluate(async () => {
      const { useDesignWorkspaceUiStore } = await import(
        "/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-ui.ts"
      );
      return (
        useDesignWorkspaceUiStore.getState().byWorkspace?.ws_design_harness
          ?.layersDrawerOpen === true
      );
    }),
  );
}

export async function checkLocalDesignMenuFirstFocusEscape({ page, check, directoryHeader }) {
  await page.evaluate(() => {
    window.__designMenuProbe = { overlayActive: false, escapeSent: false };
    document.addEventListener("zeros-native-surface-overlay-intent", (event) => {
      window.__designMenuProbe.overlayActive = event.detail.active;
    });
    const onFocus = (event) => {
      if (event.target.getAttribute?.("role") !== "menu") return;
      document.removeEventListener("focusin", onFocus, true);
      window.__designMenuProbe.overlayAtFirstFocus = window.__designMenuProbe.overlayActive;
      event.target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      window.__designMenuProbe.escapeSent = true;
    };
    document.addEventListener("focusin", onFocus, true);
  });
  const trigger = directoryHeader.getByRole("button", { name: "Choose Design directory" });
  await trigger.click();
  await expect.poll(() => page.evaluate(() => window.__designMenuProbe.escapeSent)).toBe(true);
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByRole("menu", { includeHidden: true })).toHaveCount(0);
  // Escape returns focus to the trigger, whose own tooltip is a separate
  // overlay. Leave it before checking that the menu released its intent.
  await page.evaluate(() => document.activeElement?.blur?.());
  await page.mouse.move(1, 1);
  await expect.poll(() => page.evaluate(() => window.__designMenuProbe.overlayActive)).toBe(false);
  check(
    "the Local Design menu handles first-focus Escape and releases native overlays",
    (await page.evaluate(() => window.__designMenuProbe.overlayAtFirstFocus)) === true,
  );
}

export async function runDesignWorkspaceCanvasSmoke({ page, waitFor, check }) {
  await runDesignCatalogThemesSmoke({ page, check });
  // The harness uses a sandboxed runtime and production Radix primitives;
  // bridge-backed writes are covered by the engine suites.
  await page.setViewportSize({ width: 1440, height: 900 });
  // A saved view without the drawer flag (every view saved before it
  // existed) opens with the drawer closed. The flag is dropped before the
  // next document's scripts run, once: the outgoing page may still save its
  // views while it unloads.
  await page.addInitScript(() => {
    // Frames (sandboxed design documents) have no storage of their own.
    if (window !== window.top) return;
    try {
      if (sessionStorage.getItem("zeros-smoke-drawer-default")) return;
      sessionStorage.setItem("zeros-smoke-drawer-default", "1");
      const key = "zeros:design-workspace-ui-v1";
      const views = JSON.parse(localStorage.getItem(key) ?? "{}");
      for (const view of Object.values(views)) delete view.layersDrawerOpen;
      localStorage.setItem(key, JSON.stringify(views));
    } catch {
      // Storage unavailable: the drawer check below reports it.
    }
  });
  await page.goto(
    `${new URL(page.url()).origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html`,
    { waitUntil: "networkidle" },
  );
  await checkLayersDrawerDefault({ page, check });

  const selectAuthoredFrameRoot = async () => {
    await page.evaluate(async () => {
      const { selectDesignNode } =
        await import("/apps/desktop/src/renderer/features/design-workspace/state/design-selection.ts");
      const { designWorkspaceSnapshotCache } =
        await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-cache.ts");
      const workspaceId = "ws_design_harness";
      const snapshot =
        designWorkspaceSnapshotCache.getSnapshot(workspaceId).data;
      const frame = snapshot.frames.find((item) => item.file === "home.html");
      await selectDesignNode({
        workspaceId,
        folder: snapshot.lint.workspacePath,
        frame,
        nodeId: "home-main",
      });
    });
  };
  const layersPanel = page.locator("[data-design-sidebar-panel]");
  const floatingPanel = page.getByRole("complementary", {
    name: "Layers and Inspector",
  });
  const layersSlot = page.locator("[data-design-layers-slot]");
  const directoryHeader = page.getByRole("group", { name: "Design directory" });
  const designDirectoryName = directoryHeader.locator("[data-design-directory-name]");
  await layersPanel.waitFor({ state: "visible", timeout: 10_000 });
  await floatingPanel.waitFor({ state: "visible", timeout: 10_000 });
  await directoryHeader.waitFor({ state: "visible", timeout: 10_000 });
  const initialLayersBox = await layersPanel.boundingBox();
  const initialLayersSlotBox = await layersSlot.boundingBox();
  const initialPanelBox = await floatingPanel.boundingBox();
  const initialStylePanelBox = await page
    .locator("[data-design-inspector]")
    .boundingBox();
  const directoryHeaderBox = await directoryHeader.boundingBox();
  const designDirectoryNameBox = await designDirectoryName.boundingBox();
  const initialCanvasBox = await page.locator("[data-design-canvas-area]").boundingBox();
  check(
    "the open Layers drawer sits at the foot of the floating panel at its default height",
    !!initialLayersSlotBox && !!initialPanelBox &&
      Math.abs(initialLayersSlotBox.height - 240) < 1 &&
      Math.abs(
        initialLayersSlotBox.y + initialLayersSlotBox.height -
          (initialPanelBox.y + initialPanelBox.height),
      ) < 1 &&
      initialPanelBox.height > 800,
  );
  check(
    "Style and Layers share the default 280px floating panel",
    !!initialStylePanelBox && !!initialLayersBox && !!initialPanelBox &&
      Math.abs(initialPanelBox.width - 280) < 0.5 &&
      Math.abs(initialStylePanelBox.width - initialLayersBox.width) < 0.5 &&
      Math.abs(initialStylePanelBox.width - initialPanelBox.width) < 0.5,
  );
  check(
    "Design directory name lives in the full-width toolbar above the canvas",
    !!directoryHeaderBox && !!designDirectoryNameBox && !!initialCanvasBox &&
      directoryHeaderBox.x === initialCanvasBox.x && directoryHeaderBox.y === 0 &&
      directoryHeaderBox.width === initialCanvasBox.width &&
      directoryHeaderBox.y + directoryHeaderBox.height === initialCanvasBox.y &&
      ((await designDirectoryName.textContent())?.trim().length ?? 0) > 0 &&
      (await directoryHeader.getByRole("button", { name: "Choose Design directory" }).count()) === 1 &&
      (await page.locator("[data-workspace-mode-toggle]").count()) === 0,
  );
  await checkLocalDesignMenuFirstFocusEscape({ page, check, directoryHeader });
  check(
    "design inspector omits the code-column collapse control",
    (await page.getByRole("button", { name: "Hide design panel" }).count()) ===
      0 &&
      (await page
        .getByRole("button", { name: "Show design panel" })
        .count()) === 0,
  );

  check(
    "the Layers panel carries no search field or layer tally",
    (await page.getByLabel("Search layers").count()) === 0 &&
      (await layersPanel.getByLabel(/^\d+ layers$/).count()) === 0,
  );

  const layersViewport = layersPanel.locator(
    "[data-radix-scroll-area-viewport]",
  );
  check(
    "long Layers trees own vertical scrolling",
    await layersViewport.evaluate(
      (element) => element.scrollHeight > element.clientHeight,
    ),
  );
  await layersViewport.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  check(
    "Layers viewport can reach its final rows",
    await layersViewport.evaluate((element) => element.scrollTop > 0),
  );
  await layersViewport.evaluate((element) => {
    element.scrollTop = 0;
  });

  // Depth reads from the row's content, never from its fill: every row spans the
  // panel so a selection and the rows it owns can share one continuous block.
  const readLayerRow = (oid) =>
    layersPanel.evaluate((panel, target) => {
      const row =
        panel.querySelector(`[data-design-frame-row="${target}"]`) ??
        panel.querySelector(
          `[data-design-layer-row="${target}"] [data-design-layer-id]`,
        );
      if (!row) return null;
      const icons = row.querySelectorAll("svg");
      const icon = icons[icons.length - 1];
      const box = row.getBoundingClientRect();
      const style = getComputedStyle(row);
      return {
        left: box.left,
        width: box.width,
        iconLeft: icon ? icon.getBoundingClientRect().left : null,
        iconWidths: [...icons].map((svg) => svg.getBoundingClientRect().width),
        discloses: row.querySelector("[data-layer-disclosure]") !== null,
        radius: [
          style.borderTopLeftRadius,
          style.borderTopRightRadius,
          style.borderBottomRightRadius,
          style.borderBottomLeftRadius,
        ].map((value) => Number.parseFloat(value)),
        transition: style.transitionProperty,
      };
    }, oid);
  const frameRowMetrics = await readLayerRow("home.html");
  const parentRowMetrics = await readLayerRow("home-hero");
  const headingRowMetrics = await readLayerRow("home-heading");
  const layerNames = await layersPanel.evaluate((panel) => {
    const name = (selector) =>
      panel.querySelector(selector)?.textContent?.trim() ?? null;
    return {
      frame: name('[data-design-frame-row="home.html"]'),
      body: name('[data-design-layer-id="home-body"]'),
      main: name('[data-design-layer-id="home-main"]'),
      heading: name('[data-design-layer-id="home-heading"]'),
    };
  });
  check(
    "Layers shows frame titles and readable element names without document plumbing",
    layerNames.frame === "Launch home" &&
      layerNames.body === null &&
      layerNames.main === null &&
      layerNames.heading === "Make the next move unmistakable.",
    JSON.stringify(layerNames),
  );
  const homeLayoutIcons = await layersPanel.evaluate((panel) => {
    const icon = (selector) =>
      panel
        .querySelector(selector)
        ?.querySelector("[data-design-layout-icon]")
        ?.getAttribute("data-design-layout-icon") ?? null;
    return {
      frame: icon('[data-design-frame-row="home.html"]'),
      body: icon('[data-design-layer-id="home-body"]'),
      main: icon('[data-design-layer-id="home-main"]'),
      nav: icon('[data-design-layer-id="home-nav"]'),
    };
  });
  check(
    "Frame icons describe block, vertical flex, and horizontal flex layouts",
    homeLayoutIcons.frame === "flex-vertical" &&
      homeLayoutIcons.body === null &&
      homeLayoutIcons.main === null &&
      homeLayoutIcons.nav === "flex-horizontal",
    JSON.stringify(homeLayoutIcons),
  );
  check(
    "Layers type icons are 14px beside 12px disclosure chevrons",
    [frameRowMetrics, parentRowMetrics, headingRowMetrics].every(
      (row) =>
        row?.iconWidths.length > 0 &&
        row.iconWidths.at(-1) === 14 &&
        row.iconWidths.slice(0, -1).every((width) => width === 12),
    ),
  );
  check(
    "layer rows indent their content one step per depth below the frame row",
    !!frameRowMetrics &&
      !!parentRowMetrics &&
      !!headingRowMetrics &&
      parentRowMetrics.iconLeft - frameRowMetrics.iconLeft === 16 &&
      headingRowMetrics.iconLeft - parentRowMetrics.iconLeft === 16,
  );
  check(
    "every Layers row fills the panel width so a block can stay continuous",
    !!frameRowMetrics &&
      !!parentRowMetrics &&
      !!headingRowMetrics &&
      parentRowMetrics.left === frameRowMetrics.left &&
      headingRowMetrics.left === frameRowMetrics.left &&
      parentRowMetrics.width === frameRowMetrics.width &&
      headingRowMetrics.width === frameRowMetrics.width,
  );
  const heroRowMetrics = await readLayerRow("home-hero");
  check(
    "childless layers reserve the disclosure column instead of a chevron",
    !!headingRowMetrics &&
      !!heroRowMetrics &&
      !headingRowMetrics.discloses &&
      heroRowMetrics.discloses &&
      headingRowMetrics.iconLeft - heroRowMetrics.iconLeft === 16,
  );
  check(
    "Layers rows repaint their fill without a transition",
    frameRowMetrics?.transition === "none" &&
      headingRowMetrics?.transition === "none",
  );

  const dormantLayerRow = layersPanel
    .locator('[data-design-layer-id]:not([aria-selected="true"])')
    .first();
  const selectedLayerRow = layersPanel
    .locator('[data-design-layer-id][aria-selected="true"]')
    .first();
  const dormantLayerVisual =
    (await dormantLayerRow.count()) > 0
      ? await dormantLayerRow.evaluate((element) => {
          const style = getComputedStyle(element);
          return {
            background: style.backgroundColor,
            borderWidth: style.borderWidth,
          };
        })
      : null;
  const selectedLayerVisual =
    (await selectedLayerRow.count()) > 0
      ? await selectedLayerRow.evaluate((element) => {
          const style = getComputedStyle(element);
          return {
            background: style.backgroundColor,
            borderWidth: style.borderWidth,
          };
        })
      : null;
  check(
    "dormant Layers rows stay transparent and borderless",
    dormantLayerVisual?.background === "rgba(0, 0, 0, 0)" &&
      dormantLayerVisual.borderWidth === "0px",
  );
  check(
    "selected Layers rows use fill instead of a border",
    !!selectedLayerVisual &&
      selectedLayerVisual.background !== "rgba(0, 0, 0, 0)" &&
      selectedLayerVisual.borderWidth === "0px",
  );

  // Selecting the frame owns every row it contains, so the fills must close as
  // one rounded container: rounded at the run's first and last row, square in
  // between, and never interrupted by a gap.
  const homeFrameRow = layersPanel.locator(
    '[data-design-frame-row="home.html"]',
  );
  const frameDisclosure = homeFrameRow.locator("[data-layer-disclosure]");
  const homeLayerRows = layersPanel.locator(
    '[data-design-panel-row^="layer:home.html:"]',
  );
  const readOwnedBlock = () =>
    layersPanel.evaluate((panel) => {
      const rows = [
        panel.querySelector('[data-design-panel-row="frame:home.html"]'),
        ...panel.querySelectorAll(
          '[data-design-panel-row^="layer:home.html:"]',
        ),
      ].filter(Boolean);
      if (rows.length < 3) return null;
      const filled = rows.filter(
        (row) => getComputedStyle(row).backgroundColor !== "rgba(0, 0, 0, 0)",
      );
      const corner = (row, side) =>
        Number.parseFloat(getComputedStyle(row)[side]);
      const gaps = rows
        .slice(1)
        .map(
          (row, index) =>
            row.getBoundingClientRect().top -
            rows[index].getBoundingClientRect().bottom,
        );
      return {
        rows: rows.length,
        filled: filled.length,
        firstFilled: filled[0] === rows[0],
        lastFilled: filled.at(-1) === rows.at(-1),
        topRadius: corner(rows[0], "borderTopLeftRadius"),
        topBottomRadius: corner(rows[0], "borderBottomLeftRadius"),
        middleRadius: corner(rows[1], "borderTopLeftRadius"),
        lastRadius: corner(rows.at(-1), "borderBottomLeftRadius"),
        maxGap: gaps.length > 0 ? Math.max(...gaps) : 0,
      };
    });
  await homeFrameRow.click();
  await waitFor(async () => {
    const block = await readOwnedBlock();
    return !!block && block.filled === block.rows;
  }, "design-frame-owned-block");
  const ownedBlock = await readOwnedBlock();
  check(
    "a selected frame paints its owned rows as one rounded block",
    !!ownedBlock &&
      ownedBlock.filled === ownedBlock.rows &&
      ownedBlock.firstFilled &&
      ownedBlock.lastFilled &&
      ownedBlock.topRadius > 0 &&
      ownedBlock.topBottomRadius === 0 &&
      ownedBlock.middleRadius === 0 &&
      ownedBlock.lastRadius > 0 &&
      ownedBlock.maxGap === 0,
    JSON.stringify(ownedBlock),
  );

  // The top frame row folds its whole tree, and reopening restores it.
  await frameDisclosure.click();
  check(
    "the frame row collapses the entire frame",
    await waitFor(
      async () =>
        (await homeLayerRows.count()) === 0 &&
        (await homeFrameRow.getAttribute("aria-expanded")) === "false",
      "design-frame-tree-folded",
    ),
  );
  await frameDisclosure.click();
  check(
    "reopening the frame row restores its tree",
    await waitFor(
      async () =>
        (await layersPanel
          .locator('[data-design-layer-row="home-hero"]')
          .count()) === 1,
      "design-frame-tree-unfolded",
    ),
  );

  // Every frame owns its own fold: opening a second one keeps the first open,
  // and selecting either of them changes nothing about what is expanded.
  const pricingFrameRow = layersPanel.locator(
    '[data-design-frame-row="pricing.html"]',
  );
  const pricingLayerRows = layersPanel.locator(
    '[data-design-panel-row^="layer:pricing.html:"]',
  );
  const navDisclosure = layersPanel.locator(
    '[data-design-layer-row="home-nav"] [data-layer-disclosure]',
  );
  await navDisclosure.click();
  await waitFor(
    async () =>
      (await layersPanel
        .locator('[data-design-layer-row="home-mark"]')
        .count()) === 1,
    "design-layer-nav-expanded",
  );
  await pricingFrameRow.locator("[data-layer-disclosure]").click();
  check(
    "two frames stay open at the same time",
    await waitFor(
      async () =>
        (await pricingLayerRows.count()) > 0 &&
        (await homeLayerRows.count()) > 0 &&
        (await homeFrameRow.getAttribute("aria-expanded")) === "true" &&
        (await pricingFrameRow.getAttribute("aria-expanded")) === "true",
      "design-two-frames-open",
    ),
  );
  await layersPanel
    .locator('[data-design-layer-id="pricing-plans"]')
    .waitFor({ state: "visible", timeout: 10_000 });
  const pricingLayoutIcons = await layersPanel.evaluate((panel) => {
    const icon = (selector) =>
      panel
        .querySelector(selector)
        ?.querySelector("[data-design-layout-icon]")
        ?.getAttribute("data-design-layout-icon") ?? null;
    return {
      frame: icon('[data-design-frame-row="pricing.html"]'),
      body: icon('[data-design-layer-id="pricing-body"]'),
      main: icon('[data-design-layer-id="pricing-main"]'),
      plans: icon('[data-design-layer-id="pricing-plans"]'),
    };
  });
  check(
    "Frame icons use the grid icon for grid layout",
    pricingLayoutIcons.frame === "flex-vertical" &&
      pricingLayoutIcons.body === null &&
      pricingLayoutIcons.main === null &&
      pricingLayoutIcons.plans === "grid",
    JSON.stringify(pricingLayoutIcons),
  );
  await pricingFrameRow.click();
  check(
    "selecting another frame never folds the frame already open",
    await waitFor(
      async () =>
        (await pricingFrameRow.getAttribute("aria-selected")) === "true" &&
        (await homeFrameRow.getAttribute("aria-expanded")) === "true" &&
        (await layersPanel
          .locator('[data-design-layer-row="home-mark"]')
          .count()) === 1,
      "design-frame-switch-keeps-expansion",
    ),
  );

  // One click closes the whole workspace, and the control is only inert once
  // nothing anywhere is open.
  const collapseAllLayers = layersPanel.getByRole("button", {
    name: "Collapse all layers",
  });
  check(
    "Collapse all stays available while any frame is open",
    !(await collapseAllLayers.isDisabled()),
  );
  await collapseAllLayers.click();
  check(
    "Collapse all closes every frame in the workspace",
    await waitFor(
      async () =>
        (await layersPanel.locator("[data-design-layer-id]").count()) === 0 &&
        (await homeFrameRow.getAttribute("aria-expanded")) === "false" &&
        (await pricingFrameRow.getAttribute("aria-expanded")) === "false" &&
        (await collapseAllLayers.isDisabled()),
      "design-collapse-all-layers",
    ),
  );

  // Reopen the path the rest of this suite works in: a frame the user closed
  // stays closed until they open it, so nothing reopens it behind their back.
  for (const target of ["home.html", "home-hero"]) {
    const disclosure = layersPanel.locator(
      target.endsWith(".html")
        ? `[data-design-frame-row="${target}"] [data-layer-disclosure]`
        : `[data-design-layer-row="${target}"] [data-layer-disclosure]`,
    );
    await disclosure.click();
    await page.waitForTimeout(60);
  }
  await layersPanel.locator('[data-design-layer-id="home-heading"]').click();
  await waitFor(
    async () =>
      (await layersPanel
        .locator('[data-design-layer-id="home-heading"][aria-selected="true"]')
        .count()) === 1,
    "design-layer-selection-restored",
  );

  const designSplitter = page.getByRole("separator", {
    name: "Resize Layers panel",
  });
  await designSplitter.focus();
  // The drawer's top edge: ArrowUp raises it.
  await page.keyboard.press("ArrowUp");
  const keyboardLayersBox = await layersSlot.boundingBox();
  check(
    "keyboard splitter resizes Layers height",
    !!initialLayersSlotBox && !!keyboardLayersBox &&
      Math.abs(keyboardLayersBox.height - initialLayersSlotBox.height - 8) < 1,
  );

  await page.setViewportSize({ width: 700, height: 700 });
  const compactPanelBox = await floatingPanel.boundingBox();
  const compactCanvasBox = await page
    .locator("[data-design-canvas-viewport]")
    .boundingBox();
  check(
    "compact Design keeps the canvas below the toolbar and the panel floating 8px inside it",
    !!compactPanelBox && !!compactCanvasBox &&
      compactCanvasBox.width === 700 && compactCanvasBox.height === 660 &&
      compactCanvasBox.y === 40 &&
      compactPanelBox.width === 280 && compactPanelBox.x === 412 &&
      compactPanelBox.y === 48 && compactPanelBox.height === 644,
    JSON.stringify({ canvas: compactCanvasBox, panel: compactPanelBox }),
  );
  await page.setViewportSize({ width: 1440, height: 900 });

  const styleSplitter = page.getByRole("separator", {
    name: "Resize properties panel",
  });
  const stylePanelBeforeKeyboard = await page
    .locator("[data-design-inspector]")
    .boundingBox();
  await styleSplitter.focus();
  await page.keyboard.press("ArrowLeft");
  const stylePanelAfterKeyboard = await page
    .locator("[data-design-inspector]")
    .boundingBox();
  check(
    "keyboard splitter resizes the Style panel",
    !!stylePanelBeforeKeyboard &&
      !!stylePanelAfterKeyboard &&
      stylePanelAfterKeyboard.width > stylePanelBeforeKeyboard.width,
  );
  await page.keyboard.press("ArrowRight");

  const designCanvas = page.getByRole("region", {
    name: "Design workspace",
    exact: true,
  });
  await designCanvas.waitFor({ state: "visible", timeout: 10_000 });
  const homeFrame = page.locator('[data-design-frame="home.html"]');
  await homeFrame.waitFor({ state: "visible", timeout: 10_000 });
  const homeRuntime = homeFrame.locator("iframe").contentFrame();
  const runtimeElementBox = (element) => designFrameElementBox(
    homeFrame.locator('iframe[data-design-document-buffer="displayed"][data-design-document-ready]'),
    element,
  );
  const canvasViewport = page.getByLabel("Design canvas");
  const zoomCanvasWorld = page.locator("[data-design-canvas-world]");
  const readCanvasTransform = () =>
    zoomCanvasWorld.evaluate((world) => {
      const matrix = new DOMMatrix(getComputedStyle(world).transform);
      return { zoom: matrix.a, panX: matrix.e, panY: matrix.f };
    });
  // Returns the canvas-relative anchor exactly as the app observed it. The
  // WheelEvent constructor coerces MouseEventInit clientX/clientY through
  // WebIDL long — integers — so the handler zooms around the truncated
  // coordinate; a fractional expected anchor would accumulate an offset that
  // the focal checks amplify by the total zoom ratio.
  const dispatchZoomBurst = async (modifier) => {
    return await canvasViewport.evaluate(
      (canvas, input) => {
        const bounds = canvas.getBoundingClientRect();
        let anchor = null;
        for (let index = 0; index < input.count; index += 1) {
          const event = new WheelEvent("wheel", {
            bubbles: true,
            cancelable: true,
            clientX: bounds.left + bounds.width * input.anchorX,
            clientY: bounds.top + bounds.height * input.anchorY,
            deltaY: input.deltaY,
            deltaMode: WheelEvent.DOM_DELTA_PIXEL,
            ctrlKey: input.modifier === "ctrl",
            metaKey: input.modifier === "meta",
          });
          anchor ??= {
            x: event.clientX - bounds.left,
            y: event.clientY - bounds.top,
          };
          canvas.dispatchEvent(event);
        }
        return anchor;
      },
      {
        modifier,
        count: 8,
        deltaY: -12,
        anchorX: 0.62,
        anchorY: 0.41,
      },
    );
  };
  const stylePanelHeader = page.locator("[data-design-style-panel-header]");
  const styleZoomButton = page.locator("[data-design-directory-header]").getByRole("button", {
    name: /^Canvas zoom \d+%$/,
  });
  const fitAllFrames = async () => {
    await canvasViewport.focus();
    await page.keyboard.press("Shift+1");
  };
  await fitAllFrames();
  const readCameraChrome = () =>
    zoomCanvasWorld.evaluate((world) => {
      const matrix = new DOMMatrix(getComputedStyle(world).transform);
      const frame = world.querySelector('[data-design-frame="home.html"]');
      if (!frame) throw new Error("The zoomed frame is missing.");
      const label = frame.querySelector("[data-design-frame-label]");
      const handle = world.querySelector(
        '[data-design-frame="home.html"] .zd-design-selection-handle',
      );
      const spacingRoot = world.querySelector(
        "[data-design-inline-spacing-root]",
      );
      const labelBounds = label?.getBoundingClientRect();
      const handleBounds = handle?.getBoundingClientRect();
      return {
        zoom: matrix.a,
        cssZoom: Number(
          getComputedStyle(frame).getPropertyValue("--design-canvas-zoom"),
        ),
        inverseZoom: Number(
          getComputedStyle(frame).getPropertyValue(
            "--design-canvas-inverse-zoom",
          ),
        ),
        gesture: world.hasAttribute("data-design-camera-gesture"),
        label: labelBounds
          ? {
              width: labelBounds.width,
              height: labelBounds.height,
              fontSize: Number.parseFloat(getComputedStyle(label).fontSize),
            }
          : null,
        handle: handleBounds
          ? { width: handleBounds.width, height: handleBounds.height }
          : null,
        spacingVisibility: spacingRoot
          ? getComputedStyle(spacingRoot).visibility
          : null,
      };
    });
  const chromeBeforePinch = await readCameraChrome();
  await canvasViewport.evaluate((canvas) => {
    const bounds = canvas.getBoundingClientRect();
    canvas.dispatchEvent(
      new WheelEvent("wheel", {
        bubbles: true,
        cancelable: true,
        clientX: bounds.left + bounds.width * 0.5,
        clientY: bounds.top + bounds.height * 0.5,
        deltaY: -120,
        deltaMode: WheelEvent.DOM_DELTA_PIXEL,
        ctrlKey: true,
      }),
    );
  });
  const chromeDuringPinch = await readCameraChrome();
  check(
    "unsettled pinch synchronizes camera CSS and keeps canvas chrome screen-stable",
    chromeDuringPinch.gesture &&
      Math.abs(chromeDuringPinch.cssZoom - chromeDuringPinch.zoom) < 0.0001 &&
      Math.abs(chromeDuringPinch.inverseZoom * chromeDuringPinch.zoom - 1) <
        0.0001 &&
      !!chromeBeforePinch.label &&
      !!chromeDuringPinch.label &&
      Math.abs(
        chromeDuringPinch.label.height - chromeBeforePinch.label.height,
      ) < 0.25 &&
      Math.abs(
        chromeDuringPinch.label.fontSize - chromeBeforePinch.label.fontSize,
      ) < 0.01 &&
      (!chromeBeforePinch.handle ||
        (!!chromeDuringPinch.handle &&
          Math.abs(
            chromeDuringPinch.handle.width - chromeBeforePinch.handle.width,
          ) < 0.25 &&
          Math.abs(
            chromeDuringPinch.handle.height - chromeBeforePinch.handle.height,
          ) < 0.25)) &&
      chromeDuringPinch.spacingVisibility !== "visible",
    JSON.stringify({ chromeBeforePinch, chromeDuringPinch }),
  );
  await page.waitForTimeout(120);
  await fitAllFrames();
  await canvasViewport.evaluate((canvas) => {
    const frame = canvas.querySelector('[data-design-frame="home.html"]');
    const bounds =
      frame?.getBoundingClientRect() ?? canvas.getBoundingClientRect();
    for (let index = 0; index < 2; index += 1) {
      canvas.dispatchEvent(
        new WheelEvent("wheel", {
          bubbles: true,
          cancelable: true,
          clientX: bounds.left + bounds.width / 2,
          clientY: bounds.top + bounds.height / 2,
          deltaY: 2_000,
          deltaMode: WheelEvent.DOM_DELTA_PIXEL,
          metaKey: true,
        }),
      );
    }
  });
  await waitFor(async () => {
    const current = await readCanvasTransform();
    return current.zoom <= 0.011;
  }, "design-frame-name-minimum-zoom");
  const zoomedOutFrameName = await homeFrame.evaluate((frame) => {
    const label = frame.querySelector("[data-design-frame-label]");
    const name = frame.querySelector("[data-design-frame-name]");
    const frameBounds = frame.getBoundingClientRect();
    const labelBounds = label?.getBoundingClientRect();
    return {
      text: label?.textContent?.trim() ?? "",
      hasIcon: Boolean(label?.querySelector("svg")),
      hasDimensions: Boolean(label?.querySelector("[data-design-frame-size]")),
      frameWidth: frameBounds.width,
      labelWidth: labelBounds?.width ?? 0,
      truncated: Boolean(name && name.scrollWidth > name.clientWidth),
    };
  });
  check(
    "zoomed-out frame labels are plain names clipped to projected frame width",
    zoomedOutFrameName.text.length > 0 &&
      !zoomedOutFrameName.hasIcon &&
      !zoomedOutFrameName.hasDimensions &&
      zoomedOutFrameName.labelWidth <= zoomedOutFrameName.frameWidth + 0.5 &&
      zoomedOutFrameName.truncated,
    JSON.stringify(zoomedOutFrameName),
  );
  await fitAllFrames();
  const zoomBeforePinch = await readCanvasTransform();
  const zoomAnchor = await dispatchZoomBurst("ctrl");
  // Chromium encodes pinch as ctrl+wheel with deltaY ≈ -100·ln(scale); the
  // canvas must invert that mapping so content tracks the fingers 1:1.
  const expectedBurstZoom = zoomBeforePinch.zoom * Math.exp(8 * 12 * 0.01);
  const pinchBurstAccumulated = await waitFor(async () => {
    const current = await readCanvasTransform();
    return Math.abs(current.zoom - expectedBurstZoom) < 0.002;
  }, "design-pinch-zoom-accumulation");
  const zoomAfterPinch = await readCanvasTransform();
  const worldBeforePinch = {
    x: (zoomAnchor.x - zoomBeforePinch.panX) / zoomBeforePinch.zoom,
    y: (zoomAnchor.y - zoomBeforePinch.panY) / zoomBeforePinch.zoom,
  };
  const worldAfterPinch = {
    x: (zoomAnchor.x - zoomAfterPinch.panX) / zoomAfterPinch.zoom,
    y: (zoomAnchor.y - zoomAfterPinch.panY) / zoomAfterPinch.zoom,
  };
  const anchoredScreenAfterPinch = {
    x: worldBeforePinch.x * zoomAfterPinch.zoom + zoomAfterPinch.panX,
    y: worldBeforePinch.y * zoomAfterPinch.zoom + zoomAfterPinch.panY,
  };
  check(
    "rapid trackpad pinch deltas accumulate smoothly at the gesture focal point",
    pinchBurstAccumulated &&
      Math.abs(anchoredScreenAfterPinch.x - zoomAnchor.x) < 0.25 &&
      Math.abs(anchoredScreenAfterPinch.y - zoomAnchor.y) < 0.25,
    JSON.stringify({
      zoomBeforePinch,
      zoomAfterPinch,
      worldBeforePinch,
      worldAfterPinch,
      anchoredScreenAfterPinch,
      zoomAnchor,
    }),
  );
  await waitFor(
    async () =>
      (await styleZoomButton.textContent()) ===
      `${Math.round(expectedBurstZoom * 100)}%`,
    "design-pinch-zoom-store-settle",
  );
  await fitAllFrames();
  await waitFor(async () => {
    const current = await readCanvasTransform();
    return Math.abs(current.zoom - zoomBeforePinch.zoom) < 0.0001;
  }, "design-pinch-zoom-fit-reset");
  const zoomBeforeCommandScroll = await readCanvasTransform();
  await dispatchZoomBurst("meta");
  const expectedCommandZoom =
    zoomBeforeCommandScroll.zoom * Math.exp(8 * 12 * 0.002);
  check(
    "Cmd-scroll keeps its flat trackpad curve while pinch runs 5x per delta unit",
    (await waitFor(async () => {
      const current = await readCanvasTransform();
      return Math.abs(current.zoom - expectedCommandZoom) < 0.002;
    }, "design-command-scroll-zoom-parity")) &&
      Math.abs(
        Math.log(expectedBurstZoom / zoomBeforePinch.zoom) /
          Math.log(expectedCommandZoom / zoomBeforeCommandScroll.zoom) -
          5,
      ) < 0.0001,
  );
  await waitFor(
    async () =>
      (await styleZoomButton.textContent()) ===
      `${Math.round(expectedCommandZoom * 100)}%`,
    "design-command-scroll-store-settle",
  );
  await fitAllFrames();
  await waitFor(async () => {
    const current = await readCanvasTransform();
    return Math.abs(current.zoom - zoomBeforePinch.zoom) < 0.0001;
  }, "design-command-scroll-fit-reset");
  await dispatchZoomBurst("ctrl");
  await fitAllFrames();
  await page.waitForTimeout(120);
  const zoomAfterImmediateFit = await readCanvasTransform();
  check(
    "Fit shortcut overrides an in-flight pinch without a delayed zoom snap-back",
    Math.abs(zoomAfterImmediateFit.zoom - zoomBeforePinch.zoom) < 0.0001,
    JSON.stringify({ zoomBeforePinch, zoomAfterImmediateFit }),
  );
  const highZoomFrameBounds = await homeFrame.boundingBox();
  if (!highZoomFrameBounds) throw new Error("Home frame has no zoom bounds");
  await canvasViewport.evaluate(
    (canvas, anchor) => {
      for (let index = 0; index < 2; index += 1) {
        canvas.dispatchEvent(
          new WheelEvent("wheel", {
            bubbles: true,
            cancelable: true,
            clientX: anchor.x,
            clientY: anchor.y,
            deltaY: -2_000,
            deltaMode: WheelEvent.DOM_DELTA_PIXEL,
            metaKey: true,
          }),
        );
      }
    },
    {
      x: highZoomFrameBounds.x + highZoomFrameBounds.width / 2,
      y: highZoomFrameBounds.y + highZoomFrameBounds.height / 2,
    },
  );
  await expect.poll(async () => (await readCanvasTransform()).zoom).toBe(8);
  const highResolutionTile = homeFrame.locator(
    "[data-design-high-resolution-tile][data-design-tile-current]",
  );
  const highResolutionTileReady = await waitFor(
    async () => (await highResolutionTile.count()) === 1,
    "design-high-resolution-viewport-tile",
    10_000,
  );
  const highResolutionMetrics = highResolutionTileReady
    ? await highResolutionTile.evaluate((image) => {
        const element = image;
        const bounds = element.getBoundingClientRect();
        return {
          naturalWidth: element.naturalWidth,
          naturalHeight: element.naturalHeight,
          displayWidth: bounds.width,
          displayHeight: bounds.height,
          scale: Number(element.dataset.designTileScale),
          sourceVersion: element.dataset.designTileSourceVersion,
          frameSourceVersion: element
            .closest("[data-design-frame]")
            ?.querySelector("iframe[data-design-source-version]")
            ?.getAttribute("data-design-source-version"),
        };
      })
    : null;
  check(
    "the 800 percent zoom cap publishes only the decoded current crop with oversampled pixels",
    !!highResolutionMetrics &&
      highResolutionMetrics.naturalWidth >=
        Math.floor(highResolutionMetrics.displayWidth * 1.8) &&
      highResolutionMetrics.naturalHeight >=
        Math.floor(highResolutionMetrics.displayHeight * 1.8) &&
      // Capture scale includes the 2x backing pixels as well as the camera.
      // It is a quotient of screen pixels and zoom, so a fractional pan can
      // leave it a rounding error away from 16.
      Math.abs(highResolutionMetrics.scale - 16) < 1e-6 &&
      highResolutionMetrics.sourceVersion ===
        highResolutionMetrics.frameSourceVersion,
    JSON.stringify(highResolutionMetrics),
  );
  check(
    "resolution tiling keeps the authoritative live frame mounted",
    (await homeFrame.locator("iframe").count()) === 1,
  );
  // One settled camera step invalidates the mounted tile's key while its
  // replacement rasterizes. The stale capture must keep painting — hiding it
  // flashed magnified iframe pixels on every zoom step.
  await canvasViewport.evaluate((canvas) => {
    const bounds = canvas.getBoundingClientRect();
    canvas.dispatchEvent(
      new WheelEvent("wheel", {
        bubbles: true,
        cancelable: true,
        clientX: bounds.left + bounds.width / 2,
        clientY: bounds.top + bounds.height / 2,
        deltaY: 40,
        deltaMode: WheelEvent.DOM_DELTA_PIXEL,
        metaKey: true,
      }),
    );
  });
  await page.waitForTimeout(140);
  const retainedTile = await homeFrame
    .locator("[data-design-high-resolution-tile]")
    .evaluateAll((tiles) =>
      tiles.map((tile) => ({
        visibility: getComputedStyle(tile).visibility,
        decodedPixels: tile.naturalWidth > 0 && tile.naturalHeight > 0,
      })),
    );
  check(
    "a camera step keeps the previous world-anchored tile painted while recapturing",
    retainedTile.length === 1 &&
      retainedTile[0].visibility === "visible" &&
      retainedTile[0].decodedPixels,
    JSON.stringify(retainedTile),
  );
  check(
    "the settled camera republishes a decoded current-crop tile",
    await waitFor(
      async () => (await highResolutionTile.count()) === 1,
      "design-high-resolution-tile-recapture",
      10_000,
    ),
  );
  await fitAllFrames();
  await waitFor(async () => {
    const current = await readCanvasTransform();
    return Math.abs(current.zoom - zoomBeforePinch.zoom) < 0.0001;
  }, "design-high-resolution-fit-reset");
  check(
    "normal zoom removes the optional high-resolution tile",
    await waitFor(
      async () => (await highResolutionTile.count()) === 0,
      "design-high-resolution-tile-release",
    ),
  );
  await homeFrame
    .locator(
      'iframe[data-design-document-buffer="displayed"][data-design-document-ready]',
    )
    .waitFor({ state: "visible", timeout: 10_000 });
  await page
    .locator('[data-design-element-overlay="home-heading"]')
    .waitFor({ state: "visible", timeout: 10_000 });
  const inspector = page.locator("[data-design-inspector]");
  const inspectorHeader = inspector.locator("[data-design-inspector-header]");
  // Transform draws nothing while unused and is added from Add property.
  // Adding it opens its editor, which closes again unless `keepOpen`.
  // Returns whether the section had to be added.
  const expandStyleSection = async (title, { keepOpen = false } = {}) => {
    const heading = inspector.getByRole("heading", { name: title, exact: true });
    if ((await heading.count()) > 0) return false;
    await addDesignSection(page, title);
    await heading.waitFor({ state: "visible" });
    if (title === "Transform") {
      const editor = page.getByLabel("Transform CSS value");
      await editor.waitFor({ state: "visible" });
      if (!keepOpen) {
        // The field's own Escape cancels its draft; the next closes the
        // editor. Press only while it is open, or Escape reaches the canvas.
        for (let attempt = 0; attempt < 3 && (await editor.isVisible()); attempt += 1) {
          await page.keyboard.press("Escape");
          await page.waitForTimeout(150);
        }
        await editor.waitFor({ state: "hidden" });
      }
    }
    return true;
  };
  const pageSelectionPoint = await designCanvasPoint(page, { empty: true });
  await page.mouse.click(pageSelectionPoint.x, pageSelectionPoint.y);
  await waitFor(
    async () => (await inspectorHeader.getAttribute("data-design-selection-type")) === "Page",
    "design-page-background-selection",
  );
  const pageBackgroundEditor = inspector.locator(
    "[data-design-canvas-background]",
  );
  const canvasSurface = await canvasViewport.evaluate((canvas) => {
    const style = getComputedStyle(canvas);
    const probe = document.createElement("span");
    probe.style.color = "var(--bg2)";
    canvas.appendChild(probe);
    const bg2 = getComputedStyle(probe).color;
    probe.remove();
    return {
      backgroundColor: style.backgroundColor,
      backgroundImage: style.backgroundImage,
      bg2,
    };
  });
  check(
    "empty selection exposes Page color and opacity on a solid --bg2 canvas",
    (await pageBackgroundEditor.isVisible()) &&
      (await pageBackgroundEditor
        .getByLabel("Canvas background opacity", { exact: true })
        .inputValue()) === "100" &&
      canvasSurface.backgroundImage === "none" &&
      canvasSurface.backgroundColor === canvasSurface.bg2,
    JSON.stringify(canvasSurface),
  );
  await pageBackgroundEditor
    .getByRole("button", { name: "Edit canvas background" })
    .click();
  check(
    "Page background uses the shared color picker with opacity",
    await page.getByLabel("Canvas background opacity value").isVisible(),
  );
  await page.keyboard.press("Escape");
  await layersPanel.locator('[data-design-layer-id="home-heading"]').click();
  await waitFor(
    async () => (await inspectorHeader.getAttribute("data-design-selection-type")) === "Text",
    "design-page-background-return-to-layer",
  );
  check(
    "the Design toolbar has one icon-free zoom menu and Style has no property search",
    (await stylePanelHeader.getByText("Design", { exact: true }).count()) ===
      1 &&
      (await styleZoomButton.locator("svg").count()) === 0 &&
      (await page.getByLabel("Find a style property").count()) === 0,
  );
  await styleZoomButton.click();
  const styleZoomMenu = page.getByRole("menu");
  const zoomMenuItems = ["Zoom in", "Zoom out", "Zoom to fit", "Zoom to selection", "Zoom to 50%", "Zoom to 100%", "Zoom to 200%"];
  const zoomPercentageField = styleZoomMenu.getByLabel("Zoom percentage");
  await waitFor(
    async () => (await zoomPercentageField.evaluate((field) => field === document.activeElement && field.selectionStart === 0 && field.selectionEnd === field.value.length).catch(() => false)),
    "design-zoom-menu-percentage-selected",
  );
  check(
    "the zoom menu has Figma's percentage field, zoom in/out, fit, selection and 50/100/200% steps",
    (await styleZoomMenu.getByRole("menuitem").count()) === zoomMenuItems.length &&
      (await Promise.all(zoomMenuItems.map((name) => styleZoomMenu.getByRole("menuitem", { name, exact: true }).count()))).every((count) => count === 1),
  );
  await page.keyboard.type("150");
  await page.keyboard.press("Enter");
  await waitFor(async () => (await styleZoomButton.innerText()).trim() === "150%", "design-zoom-menu-typed-percentage");
  check("typing a percentage and Enter zooms to it and closes the menu", (await styleZoomMenu.count()) === 0);
  await styleZoomButton.click();
  await styleZoomMenu.getByRole("menuitem", { name: "Zoom to 200%", exact: true }).click();
  await waitFor(async () => (await styleZoomButton.innerText()).trim() === "200%", "design-zoom-menu-200");
  for (const invalid of ["42oops", "4%2", "0", "-2"]) {
    await styleZoomButton.click();
    await zoomPercentageField.fill(invalid);
    await zoomPercentageField.press("Enter");
    await expect(styleZoomButton).toHaveText("200%");
    await expect(styleZoomMenu).toHaveCount(0);
  }
  const zoomLabel = async () => (await styleZoomButton.innerText()).trim();
  // Each menu fit must land where its shortcut lands, from the same start.
  const menuFitMatchesShortcut = async (item, shortcut) => {
    await styleZoomButton.click();
    await styleZoomMenu.getByRole("menuitem", { name: "Zoom to 200%", exact: true }).click();
    await waitFor(async () => (await zoomLabel()) === "200%", `design-zoom-${shortcut}-start`);
    await canvasViewport.focus();
    await page.keyboard.press(shortcut);
    await waitFor(async () => (await zoomLabel()) !== "200%", `design-zoom-${shortcut}`);
    const fromShortcut = await settledCanvasTransform();
    await styleZoomButton.click();
    await styleZoomMenu.getByRole("menuitem", { name: "Zoom to 200%", exact: true }).click();
    await waitFor(async () => (await zoomLabel()) === "200%", `design-zoom-${item}-start`);
    await styleZoomButton.click();
    await styleZoomMenu.getByRole("menuitem", { name: item, exact: true }).click();
    await waitFor(async () => (await zoomLabel()) !== "200%", `design-zoom-${item}`);
    const fromMenu = await settledCanvasTransform();
    const same =
      fromMenu !== null &&
      fromShortcut !== null &&
      Math.abs(fromMenu.zoom - fromShortcut.zoom) < 0.001 &&
      Math.abs(fromMenu.panX - fromShortcut.panX) <= 1 &&
      Math.abs(fromMenu.panY - fromShortcut.panY) <= 1;
    return [same, `${JSON.stringify(fromMenu)} vs ${JSON.stringify(fromShortcut)}`, fromMenu];
  };
  const settledCanvasTransform = async () => {
    let previous = null;
    const settled = await waitFor(async () => {
      const current = await readCanvasTransform();
      const settled = previous !== null && JSON.stringify(current) === JSON.stringify(previous);
      previous = current;
      return settled;
    }, "design-zoom-camera-settled");
    return settled ? previous : null;
  };
  const [selectionMatches, selectionDetail] = await menuFitMatchesShortcut("Zoom to selection", "Shift+2");
  check("Zoom to selection frames what Shift+2 frames", selectionMatches, selectionDetail);
  const [fitMatches, fitDetail] = await menuFitMatchesShortcut("Zoom to fit", "Shift+1");
  check("Zoom to fit frames what Shift+1 frames", fitMatches, fitDetail);
  const fitZoom = await zoomLabel();
  await canvasViewport.focus();
  await page.keyboard.press("Shift+0");
  await waitFor(async () => (await zoomLabel()) === "100%", "design-zoom-shift-0");
  check("Shift+0 still returns to 100%", true);
  await styleZoomButton.click();
  await waitFor(async () => (await zoomPercentageField.evaluate((field) => field === document.activeElement).catch(() => false)), "design-zoom-field-focus");
  await page.keyboard.press("ArrowDown");
  check(
    "Down from the zoom field moves to Zoom in",
    await styleZoomMenu.getByRole("menuitem", { name: "Zoom in", exact: true }).evaluate((item) => item === document.activeElement),
  );
  await page.keyboard.press("Escape");
  // The checks below expect the fitted camera the menu checks started from.
  await canvasViewport.focus();
  await page.keyboard.press("Shift+1");
  await waitFor(async () => (await zoomLabel()) === fitZoom, "design-zoom-refit");
  const inspectorScrollViewport = inspector
    .locator("[data-radix-scroll-area-viewport]")
    .first();
  const cssModeButton = stylePanelHeader.getByRole("tab", { name: "Code", exact: true });
  const styleHeaderTopBeforeScroll = (await stylePanelHeader.boundingBox())?.y;
  await inspectorScrollViewport.evaluate((element) => {
    element.scrollTop = 320;
  });
  const styleHeaderTopAfterScroll = (await stylePanelHeader.boundingBox())?.y;
  const inspectorScrolled = await inspectorScrollViewport.evaluate(
    (element) =>
      element.scrollTop > 0 || element.scrollHeight <= element.clientHeight,
  );
  check(
    "Style header stays fixed while inspector contents scroll",
    inspectorScrolled &&
      (await stylePanelHeader.evaluate(
        (header) => !header.closest("[data-radix-scroll-area-viewport]"),
      )) &&
      styleHeaderTopBeforeScroll !== undefined &&
      styleHeaderTopAfterScroll !== undefined &&
      Math.abs(styleHeaderTopAfterScroll - styleHeaderTopBeforeScroll) < 0.5,
  );
  await inspectorScrollViewport.evaluate((element) => {
    element.scrollTop = 0;
  });
  const initialCssPressed = await cssModeButton.getAttribute("aria-selected");
  check(
    "the Style | CSS toggle lives in the header and the panel has no footer",
    initialCssPressed === "false" &&
      (await stylePanelHeader
        .getByRole("tab", { name: "Design", exact: true })
        .getAttribute("aria-selected")) === "true" &&
      (await inspector.locator("[data-design-style-panel-footer]").count()) ===
        0,
    JSON.stringify({ initialCssPressed }),
  );
  await cssModeButton.click();
  const computedCssEditor = page.getByLabel("Computed CSS declarations");
  const computedCssLines = computedCssEditor.locator(".cm-line");
  const originalComputedCss = (await computedCssLines.allTextContents()).join(
    "\n",
  );
  check(
    "CSS mode keeps the Style and selection rows above one-line computed declarations",
    (await stylePanelHeader.isVisible()) &&
      (await inspectorHeader.getAttribute("data-design-selection-type")) === "Text" &&
      (await computedCssEditor.isVisible()) &&
      (await computedCssLines.count()) > 0 &&
      (await computedCssLines.allTextContents()).every(
        (line) => !line.includes("\n"),
      ) &&
      (await page.getByText("Apply CSS", { exact: true }).count()) === 0 &&
      (await cssModeButton.getAttribute("aria-selected")) === "true",
  );
  const cssStyleOperationStart = await page.evaluate(
    () => window.__zerosHarnessDesignShortcutOperations?.length ?? 0,
  );
  await computedCssEditor.click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.type("justi");
  await page.keyboard.press("Control+Space");
  const cssPropertyCompletion = page
    .locator(".cm-tooltip-autocomplete .cm-completionLabel")
    .filter({ hasText: /^justify-content$/ });
  await waitFor(
    () => cssPropertyCompletion.isVisible().catch(() => false),
    "design-css-property-completion",
  );
  const propertySuggestionVisible = await cssPropertyCompletion.isVisible();
  if (propertySuggestionVisible) await cssPropertyCompletion.click();
  await page.keyboard.type("c");
  await page.keyboard.press("Control+Space");
  const centerValueCompletion = page
    .locator(".cm-tooltip-autocomplete .cm-completionLabel")
    .filter({ hasText: /^center$/ });
  const spacedValueCompletion = page
    .locator(".cm-tooltip-autocomplete .cm-completionLabel")
    .filter({ hasText: /^space-between$/ });
  await waitFor(
    () => centerValueCompletion.isVisible().catch(() => false),
    "design-css-value-completion",
  );
  const centerSuggestionVisible = await centerValueCompletion.isVisible();
  const spacedSuggestionVisible = await spacedValueCompletion.isVisible();
  check(
    "CSS editor recommends both properties and property-aware values",
    propertySuggestionVisible &&
      centerSuggestionVisible &&
      spacedSuggestionVisible,
    JSON.stringify({
      propertySuggestionVisible,
      centerSuggestionVisible,
      spacedSuggestionVisible,
    }),
  );
  if (centerSuggestionVisible) await centerValueCompletion.click();
  await page.keyboard.type(";");
  const cssEditCommitted = await waitFor(async () => {
    const operations = await page.evaluate(
      () => window.__zerosHarnessDesignShortcutOperations ?? [],
    );
    const justifyContent = await homeRuntime
      .locator('[data-oid="home-heading"]')
      .evaluate((heading) => getComputedStyle(heading).justifyContent)
      .catch(() => null);
    return (
      operations.length >= cssStyleOperationStart + 2 &&
      operations.at(-2) === "style:start" &&
      operations.at(-1) === "style:end" &&
      justifyContent === "center"
    );
  }, "design-css-autosave");
  check(
    "valid CSS previews and persists without a save or add action",
    cssEditCommitted,
  );
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.insertText(originalComputedCss);
  const cssEditRestored = await waitFor(async () => {
    const operations = await page.evaluate(
      () => window.__zerosHarnessDesignShortcutOperations ?? [],
    );
    const justifyContent = await homeRuntime
      .locator('[data-oid="home-heading"]')
      .evaluate((heading) => getComputedStyle(heading).justifyContent)
      .catch(() => null);
    return (
      operations.length >= cssStyleOperationStart + 4 &&
      operations.at(-2) === "style:start" &&
      operations.at(-1) === "style:end" &&
      justifyContent !== "center"
    );
  }, "design-css-autosave-restore");
  check("removing a CSS line also persists automatically", cssEditRestored);
  await stylePanelHeader.getByRole("tab", { name: "Design", exact: true }).click();
  check(
    "the Design tab returns to the visual controls without a save or add action",
    (await page.locator("[data-design-style-editor]").isVisible()) &&
      (await computedCssEditor.count()) === 0 &&
      (await cssModeButton.getAttribute("aria-selected")) === "false",
  );
  await homeFrameRow.click();
  const frameStyleReady = await waitFor(
    async () =>
      (await inspectorHeader.getAttribute("data-design-selection-type")) === "Frame" &&
      (await inspector.locator("[data-design-style-editor]").isVisible()) &&
      (await inspector.getByLabel("Opacity", { exact: true }).count()) === 1,
    "design-frame-complete-style-editor",
  );
  const frameStyleGeometry = frameStyleReady
    ? {
        x: await inspector.getByLabel("X", { exact: true }).inputValue(),
        y: await inspector.getByLabel("Y", { exact: true }).inputValue(),
        width: await inspector.getByLabel("W", { exact: true }).inputValue(),
        height: await inspector.getByLabel("H", { exact: true }).inputValue(),
      }
    : null;
  check(
    "a selected canvas Frame exposes the complete Style editor and canvas geometry",
    frameStyleReady &&
      frameStyleGeometry?.x === "0" &&
      frameStyleGeometry.y === "0" &&
      frameStyleGeometry.width === "1440" &&
      // H shows the measured height; its sizing word keeps Hug.
      frameStyleGeometry.height === "900" &&
      (await inspector
        .getByRole("button", { name: "Height sizing: Hug", exact: true })
        .count()) === 1 &&
      (await inspector
        .locator("[data-design-position-section] h3")
        .textContent()) === "Position" &&
      (await inspector
        .locator("[data-design-layout-section] h3")
        .textContent()) === "Layout" &&
      (await inspector
        .getByRole("button", { name: "Collapse Layout", exact: true })
        .count()) === 0 &&
      (await inspector
        .getByRole("button", { name: "Collapse Appearance", exact: true })
        .count()) === 0 &&
      (await inspector.getByText("Frame position & size").count()) === 0,
    JSON.stringify(frameStyleGeometry),
  );
  const readHomeFlexIcons = () =>
    layersPanel.evaluate((panel) => ({
      frame:
        panel
          .querySelector('[data-design-frame-row="home.html"]')
          ?.querySelector("[data-design-layout-icon]")
          ?.getAttribute("data-design-layout-icon") ?? null,
      main:
        panel
          .querySelector('[data-design-layer-id="home-main"]')
          ?.querySelector("[data-design-layout-icon]")
          ?.getAttribute("data-design-layout-icon") ?? null,
    }));
  await inspector
    .getByRole("button", { name: "Auto layout: Horizontal", exact: true })
    .click();
  const horizontalFrameIcons = await waitFor(async () => {
    const icons = await readHomeFlexIcons();
    return icons.frame === "flex-horizontal" && icons.main === null;
  }, "design-frame-horizontal-icon-update");
  check(
    "changing Frame flow updates its one layer icon without creating a duplicate",
    horizontalFrameIcons,
    JSON.stringify(await readHomeFlexIcons()),
  );
  await inspector
    .getByRole("button", { name: "Auto layout: Vertical", exact: true })
    .click();
  await waitFor(async () => {
    const icons = await readHomeFlexIcons();
    return icons.frame === "flex-vertical" && icons.main === null;
  }, "design-frame-vertical-icon-restore");
  const frameOpacity = inspector.getByLabel("Opacity", { exact: true });
  await frameOpacity.fill("92");
  await page.keyboard.press("Enter");
  check(
    "normal Frame style edits apply to the live frame root",
    await waitFor(
      () =>
        homeRuntime
          .locator('[data-oid="home-main"]')
          .evaluate(
            (element) => element.style.getPropertyValue("opacity") === "0.92",
          )
          .catch(() => false),
      "design-frame-style-commit",
    ),
  );
  // Clearing the frame's own opacity is Alt+Backspace now; emptying restores.
  await frameOpacity.fill("");
  await page.keyboard.press("Alt+Backspace");
  await waitFor(
    () =>
      homeRuntime
        .locator('[data-oid="home-main"]')
        .evaluate((element) => element.style.getPropertyValue("opacity") === "")
        .catch(() => false),
    "design-frame-style-restore",
  );
  await layersPanel.locator('[data-design-layer-id="home-heading"]').click();
  await waitFor(
    async () =>
      (await inspectorHeader.getAttribute("data-design-selection-type")) === "Text" &&
      (await inspector.locator("[data-design-style-editor]").isVisible()),
    "design-heading-style-editor-restored",
  );
  check(
    "design inspector shows one name row without tags, metadata, or frame actions",
    (await inspectorHeader.getAttribute("data-design-selection-type")) === "Text" &&
      // The row names the layer itself, not just its type.
      ((await inspectorHeader.textContent()) ?? "").includes("Make the next move unmistakable.") &&
      (await inspectorHeader.evaluate(
        (header) => header.parentElement?.children.length,
      )) === 1 &&
      (await inspector
        .getByRole("button", { name: "Duplicate frame" })
        .count()) === 0 &&
      (await inspector
        .getByRole("button", { name: "Delete frame" })
        .count()) === 0,
  );
  check(
    "design inspector exposes the custom fill editor",
    await page.getByRole("button", { name: "Edit fill" }).isEnabled(),
  );
  check(
    "design inspector exposes typography controls",
    (await page.getByText("Typography", { exact: true }).count()) === 1,
  );
  check(
    "design inspector keeps themes out of element styles",
    (await page.getByText("Themes", { exact: true }).count()) === 0,
  );
  check(
    "text controls retain their labels without container layout options",
    (await page
      .getByRole("combobox", { name: "Horizontal constraint" })
      .count()) === 0 &&
      (await page
        .getByRole("group", { name: "Auto layout", exact: true })
        .count()) === 0,
  );
  const quietInspectorField = page
    .locator("[data-design-inspector-field]:not([data-design-layout-field])")
    .first();
  const quietInspectorVisual =
    (await quietInspectorField.count()) > 0
      ? await quietInspectorField.evaluate((element) => {
          const style = getComputedStyle(element);
          return {
            background: style.backgroundColor,
            borderWidth: style.borderWidth,
          };
        })
      : null;
  check(
    "inspector fields have a consistent tonal surface",
    quietInspectorVisual?.background !== "rgba(0, 0, 0, 0)" &&
      quietInspectorVisual.borderWidth === "0px",
  );
  const appliedInspectorField = page
    .locator(
      '[data-design-inspector-field][data-design-applied=""]:not([data-design-layout-field])',
    )
    .first();
  await waitFor(
    async () => (await appliedInspectorField.count()) > 0,
    "design-authored-style-state",
  );
  const appliedInspectorVisual =
    (await appliedInspectorField.count()) > 0
      ? await appliedInspectorField.evaluate((element) => {
          const style = getComputedStyle(element);
          const input = element.querySelector("input");
          const inputStyle = input ? getComputedStyle(input) : null;
          return {
            background: style.backgroundColor,
            borderWidth: style.borderWidth,
            fontSize: inputStyle?.fontSize,
            fontFamily: inputStyle?.fontFamily,
          };
        })
      : null;
  check(
    "authored inspector values use a filled compact numeric control",
    !!appliedInspectorVisual &&
      appliedInspectorVisual.background !== "rgba(0, 0, 0, 0)" &&
      appliedInspectorVisual.borderWidth === "0px" &&
      appliedInspectorVisual.fontSize === "12px" &&
      !appliedInspectorVisual.fontFamily?.toLowerCase().includes("mono"),
  );
  const untouchedPaddingTop = page.locator(
    '[data-design-style-property="word-spacing"]',
  );
  await inspector
    .getByRole("button", { name: "Type settings", exact: true })
    .click();
  check(
    "margin is omitted from the design inspector",
    (await page
      .locator('[data-design-style-property="margin-top"]')
      .count()) === 0,
  );
  const untouchedPaddingInput = untouchedPaddingTop.locator("input");
  await untouchedPaddingInput.fill("12");
  // An inspector input is a draft until it is committed. Typing used to write
  // the canvas on every character, which reflowed the document through every
  // intermediate string — including the empty one a backspace leaves behind.
  await page.waitForTimeout(150);
  check(
    "typing in an inspector field leaves the canvas untouched",
    await homeRuntime
      .locator('[data-oid="home-heading"]')
      .evaluate(
        (element) => element.style.getPropertyValue("word-spacing") === "",
      )
      .catch(() => false),
  );
  await page.keyboard.press("Enter");
  check(
    "committing a bare geometry value applies it as pixels",
    await waitFor(
      () =>
        homeRuntime
          .locator('[data-oid="home-heading"]')
          .evaluate(
            (element) =>
              element.style.getPropertyValue("word-spacing") === "12px",
          )
          .catch(() => false),
      "design-neutral-style-commit",
    ),
  );
  const untouchedPaddingUnit =
    untouchedPaddingTop.getByLabel("Unit for Word gap");
  await untouchedPaddingUnit.click();
  // The unit menu converts: 12px is 0.75rem at the 16px root.
  await page.getByRole("option", { name: "rem", exact: true }).click();
  check(
    "a numeric field's unit menu converts its value",
    await waitFor(
      () =>
        homeRuntime
          .locator('[data-oid="home-heading"]')
          .evaluate(
            (element) =>
              element.style.getPropertyValue("word-spacing") === "0.75rem",
          )
          .catch(() => false),
      "design-style-unit-percent",
    ),
  );
  // An emptied field restores its value; Alt+Backspace on it clears the
  // layer's own declaration, leaving no 0px of its own behind.
  await untouchedPaddingInput.fill("");
  await page.keyboard.press("Enter");
  await expect(untouchedPaddingInput).toHaveValue("0.75");
  await untouchedPaddingInput.fill("");
  await page.keyboard.press("Alt+Backspace");
  check(
    "an emptied field restores its value, and Alt+Backspace clears the layer's own",
    await waitFor(
      () =>
        homeRuntime
          .locator('[data-oid="home-heading"]')
          .evaluate(
            (element) => element.style.getPropertyValue("word-spacing") === "",
          )
          .catch(() => false),
      "design-neutral-style-removal",
    ),
  );
  await untouchedPaddingInput.fill("12");
  // Escape in a popover field reverts it and closes that popover.
  await page.keyboard.press("Escape");
  await expect(untouchedPaddingTop).toHaveCount(0);
  await inspector
    .getByRole("button", { name: "Type settings", exact: true })
    .click();
  check(
    "Escape restores the computed value without authoring a style",
    await waitFor(
      async () =>
        (await untouchedPaddingInput.inputValue()) === "0" &&
        (await homeRuntime
          .locator('[data-oid="home-heading"]')
          .evaluate(
            (element) => element.style.getPropertyValue("word-spacing") === "",
          )
          .catch(() => false)),
      "design-neutral-style-cancel",
    ),
  );
  // Hiding a layer changes the live document, so the runtime must republish its
  // generation: the row fades, the affordance flips to Show, and one more click
  // brings the layer back. Without that republication the tree kept reporting
  // the layer as visible and every later click repeated the same hide.
  const headingLayerRow = layersPanel.locator(
    '[data-design-layer-row="home-heading"]',
  );
  const headingVisibility = headingLayerRow.getByRole("button", {
    name: /^(Hide|Show) /,
  });
  const headingDimmed = headingLayerRow.locator(
    "[data-design-layer-id].zd-design-layer-dimmed",
  );
  const headingPainted = () =>
    homeRuntime
      .locator('[data-oid="home-heading"]')
      .evaluate((element) => getComputedStyle(element).display !== "none")
      .catch(() => false);
  await headingLayerRow.hover();
  await headingVisibility.click();
  check(
    "hiding a layer fades its row and offers to show it again",
    await waitFor(
      async () =>
        (await headingDimmed.count()) === 1 &&
        /^Show /.test(
          (await headingVisibility.getAttribute("aria-label")) ?? "",
        ) &&
        !(await headingPainted()),
      "design-layer-hidden",
    ),
  );
  await headingVisibility.click();
  check(
    "the same control returns a hidden layer to the canvas",
    await waitFor(
      async () =>
        (await headingDimmed.count()) === 0 &&
        /^Hide /.test(
          (await headingVisibility.getAttribute("aria-label")) ?? "",
        ) &&
        (await headingPainted()),
      "design-layer-shown",
    ),
  );

  const widthInput = page
    .locator('[data-design-style-property="width"]')
    .locator("input");
  const heightInput = page
    .locator('[data-design-style-property="height"]')
    .locator("input");
  // Show first republishes the layer tree and then refreshes selected geometry.
  // Retain identity only after that preceding edit has reached its current
  // runtime generation, so a temporary hidden/hover outline is not mistaken
  // for a remount caused by the width edit below.
  check(
    "showing a layer restores its current selection geometry",
    await waitFor(
      () =>
        page.evaluate(() => {
          const iframe = document.querySelector(
            '[data-design-frame="home.html"] iframe[data-design-document-buffer="displayed"][data-design-document-ready]',
          );
          const selection = iframe
            ?.closest('[data-design-frame="home.html"]')
            ?.querySelector(
              '[data-design-selected-element][data-design-element-overlay="home-heading"]',
            );
          return (
            selection instanceof HTMLElement &&
            selection.style.width === "900px" &&
            selection.dataset.designOverlaySourceVersion ===
              iframe?.getAttribute("data-design-source-version")
          );
        }),
      "design-shown-selection-ready",
    ),
  );
  await page.evaluate(() => {
    const iframe = document.querySelector(
      '[data-design-frame="home.html"] iframe[data-design-document-buffer="displayed"][data-design-document-ready]',
    );
    const frame = iframe?.closest('[data-design-frame="home.html"]');
    const selection = frame?.querySelector(
      '[data-design-selected-element][data-design-element-overlay="home-heading"]',
    );
    const styleEditor = document.querySelector("[data-design-style-editor]");
    if (
      !(iframe instanceof HTMLIFrameElement) ||
      !frame ||
      !selection ||
      !styleEditor
    ) {
      throw new Error(
        `The live style identity surfaces are unavailable: ${JSON.stringify({
          iframe: iframe instanceof HTMLIFrameElement,
          frame: Boolean(frame),
          selection: Boolean(selection),
          styleEditor: Boolean(styleEditor),
        })}`,
      );
    }
    let iframeLoads = 0;
    iframe.addEventListener("load", () => {
      iframeLoads += 1;
    });
    window.__zerosDesignLiveStyleIdentity = {
      iframe,
      frame,
      selection,
      styleEditor,
      iframeLoads: () => iframeLoads,
    };
  });
  await homeRuntime.locator('[data-oid="home-heading"]').evaluate((heading) => {
    window.__zerosDesignHeadingIdentity = {
      heading,
      textNode: heading.firstChild,
    };
  });
  const styleSourceVersion = () =>
    homeRuntime
      .locator('[data-oid="home-heading"]')
      .evaluate(() => window.__zerosDesignSourceVersion);
  await widthInput.fill("640");
  await page.waitForTimeout(150);
  check(
    "typing a width leaves the element and its outline alone",
    (await page.evaluate(
      () => window.__zerosDesignLiveStyleIdentity?.selection.style.width,
    )) === "900px" &&
      (await homeRuntime
        .locator('[data-oid="home-heading"]')
        .evaluate((heading) => getComputedStyle(heading).width === "900px")),
  );
  const widthSourceBeforeCommit = await styleSourceVersion();
  await page.keyboard.press("Enter");
  check(
    "committing a width updates element pixels and selection geometry together",
    await waitFor(async () => {
      const parentStable = await page.evaluate(() => {
        const identity = window.__zerosDesignLiveStyleIdentity;
        return (
          !!identity &&
          identity.selection.style.width === "640px" &&
          identity.iframe.isConnected &&
          identity.iframeLoads() === 0
        );
      });
      const documentStable = await homeRuntime
        .locator('[data-oid="home-heading"]')
        .evaluate((heading, previousSourceVersion) => {
          const identity = window.__zerosDesignHeadingIdentity;
          return (
            window.__zerosDesignSourceVersion !== previousSourceVersion &&
            getComputedStyle(heading).width === "640px" &&
            identity?.heading === heading &&
            heading.firstChild === identity?.textNode
          );
        }, widthSourceBeforeCommit);
      return parentStable && documentStable;
    }, "design-live-width-commit"),
  );
  const widthSourceBeforeRestore = await styleSourceVersion();
  await widthInput.fill("900");
  await page.keyboard.press("Enter");
  await waitFor(
    () =>
      homeRuntime
        .locator('[data-oid="home-heading"]')
        // The preview paints before persistence. Waiting for its pixels alone
        // lets this fixture write leak into the rapid pair's mutation count.
        .evaluate(
          (heading, previousSourceVersion) =>
            window.__zerosDesignSourceVersion !== previousSourceVersion &&
            getComputedStyle(heading).width === "900px",
          widthSourceBeforeRestore,
        )
        .catch(() => false),
    "design-live-width-restore",
  );
  await widthInput.fill("640");
  await page.keyboard.press("Escape");
  check(
    "cancelling width restores element and selection without rebuilding text",
    await waitFor(async () => {
      const parentStable = await page.evaluate(() => {
        const identity = window.__zerosDesignLiveStyleIdentity;
        return (
          !!identity &&
          identity.selection.style.width === "900px" &&
          identity.iframeLoads() === 0
        );
      });
      const documentStable = await homeRuntime
        .locator('[data-oid="home-heading"]')
        .evaluate((heading) => {
          const identity = window.__zerosDesignHeadingIdentity;
          return (
            getComputedStyle(heading).width === "900px" &&
            identity?.heading === heading &&
            heading.firstChild === identity?.textNode
          );
        });
      return parentStable && documentStable;
    }, "design-live-width-cancel"),
  );
  const styleMutationCount = await page.evaluate(
    () => window.__zerosHarnessStyleMutationSources?.length ?? 0,
  );
  // A layout edit under a frame that hugs its content saves as a transaction
  // that refits the frame; count those writes too.
  const transactionCount = await page.evaluate(
    () => (window.__zerosHarnessWorkbenchOperations ?? []).filter((op) => op === "design.transaction.apply").length,
  );
  await widthInput.fill("640");
  await page.keyboard.press("Enter");
  await heightInput.fill("190");
  await page.keyboard.press("Enter");
  const rapidStyleStable = await waitFor(async () => {
    const parentStable = await page.evaluate(
      ({ previousMutationCount, previousTransactionCount }) => {
        const identity = window.__zerosDesignLiveStyleIdentity;
        const sources = window.__zerosHarnessStyleMutationSources ?? [];
        const recentSources = sources.slice(previousMutationCount);
        const recentTransactions = (window.__zerosHarnessWorkbenchOperations ?? [])
          .filter((op) => op === "design.transaction.apply").length - previousTransactionCount;
        const iframe = document.querySelector(
          '[data-design-frame="home.html"] iframe[data-design-document-buffer="displayed"][data-design-document-ready]',
        );
        return (
          !!identity &&
          (recentSources.length === 2
            ? recentSources[0] !== recentSources[1]
            : recentSources.length + recentTransactions === 2) &&
          iframe === identity.iframe &&
          iframe?.closest('[data-design-frame="home.html"]') ===
            identity.frame &&
          identity.frame.querySelector(
            '[data-design-element-overlay="home-heading"]',
          ) === identity.selection &&
          document.querySelector("[data-design-style-editor]") ===
            identity.styleEditor &&
          identity.selection.style.width === "640px" &&
          identity.selection.style.height === "190px" &&
          identity.iframeLoads() === 0
        );
      },
      { previousMutationCount: styleMutationCount, previousTransactionCount: transactionCount },
    );
    const documentStable = await homeRuntime
      .locator('[data-oid="home-heading"]')
      .evaluate((heading) => {
        const identity = window.__zerosDesignHeadingIdentity;
        return (
          getComputedStyle(heading).width === "640px" &&
          getComputedStyle(heading).height === "190px" &&
          identity?.heading === heading &&
          heading.firstChild === identity?.textNode
        );
      });
    return parentStable && documentStable;
  }, "design-rapid-style-commit");
  check(
    "rapid property commits rebase in order and keep canvas, text, and inspector mounted",
    rapidStyleStable &&
      (await page.getByText(/Couldn't update width/i).count()) === 0 &&
      (await page.getByText(/Couldn't update height/i).count()) === 0,
  );
  const restoreMutationCount = await page.evaluate(
    () => window.__zerosHarnessStyleMutationSources?.length ?? 0,
  );
  await widthInput.fill("900");
  await page.keyboard.press("Enter");
  await heightInput.fill("168");
  await page.keyboard.press("Enter");
  await waitFor(async () => {
    const committed = await page.evaluate(
      ({ previousMutationCount }) =>
        (window.__zerosHarnessStyleMutationSources?.length ?? 0) ===
        previousMutationCount + 2,
      { previousMutationCount: restoreMutationCount },
    );
    const restored = await homeRuntime
      .locator('[data-oid="home-heading"]')
      .evaluate(
        (heading) =>
          getComputedStyle(heading).width === "900px" &&
          getComputedStyle(heading).height === "168px",
      );
    return committed && restored;
  }, "design-rapid-style-fixture-restore");
  await selectAuthoredFrameRoot();
  await waitFor(
    () =>
      page
        .locator('[data-design-frame-row="home.html"][aria-selected="true"]')
        .isVisible()
        .catch(() => false),
    "design-authored-padding-selection",
  );
  await inspector
    .getByRole("button", { name: "Independent padding", exact: true })
    .click();
  const authoredPaddingSides = page.locator(
    '[data-design-style-property^="padding-"]',
  );
  check(
    "an authored padding shorthand fills all four computed side fields",
    (await authoredPaddingSides.count()) === 4 &&
      (await authoredPaddingSides.evaluateAll((fields) =>
        fields.every(
          (field) =>
            field.getAttribute("data-design-applied") === "" &&
            field.querySelector("input")?.value === "72" &&
            getComputedStyle(field).backgroundColor !== "rgba(0, 0, 0, 0)",
        ),
      )),
  );
  const inlinePaddingHandles = homeFrame.locator(
    '[data-design-inline-spacing^="padding-"]',
  );
  const inlineGapHandle = homeFrame.locator("[data-design-inline-gap-region]");
  check(
    "auto-layout selections expose four padding lines on canvas",
    (await inlinePaddingHandles.count()) === 4 &&
      (await inlinePaddingHandles
        .locator("[data-design-inline-spacing-line]")
        .count()) === 4,
  );
  await page.mouse.move(8, 8);
  check(
    "spacing lines, values, and side highlights stay hidden at rest",
    (await inlinePaddingHandles.evaluateAll((handles) =>
      handles.every((handle) => {
        const line = handle.querySelector("[data-design-inline-spacing-line]");
        const label = handle.querySelector(
          "[data-design-inline-spacing-value]",
        );
        if (!(line instanceof HTMLElement) || !(label instanceof HTMLElement)) {
          return false;
        }
        const lineStyle = getComputedStyle(line);
        const labelStyle = getComputedStyle(label);
        return (
          lineStyle.getPropertyValue("opacity") === "0" &&
          (labelStyle.getPropertyValue("opacity") === "0" ||
            labelStyle.getPropertyValue("visibility") === "hidden")
        );
      }),
    )) &&
      (await homeFrame
        .locator('[data-design-inline-spacing-highlight^="padding-"]')
        .evaluateAll((highlights) =>
          highlights.every(
            (highlight) =>
              getComputedStyle(highlight).getPropertyValue("opacity") === "0",
          ),
        )),
  );
  const selectedMainOverlay = homeFrame.locator(
    '[data-design-element-overlay="home-main"]',
  );
  const selectedMainBox = await selectedMainOverlay.boundingBox();
  // Inside the content, clear of every padding band: ticks only.
  if (selectedMainBox) {
    await page.mouse.move(
      selectedMainBox.x + selectedMainBox.width / 2,
      selectedMainBox.y + selectedMainBox.height * 0.12,
    );
  }
  check(
    "hovering inside the selected layout reveals spacing lines without labels or hatching",
    !!selectedMainBox &&
      (await inlinePaddingHandles.evaluateAll((handles) =>
        handles.every((handle) => {
          const line = handle.querySelector(
            "[data-design-inline-spacing-line]",
          );
          const label = handle.querySelector(
            "[data-design-inline-spacing-value]",
          );
          return (
            line instanceof HTMLElement &&
            getComputedStyle(line).opacity === "1" &&
            label instanceof HTMLElement &&
            getComputedStyle(label).opacity === "0"
          );
        }),
      )) &&
      (await homeFrame
        .locator('[data-design-inline-spacing-highlight^="padding-"]')
        .evaluateAll((highlights) =>
          highlights.every(
            (highlight) => getComputedStyle(highlight).opacity === "0",
          ),
        )),
  );
  // Anywhere in a padding band, not only on its tick, owns that side.
  if (selectedMainBox) {
    await page.mouse.move(
      selectedMainBox.x + 8,
      selectedMainBox.y + selectedMainBox.height / 2,
    );
  }
  check(
    "hovering a padding band reveals only that side's hatch and value",
    await waitFor(
      () =>
        homeFrame
          .locator('[data-design-inline-spacing-highlight^="padding-"]')
          .evaluateAll((highlights) =>
            highlights.every(
              (highlight) =>
                getComputedStyle(highlight).opacity ===
                (highlight.getAttribute(
                  "data-design-inline-spacing-highlight",
                ) === "padding-left"
                  ? "1"
                  : "0"),
            ),
          )
          .catch(() => false),
      "design-padding-band-hover",
    ),
  );
  const inlinePaddingLeft = homeFrame.locator(
    '[data-design-inline-spacing="padding-left"]',
  );
  check(
    "padding handles sit at the center of their padding bands",
    await inlinePaddingLeft.evaluate((handle) => {
      const root = handle.closest("[data-design-inline-spacing-root]");
      const highlight = root?.querySelector(
        '[data-design-inline-spacing-highlight="padding-left"]',
      );
      if (
        !(root instanceof HTMLElement) ||
        !(highlight instanceof HTMLElement)
      ) {
        return false;
      }
      const handleBox = handle.getBoundingClientRect();
      const rootBox = root.getBoundingClientRect();
      const highlightBox = highlight.getBoundingClientRect();
      const handleCenter = handleBox.left + handleBox.width / 2;
      // Centered in the band, or just clear of the resize strip when the band
      // is thinner than the tick's target on screen.
      const bandCenter = Math.max(
        rootBox.left + highlightBox.width / 2,
        rootBox.left + 12,
      );
      return Math.abs(handleCenter - bandCenter) < 1;
    }),
  );
  // The white edge is an inset shadow, so it stays one screen pixel at any zoom.
  check(
    "padding uses blue and gap uses pink with white line borders",
    (await inlinePaddingLeft
      .locator("[data-design-inline-spacing-line]")
      .evaluate((line) => {
        const style = getComputedStyle(line);
        return (
          style.backgroundColor === "rgb(68, 137, 255)" &&
          style.boxShadow.includes("rgb(255, 255, 255)") &&
          style.boxShadow.includes("inset")
        );
      })) &&
      (await inlineGapHandle
        .first()
        .locator("[data-design-inline-spacing-line]")
        .evaluate((line) => {
          const style = getComputedStyle(line);
          return (
            style.backgroundColor === "rgb(245, 49, 179)" &&
            style.boxShadow.includes("rgb(255, 255, 255)") &&
            style.boxShadow.includes("inset")
          );
        })),
  );
  check(
    "gap controls are derived from real spaces between direct children",
    await waitFor(
      async () =>
        (await inlineGapHandle.count()) >= 2 &&
        (await inlineGapHandle.evaluateAll((handles) =>
          handles.every(
            (handle) =>
              !!handle.getAttribute("data-design-inline-gap-region") &&
              !!handle.querySelector("[data-design-inline-spacing-line]"),
          ),
        )),
      "design-inline-gap-regions",
    ),
  );
  check(
    "the canvas omits the redundant auto-layout badge",
    (await homeFrame.getByText(/^Auto layout(?: ·|$)/).count()) === 0,
  );
  const inlinePaddingBox = await inlinePaddingLeft.boundingBox();
  const gapBeforePadding = await inlineGapHandle.first().boundingBox();
  if (inlinePaddingBox) {
    await page.mouse.move(
      inlinePaddingBox.x + inlinePaddingBox.width / 2,
      inlinePaddingBox.y + inlinePaddingBox.height / 2,
    );
    check(
      "hover reveals only the active padding value and hatched side",
      await waitFor(
        async () =>
          (await inlinePaddingLeft
            .locator('[data-design-inline-spacing-value="padding-left"]')
            .evaluate(
              (label) =>
                getComputedStyle(label).getPropertyValue("opacity") === "1",
            )) &&
          (await homeFrame
            .locator('[data-design-inline-spacing-highlight="padding-left"]')
            .evaluate(
              (highlight) =>
                getComputedStyle(highlight).getPropertyValue("opacity") === "1",
            )) &&
          (await homeFrame
            .locator('[data-design-inline-spacing-highlight="padding-right"]')
            .evaluate(
              (highlight) =>
                getComputedStyle(highlight).getPropertyValue("opacity") === "0",
            )) &&
          (await inlinePaddingLeft.evaluate(
            (handle) => getComputedStyle(handle).cursor.includes("zd-cursor-resize-0'"),
          )),
        "design-inline-padding-hover",
      ),
    );
    await page.mouse.down();
    await page.mouse.move(
      inlinePaddingBox.x + inlinePaddingBox.width / 2 + 24,
      inlinePaddingBox.y + inlinePaddingBox.height / 2,
      { steps: 3 },
    );
    const draggedPaddingBox = await inlinePaddingLeft.boundingBox();
    check(
      "canvas spacing lines and values move together during live drag",
      (await inlinePaddingLeft.textContent()) !== "72" &&
        !!draggedPaddingBox &&
        Math.abs(draggedPaddingBox.x - inlinePaddingBox.x) > 8,
    );
    // A metadata refresh can finish while the gesture is previewing. Let the
    // aggregate child read observe that preview before canceling, so the next
    // gesture cannot accidentally use those cached boxes as its baseline.
    await page.evaluate(async () => {
      const { designFrameRuntime } = await import(
        "/apps/desktop/src/renderer/platform/bridge/design-frame-runtime.ts"
      );
      const { useDesignRuntimeStore } = await import(
        "/apps/desktop/src/renderer/features/design-workspace/state/design-runtime-store.ts"
      );
      const workspaceId = "ws_design_harness";
      const runtime = designFrameRuntime(workspaceId, "home.html");
      const readGeometry = runtime.previewGeometry.bind(runtime);
      let finishRead;
      let timeout;
      const read = new Promise((resolve, reject) => {
        finishRead = resolve;
        timeout = setTimeout(
          () => reject(new Error("Child geometry did not refresh")),
          10_000,
        );
      });
      runtime.previewGeometry = async (...args) => {
        const geometry = await readGeometry(...args);
        if (args[0] === "home-main" && !args[1] && args[2]?.children)
          finishRead();
        return geometry;
      };
      try {
        const store = useDesignRuntimeStore.getState();
        const snapshot = store.byWorkspace[workspaceId].frames["home.html"].snapshot;
        store.publishSnapshot(
          workspaceId,
          store.byWorkspace[workspaceId].folder,
          "home.html",
          { ...snapshot, revision: snapshot.revision + 1 },
          snapshot.sourceVersion,
        );
        await read;
        await new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        );
      } finally {
        clearTimeout(timeout);
        runtime.previewGeometry = readGeometry;
      }
    });
    await page.keyboard.press("Escape");
    await page.mouse.up();
    check(
      "Escape restores both inline spacing value and line geometry",
      await waitFor(async () => {
        const restoredBox = await inlinePaddingLeft.boundingBox();
        return (
          (await inlinePaddingLeft.textContent()) === "72" &&
          !!restoredBox &&
          Math.abs(restoredBox.x - inlinePaddingBox.x) < 1
        );
      }, "design-inline-spacing-cancel"),
    );
  } else {
    check(
      "hover reveals only the active padding value and hatched side",
      false,
    );
    check(
      "canvas spacing lines and values move together during live drag",
      false,
    );
    check("Escape restores both inline spacing value and line geometry", false);
  }
  check(
    "a metadata read during a cancelled spacing drag cannot retain preview child geometry",
    await waitFor(async () => {
      const restored = await inlineGapHandle.first().boundingBox();
      return !!gapBeforePadding && !!restored &&
        ["x", "y", "width", "height"].every(
          (key) => Math.abs(restored[key] - gapBeforePadding[key]) < 1,
        );
    }, "design-spacing-cancel-child-geometry"),
  );
  const distributedGapHandle = homeFrame
    .locator("[data-design-inline-gap-region]")
    .first();
  const distributedGapBox = await distributedGapHandle.boundingBox();
  const distributedGapValue = await distributedGapHandle.textContent();
  if (distributedGapBox) {
    await page.mouse.move(
      distributedGapBox.x + distributedGapBox.width / 2,
      distributedGapBox.y + distributedGapBox.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(
      distributedGapBox.x + distributedGapBox.width / 2,
      distributedGapBox.y + distributedGapBox.height / 2 + 16,
      { steps: 4 },
    );
    check(
      "dragging an Auto-distributed flex gap switches to live fixed spacing",
      await waitFor(async () => {
        const draggedBox = await distributedGapHandle.boundingBox();
        return (
          (await distributedGapHandle.textContent()) !== "0" &&
          !!draggedBox &&
          (Math.abs(draggedBox.y - distributedGapBox.y) > 2 ||
            Math.abs(draggedBox.height - distributedGapBox.height) > 2)
        );
      }, "design-inline-distributed-gap-live-geometry"),
    );
    await page.keyboard.press("Escape");
    await page.mouse.up();
    check(
      "Escape restores Auto-distributed flex spacing",
      await waitFor(async () => {
        const restoredBox = await distributedGapHandle.boundingBox();
        return (
          (await distributedGapHandle.textContent()) === distributedGapValue &&
          !!restoredBox &&
          Math.abs(restoredBox.x - distributedGapBox.x) < 1 &&
          Math.abs(restoredBox.y - distributedGapBox.y) < 1 &&
          Math.abs(restoredBox.width - distributedGapBox.width) < 1 &&
          Math.abs(restoredBox.height - distributedGapBox.height) < 1
        );
      }, "design-inline-distributed-gap-cancel"),
    );
  } else {
    check(
      "dragging an Auto-distributed flex gap switches to live fixed spacing",
      false,
    );
    check("Escape restores Auto-distributed flex spacing", false);
  }
  const mainGapVisual = distributedGapHandle.locator(
    "[data-design-inline-gap-visual]",
  );
  const mainGapVisualBeforeResize = await mainGapVisual.boundingBox();
  const mainOverlayBeforeResize = await selectedMainOverlay.boundingBox();
  const mainSizeFeedback = selectedMainOverlay.locator(
    "[data-design-selection-size]",
  );
  const mainSizeBeforeResize = await mainSizeFeedback.textContent();
  const mainSouthResizeEdge = selectedMainOverlay.locator(
    '[data-design-resize-edge="s"]',
  );
  const mainSouthResizeBox = await mainSouthResizeEdge.boundingBox();
  if (
    mainGapVisualBeforeResize &&
    mainOverlayBeforeResize &&
    mainSouthResizeBox
  ) {
    await page.mouse.move(
      mainSouthResizeBox.x + mainSouthResizeBox.width / 2,
      mainSouthResizeBox.y + mainSouthResizeBox.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(
      mainSouthResizeBox.x + mainSouthResizeBox.width / 2,
      mainSouthResizeBox.y + mainSouthResizeBox.height / 2 + 48,
      { steps: 4 },
    );
    const mainGapResizePassed = await waitFor(async () => {
      const visual = await mainGapVisual.boundingBox();
      const overlay = await selectedMainOverlay.boundingBox();
      return (
        !!visual &&
        !!overlay &&
        (Math.abs(visual.y - mainGapVisualBeforeResize.y) > 2 ||
          Math.abs(visual.height - mainGapVisualBeforeResize.height) > 2) &&
        (await mainSizeFeedback.textContent()) !== mainSizeBeforeResize &&
        visual.y >= overlay.y - 1 &&
        visual.y + visual.height <= overlay.y + overlay.height + 1
      );
    }, "design-gap-container-resize");
    const mainGapResizeDiagnostic = await Promise.all([
      mainGapVisual.boundingBox(),
      selectedMainOverlay.boundingBox(),
      mainSizeFeedback.textContent(),
      homeRuntime.locator('[data-oid="home-main"]').evaluate((main) => ({
        height: getComputedStyle(main).height,
        rect: main.getBoundingClientRect().toJSON(),
        children: Array.from(main.children).map((child) => ({
          oid: child.getAttribute("data-oid"),
          rect: child.getBoundingClientRect().toJSON(),
        })),
      })),
    ]);
    check(
      "gap bands follow live container resize geometry without drifting",
      mainGapResizePassed,
      mainGapResizePassed
        ? ""
        : JSON.stringify({
            beforeVisual: mainGapVisualBeforeResize,
            beforeOverlay: mainOverlayBeforeResize,
            beforeSize: mainSizeBeforeResize,
            after: mainGapResizeDiagnostic,
          }),
    );
    await page.evaluate(() => {
      window.dispatchEvent(
        new PointerEvent("pointercancel", { pointerId: 1, bubbles: true }),
      );
    });
    await page.mouse.up();
    check(
      "cancelled container resize restores its gap bands and selection box",
      await waitFor(async () => {
        const visual = await mainGapVisual.boundingBox();
        const overlay = await selectedMainOverlay.boundingBox();
        return (
          !!visual &&
          !!overlay &&
          Math.abs(visual.y - mainGapVisualBeforeResize.y) < 1 &&
          Math.abs(visual.height - mainGapVisualBeforeResize.height) < 1 &&
          Math.abs(overlay.height - mainOverlayBeforeResize.height) < 1 &&
          (await mainSizeFeedback.textContent()) === mainSizeBeforeResize
        );
      }, "design-gap-container-resize-cancel"),
    );
  } else {
    check(
      "gap bands follow live container resize geometry without drifting",
      false,
    );
    check(
      "cancelled container resize restores its gap bands and selection box",
      false,
    );
  }
  // Two invariants of direct manipulation, on the element the user drags:
  //
  //  1. the edge the pointer is NOT holding does not move. Authoring `left` and
  //     `width` with independent rounding from fractional layout bases used to
  //     make the anchored edge oscillate a whole pixel twice per pixel of drag;
  //  2. the outline describes the element exactly, at every settled moment of
  //     the drag — no half-pixel gap, no frames of lead.
  const westResizeEdge = selectedMainOverlay.locator(
    '[data-design-resize-edge="w"]',
  );
  const westResizeBox = await westResizeEdge.boundingBox();
  const mainRuntimeBox = () =>
    homeRuntime.locator('[data-oid="home-main"]').evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return { x: rect.x, right: rect.x + rect.width, width: rect.width };
    });
  const mainOverlayPaint = () =>
    selectedMainOverlay.evaluate((element) => ({
      left: Number.parseFloat(element.style.left),
      width: Number.parseFloat(element.style.width),
    }));
  if (westResizeBox) {
    const restingRuntime = await mainRuntimeBox();
    await page.mouse.move(
      westResizeBox.x + westResizeBox.width / 2,
      westResizeBox.y + westResizeBox.height / 2,
    );
    await page.mouse.down();
    const anchoredEdges = [];
    const outlineGaps = [];
    for (let step = 1; step <= 12; step += 1) {
      await page.mouse.move(
        westResizeBox.x + westResizeBox.width / 2 - step * 1.35,
        westResizeBox.y + westResizeBox.height / 2,
      );
      const runtimeBox = await mainRuntimeBox();
      const paint = await mainOverlayPaint();
      anchoredEdges.push(Number(runtimeBox.right.toFixed(2)));
      outlineGaps.push(
        Number(Math.abs(paint.width - runtimeBox.width).toFixed(2)),
      );
    }
    const anchoredDrift = Math.max(
      ...anchoredEdges.map((edge) => Math.abs(edge - restingRuntime.right)),
    );
    check(
      "the edge a resize is not dragging never moves",
      anchoredDrift < 0.51,
      JSON.stringify({ restingRight: restingRuntime.right, anchoredEdges }),
    );
    check(
      "the selection outline stays on the element it describes while dragging",
      Math.max(...outlineGaps) < 0.51,
      JSON.stringify(outlineGaps),
    );
    // A held gesture is modal, so Escape belongs to it and not to the canvas
    // selection stack. Escape used to fall through: the selection jumped to the
    // parent — unmounting the overlay the drag was painting — and the resize
    // committed anyway on release. Selection is asserted here because that
    // fall-through is invisible in the width alone.
    const overlaysBeforeEscape = await page
      .locator("[data-design-element-overlay]")
      .count();
    await page.keyboard.press("Escape");
    await page.mouse.up();
    check(
      "Escape cancels a resize instead of walking the selection up",
      (await page.locator("[data-design-element-overlay]").count()) ===
        overlaysBeforeEscape &&
        (await waitFor(
          async () =>
            Math.abs((await mainRuntimeBox()).width - restingRuntime.width) < 1,
          "design-anchored-edge-escape",
        )),
    );

    // The canvas key handler only listens while the viewport itself holds
    // focus, and a drag is as often started from a Layers selection — which
    // leaves focus in the sidebar. The gesture owns Escape either way.
    await selectAuthoredFrameRoot();
    await page.mouse.move(
      westResizeBox.x + westResizeBox.width / 2,
      westResizeBox.y + westResizeBox.height / 2,
    );
    await page.mouse.down();
    for (let step = 1; step <= 6; step += 1) {
      await page.mouse.move(
        westResizeBox.x + westResizeBox.width / 2 - step * 3,
        westResizeBox.y + westResizeBox.height / 2,
      );
    }
    const focusOutsideCanvas = await page.evaluate(() => {
      const viewport = document.querySelector("[data-design-active-tool]");
      return !(
        viewport instanceof HTMLElement &&
        viewport.contains(document.activeElement)
      );
    });
    await page.keyboard.press("Escape");
    await page.mouse.up();
    check(
      "Escape cancels a drag started from a Layers selection too",
      focusOutsideCanvas &&
        (await waitFor(
          async () =>
            Math.abs((await mainRuntimeBox()).width - restingRuntime.width) < 1,
          "design-escape-sidebar-focus",
        )),
    );

    // pointercancel remains the OS-level abort and must stay equivalent.
    await page.mouse.move(
      westResizeBox.x + westResizeBox.width / 2,
      westResizeBox.y + westResizeBox.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(
      westResizeBox.x + westResizeBox.width / 2 - 24,
      westResizeBox.y + westResizeBox.height / 2,
    );
    await page.evaluate(() => {
      window.dispatchEvent(
        new PointerEvent("pointercancel", { pointerId: 1, bubbles: true }),
      );
    });
    await page.mouse.up();
    check(
      "a cancelled resize returns the element to its authored width",
      await waitFor(
        async () =>
          Math.abs((await mainRuntimeBox()).width - restingRuntime.width) < 1,
        "design-anchored-edge-cancel",
      ),
    );
  } else {
    check("the edge a resize is not dragging never moves", false);
    check(
      "the selection outline stays on the element it describes while dragging",
      false,
    );
    check("Escape cancels a resize instead of walking the selection up", false);
    check("Escape cancels a drag started from a Layers selection too", false);
    check(
      "a cancelled resize returns the element to its authored width",
      false,
    );
  }

  await page.locator('[data-design-layer-id="home-hero"]').click();
  await waitFor(
    () =>
      page
        .locator('[data-design-layer-id="home-hero"][aria-selected="true"]')
        .isVisible()
        .catch(() => false),
    "design-inline-gap-selection",
  );
  const heroGapHandles = homeFrame.locator("[data-design-inline-gap-region]");
  const heroPaddingHandles = homeFrame.locator(
    '[data-design-inline-spacing^="padding-"]',
  );
  check(
    "zero-padding layouts keep one addressable control just inside every edge",
    (await heroPaddingHandles.count()) === 4 &&
      (await heroPaddingHandles.evaluateAll((handles) => {
        const root = handles[0]?.closest("[data-design-inline-spacing-root]");
        if (!(root instanceof HTMLElement)) return false;
        const rootBox = root.getBoundingClientRect();
        const centers = Object.fromEntries(
          handles.map((handle) => {
            const box = handle.getBoundingClientRect();
            return [
              handle.getAttribute("data-design-inline-spacing"),
              { x: box.left + box.width / 2, y: box.top + box.height / 2 },
            ];
          }),
        );
        // A zero padding keeps its tick just inside the edge, clear of the
        // four-pixel resize strip, so it never steals a resize.
        return (
          Math.abs(centers["padding-top"].y - (rootBox.top + 12)) < 1.5 &&
          Math.abs(centers["padding-right"].x - (rootBox.right - 12)) < 1.5 &&
          Math.abs(centers["padding-bottom"].y - (rootBox.bottom - 12)) < 1.5 &&
          Math.abs(centers["padding-left"].x - (rootBox.left + 12)) < 1.5
        );
      })),
  );
  check(
    "a three-child layout exposes one gap line in each inter-item space",
    await waitFor(
      async () => (await heroGapHandles.count()) === 2,
      "design-inline-gap-count",
    ),
  );
  const heroGapHandle = heroGapHandles.first();
  check(
    "non-wrapping flex gap bands span the complete content width",
    await waitFor(async () => {
      const visual = await heroGapHandle
        .locator("[data-design-inline-gap-visual]")
        .boundingBox();
      const widestChild = await runtimeElementBox(
        homeRuntime.locator('[data-oid="home-heading"]'),
      );
      return (
        !!visual &&
        !!widestChild &&
        Math.abs(visual.x - widestChild.x) < 1 &&
        Math.abs(visual.width - widestChild.width) < 1
      );
    }, "design-inline-gap-full-cross-span"),
  );
  const heroGapBox = await heroGapHandle.boundingBox();
  if (heroGapBox) {
    await page.mouse.move(
      heroGapBox.x + heroGapBox.width / 2,
      heroGapBox.y + heroGapBox.height / 2,
    );
    check(
      "gap hover reveals only that inter-item value and hatch",
      (await heroGapHandle
        .locator("[data-design-inline-spacing-value]")
        .evaluate(
          (label) =>
            getComputedStyle(label).getPropertyValue("opacity") === "1",
        )) &&
        (await heroGapHandle
          .locator("[data-design-inline-spacing-highlight]")
          .evaluate(
            (highlight) =>
              getComputedStyle(highlight).getPropertyValue("opacity") === "1",
          )) &&
        (await heroGapHandles
          .nth(1)
          .locator("[data-design-inline-spacing-highlight]")
          .evaluate(
            (highlight) =>
              getComputedStyle(highlight).getPropertyValue("opacity") === "0",
          )),
    );
    await page.mouse.down();
    await page.mouse.move(
      heroGapBox.x + heroGapBox.width / 2,
      heroGapBox.y + heroGapBox.height / 2 + 16,
      { steps: 4 },
    );
    check(
      "gap bands reconcile live child layout while dragging",
      await waitFor(async () => {
        const draggedBox = await heroGapHandle.boundingBox();
        return (
          (await heroGapHandle.textContent()) !== "24" &&
          !!draggedBox &&
          (Math.abs(draggedBox.y - heroGapBox.y) > 2 ||
            Math.abs(draggedBox.height - heroGapBox.height) > 2)
        );
      }, "design-inline-gap-live-geometry"),
    );
    await page.keyboard.press("Escape");
    await page.mouse.up();
    check(
      "Escape restores gap value and rendered inter-item geometry",
      await waitFor(async () => {
        const restoredBox = await heroGapHandle.boundingBox();
        return (
          (await heroGapHandle.textContent()) === "24" &&
          !!restoredBox &&
          Math.abs(restoredBox.y - heroGapBox.y) < 1 &&
          Math.abs(restoredBox.height - heroGapBox.height) < 1
        );
      }, "design-inline-gap-cancel"),
    );
  } else {
    check("gap hover reveals only that inter-item value and hatch", false);
    check("gap bands reconcile live child layout while dragging", false);
    check("Escape restores gap value and rendered inter-item geometry", false);
  }
  await page.locator('[data-design-layer-id="home-heading"]').click();
  await waitFor(
    () =>
      page
        .locator('[data-design-layer-id="home-heading"][aria-selected="true"]')
        .isVisible()
        .catch(() => false),
    "design-authored-padding-restore-heading",
  );
  check(
    "compact editor chrome remains horizontally contained",
    await page.evaluate(() =>
      [
        ...document.querySelectorAll(
          "[data-design-workspace-surface] [data-radix-scroll-area-viewport]",
        ),
      ].every((element) => element.scrollWidth === element.clientWidth),
    ),
  );
  const elementResizeLabels = await homeFrame
    .locator(
      '.zd-design-selection-handle[aria-label^="Resize Make the next move unmistakable. from "]',
    )
    .evaluateAll((buttons) =>
      buttons.map((button) => button.getAttribute("aria-label") ?? ""),
    );
  check(
    "selected elements expose only four corner resize handles",
    elementResizeLabels.length === 4 &&
      elementResizeLabels.every((label) =>
        / from (?:nw|ne|se|sw)$/.test(label),
      ),
    JSON.stringify(elementResizeLabels),
  );
  check(
    "selected elements keep invisible edge strips for mid-edge resizing",
    (await homeFrame
      .locator(
        '[data-design-element-overlay="home-heading"] [data-design-resize-edge]',
      )
      .count()) === 4,
  );
  await homeFrame.locator("[data-design-frame-label]").click();
  await waitFor(
    async () =>
      (await homeFrame
        .locator('.zd-design-selection-handle[aria-label^="Resize "]')
        .count()) === 4,
    "design-frame-corner-handles",
  );
  const frameResizeLabels = await homeFrame
    .locator('.zd-design-selection-handle[aria-label^="Resize "]')
    .evaluateAll((buttons) =>
      buttons.map((button) => button.getAttribute("aria-label") ?? ""),
    );
  check(
    "top-level frame selection exposes only four corner resize handles",
    frameResizeLabels.length === 4 &&
      frameResizeLabels.every((label) => / from (?:nw|ne|se|sw)$/.test(label)),
    JSON.stringify(frameResizeLabels),
  );
  const frameResizeEdges = homeFrame.locator("[data-design-resize-edge]");
  check(
    "every frame edge is an invisible horizontal or vertical resize target",
    (await frameResizeEdges.count()) === 4 &&
      (await frameResizeEdges.evaluateAll((edges) =>
        edges.every((edge) => {
          const handle = edge.getAttribute("data-design-resize-edge");
          const cursor = getComputedStyle(edge).cursor;
          return handle === "n" || handle === "s"
            ? cursor.includes("zd-cursor-resize-90'")
            : (handle === "e" || handle === "w") && cursor.includes("zd-cursor-resize-0'");
        }),
      )),
  );
  await page.locator('[data-design-layer-id="home-heading"]').click();
  await waitFor(
    () =>
      page
        .locator('[data-design-layer-id="home-heading"][aria-selected="true"]')
        .isVisible()
        .catch(() => false),
    "design-heading-reselection-after-frame",
  );
  check(
    "selected elements carry no inline identity or action chrome on canvas",
    (await homeFrame.getByRole("button", { name: /^Duplicate / }).count()) ===
      0 &&
      (await homeFrame.getByRole("button", { name: /^Delete / }).count()) ===
        0 &&
      (await homeFrame
        .getByRole("button", { name: /^Edit text in / })
        .count()) === 0,
  );

  // Property fields (UI components · Property field): hover fills
  // selected-bg, and a text or number field rings while it edits, as in Figma.
  {
    // X and Y are locked while auto layout places the layer.
    const field = page.locator("[data-design-inspector] .zd-inspector-field:has(input:not(:disabled))").first();
    const fieldLook = () =>
      field.evaluate((element) => {
        const probe = document.createElement("div");
        probe.style.background = "var(--selected-bg)";
        element.parentElement.append(probe);
        const highlight = getComputedStyle(probe).backgroundColor;
        probe.remove();
        const style = getComputedStyle(element);
        return { hovered: style.backgroundColor === highlight, ring: style.boxShadow };
      });
    await field.hover();
    await expect.poll(async () => (await fieldLook()).hovered).toBe(true);
    await field.locator("input").first().click();
    await expect.poll(async () => (await fieldLook()).ring).toContain("0px 0px 0px 1px inset");
    // The next tab stop may be a control beside the field; return to it by keyboard.
    await page.keyboard.press("Tab");
    await page.keyboard.press("Shift+Tab");
    await expect
      .poll(() =>
        page.evaluate(() => {
          const focused = document.activeElement?.closest(".zd-inspector-field");
          return focused ? getComputedStyle(focused).boxShadow : "";
        }),
      )
      .toContain("0px 0px 0px 1px inset");
    await page.evaluate(() => document.activeElement?.blur());
    await page.mouse.move(1, 1);
    check("property fields hover in selected-bg and ring while editing, by pointer or keyboard", true);

    // The W/H resizing menu sits over its field, outside it: the pointer on
    // the menu keeps the field hovered, so the fill does not flicker back.
    const sized = page
      .locator("[data-design-inspector] .zd-size-control:has(.zd-size-trigger)")
      .first();
    await sized.locator(".zd-size-trigger").hover();
    await expect
      .poll(() =>
        sized.evaluate((control) => {
          const probe = document.createElement("div");
          probe.style.background = "var(--selected-bg)";
          control.append(probe);
          const highlight = getComputedStyle(probe).backgroundColor;
          probe.remove();
          const field = control.querySelector(".zd-field");
          return getComputedStyle(field).backgroundColor === highlight;
        }),
      )
      .toBe(true);
    await page.mouse.move(1, 1);
    check("a field stays hovered while the pointer is on its trailing menu", true);

    // The Design-tab sheets (Layer tree, Inspector, Property field): owned
    // rows on bg2 with quiet fg3 type icons, a 40px selection header, 12px
    // glyphs on 24px section actions, and a 20px-high in-field sizing word
    // at least as wide as it is tall.
    const sheetLook = await page.evaluate(() => {
      const layers = document.querySelector("[data-design-sidebar-panel]");
      const resolve = (property, value) => {
        const probe = document.createElement("div");
        probe.style[property] = value;
        layers.append(probe);
        const resolved = getComputedStyle(probe)[property];
        probe.remove();
        return resolved;
      };
      const owned = document.createElement("div");
      owned.className = "zd-design-layer-row zd-design-layer-in-selection";
      owned.append(document.createElementNS("http://www.w3.org/2000/svg", "svg"));
      layers.append(owned);
      const ownedFill = getComputedStyle(owned).backgroundColor;
      const iconColor = getComputedStyle(owned.firstChild).color;
      owned.remove();
      const inspector = document.querySelector("[data-design-inspector]");
      return {
        owned: ownedFill === resolve("backgroundColor", "var(--bg2)"),
        icon: iconColor === resolve("color", "var(--fg3)"),
        header: inspector.querySelector("[data-design-inspector-header]").getBoundingClientRect().height,
        glyphs: [...inspector.querySelectorAll(".zd-section-header .zd-icon-button svg")].map(
          (svg) => svg.getBoundingClientRect().width,
        ),
        trigger: (() => {
          const box = inspector.querySelector(".zd-size-trigger")?.getBoundingClientRect();
          return box ? { width: box.width, height: box.height } : null;
        })(),
      };
    });
    check(
      "layer, inspector and field details follow their sheets",
      sheetLook.owned &&
        sheetLook.icon &&
        sheetLook.header === 40 &&
        sheetLook.glyphs.length > 0 &&
        sheetLook.glyphs.every((width) => width === 12) &&
        sheetLook.trigger?.height === 20 &&
        sheetLook.trigger.width >= 20,
      JSON.stringify(sheetLook),
    );
    // A row's visibility action is the 20px inline IconButton.
    const layerRow = page.locator("[data-design-sidebar-panel] [data-design-layer-row]").nth(1);
    await layerRow.hover();
    await expect(layerRow.getByRole("button", { name: /^(Hide|Show) / })).toHaveCSS("width", "20px");
    await page.mouse.move(1, 1);
  }

  const themeEditorTrigger = page.getByRole("button", {
    name: "Open theme editor",
  });
  await themeEditorTrigger.click();
  const themeDialog = page.getByRole("dialog", { name: "Theme editor" });
  check(
    "theme editor opens as a persistent non-modal tool window",
    (await waitFor(
      () => themeDialog.isVisible().catch(() => false),
      "design-theme-dialog",
    )) &&
      (await themeDialog.getAttribute("aria-modal")) === "false" &&
      (await page.locator(".bg-scrim").count()) === 0,
  );
  const themeStartBox = await themeDialog.boundingBox();
  await expect(themeDialog.locator('[data-design-theme-titlebar]')).toHaveCSS("height", "40px");
  // Window titles are 14 semibold like dialog and popover titles.
  await expect(themeDialog.locator('h2')).toHaveCSS("font-size", "14px");
  await expect(themeDialog.locator("h2")).toHaveCSS("font-weight", "500");
  await expect(themeDialog.locator('[data-design-theme-type-filter]')).toHaveCSS("width", "168px");
  await expect(themeDialog.locator('[data-design-theme-toolbar]')).toHaveCSS("height", "40px");
  await expect(themeDialog.locator('[data-slot="dialog-footer"]')).toHaveCount(0);
  await expect(themeDialog.getByRole("button", { name: "Done", exact: true })).toHaveCount(0);
  await expect(themeDialog.locator('[data-design-theme-row]').first()).toHaveCSS("height", "36px");
  // The chosen source and type fill selected-bg, as a selected layer does.
  expect(
    await themeDialog.evaluate((root) => {
      const probe = document.createElement("div");
      probe.style.background = "var(--selected-bg)";
      root.append(probe);
      const highlight = getComputedStyle(probe).backgroundColor;
      probe.remove();
      const pressed = [...root.querySelectorAll('.zd-theme-filter[aria-pressed="true"]')];
      return pressed.length > 0 && pressed.every((row) => getComputedStyle(row).backgroundColor === highlight);
    }),
  ).toBe(true);
  // Variable names read as code (mono 12), and the theme being edited is a
  // pressed toggle on the shared selected fill.
  expect(
    await themeDialog.evaluate((root) => {
      const probe = document.createElement("div");
      probe.style.background = "var(--selected-bg)";
      root.append(probe);
      const selected = getComputedStyle(probe).backgroundColor;
      probe.remove();
      const name = getComputedStyle(root.querySelector(".zd-theme-token-name"));
      const mode = root.querySelector('.zd-theme-mode[aria-pressed="true"]');
      return {
        mono: /mono/i.test(name.fontFamily) && name.fontSize === "12px",
        mode: Boolean(mode) && getComputedStyle(mode).backgroundColor === selected,
      };
    }),
  ).toEqual({ mono: true, mode: true });
  const themeClose = themeDialog.getByRole("button", { name: "Close theme editor", exact: true });
  // The shared Dialog close: the 24px compact IconButton.
  await expect(themeClose).toHaveCSS("width", "24px");
  await expect(themeClose).toHaveCSS("height", "24px");
  await expect(themeClose).toHaveCSS("border-radius", "6px");
  await expect(themeClose.locator("svg")).toHaveCSS("width", "12px");
  await expect(themeClose.locator("svg")).toHaveCSS("height", "12px");
  check(
    "theme editor places its close button 6px from the right edge of its 40px window header",
    await themeDialog.evaluate((element) => {
      const close = element.querySelector('button[aria-label="Close theme editor"]');
      const closeBox = close.getBoundingClientRect();
      const header = close.closest('[data-design-theme-titlebar]');
      const headerBox = header.getBoundingClientRect();
      const titleBox = element.querySelector("h2").getBoundingClientRect();
      return titleBox.right < closeBox.left && Math.abs(headerBox.right - closeBox.right - 6) < 1;
    }),
  );
  const themeDragHandle = themeDialog.getByRole("button", {
    name: "Move theme editor",
  });
  const themeDragBox = await themeDragHandle.boundingBox();
  if (!themeStartBox || !themeDragBox) {
    throw new Error("theme editor drag geometry is unavailable");
  }
  await page.mouse.move(
    themeDragBox.x + themeDragBox.width / 2,
    themeDragBox.y + themeDragBox.height / 2,
  );
  await page.mouse.down();
  await page.mouse.move(
    themeDragBox.x + themeDragBox.width / 2 + 44,
    themeDragBox.y + themeDragBox.height / 2 + 28,
  );
  await page.mouse.up();
  const themeMovedBox = await themeDialog.boundingBox();
  check(
    "theme editor can be dragged and remains viewport constrained",
    !!themeMovedBox &&
      themeMovedBox.x > themeStartBox.x + 30 &&
      themeMovedBox.y > themeStartBox.y + 16 &&
      themeMovedBox.x >= 0 &&
      themeMovedBox.y >= 0 &&
      themeMovedBox.x + themeMovedBox.width <= 1440 &&
      themeMovedBox.y + themeMovedBox.height <= 900,
  );
  await themeDragHandle.focus();
  await themeDragHandle.press("ArrowRight");
  await themeDragHandle.press("Shift+ArrowDown");
  const themeKeyboardBox = await themeDialog.boundingBox();
  check(
    "theme window supports keyboard movement from its title bar",
    !!themeKeyboardBox && !!themeMovedBox &&
      themeKeyboardBox.x === themeMovedBox.x + 4 &&
      themeKeyboardBox.y === themeMovedBox.y + 16,
  );
  check(
    "inspector remains interactive while the theme editor stays open",
    (await page.getByRole("button", { name: "Export PNG" }).isEnabled()) &&
      (await themeDialog.isVisible()),
  );
  await page.locator('[data-design-layer-id="home-copy"]').click();
  check(
    "Layers remain interactive while the theme editor stays open",
    (await waitFor(
      () =>
        page
          .locator('[data-design-layer-id="home-copy"][aria-selected="true"]')
          .isVisible()
          .catch(() => false),
      "design-theme-nonmodal-layers",
    )) && (await themeDialog.isVisible()),
  );
  const marqueeResetLayer = page.locator(
    '[data-design-layer-id="home-heading"]',
  );
  await marqueeResetLayer.click();
  await waitFor(
    () =>
      page
        .locator('[data-design-layer-id="home-heading"][aria-selected="true"]')
        .isVisible()
        .catch(() => false),
    "design-theme-restore-heading",
  );
  const zoomBeforeThemeInteraction = await styleZoomButton.textContent();
  await styleZoomButton.click();
  await page.getByRole("menuitem", { name: "Zoom in", exact: true }).click();
  check(
    "canvas tooling remains interactive while the theme editor stays open",
    (await waitFor(
      async () =>
        (await styleZoomButton.textContent()) !== zoomBeforeThemeInteraction &&
        (await styleZoomMenu.count()) === 0,
      "design-theme-nonmodal-canvas",
    )) && (await themeDialog.isVisible()),
  );
  await styleZoomButton.click();
  await page.getByRole("menuitem", { name: "Zoom out", exact: true }).click();
  await waitFor(
    async () => (await styleZoomMenu.count()) === 0,
    "design-style-zoom-menu-close",
  );
  check(
    "theme editor exposes a Base and named-mode matrix",
    (await themeDialog.getByText("Base", { exact: true }).count()) >= 2 &&
      (await themeDialog
        .getByRole("button", { name: "Dark", exact: true })
        .count()) === 1,
  );
  const inheritedThemeValue = themeDialog.locator(
    '[data-design-theme-inherited="true"]',
  );
  check(
    "named modes distinguish inherited token values from explicit overrides",
    (await inheritedThemeValue.count()) > 0 &&
      (await inheritedThemeValue.first().inputValue()) === "" &&
      (
        await inheritedThemeValue.first().getAttribute("placeholder")
      ) === "4px" &&
      (await inheritedThemeValue
        .first()
        .evaluate((element) => getComputedStyle(element).backgroundColor)) ===
        "rgba(0, 0, 0, 0)",
  );
  const themeValue = themeDialog.locator("[data-design-theme-value]").first();
  const themeOverride = themeDialog.getByRole("textbox", { name: /^--accent Dark (inherited )?value$/ });
  const themeOverrideBefore = await themeOverride.inputValue();
  await themeOverride.fill("");
  await expect(themeOverride).not.toHaveAttribute("data-design-theme-inherited", "true");
  await themeOverride.press("Tab");
  await expect(themeOverride).toHaveValue(themeOverrideBefore);
  await expect(themeOverride).not.toHaveAttribute("data-design-theme-inherited", "true");
  check("clearing a theme override restores it on blur instead of implying deletion", true);
  const themeAccentName = themeDialog.getByText("--accent", { exact: true });
  const themeAccentBase = themeDialog.getByRole("textbox", { name: "--accent Base value", exact: true });
  await themeAccentName.focus();
  await themeAccentName.press("Tab");
  await expect(themeAccentBase).toBeFocused();
  await themeAccentBase.press("Tab");
  await expect(themeOverride).toBeFocused();
  const themeReset = themeOverride.locator("..").getByRole("button", { name: "Reset to Base", exact: true });
  // Reset is the 20px overlay on the value's end (Theme editor sheet).
  await expect(themeReset).toHaveCSS("width", "20px");
  await expect(themeReset).toHaveCSS("height", "20px");
  await expect(themeReset).toHaveCSS("opacity", "1");
  await expect(themeOverride).toHaveAttribute("aria-keyshortcuts", /Alt\+Enter/);
  await themeOverride.press("Shift+Tab");
  await expect(themeAccentBase).toBeFocused();
  await themeAccentBase.press("Shift+Tab");
  await expect(themeAccentName).toBeFocused();
  check("Tab traverses variable name, Base, and mode values in both directions", true);
  await inheritedThemeValue.first().focus();
  await expect(page.getByRole("tooltip", { name: "Inherits Base", exact: true })).toBeVisible();
  await expect(inheritedThemeValue.first().locator("..").getByRole("button", { name: "Reset to Base", exact: true })).toHaveCount(0);
  check("inherited cells expose Inherits Base without a reset action", true);
  const themeValueVisual =
    (await themeValue.count()) > 0
      ? await themeValue.evaluate((element) => {
          const style = getComputedStyle(element.closest(".zd-field"));
          return {
            background: style.backgroundColor,
            borderWidth: style.borderWidth,
          };
        })
      : null;
  check(
    "theme values use an applied fill without permanent borders",
    !!themeValueVisual &&
      themeValueVisual.background !== "rgba(0, 0, 0, 0)" &&
      themeValueVisual.borderWidth === "0px",
  );
  const themeScrollViewport = themeDialog
    .locator("[data-design-theme-scroll] [data-radix-scroll-area-viewport]")
    .first();
  const canvasWorld = page.locator("[data-design-canvas-world]");
  const worldTransformBeforeThemeScroll =
    await canvasWorld.getAttribute("style");
  const themeScrollTopBefore = await themeScrollViewport.evaluate(
    (element) => element.scrollTop,
  );
  await themeScrollViewport.hover();
  await page.mouse.wheel(0, 480);
  await page.waitForTimeout(100);
  check(
    "theme scrolling is contained and never pans the canvas",
    (await themeScrollViewport.evaluate(
      (element, before) => element.scrollTop > before,
      themeScrollTopBefore,
    )) &&
      (await canvasWorld.getAttribute("style")) ===
        worldTransformBeforeThemeScroll,
  );
  await themeDialog.getByRole("button", { name: "Dark", exact: true }).click();
  const themePreviewApplied = await waitFor(
    () =>
      homeRuntime
        .locator("html")
        .getAttribute("data-zd-theme")
        .then((theme) => theme === "dark")
        .catch(() => false),
    "design-theme-preview",
  );
  check(
    "theme mode previews inside the live frame runtime",
    themePreviewApplied,
    `mode=${await themeDialog.getByLabel("Preview theme").textContent()} attr=${await homeRuntime.locator("html").getAttribute("data-zd-theme")}`,
  );
  await themeDialog.getByRole("button", { name: "Paste CSS" }).click();
  await themeDialog
    .getByLabel("CSS variables to import")
    .fill(
      ':root { --accent: rebeccapurple; }\n[data-theme="dark"] { --accent: mediumpurple; }',
    );
  check(
    "theme editor parses pasted CSS variables before import",
    await themeDialog
      .getByText("1 variable · 1 theme", { exact: true })
      .isVisible()
      .catch(() => false),
  );
  await themeDialog.getByRole("button", { name: "Cancel", exact: true }).click();
  const themeFilters = themeDialog.locator('[data-design-theme-type-filter]');
  await themeFilters.getByRole("button", { name: "Color", exact: true }).click();
  check(
    "theme type rail filters the matrix without hiding mode controls",
    (await themeDialog.locator('[data-design-theme-row]').count()) === 1 &&
      (await themeDialog.getByRole("button", { name: "Dark", exact: true }).isVisible()),
  );
  await themeFilters.getByRole("button", { name: "All", exact: true }).click();
  const themeSearch = themeDialog.getByRole("textbox", { name: "Search theme variables" });
  await themeSearch.fill("space-20");
  check(
    "theme search filters variable names",
    (await themeDialog.locator('[data-design-theme-row]').count()) === 1 &&
      (await themeDialog.getByText("--space-20", { exact: true }).isVisible()),
  );
  await themeSearch.fill("");
  const themeSizeValue = themeDialog.getByRole("textbox", { name: "--space-1 Base value", exact: true });
  await themeSizeValue.focus();
  await themeSizeValue.press("ArrowUp");
  await expect(themeSizeValue).toHaveValue("5px");
  await themeSizeValue.press("Shift+ArrowDown");
  await expect(themeSizeValue).toHaveValue("-5px");
  await themeSizeValue.press("Escape");
  check(
    "theme numeric drafts step in ones and tens and Escape restores the value",
    (await themeSizeValue.inputValue()) === "4px" && (await themeDialog.isVisible()),
  );
  // Theme names: Escape cancels a rename; Enter saves the name, keeping the id.
  const darkMode = themeDialog.getByRole("button", { name: "Dark", exact: true });
  await darkMode.dblclick();
  const renameDark = themeDialog.getByRole("textbox", { name: "Rename Dark", exact: true });
  await expect(renameDark).toBeFocused();
  await renameDark.fill("Night");
  await renameDark.press("Escape");
  await expect(renameDark).toHaveCount(0);
  check(
    "Escape cancels a theme rename without saving it",
    (await page.evaluate(() => window.__zerosHarnessDesignThemeUpdates?.length ?? -1)) === 0 &&
      (await darkMode.isVisible()) &&
      (await themeDialog.isVisible()),
  );
  await darkMode.focus();
  await darkMode.press("F2");
  await expect(renameDark).toBeFocused();
  await renameDark.fill("Night");
  await renameDark.press("Enter");
  const nightMode = themeDialog.getByRole("button", { name: "Night", exact: true });
  await expect(nightMode).toBeVisible();
  check(
    "renaming a theme saves its name and keeps its id",
    JSON.stringify(await page.evaluate(() => window.__zerosHarnessDesignThemeUpdates)) ===
      JSON.stringify([{ id: "dark", label: "Night" }]),
  );
  // Restore the name the remaining checks use.
  await nightMode.focus();
  await nightMode.press("F2");
  const renameNight = themeDialog.getByRole("textbox", { name: "Rename Night", exact: true });
  await renameNight.fill("Dark");
  await renameNight.press("Enter");
  await expect(darkMode).toBeVisible();
  await themeDialog.getByRole("button", { name: "Add theme", exact: true }).click();
  const newThemeName = themeDialog.getByRole("textbox", { name: "New theme name" });
  await expect(newThemeName).toBeFocused();
  await newThemeName.fill("contrast");
  const themeScrollLeftBefore = await themeScrollViewport.evaluate((element) => element.scrollLeft);
  const themeNameHeadingLeft = await themeDialog.getByRole("columnheader", { name: "Name", exact: true }).evaluate((element) => element.getBoundingClientRect().left);
  const worldBeforeHorizontalThemeScroll = await canvasWorld.getAttribute("style");
  await themeScrollViewport.hover();
  await page.mouse.wheel(240, 0);
  check(
    "wide theme matrices scroll horizontally while Name stays pinned and the canvas stays still",
    (await waitFor(
      () => themeScrollViewport.evaluate((element, before) => element.scrollLeft > before, themeScrollLeftBefore),
      "design-theme-horizontal-scroll",
    )) &&
      (await themeDialog.getByRole("columnheader", { name: "Name", exact: true }).evaluate((element) => element.getBoundingClientRect().left)) === themeNameHeadingLeft &&
      (await canvasWorld.getAttribute("style")) === worldBeforeHorizontalThemeScroll,
  );
  await newThemeName.press("Escape");
  check(
    "Escape cancels an inline theme draft without closing the tool window",
    (await newThemeName.count()) === 0 && (await themeDialog.isVisible()),
  );
  await themeDialog.getByRole("button", { name: "New variable", exact: true }).click();
  const newVariableName = themeDialog.getByRole("textbox", { name: "Variable name" });
  await expect(newVariableName).toBeFocused();
  await newVariableName.press("Escape");
  check(
    "Escape cancels an inline variable draft without closing the tool window",
    (await newVariableName.count()) === 0 && (await themeDialog.isVisible()),
  );
  await themeDialog.getByRole("button", { name: "Close theme editor", exact: true }).click();
  await waitFor(
    async () => !(await themeDialog.isVisible().catch(() => false)),
    "design-theme-close",
  );
  check(
    "theme editor returns focus to its canvas tool",
    await waitFor(
      () =>
        themeEditorTrigger.evaluate(
          (element) => document.activeElement === element,
        ),
      "design-theme-focus-return",
    ),
  );
  check(
    "Style inspector exposes PNG export",
    await page.getByRole("button", { name: "Export PNG" }).isEnabled(),
  );
  check(
    "stage, undo, and redo are keyboard-only in the Style inspector",
    (await page.getByRole("button", { name: "Save designs" }).count()) === 0 &&
      (await page.getByRole("button", { name: "Undo design edit" }).count()) ===
        0 &&
      (await page.getByRole("button", { name: "Redo design edit" }).count()) ===
        0,
  );
  check(
    "design inspector has no Data or pull request surface",
    (await page.locator("[data-design-inspector]").getByRole("tab", { name: "Data", exact: true }).count()) ===
      0 &&
      (await page
        .getByRole("button", { name: "Open PR #42", exact: true })
        .count()) === 0 &&
      (await page.getByRole("button", { name: "Create PR" }).count()) === 0,
  );

  // One Enter is one source write. The colour picker used to commit from its
  // own key handler and then blur — and blur commits too — so a single keypress
  // authored the same value twice and one undo left it in place.
  await page.getByRole("button", { name: "Edit fill" }).click();
  const textColorInput = page.getByRole("textbox", {
    name: "Fill value",
  });
  const beforeTextColorCommit = await page.evaluate(
    () => window.__zerosHarnessStyleMutationSources?.length ?? 0,
  );
  await textColorInput.fill("rgb(7, 8, 9)");
  await textColorInput.press("Enter");
  await waitFor(
    async () =>
      (await page.evaluate(
        () => window.__zerosHarnessStyleMutationSources?.length ?? 0,
      )) > beforeTextColorCommit,
    "design-text-color-commit",
  );
  await page.waitForTimeout(400);
  const textColorWrites =
    (await page.evaluate(
      () => window.__zerosHarnessStyleMutationSources?.length ?? 0,
    )) - beforeTextColorCommit;
  check(
    "committing a colour with Enter writes the source exactly once",
    textColorWrites === 1,
    `writes=${textColorWrites}`,
  );
  // Closing by an outside click takes focus from the field, so the value
  // arrives once by blur and once by the close flush; the same interaction must
  // still be one write.
  const beforeDoneCommit = await page.evaluate(
    () => window.__zerosHarnessStyleMutationSources?.length ?? 0,
  );
  await textColorInput.fill("rgb(10, 11, 12)");
  await inspectorHeader.click();
  await waitFor(
    async () =>
      (await page.evaluate(
        () => window.__zerosHarnessStyleMutationSources?.length ?? 0,
      )) > beforeDoneCommit,
    "design-text-color-done",
  );
  await page.waitForTimeout(400);
  const doneWrites =
    (await page.evaluate(
      () => window.__zerosHarnessStyleMutationSources?.length ?? 0,
    )) - beforeDoneCommit;
  check(
    "closing a colour popover by clicking outside writes the source exactly once",
    doneWrites === 1,
    `writes=${doneWrites}`,
  );
  // The outside click already closed the popover; Escape now would select the
  // heading's parent, as it does on the canvas.

  await page.getByRole("button", { name: "Edit fill" }).click();
  const fillInput = page.getByRole("textbox", { name: "Fill value" });
  const selectedHeading = homeRuntime.locator('[data-oid="home-heading"]');
  const authoredFill = await selectedHeading.evaluate((element) =>
    element.style.getPropertyValue("color"),
  );
  await fillInput.fill("rgb(1, 2, 3)");
  await page.waitForTimeout(150);
  check(
    "a typed fill value stays a draft until it is committed",
    (await selectedHeading.evaluate((element) =>
      element.style.getPropertyValue("color"),
    )) === authoredFill,
  );
  await fillInput.press("Enter");
  const stylePreviewApplied = await waitFor(
    () =>
      selectedHeading
        .evaluate(
          (element) =>
            element.style.getPropertyValue("color") === "rgb(1, 2, 3)",
        )
        .catch(() => false),
    "design-style-preview-applied",
  );
  check(
    "a committed style edit applies inside the live frame runtime",
    stylePreviewApplied,
    `inline=${await selectedHeading.evaluate((element) => element.style.getPropertyValue("color"))}`,
  );
  await fillInput.fill(authoredFill);
  await fillInput.press("Enter");
  await waitFor(
    () =>
      selectedHeading
        .evaluate(
          (element, expected) =>
            element.style.getPropertyValue("color") === expected,
          authoredFill,
        )
        .catch(() => false),
    "design-style-preview-restore",
  );
  await fillInput.fill("rgb(4, 5, 6)");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(100);
  check(
    "Escape leaves an uncommitted inspector draft with nothing to undo",
    await waitFor(
      () =>
        selectedHeading
          .evaluate(
            (element, expected) =>
              element.style.getPropertyValue("color") === expected,
            authoredFill,
          )
          .catch(() => false),
      "design-style-preview-escape",
    ),
  );
  if (!(await expandStyleSection("Transform", { keepOpen: true }))) {
    await page.getByRole("button", { name: "Edit transform" }).click();
  }
  const transformInput = page.getByLabel("Transform CSS value");
  await transformInput.press("ControlOrMeta+A");
  await transformInput.press("Backspace");
  await transformInput.pressSequentially("rotate(12deg)");
  check(
    "transform CSS input preserves an in-progress authored expression",
    (await transformInput.inputValue()) === "rotate(12deg)",
  );
  await page.waitForTimeout(150);
  check(
    "a half-typed transform never reaches the element",
    (await selectedHeading.evaluate((element) =>
      element.style.getPropertyValue("transform"),
    )) === "",
  );
  await transformInput.press("Enter");
  const transformCommitted = await waitFor(
    () =>
      selectedHeading
        .evaluate(
          (element) =>
            element.style.getPropertyValue("transform") === "rotate(12deg)",
        )
        .catch(() => false),
    "design-transform-preview",
  );
  check(
    "committed transform CSS expressions apply to the selected runtime element",
    transformCommitted,
    transformCommitted
      ? ""
      : JSON.stringify({
          heading: await selectedHeading
            .evaluate((element) => ({
              style: element.getAttribute("style"),
              generation: window.__zerosDesignSourceVersion,
            }))
            .catch(() => null),
          parent: await page.evaluate(() => ({
            selected: Array.from(
              document.querySelectorAll(
                '[data-design-layer-id][aria-selected="true"]',
              ),
              (el) => el.getAttribute("data-design-layer-id"),
            ),
            overlays: Array.from(
              document.querySelectorAll("[data-design-selected-element]"),
              (el) => ({
                node: el.getAttribute("data-design-element-overlay"),
                generation: el.getAttribute(
                  "data-design-overlay-source-version",
                ),
              }),
            ),
            errors: Array.from(
              document.querySelectorAll("[data-sonner-toast]"),
              (el) => el.textContent,
            ),
            operations:
              window.__zerosHarnessDesignShortcutOperations?.slice(-12),
            transformInput: !!document.querySelector(
              '[aria-label="Transform CSS value"]',
            ),
          })),
        }),
  );
  await transformInput.press("ControlOrMeta+A");
  await transformInput.press("Backspace");
  await transformInput.press("Enter");
  check(
    "clearing transform CSS returns the element upright",
    await waitFor(
      () =>
        selectedHeading
          .evaluate((element) =>
            ["", "none"].includes(element.style.getPropertyValue("transform")),
          )
          .catch(() => false),
      "design-transform-clear",
    ),
  );
  check(
    "design advisories stay out of the style editor",
    (await page.locator("[data-design-lint-review]").count()) === 0,
  );
  check(
    "style keyframe actions stay unavailable until Motion mode opens",
    (await page
      .locator("[data-design-inspector]")
      .getByRole("button", { name: /^Animate /i })
      .count()) === 0,
  );

  await page.getByRole("button", { name: "Toggle motion timeline" }).click();
  const motionTimeline = page.getByRole("region", { name: "Motion timeline" });
  check(
    "motion opens as a persistent canvas timeline",
    await motionTimeline.isVisible(),
  );
  check(
    "motion starts with a readable Add property control and no empty footer",
    (await motionTimeline
      .getByLabel("Motion property")
      .getAttribute("placeholder")) === "Add property" &&
      (await motionTimeline.getByLabel("Motion property").inputValue()) ===
        "" &&
      (await motionTimeline
        .getByText(/No motion on this layer|Inspector diamonds|tokens\.css/)
        .count()) === 0 &&
      (await motionTimeline.getByLabel("Selected keyframe time").count()) === 0,
  );
  check(
    "motion uses a 240px panel, 28px fields, and a single aligned lane grid",
    await motionTimeline.evaluate((element) => {
      const time = element.querySelector('[aria-label="Motion current time"]');
      const ruler = element.querySelector('[aria-label="Motion time ruler"]');
      const lane = element.querySelector("[data-motion-track]");
      if (!time || !ruler || !lane) return false;
      const timeStyle = getComputedStyle(time);
      return (
        element.getBoundingClientRect().height === 240 &&
        time.getBoundingClientRect().height === 28 &&
        ruler.getBoundingClientRect().height === 28 &&
        lane.getBoundingClientRect().height === 32 &&
        timeStyle.fontSize === "13px" &&
        !timeStyle.fontFamily.toLowerCase().includes("mono") &&
        Math.abs(
          ruler.getBoundingClientRect().left -
            lane.getBoundingClientRect().left,
        ) < 1 &&
        Math.abs(
          ruler.getBoundingClientRect().width -
            lane.getBoundingClientRect().width,
        ) < 1 &&
        element.scrollWidth === element.clientWidth
      );
    }),
  );
  await motionTimeline.getByLabel("Motion property").fill("not a property");
  await motionTimeline.getByLabel("Motion property").press("Enter");
  check(
    "invalid motion properties show an inline error without a toast",
    (await motionTimeline
      .getByLabel("Motion property")
      .getAttribute("aria-invalid")) === "true" &&
      (await page
        .locator("[data-sonner-toast]")
        .filter({ hasText: "Enter a valid CSS property." })
        .count()) === 0 &&
      (await motionTimeline.locator(".zd-design-motion-keyframe").count()) ===
        0,
  );
  await motionTimeline.getByLabel("Motion property").fill("");
  const motionResizeHandle = motionTimeline.getByRole("separator", {
    name: "Resize motion timeline",
  });
  await motionResizeHandle.press("ArrowUp");
  await motionResizeHandle.press("Shift+ArrowUp");
  check(
    "motion height supports 8px and 32px keyboard increments",
    (await motionResizeHandle.getAttribute("aria-valuenow")) === "280" &&
      (await motionResizeHandle.getAttribute("aria-orientation")) ===
        "horizontal" &&
      (await motionResizeHandle.boundingBox()).height === 6,
  );
  await motionResizeHandle.press("ArrowDown");
  await motionResizeHandle.press("Shift+ArrowDown");
  // The tools ease to their new height just above the handle; press it once
  // they have arrived.
  await page
    .locator("[data-design-canvas-tools-rail]")
    .evaluate((rail) => Promise.all(rail.getAnimations().map((animation) => animation.finished)));
  const motionResizeBounds = await motionResizeHandle.boundingBox();
  await page.mouse.move(
    motionResizeBounds.x + motionResizeBounds.width / 2,
    motionResizeBounds.y + 3,
  );
  await page.mouse.down();
  await page.mouse.move(
    motionResizeBounds.x + motionResizeBounds.width / 2,
    motionResizeBounds.y - 85,
    { steps: 4 },
  );
  check(
    "dragging motion height moves the tools immediately through the canvas variable",
    await motionTimeline.evaluate(async (element) => {
      // Pointer gestures coalesce their last sample into the next frame. Read
      // that frame's geometry rather than racing the pending paint callback.
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const root = element.offsetParent;
      const toolbar = root.querySelector('[aria-label="Canvas tools"]');
      const rail = root.querySelector("[data-design-canvas-tools-rail]");
      const railBox = rail.getBoundingClientRect();
      const toolbarBox = toolbar.getBoundingClientRect();
      return (
        element.getBoundingClientRect().height === 328 &&
        root.style.getPropertyValue("--zeros-design-motion-height") ===
          "328px" &&
        root.hasAttribute("data-design-motion-resizing") &&
        getComputedStyle(rail).transitionProperty === "none" &&
        Math.abs(element.getBoundingClientRect().top - railBox.bottom - 8) < 1 &&
        Math.abs(toolbarBox.y + toolbarBox.height / 2 -
          (railBox.y + railBox.height / 2)) < 1
      );
    }),
  );
  await page.mouse.up();
  await motionTimeline.getByLabel("Close motion timeline").click();
  await page.getByRole("button", { name: "Toggle motion timeline" }).click();
  check(
    "motion height persists across closing and reopening",
    (await motionResizeHandle.getAttribute("aria-valuenow")) === "328" &&
      (await page.evaluate(() =>
        localStorage.getItem("zeros.design.motion-timeline-height"),
      )) === "328",
  );
  const restoredMotionResizeBounds = await motionResizeHandle.boundingBox();
  await page.mouse.move(
    restoredMotionResizeBounds.x + restoredMotionResizeBounds.width / 2,
    restoredMotionResizeBounds.y + 3,
  );
  await page.mouse.down();
  await page.mouse.move(
    restoredMotionResizeBounds.x + restoredMotionResizeBounds.width / 2,
    -1000,
  );
  check(
    "motion height is capped at 480px or 60 percent of the canvas",
    await motionTimeline.evaluate(
      async (element) => {
        await new Promise((resolve) => requestAnimationFrame(resolve));
        return element.getBoundingClientRect().height ===
          Math.min(480, Math.floor(element.offsetParent.clientHeight * 0.6));
      },
    ),
  );
  await page.mouse.move(
    restoredMotionResizeBounds.x + restoredMotionResizeBounds.width / 2,
    2000,
  );
  await page.mouse.up();
  check(
    "motion height has a 160px floor and restores toolbar transitions after dragging",
    (await motionResizeHandle.getAttribute("aria-valuenow")) === "160" &&
      (await page.locator("[data-design-motion-resizing]").count()) === 0,
  );
  await motionResizeHandle.press("Shift+ArrowUp");
  await motionResizeHandle.press("Shift+ArrowUp");
  await motionResizeHandle.press("ArrowUp");
  await motionResizeHandle.press("ArrowUp");
  await motionTimeline.getByLabel("More motion settings").click();
  check(
    "secondary motion controls remain available in a focused settings popover",
    (await page.getByLabel("Animation name").isVisible()) &&
      (await page.getByLabel("Animation delay").isVisible()) &&
      (await page.getByLabel("Animation iterations").isVisible()) &&
      (await page.getByLabel("Animation direction").isVisible()) &&
      (await page.getByLabel("Animation fill mode").isVisible()),
  );
  await page.keyboard.press("Escape");
  check(
    "motion settings dismiss without closing the timeline",
    (await waitFor(
      () => page.getByLabel("Animation name").isHidden(),
      "design-motion-settings-dismiss",
    )) && (await motionTimeline.isVisible()),
  );
  check(
    "a new layer starts with no inherited or placeholder keyframes",
    (await motionTimeline.locator(".zd-design-motion-keyframe").count()) ===
      0 &&
      (await motionTimeline.getByPlaceholder("Add property").isVisible()) &&
      (await motionTimeline
        .getByRole("button", { name: "Play motion preview" })
        .isDisabled()) &&
      (await motionTimeline.getByLabel("Animation duration").inputValue()) ===
        "300",
  );
  await page.getByRole("button", { name: /^Animate opacity$/i }).click();
  check(
    "inspector diamonds create node-local draggable keyframes",
    await waitFor(
      async () =>
        (await motionTimeline
          .getByRole("button", { name: /opacity keyframe at/ })
          .count()) === 2,
      "design-motion-first-track",
    ),
  );
  const firstOpacityKeyframe = motionTimeline
    .getByRole("button", { name: /opacity keyframe at/ })
    .first();
  await firstOpacityKeyframe.click();
  await firstOpacityKeyframe.press("ArrowRight");
  check(
    "keyboard arrows retime a focused keyframe",
    (await motionTimeline
      .getByRole("button", { name: /opacity keyframe at 1%/ })
      .count()) === 1,
  );
  await motionTimeline
    .getByRole("button", { name: /opacity keyframe at 1%/ })
    .press("Home");
  const deleteSelectedKeyframe = motionTimeline.getByRole("button", {
    name: "Delete selected keyframe",
  });
  check(
    "endpoint keyframes can be deleted",
    await deleteSelectedKeyframe.isEnabled(),
  );
  await deleteSelectedKeyframe.click();
  check(
    "deleting an endpoint removes that exact keyframe",
    (await motionTimeline
      .getByRole("button", { name: /opacity keyframe at/ })
      .count()) === 1,
  );
  await motionTimeline
    .getByRole("button", { name: "Clear motion draft" })
    .click();
  await waitFor(
    async () =>
      (await motionTimeline.locator(".zd-design-motion-keyframe").count()) ===
      0,
    "design-motion-draft-clear",
  );
  await page.getByRole("button", { name: /^Animate opacity$/i }).click();
  await waitFor(
    async () =>
      (await motionTimeline
        .getByRole("button", { name: /opacity keyframe at/ })
        .count()) === 2,
    "design-motion-track-restore",
  );
  const motionTrackRow = motionTimeline
    .locator("[data-design-motion-track-row]")
    .first();
  const motionTrackVisual =
    (await motionTrackRow.count()) > 0
      ? await motionTrackRow.evaluate((element) => {
          const style = getComputedStyle(element);
          return {
            background: style.backgroundColor,
            borderBottomWidth: style.borderBottomWidth,
          };
        })
      : null;
  check(
    "selected motion tracks use a quiet fill without a box",
    !!motionTrackVisual &&
      motionTrackVisual.background !== "rgba(0, 0, 0, 0)" &&
      motionTrackVisual.borderBottomWidth === "0px",
  );
  check(
    "motion ruler uses effect-local millisecond timing",
    (
      await motionTimeline.getByLabel("Motion time ruler").textContent()
    )?.includes("300 ms"),
  );
  const motionDurationBeforeHotCommit =
    motionTimeline.getByLabel("Animation duration");
  await motionDurationBeforeHotCommit.fill("450ms");
  await page.locator('[data-design-layer-id="home-copy"]').click();
  await waitFor(
    () =>
      page
        .locator('[data-design-layer-id="home-copy"][aria-selected="true"]')
        .isVisible()
        .catch(() => false),
    "design-motion-draft-other-layer",
  );
  await page.locator('[data-design-layer-id="home-heading"]').click();
  check(
    "unsaved motion survives a layer selection round trip",
    await waitFor(
      async () =>
        (await motionTimeline.getByLabel("Animation duration").inputValue()) ===
        "450",
      "design-motion-draft-selection-round-trip",
    ),
  );
  await page.evaluate(() => {
    const iframe = document.querySelector(
      '[data-design-frame="home.html"] iframe',
    );
    const styleEditor = document.querySelector("[data-design-style-editor]");
    const timeline = document.querySelector('[aria-label="Motion timeline"]');
    const frame = iframe?.closest('[data-design-frame="home.html"]');
    const selection = frame?.querySelector(
      "[data-design-element-overlay].zd-design-selection-outline",
    );
    if (
      !(iframe instanceof HTMLIFrameElement) ||
      !frame ||
      !selection ||
      !styleEditor ||
      !timeline
    ) {
      throw new Error("The hot-generation identity surfaces are unavailable.");
    }
    let iframeLoads = 0;
    iframe.addEventListener("load", () => {
      iframeLoads += 1;
    });
    window.__zerosDesignHotIdentity = {
      iframe,
      frame,
      selection,
      styleEditor,
      timeline,
      iframeLoads: () => iframeLoads,
    };
  });
  const adoptedSourceVersion = await page.evaluate(() =>
    window.__zerosHarnessCommitStyleGeneration(),
  );
  const hotGenerationStable = await waitFor(
    () =>
      page.evaluate(
        ({ nextSourceVersion }) => {
          const identity = window.__zerosDesignHotIdentity;
          const iframe = document.querySelector(
            '[data-design-frame="home.html"] iframe',
          );
          return (
            !!identity &&
            iframe === identity.iframe &&
            iframe?.closest('[data-design-frame="home.html"]') ===
              identity.frame &&
            identity.selection.isConnected &&
            identity.frame.querySelector(
              "[data-design-element-overlay].zd-design-selection-outline",
            ) === identity.selection &&
            document.querySelector("[data-design-style-editor]") ===
              identity.styleEditor &&
            document.querySelector('[aria-label="Motion timeline"]') ===
              identity.timeline &&
            document.querySelector("[data-design-lint-review]") === null &&
            identity.iframeLoads() === 0 &&
            iframe?.getAttribute("data-design-source-version") ===
              nextSourceVersion &&
            iframe?.getAttribute("data-design-document-source-version") !==
              nextSourceVersion
          );
        },
        { nextSourceVersion: adoptedSourceVersion },
      ),
    "design-hot-generation-stability",
  );
  const hotGenerationDiagnostic = await page.evaluate(
    ({ nextSourceVersion }) => {
      const identity = window.__zerosDesignHotIdentity;
      const iframe = document.querySelector(
        '[data-design-frame="home.html"] iframe',
      );
      return {
        iframeIdentity: iframe === identity?.iframe,
        frameIdentity:
          iframe?.closest('[data-design-frame="home.html"]') ===
          identity?.frame,
        selectionIdentity:
          identity?.selection.isConnected === true &&
          identity?.frame.querySelector(
            "[data-design-element-overlay].zd-design-selection-outline",
          ) === identity?.selection,
        editorIdentity:
          document.querySelector("[data-design-style-editor]") ===
          identity?.styleEditor,
        timelineIdentity:
          document.querySelector('[aria-label="Motion timeline"]') ===
          identity?.timeline,
        advisoryHidden:
          document.querySelector("[data-design-lint-review]") === null,
        iframeLoads: identity?.iframeLoads() ?? null,
        source: iframe?.getAttribute("data-design-source-version") ?? null,
        documentSource:
          iframe?.getAttribute("data-design-document-source-version") ?? null,
        expectedSource: nextSourceVersion,
      };
    },
    { nextSourceVersion: adoptedSourceVersion },
  );
  check(
    "style commits keep canvas, inspector, and motion draft continuously mounted",
    hotGenerationStable &&
      hotGenerationDiagnostic.frameIdentity &&
      hotGenerationDiagnostic.selectionIdentity &&
      (await motionDurationBeforeHotCommit.inputValue()) === "450",
    JSON.stringify(hotGenerationDiagnostic),
  );
  await page.evaluate(() => {
    const iframe = document.querySelector(
      '[data-design-frame="home.html"] iframe',
    );
    const frame = iframe?.closest('[data-design-frame="home.html"]');
    const hotIdentity = window.__zerosDesignHotIdentity;
    if (!(iframe instanceof HTMLIFrameElement) || !frame || !hotIdentity) {
      throw new Error("The structural-generation surfaces are unavailable.");
    }
    let running = true;
    let incomingLoads = 0;
    let sawDualDocumentBuffers = false;
    let maxDocumentBuffers = 0;
    let outgoingStayedConnectedUntilReady = true;
    let incomingBecameReady = false;
    let sawRasterCover = false;
    let selectionDisconnected = false;
    const observeBuffers = () => {
      const buffers = Array.from(frame.querySelectorAll("iframe"));
      maxDocumentBuffers = Math.max(maxDocumentBuffers, buffers.length);
      const incoming = buffers.find(
        (candidate) =>
          candidate.getAttribute("data-design-document-buffer") === "incoming",
      );
      if (buffers.length === 2 && incoming) sawDualDocumentBuffers = true;
      if (
        incoming?.hasAttribute("data-design-document-ready") &&
        incoming.getAttribute("data-design-document-buffer") === "incoming"
      ) {
        incomingBecameReady = true;
      }
      if (!incomingBecameReady && !iframe.isConnected) {
        outgoingStayedConnectedUntilReady = false;
      }
      if (frame.querySelector("[data-design-frame-transition-cover]")) {
        sawRasterCover = true;
      }
      if (
        !hotIdentity.selection.isConnected ||
        frame.querySelector(
          "[data-design-element-overlay].zd-design-selection-outline",
        ) !== hotIdentity.selection
      ) {
        selectionDisconnected = true;
      }
    };
    const observer = new MutationObserver(observeBuffers);
    observer.observe(frame, {
      attributes: true,
      attributeFilter: [
        "data-design-document-buffer",
        "data-design-document-ready",
      ],
      childList: true,
      subtree: true,
    });
    const sample = () => {
      if (!running) return;
      observeBuffers();
      requestAnimationFrame(sample);
    };
    frame.addEventListener(
      "load",
      (event) => {
        if (
          event.target instanceof HTMLIFrameElement &&
          event.target !== iframe
        ) {
          incomingLoads += 1;
        }
      },
      true,
    );
    observeBuffers();
    requestAnimationFrame(sample);
    window.__zerosDesignStructuralIdentity = {
      iframe,
      frame,
      styleEditor: hotIdentity.styleEditor,
      timeline: hotIdentity.timeline,
      selection: hotIdentity.selection,
      incomingLoads: () => incomingLoads,
      sawDualDocumentBuffers: () => sawDualDocumentBuffers,
      maxDocumentBuffers: () => maxDocumentBuffers,
      outgoingStayedConnectedUntilReady: () =>
        outgoingStayedConnectedUntilReady,
      sawRasterCover: () => sawRasterCover,
      selectionDisconnected: () => selectionDisconnected,
      stop: () => {
        running = false;
        observer.disconnect();
      },
    };
  });
  const structuralSourceVersion = await page.evaluate(() =>
    window.__zerosHarnessCommitStructuralGeneration(),
  );
  const structuralGenerationReady = await waitFor(
    () =>
      page.evaluate(
        ({ nextSourceVersion }) => {
          const identity = window.__zerosDesignStructuralIdentity;
          const iframe = document.querySelector(
            '[data-design-frame="home.html"] iframe',
          );
          return (
            !!identity &&
            iframe !== identity.iframe &&
            iframe?.getAttribute("data-design-source-version") ===
              nextSourceVersion &&
            iframe?.getAttribute("data-design-document-source-version") ===
              nextSourceVersion &&
            iframe?.getAttribute("data-design-document-buffer") ===
              "displayed" &&
            iframe?.hasAttribute("data-design-document-ready") &&
            identity.selection.getAttribute(
              "data-design-overlay-source-version",
            ) === nextSourceVersion &&
            !identity.frame.querySelector(
              "[data-design-frame-transition-cover]",
            )
          );
        },
        { nextSourceVersion: structuralSourceVersion },
      ),
    "design-structural-generation-ready",
  );
  const structuralGenerationDiagnostic = await page.evaluate(() => {
    const identity = window.__zerosDesignStructuralIdentity;
    const currentIframe = document.querySelector(
      '[data-design-frame="home.html"] iframe[data-design-document-buffer="displayed"]',
    );
    const diagnostic = {
      outgoingReplaced: currentIframe !== identity?.iframe,
      outgoingDisconnected: identity?.iframe.isConnected === false,
      editorIdentity:
        document.querySelector("[data-design-style-editor]") ===
        identity?.styleEditor,
      timelineIdentity:
        document.querySelector('[aria-label="Motion timeline"]') ===
        identity?.timeline,
      reviewIdentity:
        document.querySelector("[data-design-lint-review]") === null,
      incomingLoads: identity?.incomingLoads() ?? null,
      sawDualDocumentBuffers: identity?.sawDualDocumentBuffers() ?? false,
      maxDocumentBuffers: identity?.maxDocumentBuffers() ?? null,
      outgoingStayedConnectedUntilReady:
        identity?.outgoingStayedConnectedUntilReady() ?? false,
      sawRasterCover: identity?.sawRasterCover() ?? false,
      selectionIdentity:
        identity?.selection.isConnected === true &&
        identity?.frame.querySelector(
          "[data-design-element-overlay].zd-design-selection-outline",
        ) === identity?.selection,
      selectionDisconnected: identity?.selectionDisconnected() ?? true,
    };
    identity?.stop();
    return diagnostic;
  });
  check(
    "structural commits keep confirmed pixels and editor chrome continuously visible",
    structuralGenerationReady &&
      structuralGenerationDiagnostic.outgoingReplaced &&
      structuralGenerationDiagnostic.outgoingDisconnected &&
      structuralGenerationDiagnostic.editorIdentity &&
      structuralGenerationDiagnostic.timelineIdentity &&
      structuralGenerationDiagnostic.reviewIdentity &&
      structuralGenerationDiagnostic.selectionIdentity &&
      !structuralGenerationDiagnostic.selectionDisconnected &&
      structuralGenerationDiagnostic.incomingLoads === 1 &&
      structuralGenerationDiagnostic.sawDualDocumentBuffers &&
      structuralGenerationDiagnostic.maxDocumentBuffers === 2 &&
      structuralGenerationDiagnostic.outgoingStayedConnectedUntilReady &&
      !structuralGenerationDiagnostic.sawRasterCover &&
      (await motionDurationBeforeHotCommit.inputValue()) === "450",
    JSON.stringify(structuralGenerationDiagnostic),
  );
  await page.getByRole("button", { name: "Animate W", exact: true }).click();
  check(
    "inspector diamonds create a valid persistent motion track",
    await waitFor(
      async () =>
        (await motionTimeline
          .getByRole("button", { name: /width keyframe at/ })
          .count()) === 2,
      "design-motion-inspector-keyframe",
    ),
  );
  await expandStyleSection("Transform");
  await page
    .getByRole("button", {
      name: /^(Animate transform|Add transform keyframe at the playhead)$/,
    })
    .click();
  const transformKeyframeValue = motionTimeline.getByLabel(
    "transform keyframe value",
  );
  await transformKeyframeValue.fill("translateY(64px)");
  await transformKeyframeValue.press("Enter");
  // An animated property's diamond takes the Motion accent. A utility class
  // cannot set it: the unlayered Design recipe outranks Tailwind's layer.
  const activeDiamond = page.getByRole("button", {
    name: "Add transform keyframe at the playhead",
    exact: true,
  });
  await expect
    .poll(() =>
      activeDiamond.evaluate((button) => {
        const probe = document.createElement("div");
        probe.style.color = "var(--design-selection-stroke)";
        button.parentElement.append(probe);
        const accent = getComputedStyle(probe).color;
        probe.remove();
        return getComputedStyle(button).color === accent;
      }),
    )
    .toBe(true);
  check("an animated property's diamond takes the Motion accent", true);
  const motionPathPoints = page.locator("[data-design-motion-path-point]");
  check(
    "style-editor diamonds expose selectable canvas motion paths",
    await waitFor(
      async () => (await motionPathPoints.count()) === 2,
      "design-motion-canvas-path",
    ),
  );
  await page.getByRole("button", { name: "Seek motion to 450ms" }).click();
  const soughtMotionTime = await waitFor(
    async () =>
      (await motionTimeline.getByLabel("Motion current time").inputValue()) ===
      "450",
    "design-motion-canvas-seek",
  );
  check(
    "canvas motion points seek the exact timeline time",
    soughtMotionTime,
    await motionTimeline.getByLabel("Motion current time").inputValue(),
  );
  const motionPreset = motionTimeline.getByLabel("Motion preset");
  await motionPreset.click();
  await page.getByRole("option", { name: "Pulse", exact: true }).click();
  check(
    "motion presets create editable multi-point tracks",
    (await motionTimeline
      .getByRole("button", { name: /transform keyframe at/ })
      .count()) === 3 &&
      (await motionTimeline.getByLabel("Animation duration").inputValue()) ===
        "600" &&
      (await motionPreset.textContent())?.includes("Pulse"),
  );
  const animationEasing = motionTimeline.getByLabel("Animation easing");
  for (const label of [
    "Linear",
    "Ease",
    "Ease in",
    "Ease out",
    "Ease in out",
    "Spring-ish",
    "Smooth",
    "Steps",
  ]) {
    await motionTimeline.getByLabel("Choose easing curve").click();
    await page.getByRole("menuitemradio", { name: label, exact: true }).click();
    check(
      `motion easing selects ${label} with a friendly field value`,
      (await animationEasing.inputValue()) === label &&
        (await animationEasing.getAttribute("aria-invalid")) === "false" &&
        (await motionPreset.textContent())?.includes("Preset"),
    );
  }
  await animationEasing.fill("steps(5, end)");
  check(
    "motion easing accepts editable CSS timing functions and marks a preset customized",
    (await animationEasing.inputValue()) === "steps(5, end)" &&
      (await motionPreset.textContent())?.includes("Preset"),
  );
  await animationEasing.fill("spring(1, 100, 10)");
  check(
    "invalid non-CSS easing cannot be saved",
    (await animationEasing.getAttribute("aria-invalid")) === "true" &&
      (await motionTimeline
        .getByRole("button", { name: "Save", exact: true })
        .isDisabled()),
  );
  await animationEasing.fill("steps(5, end)");
  await animationEasing.press("Enter");
  await page.setViewportSize({ width: 900, height: 700 });
  await motionTimeline.getByLabel("More motion settings").click();
  const compactMotionSettings = page.locator("[data-design-motion-settings]");
  check(
    "narrow motion canvases move editable timing into settings",
    (await compactMotionSettings
      .getByLabel("Animation duration")
      .inputValue()) === "600" &&
      (await compactMotionSettings
        .getByLabel("Animation easing")
        .inputValue()) === "steps(5, end)" &&
      (await motionTimeline.getByLabel("Animation duration").count()) === 0,
  );
  await compactMotionSettings.getByLabel("Choose easing curve").click();
  await page
    .getByRole("menuitemradio", { name: "Ease out", exact: true })
    .click();
  check(
    "choosing a curve inside compact settings preserves the open popover",
    (await compactMotionSettings.isVisible()) &&
      (await compactMotionSettings
        .getByLabel("Animation easing")
        .inputValue()) === "Ease out",
  );
  await compactMotionSettings
    .getByLabel("Animation easing")
    .fill("steps(5, end)");
  await compactMotionSettings.getByLabel("Animation easing").press("Enter");
  await page.keyboard.press("Escape");
  await motionTimeline
    .getByRole("button", { name: /transform keyframe at 50%/ })
    .click();
  check(
    "narrow motion headers and selected keyframes fit without horizontal scrolling",
    await motionTimeline.evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      const ruler = element
        .querySelector('[aria-label="Motion time ruler"]')
        ?.getBoundingClientRect();
      const controls = [...element.querySelectorAll("input, button")].filter(
        (control) => control.getBoundingClientRect().width > 0,
      );
      return (
        element.scrollWidth === element.clientWidth &&
        !!ruler &&
        controls.every((control) => {
          const rect = control.getBoundingClientRect();
          return rect.left >= bounds.left && rect.right <= bounds.right;
        }) &&
        [...element.querySelectorAll("[data-motion-track]")].every((lane) => {
          const rect = lane.getBoundingClientRect();
          return (
            Math.abs(rect.left - ruler.left) < 1 &&
            Math.abs(rect.width - ruler.width) < 1
          );
        })
      );
    }),
  );
  const motionPanelWidth = (await floatingPanel.boundingBox()).width;
  for (const width of [560, 720, 800, 900]) {
    // The timeline keeps an 8px left inset and an 8px gap beside the panel,
    // which floats 8px inside the canvas.
    await page.setViewportSize({ width: width + motionPanelWidth + 24, height: 900 });
    check(
      `motion controls fit a ${width}px timeline container`,
      await motionTimeline.evaluate((element, expectedWidth) => {
        const header = element.querySelector(".zd-motion-header");
        return (
          Math.abs(element.getBoundingClientRect().width - expectedWidth) < 1 &&
          element.scrollWidth === element.clientWidth &&
          header.scrollWidth === header.clientWidth
        );
      }, width),
    );
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  check(
    "expanding the canvas restores timing controls with the same draft",
    (await motionTimeline.getByLabel("Animation duration").inputValue()) ===
      "600" && (await animationEasing.inputValue()) === "steps(5, end)",
  );
  await motionTimeline
    .getByRole("button", { name: "Close motion timeline" })
    .click();
  await page.getByRole("button", { name: "Text tool" }).click();
  check(
    "Text tool enters insertion mode with an I-beam cursor",
    (await page
      .getByRole("button", { name: "Text tool" })
      .getAttribute("aria-pressed")) === "true" &&
      (
        await page
          .getByLabel("Design canvas")
          .evaluate((element) => getComputedStyle(element).cursor)
      ).includes("zd-cursor-text"),
  );
  const inlineHeadingOverlay = homeFrame.locator(
    "[data-design-selected-element]",
  );
  const inlineHeadingBox = await inlineHeadingOverlay.boundingBox();
  if (!inlineHeadingBox) {
    throw new Error("Selected heading overlay has no bounds");
  }
  await page.mouse.click(
    inlineHeadingBox.x + inlineHeadingBox.width / 2,
    inlineHeadingBox.y + inlineHeadingBox.height / 2,
  );
  const inlineText = page.getByLabel(/^Edit text for /);
  check(
    "Text-tool click on existing text opens the inline editor",
    await waitFor(
      () => inlineText.isVisible().catch(() => false),
      "design-inline-text-ready",
    ),
  );
  await page.keyboard.type("!");
  const runtimeHeading = homeFrame
    .frameLocator('iframe[data-design-document-buffer="displayed"]')
    .locator('[data-oid="home-heading"]');
  check(
    "inline keystrokes mirror into the painted runtime immediately",
    await waitFor(
      async () =>
        (await runtimeHeading.textContent().catch(() => ""))?.endsWith("!") ===
        true,
      "design-inline-text-live-preview",
    ),
  );
  await page.keyboard.press("Escape");
  check(
    "Escape closes inline text editor",
    await waitFor(
      async () => !(await inlineText.isVisible().catch(() => false)),
      "design-inline-text-escape",
    ),
  );
  check(
    "Escape keeps the typed runtime text, like blur",
    await waitFor(
      async () =>
        (await runtimeHeading.textContent().catch(() => "")) ===
        "Make the next move unmistakable.!",
      "design-inline-text-escape-commit",
    ),
  );
  // Escape keeps typed text. Put the authored text back through the same
  // editor, so the rest of this scenario starts from the text it expects.
  const removeTypedInlineText = async (overlay, runtime, text, label) => {
    const box = await overlay.boundingBox();
    if (!box) throw new Error(`${label}: overlay has no bounds`);
    await page.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2);
    await inlineText.waitFor({ state: "visible" });
    // Replace the whole draft: a committed multiline edit does not come back
    // as the same character count that was typed.
    await inlineText.evaluate((editor) => {
      const range = document.createRange();
      range.selectNodeContents(editor);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    });
    await page.keyboard.insertText(text);
    await page.keyboard.press("ControlOrMeta+Enter");
    return waitFor(async () => {
      if (await inlineText.isVisible().catch(() => false)) return false;
      return (await runtime.textContent().catch(() => "")) === text;
    }, label);
  };
  check(
    "retyping the authored text and committing restores the runtime text",
    await removeTypedInlineText(inlineHeadingOverlay, runtimeHeading,
      "Make the next move unmistakable.", "design-inline-text-restore"),
  );
  check(
    "escaping inline text returns to the Select tool",
    (await page
      .getByRole("button", { name: "Select" })
      .getAttribute("aria-pressed")) === "true" &&
      (await page
        .getByRole("button", { name: "Text tool" })
        .getAttribute("aria-pressed")) === "false",
  );

  // Text-tool targeting refreshes semantic geometry from the runtime. Re-read
  // the selected overlay so this exercises the visible text rather than an
  // earlier motion-preview coordinate or an edge resize hit target.
  const selectedHeadingBox = await inlineHeadingOverlay.boundingBox();
  if (!selectedHeadingBox) {
    throw new Error("Selected heading overlay has no refreshed bounds");
  }
  await page.mouse.click(
    selectedHeadingBox.x + selectedHeadingBox.width / 2,
    selectedHeadingBox.y + selectedHeadingBox.height * 0.4,
  );
  const singleClickState = {
    editorVisible: await inlineText.isVisible().catch(() => false),
    resizeHandleCount: await homeFrame
      .locator('.zd-design-selection-handle[aria-label^="Resize "]')
      .count(),
    selectedNode: await homeFrame
      .locator("[data-design-selected-element]")
      .getAttribute("data-design-element-overlay")
      .catch(() => null),
  };
  check(
    "a single click keeps text selected without entering text edit mode",
    !singleClickState.editorVisible && singleClickState.resizeHandleCount === 4,
    JSON.stringify(singleClickState),
  );
  // Earlier geometry checks deliberately authored a fixed height. Structural
  // reloads now retain those edits, so establish auto height explicitly for
  // this reflow case through the same mutation lane as the inspector.
  await page.evaluate(async () => {
    const { updateDesignNodeStylesCached, designWorkspaceSnapshotCache } =
      await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-cache.ts");
    const workspaceId = "ws_design_harness";
    const frame = designWorkspaceSnapshotCache
      .getSnapshot(workspaceId)
      .data.frames.find((item) => item.file === "home.html");
    await updateDesignNodeStylesCached(workspaceId, {
      frame: frame.file,
      sourceVersion: frame.sourceVersion,
      nodeId: "home-heading",
      styles: { height: "auto" },
    });
  });
  const headingEastResize = inlineHeadingOverlay.locator(
    '[data-design-resize-edge="e"]',
  );
  const headingEastResizeBox = await headingEastResize.boundingBox();
  const headingRuntimeBeforeResize = await runtimeElementBox(runtimeHeading);
  if (!headingEastResizeBox || !headingRuntimeBeforeResize) {
    throw new Error("Text resize geometry is unavailable");
  }
  await page.mouse.move(
    headingEastResizeBox.x + headingEastResizeBox.width / 2,
    headingEastResizeBox.y + headingEastResizeBox.height / 2,
  );
  await page.mouse.down();
  await page.mouse.move(
    headingEastResizeBox.x + headingEastResizeBox.width / 2 - 180,
    headingEastResizeBox.y + headingEastResizeBox.height / 2,
    { steps: 4 },
  );
  check(
    "horizontal text resize reflows auto-height without a stale clipping box",
    await waitFor(async () => {
      const runtime = await runtimeElementBox(runtimeHeading);
      const overlay = await inlineHeadingOverlay.boundingBox();
      return (
        !!runtime &&
        !!overlay &&
        runtime.height > headingRuntimeBeforeResize.height + 20 &&
        Math.abs(runtime.height - overlay.height) < 2
      );
    }, "design-text-horizontal-reflow"),
  );
  await page.evaluate(() => {
    window.dispatchEvent(
      new PointerEvent("pointercancel", { pointerId: 1, bubbles: true }),
    );
  });
  await page.mouse.up();
  await waitFor(async () => {
    const restored = await runtimeElementBox(runtimeHeading);
    return (
      !!restored &&
      Math.abs(restored.width - headingRuntimeBeforeResize.width) < 1 &&
      Math.abs(restored.height - headingRuntimeBeforeResize.height) < 1
    );
  }, "design-text-horizontal-reflow-cancel");
  await page.mouse.dblclick(
    selectedHeadingBox.x + selectedHeadingBox.width / 2,
    selectedHeadingBox.y + selectedHeadingBox.height * 0.4,
  );
  check(
    "double-clicking text enters inline editing from Select mode",
    await waitFor(
      () => inlineText.isVisible().catch(() => false),
      "design-inline-text-double-click",
    ),
  );
  check(
    "text edit mode replaces transform handles with one clean editing boundary",
    await waitFor(async () => {
      // The boundary is a shadow: an outline's width rounds up before zoom.
      const boundary = await inlineText.evaluate(
        (editor) => getComputedStyle(editor).boxShadow,
      );
      const runtimePaint = await runtimeHeading.evaluate((heading) => ({
        color: getComputedStyle(heading).color,
        fill: getComputedStyle(heading).webkitTextFillColor,
      }));
      return (
        (await homeFrame.locator(".zd-design-selection-handle").count()) ===
          0 &&
        boundary.includes("rgb(68, 137, 255)") &&
        runtimePaint.color !== "rgba(0, 0, 0, 0)" &&
        runtimePaint.fill === "rgba(0, 0, 0, 0)"
      );
    }, "design-inline-text-clean-boundary"),
  );
  const headingBeforeCommit = (await inlineText.textContent()) ?? "";
  // Hold one preview reply while further keystrokes queue behind it. Release
  // it when the incoming runtime registers, before its displayed-buffer swap.
  // The old edit must never suppress glyphs in that replacement document.
  await page.evaluate(async () => {
    const { designFrameRuntime } = await import(
      "/apps/desktop/src/renderer/platform/bridge/design-frame-runtime.ts"
    );
    const runtime = designFrameRuntime("ws_design_harness", "home.html");
    const preview = runtime.previewText.bind(runtime);
    const state = { waiting: false, released: false, beforeDisplay: false };
    window.__zerosTextPreviewHandoff = state;
    let release;
    let held = false;
    const pending = new Promise((resolve) => { release = resolve; });
    runtime.previewText = async (...args) => {
      const result = await preview(...args);
      if (!held) {
        held = true;
        state.waiting = true;
        await pending;
      }
      return result;
    };
    const frame = document.querySelector('[data-design-frame="home.html"]');
    const observer = new MutationObserver(() => {
      const next = designFrameRuntime("ws_design_harness", "home.html");
      if (!next || next === runtime) return;
      const displayed = frame.querySelector('iframe[data-design-document-buffer="displayed"]');
      state.beforeDisplay = displayed?.dataset.designDocumentSourceVersion !== next.sourceVersion;
      state.released = true;
      // Escape can arrive after the transaction saved but before its incoming
      // buffer paints. That cannot tear down the committed glyph owner early.
      const editor = document.querySelector('[data-design-inline-text-editor]');
      state.escapeDispatched = !!editor;
      editor?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      observer.disconnect();
      runtime.previewText = preview;
      release();
    });
    observer.observe(frame, { subtree: true, childList: true, attributes: true });
  });
  const headingSuffix = " edited once";
  await page.keyboard.type(headingSuffix);
  await expect.poll(() => page.evaluate(() =>
    window.__zerosTextPreviewHandoff.waiting && !window.__zerosTextPreviewHandoff.released,
  )).toBe(true);
  const committedHeading = `${headingBeforeCommit}${headingSuffix}`;
  check(
    "double-click editing keeps the host glyph and caret visibly paintable",
    await waitFor(async () => {
      const state = await inlineText.evaluate((editor) => ({
        text: editor.innerText,
        color: getComputedStyle(editor).color,
        fill: getComputedStyle(editor).webkitTextFillColor,
      }));
      return (
        state.text === committedHeading &&
        state.color !== "rgba(0, 0, 0, 0)" &&
        state.fill !== "rgba(0, 0, 0, 0)"
      );
    }, "design-inline-text-visible-draft"),
  );
  await page.evaluate(() => {
    const displayed = document.querySelector(
      '[data-design-frame="home.html"] iframe[data-design-document-buffer="displayed"]',
    );
    const initialSource = displayed?.getAttribute(
      "data-design-document-source-version",
    );
    const state = {
      initialSource,
      blankBeforeSwap: false,
      duplicateAfterSwap: false,
      completed: false,
    };
    window.__zerosTextCommitHandoff = state;
    const sample = () => {
      if (state.completed) return;
      const currentDisplayed = document.querySelector(
        '[data-design-frame="home.html"] iframe[data-design-document-buffer="displayed"]',
      );
      const source = currentDisplayed?.getAttribute(
        "data-design-document-source-version",
      );
      const editor = document.querySelector("[data-design-inline-text-editor]");
      const editorPainted =
        editor instanceof HTMLElement &&
        getComputedStyle(editor).visibility !== "hidden" &&
        getComputedStyle(editor).display !== "none" &&
        getComputedStyle(editor).webkitTextFillColor !== "rgba(0, 0, 0, 0)" &&
        getComputedStyle(editor).color !== "rgba(0, 0, 0, 0)";
      if (source === state.initialSource && !editor) {
        state.blankBeforeSwap = true;
      }
      if (source && source !== state.initialSource) {
        state.duplicateAfterSwap = editorPainted;
        state.completed = true;
        return;
      }
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
  await page.keyboard.press("ControlOrMeta+Enter");
  const textCommitHandoffPassed = await waitFor(async () => {
    const handoff = await page.evaluate(() => window.__zerosTextCommitHandoff);
    return Boolean(
      handoff?.completed &&
      !handoff.blankBeforeSwap &&
      !handoff.duplicateAfterSwap &&
      !(await inlineText.isVisible().catch(() => false)),
    );
  }, "design-inline-text-commit-handoff");
  const textCommitHandoff = await page.evaluate(
    () => window.__zerosTextCommitHandoff,
  );
  check(
    "Cmd/Ctrl+Enter hands committed text between buffers without blank or duplicate paint",
    textCommitHandoffPassed,
    JSON.stringify(textCommitHandoff),
  );
  check(
    "queued text preview replies are released before the replacement paints",
    await page.evaluate(() => window.__zerosTextPreviewHandoff.released && window.__zerosTextPreviewHandoff.beforeDisplay),
  );
  check(
    "Escape during a text save preserves visible glyphs until the replacement paints",
    textCommitHandoffPassed && await page.evaluate(() => window.__zerosTextPreviewHandoff.escapeDispatched),
  );
  check(
    "committed text has one visible runtime owner and no cloned host line",
    await waitFor(async () => {
      if ((await runtimeHeading.count()) !== 1) return false;
      const state = await runtimeHeading.evaluate((heading) => ({
        text: heading.textContent,
        color: getComputedStyle(heading).color,
        fill: getComputedStyle(heading).webkitTextFillColor,
      }));
      return (
        state.text === committedHeading &&
        state.color !== "rgba(0, 0, 0, 0)" &&
        state.fill !== "rgba(0, 0, 0, 0)"
      );
    }, "design-inline-text-committed-owner"),
  );
  const committedHeadingBox = await inlineHeadingOverlay.boundingBox();
  if (!committedHeadingBox) {
    throw new Error("Committed heading overlay has no bounds");
  }
  await page.mouse.dblclick(
    committedHeadingBox.x + committedHeadingBox.width / 2,
    committedHeadingBox.y + committedHeadingBox.height * 0.4,
  );
  check(
    "reopening committed text restores its complete visible draft",
    await waitFor(async () => {
      if (!(await inlineText.isVisible().catch(() => false))) return false;
      const state = await inlineText.evaluate((editor) => ({
        text: editor.innerText,
        color: getComputedStyle(editor).color,
      }));
      return (
        state.text === committedHeading && state.color !== "rgba(0, 0, 0, 0)"
      );
    }, "design-inline-text-reopen-visible"),
  );
  await page.keyboard.type(" again");
  check(
    "reopened text accepts the first and subsequent keystrokes exactly once",
    await waitFor(
      async () =>
        (await inlineText.textContent()) === `${committedHeading} again`,
      "design-inline-text-reopen-type",
    ),
  );
  await inlineText.evaluate((editor) => {
    const transfer = new DataTransfer();
    transfer.setData("text/plain", " pasted\nonce");
    transfer.setData("text/html", "<b>must not become markup</b>");
    editor.dispatchEvent(
      new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: transfer,
      }),
    );
  });
  const pastedHeading = `${committedHeading} again pasted\nonce`;
  check(
    "plain-text paste preserves line breaks without cloning rich markup",
    await waitFor(async () => {
      const state = await inlineText.evaluate((editor) => ({
        text: editor.innerText,
        boldChildren: editor.querySelectorAll("b").length,
      }));
      return state.text === pastedHeading && state.boldChildren === 0;
    }, "design-inline-text-plain-paste"),
  );
  await page.keyboard.press("Enter");
  await page.keyboard.type("next line");
  check(
    "multiline editing inserts one intentional line exactly once",
    await waitFor(
      async () =>
        (await inlineText.evaluate((editor) => editor.innerText)) ===
        `${pastedHeading}\nnext line`,
      "design-inline-text-multiline",
    ),
  );
  await page.keyboard.press("Escape");
  check(
    "Escape after multiline editing keeps every typed and pasted line",
    await waitFor(async () => {
      if (await inlineText.isVisible().catch(() => false)) return false;
      const text = (await runtimeHeading.textContent().catch(() => "")) ?? "";
      return text.startsWith(`${committedHeading} again pasted`) && text.endsWith("next line");
    }, "design-inline-text-multiline-escape-commit"),
  );
  check(
    "retyping the committed text after a multiline edit restores the exact source text",
    await removeTypedInlineText(inlineHeadingOverlay, runtimeHeading,
      committedHeading, "design-inline-text-multiline-cancel"),
  );

  const imeHeadingBox = await inlineHeadingOverlay.boundingBox();
  if (!imeHeadingBox) {
    throw new Error("IME heading overlay has no bounds");
  }
  await page.mouse.dblclick(
    imeHeadingBox.x + imeHeadingBox.width / 2,
    imeHeadingBox.y + imeHeadingBox.height * 0.4,
  );
  await inlineText.waitFor({ state: "visible" });
  const imeHeading = `${committedHeading} 構`;
  await inlineText.evaluate((editor, text) => {
    editor.dispatchEvent(
      new CompositionEvent("compositionstart", {
        bubbles: true,
        data: "",
      }),
    );
    editor.textContent = text;
    editor.dispatchEvent(
      new InputEvent("input", {
        bubbles: true,
        data: "構",
        inputType: "insertCompositionText",
        isComposing: true,
      }),
    );
  }, imeHeading);
  await page.getByLabel("Design canvas").focus();
  await inlineText.evaluate((editor) => {
    editor.dispatchEvent(
      new CompositionEvent("compositionend", {
        bubbles: true,
        data: "構",
      }),
    );
  });
  check(
    "IME completion after a composition-time blur commits once without losing text",
    await waitFor(async () => {
      if (await inlineText.isVisible().catch(() => false)) return false;
      return (
        (await runtimeHeading.count()) === 1 &&
        (await runtimeHeading.textContent()) === imeHeading
      );
    }, "design-inline-text-ime-blur"),
  );

  await page.locator('[data-design-layer-id="home-action"]').click();
  const actionOverlay = page.locator(
    '[data-design-element-overlay="home-action"]',
  );
  const actionOverlayBox = await actionOverlay.boundingBox();
  if (!actionOverlayBox) throw new Error("Action text overlay has no bounds");
  const runtimeAction = homeFrame
    .frameLocator('iframe[data-design-document-buffer="displayed"]')
    .locator('[data-oid="home-action"]');
  const actionTextBeforeEdit = (await runtimeAction.textContent()) ?? "";
  await page.mouse.dblclick(
    actionOverlayBox.x + actionOverlayBox.width / 2,
    actionOverlayBox.y + actionOverlayBox.height / 2,
  );
  await inlineText.waitFor({ state: "visible" });
  const actionEditorBeforeType = await inlineText.boundingBox();
  const actionRuntimeBeforeType = await runtimeElementBox(runtimeAction);
  if (!actionEditorBeforeType || !actionRuntimeBeforeType) {
    throw new Error("Action text edit geometry is unavailable");
  }
  const actionEditZoom = (await readCanvasTransform()).zoom;
  const actionSuffix = " — coordinate every launch decision clearly";
  await page.keyboard.type(actionSuffix);
  let intrinsicTextDiagnostic = null;
  check(
    "intrinsic-width text grows on one line without a cloned wrapped copy",
    await waitFor(async () => {
      const editorBox = await inlineText.boundingBox();
      const runtimeBox = await runtimeElementBox(runtimeAction);
      intrinsicTextDiagnostic = {
        editorBox,
        runtimeBox,
        actionEditorBeforeType,
        actionRuntimeBeforeType,
        editorText: await inlineText.evaluate((editor) => editor.innerText),
        runtimeText: await runtimeAction.textContent(),
      };
      return Boolean(
        editorBox &&
        runtimeBox &&
        editorBox.width > actionEditorBeforeType.width + 100 * actionEditZoom &&
        runtimeBox.width >
          actionRuntimeBeforeType.width + 100 * actionEditZoom &&
        Math.abs(editorBox.width - runtimeBox.width) < 2 &&
        Math.abs(editorBox.height - runtimeBox.height) < 2 &&
        (await inlineText.evaluate((editor) => editor.innerText)) ===
          `${actionTextBeforeEdit}${actionSuffix}`,
      );
    }, "design-inline-text-intrinsic-width"),
    JSON.stringify(intrinsicTextDiagnostic),
  );
  await page.keyboard.press("Escape");
  await waitFor(
    () => inlineText.isHidden().catch(() => true),
    "design-inline-text-intrinsic-cancel",
  );
  check(
    "Escape keeps intrinsic-width text on its one typed line",
    await waitFor(
      async () => (await runtimeAction.textContent().catch(() => "")) === `${actionTextBeforeEdit}${actionSuffix}`,
      "design-inline-text-intrinsic-escape-commit",
    ),
  );
  check(
    "retyping the authored line restores intrinsic-width text exactly",
    await removeTypedInlineText(actionOverlay, runtimeAction,
      actionTextBeforeEdit, "design-inline-text-intrinsic-cancel-restored"),
  );

  await page.getByRole("button", { name: "Text tool" }).click();
  const frameToolBox = await homeFrame.boundingBox();
  if (!frameToolBox) throw new Error("Home frame has no bounds");
  await page.mouse.move(
    frameToolBox.x + frameToolBox.width * 0.72,
    frameToolBox.y + frameToolBox.height * 0.72,
  );
  await page.mouse.down();
  await page.mouse.move(
    frameToolBox.x + frameToolBox.width * 0.88,
    frameToolBox.y + frameToolBox.height * 0.82,
  );
  await page.mouse.up();
  const newInlineText = page.getByLabel("New canvas text");
  check(
    "Text-tool drag creates a fixed text box and starts typing immediately",
    await waitFor(
      () => newInlineText.isVisible().catch(() => false),
      "design-new-inline-text",
    ),
  );
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "Text tool" }).click();
  await page.mouse.click(
    frameToolBox.x + frameToolBox.width * 0.92,
    frameToolBox.y + frameToolBox.height * 0.5,
  );
  const flowInlineText = page.getByLabel("New canvas text");
  await flowInlineText.waitFor({ state: "visible" });
  await page.keyboard.type("Flow label");
  await page.keyboard.press("ControlOrMeta+Enter");
  const flowRuntimeText = homeFrame
    .frameLocator('iframe[data-design-document-buffer="displayed"]')
    .locator('[data-oid^="text-"]');
  check(
    "text added to a flex frame participates in layout by default",
    await waitFor(async () => {
      if ((await flowRuntimeText.count()) !== 1) return false;
      return flowRuntimeText.evaluate(
        (node) =>
          node.parentElement?.getAttribute("data-oid") === "home-main" &&
          getComputedStyle(node).position !== "absolute",
      );
    }, "design-flow-text-commit"),
  );
  await page.locator('[data-design-layer-id="home-heading"]').click();

  const canvasBounds = await page.getByLabel("Design canvas").boundingBox();
  if (!canvasBounds) throw new Error("Design canvas has no bounds");
  const emptyCanvasPoint = await designCanvasPoint(page, { empty: true });
  await page.getByRole("button", { name: "Text tool" }).click();
  await page.mouse.click(emptyCanvasPoint.x, emptyCanvasPoint.y);
  const looseCanvasText = page.getByLabel("New canvas text");
  check(
    "Text-tool click on bare canvas starts typing without a placeholder frame",
    await waitFor(
      () => looseCanvasText.isVisible().catch(() => false),
      "design-loose-text-editor",
    ),
  );
  await page.keyboard.type("Canvas label");
  await page.keyboard.press("ControlOrMeta+Enter");
  const looseTextFrame = page.locator('[data-design-frame-kind="text"]');
  check(
    "bare-canvas text commits to one transparent source-owned layer",
    await waitFor(async () => {
      const runtimeText = looseTextFrame
        .frameLocator('iframe[data-design-document-buffer="displayed"]')
        .locator("[data-oid]");
      return (
        (await looseTextFrame.count()) === 1 &&
        !(await looseCanvasText.isVisible().catch(() => false)) &&
        (await runtimeText.textContent().catch(() => "")) === "Canvas label" &&
        (await looseTextFrame.locator("[data-design-frame-label]").count()) ===
          0
      );
    }, "design-loose-text-commit"),
  );
  await page.getByLabel("Design canvas").focus();
  await page.keyboard.press("Delete");
  check(
    "Delete removes top-level text immediately without a confirmation",
    await waitFor(
      async () => (await looseTextFrame.count()) === 0,
      "design-loose-text-delete",
    ),
  );
  check(
    "top-level text deletion emits no success toast or dialog",
    (await page.getByRole("dialog").count()) === 0 &&
      (await page
        .getByText("Design frame deleted", { exact: true })
        .count()) === 0,
  );
  await page.keyboard.press("ControlOrMeta+Z");
  check(
    "Command-Z restores deleted top-level text immediately",
    await waitFor(
      async () => (await looseTextFrame.count()) === 1,
      "design-loose-text-undo",
    ),
  );
  await page.keyboard.press("ControlOrMeta+Shift+Z");
  check(
    "Command-Shift-Z redoes top-level text deletion",
    await waitFor(
      async () => (await looseTextFrame.count()) === 0,
      "design-loose-text-redo",
    ),
  );
  await homeFrame.getByRole("button", { name: /^Launch home/ }).click();
  await page.locator('[data-design-layer-id="home-heading"]').click();

  await page.getByRole("button", { name: "Frame tool" }).click();
  await page.mouse.move(canvasBounds.x + 40, canvasBounds.y + 80);
  await page.mouse.down();
  await page.mouse.move(canvasBounds.x + 180, canvasBounds.y + 180);
  const frameCreationDraft = page.locator(
    '[data-design-creation-draft="frame"]',
  );
  check(
    "Frame-tool drag paints its exact live creation rectangle",
    await frameCreationDraft.isVisible(),
  );
  await page.keyboard.press("Escape");
  await page.mouse.up();
  check(
    "Escape cancels frame creation and restores Select",
    !(await frameCreationDraft.isVisible()) &&
      (await page
        .getByRole("button", { name: "Select" })
        .getAttribute("aria-pressed")) === "true",
  );

  check(
    "selected frames stay on the canvas without a source toggle or overlay",
    (await page.getByRole("button", { name: "Toggle frame source" }).count()) === 0 &&
      (await page.locator("[data-design-source-view]").count()) === 0 &&
      (await homeFrame.locator("iframe[data-design-document-ready]").isVisible()),
  );

  const canvasFocusTarget = page.getByLabel("Design canvas");
  const selectedLayer = (nodeId) =>
    page.locator(`[data-design-layer-id="${nodeId}"][aria-selected="true"]`);
  await canvasFocusTarget.focus();
  await page.keyboard.press("ControlOrMeta+A");
  check(
    "canvas shortcuts never create browser-wide text selection",
    (await page.evaluate(() => window.getSelection()?.toString() ?? "")) === "",
  );
  await page.keyboard.press("Shift+Enter");
  check(
    "Shift+Enter climbs from a nested element to its parent",
    await waitFor(
      () =>
        selectedLayer("home-hero")
          .isVisible()
          .catch(() => false),
      "design-select-parent",
    ),
  );
  const nestedHeadingBox = await runtimeElementBox(selectedHeading);
  if (!nestedHeadingBox) throw new Error("nested heading has no geometry");
  await page.mouse.dblclick(
    nestedHeadingBox.x + nestedHeadingBox.width / 2,
    nestedHeadingBox.y + nestedHeadingBox.height / 2,
  );
  const nestedDoubleClickState = async () => ({
    selectedHeading: await selectedLayer("home-heading")
      .isVisible()
      .catch(() => false),
    selectedHero: await selectedLayer("home-hero")
      .isVisible()
      .catch(() => false),
    editorVisible: await inlineText.isVisible().catch(() => false),
    selectedOverlay: await homeFrame
      .locator("[data-design-selected-element]")
      .getAttribute("data-design-element-overlay")
      .catch(() => null),
  });
  const nestedDescended = await waitFor(
    () =>
      selectedLayer("home-heading")
        .isVisible()
        .catch(() => false),
    "design-canvas-double-click-descend",
  );
  check(
    "double-click descends one nested canvas level",
    nestedDescended,
    JSON.stringify(await nestedDoubleClickState()),
  );
  check(
    "entering a child text layer selects it before editing",
    !(await inlineText.isVisible().catch(() => false)),
  );
  await page.mouse.dblclick(
    nestedHeadingBox.x + nestedHeadingBox.width / 2,
    nestedHeadingBox.y + nestedHeadingBox.height / 2,
  );
  const nestedEditorReady = await waitFor(
    () => inlineText.isVisible().catch(() => false),
    "design-nested-inline-text-ready",
  );
  check(
    "double-clicking nested text enters inline editing",
    nestedEditorReady,
    JSON.stringify(await nestedDoubleClickState()),
  );
  await page.keyboard.press("Escape");
  await waitFor(
    async () => !(await inlineText.isVisible().catch(() => false)),
    "design-nested-inline-text-cancel",
  );
  await canvasFocusTarget.focus();
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.down("ControlOrMeta");
  await page.mouse.click(
    nestedHeadingBox.x + nestedHeadingBox.width / 2,
    nestedHeadingBox.y + nestedHeadingBox.height / 2,
  );
  await page.keyboard.up("ControlOrMeta");
  check(
    "Cmd/Ctrl-click deep-selects through an already selected container",
    await waitFor(
      () =>
        selectedLayer("home-heading")
          .isVisible()
          .catch(() => false),
      "design-canvas-deep-select",
    ),
  );
  const runtimeCopyForPeerSelection = homeRuntime.locator(
    '[data-oid="home-copy"]',
  );
  const nestedCopyBox = await runtimeElementBox(runtimeCopyForPeerSelection);
  if (!nestedCopyBox) throw new Error("nested copy has no geometry");
  await page.mouse.click(
    nestedCopyBox.x + nestedCopyBox.width / 2,
    nestedCopyBox.y + nestedCopyBox.height / 2,
  );
  check(
    "a normal click selects a nested peer without jumping to the outer frame",
    await waitFor(
      () =>
        selectedLayer("home-copy")
          .isVisible()
          .catch(() => false),
      "design-canvas-nested-peer",
    ),
  );
  await page.mouse.click(
    nestedHeadingBox.x + nestedHeadingBox.width / 2,
    nestedHeadingBox.y + nestedHeadingBox.height / 2,
  );
  await waitFor(
    () =>
      selectedLayer("home-heading")
        .isVisible()
        .catch(() => false),
    "design-canvas-return-to-heading",
  );
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.press("Enter");
  check(
    "Enter descends to the first child",
    await waitFor(
      () =>
        selectedLayer("home-heading")
          .isVisible()
          .catch(() => false),
      "design-select-child",
    ),
  );
  await page.keyboard.press("Tab");
  check(
    "Tab advances across nested sibling layers",
    await waitFor(
      () =>
        selectedLayer("home-copy")
          .isVisible()
          .catch(() => false),
      "design-select-next-sibling",
    ),
  );
  await page.keyboard.press("Shift+Tab");
  check(
    "Shift+Tab returns to the previous sibling",
    await waitFor(
      () =>
        selectedLayer("home-heading")
          .isVisible()
          .catch(() => false),
      "design-select-previous-sibling",
    ),
  );

  const copyLayerRow = page.locator('[data-design-layer-id="home-copy"]');
  await copyLayerRow.click({ modifiers: ["Shift"] });
  check(
    "Shift-click creates one additive layer selection",
    await waitFor(
      async () =>
        (await page
          .locator('[data-design-layer-id][aria-selected="true"]')
          .count()) === 2 &&
        (await homeFrame.locator("[data-design-multi-selection]").count()) ===
          1,
      "design-multi-select",
    ),
  );
  await waitForDesignInspectorSelection(page);
  check(
    "multi-selection is explicit in the inspector",
    await page.locator("[data-design-inspector-header]").getByText("2 layers", { exact: true }).isVisible(),
  );
  check(
    "multi-selection labels only the group's size, not its primary layer's",
    (await homeFrame.locator("[data-design-group-size]").count()) === 1 &&
      (await homeFrame.locator("[data-design-selection-size]").count()) === 0,
  );

  const selectedCopy = homeRuntime.locator('[data-oid="home-copy"]');
  const groupResizeHandle = homeFrame.getByRole("button", {
    name: "Resize 2 selected layers from nw",
  });
  const groupSelectionOverlay = homeFrame.locator(
    "[data-design-multi-selection]",
  );
  const groupSelectionStart = await groupSelectionOverlay.boundingBox();
  const groupResizeBox = await groupResizeHandle.boundingBox();
  if (!groupResizeBox || !groupSelectionStart) {
    throw new Error("group resize controls have no geometry");
  }
  const headingGroupWidth = await selectedHeading.evaluate((element) =>
    element.style.getPropertyValue("width"),
  );
  const copyGroupWidth = await selectedCopy.evaluate((element) =>
    element.style.getPropertyValue("width"),
  );
  await page.mouse.move(
    groupResizeBox.x + groupResizeBox.width / 2,
    groupResizeBox.y + groupResizeBox.height / 2,
  );
  await page.mouse.down();
  await page.mouse.move(
    groupResizeBox.x + groupResizeBox.width / 2 - 36,
    groupResizeBox.y + groupResizeBox.height / 2 - 18,
  );
  const groupResizeRoots = await groupSelectionOverlay.getAttribute(
    "data-design-resize-roots",
  );
  check(
    `group resize starts with bounded top-level roots — ${groupResizeRoots ?? "none"}`,
    (await groupSelectionOverlay.getAttribute("data-design-gesture")) ===
      "resize" && groupResizeRoots === "2",
  );
  const groupSelectionPreview = await groupSelectionOverlay.boundingBox();
  check(
    "group resize paints its aggregate box synchronously",
    Boolean(
      groupSelectionPreview &&
      groupSelectionPreview.width > groupSelectionStart.width + 10,
    ),
  );
  check(
    "group resize previews every top-level selected layer",
    await waitFor(
      async () =>
        (await selectedHeading.evaluate(
          (element, baseline) =>
            element.style.getPropertyValue("width") !== baseline,
          headingGroupWidth,
        )) &&
        (await selectedCopy.evaluate(
          (element, baseline) =>
            element.style.getPropertyValue("width") !== baseline,
          copyGroupWidth,
        )),
      "design-group-resize-preview",
    ),
  );
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await page.mouse.up();
  const selectedAfterGroupResize = await page
    .locator('[data-design-layer-id][aria-selected="true"]')
    .count();
  check(
    `cancelled group resize retains additive selection — ${selectedAfterGroupResize} layers`,
    selectedAfterGroupResize === 2,
  );
  check(
    "cancelled group resize restores every selected layer",
    await waitFor(
      async () =>
        (await selectedHeading.evaluate(
          (element, baseline) =>
            element.style.getPropertyValue("width") === baseline,
          headingGroupWidth,
        )) &&
        (await selectedCopy.evaluate(
          (element, baseline) =>
            element.style.getPropertyValue("width") === baseline,
          copyGroupWidth,
        )),
      "design-group-resize-cancel",
    ),
  );

  const additiveCopyOverlay = homeFrame.locator(
    '[data-design-element-overlay="home-copy"]',
  );
  const additiveCopyBox = await additiveCopyOverlay.boundingBox();
  if (!additiveCopyBox)
    throw new Error("additive layer has no canvas geometry");
  const headingGroupLeft = await selectedHeading.evaluate((element) =>
    element.style.getPropertyValue("left"),
  );
  const copyGroupLeft = await selectedCopy.evaluate((element) =>
    element.style.getPropertyValue("left"),
  );
  await page.keyboard.down("Control");
  await page.mouse.move(
    additiveCopyBox.x + additiveCopyBox.width / 2,
    additiveCopyBox.y + additiveCopyBox.height / 2,
  );
  await page.mouse.down();
  await page.mouse.move(
    additiveCopyBox.x + additiveCopyBox.width / 2 + 24,
    additiveCopyBox.y + additiveCopyBox.height / 2 + 12,
  );
  check(
    "dragging an additive outline moves the complete selection",
    await waitFor(
      async () =>
        (await selectedHeading.evaluate(
          (element, baseline) =>
            element.style.getPropertyValue("left") !== baseline,
          headingGroupLeft,
        )) &&
        (await selectedCopy.evaluate(
          (element, baseline) =>
            element.style.getPropertyValue("left") !== baseline,
          copyGroupLeft,
        )),
      "design-group-move-preview",
    ),
  );
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await page.mouse.up();
  await page.keyboard.up("Control");
  check(
    "cancelled group movement restores all additive members",
    await waitFor(
      async () =>
        (await selectedHeading.evaluate(
          (element, baseline) =>
            element.style.getPropertyValue("left") === baseline,
          headingGroupLeft,
        )) &&
        (await selectedCopy.evaluate(
          (element, baseline) =>
            element.style.getPropertyValue("left") === baseline,
          copyGroupLeft,
        )),
      "design-group-move-cancel",
    ),
  );

  const headingGroupFill = await selectedHeading.evaluate((element) =>
    element.style.getPropertyValue("color"),
  );
  await page.getByRole("button", { name: "Edit fill" }).click();
  const groupFillInput = page.getByRole("textbox", {
    name: "Fill value",
  });
  await groupFillInput.fill("rgb(4, 5, 6)");
  await groupFillInput.press("Enter");
  check(
    "a committed style edit applies to every selected layer",
    await waitFor(
      async () =>
        (await selectedHeading.evaluate(
          (element) =>
            element.style.getPropertyValue("color") === "rgb(4, 5, 6)",
        )) &&
        (await selectedCopy.evaluate(
          (element) =>
            element.style.getPropertyValue("color") === "rgb(4, 5, 6)",
        )),
      "design-multi-style-preview",
    ),
  );
  await groupFillInput.fill(headingGroupFill);
  await groupFillInput.press("Enter");
  check(
    "committing again updates every layer in the group",
    await waitFor(
      async () =>
        (await selectedHeading.evaluate(
          (element, expected) =>
            element.style.getPropertyValue("color") === expected,
          headingGroupFill,
        )) &&
        (await selectedCopy.evaluate(
          (element, expected) =>
            element.style.getPropertyValue("color") === expected,
          headingGroupFill,
        )),
      "design-multi-style-escape",
    ),
  );

  // Toggling the primary member off promotes the remaining member without
  // collapsing through a stale async runtime response.
  await shiftClickDesignGroupMember({
    page,
    homeFrame,
    workspaceId: "ws_design_harness",
    frameFile: "home.html",
    nodeId: "home-copy",
  });
  check(
    "canvas Shift-click toggles a group member and keeps the remaining layer",
    await waitFor(
      async () =>
        (await selectedLayer("home-heading").count()) === 1 &&
        (await homeFrame.locator("[data-design-multi-selection]").count()) ===
          0,
      "design-multi-toggle",
    ),
  );

  await canvasFocusTarget.focus();
  await page.keyboard.down("Alt");
  const measurementsVisible = () =>
    waitFor(
      async () =>
        (await homeFrame.locator("[data-design-measure]").count()) > 0 &&
        (await homeFrame.locator("[data-design-measure-target]").count()) === 1,
      "design-option-measurements",
    );
  check(
    "Option reveals red distance lines against the measured target",
    await measurementsVisible(),
  );
  await page.keyboard.up("Alt");
  await waitFor(
    async () =>
      (await homeFrame.locator("[data-design-measure]").count()) === 0,
    "design-option-measurements-released",
  );
  // Measuring must not depend on which surface owns focus: reading a layer in
  // the sidebar and then holding Option is the ordinary way to compare spacing.
  await layersPanel.locator('[data-design-layer-id="home-heading"]').click();
  await waitFor(
    () =>
      selectedLayer("home-heading")
        .isVisible()
        .catch(() => false),
    "design-option-layers-selection",
  );
  await page.keyboard.down("Alt");
  check(
    "Option measures with focus parked in the Layers panel",
    (await measurementsVisible()) &&
      !(await page.evaluate(() =>
        document
          .querySelector('[aria-label="Design canvas"]')
          ?.contains(document.activeElement),
      )),
  );
  await page.keyboard.up("Alt");
  check(
    "releasing Option clears every measurement line",
    await waitFor(
      async () =>
        (await homeFrame.locator("[data-design-measure]").count()) === 0 &&
        (await homeFrame.locator("[data-design-measure-overlay]").count()) ===
          0,
      "design-option-measurements-cleared",
    ),
  );

  await page.keyboard.press("v");
  const headingOverlay = homeFrame.locator(
    '[data-design-element-overlay="home-heading"]',
  );
  const liveLeftField = page.locator('[data-design-style-property="left"]');
  const liveLeftInput = liveLeftField.locator("input");
  const leftBeforeCanvasMove = await liveLeftInput.inputValue();
  await liveLeftField.evaluate((element) => {
    element.dataset.designLiveIdentity = "heading-left";
  });
  const headingOverlayBox = await headingOverlay.boundingBox();
  if (!headingOverlayBox) throw new Error("heading overlay has no geometry");
  await page.mouse.move(
    headingOverlayBox.x + headingOverlayBox.width / 2,
    headingOverlayBox.y + headingOverlayBox.height / 2,
  );
  await page.mouse.down();
  await page.mouse.move(
    headingOverlayBox.x + headingOverlayBox.width / 2 + 5,
    headingOverlayBox.y + headingOverlayBox.height / 2 + 1,
  );
  check(
    "an auto-layout drag shows its sibling insertion guide",
    await waitFor(
      () => page.locator("[data-design-layout-insertion]").isVisible(),
      "design-element-snap-guide",
    ),
  );
  // Horizontal pointer travel must not offset a child in this column layout.
  await page.mouse.move(
    headingOverlayBox.x + headingOverlayBox.width / 2 + 24,
    headingOverlayBox.y + headingOverlayBox.height / 2 + 1,
  );
  check(
    "auto-layout movement retains its aligned X and the inspector input identity",
    await waitFor(
      async () =>
        (await liveLeftInput.inputValue()) === leftBeforeCanvasMove &&
        (await runtimeHeading.evaluate((element) => element.style.left)) ===
          "auto" &&
        (await liveLeftField.getAttribute("data-design-live-identity")) ===
          "heading-left",
      "design-live-left-scalar",
    ),
    JSON.stringify({
      before: leftBeforeCanvasMove,
      after: await liveLeftInput.inputValue(),
      identity: await liveLeftField.getAttribute("data-design-live-identity"),
      rendered: await runtimeHeading.evaluate((element) => ({
        left: element.style.left,
        right: element.style.right,
        x: element.offsetLeft,
      })),
    }),
  );
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await page.mouse.up();
  check(
    "cancelled direct manipulation clears its snapping guide",
    await waitFor(
      () =>
        page
          .locator('[data-design-guide="vertical"]')
          .evaluate((element) => getComputedStyle(element).display === "none"),
      "design-element-snap-cancel",
    ),
  );
  check(
    "a selected element carries no identity-and-actions pill",
    (await homeFrame
      .getByRole("button", {
        name: "Duplicate Make the next move unmistakable.",
      })
      .count()) === 0 &&
      (await homeFrame
        .getByRole("button", {
          name: "Delete Make the next move unmistakable.",
        })
        .count()) === 0 &&
      (await homeFrame
        .getByRole("button", {
          name: "Edit text in Make the next move unmistakable.",
        })
        .count()) === 0,
  );

  await expandStyleSection("Transform");
  await page
    .getByRole("button", { name: "Edit transform" })
    .waitFor({ state: "visible" });
  const rotationCorners = headingOverlay.locator("[data-design-rotate-corner]");
  check(
    "every corner rotates from just outside the bounding box",
    (await rotationCorners.count()) === 4 &&
      (await rotationCorners
        .first()
        .evaluate((element) =>
          getComputedStyle(element).cursor.startsWith("url("),
        )),
  );
  const rotateHandle = headingOverlay.locator(
    '[data-design-rotate-corner="ne"]',
  );
  const rotateBox = await rotateHandle.boundingBox();
  const overlayBeforeRotation = await headingOverlay.boundingBox();
  if (!rotateBox || !overlayBeforeRotation) {
    throw new Error("rotation corner has no geometry");
  }
  check(
    "the rotation corner sits outside the selection it turns",
    rotateBox.x + rotateBox.width >
      overlayBeforeRotation.x + overlayBeforeRotation.width &&
      rotateBox.y < overlayBeforeRotation.y,
  );
  const authoredTransform = await selectedHeading.evaluate((element) =>
    element.style.getPropertyValue("transform"),
  );
  await page.mouse.move(
    rotateBox.x + rotateBox.width / 2,
    rotateBox.y + rotateBox.height / 2,
  );
  await page.mouse.down();
  await page.mouse.move(
    rotateBox.x + rotateBox.width / 2 + 24,
    rotateBox.y + rotateBox.height / 2 + 12,
  );
  check(
    "rotation from a corner previews authored transforms on canvas",
    await waitFor(
      () =>
        selectedHeading
          .evaluate(
            (element, baseline) =>
              element.style.getPropertyValue("transform") !== baseline,
            authoredTransform,
          )
          .catch(() => false),
      "design-rotation-preview",
    ),
  );
  check(
    "the selection box turns with the element instead of staying upright",
    await waitFor(
      () =>
        headingOverlay
          .evaluate((element) => {
            const matrix = new DOMMatrixReadOnly(
              getComputedStyle(element).transform,
            );
            return Math.abs(matrix.b) > 0.02;
          })
          .catch(() => false),
      "design-rotation-overlay-turns",
    ),
  );
  // The outline turns with the element's pixels, never ahead of them. Hold the
  // next preview before it reaches the runtime: the element cannot have
  // turned, so neither may its outline; releasing it turns both together.
  const rotationOf = (transform) => {
    const values = /^matrix\(([^)]+)\)$/.exec(transform ?? "")?.[1].split(",").map(Number);
    return values ? (Math.atan2(values[1], values[0]) * 180) / Math.PI : 0;
  };
  const turnedAngles = async () => ({
    outline: rotationOf(await headingOverlay.evaluate((element) => getComputedStyle(element).transform)),
    element: rotationOf(await selectedHeading.evaluate((element) => getComputedStyle(element).transform)),
  });
  await page.evaluate(() => {
    const send = MessagePort.prototype.postMessage;
    const held = [];
    window.__zerosHeldRotationPreview = {
      held,
      release() {
        MessagePort.prototype.postMessage = send;
        for (const [port, args] of held.splice(0)) send.apply(port, args);
      },
    };
    MessagePort.prototype.postMessage = function (message, ...rest) {
      if (message?.method === "previewGeometry") {
        held.push([this, [message, ...rest]]);
        return;
      }
      return send.call(this, message, ...rest);
    };
  });
  let heldAngles = null;
  try {
    await page.mouse.move(
      rotateBox.x + rotateBox.width / 2 + 70,
      rotateBox.y + rotateBox.height / 2 + 80,
    );
    check(
      "a rotation preview on its way to the runtime is held",
      await waitFor(
        () => page.evaluate(() => window.__zerosHeldRotationPreview.held.length > 0),
        "design-rotation-preview-held",
      ),
    );
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
    heldAngles = await turnedAngles();
    check(
      "the rotation outline never turns ahead of the element's pixels",
      Math.abs(heldAngles.outline - heldAngles.element) < 0.5,
      JSON.stringify(heldAngles),
    );
  } finally {
    await page.evaluate(() => window.__zerosHeldRotationPreview?.release());
  }
  let releasedAngles = null;
  check(
    "an answered rotation preview turns the outline and the element together",
    await waitFor(async () => {
      releasedAngles = await turnedAngles();
      return Math.abs(releasedAngles.outline - releasedAngles.element) < 0.5 &&
        Math.abs(releasedAngles.element - heldAngles.element) > 1;
    }, "design-rotation-preview-released"),
    JSON.stringify({ heldAngles, releasedAngles }),
  );
  check(
    "canvas rotation streams the transform value into its inspector control",
    await waitFor(
      async () =>
        (
          await page
            .getByRole("button", { name: "Edit transform" })
            .textContent()
        )?.includes("rotate(") === true,
      "design-live-transform-scalar",
    ),
  );
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await page.mouse.up();
  check(
    "cancelled rotation restores the authored transform and upright box",
    (await waitFor(
      () =>
        selectedHeading
          .evaluate(
            (element, baseline) =>
              element.style.getPropertyValue("transform") === baseline,
            authoredTransform,
          )
          .catch(() => false),
      "design-rotation-cancel",
    )) &&
      (await headingOverlay.evaluate(
        (element) => element.style.transform === "",
      )),
  );

  // The origin marker holds a constant screen size, so it retires on a
  // selection only a few marker-widths across — which is what zooming out far
  // enough always produces — and returns once there is room for it. Zooming
  // about the selection's own center keeps it under the pointer and clear of
  // the Layers sidebar.
  const originHandle = headingOverlay.locator("[data-design-origin-handle]");
  const zoomAboutSelection = async (anchor, deltaY, steps) => {
    await canvasViewport.evaluate(
      (canvas, input) => {
        for (let index = 0; index < input.steps; index += 1) {
          canvas.dispatchEvent(
            new WheelEvent("wheel", {
              bubbles: true,
              cancelable: true,
              clientX: input.x,
              clientY: input.y,
              deltaY: input.deltaY,
              deltaMode: WheelEvent.DOM_DELTA_PIXEL,
              ctrlKey: true,
            }),
          );
        }
      },
      { x: Math.round(anchor.x), y: Math.round(anchor.y), deltaY, steps },
    );
    // The camera paints per event and publishes one update after an 80ms idle.
    await page.waitForTimeout(200);
  };
  let originOverlayBox = await headingOverlay.boundingBox();
  if (!originOverlayBox) throw new Error("heading overlay has no geometry");
  const originZoomAnchor = {
    x: originOverlayBox.x + originOverlayBox.width / 2,
    y: originOverlayBox.y + originOverlayBox.height / 2,
  };
  // The fit zoom and the heading's wrapped line count vary with the viewport
  // insets and platform fonts, so reach a selection shorter than the marker's
  // 108px minimum instead of assuming the camera starts there.
  let originZoomOutSteps = 0;
  while (originOverlayBox.height >= 108 && originZoomOutSteps < 4) {
    await zoomAboutSelection(originZoomAnchor, 40, 1);
    originZoomOutSteps += 1;
    originOverlayBox = await headingOverlay.boundingBox();
    if (!originOverlayBox) throw new Error("heading overlay has no geometry");
  }
  check(
    "a selection too small for the origin marker does not draw one",
    originOverlayBox.height < 108 && (await originHandle.count()) === 0,
    JSON.stringify(originOverlayBox),
  );
  const originZoomSteps = 4;
  await zoomAboutSelection(originZoomAnchor, -40, originZoomSteps);
  originOverlayBox = await headingOverlay.boundingBox();
  check(
    "zooming in past the marker's own size brings the rotation origin back",
    (await waitFor(
      () => originHandle.count().then((count) => count === 1),
      "design-origin-restored",
    )) &&
      !!originOverlayBox &&
      originOverlayBox.height >= 108,
    JSON.stringify(originOverlayBox),
  );
  const originBox = await originHandle.boundingBox();
  const overlayForOrigin = await headingOverlay.boundingBox();
  if (!originBox || !overlayForOrigin) {
    throw new Error("rotation origin has no geometry");
  }
  check(
    "the origin marker keeps one constant screen size",
    originBox.width > 12 && originBox.width < 24,
    JSON.stringify(originBox),
  );
  check(
    "the rotation origin rests at the selection's center",
    Math.abs(
      originBox.x +
        originBox.width / 2 -
        (overlayForOrigin.x + overlayForOrigin.width / 2),
    ) < 2 &&
      Math.abs(
        originBox.y +
          originBox.height / 2 -
          (overlayForOrigin.y + overlayForOrigin.height / 2),
      ) < 2,
  );
  check(
    "the resting pivot leaves the selection's center to moving and editing",
    await originHandle.evaluate(
      (element) => getComputedStyle(element).pointerEvents === "none",
    ),
  );
  // Approaching rotation arms its pivot: the corner and the origin belong to
  // the same intent, and nothing else may claim the element's center.
  const armingCorner = await headingOverlay
    .locator('[data-design-rotate-corner="ne"]')
    .boundingBox();
  if (!armingCorner) throw new Error("rotation corner has no geometry");
  await page.mouse.move(
    armingCorner.x + armingCorner.width / 2,
    armingCorner.y + armingCorner.height / 2,
  );
  check(
    "entering a rotation corner arms the pivot for dragging",
    await waitFor(
      () =>
        originHandle
          .evaluate(
            (element) => getComputedStyle(element).pointerEvents === "auto",
          )
          .catch(() => false),
      "design-origin-armed",
    ),
  );
  // Zoomed in this far, the selection runs past the left edge of the viewport,
  // so the drag has to aim at a corner the pointer can actually reach.
  const originSnapTarget = {
    x: overlayForOrigin.x + overlayForOrigin.width - 2,
    y: overlayForOrigin.y + overlayForOrigin.height - 2,
  };
  const canvasViewportBox = await canvasFocusTarget.boundingBox();
  if (
    !canvasViewportBox ||
    originSnapTarget.x < canvasViewportBox.x ||
    originSnapTarget.y < canvasViewportBox.y
  ) {
    throw new Error("origin snap target is outside the canvas viewport");
  }
  await page.mouse.move(
    originBox.x + originBox.width / 2,
    originBox.y + originBox.height / 2,
  );
  await page.mouse.down();
  await page.mouse.move(originSnapTarget.x - 60, originSnapTarget.y - 40);
  // Pointer-target state, so a failure here says which element took the press
  // rather than only that nothing happened.
  const originDragDiagnostic = await headingOverlay.evaluate((overlay) => {
    const marker = overlay.querySelector("[data-design-origin-handle]");
    const anchors = overlay.querySelector("[data-design-origin-anchors]");
    return {
      dragging: overlay.hasAttribute("data-design-origin-dragging"),
      armed: overlay.hasAttribute("data-design-origin-armed"),
      pointerEvents: marker ? getComputedStyle(marker).pointerEvents : null,
      anchorsDisplay: anchors ? getComputedStyle(anchors).display : null,
    };
  });
  check(
    "dragging the origin reveals its snap anchors and previews the pivot",
    await waitFor(
      async () =>
        (await headingOverlay
          .locator("[data-design-origin-anchors]")
          .evaluate((element) => getComputedStyle(element).display !== "none")
          .catch(() => false)) &&
        (await selectedHeading
          .evaluate((element) =>
            element.style.getPropertyValue("transform-origin"),
          )
          .catch(() => "")) !== "",
      "design-origin-preview",
    ),
    JSON.stringify(originDragDiagnostic),
  );
  await page.mouse.move(originSnapTarget.x, originSnapTarget.y);
  check(
    "the origin snaps onto a box corner within tolerance",
    await waitFor(
      async () =>
        (
          await selectedHeading
            .evaluate((element) =>
              element.style.getPropertyValue("transform-origin"),
            )
            .catch(() => "")
        ).startsWith("100% 100%"),
      "design-origin-snap",
    ),
  );
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await page.mouse.up();
  check(
    "a cancelled origin drag restores the authored pivot",
    await waitFor(
      async () =>
        (await selectedHeading
          .evaluate((element) =>
            element.style.getPropertyValue("transform-origin"),
          )
          .catch(() => "x")) === "",
      "design-origin-cancel",
    ),
  );

  // A committed rotation is the release path users actually take. Sampling the
  // painted outline every frame across pointer-up proves it never flashes back
  // upright while the write travels to the engine and returns a generation.
  const committedRotateBox = await headingOverlay
    .locator('[data-design-rotate-corner="ne"]')
    .boundingBox();
  if (!committedRotateBox) throw new Error("rotation corner has no geometry");
  await page.mouse.move(
    committedRotateBox.x + committedRotateBox.width / 2,
    committedRotateBox.y + committedRotateBox.height / 2,
  );
  await page.mouse.down();
  await page.mouse.move(
    committedRotateBox.x + committedRotateBox.width / 2 + 40,
    committedRotateBox.y + committedRotateBox.height / 2 + 90,
    { steps: 6 },
  );
  await headingOverlay.evaluate((element) => {
    const owner = window;
    owner.__zerosRotationSamples = [];
    const sample = () => {
      const { transform } = getComputedStyle(element);
      const previous = owner.__zerosRotationSamples.at(-1);
      if (transform !== previous) owner.__zerosRotationSamples.push(transform);
      owner.__zerosRotationSampler = requestAnimationFrame(sample);
    };
    sample();
  });
  await page.mouse.up();
  const committedRotation = await waitFor(
    async () =>
      (
        await page.getByRole("button", { name: "Edit transform" }).textContent()
      )?.includes("rotate(") === true,
    "design-rotation-commit",
  );
  await page.waitForTimeout(700);
  const rotationSamples = await page.evaluate(() => {
    cancelAnimationFrame(window.__zerosRotationSampler);
    const samples = window.__zerosRotationSamples ?? [];
    const upright = samples.filter((value) => {
      if (value === "none") return true;
      const matrix = new DOMMatrixReadOnly(value);
      return Math.abs(matrix.b) < 0.01 && Math.abs(matrix.c) < 0.01;
    });
    return { samples, uprightCount: upright.length };
  });
  check(
    "releasing a rotation never flashes the selection box back upright",
    committedRotation && rotationSamples.uprightCount === 0,
    JSON.stringify(rotationSamples),
  );
  check(
    "the committed rotation is the angle the pointer released at",
    await headingOverlay.evaluate((element) => {
      const matrix = new DOMMatrixReadOnly(getComputedStyle(element).transform);
      return Math.abs(matrix.b) > 0.02;
    }),
  );
  // Constraints describe CSS positioning. A flow child is placed by its
  // parent's layout — turned or not — so it draws no pin runs at all.
  check(
    "a turned flow child draws no constraint runs",
    (await homeFrame
      .locator("[data-design-parent-guides] [data-design-parent-guide]")
      .count()) === 0,
  );
  // Return the harness to an upright heading so later checks measure the same
  // geometry they always have; the steps that shrank the selection already
  // undid part of the zoom-in.
  await zoomAboutSelection(
    originZoomAnchor,
    40,
    originZoomSteps - originZoomOutSteps,
  );

  await layersPanel.locator('[data-design-layer-id="home-copy"]').click();
  await waitFor(
    () =>
      selectedLayer("home-copy")
        .isVisible()
        .catch(() => false),
    "design-constraint-copy-selection",
  );
  const constraintRunCount = () =>
    homeFrame
      .locator("[data-design-parent-guides] [data-design-parent-guide]")
      .count();
  check(
    "an in-flow child of an auto-layout parent draws no constraint runs",
    (await constraintRunCount()) === 0,
  );
  // An in-flow child stays under its parent's alignment until it crosses a
  // sibling insertion point; a small drag must not author a positional offset.
  const copyOverlayBox = await homeFrame
    .locator('[data-design-element-overlay="home-copy"]')
    .boundingBox();
  if (!copyOverlayBox) throw new Error("copy overlay has no geometry");
  const restingCopyBox = await runtimeElementBox(runtimeCopyForPeerSelection);
  await page.mouse.move(
    copyOverlayBox.x + copyOverlayBox.width / 2,
    copyOverlayBox.y + copyOverlayBox.height / 2,
  );
  await page.mouse.down();
  await page.mouse.move(
    copyOverlayBox.x + copyOverlayBox.width / 2,
    copyOverlayBox.y + copyOverlayBox.height / 2 + 24,
    { steps: 4 },
  );
  check(
    "a flow drag never paints pin runs for the child it carries",
    (await constraintRunCount()) === 0,
  );
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await page.mouse.up();
  check(
    "a cancelled flow move restores the child's rendered position",
    await waitFor(async () => {
      const box = await runtimeElementBox(runtimeCopyForPeerSelection);
      return (
        !!box &&
        !!restingCopyBox &&
        Math.abs(box.x - restingCopyBox.x) < 1 &&
        Math.abs(box.y - restingCopyBox.y) < 1
      );
    }, "design-constraint-restored-flow"),
  );
  await layersPanel.locator('[data-design-layer-id="home-heading"]').click();
  await waitFor(
    () =>
      selectedLayer("home-heading")
        .isVisible()
        .catch(() => false),
    "design-constraint-heading-reselection",
  );

  const canvasBox = await canvasFocusTarget.boundingBox();
  const frameBox = await homeFrame.boundingBox();
  if (!canvasBox || !frameBox) {
    throw new Error("design canvas marquee geometry is unavailable");
  }
  const marqueeStart = {
    x: Math.max(canvasBox.x + 4, frameBox.x - 12),
    y: frameBox.y + 8,
  };
  await page.mouse.move(marqueeStart.x, marqueeStart.y);
  await page.mouse.down();
  await page.mouse.move(
    frameBox.x + frameBox.width * 0.9,
    frameBox.y + frameBox.height * 0.75,
  );
  check(
    "empty-canvas drag paints a native selection marquee",
    await page
      .locator("[data-design-marquee]")
      .evaluate((element) => getComputedStyle(element).display !== "none"),
  );
  await page.mouse.up();
  check(
    "an outer marquee selects its intersecting scene frame without flattening its children",
    await waitFor(
      async () =>
        (await page.locator('[data-design-frame-row="home.html"][aria-selected="true"]').count()) === 1 &&
        (await page.locator('[data-design-frame-row][aria-selected="true"]').count()) === 1 &&
        (await page
          .locator('[data-design-layer-id][aria-selected="true"]')
          .count()) === 0,
      "design-marquee-selection",
    ),
  );
  await page.locator('[data-design-layer-id="home-heading"]').click();
  const selectedAfterMarqueeReset = page.locator(
    '[data-design-layer-id][aria-selected="true"]',
  );
  const marqueeReset = await waitFor(
    async () => (await selectedAfterMarqueeReset.count()) === 1,
    "design-marquee-reset",
  );
  check(
    "a direct layer click replaces a marquee selection",
    marqueeReset,
    marqueeReset
      ? ""
      : `selected=${(await selectedAfterMarqueeReset.evaluateAll((rows) => rows.map((row) => row.getAttribute("data-design-layer-id")))).join(",")}`,
  );

  const inFrameMarqueeStart = {
    x: frameBox.x + frameBox.width * 0.96,
    y: frameBox.y + frameBox.height * 0.96,
  };
  await page.mouse.move(inFrameMarqueeStart.x, inFrameMarqueeStart.y);
  await page.mouse.down();
  await page.mouse.move(
    frameBox.x + frameBox.width * 0.22,
    frameBox.y + frameBox.height * 0.22,
  );
  // With a layer selected the press first asks what is under it.
  check(
    "dragging an empty area inside a frame paints a scoped marquee",
    await waitFor(
      () => page
        .locator("[data-design-marquee]")
        .evaluate((element) => getComputedStyle(element).display !== "none"),
      "design-in-frame-marquee",
    ),
  );
  await page.mouse.up();
  check(
    "in-frame marquee resolves layers without first clearing the frame context",
    await waitFor(
      async () =>
        (await page
          .locator('[data-design-layer-id][aria-selected="true"]')
          .count()) >= 2,
      "design-in-frame-marquee-selection",
    ),
  );
  check(
    "marquee resolves rendered siblings through the frame runtime",
    (await page.locator('[data-design-layer-id][aria-selected="true"]').count()) >= 2,
  );
  await page.locator('[data-design-layer-id="home-heading"]').click();
  const selectedAfterScopedMarqueeReset = page.locator(
    '[data-design-layer-id][aria-selected="true"]',
  );
  const scopedMarqueeReset = await waitFor(
    async () => (await selectedAfterScopedMarqueeReset.count()) === 1,
    "design-in-frame-marquee-reset",
  );
  check(
    "a direct layer click replaces a scoped marquee selection",
    scopedMarqueeReset,
    scopedMarqueeReset
      ? ""
      : `selected=${(await selectedAfterScopedMarqueeReset.evaluateAll((rows) => rows.map((row) => row.getAttribute("data-design-layer-id")))).join(",")}`,
  );

  await homeFrame
    .locator('[data-design-element-overlay="home-heading"]')
    .click({ button: "right" });
  const hitStack = page.getByRole("menu", { name: "Layers under pointer" });
  check(
    "right-click exposes the complete nested hit stack",
    await waitFor(
      async () =>
        (await hitStack.isVisible().catch(() => false)) &&
        (await hitStack.getByRole("menuitem").count()) >= 3,
      "design-hit-stack",
    ),
  );
  check(
    "nested hit stack puts the deepest layer first",
    (await hitStack.getByRole("menuitem").first().textContent())?.includes(
      "Make the next move unmistakable.",
    ) === true,
  );
  const deepestHitText = await hitStack
    .getByRole("menuitem")
    .first()
    .textContent();
  check(
    "nested hit stack initially focuses its deepest layer",
    await waitFor(
      () => hitStack.getByRole("menuitem").first().evaluate(
        (item) => item === document.activeElement,
      ),
      "design-hit-stack-initial-focus",
    ),
  );
  await page.keyboard.press("ArrowDown");
  check(
    "nested hit stack supports roving arrow-key focus",
    await waitFor(
      () => page.evaluate(
        (deepest) =>
          document.activeElement?.getAttribute("role") === "menuitem" &&
          document.activeElement.textContent !== deepest,
        deepestHitText,
      ),
      "design-hit-stack-arrow-focus",
    ),
  );
  await page.keyboard.press("Escape");
  check(
    "Escape closes the nested hit stack",
    await waitFor(
      async () => !(await hitStack.isVisible().catch(() => false)),
      "design-hit-stack-close",
    ),
  );

  // Frame deletion is keyboard-only and intentionally frictionless. Selecting
  // its canvas label mirrors the production workflow and proves the deletion
  // itself—not a confirmation UI—is the history entry.
  await homeFrame.getByRole("button", { name: /^Launch home/ }).click();
  await canvasViewport.focus();
  await page.keyboard.press("Delete");
  check(
    "frame delete is immediate and confirmation-free",
    await waitFor(
      async () => (await homeFrame.count()) === 0,
      "design-delete-frame",
    ),
  );
  check(
    "frame deletion emits no success toast",
    (await page.getByText("Design frame deleted", { exact: true }).count()) ===
      0,
  );
  await page.keyboard.press("ControlOrMeta+Z");
  check(
    "Command-Z restores the deleted frame",
    await waitFor(
      async () => (await homeFrame.count()) === 1,
      "design-delete-frame-undo",
    ),
  );
  await page.keyboard.press("ControlOrMeta+Shift+Z");
  check(
    "Command-Shift-Z deletes the restored frame again",
    await waitFor(
      async () => (await homeFrame.count()) === 0,
      "design-delete-frame-redo",
    ),
  );
  await page.keyboard.press("ControlOrMeta+Z");
  await waitFor(
    async () => (await homeFrame.count()) === 1,
    "design-delete-frame-final-restore",
  );

  // A separate dense fixture keeps the ordinary visual harness readable while
  // proving that the Layers tree does not mount ten thousand interactive rows.
  const origin = new URL(page.url()).origin;
  await page.goto(
    `${origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html?denseLayers=1`,
    { waitUntil: "networkidle" },
  );
  await openLayersDrawer(page);
  const denseLayersPanel = page.locator("[data-design-sidebar-panel]");
  await denseLayersPanel.waitFor({ state: "visible", timeout: 30_000 });
  const denseTree = denseLayersPanel.getByRole("tree");
  check(
    "dense Layers spans the complete 10k-node document",
    await waitFor(
      async () =>
        (await denseTree.evaluate(
          (tree) => tree.getBoundingClientRect().height,
        )) >
        10_000 * 28,
      "design-dense-layer-span",
    ),
  );
  const denseRows = denseTree.locator("[data-design-layer-id]");
  check(
    "dense Layers mounts only a bounded virtual window",
    (await denseRows.count()) < 100,
  );
  const firstDenseLayerId = await denseRows
    .first()
    .getAttribute("data-design-layer-id");
  const initialDenseRowCount = await denseRows.count();
  await denseRows.first().focus();
  await page.keyboard.press("ArrowDown");
  check(
    "dense Layers keeps the measured tall window during nearby arrow travel",
    (await denseRows.count()) >= initialDenseRowCount,
  );
  const denseViewport = denseLayersPanel.locator(
    "[data-radix-scroll-area-viewport]",
  );
  await denseViewport.evaluate((element) => {
    element.scrollTop = element.scrollHeight / 2;
  });
  await waitFor(
    async () =>
      (await denseRows.first().getAttribute("data-design-layer-id")) !==
      firstDenseLayerId,
    "design-dense-layer-scroll-window",
  );
  check(
    "dense Layers keeps one roving tab stop inside the rendered window",
    (await denseTree
      .locator('[data-design-layer-id][tabindex="0"]')
      .count()) === 1,
  );
  await denseRows.first().focus();
  await page.keyboard.press("End");
  check(
    "virtualized Layers preserves End-key travel to the tree's final row",
    (await waitFor(
      () =>
        // The panel is one tree across every frame, so End lands on the last
        // row of the last frame once the window has travelled there.
        page.evaluate(() => {
          const rows =
            document
              .querySelector('[role="tree"]')
              ?.querySelectorAll("[data-design-panel-row]") ?? [];
          const last = rows[rows.length - 1];
          return !!last && document.activeElement === last;
        }),
      "design-dense-layer-end",
    )) && (await denseViewport.evaluate((element) => element.scrollTop > 0)),
  );
}

export async function runDesignCatalogThemesSmoke({ page, check }) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${new URL(page.url()).origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html`, { waitUntil: "networkidle" });
  await openLayersDrawer(page);
  await page.evaluate(async () => {
    const { updateDesignThemeCached } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-cache.ts");
    await updateDesignThemeCached("ws_design_harness", { id: "catalog-only", label: "Catalog only" });
  });
  await page.getByRole("button", { name: "Open theme editor", exact: true }).click();
  const preview = page.getByRole("combobox", { name: "Preview theme", exact: true });
  await preview.click();
  await page.getByRole("option", { name: "Catalog only", exact: true }).click();
  await expect(preview).toHaveText("Catalog only");
  // A new confirmed snapshot must not clear a valid catalog-only selection.
  await page.evaluate(async () => {
    const { updateDesignThemeCached } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-cache.ts");
    await updateDesignThemeCached("ws_design_harness", { id: "catalog-only", label: "Catalog renamed" });
  });
  await expect(preview).toHaveText("Catalog renamed");
  const frames = page.locator('[data-design-frame="home.html"] iframe');
  await expect(frames.first().contentFrame().locator("html")).toHaveAttribute("data-zd-theme", "catalog-only");
  check("catalog-only themes remain selected and reach the live frame after revalidation", true);
  await preview.click();
  await page.getByRole("option", { name: "Base", exact: true }).click();
}
