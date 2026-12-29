import { expect } from "@playwright/test";

// Group, "Put in a frame" and Shift+A: layers are wrapped where they stand and
// keep their look. With and without directory metadata.
const HARNESS = "apps/desktop/src/renderer/harnesses/harness-design-workspace.html";
const ID = "ws_design_harness";
const ROW = ["home-heading", "home-copy", "home-action"];

export async function runDesignFlowGroupSmoke({ page, check }) {
  const origin = new URL(page.url()).origin;
  const canvas = page.locator("[data-design-canvas-viewport]");
  const layer = (id) => page.frameLocator('[data-design-frame="home.html"] iframe[data-design-document-buffer="displayed"]').locator(`[data-oid="${id}"]`);
  const selection = () => page.evaluate((id) => window.__zerosHarnessDesignSurface.ui.getState().byWorkspace[id].selectedNodeIds, ID);
  /** A save swaps the frame's page, also in the middle of a read. */
  const read = (what) => () => what().catch(() => "");
  /** The row and its layers with their places. */
  const places = read(() => layer("home-hero").evaluate((hero, ids) => JSON.stringify([hero, ...ids.map((id) => hero.querySelector(`[data-oid="${id}"]`))].map((node) => {
    const { x, y, width, height } = node.getBoundingClientRect();
    return [x, y, width, height].map((side) => Math.round(side * 2) / 2);
  })), ROW));
  /** Every computed style of the layers and of the words in them. How a layer
   * stands in its line is the wrapper's to set. */
  const looks = read(() => layer("home-hero").evaluate((hero, ids) => JSON.stringify(ids.flatMap((id) => {
    const node = hero.querySelector(`[data-oid="${id}"]`);
    return [node, node.firstElementChild].map((each) => {
      const style = getComputedStyle(each);
      return Object.fromEntries([...style].filter((name) => !/^(?:flex-|align-self|min-|position|order|inset|margin|top|right|bottom|left)/.test(name)).map((name) => [name, style.getPropertyValue(name)]));
    });
  })), ROW));
  /** What is in the row, a wrapper as brackets. */
  const tree = read(() => layer("home-hero").evaluate((hero) => {
    const names = (node) => [...node.children].map((child) => /^(?:selection|flow)-/.test(child.getAttribute("data-oid")) ? `(${names(child)})` : child.getAttribute("data-oid").slice(5)).join();
    return names(hero);
  }));
  const quiet = () => expect.poll(() => page.evaluate(async (workspaceId) => {
    const { hasPendingDesignEdits } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-cache.ts");
    return hasPendingDesignEdits(workspaceId);
  }, ID)).toBe(false);
  const select = async (...ids) => {
    await page.evaluate(async ([workspaceId, targets]) => {
      const { selectDesignTargets } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-selection.ts");
      const { useDesignRuntimeStore } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-runtime-store.ts");
      const { folder } = useDesignRuntimeStore.getState().byWorkspace[workspaceId];
      await selectDesignTargets({ workspaceId, folder, targets });
    }, [ID, ids.map((nodeId) => ({ frame: "home.html", nodeId }))]);
    await canvas.focus();
  };

  const settled = async (expected) => { await expect.poll(tree).toBe(expected); await quiet(); };
  const stands = async (name, expected) => { await expect.poll(places).toBe(expected); check(name, true); };

  for (const [tab, query] of [["older directory", ""], ["directory named", "&newDesignTab&palette"]]) {
    await page.goto(`${origin}/${HARNESS}?layoutGestures&panelClosed${query}`, { waitUntil: "networkidle" });
    await page.locator('[data-design-frame="home.html"] iframe[data-design-document-ready]').first().waitFor({ timeout: 30_000 });
    const before = await places();
    expect(await tree()).toBe("heading,copy,action");

    await select("home-copy", "home-action");
    await page.keyboard.press("ControlOrMeta+g");
    await settled("heading,(copy,action)");
    await expect.poll(async () => (await selection()).join()).toMatch(/^selection-group-/);
    await stands(`${tab}: Group takes two layers of a row together, and nothing moves`, before);

    await page.keyboard.press("ControlOrMeta+Shift+g");
    await settled("heading,copy,action");
    await stands(`${tab}: Ungroup puts them back into the row`, before);

    await select("home-heading");
    await page.keyboard.press("ControlOrMeta+Alt+g");
    await settled("(heading),copy,action");
    await expect.poll(async () => (await selection()).join()).toMatch(/^selection-frame-/);
    await stands(`${tab}: "Put in a frame" wraps one layer of a row where it stands`, before);
    await page.keyboard.press("ControlOrMeta+z");
    await settled("heading,copy,action");
    await stands(`${tab}: one undo takes the frame away again`, before);

    await select("home-heading", "home-action");
    await page.keyboard.press("ControlOrMeta+g");
    await settled("(heading,action),copy");
    const [hero, heading] = JSON.parse(before);
    await expect.poll(async () => JSON.stringify(JSON.parse(await places() || "[]").slice(0, 2))).toBe(JSON.stringify([hero, heading]));
    check(`${tab}: layers with another one between them meet at the place of the first`, true);
    await page.keyboard.press("ControlOrMeta+z");
    await settled("heading,copy,action");

    await page.evaluate(() => window.__zerosHarnessWriteHome((source) => source
      .replace("</style>", `.row > *{padding:12px;background:teal}.row > .item{display:flex;gap:6px;border:2px dashed white;font:600 13px/1.4 Arial;width:100px;height:80px;flex-shrink:0;color:white}
        [data-oid="home-copy"].item.item{border-top-color:gold}
        .row > .item:first-child{border-left:4px solid orange}.row > * + *{margin-left:8px}.row > .item > b{color:gold}.item:last-child{border-radius:9px}</style>`)
      .replace('data-oid="home-hero"', 'data-oid="home-hero" class="row"')
      .replace(/data-oid="home-(heading|copy|action)" style="[^"]*"><\/div>/g, 'data-oid="home-$1" class="item"><b data-oid="home-$1-word">$1</b><i>!</i></div>')));
    await expect(layer("home-copy-word")).toHaveCount(1);
    await quiet();
    const [dressed, look] = [await places(), await looks()];
    expect(look).toContain('"row-gap":"6px"');
    const keeps = async (key, place, worn) => {
      for (const [ids, grouped] of [[["home-heading", "home-copy"], "(heading,copy),action"], [["home-copy", "home-action"], "heading,(copy,action)"]]) {
        await select(...ids);
        await page.keyboard.press(key);
        await settled(grouped);
        await expect.poll(places).toBe(place);
        expect(JSON.parse(await looks())).toEqual(JSON.parse(worn));
        await page.keyboard.press("ControlOrMeta+z");
        await settled("heading,copy,action");
      }
    };
    await keeps("ControlOrMeta+g", dressed, look);
    check(`${tab}: layers that rules of the row dress keep their look and their place in a group`, true);
    await keeps("Shift+A", dressed, look);
    check(`${tab}: and in the row that Shift+A makes of them`, true);

    const FREE = ".row > .item.item{position:absolute;top:30px;left:20px;margin:0}.row > .item.item:nth-child(2){left:140px}.row > .item.item:nth-child(3){left:260px}";
    await page.evaluate((rules) => window.__zerosHarnessWriteHome((source) => source.replace("</style>", `${rules}</style>`)), FREE);
    await expect.poll(() => layer("home-copy").evaluate((node) => getComputedStyle(node).left)).toBe("140px");
    await quiet();
    const [free, worn] = [await places(), await looks()];
    await keeps("ControlOrMeta+g", free, worn);
    check(`${tab}: free layers that stand by a rule of their parent stay where they are in a group`, true);
    await keeps("Shift+A", free, worn);
    check(`${tab}: and in the row that Shift+A makes of them`, true);
    if (tab === "directory named") {
      await page.evaluate((rules) => window.__zerosHarnessWriteHome((source) => source.replace(rules, "")), FREE);
      await expect.poll(places).toBe(dressed);
      await quiet();
      await select("home-heading", "home-action");
      await page.keyboard.press("ControlOrMeta+g");
      await settled("(heading,action),copy");
    }
  }

  await select("home-copy");
  await page.keyboard.press("ControlOrMeta+k");
  await page.getByRole("combobox").fill("Put in a frame");
  await page.getByRole("option", { name: "Put in a frame" }).click();
  await settled("(heading,action),(copy)");
  check("⌘K offers it for a layer of a row", true);
}
