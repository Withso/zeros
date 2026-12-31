import { expect } from "@playwright/test";

// A step that comes while the one before it is still saved: neither gets lost.
// The press of a drag takes the focus from a field with a typed value, so that
// save always runs into the drag.
const HARNESS = "apps/desktop/src/renderer/harnesses/harness-design-workspace.html";
const ID = "ws_design_harness";
const PAIR = ["home-heading", "home-action"];

export async function runDesignQuickStepsSmoke({ page, check }) {
  const origin = new URL(page.url()).origin;
  const frame = page.frameLocator('[data-design-frame="home.html"] iframe[data-design-document-buffer="displayed"]');
  const layer = (id) => frame.locator(`[data-oid="${id}"]`);
  const outline = (id) => page.locator(`[data-design-element-overlay="${id}"]`);
  const toasts = () => page.locator("[data-sonner-toast]").count();
  const values = (root) => ["home-heading", "home-action"].map((id) => {
    const { style } = root.querySelector(`[data-oid="${id}"]`);
    return [style.height, style.left, style.top].map((value) => value || "-").join("/");
  });
  const shown = () => frame.locator("body").evaluate(values);
  const parent = (id) => layer(id).evaluate((node) => node.parentElement.dataset.oid);
  // The canvas loads the next document behind the shown one, then exchanges the two. A question that falls into
  // that finds its frame gone: it isn't answered, and `expect.poll` asks again.
  const again = (ask) => () => ask().catch((error) => {
    if (!/Frame was detached/.test(String(error))) throw error;
  });
  const saved = () => page.evaluate((read) =>
    new Function(`return ${read}`)()(new DOMParser().parseFromString(window.__zerosHarnessHomeSource(), "text/html").body), values.toString());
  const selected = () => page.evaluate((id) =>
    window.__zerosHarnessDesignSurface.ui.getState().byWorkspace[id].selectedTargets.map(({ nodeId }) => nodeId), ID);
  /** Both layers have these values, in the file and on the canvas, and each
   * outline lies around its layer. */
  const both = async (height, left, top) => {
    const wanted = PAIR.map(() => [height, left, top].join("/"));
    await expect.poll(saved).toEqual(wanted);
    await expect.poll(again(shown)).toEqual(wanted);
    for (const id of await selected()) await expect.poll(again(async () => {
      const [around, inside] = await Promise.all([outline(id).boundingBox(), layer(id).boundingBox()]);
      return Math.max(...["x", "y", "width", "height"].map((side) => Math.abs(around[side] - inside[side])));
    })).toBeLessThan(1.5);
    return true;
  };
  const height = () => page.locator('[data-design-style-property="height"] input:visible').first();
  const open = async (tab, delay = 150, free = false) => {
    // The other tab's open panels would come along.
    await page.evaluate(() => localStorage.clear());
    await page.goto(`${origin}/${HARNESS}?layoutGestures&engineDelayMs=${delay}${tab}`, { waitUntil: "networkidle" });
    await page.locator('[data-design-frame="home.html"] iframe[data-design-document-ready]').first().waitFor({ timeout: 30_000 });
    // Only free layers can move together. The single-layer reorder still needs the row.
    if (free) {
      await page.evaluate(() => window.__zerosHarnessWriteHome(source => source.replace("display:flex", "display:block")));
      await expect(layer("home-hero")).toHaveCSS("display", "block");
    }
    await page.evaluate(async ([id, nodeIds]) => {
      window.__zerosHarnessDesignSurface.ui.getState().setViewport(id, { zoom: 0.6, panX: 330, panY: 120 });
      const { selectDesignTargets } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-selection.ts");
      const { useDesignRuntimeStore } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-runtime-store.ts");
      const { folder } = useDesignRuntimeStore.getState().byWorkspace[id];
      await selectDesignTargets({ workspaceId: id, folder, targets: nodeIds.map((nodeId) => ({ frame: "home.html", nodeId })) });
    }, [ID, PAIR]);
    for (const id of PAIR) await expect(outline(id)).toBeVisible();
    await page.locator("[data-design-canvas-viewport]").focus();
    if (tab) await page.keyboard.press("s");
    await expect(height()).toHaveValue(/80/);
    // The canvas makes room for the card that opened.
    let before = "";
    await expect.poll(again(async () => {
      const now = JSON.stringify(await layer("home-heading").boundingBox());
      const still = now === before;
      before = now;
      return still;
    }), { intervals: [120] }).toBe(true);
  };
  const openFree = (tab, delay) => open(tab, delay, true);
  /** Command keeps the drag from snapping, so its way is exact. */
  let pointer;
  const drag = async (x, y, { release = true, again = false, exact = true } = {}) => {
    const box = await layer("home-heading").boundingBox();
    const from = again ? pointer : { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    pointer = { x: from.x + x, y: from.y + y };
    if (exact) await page.keyboard.down("Meta");
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(from.x + x / 2, from.y + y / 2, { steps: 3 });
    await page.mouse.move(from.x + x, from.y + y, { steps: 3 });
    if (release) await page.mouse.up();
    if (exact) await page.keyboard.up("Meta");
  };

  for (const [name, tab] of [["older directory", ""], ["directory named", "&newDesignTab&panelClosed"]]) {
    await openFree(tab);
    await height().fill("90");
    await drag(48, 24);
    check(`${name}: a value typed right before a drag is kept, and so is the drag`, await both("90px", "80px", "40px") && await toasts() === 0);
    await page.keyboard.press("Meta+z");
    check(`${name}: Undo takes back the drag alone`, await both("90px", "-", "-"));
    await page.keyboard.press("Meta+z");
    check(`${name}: the next Undo takes back the value`, await both("80px", "-", "-"));
    await page.keyboard.press("Meta+Shift+z");
    await page.keyboard.press("Meta+Shift+z");
    check(`${name}: Redo brings both back`, await both("90px", "80px", "40px"));

    await openFree(tab);
    await drag(24, 24);
    await drag(24, 24);
    check(`${name}: a second drag right after the first goes on from its place`, await both("80px", "80px", "80px") && await toasts() === 0);
  }

  await openFree("");
  await height().fill("90");
  await drag(48, 24);
  await page.keyboard.press("ArrowRight");
  check("an arrow key right after the drag moves the layers on from their new place", await both("90px", "81px", "40px"));

  await openFree("&newDesignTab&panelClosed", 500);
  await height().fill("90");
  await drag(48, 24);
  await page.keyboard.press("Meta+z");
  check("Undo while the drag still waits drops the drag and keeps the value", await both("90px", "-", "-"));
  await page.waitForTimeout(600);
  check("a dropped drag doesn't come back", await both("90px", "-", "-") && await toasts() === 0);

  await openFree("&newDesignTab&panelClosed", 500);
  await height().fill("90");
  await drag(48, 24, { release: false });
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await page.waitForTimeout(600);
  check("Escape while the drag still waits leaves the layers in place", await both("90px", "-", "-") && await toasts() === 0);

  await open("&newDesignTab&panelClosed");
  await height().fill("90");
  const action = await layer("home-action").boundingBox();
  await page.mouse.move(action.x + action.width / 2, action.y + action.height / 2);
  await page.mouse.down();
  await expect.poll(saved).toEqual(["90px/-/-", "90px/-/-"]);
  await page.waitForTimeout(200);
  await page.mouse.up();
  await expect.poll(selected).toEqual(["home-action"]);
  check("a slow click right after typing still picks the layer", await both("90px", "-", "-"));

  await openFree("&newDesignTab&panelClosed");
  await drag(48, 24, { release: false });
  await expect.poll(again(async () => (await shown())[0])).toBe("80px/80px/40px");
  await page.evaluate(async (id) => {
    const { applyDesignEditCached, designWorkspaceSnapshotCache } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-cache.ts");
    const home = designWorkspaceSnapshotCache.peekSnapshot(id).data.frames.find(({ file }) => file === "home.html");
    await applyDesignEditCached(id, home, { schemaVersion: 1, transactionId: crypto.randomUUID(), actor: { kind: "human", id: "desktop" }, intent: "Fade", createdAt: Date.now(),
      operations: [{ operationId: crypto.randomUUID(), type: "node.set-styles", nodeId: "home-copy", styles: { opacity: "0.5" }, scope: "auto", responsiveContext: "base", stateContext: "default" }] });
  }, ID);
  await page.mouse.up();
  check("a change that overtakes a drag puts the layers back and says so", await both("80px", "-", "-") && await toasts() === 1);

  await open("&newDesignTab&panelClosed");
  await height().fill("90");
  await height().press("Enter");
  await page.locator("[data-design-canvas-viewport]").focus();
  await page.keyboard.press("Shift+A");
  await expect.poll(again(() => parent("home-heading"))).toMatch(/^flow-/);
  check("Shift+A right after typing wraps the layers", await both("90px", "auto", "auto") && await toasts() === 0 && /^flow-/.test((await selected()).join()));

  const layers = () => page.evaluate(() => window.__zerosHarnessHomeSource().split("data-oid=").length);
  const copies = async () => (await selected()).filter((id) => id.includes("-copy-")).sort();
  for (const [key, what] of [["Meta+d", "Duplicate"], ["Backspace", "Delete"]]) {
    await open("&newDesignTab&panelClosed");
    const before = await layers();
    await page.keyboard.press("Meta+d");
    await expect.poll(async () => (await copies()).length).toBe(2);
    const first = await copies();
    await page.keyboard.press("Meta+z");
    await page.keyboard.press(key);
    if (key === "Meta+d") await expect.poll(async () => (await copies()).filter((id) => !first.includes(id)).length).toBe(2);
    await expect.poll(layers).toBe(key === "Meta+d" ? before + 2 : before - 2);
    check(`${what} while Undo still runs is about the layers that Undo selects`, await toasts() === 0);
  }

  // What an edit makes is selected once it is saved. That is no newer choice.
  await open("&newDesignTab&panelClosed");
  const start = await layers();
  for (const [key, what] of [["Meta+d", "Duplicate"], ["Shift+A", "Shift+A"], ["Backspace", "Delete"]]) {
    await page.keyboard.press(key);
    await page.keyboard.press("Meta+z");
    await page.waitForTimeout(700);
    await expect.poll(async () => `${await layers()} ${(await selected()).sort()}`).toBe(`${start} ${[...PAIR].sort()}`);
    check(`${what} and Undo at once select the layers again`, await toasts() === 0);
  }
  await page.keyboard.press("Meta+d");
  for (const key of ["Meta+z", "Backspace", "Meta+z"]) await page.keyboard.press(key);
  await page.waitForTimeout(700);
  await expect.poll(async () => `${await layers()} ${(await selected()).sort()}`).toBe(`${start} ${[...PAIR].sort()}`);
  check("Duplicate, Undo, Delete and Undo without a pause end where they began", await toasts() === 0);

  // The key decides what it is about, not a click that comes before its save.
  const other = await layer("home-copy").boundingBox();
  const clickOther = () => page.mouse.click(other.x + other.width / 2, other.y + other.height / 2);
  await page.keyboard.press("Meta+d");
  await page.keyboard.press("Meta+z");
  await page.keyboard.press("Backspace");
  await clickOther();
  await expect.poll(async () => `${await layers()} ${await selected()}`).toBe(`${start - 2} home-copy`);
  check("Undo, Delete and a quick click delete the layers of the Undo, not the clicked one", await toasts() === 0);
  await open("&newDesignTab&panelClosed", 300);
  await page.keyboard.press("Shift+A");
  await clickOther();
  const wrapped = again(() => parent("home-heading"));
  await expect.poll(wrapped).toMatch(/^flow-/);
  await expect.poll(async () => (await selected()).join()).toBe("home-copy");
  check("Shift+A goes on when another layer is clicked before it is saved", await toasts() === 0);

  await open("&newDesignTab&panelClosed", 300);
  await page.keyboard.press("Shift+A");
  await page.keyboard.press("Backspace");
  await expect.poll(layers).toBe(start - 2);
  check("Delete right after Shift+A deletes the new row and its layers", !(await page.evaluate(() => window.__zerosHarnessHomeSource())).includes("flow-") && await toasts() === 0);
  await page.keyboard.press("Meta+z");
  await page.keyboard.press("Meta+z");
  await page.keyboard.press("Shift+A");
  // The first Undo brings back a row as well, so both have to be through.
  await page.evaluate(async (id) => {
    const { designHistoryRunning } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-cache.ts");
    await designHistoryRunning(id);
  }, ID);
  await expect.poll(wrapped).toMatch(/^flow-/);
  await expect.poll(async () => (await selected()).join()).toMatch(/^flow-[^,]*$/);
  check("Shift+A while Undo still brings the layers back waits for them", await layers() === start + 1 && await toasts() === 0);

  // A drag that was let go while a save runs is decided, whatever comes next.
  const waiting = async (next) => {
    await openFree("&newDesignTab&panelClosed", 300);
    await height().fill("90");
    await drag(48, 24);
    await next();
  };
  await waiting(() => page.mouse.click(1240, 740));
  await expect.poll(selected).toEqual([]);
  check("a click beside the frame right after a drag leaves the drag alone", await both("90px", "80px", "40px") && await toasts() === 0);
  await waiting(() => page.keyboard.press("Meta+d"));
  await expect.poll(async () => (await copies()).length).toBe(2);
  const places = () => page.evaluate(() => [...new DOMParser().parseFromString(window.__zerosHarnessHomeSource(), "text/html").querySelectorAll('[data-oid*="-copy-"]')]
    .map(({ style }) => `${style.left}/${style.top}`));
  const places0 = await places();
  check("copies made right after a drag stand where the drag put the layers", places0.length === 2 && places0.every((place) => !place.startsWith("/") && parseFloat(place) >= 80), places0.join(" "));
  await waiting(() => drag(24, 24, { again: true }));
  check("a second drag that comes while the first one waits goes on from there", await both("90px", "120px", "80px") && await toasts() === 0);
  await waiting(() => page.keyboard.press("Backspace"));
  await expect.poll(layers).toBe(start - 2);
  await page.keyboard.press("Meta+z");
  await expect.poll(layers).toBe(start);
  check("Undo of a deletion right after a drag brings the layers back where the drag put them", await both("90px", "80px", "40px") && await toasts() === 0);

  // One layer has a drag of its own. Its save waits and measures as well.
  const order = () => page.evaluate(() => [...new DOMParser().parseFromString(window.__zerosHarnessHomeSource(), "text/html").querySelectorAll('[data-oid^="home-"]')]
    .map(({ dataset }) => dataset.oid).join());
  for (const again of [false, true]) {
    await open("&newDesignTab&panelClosed&measureManipulation", 300);
    const before = await order();
    await page.evaluate((id) => window.__zerosHarnessDesignSurface.ui.getState().setSelection(id, "home.html", "home-heading"), ID);
    await expect(outline("home-heading")).toBeVisible();
    await height().fill("90");
    await drag(260, 0, { exact: false });
    await page.keyboard.press("Meta+z");
    if (again) await page.keyboard.press("Meta+Shift+z");
    await page.waitForTimeout(2_000);
    check(`Undo ${again ? "and Redo " : ""}right after one layer was dragged is about the drag, not the value before it`,
      (await saved())[0].startsWith("90px/") && (await order() === before) !== again && await toasts() === 0, `${await saved()} ${await order()}`);
  }
}
