import { expect } from "@playwright/test";
import { designCanvasPoint, editLayer, openLayersDrawer, pressDesignScrub } from "./ui-smoke-design-helpers.mjs";

async function openDesign(page) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(
    `${new URL(page.url()).origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html`,
    { waitUntil: "networkidle" },
  );
  await openLayersDrawer(page);
  // Previous workbench scenarios persist their camera. Keep each gesture's
  // hit targets on screen regardless of that caller's viewport and framing.
  await page.evaluate(async () => {
    const { useDesignWorkspaceUiStore } =
      await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-ui.ts");
    useDesignWorkspaceUiStore.getState().setViewport("ws_design_harness", {
      zoom: 0.25,
      panX: 64,
      panY: 96,
    });
  });
  await editLayer(page, page.locator('[data-design-layer-id="home-heading"]'));
  await expect(
    page.getByRole("textbox", { name: "Size", exact: true }),
  ).toHaveValue("88");
}

const styleWrites = (page) =>
  page.evaluate(
    () =>
      (window.__zerosHarnessDesignShortcutOperations ?? []).filter(
        (op) => op === "style:end",
      ).length,
  );

export async function runDesignCameraHandoffSmoke({ page, check }) {
  await openDesign(page);
  const canvas = page.locator("[data-design-canvas-viewport]");
  const point = await designCanvasPoint(page, { empty: true });
  const camera = () =>
    page.locator("[data-design-canvas-world]").evaluate((world) => {
      const matrix = new DOMMatrix(getComputedStyle(world).transform);
      return { zoom: matrix.a, panX: matrix.e, panY: matrix.f };
    });
  const nearCamera = (value) =>
    Object.fromEntries(
      Object.entries(value).map(([key, number]) => [
        key,
        expect.closeTo(number, 3),
      ]),
    );
  const injectWheelBeforePan = () =>
    canvas.evaluate((element) => {
      element.addEventListener(
        "pointerdown",
        (event) => {
          // Dispatch in the same task so the hand begins before wheel's 80ms store
          // settlement, regardless of the test runner's transport latency.
          element.dispatchEvent(
            new WheelEvent("wheel", {
              bubbles: true,
              cancelable: true,
              ctrlKey: true,
              deltaY: -40,
              clientX: event.clientX,
              clientY: event.clientY,
            }),
          );
          const world = element.querySelector("[data-design-canvas-world]");
          const matrix = new DOMMatrix(getComputedStyle(world).transform);
          window.__zerosCameraHandoffStart = {
            zoom: matrix.a,
            panX: matrix.e,
            panY: matrix.f,
          };
        },
        { capture: true, once: true },
      );
    });
  await page.mouse.move(point.x, point.y);
  await injectWheelBeforePan();
  await page.mouse.down({ button: "middle" });
  const start = await page.evaluate(() => window.__zerosCameraHandoffStart);
  await page.mouse.move(point.x + 60, point.y + 30);
  await expect
    .poll(camera)
    .toEqual(
      nearCamera({ ...start, panX: start.panX + 60, panY: start.panY + 30 }),
    );
  await page.mouse.up({ button: "middle" });
  await page.waitForTimeout(120);
  expect(await camera()).toEqual(
    nearCamera({ ...start, panX: start.panX + 60, panY: start.panY + 30 }),
  );

  await injectWheelBeforePan();
  await page.mouse.down({ button: "middle" });
  const cancelStart = await page.evaluate(
    () => window.__zerosCameraHandoffStart,
  );
  await page.mouse.move(point.x + 110, point.y + 50);
  await page.keyboard.press("Escape");
  await page.mouse.up({ button: "middle" });
  await expect.poll(camera).toEqual(nearCamera(cancelStart));
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const { designWorkspaceView } =
          await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-ui.ts");
        const { zoom, panX, panY } = designWorkspaceView("ws_design_harness");
        return { zoom, panX, panY };
      }),
    )
    .toEqual(nearCamera(cancelStart));
  check(
    "hand panning continues the painted wheel camera and Escape restores that exact camera",
    true,
  );
}

export async function runDesignInspectorScrubIntegritySmoke({ page, check }) {
  await openDesign(page);
  // W shows the measured number; its sizing word keeps the mode.
  const width = page.getByRole("textbox", { name: "W", exact: true });
  const widthSizing = page.getByRole("button", { name: /^Width sizing: / });
  await expect(width).toHaveValue("900");
  await expect(widthSizing).toHaveAccessibleName("Width sizing: Fill");
  await page.getByRole("button", { name: "Scrub W", exact: true }).click();
  await expect(width).toHaveValue("900");
  await expect(widthSizing).toHaveAccessibleName("Width sizing: Fill");
  expect(await styleWrites(page)).toBe(0);

  const size = page.getByRole("textbox", { name: "Size", exact: true });
  const scrub = page.getByRole("button", { name: "Scrub Size", exact: true });
  await scrub.scrollIntoViewIfNeeded();
  for (const cancellation of ["escape", "blur", "capture"]) {
    const start = await pressDesignScrub(page, scrub);
    await page.mouse.move(start.x + 24, start.y);
    await expect(size).toHaveValue("112");
    if (cancellation === "escape") await page.keyboard.press("Escape");
    else if (cancellation === "blur")
      await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    else await scrub.dispatchEvent("lostpointercapture", { pointerId: 1 });
    await page.mouse.up();
    await expect(size).toHaveValue("88");
    expect(await styleWrites(page)).toBe(0);
  }
  const start = await pressDesignScrub(page, scrub);
  await page.mouse.move(start.x + 12, start.y);
  await page.mouse.up();
  await expect(size).toHaveValue("100");
  await expect.poll(() => styleWrites(page)).toBe(1);
  check(
    "inspector scrub clicks preserve Fill/Hug; cancelled drags restore the value without a write",
    true,
  );
}

export async function runDesignMarqueeSelectionRaceSmoke({ page, check }) {
  await openDesign(page);
  const frame = await page
    .locator('[data-design-frame="home.html"]')
    .boundingBox();
  await page.evaluate(async () => {
    const { designFrameRuntime } =
      await import("/apps/desktop/src/renderer/platform/bridge/design-frame-runtime.ts");
    const runtime = designFrameRuntime("ws_design_harness", "home.html");
    const inspect = runtime.getElementsInRect.bind(runtime);
    runtime.getElementsInRect = async (...args) => {
      runtime.getElementsInRect = inspect;
      const details = await inspect(...args);
      return new Promise((resolve) => {
        window.__zerosReleaseMarquee = () => resolve(details);
      });
    };
  });
  await page.mouse.move(frame.x + frame.width - 8, frame.y + frame.height - 8);
  await page.mouse.down();
  await page.mouse.move(frame.x + 8, frame.y + 8, {
    steps: 3,
  });
  await page.mouse.up();
  await expect
    .poll(() => page.evaluate(() => typeof window.__zerosReleaseMarquee))
    .toBe("function");
  await editLayer(page, page.locator('[data-design-layer-id="home-copy"]'));
  await page.evaluate(async () => {
    window.__zerosReleaseMarquee();
    await new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve)),
    );
  });
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const { designWorkspaceView } =
          await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-ui.ts");
        return designWorkspaceView("ws_design_harness").selectedNodeIds;
      }),
    )
    .toEqual(["home-copy"]);
  check(
    "a delayed marquee result cannot replace a newer Layers selection",
    true,
  );
}

export async function runDesignInteractionIntegritySmoke(context) {
  await runDesignCameraHandoffSmoke(context);
  await runDesignMarqueeSelectionRaceSmoke(context);
  await runDesignInspectorScrubIntegritySmoke(context);
}
