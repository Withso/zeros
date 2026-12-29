/* global window, document, localStorage */
import { expect } from "@playwright/test";
import { runDesignPageFocusSmoke } from "./ui-smoke-design-focus.mjs";
import { runDesignCanvasItemsSmoke } from "./ui-smoke-design-canvas-items.mjs";
import { designCanvasPoint,
  designCanvasSafeRect, openLayersDrawer, showPropertiesTab } from "./ui-smoke-design-helpers.mjs";

export async function runDesignPagesSmoke({ page, check }) {
  await visitPageStorage(page);
  const storage = await page.evaluate(() => Object.entries(localStorage));
  await page.evaluate(() => localStorage.clear());
  try {
    await exerciseFirstPageVisit({ page, check });
    await visitPageStorage(page);
    await page.evaluate(() => localStorage.clear());
    await exercisePages({ page, check });
    await exercisePageLayersNavigation({ page, check });
    await runDesignPageFocusSmoke({ page, check });
    await runDesignPageFocusSmoke({ page, check, moveFocus: false });
    await runDesignPagesHistorySmoke({ page, check });
    await runDesignCanvasItemsSmoke({ page, check });
  } finally {
    await visitPageStorage(page);
    await page.evaluate((entries) => {
      localStorage.clear();
      for (const [key, value] of entries) localStorage.setItem(key, value);
    }, storage);
  }
}

export async function runDesignPagesHistorySmoke({ page, check }) {
  await visitPageStorage(page);
  const storage = await page.evaluate(() => Object.entries(localStorage));
  await page.evaluate(() => localStorage.clear());
  const origin = new URL(page.url()).origin;
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(
      `${origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html?pages=1&pagesHistory=1`,
      { waitUntil: "networkidle" },
    );
    await openLayersDrawer(page);
    const picker = page.getByRole("button", { name: /^Page: / });
    const viewport = page.locator("[data-design-canvas-viewport]");
    const persisted = () =>
      page.evaluate(
        () =>
          JSON.parse(localStorage.getItem("zeros:harness-design-pages-v1"))
            .snapshot,
      );
    const confirmed = () =>
      page.evaluate(async () => {
        const { designWorkspaceView } =
          await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-ui.ts");
        const { activePageId, selectedFrame, frameSelected, selectedNodeId } =
          designWorkspaceView("ws_design_pages_harness");
        return { activePageId, selectedFrame, frameSelected, selectedNodeId };
      });
    const holdHistory = async (direction) => {
      const before = await persisted();
      const calls = await page.evaluate(() => {
        window.__zerosHarnessPages.holdHistory = true;
        return window.__zerosHarnessPages.calls.filter((call) =>
          call.op.startsWith("design.history."),
        ).length;
      });
      await viewport.focus();
      await page.keyboard.press(
        direction === "undo" ? "Control+z" : "Control+Shift+z",
      );
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              window.__zerosHarnessPages.calls.filter((call) =>
                call.op.startsWith("design.history."),
              ).length,
          ),
        )
        .toBe(calls + 1);
      return before;
    };
    const releaseHistory = async () => {
      await page.evaluate(() => window.__zerosHarnessPages.releaseHistory());
      await expect
        .poll(() =>
          page.evaluate(async () => {
            const { designHistoryPresentation } =
              await import("/apps/desktop/src/renderer/features/design-workspace/state/design-history-presentation.ts");
            return (
              designHistoryPresentation("ws_design_pages_harness") === null
            );
          }),
        )
        .toBe(true);
    };
    const assertEmptyPage = async (title) => {
      await expect(picker).toHaveAccessibleName("Page: " + title);
      await expect(page.locator("[data-design-frame]")).toHaveCount(0);
      await expect(page.locator("[data-design-frame-row]")).toHaveCount(0);
      await expect(page.locator("[data-design-selected-element]")).toHaveCount(
        0,
      );
      // An empty page says so in one quiet line (frame 06).
      const empty = page.locator("[data-design-canvas-empty]");
      await expect(empty).toContainText("This page is empty");
      await expect(empty).toContainText(
        "Draw a frame (F), add a live page, or ask the agent to start one.",
      );
    };

    await expect(picker).toHaveAccessibleName("Page: Page 1");
    await expect(
      page.locator(
        '[data-design-frame="page-1/home.html"] iframe[data-design-document-ready]',
      ),
    ).toBeVisible();
    await expect(page.locator("[data-design-canvas-empty]")).toHaveCount(0);
    await picker.click();
    await page.getByRole("menuitem", { name: "New page", exact: true }).click();
    await assertEmptyPage("Page 2");
    const tool = (name) => page.getByRole("button", { name: `${name} tool`, exact: true });
    await expect(viewport).toBeFocused();
    await page.keyboard.press("f");
    await expect(tool("Frame")).toHaveAttribute("aria-pressed", "true");
    await page.keyboard.press("Escape");
    await picker.click();
    await page.keyboard.press("Escape");
    await expect(picker).toBeFocused();
    await picker.click();
    await page.getByRole("menuitemradio", { name: "Page 2", exact: true }).click();
    await expect(viewport).toBeFocused();
    await page.keyboard.press("r");
    await expect(tool("Rectangle")).toHaveAttribute("aria-pressed", "true");
    await page.keyboard.press("Escape");
    check("after a page is made or picked the canvas has its keys, after Escape the menu has them", true);
    const secondPage = (await confirmed()).activePageId;

    const beforeUndoCreate = await holdHistory("undo");
    await expect(
      page.locator('[data-design-frame="page-1/home.html"]'),
    ).toBeVisible();
    await expect(
      page.locator('[data-design-frame-row="page-1/home.html"]'),
    ).toBeVisible();
    expect(await persisted()).toEqual(beforeUndoCreate);
    expect((await confirmed()).activePageId).toBe(secondPage);
    await releaseHistory();
    await expect.poll(async () => (await persisted()).pages.length).toBe(1);
    await expect.poll(confirmed).toMatchObject({
      activePageId: beforeUndoCreate.pages[0].id,
      selectedFrame: "page-1/home.html",
    });

    const beforeRedoCreate = await holdHistory("redo");
    await assertEmptyPage("Page 2");
    expect(await persisted()).toEqual(beforeRedoCreate);
    expect((await confirmed()).activePageId).toBe(beforeRedoCreate.pages[0].id);
    await releaseHistory();
    await expect.poll(confirmed).toMatchObject({
      activePageId: secondPage,
      selectedFrame: null,
      selectedNodeId: null,
      frameSelected: false,
    });
    check(
      "Page create Undo/Redo paints catalog, Layers and empty selection before the held engine reply",
      true,
    );

    await picker.click();
    await page
      .getByRole("menuitem", { name: "Rename page…", exact: true })
      .click();
    const title = page.getByRole("textbox", { name: "Page title" });
    await title.fill("Renamed");
    await title.press("Enter");
    await expect(picker).toHaveAccessibleName("Page: Renamed");
    const beforeUndoRename = await holdHistory("undo");
    await assertEmptyPage("Page 2");
    expect(await persisted()).toEqual(beforeUndoRename);
    await releaseHistory();
    await expect
      .poll(async () => (await persisted()).pages[1].title)
      .toBe("Page 2");
    check(
      "Page rename Undo paints its prior title while the engine reply is held",
      true,
    );

    await picker.click();
    await page
      .getByRole("menuitem", { name: "Delete page…", exact: true })
      .click();
    await expect(picker).toHaveAccessibleName("Page: Page 1");
    const beforeUndoDelete = await holdHistory("undo");
    await assertEmptyPage("Page 2");
    expect(await persisted()).toEqual(beforeUndoDelete);
    await releaseHistory();
    await expect.poll(confirmed).toMatchObject({
      activePageId: secondPage,
      selectedFrame: null,
      selectedNodeId: null,
      frameSelected: false,
    });
    check(
      "Undo of empty-page deletion restores that page without borrowing another page's frame",
      true,
    );

    // A later explicit page choice supersedes the history selection hint.
    await holdHistory("redo");
    await expect(picker).toHaveAccessibleName("Page: Page 1");
    await picker.click();
    await page
      .getByRole("menuitemradio", { name: "Page 1", exact: true })
      .click();
    const explicit = await confirmed();
    await releaseHistory();
    await expect.poll(confirmed).toEqual(explicit);
    check(
      "A page choice made while history is pending remains selected after authority settles",
      true,
    );

    // The page left for the one an undo or redo shows can be chosen again at once.
    await picker.click();
    await page.getByRole("menuitem", { name: "New page", exact: true }).click();
    await assertEmptyPage("Page 2");
    await holdHistory("undo");
    await releaseHistory();
    await expect(picker).toHaveAccessibleName("Page: Page 1");
    const firstPage = (await confirmed()).activePageId;
    await holdHistory("redo");
    await assertEmptyPage("Page 2");
    await picker.click();
    await page
      .getByRole("menuitemradio", { name: "Page 1", exact: true })
      .click();
    await expect(picker).toHaveAccessibleName("Page: Page 1");
    await expect(
      page.locator('[data-design-frame="page-1/home.html"]'),
    ).toBeVisible();
    await releaseHistory();
    await expect.poll(async () => (await persisted()).pages.length).toBe(2);
    await expect(picker).toHaveAccessibleName("Page: Page 1");
    expect((await confirmed()).activePageId).toBe(firstPage);
    check(
      "The page left for the one a running redo shows can be chosen again at once",
      true,
    );
  } finally {
    await page.evaluate(() => window.__zerosHarnessPages?.releaseHistory?.());
    await visitPageStorage(page);
    await page.evaluate((entries) => {
      localStorage.clear();
      for (const [key, value] of entries) localStorage.setItem(key, value);
    }, storage);
  }
}

async function visitPageStorage(page) {
  // Leave the live store so its unload flush cannot overwrite fixture edits.
  const url = `${new URL(page.url()).origin}/ui-smoke-design-pages-storage`;
  await page.route(
    url,
    (route) =>
      route.fulfill({
        contentType: "text/html",
        body: "<!doctype html><title>Design pages fixture storage</title>",
      }),
    { times: 1 },
  );
  await page.goto(url);
}

async function exerciseFirstPageVisit({ page, check }) {
  const origin = new URL(page.url()).origin;
  const harnessUrl = `${origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html?pages=1`;
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(harnessUrl, { waitUntil: "networkidle" });
  await openLayersDrawer(page);
  const picker = () => page.getByRole("button", { name: /^Page: / });
  const switchTo = async (title) => {
    await picker().click();
    await page.getByRole("menuitemradio", { name: title, exact: true }).click();
    await expect(picker()).toHaveAccessibleName("Page: " + title);
  };
  await picker().click();
  await page.getByRole("menuitem", { name: "New page", exact: true }).click();
  await expect(picker()).toHaveAccessibleName("Page: Page 2");
  await page.getByRole("button", { name: "Frame tool", exact: true }).click();
  const point = await designCanvasPoint(page, { empty: true });
  await page.mouse.click(point.x, point.y);
  await expect(
    page.locator('[data-design-frame="page-2/frame-1.html"]'),
  ).toBeVisible();
  await page.locator("[data-design-canvas-viewport]").focus();
  await page.keyboard.press("Escape");
  await expect(picker()).toHaveAccessibleName("Page: Page 2");
  await expect
    .poll(() =>
      page.evaluate(() => {
        const saved = JSON.parse(
          localStorage.getItem("zeros:design-workspace-ui-v1") ?? "{}",
        );
        const view = saved.ws_design_pages_harness;
        return (
          !!view?.activePageId && !view.frameSelected && !view.selectedNodeId
        );
      }),
    )
    .toBe(true);
  // Model an authored, unvisited page with a frame far beyond the default view.
  await visitPageStorage(page);
  await page.evaluate(() => {
    const fixtureKey = "zeros:harness-design-pages-v1";
    const fixture = JSON.parse(localStorage.getItem(fixtureKey));
    const second = fixture.snapshot.pages[1];
    for (const frame of [...fixture.snapshot.frames, ...fixture.documents]) {
      if (frame.pageId === second.id) frame.x = 6000;
    }
    localStorage.setItem(fixtureKey, JSON.stringify(fixture));
    const viewKey = "zeros:design-workspace-ui-v1";
    const memory = JSON.parse(localStorage.getItem(viewKey));
    const view = memory.ws_design_pages_harness;
    delete view.byPage[second.id];
    view.activePageId = fixture.snapshot.pages[0].id;
    Object.assign(view, view.byPage[view.activePageId]);
    view.frameSelected = false;
    view.selectedNodeId = null;
    view.selectedNodeIds = [];
    localStorage.setItem(viewKey, JSON.stringify(memory));
  });
  await page.goto(harnessUrl, { waitUntil: "networkidle" });
  await openLayersDrawer(page);
  await expect(picker()).toHaveAccessibleName("Page: Page 1");
  await switchTo("Page 2");
  const safe = await designCanvasSafeRect(page);
  await expect
    .poll(async () => {
      const rect = await page
        .locator('[data-design-frame="page-2/frame-1.html"]')
        .boundingBox();
      return (
        rect &&
        Math.min(rect.x + rect.width, safe.right) -
          Math.max(rect.x, safe.left) >=
          4
      );
    })
    .toBe(true);
  const camera = { zoom: 0.25, panX: -30000, panY: -20000 };
  await page.evaluate(async (next) => {
    const { useDesignWorkspaceUiStore } =
      await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-ui.ts");
    useDesignWorkspaceUiStore
      .getState()
      .setViewport("ws_design_pages_harness", next);
  }, camera);
  const currentCamera = () =>
    page.evaluate(async () => {
      const { designWorkspaceView } =
        await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-ui.ts");
      const { zoom, panX, panY } = designWorkspaceView(
        "ws_design_pages_harness",
      );
      return { zoom, panX, panY };
    });
  await switchTo("Page 1");
  await switchTo("Page 2");
  expect(await currentCamera()).toEqual(camera);
  await expect
    .poll(() =>
      page.evaluate(() => {
        const saved = JSON.parse(
          localStorage.getItem("zeros:design-workspace-ui-v1"),
        );
        return saved.ws_design_pages_harness.panX;
      }),
    )
    .toBe(camera.panX);
  await page.reload({ waitUntil: "networkidle" });
  await expect(picker()).toHaveAccessibleName("Page: Page 2");
  expect(await currentCamera()).toEqual(camera);
  check(
    "First visits fit off-screen page frames; remembered cameras survive switches and reload",
    true,
  );
}

async function exercisePageLayersNavigation({ page, check }) {
  const origin = new URL(page.url()).origin;
  await page.goto(
    `${origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html?denseLayers=1`,
    { waitUntil: "networkidle" },
  );
  await openLayersDrawer(page);
  const panel = page.locator("[data-design-sidebar-panel]");
  const tree = panel.getByRole("tree");
  await expect
    .poll(() =>
      tree.evaluate((element) => element.getBoundingClientRect().height),
    )
    .toBeGreaterThan(10_000 * 28);
  const rows = tree.locator("[data-design-panel-row]");
  await rows.first().focus();
  await page.keyboard.press("End");
  await expect
    .poll(() =>
      rows.last().evaluate((element) => document.activeElement === element),
    )
    .toBe(true);
  await expect
    .poll(() =>
      panel
        .locator("[data-radix-scroll-area-viewport]")
        .evaluate((element) => element.scrollTop),
    )
    .toBeGreaterThan(0);
  expect(await rows.count()).toBeLessThan(100);
  await page.keyboard.press("Home");
  await expect(rows.first()).toBeFocused();
  check(
    "Page-aware Layers virtualization preserves End and Home keyboard focus",
    true,
  );
}

async function exercisePages({ page, check }) {
  const origin = new URL(page.url()).origin;
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(
    `${origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html?pages=1`,
    { waitUntil: "networkidle" },
  );
  await openLayersDrawer(page);
  const picker = () => page.getByRole("button", { name: /^Page: / });
  const viewport = page.locator("[data-design-canvas-viewport]");
  const view = () =>
    page.evaluate(async () => {
      const { designWorkspaceView } =
        await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-ui.ts");
      const {
        activePageId,
        zoom,
        panX,
        panY,
        canvasBackground,
        selectedFrame,
        selectedNodeId,
        frameSelected,
      } = designWorkspaceView("ws_design_pages_harness");
      return {
        activePageId,
        zoom,
        panX,
        panY,
        canvasBackground,
        selectedFrame,
        selectedNodeId,
        frameSelected,
      };
    });
  const switchTo = async (title) => {
    await picker().click();
    await page.getByRole("menuitemradio", { name: title, exact: true }).click();
    await expect(picker()).toHaveAccessibleName("Page: " + title);
  };
  const setBackground = async (hex) => {
    await showPropertiesTab(page);
    const field = page.getByRole("textbox", {
      name: "Canvas background",
      exact: true,
    });
    await field.fill(hex);
    await field.press("Enter");
    await expect(field).toHaveValue(hex);
  };
  const pan = async (x, y) => {
    const before = await view();
    const point = await designCanvasPoint(page, { empty: true });
    await page.mouse.move(point.x, point.y);
    await page.mouse.wheel(x, y);
    await expect.poll(async () => (await view()).panX).toBe(before.panX - x);
    await expect.poll(async () => (await view()).panY).toBe(before.panY - y);
  };
  const createFrame = async () => {
    await page.getByRole("button", { name: "Frame tool", exact: true }).click();
    const point = await designCanvasPoint(page, { empty: true });
    await page.mouse.click(point.x, point.y);
  };
  const deselect = async () => {
    await viewport.focus();
    await page.keyboard.press("Escape");
    await expect.poll(() => page.evaluate(async () => {
      const { designWorkspaceView } =
        await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-ui.ts");
      const view = designWorkspaceView("ws_design_pages_harness");
      return !view.frameSelected && !view.selectedNodeId;
    })).toBe(true);
  };
  await expect(picker()).toHaveAccessibleName("Page: Page 1");
  await expect(
    page.locator(
      '[data-design-frame="page-1/home.html"] iframe[data-design-document-ready]',
    ),
  ).toBeVisible();
  await picker().focus();
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("menuitemradio", { name: "Page 1", exact: true }),
  ).toBeFocused();
  await expect(
    page.getByRole("group", { name: "Pages", exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("menuitemradio", { checked: true })).toHaveCount(
    1,
  );
  await page.keyboard.press("Escape");
  await expect(picker()).toBeFocused();
  await setBackground("345678");
  await pan(100, 60);
  const alpha = await view();
  await picker().click();
  await page.getByRole("menuitem", { name: "New page", exact: true }).click();
  await expect(picker()).toHaveAccessibleName("Page: Page 2");
  await expect(page.locator("[data-design-frame]")).toHaveCount(0);
  await createFrame();
  await expect(
    page.locator('[data-design-frame="page-2/frame-1.html"]'),
  ).toBeVisible();
  await expect(
    page.locator('[data-design-frame-row="page-1/home.html"]'),
  ).toHaveCount(0);
  await deselect();
  await setBackground("654321");
  await pan(-80, -40);
  const beta = await view();
  await picker().click();
  await expect(page.getByRole("menuitemradio")).toHaveCount(2);
  await expect(
    page.getByRole("menuitemradio", { name: "Page 2", exact: true }),
  ).toBeChecked();
  await expect(page.getByRole("menuitemradio", { checked: true })).toHaveCount(
    1,
  );
  await expect(page.getByRole("menu")).toHaveCSS("opacity", "1");
  await page
    .getByRole("menuitemradio", { name: "Page 1", exact: true })
    .click();
  await expect(
    page.locator('[data-design-frame="page-1/home.html"]'),
  ).toBeVisible();
  await expect.poll(view).toEqual(alpha);
  await expect(
    page.locator('[data-design-frame="page-2/frame-1.html"]'),
  ).toHaveCount(0);
  await switchTo("Page 2");
  await expect.poll(view).toEqual(beta);
  check(
    "Design pages restore distinct cameras, backgrounds and frame ownership across A → B → A",
    true,
  );

  // A delayed frame write remains on its submitted page; its reply cannot
  // select or pan the page the user switched to.
  await page.evaluate(() => {
    window.__zerosHarnessPages.holdCreate = true;
  });
  await createFrame();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          window.__zerosHarnessPages.calls.filter(
            (call) => call.op === "design.frame.create",
          ).length,
      ),
    )
    .toBe(2);
  await switchTo("Page 1");
  const beforeReply = await view();
  await page.evaluate(() => window.__zerosHarnessPages.releaseCreate());
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const { designWorkspaceSnapshotCache } =
          await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-cache.ts");
        return designWorkspaceSnapshotCache.peekSnapshot(
          "ws_design_pages_harness",
        ).data.frames.length;
      }),
    )
    .toBe(3);
  expect(await view()).toEqual(beforeReply);
  await expect(
    page.locator('[data-design-frame="page-2/frame-2.html"]'),
  ).toHaveCount(0);
  check(
    "Design pages ignore a frame-creation reply after leaving its captured page",
    true,
  );

  // Native inspector blur caused by the picker still commits to the old page.
  await page
    .getByRole("textbox", { name: "Canvas background", exact: true })
    .fill("456789");
  await switchTo("Page 2");
  await expect(
    page.getByRole("textbox", { name: "Canvas background", exact: true }),
  ).toHaveValue("654321");
  await switchTo("Page 1");
  await expect(
    page.getByRole("textbox", { name: "Canvas background", exact: true }),
  ).toHaveValue("456789");
  await picker().click();
  await page
    .getByRole("menuitem", { name: "Rename page…", exact: true })
    .click();
  const input = page.getByRole("textbox", { name: "Page title" });
  await expect(input).toBeFocused();
  await input.fill("Landing screens");
  await input.press("Enter");
  await expect(picker()).toHaveAccessibleName("Page: Landing screens");
  await expect(picker()).toBeFocused();
  // Saving an unchanged title returns focus just like a successful rename.
  await picker().click();
  await page
    .getByRole("menuitem", { name: "Rename page…", exact: true })
    .click();
  await input.press("Enter");
  await expect(picker()).toBeFocused();
  // Escape cancels without the subsequent blur submitting a rename.
  await picker().click();
  await page
    .getByRole("menuitem", { name: "Rename page…", exact: true })
    .click();
  await input.fill("Cancelled");
  await input.press("Escape");
  await expect(picker()).toHaveAccessibleName("Page: Landing screens");
  await expect(picker()).toBeFocused();
  await picker().click();
  await page.getByRole("menuitem", { name: "Rename page…", exact: true }).click();
  await input.fill("Half a title");
  const renames = () => page.evaluate(() => window.__zerosHarnessWorkbenchOperations.filter((op) => op === "design.page.rename").length);
  const renamed = await renames();
  await page.evaluate(() => window.__zerosHarnessDesignSurface.active(false));
  await expect(input).toBeHidden();
  await page.waitForTimeout(300);
  await page.evaluate(() => window.__zerosHarnessDesignSurface.active(true));
  check("leaving the tab does not save an unfinished page title", (await renames()) === renamed);
  if (await input.count()) await input.press("Escape");
  await expect(picker()).toHaveAccessibleName("Page: Landing screens");
  // The picker lives in the Design top bar ("directory / page"), not the panel.
  const topBar = page.locator("[data-design-directory-header]");
  const pageHeaderTitle = page.locator('[data-design-inspector-header][data-design-selection-type="Page"] [data-design-inspector-title]');
  check("the page picker sits in the top bar after the directory, and the panel header only names the page",
    (await topBar.getByRole("button", { name: /^Page: / }).count()) === 1 &&
      (await page.locator("[data-design-inspector-header]").getByRole("button", { name: /^Page: / }).count()) === 0 &&
      (await pageHeaderTitle.innerText()) === "Landing screens");
  // A long page name truncates; the right-hand buttons keep their place.
  const toggle = topBar.getByRole("button", { name: "Toggle properties panel" });
  const toggleBefore = await toggle.boundingBox();
  const renameTo = async (value) => {
    await picker().click();
    await page.getByRole("menuitem", { name: "Rename page…", exact: true }).click();
    await input.fill(value);
    await input.press("Enter");
    await expect(picker()).toHaveAccessibleName(`Page: ${value}`);
  };
  await renameTo("A very long page name ".repeat(5).trim());
  const toggleAfter = await toggle.boundingBox();
  check("a long page name leaves the top bar's right-hand buttons where they were",
    toggleAfter.x === toggleBefore.x, JSON.stringify({ toggleBefore, toggleAfter }));
  const wide = page.viewportSize();
  await page.setViewportSize({ width: 560, height: wide.height });
  await expect.poll(async () => (await topBar.boundingBox()).width).toBeLessThan(600);
  const narrow = await page.evaluate(() => {
    const bar = document.querySelector("[data-design-directory-header]").getBoundingClientRect();
    const name = document.querySelector("[data-design-page-trigger] > span");
    const toggle = document.querySelector('[data-design-directory-header] [aria-label="Toggle properties panel"]').getBoundingClientRect();
    const trigger = document.querySelector("[data-design-page-trigger]").getBoundingClientRect();
    return { truncated: name.scrollWidth > name.clientWidth, visible: name.clientWidth > 40, fits: trigger.right <= toggle.left && toggle.right <= bar.right };
  });
  check("in a narrow column the long page name truncates and the right-hand buttons stay in the bar",
    narrow.truncated && narrow.visible && narrow.fits, JSON.stringify(narrow));
  await page.setViewportSize(wide);
  await renameTo("Landing screens");
  // Keys on the page trigger (where its menu returns focus) stay off the canvas.
  const frames = page.locator("[data-design-frame]");
  const frameCount = await frames.count();
  if (frameCount) {
    // Zoom to fit after the narrow view so the page bar is clear of the label.
    await page.getByLabel("Design canvas", { exact: true }).focus();
    await page.keyboard.press("Shift+Digit1");
    await frames.first().locator("[data-design-frame-label]").click();
    await expect.poll(async () => (await page.evaluate(async () => {
      const { designWorkspaceView } =
        await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-ui.ts");
      return designWorkspaceView("ws_design_pages_harness").frameSelected;
    }))).toBe(true);
    await picker().focus();
    for (const key of ["Backspace", "Delete", "t", "ArrowRight"]) await page.keyboard.press(key);
    await page.waitForTimeout(150);
    check("Delete, tool and arrow keys on the page trigger never reach the selected frame",
      (await frames.count()) === frameCount &&
        (await page.locator("[data-design-canvas-viewport]").getAttribute("data-design-active-tool")) === "select");
  }
  await switchTo("Page 2");
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          JSON.parse(
            localStorage.getItem("zeros:design-workspace-ui-v1") ?? "{}",
          ).ws_design_pages_harness?.activePageId,
      ),
    )
    .toBe(beta.activePageId);
  await page.reload({ waitUntil: "networkidle" });
  await expect(picker()).toHaveAccessibleName("Page: Page 2");
  expect(await view()).toMatchObject({
    activePageId: beta.activePageId,
    zoom: beta.zoom,
    panX: beta.panX,
    panY: beta.panY,
    canvasBackground: beta.canvasBackground,
  });
  await switchTo("Landing screens");
  check("Design pages reload the active page and its saved view", true);

  // Shared Files uses the real section and tree with the pages layout.
  await page.goto(
    `${origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html?pages=1&workbench`,
    { waitUntil: "networkidle" },
  );
  await openLayersDrawer(page);
  await page.getByRole("tab", { name: "Files", exact: true }).click();
  const files = page.getByTestId("design-files-section");
  await expect(files).toBeVisible();
  const designFolder = files.locator('[data-item-path="North One - Design/"]');
  await designFolder.click();
  await expect(
    files.locator('[data-item-path="North One - Design/meta/"]'),
  ).toBeVisible();
  await expect(
    files.locator('[data-item-path="North One - Design/page-1/"]'),
  ).toBeVisible();
  await expect(
    files.locator('[data-item-path="North One - Design/rules.md"]'),
  ).toBeVisible();
  await expect(
    files.locator('[data-item-path="North One - Design/tokens.css"]'),
  ).toBeVisible();
  check(
    "Files Design files section includes meta, page folders, rules and shared tokens",
    true,
  );
  await page.locator('[data-workbench-tab][aria-label="Design"]').click();
  await expect(picker()).toHaveAccessibleName("Page: Landing screens");
  await picker().click();
  await page
    .getByRole("menuitem", { name: "Delete page…", exact: true })
    .click();
  await expect(
    page.getByRole("dialog", { name: "Delete page “Landing screens”?" }),
  ).toBeVisible();
  await expect(
    page.getByText("Deletes its 1 frame. Other files in", {
      exact: false,
    }),
  ).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCSS("opacity", "1");
  await page.getByRole("button", { name: "Delete page", exact: true }).click();
  await expect(picker()).toHaveAccessibleName("Page: Page 2");
  await page.reload({ waitUntil: "networkidle" });
  await expect(picker()).toHaveAccessibleName("Page: Page 2");
  expect(await view()).toMatchObject({
    activePageId: beta.activePageId,
    canvasBackground: beta.canvasBackground,
  });
  await picker().click();
  await expect(
    page.getByRole("menuitem", { name: "Delete page…", exact: true }),
  ).toHaveAttribute("aria-disabled", "true");
  await page.keyboard.press("Escape");
  check(
    "Design pages: keyboard picker, confirmed creation, isolation, inline rename, deletion and reload",
    true,
  );
}
