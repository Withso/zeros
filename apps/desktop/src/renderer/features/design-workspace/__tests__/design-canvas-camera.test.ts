import { afterAll, beforeAll, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "@playwright/test";
import { buildSync } from "esbuild";
import { readFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve("apps/desktop/src/renderer/features/design-workspace");
const source = buildSync({ entryPoints: [path.join(root, "design-canvas-camera.ts")], bundle: true,
  write: false, format: "iife", globalName: "camera", platform: "browser" }).outputFiles[0].text;
const css = readFileSync(path.join(root, "design-workspace-ui.css"), "utf8");
let browser: Browser;
beforeAll(async () => { browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); });

async function open() {
  const page = await browser.newPage();
  await page.setContent(`<div id="viewport" style="position:relative;width:500px;height:300px;overflow:hidden">
    <div id="world" data-design-canvas-world style="position:absolute;inset:0;transform-origin:0 0">
      <article data-design-frame="near" style="position:absolute;left:24px;top:40px;width:120px;height:80px;outline:calc(1px * var(--design-canvas-inverse-zoom)) solid">
        <div data-design-frame-chrome style="transform-origin:0 0;transform:scale(var(--design-canvas-inverse-zoom));height:28px"><button style="height:28px">Near frame</button></div>
        <div data-design-source-vector-host><img alt="" /></div>
      </article>
      <article data-design-frame="far" style="position:absolute;left:800px;top:40px;width:120px;height:80px;outline:calc(1px * var(--design-canvas-inverse-zoom)) solid">
        <div data-design-frame-chrome style="transform-origin:0 0;transform:scale(var(--design-canvas-inverse-zoom));height:28px"><button style="height:28px">Far frame</button></div>
      </article>
    </div></div>`);
  await page.addStyleTag({ content: css }); await page.addScriptTag({ content: source });
  await page.evaluate(() => { (window as any).stopChrome = (window as any).camera.observeDesignCanvasChrome(document.querySelector("#world")); });
  return page;
}

async function paint(page: Page, zoom: number, panX = 0, width?: number, gesture = true) {
  return page.evaluate(({ zoom, panX, width, gesture }) => {
    const world = document.querySelector<HTMLDivElement>("#world")!;
    (window as any).camera.paintDesignCanvasCamera(world, { zoom, panX, panY: 0 }, gesture,
      width === undefined ? undefined : { width, height: 300 });
    return [...world.querySelectorAll<HTMLElement>("[data-design-frame]")].map(frame => ({
      file: frame.dataset.designFrame,
      inverse: Number(getComputedStyle(frame).getPropertyValue("--design-canvas-inverse-zoom")),
      chromeHeight: frame.querySelector("[data-design-frame-chrome]")!.getBoundingClientRect().height,
    }));
  }, { zoom, panX, width, gesture });
}

it("stops propagating camera changes into offscreen frame trees and restores their scale before the return paint", async () => {
  const page = await open();
  try {
    const zoomed = await paint(page, 2, 0, 500);
    expect(zoomed[0]).toMatchObject({ inverse: .5, chromeHeight: 28 });
    expect(zoomed[1].inverse).toBe(1);
    const returned = await paint(page, 2, -1500);
    expect(returned[1]).toMatchObject({ inverse: .5, chromeHeight: 28 });
    expect(returned[0].inverse).toBe(1);
    expect(await page.locator("[data-design-frame]").count()).toBe(2);
  } finally { await page.close(); }
});

it("keeps active editing and chrome near the viewport boundary at the current camera scale", async () => {
  const page = await open();
  try {
    expect((await paint(page, 2, 0, 500))[1].inverse).toBe(1);
    await page.locator('[data-design-frame="far"]').evaluate(frame => frame.setAttribute("data-design-frame-chrome-protected", ""));
    // Selection/focus can arrive between camera events. Protection takes effect
    // immediately, including for an editor whose frame is still offscreen.
    expect(await page.locator('[data-design-frame="far"]').evaluate(frame =>
      Number(getComputedStyle(frame).getPropertyValue("--design-canvas-inverse-zoom")))).toBe(.5);
    expect((await paint(page, 2, 0, 500))[1].inverse).toBe(.5);
    await page.locator('[data-design-frame="far"]').evaluate(frame => {
      frame.removeAttribute("data-design-frame-chrome-protected"); (frame as HTMLElement).style.left = "260px";
    });
    // The frame is just outside the viewport but its label/handles may overlap.
    expect((await paint(page, 2))[1].inverse).toBe(.5);
  } finally { await page.close(); }
});

it("uses current resize geometry and viewport bounds without reading layout during camera painting", async () => {
  const page = await open();
  try {
    expect((await paint(page, 2, 0, 500))[1].inverse).toBe(1);
    expect((await paint(page, 2, 0, 2000))[1].inverse).toBe(.5);
    await page.locator('[data-design-frame="far"]').evaluate(frame => {
      (frame as HTMLElement).style.left = "-800px"; (frame as HTMLElement).style.width = "1000px";
    });
    expect((await paint(page, 2, 0, 500))[1].inverse).toBe(.5);
    await page.evaluate(() => {
      // A camera update must not synchronously flush the layout it just dirtied.
      Element.prototype.getBoundingClientRect = () => { throw new Error("Unexpected synchronous layout read"); };
      (window as any).camera.paintDesignCanvasCamera(document.querySelector("#world"), { zoom: 4, panX: 0, panY: 0 }, true);
    });
  } finally { await page.close(); }
});

it("restores frame camera variables after a geometry-preserving inline style rewrite", async () => {
  const page = await open();
  try {
    expect((await paint(page, 2, 0, 500))[0].inverse).toBe(.5);
    await page.locator('[data-design-frame="near"]').evaluate(frame => {
      (frame as HTMLElement).style.removeProperty("--design-canvas-zoom");
      (frame as HTMLElement).style.removeProperty("--design-canvas-inverse-zoom");
    });
    expect((await paint(page, 2, 0, 500))[0].inverse).toBe(.5);
  } finally { await page.close(); }
});

it("validates replacement chrome roots when a resize preserves frame outputs", async () => {
  const page = await open();
  try {
    await paint(page, 2, 0, 500);
    expect(await page.locator('[data-design-frame="near"] [data-design-frame-chrome]').evaluate(root =>
      (root as HTMLElement).style.getPropertyValue("--design-canvas-inverse-zoom"))).toBe("0.5");
    await page.locator('[data-design-frame="near"]').evaluate(frame => {
      const replacement = document.createElement("div");
      replacement.setAttribute("data-design-frame-chrome", "");
      replacement.innerHTML = "<button>Replacement</button>";
      frame.querySelector("[data-design-frame-chrome]")!.replaceWith(replacement);
    });
    await paint(page, 2, 0, 600);
    expect(await page.locator('[data-design-frame="near"] [data-design-frame-chrome]').evaluate(root =>
      (root as HTMLElement).style.getPropertyValue("--design-canvas-inverse-zoom"))).toBe("0.5");
  } finally { await page.close(); }
});

it("keeps camera bounds scoped to each retained workspace and excludes pixels and screen-size chrome children from inheritance", async () => {
  const page = await open();
  try {
    await page.evaluate(() => {
      const world = document.querySelector("#world")!, other = world.cloneNode(true) as HTMLElement;
      other.id = "other"; document.body.appendChild(other);
      (window as any).camera.paintDesignCanvasCamera(world, { zoom: 2, panX: 0, panY: 0 }, true, { width: 500, height: 300 });
      (window as any).camera.paintDesignCanvasCamera(other, { zoom: 2, panX: 0, panY: 0 }, true, { width: 2000, height: 300 });
    });
    expect((await paint(page, 4))[1].inverse).toBe(1);
    const inherited = await page.locator('#world [data-design-frame="near"]').evaluate(frame => ({
      frame: Number(getComputedStyle(frame).getPropertyValue("--design-canvas-inverse-zoom")),
      button: Number(getComputedStyle(frame.querySelector("button")!).getPropertyValue("--design-canvas-inverse-zoom")),
      pixels: Number(getComputedStyle(frame.querySelector("img")!).getPropertyValue("--design-canvas-inverse-zoom")),
    }));
    expect(inherited).toEqual({ frame: .25, button: 1, pixels: 1 });
  } finally { await page.close(); }
});

it("updates ready source paint on direct geometry edits without hiding cold layout or protected editors", async () => {
  const page = await open();
  try {
    await page.locator('[data-design-frame="far"]').evaluate(frame => {
      frame.insertAdjacentHTML("beforeend", '<img data-design-source-ready="" alt="ready"><iframe title="cold" data-design-source-surface style="visibility:visible;opacity:0"></iframe><iframe title="editor" data-design-document-ready></iframe>');
    });
    await paint(page, 2, 0, 500);
    const ready = page.locator('[data-design-frame="far"] img');
    expect(await ready.evaluate(img => getComputedStyle(img).visibility)).toBe("hidden");
    const childVisibility = await page.locator('[data-design-frame="far"] iframe').evaluateAll(nodes => nodes.map(node => getComputedStyle(node).visibility));
    expect(childVisibility).toEqual(["visible", "visible"]);
    await page.locator('[data-design-frame="far"]').evaluate(frame => {
      (frame as HTMLElement).style.left = "50px";
      (window as any).camera.paintDesignFrameVisibility(frame);
    });
    expect(await ready.evaluate(img => getComputedStyle(img).visibility)).toBe("visible");
    expect(await page.locator('[data-design-frame="far"]').evaluate(frame => frame.hasAttribute("data-design-frame-chrome-outside"))).toBe(false);
  } finally { await page.close(); }
});

it("keeps hidden overview controls independent of zoom and restores screen size on pointer or keyboard intent", async () => {
  const page = await open();
  try {
    const frame = page.locator('[data-design-frame="near"]');
    const chrome = frame.locator('[data-design-frame-chrome]');
    await frame.evaluate(element => element.setAttribute("data-design-frame-compact-controls", ""));
    await page.mouse.move(600, 400);
    await paint(page, 4, 0, 500);
    expect(await chrome.evaluate(element => ({
      clip: getComputedStyle(element).clip,
      inverse: Number(getComputedStyle(element).getPropertyValue("--design-canvas-inverse-zoom")),
    }))).toEqual({ clip: "rect(0px, 0px, 0px, 0px)", inverse: 1 });
    await page.mouse.move(150, 190);
    expect(await chrome.evaluate(element => element.getBoundingClientRect().height)).toBe(28);
    await page.mouse.move(600, 400);
    await frame.locator("button").focus();
    expect(await chrome.evaluate(element => ({
      opacity: getComputedStyle(element).opacity,
      clip: getComputedStyle(element).clip,
      height: element.getBoundingClientRect().height,
    }))).toEqual({ opacity: "1", clip: "auto", height: 28 });
    expect(await page.locator('[data-design-frame]').count()).toBe(2);
  } finally { await page.close(); }
});

it("keeps the world inheritance stable while updating only current chrome and newly focused frame controls", async () => {
  const page = await open();
  try {
    await page.mouse.move(600, 400);
    await page.locator('[data-design-frame="far"]').evaluate(element => {
      element.setAttribute("data-design-frame-tiled", "");
      element.setAttribute("data-design-frame-compact-controls", "");
    });
    await paint(page, 2, 0, 500);
    const worldStyle = await page.locator("#world").evaluate(element => ({
      zoom: (element as HTMLElement).style.getPropertyValue("--design-canvas-zoom"),
      inverse: (element as HTMLElement).style.getPropertyValue("--design-canvas-inverse-zoom"),
    }));
    expect((await paint(page, 4))[0].chromeHeight).toBe(28);
    expect(await page.locator("#world").evaluate(element => ({
      zoom: (element as HTMLElement).style.getPropertyValue("--design-canvas-zoom"),
      inverse: (element as HTMLElement).style.getPropertyValue("--design-canvas-inverse-zoom"),
    }))).toEqual(worldStyle);
    await page.locator('[data-design-frame="far"] button').focus();
    expect(await page.locator('[data-design-frame="far"] [data-design-frame-chrome]').evaluate(element => element.getBoundingClientRect().height)).toBe(28);
  } finally { await page.close(); }
});

it("coalesces hover transitions into the camera's pending paint and retires queued work when hidden", async () => {
  const page = await open();
  try {
    await paint(page, 1, 0, 500);
    const paints = await page.evaluate(async () => {
      const world = document.querySelector<HTMLDivElement>("#world")!;
      const api = (window as any).camera;
      let count = 0;
      const stop = api.observeDesignCanvasPaint(world, () => count++);
      count = 0;
      world.dispatchEvent(new PointerEvent("pointerout", { bubbles: true }));
      world.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
      api.paintDesignCanvasCamera(world, { zoom: 2, panX: 0, panY: 0 }, true);
      await new Promise(requestAnimationFrame);
      stop(); return count;
    });
    expect(paints).toBe(1);
    const retired = await page.evaluate(async () => {
      const world = document.querySelector<HTMLDivElement>("#world")!;
      let count = 0;
      const stop = (window as any).camera.observeDesignCanvasPaint(world, () => count++);
      count = 0;
      world.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
      (window as any).stopChrome();
      await new Promise(requestAnimationFrame);
      stop(); return count;
    });
    expect(retired).toBe(0);
  } finally { await page.close(); }
});

it("updates automatic controls with the actual camera and resize geometry while preserving expanded controls", async () => {
  const page = await open();
  try {
    await page.mouse.move(600, 400);
    const frame = page.locator('[data-design-frame="near"]');
    await frame.evaluate(element => element.setAttribute("data-design-frame-controls", "automatic"));
    await paint(page, .15, 0, 500);
    expect(await frame.getAttribute("data-design-frame-compact-controls")).toBe("");
    await paint(page, 2);
    expect(await frame.getAttribute("data-design-frame-compact-controls")).toBe(null);
    await paint(page, .15);
    expect(await frame.getAttribute("data-design-frame-compact-controls")).toBe("");
    await frame.evaluate(element => {
      (element as HTMLElement).style.width = "300px";
      (window as any).camera.paintDesignFrameVisibility(element);
    });
    expect(await frame.getAttribute("data-design-frame-compact-controls")).toBe(null);
    await frame.evaluate(element => element.setAttribute("data-design-frame-controls", "expanded"));
    await paint(page, .1);
    expect(await frame.getAttribute("data-design-frame-compact-controls")).toBe(null);
  } finally { await page.close(); }
});

it("keeps distant automatic controls compact until the same camera paint brings their chrome nearby", async () => {
  const page = await open();
  try {
    await page.mouse.move(600, 400);
    const frame = page.locator('[data-design-frame="far"]');
    await frame.evaluate(element => element.setAttribute("data-design-frame-controls", "automatic"));
    await paint(page, 2, 0, 500);
    expect(await frame.getAttribute("data-design-frame-compact-controls")).toBe("");
    await paint(page, 2, -1500);
    expect(await frame.getAttribute("data-design-frame-compact-controls")).toBe(null);
    expect(await frame.locator("[data-design-frame-chrome]").evaluate(element => element.getBoundingClientRect().height)).toBe(28);
    await paint(page, 2, 0);
    expect(await frame.getAttribute("data-design-frame-compact-controls")).toBe("");
    await frame.locator("button").focus();
    expect(await frame.getAttribute("data-design-frame-compact-controls")).toBe(null);
    expect(await frame.locator("[data-design-frame-chrome]").evaluate(element => element.getBoundingClientRect().height)).toBe(28);
  } finally { await page.close(); }
});

it("paints a camera change that compacts frame controls once, never again for its own attribute writes", async () => {
  // Each repeat was a second pass over every mounted frame per zoom step.
  const page = await open();
  try {
    await page.mouse.move(600, 400);
    const frame = page.locator('[data-design-frame="near"]');
    await frame.evaluate(element => element.setAttribute("data-design-frame-controls", "automatic"));
    await paint(page, 2, 0, 500);
    const result = await page.evaluate(async () => {
      const world = document.querySelector<HTMLDivElement>("#world")!;
      const api = (window as any).camera;
      let count = 0;
      const stop = api.observeDesignCanvasPaint(world, () => count++);
      count = 0;
      api.paintDesignCanvasCamera(world, { zoom: .15, panX: 0, panY: 0 }, true);
      await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame);
      stop();
      return { count, compact: document.querySelector('[data-design-frame="near"]')!.hasAttribute("data-design-frame-compact-controls") };
    });
    expect(result).toEqual({ count: 1, compact: true });
  } finally { await page.close(); }
});

it("holds frame chrome scale through small steps of a live camera gesture and settles it exactly at rest", async () => {
  // Rewriting every visible frame's scale on each zoom step restyled every
  // frame subtree per frame; small drifts inside a gesture are not visible.
  const page = await open();
  try {
    const inverse = () => page.locator('[data-design-frame="near"]').evaluate(element =>
      Number(getComputedStyle(element).getPropertyValue("--design-canvas-inverse-zoom")));
    await paint(page, 2, 0, 500);
    expect(await inverse()).toBeCloseTo(0.5);
    await paint(page, 2.1);
    expect(await inverse()).toBeCloseTo(0.5);
    // A large step inside the gesture is written at once.
    await paint(page, 3);
    expect(await inverse()).toBeCloseTo(1 / 3);
    await paint(page, 3.2);
    expect(await inverse()).toBeCloseTo(1 / 3);
    // At rest every frame has its exact scale.
    await page.evaluate(() => (window as any).camera.paintDesignCanvasCamera(document.querySelector("#world"), { zoom: 3.2, panX: 0, panY: 0 }, false));
    expect(await inverse()).toBeCloseTo(1 / 3.2);
  } finally { await page.close(); }
});

it("follows a zoom with the edges of compact frames alone and settles everything in them at rest", async () => {
  const { page, move, camera } = await openOverview();
  try {
    await page.addStyleTag({ content: ":root { --design-selection-stroke: black }" });
    // One frame shows a problem at screen size, so its contents read the camera.
    await page.locator('[data-design-frame="f5"]').evaluate(frame =>
      frame.lastElementChild!.insertAdjacentHTML("beforeend", "<div data-design-frame-problem-surface></div>"));
    await camera({ zoom: 0.1 });
    const state = (zoom: number) => page.evaluate(zoom => {
      const frames = [...document.querySelectorAll<HTMLElement>("[data-design-frame]")]
        .filter(frame => !frame.hasAttribute("data-design-frame-chrome-outside"));
      // The one length of a hairline that is not zero is its spread.
      const edges = frames.map(frame => zoom * Math.max(...getComputedStyle(frame).boxShadow.match(/[\d.]+(?=px)/g)!.map(Number)));
      const inside = (frame: HTMLElement) => Number(getComputedStyle(frame.lastElementChild!).getPropertyValue("--design-canvas-zoom"));
      return { frames: frames.length, thinnest: Math.min(...edges), thickest: Math.max(...edges),
        compact: frames.every(frame => frame.hasAttribute("data-design-frame-compact-controls")),
        // A frame that was out of view at rest keeps the neutral 1 as well.
        inside: [...new Set(frames.filter(frame => frame.dataset.designFrame !== "f5").map(inside))].filter(scale => scale !== 1),
        problem: inside(document.querySelector('[data-design-frame="f5"]')!),
        inherited: getComputedStyle(frames[0]!.lastElementChild!).getPropertyValue("--design-frame-edge-scale") };
    }, zoom);
    const rest = await state(0.1);
    expect(rest).toMatchObject({ compact: true, inside: [0.1], problem: 0.1, inherited: "1" });
    expect(rest.frames).toBeGreaterThan(60);
    expect(rest.thinnest).toBeCloseTo(1);
    expect(rest.thickest).toBeCloseTo(1);
    // Small steps leave every edge as it is.
    await move({ zoom: 0.104 });
    expect(await state(0.104)).toMatchObject({ inside: [0.1], problem: 0.1 });
    for (const zoom of [0.12, 0.14, 0.17, 0.2, 0.17, 0.13, 0.1, 0.08]) {
      await move({ zoom });
      const now = await state(zoom);
      expect(now).toMatchObject({ compact: true, inside: [0.1] });
      expect(now.thinnest).toBeGreaterThan(0.7);
      expect(now.thickest).toBeLessThan(1.3);
      expect(Math.abs(zoom / now.problem - 1)).toBeLessThan(0.3);
    }
    await camera({ zoom: 0.08 });
    const settled = await state(0.08);
    expect(settled).toMatchObject({ inside: [0.08], problem: 0.08 });
    expect(settled.thinnest).toBeCloseTo(1);
    expect(settled.thickest).toBeCloseTo(1);
  } finally { await page.close(); }
});

it.each([
  ["something new inside", (frame: Element) => { frame.append(document.createElement("div")); }],
  ["a drop to receive", (frame: Element) => { frame.setAttribute("data-design-nest-target", ""); }],
])("gives a small frame its camera when it gets %s in the middle of a zoom", async (_, change) => {
  const { page, move, camera } = await openOverview();
  try {
    await camera({ zoom: 0.03 });
    for (const zoom of [0.04, 0.055, 0.075]) await move({ zoom });
    const frame = page.locator('[data-design-frame="f21"]');
    const inside = () => frame.evaluate(frame => Number(getComputedStyle(frame.lastElementChild!).getPropertyValue("--design-canvas-zoom")));
    expect(await inside()).toBe(0.03);
    await frame.evaluate(change);
    await move({ zoom: 0.075, panX: 4 });
    expect(await inside()).toBe(0.075);
    await move({ zoom: 0.11, panX: 4 });
    expect(await inside()).toBe(0.11);
  } finally { await page.close(); }
});

it("gives a frame its camera again in the same step that brings its controls back", async () => {
  const { page, move, camera } = await openOverview();
  try {
    await camera({ zoom: 0.05 });
    const read = () => page.locator('[data-design-frame="f21"]').evaluate(frame => ({
      compact: frame.hasAttribute("data-design-frame-compact-controls"),
      edge: +(new DOMMatrix(getComputedStyle(frame.parentElement!).transform).a *
        Number(getComputedStyle(frame).getPropertyValue("--design-frame-edge-scale"))).toFixed(1),
      inside: Number(getComputedStyle(frame.lastElementChild!).getPropertyValue("--design-canvas-zoom")),
    }));
    await move({ zoom: 0.08 });
    expect(await read()).toEqual({ compact: true, inside: 0.05, edge: 1 });
    // Wide enough for its name.
    await move({ zoom: 0.4 });
    expect(await read()).toEqual({ compact: false, inside: 0.4, edge: 1 });
    // Its edge moved alone in between, its contents are only a small step away.
    await move({ zoom: 0.09 });
    expect(await read()).toEqual({ compact: true, inside: 0.4, edge: 1 });
    await move({ zoom: 0.41 });
    expect(await read()).toEqual({ compact: false, inside: 0.41, edge: 1 });
  } finally { await page.close(); }
});

it("keeps automatic frame names visible at their exact screen size through a camera gesture without re-laying them out each step", async () => {
  // Hiding names during a gesture made every label blink out while zooming.
  // An exact layout scale per step re-laid out every visible name, enough
  // work to miss the display deadline; a held one grew and shrank them.
  const page = await open();
  try {
    await page.locator('[data-design-frame="near"]').evaluate(frame => frame.setAttribute("data-design-frame-controls", "automatic"));
    await page.evaluate(() => (window as any).camera.paintDesignCanvasCamera(document.querySelector("#world"), { zoom: 2, panX: 0, panY: 0 }, false, { width: 500, height: 300 }));
    const chrome = page.locator('[data-design-frame="near"] > [data-design-frame-chrome]');
    const state = () => chrome.evaluate(root => ({ opacity: getComputedStyle(root).opacity,
      pointer: getComputedStyle(root.querySelector("button")!).pointerEvents,
      layout: Number(root.style.getPropertyValue("--design-canvas-inverse-zoom")),
      height: Math.round(root.getBoundingClientRect().height * 1000) / 1000 }));
    expect(await state()).toEqual({ opacity: "1", pointer: "auto", layout: .5, height: 28 });
    for (const zoom of [2.1, 2.2, 1.9, 1.75, 2.05]) {
      await paint(page, zoom);
      // The laid-out scale holds; only the compositor scale follows the camera.
      expect(await state()).toEqual({ opacity: "1", pointer: "auto", layout: .5, height: 28 });
    }
    // Past the hold, the name is laid out again at the current scale.
    await paint(page, 3);
    expect(await state()).toEqual({ opacity: "1", pointer: "auto", layout: 1 / 3, height: 28 });
    await page.evaluate(() => (window as any).camera.paintDesignCanvasCamera(document.querySelector("#world"), { zoom: 3.2, panX: 0, panY: 0 }, false));
    expect(await state()).toEqual({ opacity: "1", pointer: "auto", layout: 1 / 3.2, height: 28 });
    expect(await chrome.evaluate(root => root.style.getPropertyValue("scale"))).toBe("");
  } finally { await page.close(); }
});

it("keeps expanded and focused frame names at their exact screen size through every gesture step while frame bodies hold their scale", async () => {
  const page = await open();
  try {
    await page.locator('[data-design-frame="near"]').evaluate(frame => frame.setAttribute("data-design-frame-controls", "expanded"));
    await page.locator('[data-design-frame="far"]').evaluate(frame => {
      frame.setAttribute("data-design-frame-controls", "automatic"); (frame as HTMLElement).style.left = "200px";
    });
    await paint(page, 2, 0, 500);
    await page.locator('[data-design-frame="far"] button').focus();
    for (const zoom of [2.1, 2.2, 1.9, 1.75, 2.05]) {
      const [near, far] = await paint(page, zoom);
      for (const frame of [near, far]) {
        expect(frame.chromeHeight).toBeCloseTo(28, 3);
        // The frame body keeps the held scale: restyling its subtree per step is
        // the cost the hold avoids.
        expect(frame.inverse).toBeCloseTo(.5);
      }
    }
  } finally { await page.close(); }
});

it("paints a protected frame's whole chrome at the exact scale during a gesture", async () => {
  const page = await open();
  try {
    await page.locator('[data-design-frame="near"]').evaluate(frame => frame.setAttribute("data-design-frame-chrome-protected", ""));
    await paint(page, 2, 0, 500);
    expect((await paint(page, 2.1))[0].inverse).toBeCloseTo(1 / 2.1);
  } finally { await page.close(); }
});
it("draws a selected frame's edge at one screen pixel and two only while the pointer is inside the frame", async () => {
  const page = await open();
  try {
    await page.mouse.move(600, 400);
    const frame = page.locator('[data-design-frame="near"]');
    await frame.evaluate(element => {
      element.classList.add("zd-design-frame", "zd-design-stroke", "zd-design-selection-outline");
      // The canvas renders frames with `pointer-events-auto`; ready pixels
      // reveal their chrome.
      (element as HTMLElement).style.pointerEvents = "auto";
      element.insertAdjacentHTML("beforeend", "<div data-design-frame-pixels-ready></div>");
    });
    await paint(page, 2, 0, 500);
    const width = () => frame.evaluate(element => getComputedStyle(element).getPropertyValue("--design-stroke-width").trim());
    expect(await width()).toBe("1");
    await page.mouse.move(120, 150);
    expect(await width()).toBe("2");
    // The name above the frame is not inside it.
    const name = await frame.locator("[data-design-frame-chrome] button").boundingBox();
    await page.mouse.move(name!.x + 4, name!.y + name!.height / 2);
    expect(await width()).toBe("1");
  } finally { await page.close(); }
});
it("keeps a small frame's name on an uncrowded page and keeps crowded overviews compact", async () => {
  const page = await open();
  try {
    await page.mouse.move(600, 400);
    const frame = page.locator('[data-design-frame="near"]');
    await frame.evaluate(element => element.setAttribute("data-design-frame-controls", "automatic"));
    const state = () => frame.evaluate(element => ({
      compact: element.hasAttribute("data-design-frame-compact-controls"),
      narrow: element.hasAttribute("data-design-frame-compact-play"),
      label: getComputedStyle(element.querySelector("[data-design-frame-chrome]")!).clip,
    }));
    // 60 px on screen: the name stays.
    await paint(page, .5, 0, 500, false);
    expect(await state()).toEqual({ compact: false, narrow: true, label: "auto" });
    // The name row can lie over the frame above: only the name takes the pointer.
    expect(await frame.evaluate(element => {
      const row = element.querySelector("[data-design-frame-chrome]")!;
      return [getComputedStyle(row).pointerEvents, getComputedStyle(row.querySelector("button")!).pointerEvents];
    })).toEqual(["none", "auto"]);
    // 18 px: too small for a name.
    await paint(page, .15, 0, undefined, false);
    expect(await state()).toMatchObject({ compact: true, narrow: false });
    await paint(page, 2, 0, undefined, false);
    expect(await state()).toEqual({ compact: false, narrow: false, label: "auto" });
    // A crowded page keeps the cheap overview path at the old threshold.
    await page.locator("#world").evaluate(world => {
      for (let index = 0; index < 70; index++) world.insertAdjacentHTML("beforeend",
        `<article data-design-frame="extra-${index}" data-design-frame-controls="automatic" style="position:absolute;left:${3000 + index * 200}px;top:40px;width:120px;height:80px"><div data-design-frame-chrome style="height:28px"><button style="height:28px">Extra</button></div></article>`);
    });
    await paint(page, .5, 0, undefined, false);
    expect(await state()).toMatchObject({ compact: true, narrow: false });
  } finally { await page.close(); }
});

it("shows only a moving frame's name, in the selection color, and leaves an Option-drag source unselected", async () => {
  const page = await open();
  try {
    await page.mouse.move(600, 400);
    // `.selected-name` stands in for the label's one-class color utility.
    await page.addStyleTag({ content: ":root { --design-selection-stroke: blue; --fg3: gray; --border2: silver; } .selected-name { color: var(--design-selection-stroke); }" });
    const token = (color: string) => page.evaluate(color => {
      const probe = document.body.appendChild(document.createElement("i"));
      probe.style.color = `var(${color})`;
      const value = getComputedStyle(probe).color;
      probe.remove();
      return value;
    }, color);
    const blue = await token("--design-selection-stroke"), grey = await token("--fg3"), edge = await token("--border2");
    const frame = page.locator('[data-design-frame="near"]');
    await frame.evaluate(element => {
      element.classList.add("zd-design-frame", "zd-design-stroke", "zd-design-selection-outline");
      element.setAttribute("data-design-frame-selected", "");
      element.querySelector("[data-design-frame-chrome] button")!.setAttribute("data-design-frame-label", "");
      element.querySelector("[data-design-frame-chrome] button")!.classList.add("selected-name");
      // Ready pixels reveal a frame's chrome.
      element.insertAdjacentHTML("beforeend", [
        "<div data-design-frame-pixels-ready></div>",
        '<span data-design-frame-size-badge>120 × 80</span>',
        '<div data-design-frame-layout-owner></div>',
        '<div data-design-resize-handles><button data-design-resize-handle="se"></button></div>',
      ].join(""));
    });
    await paint(page, 2, 0, 500, false);
    const state = () => frame.evaluate(element => {
      const shown = (selector: string) => getComputedStyle(element.querySelector(selector)!).visibility === "visible";
      return {
        name: getComputedStyle(element.querySelector("[data-design-frame-label]")!).color,
        nameShown: shown("[data-design-frame-label]"),
        edge: getComputedStyle(element).boxShadow,
        size: shown("[data-design-frame-size-badge]"),
        spacing: shown("[data-design-frame-layout-owner]"),
        handles: shown("[data-design-resize-handle]"),
      };
    });
    const resting = await state();
    expect(resting).toMatchObject({ name: blue, nameShown: true, size: true, spacing: true, handles: true });
    expect(resting.edge).toContain(blue);
    await frame.evaluate(element => element.setAttribute("data-design-frame-gesture", "move"));
    const moving = await state();
    expect(moving).toMatchObject({ name: blue, nameShown: true, size: false, spacing: false, handles: false });
    expect(moving.edge).toContain(edge);
    // A resize keeps its box and live size.
    await frame.evaluate(element => element.setAttribute("data-design-frame-gesture", "resize"));
    expect(await state()).toMatchObject({ name: blue, size: true, spacing: true, handles: true });
    await frame.evaluate(element => element.setAttribute("data-design-frame-gesture", "copy-source"));
    const source = await state();
    expect(source).toMatchObject({ name: grey, nameShown: true, size: false, spacing: false, handles: false });
    expect(source.edge).toContain(edge);
    // A component keeps its own color.
    await frame.evaluate(element => element.setAttribute("data-design-frame-component", ""));
    expect((await state()).name).toBe(blue);
    await frame.evaluate(element => element.removeAttribute("data-design-frame-gesture"));
    expect(await state()).toEqual(resting);
  } finally { await page.close(); }
});

it("does not rewrite frame chrome state when a pan leaves visibility unchanged", async () => {
  const page = await open();
  try {
    await paint(page, 2, 0, 500);
    const result = await page.evaluate(() => {
      const world = document.querySelector<HTMLDivElement>("#world")!;
      const api = (window as any).camera;
      const original = Element.prototype.toggleAttribute;
      let frameWrites = 0;
      Element.prototype.toggleAttribute = function(name: string, force?: boolean) {
        if (this.hasAttribute("data-design-frame")) frameWrites++;
        return original.call(this, name, force as any);
      };
      try {
        api.paintDesignCanvasCamera(world, { zoom: 2, panX: -10, panY: 0 }, true, { width: 500, height: 300 });
      } finally { Element.prototype.toggleAttribute = original; }
      return { frameWrites,
        outside: [...world.querySelectorAll("[data-design-frame]")].map(frame => frame.hasAttribute("data-design-frame-chrome-outside")) };
    });
    expect(result).toEqual({ frameWrites: 0, outside: [false, true] });
  } finally { await page.close(); }
});

/** 20 columns of 400 × 200 frames on a 500 × 300 grid: at zoom 0.1 the canvas
 * holds 10 × 10 of them. The gaps are what keeps Chromium from merging them. */
async function openOverview(count = 200, deviceScaleFactor = 1) {
  const page = await browser.newPage({ deviceScaleFactor });
  await page.setContent(`<style>body{margin:0;background:black}</style><div id="viewport" data-design-canvas-viewport style="position:relative;width:500px;height:300px;overflow:clip">
    <canvas width="500" height="300" style="position:absolute;inset:0;will-change:transform"></canvas>
    <div style="position:absolute;inset:0;isolation:isolate"><div id="world" data-design-canvas-world style="position:absolute;inset:0;transform-origin:0 0">
      ${Array.from({ length: count }, (_, index) => `<article data-design-frame="f${index}" data-design-frame-controls="automatic" class="zd-design-frame zd-design-stroke"
        style="position:absolute;left:${index % 20 * 500}px;top:${Math.floor(index / 20) * 300}px;width:400px;height:200px;z-index:${index};background:white">
        <div data-design-frame-chrome style="position:absolute;bottom:100%"><button>${index}</button></div>
        <div data-design-frame-pixels-ready style="position:absolute;inset:40px;background:${["tomato", "teal", "gold", "navy", "orchid"][index % 5]}"></div></article>`).join("")}
    </div></div></div>`);
  await page.addStyleTag({ content: css }); await page.addScriptTag({ content: source });
  await page.evaluate(() => {
    const timers = new Map<number, () => void>(); let last = 0;
    Object.assign(window, {
      setTimeout: (run: () => void) => (timers.set(++last, run), last),
      clearTimeout: (id: number) => timers.delete(id),
      rest: () => { for (const [id, run] of [...timers]) { timers.delete(id); run(); } },
    });
    (window as any).stopChrome = (window as any).camera.observeDesignCanvasChrome(document.querySelector("#world"));
  });
  type View = { zoom: number; panX?: number; panY?: number };
  /** One camera step, with no time after it. */
  const move = (view: View, gesture = true) => page.evaluate(({ view, gesture }) => {
    const world = document.querySelector<HTMLDivElement>("#world")!;
    (window as any).camera.paintDesignCanvasCamera(world, { panX: 0, panY: 0, ...view }, gesture, { width: 495, height: 295 });
    return { shared: world.hasAttribute("data-design-canvas-shared-layer"), transform: world.style.transform };
  }, { view, gesture });
  /** Lets every pending wait of the camera end. */
  const rest = () => page.evaluate(() => {
    (window as any).rest();
    const world = document.querySelector<HTMLDivElement>("#world")!;
    return { shared: world.hasAttribute("data-design-canvas-shared-layer"), transform: world.style.transform };
  });
  const camera = async (view: View) => { await move(view, false); return rest(); };
  const session = await page.context().newCDPSession(page);
  let layers = 0;
  session.on("LayerTree.layerTreeDidChange", (event: { layers?: { drawsContent: boolean }[] }) => {
    if (event.layers) layers = event.layers.filter(layer => layer.drawsContent).length;
  });
  await session.send("LayerTree.enable");
  const drawnLayers = async () => {
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    await page.screenshot();
    return layers;
  };
  return { page, move, rest, camera, drawnLayers };
}

it("draws a crowded overview from one shared compositor layer and gives every frame its own again when fewer are in view", async () => {
  const { page, camera, drawnLayers } = await openOverview();
  try {
    expect(await camera({ zoom: 0.2 })).toEqual({ shared: false, transform: "translate(0px, 0px) scale(0.2)" });
    expect(await drawnLayers()).toBeGreaterThan(20);
    expect((await camera({ zoom: 0.1 })).shared).toBe(true);
    // 100 frames in view, on a handful of layers instead of 100.
    expect(await drawnLayers()).toBeLessThan(8);
    // A frame on the move or playing keeps finished pixels of its own.
    const calm = await drawnLayers();
    await page.locator('[data-design-frame="f0"]').evaluate(frame => frame.setAttribute("data-design-frame-gesture", "move"));
    expect(await drawnLayers()).toBeGreaterThan(calm);
    await page.locator('[data-design-frame="f0"]').evaluate(frame => frame.removeAttribute("data-design-frame-gesture"));
    expect((await camera({ zoom: 0.2 })).shared).toBe(false);
    expect(await drawnLayers()).toBeGreaterThan(20);
  } finally { await page.close(); }
});

it.each([[0.1, 1], [0.0973, 1], [0.0296766, 1], [0.0973, 2]])("shows the same sharp pixels from the shared layer as drawn straight into the page at zoom %s and density %s", async (zoom, density) => {
  const { page, camera, drawnLayers } = await openOverview(200, density);
  try {
    // A see-through frame over its neighbor and designs that mix with what lies under them.
    await page.evaluate(() => {
      const frame = (index: number) => document.querySelector<HTMLElement>(`[data-design-frame="f${index}"]`)!;
      Object.assign(frame(1).style, { background: "transparent", left: "250px" });
      (frame(2).lastElementChild as HTMLElement).style.mixBlendMode = "multiply";
      Object.assign((frame(3).lastElementChild as HTMLElement).style, { background: "transparent", backdropFilter: "invert(1)" });
    });
    await camera({ zoom, panX: 7.3, panY: 12.8 });
    expect(await drawnLayers()).toBeLessThan(16);
    const shared = (await page.screenshot()).toString("base64");
    await page.locator("#world").evaluate(world => {
      world.removeAttribute("data-design-canvas-shared-layer");
      (world as HTMLElement).style.transform = (world as HTMLElement).style.transform.replace("translate3d", "translate").replace(", 0px)", ")");
      document.querySelector("canvas")!.remove();
    });
    const direct = (await page.screenshot()).toString("base64");
    const furthest = await page.evaluate(async shots => {
      const [a, b] = await Promise.all(shots.map(async shot => {
        const image = await createImageBitmap(await (await fetch(`data:image/png;base64,${shot}`)).blob());
        const context = new OffscreenCanvas(image.width, image.height).getContext("2d")!;
        context.drawImage(image, 0, 0);
        return context.getImageData(0, 0, image.width, image.height).data;
      }));
      return a!.reduce((most, value, index) => Math.max(most, Math.abs(value - b![index]!)), 0);
    }, [shared, direct]);
    // A blurred edge differs by 60 of 255 and more, rounding by a few.
    expect(furthest).toBeLessThan(8);
  } finally { await page.close(); }
});

it("switches to and from the shared layer with two limits", async () => {
  const { page, camera } = await openOverview();
  try {
    // 10 columns with 6, 7, 6 and 4 rows of frames in view.
    expect((await camera({ zoom: 0.1, panY: 120 })).shared).toBe(false);
    expect((await camera({ zoom: 0.1, panY: 90 })).shared).toBe(true);
    expect((await camera({ zoom: 0.1, panY: 120 })).shared).toBe(true);
    expect((await camera({ zoom: 0.1, panY: 180 })).shared).toBe(false);
  } finally { await page.close(); }
});

it("never switches layers while the canvas moves or a pointer is held, only after a rest", async () => {
  const { page, move, rest, camera } = await openOverview();
  try {
    expect((await camera({ zoom: 0.2 })).shared).toBe(false);
    // A pan and a zoom into the crowd both keep the layers they began with.
    expect((await move({ zoom: 0.1 })).shared).toBe(false);
    expect((await move({ zoom: 0.1, panY: -20 })).shared).toBe(false);
    expect((await rest()).shared).toBe(false);
    // The movement ends, the next push begins before the canvas has rested.
    expect((await move({ zoom: 0.1, panY: -20 }, false)).shared).toBe(false);
    expect((await move({ zoom: 0.09, panY: -20 })).shared).toBe(false);
    expect((await rest()).shared).toBe(false);
    expect((await move({ zoom: 0.1 }, false)).shared).toBe(false);
    expect(await rest()).toMatchObject({ shared: true, transform: expect.stringContaining("translate3d") });
    // The way back is the same.
    expect((await move({ zoom: 0.2 })).shared).toBe(true);
    expect((await rest()).shared).toBe(true);
    expect((await move({ zoom: 0.2 }, false)).shared).toBe(true);
    await page.mouse.move(250, 150); await page.mouse.down();
    expect((await rest()).shared).toBe(true);
    await page.mouse.up();
    expect(await rest()).toEqual({ shared: false, transform: "translate(0px, 0px) scale(0.2)" });
    // A movement that comes back before its rest ends leaves nothing to switch.
    await move({ zoom: 0.1 }, false);
    await move({ zoom: 0.2 }, false);
    expect((await rest()).shared).toBe(false);
  } finally { await page.close(); }
});

it("rests the shared layer on whole device pixels and keeps the exact camera while zooming and on ordinary pages", async () => {
  const { page, move, camera } = await openOverview();
  try {
    /** The layer starts 2,097,152 canvas pixels before the origin. */
    const place = async (step: typeof camera, view: Parameters<typeof camera>[0]) => {
      const [, x, y] = /^translate3d\((.+)px, (.+)px, 0px\)/.exec((await step(view)).transform)!.map(Number);
      const offPixel = [x!, y!].map(pan => { const corner = pan - 2_097_152 * view.zoom; return Math.abs(corner - Math.round(corner)); });
      return { x: x!, y: y!, offPixel: Math.max(...offPixel) };
    };
    await camera({ zoom: 0.1 });
    expect((await move({ zoom: 0.101, panX: 3.4, panY: -2.6 })).transform).toBe("translate3d(3.4px, -2.6px, 0px) scale(0.101)");
    const rest = await place(camera, { zoom: 0.101, panX: 3.4, panY: -2.6 });
    expect(rest.offPixel).toBeLessThan(1e-4);
    expect(Math.abs(rest.x - 3.4)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(rest.y + 2.6)).toBeLessThanOrEqual(0.5);
    const pan = await place(move, { zoom: 0.101, panX: 5.6, panY: -2.6 });
    expect(pan.offPixel).toBeLessThan(1e-4);
    expect(pan.x - rest.x).toBeCloseTo(2, 4);
    expect(pan.y).toBe(rest.y);
    expect((await camera({ zoom: 0.2, panX: 3.4, panY: -2.6 })).transform).toBe("translate(3.4px, -2.6px) scale(0.2)");
  } finally { await page.close(); }
});

it("holds the name under a resting pointer while a crowded overview moves and opens the frame it ends on", async () => {
  const { page, move, camera } = await openOverview();
  try {
    await camera({ zoom: 0.1 });
    const pointed = () => page.locator("[data-design-frame-pointer]").evaluateAll(frames => frames.map(frame => (frame as HTMLElement).dataset.designFrame));
    // A busy CI machine once had no mark after the first mouse event of a new page.
    await expect.poll(async () => { await page.mouse.move(20, 10); return pointed(); }).toEqual(["f0"]);
    await move({ zoom: 0.1, panX: -50 });
    expect(await pointed()).toEqual(["f0"]);
    await camera({ zoom: 0.1, panX: -100 });
    expect(await pointed()).toEqual(["f2"]);
    // A press in the middle of a movement still finds what lies under it.
    await move({ zoom: 0.1, panX: -150 });
    await page.mouse.down();
    await expect.poll(pointed).toEqual(["f3"]);
    await page.mouse.up();
  } finally { await page.close(); }
});

it("rescales a crowded overview's frame edges in turns while zooming and all of them exactly at rest", async () => {
  const { page, move, camera } = await openOverview(100);
  try {
    const scales = () => page.locator("[data-design-frame]").evaluateAll(frames => frames.map(frame =>
      1 / Number((frame as HTMLElement).style.getPropertyValue("--design-frame-edge-scale"))));
    await camera({ zoom: 0.045 });
    let before = await scales();
    for (const scale of before) expect(scale).toBeCloseTo(0.045, 8);
    for (let zoom = 0.045; zoom > 0.02; zoom *= 0.98) {
      await move({ zoom });
      const now = await scales();
      expect(now.filter((scale, index) => scale !== before[index]).length).toBeLessThanOrEqual(26);
      // No edge drifts far from its screen pixel meanwhile.
      expect(Math.max(...now.map(scale => Math.abs(zoom / scale - 1)))).toBeLessThan(0.3);
      before = now;
    }
    await camera({ zoom: 0.02 });
    for (const scale of await scales()) expect(scale).toBeCloseTo(0.02, 8);
  } finally { await page.close(); }
});
