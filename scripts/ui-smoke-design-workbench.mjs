import { openLayersDrawer } from "./ui-smoke-design-helpers.mjs";
/** Production conversation/workbench composition, with fixture transport. */
export async function runDesignWorkbenchSmoke({ page, check }) {
  const origin = new URL(page.url()).origin;
  const previousStorage = await page.evaluate(() =>
    Object.entries(localStorage),
  );
  try {
    await exerciseDesignWorkbench({ page, check });
  } finally {
    // This test deliberately persists camera/panel/tab state across reloads.
    // Restore its caller's storage before the standalone canvas fixtures run;
    // otherwise their starting geometry depends on this wider workbench view.
    await page.evaluate((entries) => {
      localStorage.clear();
      for (const [key, value] of entries) localStorage.setItem(key, value);
    }, previousStorage);
    await page.goto(
      `${origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html`,
      { waitUntil: "networkidle" },
    );
    await openLayersDrawer(page);
  }
}

async function exerciseDesignWorkbench({ page, check }) {
  const origin = new URL(page.url()).origin;
  const url = `${origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html?workbench`;
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(url, { waitUntil: "networkidle" });
  const designTab = page.locator('[data-workbench-tab][aria-label="Design"]');
  const filesTab = page.getByRole("tab", { name: "Files", exact: true });
  const canvas = page.locator(
    '[data-design-retained-workspace="ws_design_harness"]',
  );
  await canvas
    .locator("[data-design-canvas-viewport]")
    .waitFor({ state: "visible" });
  check(
    "Design opens next to the existing agent column",
    (await page
      .getByRole("region", { name: "Agent Workspace", exact: true })
      .isVisible()) &&
      (await designTab.getAttribute("aria-selected")) === "true",
  );
  check(
    "Design navigation has no old workspace-mode switch",
    (await page.locator("[data-workspace-mode-toggle]").count()) === 0,
  );
  await canvas
    .locator('iframe[data-design-document-buffer="displayed"]')
    .first()
    .waitFor();
  await page.evaluate(() => {
    window.__retainedDesignFrame = document.querySelector(
      '[data-design-retained-workspace="ws_design_harness"] iframe[data-design-document-buffer="displayed"]',
    );
  });
  await filesTab.click();
  check(
    "a hidden Design tab is inert and retains its frame DOM",
    (await canvas.getAttribute("inert")) !== null &&
      (await page.evaluate(
        () => window.__retainedDesignFrame?.isConnected === true,
      )),
  );
  await designTab.click();
  check(
    "returning to Design reuses its existing frame",
    await page.evaluate(
      () =>
        window.__retainedDesignFrame ===
        document.querySelector(
          '[data-design-retained-workspace="ws_design_harness"] iframe[data-design-document-buffer="displayed"]',
        ),
    ),
  );
  await exerciseInactiveDesignTools({
    page,
    check,
    canvas,
    designTab,
    filesTab,
  });
  await exerciseLayersTabPerWorkspace({ page, check, canvas });
  await showPanelTab(canvas, "Design");
  await canvas
    .getByRole("button", { name: "Toggle properties panel" })
    .click();
  await filesTab.click();
  await page.reload({ waitUntil: "networkidle" });
  check(
    "reload preserves the chosen Files tab after the one-time Design migration",
    (await filesTab.getAttribute("aria-selected")) === "true",
  );
  await designTab.click();
  await canvas
    .locator("[data-design-canvas-viewport]")
    .waitFor({ state: "visible" });
  check(
    "Design panel choices survive reload",
    (await canvas
      .locator("[data-design-floating-panel]")
      .getAttribute("data-design-panel-view")) === "properties" &&
      (await canvas
        .getByRole("button", { name: "Toggle properties panel" })
        .getAttribute("aria-pressed")) === "false" &&
      (await canvas
        .locator("[data-design-floating-panel]")
        .getAttribute("inert")) !== null,
  );
  await page.setViewportSize({ width: 900, height: 700 });
  check(
    "the narrow combined workspace has no document overflow",
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  );
  check(
    "tab navigation never calls workspace.setMode",
    await page.evaluate(
      () =>
        !window.__zerosHarnessWorkbenchOperations.includes("workspace.setMode"),
    ),
  );
  for (const suffix of ["second", "third"]) {
    await switchWorkspace(page, `-${suffix}`);
  }
  check(
    "the Design canvas deck retains at most two workspace owners",
    (await page.locator("[data-design-retained-workspace]").count()) === 2,
  );
  check(
    "inactive retained owners stay inert",
    (await page
      .locator(
        '[data-design-retained-workspace][aria-hidden="true"]:not([inert])',
      )
      .count()) === 0,
  );
  await page.goto(`${url}&conflicts`, { waitUntil: "networkidle" });
  await page.locator('[data-workbench-tab][aria-label="Design"]').click();
  await page
    .locator("[data-design-conflict-pause]")
    .waitFor({ state: "visible" });
  check(
    "a Git conflict pauses the live canvas and offers retry/cancel",
    (await page.locator("[data-design-canvas-viewport]").count()) === 0 &&
      (await page.getByRole("button", { name: "Retry", exact: true }).isVisible()) &&
      (await page.getByRole("button", { name: "Cancel merge…" }).isVisible()),
  );
  // The conflicted files sit in one quiet card, and each opens in Changes.
  const pause = page.locator("[data-design-conflict-pause]");
  const files = pause.locator("[data-design-conflict-files]");
  const row = files.getByRole("button", { name: "Open North One - Design/design.toml in Changes", exact: true });
  const card = await files.evaluate((node) => {
    const style = getComputedStyle(node);
    return { radius: style.borderTopLeftRadius, width: style.borderTopWidth, rows: node.querySelectorAll("button").length };
  });
  check(
    "a Git conflict lists its files in one quiet card, folder then name",
    card.radius === "8px" && card.width === "1px" && card.rows === 1 &&
      (await pause.getByText("Design is paused", { exact: true }).isVisible()) &&
      (await row.textContent()) === "North One - Design/design.toml",
  );
  // Cancelling discards conflict fixes: red confirm that names the operation (D6).
  await page.getByRole("button", { name: "Cancel merge…" }).click();
  const cancelDialog = page.getByRole("dialog", { name: "Cancel merge?" });
  await cancelDialog.waitFor({ state: "visible" });
  const confirm = cancelDialog.getByRole("button", { name: "Cancel merge", exact: true });
  check(
    "Cancel merge asks with a red Cancel merge beside Keep working",
    (await confirm.isVisible()) &&
      (await cancelDialog.getByRole("button", { name: "Keep working", exact: true }).isVisible()) &&
      (await confirm.evaluate((node) => getComputedStyle(node).backgroundColor)) !==
        (await cancelDialog.getByRole("button", { name: "Keep working", exact: true }).evaluate((node) => getComputedStyle(node).backgroundColor)) &&
      (await cancelDialog.getByText("Git returns to the state before the merge. Conflict fixes made during it may be lost.").isVisible()),
  );
  await cancelDialog.getByRole("button", { name: "Keep working", exact: true }).click();
  await cancelDialog.waitFor({ state: "detached" });
  await row.click();
  check(
    "a conflicted file opens in Changes",
    await page.waitForFunction(async () => {
      const { useWorkspaceStore } = await import("/apps/desktop/src/renderer/state/store.tsx");
      const scopes = Object.values(useWorkspaceStore.getState().workbenchByScope ?? {});
      return scopes.some((scope) => {
        const tab = scope.tabs?.find((candidate) => candidate.id === scope.activeId);
        return tab?.type === "changes" && tab.filePath?.endsWith("design.toml");
      });
    }, null, { timeout: 5_000 }).then(() => true, () => false),
  );
}

async function switchWorkspace(page, suffix) {
  // Unlike evaluate, this wait re-enters after navigation destroys its context.
  // Keep selection idempotent; the active canvas below signals completion.
  await page.waitForFunction(async (value) => {
    const { useWorkspaceStore } = await import("/apps/desktop/src/renderer/state/store.tsx");
    const newAgentFolder = `/Users/demo/zeros/design workspaces/north-one/launch-system${value}`;
    const current = useWorkspaceStore.getState();
    if (current.activeChatId !== null || current.newAgentFolder !== newAgentFolder) {
      useWorkspaceStore.setState({ activeChatId: null, newAgentFolder });
    }
    return true;
  }, suffix);
  const workspaceId = `ws_design_harness${suffix.replace("-", "_")}`;
  await page
    .locator(`[data-design-retained-workspace="${workspaceId}"]:not([inert]) [data-design-canvas-viewport]`)
    .waitFor({ state: "visible" });
}

const panelTab = (owner, name) =>
  owner.locator('[data-design-inspector] [role="tab"]', { hasText: new RegExp(`^${name}$`) }).first();

async function showPanelTab(owner, name) {
  // A workspace first opens with its properties panel closed.
  const toggle = owner.getByRole("button", { name: "Toggle properties panel" });
  if ((await toggle.getAttribute("aria-pressed")) !== "true") await toggle.click();
  const tab = panelTab(owner, name);
  await tab.waitFor({ state: "visible" });
  // Radix tabs select on mousedown, not click.
  if ((await tab.getAttribute("aria-selected")) !== "true") await tab.dispatchEvent("mousedown", { button: 0 });
}

/** Both owners remain mounted; each keeps its own Layers tab choice. */
async function exerciseLayersTabPerWorkspace({ page, check, canvas }) {
  const second = page.locator('[data-design-retained-workspace="ws_design_harness_second"]');
  const view = (owner) => owner.locator("[data-design-floating-panel]").getAttribute("data-design-panel-view");
  await showPanelTab(canvas, "Layers");
  await switchWorkspace(page, "-second");
  await showPanelTab(second, "Design");
  await page.evaluate(() => {
    window.__retainedSecondLayers = document.querySelector('[data-design-retained-workspace="ws_design_harness_second"] [data-design-layers-slot]');
  });
  await switchWorkspace(page, "");
  check(
    "each workspace keeps its own Layers tab choice",
    (await view(canvas)) === "layers" && (await view(second)) === "properties",
  );
  await switchWorkspace(page, "-second");
  check(
    "a retained workspace keeps its mounted Layers panel and its own tab",
    (await view(second)) === "properties" &&
      await page.evaluate(() => window.__retainedSecondLayers === document.querySelector('[data-design-retained-workspace="ws_design_harness_second"] [data-design-layers-slot]')),
  );
  await switchWorkspace(page, "");
}

/** A Design tab that goes inactive must not leave its tool window floating
 * over the next tab; it returns with the tab. */
async function exerciseInactiveDesignTools({
  page,
  check,
  canvas,
  designTab,
  filesTab,
}) {
  const settle = (locator, state) =>
    locator.waitFor({ state, timeout: 5_000 }).then(
      () => true,
      () => false,
    );
  const themeWindow = page.locator("[data-design-theme-editor]");
  const themeTrigger = canvas.getByRole("button", {
    name: "Open theme editor",
  });
  await themeTrigger.click();
  await themeWindow.waitFor({ state: "visible" });
  const themePosition = await themeWindow.boundingBox();
  await filesTab.click();
  check(
    "an inactive Design tab hides and inerts its floating Theme window",
    (await settle(themeWindow, "hidden")) &&
      (await themeWindow.evaluate((element) => element.inert)),
  );
  await designTab.click();
  const returnedPosition = (await settle(themeWindow, "visible"))
    ? await themeWindow.boundingBox()
    : null;
  check(
    "returning to Design shows the same Theme window in place",
    !!returnedPosition &&
      Math.abs(returnedPosition.x - themePosition.x) < 1 &&
      Math.abs(returnedPosition.y - themePosition.y) < 1 &&
      !(await themeWindow.evaluate((element) => element.inert)),
  );
  await themeWindow.getByRole("button", { name: "Close theme editor" }).click();
  await settle(themeWindow, "detached");
}
