import { designCanvasPoint } from "./ui-smoke-design-helpers.mjs";
import { expect } from "@playwright/test";
import { runTooltipSmoke } from "./ui-smoke-tooltips.mjs";
import { runOverlayDismissalSmoke } from "./ui-smoke-overlay-dismissal.mjs";

export async function runOverlayPositioningSmoke({ page, check, harnessBase }) {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto(`${harnessBase}/harness-overlay-positioning.html`, {
    waitUntil: "networkidle",
  });
  await page.setViewportSize({ width: 1000, height: 750 });
  await page.evaluate(() => {
    const motion = { started: 0, ended: 0 };
    const isContextEntry = (event) =>
      event.target instanceof HTMLElement &&
      event.target.dataset.testid === "context-content" &&
      event.animationName === "enter";
    document.addEventListener(
      "animationstart",
      (event) => {
        if (isContextEntry(event)) motion.started += 1;
      },
      true,
    );
    document.addEventListener(
      "animationend",
      (event) => {
        if (isContextEntry(event)) motion.ended += 1;
      },
      true,
    );
    window.__contextEntryMotion = motion;
  });
  const host = page.getByTestId("moving-host");
  const errors = [];
  const onError = (error) => errors.push(error.message);
  page.on("pageerror", onError);
  const close = async () => {
    const overlays = page.locator('[role="menu"], [role="dialog"], [role="listbox"]');
    // A submenu consumes its own Escape, and exit animations retain its DOM.
    // Wait for each layer's actual lifecycle before closing the next one.
    for (let level = 0; level < 3; level += 1) {
      const count = await overlays.count();
      if (count === 0) return;
      await overlays.evaluateAll((nodes) => Promise.all(nodes.flatMap((node) =>
        node.getAnimations().map((animation) => animation.finished.catch(() => {})),
      )));
      await page.keyboard.press("Escape");
      await expect.poll(() => overlays.count()).toBeLessThan(count);
    }
    await expect(overlays).toHaveCount(0);
  };
  const moveHost = (x, y) =>
    host.evaluate(
      (node, point) => {
        node.style.left = `${320 + point.x}px`;
        node.style.top = `${128 + point.y}px`;
      },
      { x, y },
    );
  const box = (locator) => locator.boundingBox();
  const contextMotionCounts = () =>
    page.evaluate(() => ({
      started: window.__contextEntryMotion.started,
      ended: window.__contextEntryMotion.ended,
    }));
  const waitForContextGeometry = async (content, counts) => {
    let previousRect = null;
    let stableFrames = 0;
    await expect
      .poll(
        async () => {
          const current = await content.evaluate((node, baseline) => {
            const rect = node.getBoundingClientRect();
            const motion = window.__contextEntryMotion;
            return {
              rect: {
                x: rect.x,
                y: rect.y,
                width: rect.width,
                height: rect.height,
              },
              started: motion.started > baseline.started,
              ended: motion.ended > baseline.ended,
              active: node
                .getAnimations({ subtree: true })
                .some((animation) =>
                  ["running", "pending"].includes(animation.playState),
                ),
            };
          }, counts);
          const sameRect =
            previousRect &&
            current.rect.x === previousRect.x &&
            current.rect.y === previousRect.y &&
            current.rect.width === previousRect.width &&
            current.rect.height === previousRect.height;
          stableFrames =
            current.started && current.ended && !current.active && sameRect
              ? stableFrames + 1
              : 0;
          previousRect = current.rect;
          return stableFrames >= 2;
        },
        { timeout: 3000, intervals: [16, 32, 64] },
      )
      .toBe(true);
  };
  const insideViewport = async (locator) => {
    const rect = await box(locator);
    const viewport = page.viewportSize();
    return (
      rect != null &&
      rect.x >= 7 &&
      rect.y >= 7 &&
      rect.x + rect.width <= viewport.width - 7 &&
      rect.y + rect.height <= viewport.height - 7
    );
  };
  const failures = [];
  // Keep independent cases running after a failure so the audit identifies
  // every primitive with the same defect, not just the first menu.
  const verify = async (name, run) => {
    try {
      await run();
      check(name, true);
    } catch (error) {
      failures.push(name);
      check(name, false, String(error));
    } finally {
      await close();
      await moveHost(0, 0);
      await page.setViewportSize({ width: 1000, height: 750 });
      await page.evaluate(() => {
        document.documentElement.dataset.theme = "dark";
      });
    }
  };

  await verify(
    "Files context menu stays inside the window at its right edge",
    async () => {
      await moveHost(370, 0);
      const row = page.locator('[data-item-path="file-00.ts"]');
      const rowBox = await box(row);
      await row.click({
        button: "right",
        position: { x: rowBox.width - 5, y: 12 },
      });
      const menu = page.getByText("Copy path", { exact: true }).locator("..");
      await expect.poll(() => insideViewport(menu)).toBe(true);
    },
  );

  await verify(
    "Files context menu follows its row through pane movement",
    async () => {
      await page
        .locator('[data-item-path="file-00.ts"]')
        .click({ button: "right", position: { x: 30, y: 12 } });
      const menu = page.getByText("Copy path", { exact: true }).locator("..");
      await expect(menu).toBeVisible();
      await menu.evaluate((node) =>
        Promise.all(
          node.getAnimations().map((animation) => animation.finished),
        ),
      );
      const before = await box(menu);
      await moveHost(-150, 40);
      await expect
        .poll(async () => Math.round((await box(menu)).x - before.x))
        .toBe(-150);
      await expect
        .poll(async () => Math.round((await box(menu)).y - before.y))
        .toBe(40);
      await page.getByText("Copy path", { exact: true }).click();
      await expect(page.getByTestId("result")).toHaveText("copy:/overlay-positioning-fixture/file-00.ts");
    },
  );

  await verify("Files opens the right-clicked item with a submenu number", async () => {
    await page.evaluate(() => {
      window.__itemLaunches = [];
      window.__ZEROS_NATIVE__ = {
        on: () => () => {},
        invoke: async (command, args) => {
          if (command === "resolve_open_item") {
            return new Promise(resolve => { window.__finishItemProbe = () => resolve(args.path); });
          }
          if (command === "detect_open_apps")
            return [{ id: "cursor", name: "Grok Build", kind: "ide", iconDataUrl: null },
              ...Array.from({ length: 10 }, (_, i) => ({ id: "added:" + i, name: "Editor " + i, kind: "ide", added: true, iconDataUrl: null }))];
          window.__itemLaunches.push([command, args]);
        },
      };
    });
    try {
      for (const [key, label, command] of [["1", "Finder", "reveal_in_finder"], ["2", "Grok Build", "open_in_app"]]) {
        await page.locator('[data-item-path="file-01.ts"]').click({ button: "right" });
        await page.keyboard.press(key);
        const trigger = page.getByRole("menuitem", { name: "Open in", exact: true });
        const copyPath = page.getByRole("menuitem", { name: "Copy path", exact: true });
        const copyOffset = await copyPath.evaluate(el => el.offsetTop);
        await expect(trigger).toHaveCount(0);
        await expect.poll(() => page.evaluate(() => typeof window.__finishItemProbe)).toBe("function");
        await page.evaluate(() => { const finish = window.__finishItemProbe; delete window.__finishItemProbe; finish(); });
        await expect(trigger).toBeVisible();
        expect(await copyPath.evaluate(el => el.offsetTop)).toBe(copyOffset);
        await trigger.focus();
        await page.keyboard.press("ArrowRight");
        await expect(page.getByRole("menuitem", { name: "Editor 9" })).toBeVisible();
        await expect(page.locator("[data-app-shortcut]")).toHaveCount(9);
        await expect(page.getByRole("menuitem", { name: "Editor 9" }).locator('[data-slot="kbd"]')).toHaveCount(0);
        await expect(page.getByText("Add app…")).toHaveCount(0);
        await expect(page.getByRole("menuitem", { name: new RegExp(label) }).locator('[data-slot="kbd"]')).toHaveText(key);
        await page.keyboard.press(key);
        await expect(page.getByRole("menu")).toHaveCount(0);
        const target = { path: "file-01.ts", root: { kind: "local", folder: "/overlay-positioning-fixture" }, item: true };
        await expect.poll(() => page.evaluate(cmd => window.__itemLaunches.filter(([c]) => c === cmd), command))
          .toEqual([[command, key === "1" ? target : { ...target, appId: "cursor" }]]);
      }
    } finally {
      await page.evaluate(() => { delete window.__ZEROS_NATIVE__; delete window.__itemLaunches; delete window.__finishItemProbe; });
    }
  });

  for (const kind of ["context", "dropdown", "popover", "select"]) {
    await verify(
      `${kind} follows a moving anchor and fits after a window resize`,
      async () => {
        let previousThemeSurface = null;
        const themes = kind === "context" ? ["dark", "light"] : [null];
        for (const theme of themes) {
          if (theme) {
            const surface = await page.evaluate((value) => {
              document.documentElement.dataset.theme = value;
              return getComputedStyle(document.documentElement)
                .getPropertyValue("--bg1")
                .trim();
            }, theme);
            if (previousThemeSurface !== null)
              expect(surface).not.toBe(previousThemeSurface);
            previousThemeSurface = surface;
          }
          const motionBefore =
            kind === "context" ? await contextMotionCounts() : null;
          await page
            .getByTestId(`${kind}-trigger`)
            .click({ button: kind === "context" ? "right" : "left" });
          const content = page.getByTestId(`${kind}-content`);
          await expect(content).toBeVisible();
          if (kind === "context") {
            // A quiet frame before entry starts is not a settled measurement.
            await waitForContextGeometry(content, motionBefore);
          } else {
            await content.evaluate((node) =>
              Promise.all(
                node.getAnimations().map((animation) => animation.finished),
              ),
            );
          }
          const before = await box(content);
          await moveHost(-130, 50);
          await expect
            .poll(async () => Math.round((await box(content)).x - before.x))
            .toBe(-130);
          await expect
            .poll(async () => Math.round((await box(content)).y - before.y))
            .toBe(50);
          if (theme) {
            await content.evaluate((node) => {
              node.style.transform = "translateX(4px)";
            });
            expect(Math.round((await box(content)).x - before.x)).not.toBe(-130);
            await content.evaluate((node) => {
              node.style.removeProperty("transform");
            });
            await expect
              .poll(async () => Math.round((await box(content)).x - before.x))
              .toBe(-130);
          }
          await page.setViewportSize({ width: 450, height: 360 });
          // Radix Select deliberately dismisses on window resize; an open list
          // must either remain attached or dismiss, never stay at stale pixels.
          if (kind === "select") await expect(content).toHaveCount(0);
          else await expect.poll(() => insideViewport(content)).toBe(true);
          await close();
          await moveHost(0, 0);
          await page.setViewportSize({ width: 1000, height: 750 });
        }
      },
    );
  }

  await page.getByRole("button", { name: "Toggle large menus" }).click();
  for (const kind of ["context", "dropdown"]) {
    await verify(
      `${kind} constrains oversized content and keeps every item reachable`,
      async () => {
        await page
          .getByTestId(`${kind}-trigger`)
          .click({ button: kind === "context" ? "right" : "left" });
        const content = page.getByTestId(`${kind}-content`);
        await expect.poll(() => insideViewport(content)).toBe(true);
        await page.keyboard.press("End");
        const lastItem = content.getByRole("menuitem").last();
        await expect(lastItem).toBeFocused();
        await expect.poll(() => insideViewport(lastItem)).toBe(true);
      },
    );
  }
  for (const kind of ["popover", "select"]) {
    await verify(
      `${kind} constrains oversized content to the window`,
      async () => {
        await page.getByTestId(`${kind}-trigger`).click();
        await expect
          .poll(() => insideViewport(page.getByTestId(`${kind}-content`)))
          .toBe(true);
      },
    );
  }
  await page.getByRole("button", { name: "Toggle large menus" }).click();
  for (const kind of ["context", "dropdown"]) {
    await verify(
      `${kind} submenu escapes the parent surface clipping`,
      async () => {
        await page
          .getByTestId(`${kind}-trigger`)
          .click({ button: kind === "context" ? "right" : "left" });
        await page
          .getByTestId(`${kind}-content`)
          .getByText(`${kind === "context" ? "Context" : "Dropdown"} submenu`, {
            exact: true,
          })
          .hover();
        const submenu = page.getByTestId(`${kind}-submenu`);
        await expect(submenu).toBeVisible();
        await expect.poll(() => insideViewport(submenu)).toBe(true);
        await submenu.getByRole("menuitem").click();
      },
    );
  }
  await verify(
    "A retained inactive file tree dismisses its portaled menu",
    async () => {
      await page
        .locator('[data-item-path="file-00.ts"]')
        .click({ button: "right" });
      await expect(page.getByText("Copy path", { exact: true })).toBeVisible();
      await page
        .getByRole("button", { name: "Toggle owner", includeHidden: true })
        .evaluate((button) => button.click());
      await expect(page.getByText("Copy path", { exact: true })).toHaveCount(0);
      await page
        .getByRole("button", { name: "Toggle owner", includeHidden: true })
        .evaluate((button) => button.click());
    },
  );
  await verify(
    "Context-menu keyboard navigation, submenus and focus restoration work",
    async () => {
      const trigger = page.getByTestId("context-trigger");
      await trigger.focus();
      await page.keyboard.press("Shift+F10");
      await expect(
        page.getByRole("menuitem", { name: "Context action", exact: true }),
      ).toBeFocused();
      await page.keyboard.press("ArrowDown");
      await expect(
        page.getByRole("menuitem", { name: "Context submenu", exact: true }),
      ).toBeFocused();
      await page.keyboard.press("ArrowRight");
      const submenu = page.getByTestId("context-submenu");
      await expect(
        submenu.getByRole("menuitem"),
      ).toBeFocused();
      // The item can receive focus before Radix's opening focus handler settles.
      // Finish the entry transition before testing focus on the way back out.
      await submenu.evaluate((node) => Promise.all(
        node.getAnimations().map((animation) => animation.finished),
      ));
      await page.keyboard.press("ArrowLeft");
      await expect(
        page.getByRole("menuitem", { name: "Context submenu", exact: true }),
      ).toBeFocused();
      await close();
      await expect(trigger).toBeFocused();
    },
  );
  await verify(
    "Files menu keyboard selection operates on the right-clicked file",
    async () => {
      await page
        .locator('[data-item-path="file-01.ts"]')
        .click({ button: "right" });
      await expect(page.getByRole("menu", { name: "File actions" })).toBeFocused();
      await page.keyboard.press("End");
      await expect(
        page.getByRole("menuitem", { name: "Copy relative path", exact: true }),
      ).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(page.getByTestId("result")).toHaveText("copy:file-01.ts");
    },
  );
  for (const owner of ["personal", "organization", "cloud"]) {
    await verify(`${owner} file tab opens the exact item available on this Mac`, async () => {
      const editor = await page.context().browser().newPage();
      try {
        await editor.goto(`${harnessBase}/harness-file-editor.html?owner=${owner}&reset`);
        await editor.getByRole("tab", { name: "Files", exact: true }).waitFor();
        await editor.evaluate(() => {
          window.__fileEditor.open("notes.md");
          window.__ZEROS_NATIVE__ = {
            on: (event, receive) => {
              if (event === "workspace-sync:status") window.__itemSync = receive;
              return () => {};
            },
            invoke: async (command, args) => {
              if (command === "workspace_sync_statuses") return [];
              if (command === "resolve_open_item") return args.path;
              if (command === "reveal_in_finder") window.__revealedItem = args;
            },
          };
        });
        await editor.getByRole("tab", { name: "notes.md", exact: true }).click({ button: "right" });
        const openIn = editor.getByRole("menuitem", { name: "Open in", exact: true });
        // Only a Cloud file still has to come to this Mac.
        const download = editor.getByRole("menuitem", { name: "Download", exact: true });
        await expect(editor.getByRole("menuitem", { name: "Copy relative path" })).toBeVisible();
        await expect(download).toHaveCount(owner === "cloud" ? 1 : 0);
        if (owner === "cloud") {
          await expect(editor.getByRole("menuitem", { name: "Copy path", exact: true })).toHaveCount(0);
          await expect(openIn).toHaveCount(0);
          await expect.poll(() => editor.evaluate(() => typeof window.__itemSync)).toBe("function");
          await editor.evaluate(() => window.__itemSync([{
            workspaceId: "22222222-2222-4222-8222-222222222222",
            state: "paused", problems: 0, folder: "/this-mac/replica",
          }]));
          await expect(openIn).toBeVisible();
          await editor.evaluate(() => window.__itemSync([{
            workspaceId: "22222222-2222-4222-8222-222222222222",
            state: "error", problems: 0, folder: "/old-copy", reason: "access_revoked",
          }]));
          await expect(openIn).toHaveCount(0);
          await editor.evaluate(() => window.__itemSync([{
            workspaceId: "22222222-2222-4222-8222-222222222222",
            state: "in_sync", problems: 0, folder: "/this-mac/new-copy",
          }]));
        }
        await openIn.hover();
        await editor.getByRole("menuitem", { name: /^Finder/ }).click();
        expect(await editor.evaluate(() => window.__revealedItem)).toEqual({
          path: "notes.md",
          item: true,
          root: owner === "cloud"
            ? { kind: "cloud", workspaceId: "22222222-2222-4222-8222-222222222222", relativePath: "" }
            : { kind: "local", folder: `/${owner}/project` },
        });
        await editor.getByRole("tab", { name: "Files", exact: true }).click();
        await editor.locator('[data-item-path="notes.md"]').filter({ visible: true }).click({ button: "right" });
        await expect(editor.getByRole("menuitem", { name: "Copy relative path" })).toBeVisible();
        await expect(download).toHaveCount(owner === "cloud" ? 1 : 0);
        await editor.keyboard.press("Escape");
        await expect(editor.getByRole("menu")).toHaveCount(0);
        await editor.locator('[data-item-path="gone.ts"]').filter({ visible: true }).click({ button: "right" });
        await expect(editor.getByRole("menuitem", { name: "Copy relative path" })).toBeVisible();
        await expect(download).toHaveCount(0);
      } finally {
        await editor.close();
      }
    });
  }
  failures.push(...await runOverlayDismissalSmoke({ page, check, harnessBase }));
  await runDesignContextMenuPositioningSmoke({ page, check, harnessBase });
  await runTooltipSmoke({ page, check, harnessBase });
  page.off("pageerror", onError);
  check(
    "Overlay geometry interactions have no browser exceptions",
    errors.length === 0,
    errors.join("; "),
  );
  return failures;
}

export async function runDesignContextMenuPositioningSmoke({
  page,
  check,
  harnessBase,
}) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${harnessBase}/harness-design-workspace.html`, {
    waitUntil: "networkidle",
  });
  const frame = page.locator('[data-design-frame="pricing.html"]');
  await frame.locator("iframe[data-design-document-ready]").waitFor();
  const point = await designCanvasPoint(page, { selector: '[data-design-frame="pricing.html"]' });
  await page.mouse.click(point.x, point.y, { button: "right" });
  const menu = page.getByRole("menu", { name: "Design", exact: true });
  await expect(menu).toBeVisible();
  // Opened by the pointer, the menu itself has the keys and marks no row yet.
  await expect(menu).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(menu.getByRole("menuitem").first()).toBeFocused();
  await menu.evaluate((node) =>
    Promise.all(node.getAnimations().map((animation) => animation.finished)),
  );
  const before = await menu.boundingBox();
  const frameBefore = await frame.boundingBox();
  await frame.evaluate((node) => {
    node.style.translate = "-120px 40px";
  });
  const frameAfter = await frame.boundingBox();
  try {
    await expect
      .poll(async () => Math.round((await menu.boundingBox()).x - before.x))
      .toBe(Math.round(frameAfter.x - frameBefore.x));
    await expect
      .poll(async () => Math.round((await menu.boundingBox()).y - before.y))
      .toBe(Math.round(frameAfter.y - frameBefore.y));
    check(
      "Design right-click menu follows its frame when the canvas moves",
      true,
    );
  } catch (error) {
    check(
      "Design right-click menu follows its frame when the canvas moves",
      false,
      String(error),
    );
  }
  await page.setViewportSize({ width: 1000, height: 650 });
  try {
    await expect
      .poll(async () => {
        const rect = await menu.boundingBox();
        return (
          rect &&
          rect.x >= 7 &&
          rect.y >= 7 &&
          rect.x + rect.width <= 993 &&
          rect.y + rect.height <= 643
        );
      })
      .toBe(true);
    check("Design right-click menu stays inside the resized window", true);
  } catch (error) {
    check(
      "Design right-click menu stays inside the resized window",
      false,
      String(error),
    );
  }
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
}
