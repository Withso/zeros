import { expect } from "@playwright/test";
import { designFrameElementBox, editLayer, openLayersDrawer, showPropertiesTab } from "./ui-smoke-design-helpers.mjs";

const workspaceId = "ws_design_harness";
const displayed = '[data-design-frame="home.html"] iframe[data-design-document-buffer="displayed"][data-design-document-ready]';
async function load(page, node = "home-hero", fixture = "layoutGestures") {
  await page.goto(`${new URL(page.url()).origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html?${fixture}&measureManipulation&scopedMutations&engineDelayMs=400`, { waitUntil: "networkidle" });
  await openLayersDrawer(page);
  await page.locator('[data-design-frame-row="home.html"]').click();
  await page.locator(displayed).waitFor();
  await page.evaluate(() => window.__zerosHarnessDesignSurface.ui.getState().setViewport("ws_design_harness", { zoom: 0.5, panX: 80, panY: 100 }));
  const row = page.locator(`[data-design-sidebar-panel] [data-design-layer-id="${node}"]`);
  for (let i = 0; i < 8 && !await row.isVisible(); i++) {
    const folded = page.locator('[data-design-sidebar-panel] [role="treeitem"][aria-expanded="false"]:visible').first();
    if (!await folded.count()) break;
    await folded.locator("[data-layer-disclosure]").click();
  }
  await row.click();
  await page.locator(`[data-design-selected-element][data-design-element-overlay="${node}"]`).waitFor();
  await settled(page);
  return page.frameLocator(displayed);
}
const settled = page => page.waitForFunction(id => !window.__zerosHarnessDesignSurface.measurement.editing(id), workspaceId);
const hold = page => page.evaluate(() => window.__zerosHarnessDesignSurface.measurement.hold("design.transaction.apply"));
const release = page => page.evaluate(() => window.__zerosHarnessDesignSurface.measurement.release("design.transaction.apply"));
const selection = page => page.evaluate(id => window.__zerosHarnessDesignSurface.ui.getState().byWorkspace[id].selectedNodeId, workspaceId);
/** The Style panel at every display frame: an edit that selects what it made
 * hands the panel over without an empty, Page or Nothing selected state, and
 * without disabling (dimming) its fields while the result reads back. */
const sampleInspector = page => page.evaluate(() => {
  const samples = [];
  const tick = () => {
    const header = document.querySelector("[data-design-inspector-header]");
    samples.push({ type: header?.getAttribute("data-design-selection-type") ?? null,
      title: header?.querySelector("[data-design-inspector-title]")?.textContent ?? null,
      fields: document.querySelectorAll("[data-design-style-panel] [data-design-inspector-field]").length,
      disabled: document.querySelectorAll("[data-design-style-panel] [data-design-inspector-field] :disabled").length });
    window.__zerosInspectorSampler = requestAnimationFrame(tick);
  };
  window.__zerosInspectorSamples = samples;
  window.__zerosInspectorSampler = requestAnimationFrame(tick);
});
const inspectorSamples = page => page.evaluate(() => { cancelAnimationFrame(window.__zerosInspectorSampler); return window.__zerosInspectorSamples; });
const fieldCount = page => page.locator("[data-design-style-panel] [data-design-inspector-field]").count();
const inspectorGaps = samples => {
  const floor = Math.min(samples[0]?.fields ?? 0, samples.at(-1)?.fields ?? 0);
  const disabled = Math.max(samples[0]?.disabled ?? 0, samples.at(-1)?.disabled ?? 0);
  return samples.filter(sample => sample.type === "Page" || sample.type === "Nothing selected" || sample.fields < floor ||
    sample.disabled > disabled);
};
const inspectorSequence = samples => samples.reduce((sequence, { type, title, fields, disabled }) => {
  const key = `${type}|${title}|${fields}|disabled ${disabled}`;
  return sequence.at(-1) === key ? sequence : [...sequence, key];
}, []);
const copies = frame => frame.locator('[data-oid^="home-hero-copy-"]').filter({ has: frame.locator('[data-oid$="-home-heading"]') });

/** Held source writes exercise real shortcuts and pointer handling. These are
 * continuity/correctness assertions; they do not certify presentation latency. */
export async function runDesignCopySmoke({ page: parent, check }) {
  // Scoped replies persist a real directory/page catalog. Keep that identity
  // out of the shared page used by legacy fixtures without directory metadata.
  const page = await parent.context().browser().newPage({ viewport: { width: 1600, height: 1000 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    const origin = `${new URL(parent.url()).origin}/ui-smoke-design-copy-origin.html`;
    await page.route(origin, route => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Copy smoke origin</title>" }), { times: 1 });
    await page.goto(origin);
    await runDesignCopyChecks({ page, check });
    await runDesignCopyOrderChecks({ page, check });
    await runDesignCopyAfterPaddingChecks({ page, check });
    await runDesignPasteAfterChangeChecks({ page, check });
    await runDesignCutFrameSelectionCheck(page, check);
    await runDesignGroupClipboardChecks(page, check);
    expect(errors).toEqual([]);
  } finally { await page.close(); }
}

async function runDesignCutFrameSelectionCheck(page, check) {
  await load(page);
  const viewport = page.locator("[data-design-canvas-viewport]");
  const home = page.locator('[data-design-frame="home.html"]');
  await home.locator("[data-design-frame-label]").click();
  await viewport.focus();
  await page.keyboard.press("ControlOrMeta+x");
  await expect(home).toHaveCount(0);
  await settled(page);
  await page.evaluate(() => window.__zerosHarnessDesignSurface.measurement.hold("design.frame.duplicate"));
  await viewport.focus();
  await page.keyboard.press("ControlOrMeta+v");
  await page.waitForFunction(() => window.__zerosHarnessDesignSurface.measurement.requests.some(
    request => request.op === "design.frame.duplicate" && request.released === null));
  await editLayer(page, page.locator('[data-design-frame-row="pricing.html"]'));
  await page.evaluate(() => window.__zerosHarnessDesignSurface.measurement.release("design.frame.duplicate"));
  await expect(page.locator('[data-design-frame="copy-1.html"]')).toHaveCount(1);
  await settled(page);
  expect(await page.evaluate(id => window.__zerosHarnessDesignSurface.ui.getState().byWorkspace[id].selectedFrame, workspaceId)).toBe("pricing.html");
  check("pasting a cut frame keeps the selection made while it was saving", true);
}

async function runDesignCopyChecks({ page, check }) {
  await page.setViewportSize({ width: 1600, height: 1000 });
  let frame = await load(page);
  await page.evaluate(() => {
    const message = document.createElement("p");
    message.textContent = "Earlier conversation message";
    message.style.cssText = "position:fixed;top:0;left:0;z-index:99999";
    document.body.append(message);
  });
  await page.getByText("Earlier conversation message", { exact: true }).click();
  expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
  // The layer remains selected for a return to the canvas.
  expect(await selection(page)).toBe("home-hero");
  await page.keyboard.press("Delete");
  await settled(page);
  await expect(frame.locator('[data-oid="home-hero"]')).toHaveCount(1);
  expect(await selection(page)).toBe("home-hero");
  check("Delete after clicking conversation text leaves the selected layer intact", true);
  const original = await frame.locator('[data-oid="home-hero"]').evaluate(node => node.outerHTML);
  const originalDocument = await page.locator(displayed).elementHandle();
  await hold(page);
  const viewport = page.locator('[data-design-canvas-viewport]');
  await viewport.focus();
  for (let i = 0; i < 5; i++) await page.keyboard.press("Control+d");
  await expect(copies(frame).filter({ has: frame.locator('[data-oid$="-home-heading"]') })).toHaveCount(5);
  expect(await frame.locator('[data-oid="home-hero"]').evaluate(node => node.outerHTML)).toBe(original);
  await release(page);
  await settled(page);
  await expect.poll(() => selection(page)).toMatch(/^home-hero-copy-/);
  expect(await originalDocument.evaluate(node => node.isConnected)).toBe(true);
  check("five queued keyboard copies paint before persistence and keep the original document mounted", true);

  const selected = await selection(page);
  await hold(page);
  await viewport.focus();
  await page.keyboard.press("Backspace");
  await expect(frame.locator(`[data-oid="${selected}"]`)).toHaveCount(0);
  await release(page);
  await settled(page);
  expect(await originalDocument.evaluate(node => node.isConnected)).toBe(true);
  await page.keyboard.press("Control+z");
  await expect(frame.locator(`[data-oid="${selected}"]`)).toHaveCount(1);
  await settled(page);
  check("nested deletion paints before persistence and Undo restores the same live document", true);

  frame = await load(page, "home-heading");
  const before = await frame.locator('[data-oid="home-heading"]').evaluate(node => node.outerHTML);
  const box = await designFrameElementBox(page.locator(displayed), frame.locator('[data-oid="home-heading"]'));
  await hold(page);
  await page.keyboard.down("Alt");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 120, box.y + box.height / 2 + 170, { steps: 12 });
  await expect(frame.locator('[data-oid^="copy-"]')).toHaveCount(1);
  expect(await frame.locator('[data-oid="home-heading"]').evaluate(node => node.outerHTML)).toBe(before);
  await page.mouse.up();
  await page.keyboard.up("Alt");
  await release(page);
  await settled(page);
  await expect.poll(() => selection(page)).toMatch(/^copy-/);
  const copyId = await selection(page);
  expect(await frame.locator(`[data-oid="${copyId}"]`).evaluate(node => node.parentElement.getAttribute("data-oid"))).toBe("home-main");
  expect(await frame.locator('[data-oid="home-heading"]').evaluate(node => node.outerHTML)).toBe(before);
  await viewport.focus();
  await page.keyboard.press("Control+z");
  await expect(frame.locator(`[data-oid="${copyId}"]`)).toHaveCount(0);
  await settled(page);
  check("Option drag preserves the original, nests the copy at release, and undoes in one step", true);

  frame = await load(page, "home-heading");
  const cancelled = await designFrameElementBox(page.locator(displayed), frame.locator('[data-oid="home-heading"]'));
  await page.keyboard.down("Alt");
  await page.mouse.move(cancelled.x + cancelled.width / 2, cancelled.y + cancelled.height / 2);
  await page.mouse.down();
  await page.mouse.move(cancelled.x + cancelled.width / 2 + 90, cancelled.y + cancelled.height / 2 + 140, { steps: 8 });
  await expect(frame.locator('[data-oid^="copy-"]')).toHaveCount(1);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await page.keyboard.up("Alt");
  await expect(frame.locator('[data-oid^="copy-"]')).toHaveCount(0);
  expect(await page.evaluate(() => window.__zerosHarnessDesignSurface.measurement.requests.filter(request => request.op === "design.transaction.apply").length)).toBe(0);
  check("Escape retires an Option-drag preview without submitting a write", true);

  // The press decides what Option-drag copies: inside the selection, the
  // selection; elsewhere, the layer the press selects at the selection's depth.
  frame = await load(page, "home-copy");
  const heroChildren = () => frame.locator('[data-oid="home-hero"] > [data-oid]').evaluateAll(nodes => nodes.map(node => node.getAttribute("data-oid")));
  const childrenBefore = await heroChildren();
  const mark = await designFrameElementBox(page.locator(displayed), frame.locator('[data-oid="home-copy"]'));
  await page.keyboard.down("Alt");
  await page.mouse.move(mark.x + mark.width / 2, mark.y + mark.height / 2);
  await page.mouse.down();
  await page.mouse.move(mark.x + mark.width / 2, mark.y + mark.height / 2 + 150, { steps: 12 });
  await page.mouse.up();
  await page.keyboard.up("Alt");
  await settled(page);
  await expect.poll(() => selection(page)).toMatch(/^copy-/);
  const markCopy = await selection(page);
  expect(await frame.locator('[data-oid^="copy-"]').evaluateAll(nodes => nodes.map(node => [node.tagName, node.childElementCount, getComputedStyle(node).backgroundColor]))).toEqual([["DIV", 0, "rgb(0, 0, 255)"]]);
  expect(await frame.locator('[data-oid="home-copy"]').count()).toBe(1);
  await viewport.focus();
  await page.keyboard.press("Control+z");
  await expect(frame.locator(`[data-oid="${markCopy}"]`)).toHaveCount(0);
  expect(await heroChildren()).toEqual(childrenBefore);
  await settled(page);
  check("Option drag inside a selected layer in a flow copies that layer, not its parent", true);

  frame = await load(page, "home-copy");
  const sibling = await designFrameElementBox(page.locator(displayed), frame.locator('[data-oid="home-heading"]'));
  await page.keyboard.down("Alt");
  await page.mouse.move(sibling.x + sibling.width / 2, sibling.y + sibling.height / 2);
  await page.mouse.down();
  await page.mouse.move(sibling.x + sibling.width / 2, sibling.y + sibling.height / 2 + 150, { steps: 12 });
  await page.mouse.up();
  await page.keyboard.up("Alt");
  await settled(page);
  await expect.poll(() => selection(page)).toMatch(/^copy-/);
  const siblingCopy = await selection(page);
  expect(await frame.locator('[data-oid^="copy-"]').evaluateAll(nodes => nodes.map(node => [node.tagName, node.childElementCount, getComputedStyle(node).backgroundColor]))).toEqual([["DIV", 0, "rgb(255, 0, 0)"]]);
  await viewport.focus();
  await page.keyboard.press("Control+z");
  await expect(frame.locator(`[data-oid="${siblingCopy}"]`)).toHaveCount(0);
  await settled(page);

  frame = await load(page, "home-copy");
  const parent = await designFrameElementBox(page.locator(displayed), frame.locator('[data-oid="home-hero"]'));
  await page.keyboard.down("Alt");
  await page.mouse.move(parent.x + parent.width - 20, parent.y + parent.height - 20);
  await page.mouse.down();
  await page.mouse.move(parent.x + parent.width - 20, parent.y + parent.height + 100, { steps: 12 });
  await page.mouse.up();
  await page.keyboard.up("Alt");
  await settled(page);
  await expect.poll(() => selection(page)).toMatch(/^copy-/);
  const parentCopy = await selection(page);
  expect(await frame.locator(`[data-oid="${parentCopy}"] > [data-oid]`).count()).toBe(3);
  await viewport.focus();
  await page.keyboard.press("Control+z");
  await expect(frame.locator(`[data-oid="${parentCopy}"]`)).toHaveCount(0);
  await settled(page);
  check("Option drag outside the selection copies the layer the press selects: a sibling, or the parent from its own empty area", true);
  frame = await load(page, "home-composer", "styleOrigins&componentOptions");
  const host = await designFrameElementBox(page.locator(displayed), frame.locator('[data-oid="home-composer"] > [data-zd-root]'));
  await page.keyboard.down("Alt");
  await page.mouse.move(host.x + host.width / 2, host.y + host.height / 2);
  await page.mouse.down();
  await page.mouse.move(host.x + host.width / 2 + 40, host.y + host.height / 2 + 120, { steps: 12 });
  // This fixture's engine answers no layer transfer, so the copy is read from
  // the drag's own preview and the drag is then cancelled.
  await expect(frame.locator('[data-oid^="copy-"]')).toHaveCount(1);
  expect(await frame.locator('[data-oid^="copy-"]').evaluate(node => node.tagName)).toBe("ZD-CHAT-COMPOSER");
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await page.keyboard.up("Alt");
  await expect(frame.locator('[data-oid^="copy-"]')).toHaveCount(0);
  check("Option drag inside a selected instance copies the instance", true);
  frame = await load(page, "home-composer", "styleOrigins&componentOptions");
  // The root is the instance's own box, so a double-click enters a layer
  // inside it: one a control drives (its Label sets cc-send's text).
  const instance = await designFrameElementBox(page.locator(displayed), frame.locator('[data-oid="home-composer"] [data-zd-part="cc-send"]'));
  await page.mouse.dblclick(instance.x + instance.width / 2, instance.y + instance.height / 2);
  await expect.poll(() => selection(page)).toMatch(/^::zeros-part:home-composer:/);
  const instanceBefore = await frame.locator('[data-oid="home-composer"]').evaluate(node => node.outerHTML);
  const writesBefore = await page.evaluate(() => window.__zerosHarnessDesignSurface.measurement.requests.filter(request => request.op === "design.transaction.apply").length);
  await page.keyboard.down("Alt");
  await page.mouse.move(instance.x + instance.width / 2, instance.y + instance.height / 2);
  await page.mouse.down();
  await page.mouse.move(instance.x + instance.width / 2 + 40, instance.y + instance.height / 2 + 120, { steps: 12 });
  await page.mouse.up();
  await page.keyboard.up("Alt");
  await settled(page);
  await expect(frame.locator('[data-oid^="copy-"]')).toHaveCount(0);
  expect(await frame.locator('[data-oid="home-composer"]').evaluate(node => node.outerHTML)).toBe(instanceBefore);
  expect(await page.evaluate(() => window.__zerosHarnessDesignSurface.measurement.requests.filter(request => request.op === "design.transaction.apply").length)).toBe(writesBefore);
  check("Option drag of a part inside an instance writes nothing", true);

  frame = await load(page, "home-heading");
  await page.evaluate(() => window.__zerosHarnessDesignSurface.ui.getState().setViewport("ws_design_harness", { zoom: 0.25, panX: 80, panY: 140 }));
  const moving = await designFrameElementBox(page.locator(displayed), frame.locator('[data-oid="home-heading"]'));
  const destination = await page.locator('[data-design-frame="pricing.html"]').boundingBox();
  const originalSource = await frame.locator('[data-oid="home-heading"]').evaluate(node => node.outerHTML);
  await page.keyboard.down("Alt");
  await page.mouse.move(moving.x + moving.width / 2, moving.y + moving.height / 2);
  await page.mouse.down();
  await page.mouse.move(destination.x + destination.width / 2, destination.y + destination.height / 2, { steps: 16 });
  await page.mouse.up();
  await page.keyboard.up("Alt");
  await expect.poll(() => page.evaluate(id => window.__zerosHarnessDesignSurface.ui.getState().byWorkspace[id].selectedFrame, workspaceId)).toBe("pricing.html");
  await settled(page);
  const target = page.frameLocator('[data-design-frame="pricing.html"] iframe[data-design-document-buffer="displayed"][data-design-document-ready]');
  const copied = await selection(page);
  expect(copied).toMatch(/^copy-/);
  await expect(target.locator(`[data-oid="${copied}"]`)).toHaveCount(1);
  expect(await frame.locator('[data-oid="home-heading"]').evaluate(node => node.outerHTML)).toBe(originalSource);
  await viewport.focus();
  await page.keyboard.press("Backspace");
  await expect(target.locator(`[data-oid="${copied}"]`)).toHaveCount(0);
  await settled(page);
  check("Option drag copies into another frame and immediate Delete targets the destination", true);

  await load(page);
  await page.evaluate(() => window.__zerosHarnessDesignSurface.measurement.hold("design.frame.duplicate"));
  const home = page.locator('[data-design-frame="home.html"]');
  const rootBefore = await home.boundingBox();
  const label = await home.locator('[data-design-frame-label]').boundingBox();
  await page.keyboard.down("Alt");
  await page.keyboard.down("Control");
  await page.mouse.move(label.x + label.width / 2, label.y + label.height / 2);
  await page.mouse.down();
  await page.mouse.move(label.x + label.width / 2 + 100, label.y + label.height / 2 + 140, { steps: 12 });
  expect(await home.boundingBox()).toEqual(rootBefore);
  await page.mouse.up();
  await page.keyboard.up("Alt");
  await page.keyboard.up("Control");
  await page.waitForFunction(() => window.__zerosHarnessDesignSurface.measurement.requests.some(request => request.op === "design.frame.duplicate"));
  await page.evaluate(() => window.__zerosHarnessDesignSurface.measurement.release("design.frame.duplicate"));
  await settled(page);
  await expect(page.locator('[data-design-frame="copy-1.html"]')).toHaveCount(1);
  expect(await home.boundingBox()).toEqual(rootBefore);
  await viewport.focus();
  await page.keyboard.press("Control+z");
  await expect(page.locator('[data-design-frame="copy-1.html"]')).toHaveCount(0);
  await settled(page);
  check("Option drag copies a top-level frame at release without moving its original and undoes in one step", true);

  frame = await load(page, "home-heading", "autoLayout");
  const sidebar = page.locator('[data-design-sidebar-panel]');
  await sidebar.locator('[data-design-layer-id="home-copy"]').click({ modifiers: ["Shift"] });
  await page.waitForFunction(id => window.__zerosHarnessDesignSurface.ui.getState().byWorkspace[id].selectedNodeIds.length === 2, workspaceId);
  const originals = await frame.locator('[data-oid="home-heading"], [data-oid="home-copy"]').evaluateAll(nodes => nodes.map(node => node.outerHTML));
  const groupMember = await designFrameElementBox(page.locator(displayed), frame.locator('[data-oid="home-heading"]'));
  await hold(page);
  await page.keyboard.down("Alt");
  await page.mouse.move(groupMember.x + groupMember.width / 2, groupMember.y + groupMember.height / 2);
  await page.mouse.down();
  await page.mouse.move(groupMember.x + groupMember.width / 2 + 40, groupMember.y + groupMember.height / 2 + 45, { steps: 12 });
  await expect(frame.locator('[data-oid^="copy-"]')).toHaveCount(2);
  expect(await frame.locator('[data-oid="home-heading"], [data-oid="home-copy"]').evaluateAll(nodes => nodes.map(node => node.outerHTML))).toEqual(originals);
  await page.mouse.up();
  await page.keyboard.up("Alt");
  await release(page);
  await settled(page);
  await page.waitForFunction(id => window.__zerosHarnessDesignSurface.ui.getState().byWorkspace[id].selectedNodeIds.every(node => node.startsWith("copy-")), workspaceId);
  await viewport.focus();
  await page.keyboard.press("Control+z");
  await expect(frame.locator('[data-oid^="copy-"]')).toHaveCount(0);
  await settled(page);
  check("Option drag copies selected sibling layers together with one undo", true);

  frame = await load(page, "home-heading");
  const hidden = await designFrameElementBox(page.locator(displayed), frame.locator('[data-oid="home-heading"]'));
  await page.keyboard.down("Alt");
  await page.mouse.move(hidden.x + hidden.width / 2, hidden.y + hidden.height / 2);
  await page.mouse.down();
  await page.mouse.move(hidden.x + hidden.width / 2 + 90, hidden.y + hidden.height / 2 + 140, { steps: 8 });
  await expect(frame.locator('[data-oid^="copy-"]')).toHaveCount(1);
  await page.evaluate(() => window.__zerosHarnessDesignSurface.active(false));
  await page.mouse.up();
  await page.keyboard.up("Alt");
  await page.evaluate(() => window.__zerosHarnessDesignSurface.active(true));
  await expect(frame.locator('[data-oid^="copy-"]')).toHaveCount(0);
  expect(await page.evaluate(() => window.__zerosHarnessDesignSurface.measurement.requests.filter(request => request.op === "design.transaction.apply").length)).toBe(0);
  check("hiding the canvas retires an unfinished copy without writing source", true);

  await load(page);
  await page.locator('[data-design-frame="home.html"] [data-design-frame-label]').click();
  await page.locator('[data-design-frame="pricing.html"] [data-design-frame-label]').click({ modifiers: ["Shift"] });
  const homeBeforeGroup = await home.boundingBox();
  const pricingBeforeGroup = await page.locator('[data-design-frame="pricing.html"]').boundingBox();
  const groupLabel = await home.locator('[data-design-frame-label]').boundingBox();
  await page.keyboard.down("Alt");
  await page.mouse.move(groupLabel.x + groupLabel.width / 2, groupLabel.y + groupLabel.height / 2);
  await page.mouse.down();
  await page.mouse.move(groupLabel.x + groupLabel.width / 2 + 60, groupLabel.y + groupLabel.height / 2 + 80, { steps: 10 });
  await page.mouse.up();
  await page.keyboard.up("Alt");
  await settled(page);
  expect(await home.boundingBox()).toEqual(homeBeforeGroup);
  expect(await page.locator('[data-design-frame="pricing.html"]').boundingBox()).toEqual(pricingBeforeGroup);
  await expect(page.getByText("Copy one canvas frame at a time", { exact: true })).toBeVisible();
  check("an unsupported canvas group copy never moves the originals", true);

  frame = await load(page);
  await hold(page);
  await viewport.focus();
  await page.keyboard.press("Control+d");
  await expect(copies(frame)).toHaveCount(1);
  await page.keyboard.press("Backspace");
  await release(page);
  await settled(page);
  await expect(copies(frame)).toHaveCount(0);
  await expect(frame.locator('[data-oid="home-hero"]')).toHaveCount(1);
  check("Delete immediately after a pending layer copy preserves the original", true);

  await load(page);
  await home.locator('[data-design-frame-label]').click();
  await page.evaluate(() => window.__zerosHarnessDesignSurface.measurement.hold("design.frame.duplicate"));
  await viewport.focus();
  await page.keyboard.press("Control+d");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Backspace");
  await page.evaluate(() => window.__zerosHarnessDesignSurface.measurement.release("design.frame.duplicate"));
  await settled(page);
  await expect(home).toHaveCount(1);
  await expect(page.locator('[data-design-frame="copy-1.html"]')).toHaveCount(0);
  check("Delete immediately after a pending canvas frame copy preserves the original", true);

  // A keyboard frame copy paints before the engine answers, in the slot it is
  // saved to, and hands its pixels to the saved frame without a gap or jump.
  await load(page);
  await home.locator('[data-design-frame-label]').click();
  await page.evaluate(() => window.__zerosHarnessDesignSurface.measurement.hold("design.frame.duplicate"));
  await page.evaluate(() => {
    const samples = [];
    const box = node => { const { x, y, width, height } = node.getBoundingClientRect(); return { x, y, width, height }; };
    const tick = () => {
      const preview = document.querySelector("[data-design-frame-copy-preview]");
      const copy = document.querySelector('[data-design-frame^="copy-"]');
      const painted = copy?.querySelector('iframe[data-design-document-buffer="displayed"][data-design-document-ready], [data-design-source-ready], [data-design-frame-pixels-ready]');
      samples.push({ preview: preview && !preview.hidden ? box(preview) : null, copy: painted ? box(copy) : null });
      if (samples.length < 900) window.__zerosFrameCopySampler = requestAnimationFrame(tick);
    };
    window.__zerosFrameCopySamples = samples;
    window.__zerosFrameCopySampler = requestAnimationFrame(tick);
  });
  const sourceFields = await fieldCount(page);
  await sampleInspector(page);
  await viewport.focus();
  await page.keyboard.press("Control+d");
  await page.waitForFunction(() => window.__zerosHarnessDesignSurface.measurement.requests.some(request => request.op === "design.frame.duplicate" && request.released === null));
  await expect(page.locator("[data-design-frame-copy-preview]")).toBeVisible();
  check("a keyboard frame copy paints before its save is answered", true);
  // Background pictures are made at a fraction of the drawn resolution; the
  // copy shows the vector source or a capture at least as sharp as drawn.
  const copyPixels = await page.evaluate(() => {
    const image = document.querySelector("[data-design-frame-copy-preview] [data-design-drag-pixels] img");
    const source = document.querySelector("[data-design-frame] img[data-design-source-ready]");
    if (!image) return null;
    const { width } = image.getBoundingClientRect();
    return { vector: Boolean(source && (source.currentSrc || source.src) === image.src), naturalWidth: image.naturalWidth,
      drawnWidth: width * window.devicePixelRatio };
  });
  check("a keyboard frame copy shows pixels at least as sharp as it is drawn",
    Boolean(copyPixels && (copyPixels.vector || copyPixels.naturalWidth >= copyPixels.drawnWidth * 0.98)), JSON.stringify(copyPixels));
  await page.evaluate(() => window.__zerosHarnessDesignSurface.measurement.release("design.frame.duplicate"));
  await settled(page);
  await expect(page.locator('[data-design-frame="copy-1.html"]')).toHaveCount(1);
  await expect(page.locator("[data-design-frame-copy-preview]")).toHaveCount(0);
  const samples = await page.evaluate(() => { cancelAnimationFrame(window.__zerosFrameCopySampler); return window.__zerosFrameCopySamples; });
  const shown = samples.findIndex(sample => sample.preview || sample.copy);
  const gaps = shown < 0 ? -1 : samples.slice(shown).filter(sample => !sample.preview && !sample.copy).length;
  const lastPreview = samples.findLast(sample => sample.preview)?.preview;
  const firstCopy = samples.find(sample => sample.copy)?.copy;
  const sameBox = Boolean(lastPreview && firstCopy) && ["x", "y", "width", "height"].every(key => Math.abs(lastPreview[key] - firstCopy[key]) <= 1);
  check("the provisional copy hands off to the saved frame without a gap or a jump", gaps === 0 && sameBox,
    JSON.stringify({ gaps, lastPreview, firstCopy }));
  await expect.poll(() => page.evaluate(id => window.__zerosHarnessDesignSurface.ui.getState().byWorkspace[id].selectedFrame, workspaceId)).toBe("copy-1.html");
  await expect.poll(() => fieldCount(page)).toBe(sourceFields);
  await page.waitForTimeout(150);
  const copyPanel = await inspectorSamples(page);
  check("a keyboard frame copy hands the Style panel to the copy without emptying it", inspectorGaps(copyPanel).length === 0,
    JSON.stringify(inspectorSequence(copyPanel)));
  await viewport.focus();
  await page.keyboard.press("Control+z");
  await expect(page.locator('[data-design-frame="copy-1.html"]')).toHaveCount(0);
  await expect(page.locator("[data-design-frame-copy-preview]")).toHaveCount(0);
  await settled(page);
  check("Undo removes a keyboard frame copy without leaving provisional pixels", true);

  await load(page);
  await home.locator('[data-design-frame-label]').click();
  await page.evaluate(() => {
    window.__zerosHarnessRejectFrameDuplicate = true;
    window.__zerosHarnessDesignSurface.measurement.hold("design.frame.duplicate");
  });
  await viewport.focus();
  await page.keyboard.press("Control+d");
  await expect(page.locator("[data-design-frame-copy-preview]")).toBeVisible();
  await page.evaluate(() => window.__zerosHarnessDesignSurface.measurement.release("design.frame.duplicate"));
  await expect(page.getByText("Couldn’t duplicate the frame", { exact: true })).toBeVisible();
  await expect(page.locator("[data-design-frame-copy-preview]")).toHaveCount(0);
  await expect(page.locator('[data-design-frame^="copy-"]')).toHaveCount(0);
  await page.evaluate(() => { window.__zerosHarnessRejectFrameDuplicate = false; });
  await settled(page);
  check("a refused keyboard frame copy retracts its provisional pixels", true);

  // Leaving the page while the copy is saving retires its pixels at once,
  // rather than painting them over the next page until the save settles.
  await load(page);
  await home.locator('[data-design-frame-label]').click();
  await page.evaluate(() => window.__zerosHarnessDesignSurface.measurement.hold("design.frame.duplicate"));
  await viewport.focus();
  await page.keyboard.press("Control+d");
  await expect(page.locator("[data-design-frame-copy-preview]")).toBeVisible();
  const pageBefore = await page.evaluate(async (id) => {
    const { designWorkspaceView, useDesignWorkspaceUiStore } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-ui.ts");
    const before = designWorkspaceView(id).activePageId;
    useDesignWorkspaceUiStore.getState().setActivePage(id, "other-page");
    return before;
  }, workspaceId);
  await expect(page.locator("[data-design-frame-copy-preview]")).toHaveCount(0);
  await page.evaluate(() => window.__zerosHarnessDesignSurface.measurement.release("design.frame.duplicate"));
  await page.evaluate(async ({ id, before }) => {
    const { useDesignWorkspaceUiStore } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-ui.ts");
    useDesignWorkspaceUiStore.getState().setActivePage(id, before);
  }, { id: workspaceId, before: pageBefore });
  await settled(page);
  await expect(page.locator("[data-design-frame-copy-preview]")).toHaveCount(0);
  check("leaving the page retires a pending keyboard frame copy's pixels", true);

  // A layer moved into another frame stays the selection the panel shows:
  // its values carry over until the destination reads it back.
  frame = await load(page, "home-heading");
  // The selection header and the Style panel live under Design, not Layers.
  await showPropertiesTab(page);
  await page.evaluate(() => window.__zerosHarnessDesignSurface.ui.getState().setViewport("ws_design_harness", { zoom: 0.25, panX: 80, panY: 140 }));
  const layer = await designFrameElementBox(page.locator(displayed), frame.locator('[data-oid="home-heading"]'));
  const into = await page.locator('[data-design-frame="pricing.html"]').boundingBox();
  await page.mouse.move(layer.x + layer.width / 2, layer.y + layer.height / 2);
  await page.mouse.down();
  await page.mouse.move(into.x + into.width / 2, into.y + into.height / 3, { steps: 16 });
  await sampleInspector(page);
  await page.mouse.up();
  await expect.poll(() => page.evaluate(id => window.__zerosHarnessDesignSurface.ui.getState().byWorkspace[id].selectedFrame, workspaceId)).toBe("pricing.html");
  await settled(page);
  await expect.poll(() => page.locator('[data-design-inspector-header]').getAttribute("data-design-selection-type")).not.toBe("Nothing selected");
  await expect.poll(() => fieldCount(page)).toBeGreaterThan(0);
  await page.waitForTimeout(150);
  const movePanel = await inspectorSamples(page);
  check("a layer moved into another frame keeps its Style panel through the move", inspectorGaps(movePanel).length === 0,
    JSON.stringify(inspectorSequence(movePanel)));
  await viewport.focus();
  await page.keyboard.press("Control+z");
  await settled(page);
}

async function runDesignGroupClipboardChecks(page, check) {
  let frame = await load(page, "home-heading", "autoLayout&layoutGestures");
  // Ungroup leaves every layer of the group selected, as before Group.
  const nodes = () => page.evaluate(id => window.__zerosHarnessDesignSurface.ui.getState().byWorkspace[id].selectedNodeIds.toSorted().join(), workspaceId);
  const second = await designFrameElementBox(page.locator(displayed), frame.locator('[data-oid="home-copy"]'));
  await page.keyboard.down("Shift");
  await page.mouse.click(second.x + 8, second.y + 8);
  await page.keyboard.up("Shift");
  await expect.poll(nodes).toBe("home-copy,home-heading");
  await settled(page);
  await page.locator("[data-design-canvas-viewport]").focus();
  await page.keyboard.press("ControlOrMeta+g");
  await expect(frame.locator("[data-zeros-selection-wrapper]")).toHaveCount(1);
  await expect.poll(nodes).toMatch(/^selection-group-[^,]+$/);
  await settled(page);
  await page.keyboard.press("ControlOrMeta+Shift+g");
  await expect(frame.locator("[data-zeros-selection-wrapper]")).toHaveCount(0);
  await expect.poll(nodes).toBe("home-copy,home-heading");
  check("Ungroup selects all the layers that were in the group", true);

  frame = await load(page);
  const copyAndPasteGroup = async (nativeKeyboard) => {
    await hold(page);
    await page.locator("[data-design-canvas-viewport]").focus();
    await page.keyboard.press("ControlOrMeta+g");
    // Copy and paste before the group write can publish its new selection.
    if (nativeKeyboard) {
      await page.keyboard.press("ControlOrMeta+c");
      await page.keyboard.press("ControlOrMeta+v");
      return;
    }
    const accepted = await page.evaluate(() => {
      const clipboardData = new DataTransfer();
      const dispatch = type => !document.activeElement.dispatchEvent(new ClipboardEvent(type, { clipboardData, bubbles: true, cancelable: true }));
      return [dispatch("copy"), dispatch("paste")];
    });
    expect(accepted).toEqual([true, true]);
  };
  await copyAndPasteGroup(true);
  await release(page);
  const groups = frame.locator("[data-zeros-selection-wrapper]");
  await expect(groups, "the new group and its pasted sibling").toHaveCount(2);
  expect(await groups.evaluateAll(nodes => nodes[0].parentElement === nodes[1].parentElement &&
    nodes.every(node => node.querySelector('[data-oid$="home-heading"]')))).toBe(true);
  check("Copy and Paste queued immediately after Group duplicate the wrapper and its children", true);

  frame = await load(page);
  await copyAndPasteGroup(false);
  await page.waitForFunction(() => window.__zerosHarnessDesignSurface.measurement.requests.some(request =>
    request.op === "design.transaction.apply" && request.released === null));
  await editLayer(page, page.locator('[data-design-frame-row="home.html"]'));
  await release(page);
  await settled(page);
  await expect(frame.locator("[data-zeros-selection-wrapper]")).toHaveCount(1);
  expect(await selection(page)).toBeNull();
  check("An explicit selection change cancels a paste waiting for Group", true);

  frame = await load(page);
  // Model a host that rejects synchronous Copy but accepts plain clipboard text.
  await page.evaluate(() => {
    const probe = { attempts: 0, writes: [] };
    window.__designCopyProbe = probe;
    document.execCommand = () => { probe.attempts++; throw new DOMException("Copy is unavailable", "NotSupportedError"); };
    Object.defineProperty(navigator.clipboard, "writeText", {
      value: async text => { probe.writes.push(text); },
    });
  });
  const viewport = page.locator("[data-design-canvas-viewport]");
  await viewport.focus();
  await page.keyboard.press("ControlOrMeta+c");
  expect(await page.evaluate(() => window.__designCopyProbe.attempts)).toBe(0);
  await hold(page);
  await page.keyboard.press("ControlOrMeta+g");
  await page.keyboard.press("ControlOrMeta+c");
  const writes = await page.evaluate(() => window.__designCopyProbe.writes);
  expect(writes).toHaveLength(2);
  expect(writes[1]).toMatch(/^Zeros Design selection: [\da-f-]{36}$/i);
  expect(writes[1]).not.toBe(writes[0]);
  await viewport.evaluate((element, token) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", token);
    element.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  }, writes[1]);
  await release(page);
  await expect(frame.locator("[data-zeros-selection-wrapper]")).toHaveCount(2);
  check("Keyboard Copy uses the system text clipboard when native Copy is unavailable", true);
}

/** A copy lies right above its original, as with Duplicate, and nothing
 * measures while it is in the hand. */
async function runDesignCopyOrderChecks({ page, check }) {
  const order = (frame, parent) => frame.locator(`[data-oid="${parent}"] > [data-oid]`)
    .evaluateAll(nodes => nodes.map(node => node.getAttribute("data-oid").replace(/^copy-.*/, "copy")));
  const drag = async (frame, node, by, during, { grip = { x: 0.5, y: 0.5 } } = {}) => {
    const box = await designFrameElementBox(page.locator(displayed), frame.locator(`[data-oid="${node}"]`));
    const from = { x: box.x + box.width * grip.x, y: box.y + box.height * grip.y };
    await page.mouse.move(from.x, from.y);
    await page.keyboard.down("Alt");
    await during?.("held");
    await page.mouse.down();
    await page.mouse.move(from.x + by.x, from.y + by.y, { steps: 10 });
    await expect(frame.locator('[data-oid^="copy-"]').first()).toBeAttached();
    await during?.("dragged");
    await page.mouse.up();
    await page.keyboard.up("Alt");
    await settled(page);
    await expect.poll(() => selection(page)).toMatch(/^copy-/);
  };
  const undo = async frame => {
    await page.locator("[data-design-canvas-viewport]").focus();
    await page.keyboard.press("Control+z");
    await expect(frame.locator('[data-oid^="copy-"]')).toHaveCount(0);
    await settled(page);
  };

  const lines = page.locator("[data-design-measure-overlay]");
  let frame = await load(page, "home-copy", "autoLayout&layoutGestures");
  await drag(frame, "home-copy", { x: 24, y: 10 }, async (when) => {
    if (when === "held") await expect(lines).toHaveCount(1);
    else await expect(lines).toHaveCount(0);
  });
  check("the distance lines go away while Option drags a copy", true);
  expect(await order(frame, "home-hero")).toEqual(["home-heading", "home-copy", "copy", "home-action"]);
  await undo(frame);
  expect(await order(frame, "home-hero")).toEqual(["home-heading", "home-copy", "home-action"]);
  check("a copy of a free layer lies right above its original", true);

  frame = await load(page, "home-action", "autoLayout&layoutGestures");
  await drag(frame, "home-action", { x: 6, y: 24 });
  expect(await order(frame, "home-hero")).toEqual(["home-heading", "home-copy", "home-action", "copy"]);
  await undo(frame);
  check("a copy of the topmost layer stays on top", true);

  // Outside its parent it lies above everything else there.
  frame = await load(page, "home-heading", "autoLayout&layoutGestures");
  await drag(frame, "home-heading", { x: 300, y: 160 });
  expect(await order(frame, "home-hero")).toEqual(["home-heading", "home-copy", "home-action"]);
  expect(await frame.locator('[data-oid^="copy-"]').evaluate(node => node.nextElementSibling)).toBeNull();
  await undo(frame);
  check("a copy dropped into another parent lies on top there", true);

  // Two containers, one of free layers and one with auto layout: a copy a few
  // pixels away still covers its original, and must not end up inside it.
  for (const fixture of ["autoLayout&layoutGestures", "layoutGestures"]) {
    frame = await load(page, "home-hero", fixture);
    await drag(frame, "home-hero", { x: 8, y: 6 }, undefined, { grip: { x: 0.9, y: 0.8 } });
    expect(await order(frame, "home-hero")).toEqual(["home-heading", "home-copy", "home-action"]);
    expect(await order(frame, "home-main")).toEqual(["home-hero", "copy"]);
    await undo(frame);
  }
  check("a copy close to its original stays beside it", true);
}

/** A padding drag leaves nothing behind that keeps the next copy away. */
async function runDesignCopyAfterPaddingChecks({ page, check }) {
  const sides = ["top", "right", "bottom", "left"].map(side => `padding-${side}`);
  const paddings = (frame) => frame.locator('[data-oid="home-hero"]').evaluate(
    (node, names) => names.map(name => Math.round(parseFloat(getComputedStyle(node).getPropertyValue(name)))), sides);
  for (const [name, keys, during] of [
    ["one side", [], undefined],
    ["the opposite side, let go again", ["Alt"], "release"],
  ]) {
    const frame = await load(page, "home-hero", "layoutGestures");
    const handle = page.locator(`[data-design-frame] button[data-design-inline-spacing="padding-top"]`).first();
    await expect(handle).toBeVisible();
    const before = await paddings(frame), grip = await handle.boundingBox();
    const from = { x: grip.x + grip.width / 2, y: grip.y + grip.height / 2 };
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    for (const key of keys) await page.keyboard.down(key);
    await page.mouse.move(from.x, from.y + 12, { steps: 6 });
    if (during) {
      await expect.poll(async () => (await paddings(frame))[2]).toBeGreaterThan(before[2]);
      for (const key of keys) await page.keyboard.up(key);
      await expect.poll(async () => (await paddings(frame))[2]).toBe(before[2]);
    }
    await page.mouse.up();
    await settled(page);
    const after = await paddings(frame);
    expect(after[0]).toBeGreaterThan(before[0]);
    expect(after.slice(1)).toEqual(before.slice(1));

    const box = await designFrameElementBox(page.locator(displayed), frame.locator('[data-oid="home-hero"]'));
    await page.mouse.move(box.x + box.width * 0.9, box.y + box.height * 0.8);
    await page.keyboard.down("Alt");
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.9 + 20, box.y + box.height * 0.8 + 60, { steps: 8 });
    await page.mouse.up();
    await page.keyboard.up("Alt");
    await settled(page);
    await expect.poll(() => selection(page)).toMatch(/^copy-/);
    await expect(frame.locator('[data-oid^="copy-"]').first()).toBeAttached();
    check(`Option-drag makes a copy after the padding was dragged: ${name}`, true);
  }
}

/** A copy keeps what was copied, whatever changes before the paste. */
async function runDesignPasteAfterChangeChecks({ page, check }) {
  const fixture = "autoLayout&layoutGestures", viewport = page.locator("[data-design-canvas-viewport]");
  const row = (node) => page.locator(`[data-design-sidebar-panel] [data-design-layer-id="${node}"]`);
  const press = async (...keys) => { await viewport.focus(); for (const key of keys) await page.keyboard.press(key); };
  const copy = async () => {
    const read = () => page.evaluate(() => navigator.clipboard.readText());
    const before = await read();
    await press("ControlOrMeta+c");
    await expect.poll(read).not.toBe(before);
  };
  const pasted = (frame) => frame.locator('[data-oid^="copy-"]');
  const color = (node) => getComputedStyle(node).color;
  const refused = page.getByText("The copied source changed", { exact: false });

  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  let frame = await load(page, "home-copy", fixture);
  await copy();
  await editLayer(page, row("home-action"));
  await press("ArrowRight", "ArrowRight");
  await settled(page);
  await press("ControlOrMeta+v");
  await expect(pasted(frame)).toHaveCount(1);
  await settled(page);
  const text = await frame.locator('[data-oid="home-copy"]').innerText();
  expect(await pasted(frame).innerText()).toBe(text);
  await press("ControlOrMeta+v");
  await expect(pasted(frame)).toHaveCount(2);
  await settled(page);
  await press("ControlOrMeta+z");
  await expect(pasted(frame)).toHaveCount(1);
  await settled(page);
  check("a copied layer can be pasted after another layer changed, and again", true);

  // Two quick ones: neither is lost, and a container goes beside its copy, not into it.
  frame = await load(page, "home-hero", "layoutGestures");
  await copy();
  await press("ControlOrMeta+v", "ControlOrMeta+v");
  await expect(frame.locator('[data-oid="home-main"] > [data-oid^="copy-"]:has([data-oid$="home-heading"])')).toHaveCount(2, { timeout: 15_000 });
  await settled(page);
  check("two quick pastes make two copies beside each other", true);

  frame = await load(page, "home-copy", fixture);
  const before = await frame.locator('[data-oid="home-copy"]').evaluate(color);
  await copy();
  await press("Backspace");
  await expect(frame.locator('[data-oid="home-copy"]')).toHaveCount(0);
  await settled(page);
  await press("ControlOrMeta+v");
  await expect(pasted(frame)).toHaveCount(1);
  await settled(page);
  expect(await pasted(frame).innerText()).toBe(text);
  expect(await pasted(frame).evaluate(color)).toBe(before);
  check("a copied layer can be pasted after it was deleted", true);

  // The save of the change before the copy is still under way.
  frame = await load(page, "home-copy", fixture);
  await hold(page);
  await press("ArrowRight");
  await copy();
  await release(page);
  await settled(page);
  await press("ControlOrMeta+v");
  await expect(pasted(frame)).toHaveCount(1);
  await settled(page);
  check("a layer copied while its change is saved can be pasted", true);

  frame = await load(page, "home-copy", fixture);
  await editLayer(page, page.locator('[data-design-frame-row="home.html"]'));
  await copy();
  await editLayer(page, row("home-copy"));
  await press("Backspace");
  await expect(frame.locator('[data-oid="home-copy"]')).toHaveCount(0);
  await settled(page);
  await editLayer(page, page.locator('[data-design-frame-row="home.html"]'));
  await press("ControlOrMeta+v");
  const copied = page.locator('[data-design-frame^="copy-"]').first();
  await expect(copied).toBeAttached();
  await expect(copied.frameLocator("iframe").first().locator('[data-oid="home-copy"]')).toHaveCount(1);
  await settled(page);
  check("a copied frame is pasted as it was when it was copied", true);

  // Duplicate the new copy and paste the original snapshot twice before
  // that duplicate is saved. All three have the same base title.
  await expect.poll(() => page.evaluate(id => window.__zerosHarnessDesignSurface.ui.getState()
    .byWorkspace[id].selectedFrame, workspaceId)).toBe("copy-1.html");
  await page.evaluate(() => window.__zerosHarnessDesignSurface.measurement.hold("design.frame.duplicate"));
  await press("ControlOrMeta+d");
  await page.waitForFunction(() => window.__zerosHarnessDesignSurface.measurement.requests
    .some(request => request.op === "design.frame.duplicate" && request.released === null));
  await page.evaluate(id => window.__zerosHarnessDesignSurface.ui.getState()
    .setSelection(id, "home.html", null, undefined, { frameSelected: true }), workspaceId);
  await press("ControlOrMeta+v", "ControlOrMeta+v");
  await page.evaluate(() => window.__zerosHarnessDesignSurface.measurement.release("design.frame.duplicate"));
  await expect.poll(() => page.evaluate(() => window.__zerosHarnessDesignSurface.measurement.snapshot().frames
    .filter(frame => frame.file.startsWith("copy-")).map(frame => frame.title))).toEqual([
    "Launch home copy", "Launch home copy 2", "Launch home copy 3", "Launch home copy 4",
  ]);
  check("two quick pastes count each other and a related copy still saving", true);
  await expect(refused).toHaveCount(0);
}
