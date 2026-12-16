import { expect } from "@playwright/test";
import { clickFramePlay, designFrameElementBox, editLayer, framePlayToggle, openLayersDrawer, showPropertiesTab } from "./ui-smoke-design-helpers.mjs";
import { runDesignSavedEditingRaceSmoke, runDesignSavedEditingRevisionSmoke } from "./ui-smoke-design-saved-editing.mjs";

/* global window, getComputedStyle */

/** Real canvas controls, opaque production runtime and retained-surface lifecycle. */
export async function runDesignFramePlaybackSmoke({ page, check }) {
  await page.setViewportSize({ width: 1440, height: 1000 });
  // Saved editing keeps a live document for the selected frame, so the
  // checks below start, as a person would, with the home frame selected.
  await page.goto(
    `${new URL(page.url()).origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html?designTokens`,
    { waitUntil: "networkidle" },
  );
  await openLayersDrawer(page);
  await editLayer(page, page.locator('[data-design-frame-row="home.html"]'));
  await runDesignSavedEditingRevisionSmoke({ page, check });
  // A folder change must retire the editing document as well as a playing
  // document, including any pending restoration of advisory stylesheets.
  await runDesignSavedEditingRaceSmoke({ page, check, changes: ["root-ABA"] });
  await page.goto(
    `${new URL(page.url()).origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html?frameMotion&framePlayback`,
    { waitUntil: "networkidle" },
  );
  await openLayersDrawer(page);
  const canvas = page.locator("[data-design-canvas-viewport]");
  const frame = page.locator('[data-design-frame="home.html"]');
  // Q3: Play and Stop live in the Properties panel header, not on the label.
  const play = framePlayToggle(page, "home.html");
  const content = () =>
    page.frameLocator(
      '[data-design-frame="home.html"] iframe[data-design-document-buffer="displayed"]',
    );
  const root = () => content().locator('[data-oid="home-main"]');
  const running = () =>
    root().evaluate((node) =>
      node
        .getAnimations()
        .some((animation) => animation.playState === "running"),
    );
  const stopped = async () => {
    await expect(frame).not.toHaveAttribute("data-design-frame-playing", "");
    await expect(
      frame.locator("iframe[data-design-document-ready]"),
    ).toBeVisible();
    await expect.poll(running).toBe(false);
  };

  await expect(page.locator("[data-design-frame] [data-design-frame-play]")).toHaveCount(0);
  await stopped();
  await expect(frame.locator("iframe")).toHaveAttribute("inert", "");
  const frameRect = await frame.boundingBox();
  // Figma's compact chrome: an 11px name, 4px above the frame, and nothing else.
  const nameRect = await frame.locator("[data-design-frame-name]").boundingBox();
  expect(frameRect.y - (nameRect.y + nameRect.height)).toBeCloseTo(4, 0);
  expect(await frame.locator("[data-design-frame-name]").evaluate((node) => getComputedStyle(node).fontSize)).toBe("11px");
  check("a frame label is its 11px name only, 4px above the frame, with no Play on the canvas", true);

  // The header offers Play for a selected frame only, never for the page.
  const emptyCanvas = { x: frameRect.x + 20, y: frameRect.y + frameRect.height + 60 };
  await page.mouse.click(emptyCanvas.x, emptyCanvas.y);
  await showPropertiesTab(page);
  await expect(page.locator("[data-design-inspector-header]")).toBeVisible();
  await expect(page.locator("[data-design-inspector-header] [data-design-frame-play]")).toHaveCount(0);
  await editLayer(page, page.locator('[data-design-frame-row="home.html"]'));
  await expect(play).toHaveAttribute("aria-pressed", "false");
  await expect(play).toHaveAccessibleName("Play Launch home");
  check("the Properties header offers Play for a selected frame and none for the page", true);

  await clickFramePlay(page, "home.html");
  await expect(play).toHaveAttribute("aria-pressed", "true");
  await expect(play).toHaveAccessibleName("Stop Launch home");
  await expect(page.locator("[data-design-inspector-header] [data-design-inspector-title]")).toHaveText("Launch home");
  await expect(page.locator("[data-design-frame-playing-status]")).toHaveText("Playing");
  await expect.poll(running).toBe(true);
  check("while a frame plays the header names it with Playing and Stop", true);
  await expect(frame.locator("iframe")).not.toHaveAttribute("inert", "");
  await expect(
    frame.locator(
      "[data-design-high-resolution-tile], [data-design-frame-transition-cover]",
    ),
  ).toHaveCount(0);
  const initial = await root().evaluate(
    (node) => node.getAnimations()[0].currentTime,
  );
  await expect
    .poll(() => root().evaluate((node) => node.getAnimations()[0].currentTime))
    .toBeGreaterThan(initial + 250);
  check(
    "Play runs the main frame's authored loop and closes editing overlays",
    true,
  );

  const control = content().getByLabel("Try this control");
  const controlBox = await designFrameElementBox(content().owner(), control);
  await page.mouse.click(
    controlBox.x + controlBox.width / 2,
    controlBox.y + controlBox.height / 2,
  );
  await expect(control).toBeChecked();
  const hoverBox = await designFrameElementBox(
    content().owner(),
    content().getByRole("button", { name: "Hover preview" }),
  );
  await page.mouse.move(
    hoverBox.x + hoverBox.width / 2,
    hoverBox.y + hoverBox.height / 2,
  );
  await expect
    .poll(() =>
      content()
        .getByRole("button", { name: "Hover preview" })
        .evaluate((node) => getComputedStyle(node).borderRadius),
    )
    .toBe("24px");
  await page.keyboard.press("Escape");
  await stopped();
  await expect(content().getByLabel("Try this control")).not.toBeChecked();
  check(
    "native HTML controls and hover transitions work; Escape restores the saved editing document",
    true,
  );

  // Native keyboard activation must not be swallowed by the canvas's Space pan,
  // and focus follows the toggle from Play to Stop and back.
  await editLayer(page, page.locator('[data-design-frame-row="home.html"]'));
  await play.focus();
  await page.keyboard.press("Space");
  await expect.poll(running).toBe(true);
  await expect(play).toHaveAttribute("aria-pressed", "true");
  await expect(play).toBeFocused();
  await page.keyboard.press("Enter");
  await stopped();
  await expect(play).toHaveAttribute("aria-pressed", "false");
  await expect(play).toBeFocused();
  check(
    "the Play toggle supports Space and Enter without starting a canvas gesture, and Stop returns to the frame",
    true,
  );

  await clickFramePlay(page, "home.html");
  await expect.poll(running).toBe(true);
  await editLayer(page, page.locator('[data-design-layer-id="home-heading"]'));
  await stopped();
  await expect(
    frame.locator('[data-design-element-overlay="home-heading"]'),
  ).toBeVisible();
  check(
    "selecting a layer inside the playing frame restores editing and its selection geometry",
    true,
  );

  await clickFramePlay(page, "home.html");
  await expect.poll(running).toBe(true);
  const pricing = page.locator('[data-design-frame="pricing.html"]');
  const pricingPlay = framePlayToggle(page, "pricing.html");
  await clickFramePlay(page, "pricing.html");
  await expect(pricingPlay).toHaveAttribute("aria-pressed", "true");
  await expect(pricing.locator("iframe[data-design-frame-live]")).toBeVisible();
  await stopped();
  await expect(page.locator("[data-design-frame-playing]")).toHaveCount(1);
  await clickFramePlay(page, "pricing.html");
  check(
    "playing another frame retires the first, including frames without authored motion",
    true,
  );

  await clickFramePlay(page, "home.html");
  await expect.poll(running).toBe(true);
  await page.evaluate(() => window.__zerosHarnessDesignSurface.active(false));
  await expect(page.locator("[data-design-frame-playing]")).toHaveCount(0);
  await page.evaluate(() => window.__zerosHarnessDesignSurface.active(true));
  await stopped();
  check(
    "hiding and revealing a retained Design surface never resumes playback",
    true,
  );

  await clickFramePlay(page, "home.html");
  await expect.poll(running).toBe(true);
  await editLayer(page, page.locator('[data-design-frame-row="pricing.html"]'));
  await stopped();
  await clickFramePlay(page, "home.html");
  await expect.poll(running).toBe(true);
  await page.evaluate(() =>
    window.__zerosHarnessDesignSurface.owner("playback-org-local"),
  );
  await page.evaluate(() =>
    window.__zerosHarnessDesignSurface.owner("ws_design_harness"),
  );
  await stopped();
  check(
    "editing another frame and owner round trips retire the playback session",
    true,
  );

  await clickFramePlay(page, "home.html");
  await expect.poll(running).toBe(true);
  await page.evaluate(() => {
    window.__zerosHarnessDesignSurface.ui
      .getState()
      .setViewport("ws_design_harness", { panX: -10_000, panY: -10_000 });
  });
  await expect(frame).not.toHaveAttribute("data-design-frame-playing", "");
  // Play for a frame out of view keeps its selection and says why.
  await clickFramePlay(page, "home.html");
  await expect(page.getByText("Bring Launch home into view to play it.")).toBeVisible();
  await expect(frame).toHaveAttribute("data-design-frame-selected", "");
  await expect(frame).not.toHaveAttribute("data-design-frame-playing", "");
  await canvas.focus();
  await page.keyboard.press("Shift+1");
  await stopped();
  check("panning a playing frame out of view stops background animation; Play out of view keeps the selection and says why", true);

  // Exercise both sides of the high-resolution cutoff and a label long
  // enough to need the whole width the frame gives it.
  await page.evaluate(() => {
    const { snapshots } = window.__zerosHarnessDesignSurface;
    const snapshot = snapshots.getSnapshot("ws_design_harness").data;
    snapshots.setData("ws_design_harness", {
      ...snapshot,
      frames: snapshot.frames.map((item) =>
        item.file === "home.html"
          ? {
              ...item,
              title:
                "Launch home with a very long title that runs past the frame's width",
            }
          : item,
      ),
    });
  });
  await page.evaluate(() => {
    window.__zerosHarnessDesignSurface.ui
      .getState()
      .setSelection("ws_design_harness", "home.html", null, undefined, { frameSelected: true });
  });
  await expect(frame).toHaveAttribute("data-design-frame-selected", "");
  for (const zoom of [0.1, 0.5, 1.5]) {
    await page.evaluate((zoom) => {
      window.__zerosHarnessDesignSurface.ui
        .getState()
        .setViewport("ws_design_harness", {
          zoom,
          panX: 900 - 1440 * zoom,
          panY: 120,
        });
    }, zoom);
    const bounds = await frame.boundingBox();
    const label = await frame
      .locator("[data-design-frame-label]")
      .boundingBox();
    expect(label.x + label.width).toBeLessThanOrEqual(bounds.x + bounds.width + 1);
  }
  await clickFramePlay(page, "home.html");
  await expect.poll(running).toBe(true);
  await expect(frame.locator("[data-design-high-resolution-tile]")).toHaveCount(
    0,
  );
  check(
    "a long name stays within its frame at small and large zooms, and no still tile covers playback",
    true,
  );

  // Publish a new exact generation through the same caches as a file watcher.
  await page.evaluate(() => {
    const { snapshots, documents, documentKey } =
      window.__zerosHarnessDesignSurface;
    const snapshot = snapshots.getSnapshot("ws_design_harness").data;
    const frame = snapshot.frames.find((item) => item.file === "home.html");
    const document = documents.getSnapshot(
      documentKey("ws_design_harness", frame.file, frame.sourceVersion),
    ).data;
    const sourceVersion = "e".repeat(24);
    documents.setData(
      documentKey("ws_design_harness", frame.file, sourceVersion),
      {
        ...document,
        sourceVersion,
        srcDoc: document.srcDoc.replaceAll(frame.sourceVersion, sourceVersion),
      },
    );
    snapshots.setData("ws_design_harness", {
      ...snapshot,
      frames: snapshot.frames.map((item) =>
        item.file === frame.file
          ? { ...item, title: "Launch home", sourceVersion }
          : item,
      ),
    });
  });
  await stopped();
  check(
    "a source update stops playback before the replacement document becomes interactive",
    true,
  );

  await clickFramePlay(page, "home.html");
  await expect.poll(running).toBe(true);
  await page.evaluate(() => {
    const { snapshots } = window.__zerosHarnessDesignSurface;
    const snapshot = snapshots.getSnapshot("ws_design_harness").data;
    snapshots.setData("ws_design_harness", {
      ...snapshot,
      protocolCapability: "c".repeat(64),
    });
  });
  await stopped();
  check(
    "an engine capability replacement retires the old playback session",
    true,
  );

  // Model an engine whose still-valid v2 document predates the opt-in method.
  await page.evaluate(() => {
    const { snapshots, documents, documentKey } =
      window.__zerosHarnessDesignSurface;
    const snapshot = snapshots.getSnapshot("ws_design_harness").data;
    const frame = snapshot.frames.find((item) => item.file === "home.html");
    const key = documentKey(
      "ws_design_harness",
      frame.file,
      frame.sourceVersion,
    );
    const document = documents.getSnapshot(key).data;
    // Every opt-in method newer than stylesheet previews is absent.
    const srcDoc = document.srcDoc.replace(
      /var OPT_IN_METHODS = \[[^\]]*"setPlayback"[^\]]*\];/,
      'var OPT_IN_METHODS = ["previewStylesheet"];',
    );
    if (srcDoc === document.srcDoc)
      throw new Error(
        "Legacy runtime fixture did not remove playback capability",
      );
    documents.setData(key, { ...document, srcDoc });
  });
  await clickFramePlay(page, "home.html");
  await expect(
    page.getByText(/Frame playback needs an updated Design runtime/),
  ).toBeVisible();
  await stopped();
  await expect(page.locator("iframe[data-design-frame-live]")).toHaveCount(0);
  check(
    "an older runtime returns to editing with a restart message instead of a false playing state",
    true,
  );

  await page.goto(
    `${new URL(page.url()).origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html?pages&frameMotion&framePlayback`,
    { waitUntil: "networkidle" },
  );
  await openLayersDrawer(page);
  const pageFrame = page.locator('[data-design-frame="page-1/home.html"]');
  await clickFramePlay(page, "page-1/home.html");
  await expect(
    pageFrame.locator("iframe[data-design-frame-live]"),
  ).toBeVisible();
  await page.getByRole("button", { name: /^Page: / }).click();
  await page.getByRole("menuitem", { name: "New page", exact: true }).click();
  await expect(pageFrame).toHaveCount(0);
  await expect(page.locator("iframe[data-design-frame-live]")).toHaveCount(0);
  await page.getByRole("button", { name: /^Page: / }).click();
  await page
    .getByRole("menuitemradio", { name: "Page 1", exact: true })
    .click();
  await expect(page.locator("[data-design-frame-playing]")).toHaveCount(0);
  await expect(
    pageFrame.locator("iframe[data-design-document-ready]"),
  ).toHaveAttribute("inert", "");
  check(
    "page switching disposes playback and returning to the original page stays in editing mode",
    true,
  );
}
