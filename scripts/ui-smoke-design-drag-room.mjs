import { expect } from "@playwright/test";
import { beginDesignSourceRefresh } from "./ui-smoke-design-helpers.mjs";

// The new Design tab (a staff switch, off by default): a layer dragged inside a
// row, a column or a grid stays in the hand, and the others make room.
// DESIGN_ROOM_SHOTS=<dir> saves pictures for review.
const HARNESS = "apps/desktop/src/renderer/harnesses/harness-design-workspace.html";
const ID = "ws_design_harness";
const NAMES = ["heading", "copy", "action"];

export async function runDesignDragRoomSmoke({ page, check }) {
  const origin = new URL(page.url()).origin;
  const frame = page.frameLocator('[data-design-frame="home.html"] iframe[data-design-document-buffer="displayed"]');
  const layer = (id) => frame.locator(`[data-oid="home-${id}"]`);
  const outline = (id) => page.locator(`[data-design-element-overlay="home-${id}"]`);
  const slot = page.locator("[data-design-drag-slot]");
  const order = () => layer("hero").evaluate((hero) => [...hero.children].map((child) => child.getAttribute("data-oid").slice(5)).join());
  /** What the drag wrote on the layers, which nothing may be left of. */
  const left = () => frame.locator("[data-oid]").evaluateAll((nodes) => nodes.flatMap((node) =>
    ["translate", "z-index", "position", "order"].flatMap((name) => node.getAttribute("data-oid") !== "home-main" && node.getAttribute("data-oid") !== "home-hero" && node.style.getPropertyValue(name)
      ? [`${node.getAttribute("data-oid")} ${name}: ${node.style.getPropertyValue(name)}`] : [])).join());
  const boxes = async () => Object.fromEntries(await Promise.all(NAMES.map(async (id) => [id, await layer(id).boundingBox()])));
  const near = (a, b, by = 1) => Math.abs(a.x - b.x) <= by && Math.abs(a.y - b.y) <= by;
  const shot = async (name) => {
    if (process.env.DESIGN_ROOM_SHOTS) await page.screenshot({ path: `${process.env.DESIGN_ROOM_SHOTS}/${name}.png` });
  };
  const open = async (styles, query = "&newDesignTab") => {
    await page.goto(`${origin}/${HARNESS}?layoutGestures&panelClosed${query}`, { waitUntil: "networkidle" });
    await page.locator('[data-design-frame="home.html"] iframe[data-design-document-ready]').first().waitFor({ timeout: 30_000 });
    await page.evaluate(async ([id, values]) => {
      const ui = window.__zerosHarnessDesignSurface.ui.getState();
      ui.setViewport(id, { zoom: 0.5, panX: 300, panY: 160 });
      ui.setPanels(id, { propertiesOpen: false, layersDrawerOpen: false });
      if (!values) return;
      const { applyDesignEditCached, designWorkspaceSnapshotCache } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-cache.ts");
      const home = designWorkspaceSnapshotCache.peekSnapshot(id).data.frames.find(({ file }) => file === "home.html");
      await applyDesignEditCached(id, home, { schemaVersion: 1, transactionId: crypto.randomUUID(), actor: { kind: "human", id: "desktop" }, intent: "Layout", createdAt: Date.now(),
        operations: Object.entries(values).map(([nodeId, value]) => ({ operationId: crypto.randomUUID(), type: "node.set-styles", nodeId: `home-${nodeId}`, styles: value, scope: "auto", responsiveContext: "base", stateContext: "default" })) });
    }, [ID, styles]);
    for (const [id, value] of Object.entries(styles ?? {})) for (const [name, wanted] of Object.entries(value)) await expect.poll(() => layer(id).evaluate((node, key) => node.style.getPropertyValue(key), name)).toBe(wanted);
  };
  const select = async (id, ...others) => {
    await page.evaluate(async ([workspaceId, ids]) => {
      const { selectDesignTargets } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-selection.ts");
      const { useDesignRuntimeStore } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-runtime-store.ts");
      const { folder } = useDesignRuntimeStore.getState().byWorkspace[workspaceId];
      await selectDesignTargets({ workspaceId, folder, targets: ids.map(nodeId => ({ frame: "home.html", nodeId })) });
    }, [ID, [id, ...others].map(name => `home-${name}`)]);
    await expect(outline(id)).toBeVisible();
    await expect.poll(async () => near(await layer(id).boundingBox(), await outline(id).boundingBox())).toBe(true);
  };
  const press = async (id) => {
    await select(id);
    const start = await boxes(), { x, y, width, height } = start[id];
    const from = { x: x + width / 2, y: y + height / 2 };
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    return { start, from };
  };
  /** Whether the layer is where the hand is, `by` screen pixels from where it was. */
  const inHand = (id, start, by) => expect.poll(async () => near(await layer(id).boundingBox(), { x: start[id].x + by.x, y: start[id].y + by.y })).toBe(true);
  const rests = async (wanted) => {
    await expect.poll(order).toBe(wanted);
    await expect.poll(left).toBe("");
  };
  const writes = () => page.evaluate(() => window.__zerosHarnessDesignTransactions ?? 0);

  for (const room of [true, false]) {
    await open(undefined, room ? "&newDesignTab" : "");
    const { start, from } = await press("heading");
    const end = start.action.x + start.action.width;
    const first = room ? from.x + 14 : end;
    await page.mouse.move(first, from.y, { steps: 4 });
    if (room) await inHand("heading", start, { x: 14, y: 0 });
    else await expect.poll(order).toBe("copy,action,heading");
    if (room) await beginDesignSourceRefresh(page);
    await page.evaluate(() => window.__zerosHarnessWriteHome(source => source.replace('background:green"><', 'background:green">Agent<')));
    await expect(layer("action")).toHaveText("Agent");
    if (room) {
      await inHand("heading", start, { x: 14, y: 0 });
      await expect.poll(async () => near(await outline("heading").boundingBox(), await layer("heading").boundingBox())).toBe(true);
    }
    // The write can arrive after the very last pointer sample.
    if (room) await page.mouse.move(end, from.y, { steps: 4 });
    await page.mouse.up();
    await rests("copy,action,heading");
    await expect(layer("action")).toHaveText("Agent");
    await expect.poll(() => page.evaluate(() => {
      const source = window.__zerosHarnessHomeSource();
      return source.includes(">Agent<") && source.indexOf("home-action") < source.indexOf("home-heading");
    })).toBe(true);
    check(`an unrelated write keeps both the new words and the move (${room ? "during drag" : "at release"})`, true);
  }

  await open();
  {
    const { start, from } = await press("heading");
    const before = await writes();
    await page.mouse.move(from.x + 14, from.y, { steps: 4 });
    await inHand("heading", start, { x: 14, y: 0 });
    await page.evaluate(() => window.__zerosHarnessWriteHome(source =>
      source.replace("background:red", "background:red;position:absolute;left:17px")));
    await expect(layer("heading")).toHaveCSS("left", "17px");
    await page.mouse.up();
    await expect(page.getByText("Couldn’t move the layer", { exact: true })).toBeVisible();
    check("a conflicting placement of the held layer survives", await writes() === before && await order() === "heading,copy,action");
    await expect(layer("heading")).toHaveCSS("left", "17px");
  }

  await open();
  {
    const { start, from } = await press("heading");
    const first = await writes();
    await page.mouse.move(from.x + 12, from.y + 6, { steps: 4 });
    await inHand("heading", start, { x: 12, y: 6 });
    check("the layer stays in the hand, and a dashed box shows its place",
      near(await slot.boundingBox(), start.heading) && await page.locator("[data-design-layout-insertion]").count() === 0);
    // Watch the neighbour from inside the frame: it has to pass through the middle.
    await layer("copy").evaluate((node) => {
      const seen = (window.__roomSeen = []);
      const look = () => { seen.push(node.getBoundingClientRect().x); if (seen.length < 60) requestAnimationFrame(look); };
      requestAnimationFrame(look);
    });
    const reach = start.copy.x + start.copy.width / 2 + 8 - from.x;
    await page.mouse.move(from.x + reach, from.y + 6, { steps: 6 });
    await inHand("heading", start, { x: reach, y: 6 });
    await expect.poll(order).toBe("copy,heading,action");
    await expect.poll(async () => near(await layer("copy").boundingBox(), start.heading)).toBe(true);
    const seen = await layer("copy").evaluate(() => window.__roomSeen);
    check("the one beside it slides out of the way", seen.some((x) => x < seen[0] - 2 && x > seen[0] - 118), seen.map(Math.round).join());
    check("the dashed box moves on at once", near(await slot.boundingBox(), start.copy), JSON.stringify(await slot.boundingBox()));
    await shot("1-row");
    // Back over the middle and away again, quicker than a slide.
    await page.mouse.move(from.x + 10, from.y);
    await page.mouse.move(from.x + reach, from.y);
    await page.mouse.move(start.action.x + start.action.width, from.y);
    await expect.poll(order).toBe("copy,action,heading");
    await expect.poll(async () => near(await layer("copy").boundingBox(), start.heading) && near(await layer("action").boundingBox(), start.copy)).toBe(true);
    check("nothing is saved while the hand holds it", await writes() === first);
    await page.mouse.up();
    await rests("copy,action,heading");
    await expect(page.locator("[data-design-drag-room]")).toHaveCount(0);
    await expect.poll(async () => near(await outline("heading").boundingBox(), start.action)).toBe(true);
    check("letting go saves the order once, and no style", await writes() === first + 1 && near(await layer("heading").boundingBox(), start.action));
    await page.locator("[data-design-canvas-viewport]").focus();
    await page.keyboard.press("Control+z");
    await rests("heading,copy,action");
    check("one undo takes it back", near(await layer("heading").boundingBox(), start.heading));
  }
  {
    const { start, from } = await press("heading");
    await page.mouse.move(start.action.x + start.action.width, from.y + 30, { steps: 8 });
    await expect.poll(order).toBe("copy,action,heading");
    await page.mouse.up();
    // The layer is still on its way into its place.
    await page.keyboard.press("Control+z");
    await expect.poll(writes).toBe(2);
    await rests("heading,copy,action");
    await page.waitForTimeout(250);
    check("undo right after letting go takes back this move", await order() === "heading,copy,action" && await writes() === 2, `${await order()} ${await writes()}`);
  }
  {
    const { start, from } = await press("action");
    await page.mouse.move(start.heading.x + 4, from.y + 10, { steps: 8 });
    await expect.poll(order).toBe("action,heading,copy");
    await page.keyboard.press("Escape");
    await rests("heading,copy,action");
    await page.mouse.up();
    await page.waitForTimeout(200);
    const now = await boxes();
    check("Escape puts every layer back", await order() === "heading,copy,action" && NAMES.every((id) => near(now[id], start[id])) && await page.locator("[data-design-drag-room]").count() === 0);
  }
  {
    const { start, from } = await press("heading");
    const away = 260;
    await page.mouse.move(from.x + 90, from.y, { steps: 6 });
    await page.mouse.move(from.x + 90, from.y + away, { steps: 8 });
    await inHand("heading", start, { x: 90, y: away });
    await expect.poll(async () => near(await layer("copy").boundingBox(), start.heading)).toBe(true);
    check("out of the row it is a free layer, without a dashed box", await slot.isHidden() && await frame.locator('[data-oid="home-main"] > [data-oid="home-heading"]').count() === 1);
    await page.mouse.move(start.action.x + start.action.width, from.y, { steps: 8 });
    await inHand("heading", start, { x: start.action.x + start.action.width - from.x, y: 0 });
    check("back over the row it has a place again", await order() === "copy,action,heading" && near(await slot.boundingBox(), start.action));
    // Out of the frame its picture follows the hand; in the frame its place waits.
    await page.mouse.move(from.x, 60, { steps: 8 });
    await expect(page.locator("[data-design-drag-preview]")).toBeVisible();
    await page.mouse.move(from.x + 6, from.y, { steps: 8 });
    await inHand("heading", start, { x: 6, y: 0 });
    await expect(page.locator("[data-design-drag-preview]")).toBeHidden();
    await page.mouse.up();
    await rests("heading,copy,action");
    const now = await boxes();
    check("a way out of the frame and back leaves nothing behind", NAMES.every((id) => near(now[id], start[id])));
  }
  {
    // Let go outside the row, then dragged back in between the two others.
    const first = await press("heading");
    await page.mouse.move(first.from.x + 90, first.from.y + 260, { steps: 8 });
    await page.mouse.up();
    await expect.poll(async () => near(await outline("heading").boundingBox(), { x: first.start.heading.x + 90, y: first.start.heading.y + 260 })).toBe(true);
    const { start, from } = await press("heading");
    const by = { x: start.action.x - 6 - from.x, y: start.action.y + 24 - from.y };
    await page.mouse.move(from.x + by.x, from.y + by.y, { steps: 10 });
    await expect.poll(order).toBe("copy,heading,action");
    await inHand("heading", start, by);
    const place = await slot.boundingBox();
    check("a free layer that comes into the row gets a place", near(place, start.action) && near(await layer("action").boundingBox(), { x: start.action.x + 60, y: start.action.y }), JSON.stringify(place));
    await page.mouse.up();
    await expect(page.locator("[data-design-drag-room]")).toHaveCount(0);
    await expect.poll(async () => near(await layer("heading").boundingBox(), place) && near(await outline("heading").boundingBox(), place)).toBe(true);
    const kept = await layer("heading").evaluate((node) => [node.style.position, node.style.zIndex].join());
    check("and stands in it", await order() === "copy,heading,action" && !kept.includes("2147483647"), kept);
  }

  for (const [name, styles, id, to, wanted] of [
    ["a column of different heights", { hero: { "flex-direction": "column" }, copy: { height: "40px" } }, "action", (start) => ({ x: 10, y: start.heading.y - 6 - start.action.y }), "action,heading,copy"],
    ["a row from the right with a wide layer", { hero: { "flex-direction": "row-reverse" }, copy: { width: "220px" } }, "heading", (start) => ({ x: start.action.x - 10 - start.heading.x, y: 8 }), "copy,action,heading"],
    ["an uneven grid", { hero: { display: "grid", "grid-template-columns": "auto auto" }, copy: { width: "220px", height: "140px" } }, "heading", (start) => ({ x: start.action.x + 20 - start.heading.x, y: start.action.y - start.heading.y }), "copy,action,heading"],
  ]) {
    await open(styles);
    const { start, from } = await press(id), by = to(start);
    await page.mouse.move(from.x + by.x, from.y + by.y, { steps: 12 });
    await expect.poll(order).toBe(wanted);
    await inHand(id, start, by);
    await shot(`2-${name.replaceAll(" ", "-")}`);
    const place = await slot.boundingBox();
    await page.mouse.up();
    await rests(wanted);
    check(`${name}: in the hand, then in the dashed box`, near(await layer(id).boundingBox(), place), JSON.stringify([await layer(id).boundingBox(), place]));
  }

  // A row that cuts what hangs out of it: the shadow ends at the same edge.
  await open({ hero: { overflow: "hidden", "border-radius": "20px" } });
  {
    const { from } = await press("copy"), row = await layer("hero").boundingBox();
    await page.mouse.move(from.x + 20, row.y + row.height - 4, { steps: 8 });
    const room = page.locator("[data-design-drag-room]");
    await expect.poll(() => room.evaluate((node) => node.style.clipPath)).toMatch(/^path/);
    await shot("3-cut-row");
    const [seen, hero, hand] = await Promise.all([
      room.evaluate((node) => {
        const [x, y, width] = node.style.clipPath.match(/-?[\d.]+/g).map(Number), scale = node.getBoundingClientRect().width / node.offsetWidth, { left, top } = node.getBoundingClientRect();
        return { x: left + (x - 20) * scale, y: top + y * scale, width: (width + 40) * scale };
      }), layer("hero").boundingBox(), layer("copy").boundingBox()]);
    check("a row that cuts its layers cuts their shadow too", near(seen, hero) && Math.abs(seen.width - hero.width) <= 1 && hand.y + hand.height > hero.y + hero.height + 5, JSON.stringify([seen, hero, hand]));
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await rests("heading,copy,action");
  }

  await page.emulateMedia({ reducedMotion: "reduce" });
  await open();
  {
    const { start, from } = await press("heading");
    await layer("copy").evaluate((node) => {
      const seen = (window.__roomSeen = []);
      const look = () => { seen.push(node.getBoundingClientRect().x); if (seen.length < 40) requestAnimationFrame(look); };
      requestAnimationFrame(look);
    });
    await page.mouse.move(start.copy.x + start.copy.width - 2, from.y, { steps: 6 });
    await expect.poll(order).toBe("copy,heading,action");
    await expect.poll(() => layer("copy").evaluate(() => window.__roomSeen.length)).toBe(40);
    const seen = new Set(await layer("copy").evaluate(() => window.__roomSeen.map(Math.round)));
    check("with less motion nothing slides", seen.size <= 2, [...seen].join());
    await page.mouse.up();
    await rests("copy,heading,action");
  }
  await page.emulateMedia({ reducedMotion: "no-preference" });

  for (const [name, styles] of [
    ["siblings in a column", { hero: { "flex-direction": "column" } }],
    ["one free layer and one in a grid", { hero: { display: "grid" }, heading: { position: "absolute", left: "320px" } }],
  ]) {
    await open(styles);
    await select("heading", "copy");
    const start = await boxes();
    const first = await writes();
    const source = () => page.evaluate(() => window.__zerosHarnessHomeSource());
    const before = await source();
    const x = start.heading.x + start.heading.width / 2;
    const y = start.heading.y + start.heading.height / 2;
    const notice = page.getByText("Move one layer at a time", { exact: true });
    await page.mouse.click(x, y);
    await expect(outline("copy")).toBeHidden();
    await expect(notice).toHaveCount(0);
    await select("heading", "copy");
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y + 1);
    await expect(notice).toHaveCount(0);
    await page.mouse.move(x, y + 5);
    await expect(notice).toBeVisible();
    await expect(page.getByText("Layers in a row or column can’t be moved together yet. Nothing was changed.", { exact: true })).toBeVisible();
    await page.mouse.move(x, y + 75, { steps: 5 });
    expect(await boxes()).toEqual(start);
    await page.mouse.up();
    await expect(notice).toHaveCount(1);
    await expect(outline("heading")).toBeVisible();
    await expect(outline("copy")).toBeVisible();
    expect(await writes()).toBe(first);
    expect(await source()).toBe(before);
    check(`a drag of ${name} stops at the first move and leaves both selected`, true);
  }

  for (const timing of ["during drag", "at release", "conflict"]) {
    await open(undefined, "&newDesignTab&autoLayout");
    await select("heading", "copy");
    const start = await boxes();
    const first = await writes();
    const x = start.heading.x + start.heading.width / 2;
    const y = start.heading.y + start.heading.height / 2;
    await page.keyboard.down("Control");
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y + 15, { steps: 5 });
    await inHand("copy", start, { x: 0, y: 15 });
    if (timing === "conflict") {
      await page.evaluate(() => window.__zerosHarnessWriteHome(source => source.replace("left:16px", "left:24px")));
      await expect(layer("heading")).toHaveCSS("left", "24px");
    } else {
      if (timing === "during drag") await beginDesignSourceRefresh(page);
      await page.evaluate(() => window.__zerosHarnessWriteHome(source => source.replace(">Action<", ">Agent<")));
      await expect(layer("action")).toHaveText("Agent");
    }
    if (timing === "during drag") {
      for (const id of ["heading", "copy"]) {
        await inHand(id, start, { x: 0, y: 15 });
        await expect.poll(async () => near(await outline(id).boundingBox(), await layer(id).boundingBox())).toBe(true);
      }
      await page.mouse.move(x, y + 30, { steps: 5 });
    }
    await page.mouse.up();
    await page.keyboard.up("Control");
    if (timing === "conflict") {
      await expect(page.getByText("Couldn’t move the selected elements", { exact: true })).toBeVisible();
      check("changing one member's position stops the entire move", await writes() === first);
      await expect(layer("heading")).toHaveCSS("left", "24px");
      await inHand("copy", start, { x: 0, y: 0 });
      continue;
    }
    await expect.poll(writes).toBe(first + 1);
    for (const id of ["heading", "copy"]) await inHand(id, start, { x: 0, y: timing === "during drag" ? 30 : 15 });
    await expect(layer("action")).toHaveText("Agent");
    check(`a write elsewhere keeps both selected layers together in one move (${timing})`, true);
  }

  await open(undefined, "");
  {
    const { from } = await press("heading");
    await page.mouse.move(from.x + 60, from.y, { steps: 6 });
    await expect(page.locator("[data-design-layout-insertion]")).toBeVisible();
    check("today's tab keeps its line", await page.locator("[data-design-drag-room]").count() === 0);
    await page.keyboard.press("Escape");
    await page.mouse.up();
  }
}
