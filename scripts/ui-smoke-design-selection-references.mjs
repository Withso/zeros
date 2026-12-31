import { expect } from "@playwright/test";
import { closeLayersCard, openLayersDrawer, showPropertiesTab } from "./ui-smoke-design-helpers.mjs";

export async function runDesignSelectionReferencesSmoke({ page, check }) {
  const previousViewport = page.viewportSize();
  const previousStorage = await page.evaluate(() =>
    Object.entries(localStorage),
  );
  try {
    await page.setViewportSize({ width: 1600, height: 1000 });
    await page.goto(
      `${new URL(page.url()).origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html?selectionReferences`,
      { waitUntil: "networkidle" },
    );
    await openLayersDrawer(page);
    await page
      .locator(
        '[data-design-frame="home.html"] iframe[data-design-document-ready]',
      )
      .waitFor();
    const pill = page.locator("[data-composer-design-pill]");
    const row = file => page.locator(`[data-design-frame-row="${file}"]`);
    const layer = id => page.locator(`[data-design-layer-id="${id}"]`);
    await row("home.html").click();
    await expect(pill).toContainText("Launch home");
    await page.getByRole("button", { name: "Attach notes", exact: true }).click();
    await layer("home-hero").click();
    await expect(page.locator('[data-design-element-overlay="home-hero"]')).toHaveCount(1);
    await layer("home-heading").click({ modifiers: ["Shift"] });
    await row("pricing.html").click({ modifiers: ["Shift"] });
    await expect(pill).toContainText("3 selected");
    await expect(layer("home-hero")).toHaveAttribute("aria-selected", "true");
    await expect(layer("home-heading")).toHaveAttribute("aria-selected", "true");
    await expect(row("pricing.html")).toHaveAttribute("aria-selected", "true");
    await page.evaluate(async () => {
      const { receiveDesignAgentDraft } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-agent-drafts.ts");
      const harness = window.__zerosHarnessAgentDrafts;
      receiveDesignAgentDraft(harness.workspaceId, {
        id: "selection-draft-overlay", chatId: "selection-reference-smoke", directory: harness.directory,
        file: "home.html", operation: "write", phase: "writing", revision: 1,
        preview: { srcDoc: "<!doctype html><html><body>Draft preview</body></html>", width: 1440, height: 900, title: "Draft preview" },
      });
    });
    try {
      const homeFrame = page.locator('[data-design-frame="home.html"]');
      await expect(homeFrame.locator('[data-design-agent-draft="selection-draft-overlay"] iframe[data-design-agent-draft-buffer="shown"]')).toHaveCount(1);
      await expect(homeFrame.locator("[data-design-secondary-selection]")).toHaveCount(2);
      expect(await homeFrame.evaluate(frame => {
        const draft = frame.querySelector("[data-design-agent-draft]");
        const outline = frame.querySelector("[data-design-secondary-selection]");
        return Boolean(draft && outline && (draft.compareDocumentPosition(outline) & Node.DOCUMENT_POSITION_FOLLOWING));
      })).toBe(true);
      await expect(pill).toContainText("3 selected");
      await page.screenshot({ path: ".context/design-selection-agent-draft-overlay.png" });
      check("an agent draft overlay and cross-frame secondary selection outlines coexist without changing canonical references", true);
    } finally {
      await page.evaluate(async () => {
        const { retireDesignAgentDraft } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-agent-drafts.ts");
        retireDesignAgentDraft(window.__zerosHarnessAgentDrafts.workspaceId, "selection-draft-overlay");
      });
    }
    await page.getByRole("button", { name: "Send selection", exact: true }).click();
    const submitted = JSON.parse(await page.getByLabel("Submitted canvas references").textContent());
    expect(submitted.map(target => [target.frame, target.nodeId ?? null])).toEqual([
      ["pricing.html", null], ["home.html", "home-heading"], ["home.html", "home-hero"],
    ]);
    await expect(pill).toContainText("3 selected");
    await expect(page.locator("[data-attachment-pill]")).toHaveCount(1);
    await page.getByRole("button", { name: "Clear composer", exact: true }).click();
    await expect(pill).toContainText("3 selected");
    await row("home.html").click();
    await expect(pill).toContainText("Launch home");
    check("send freezes every selected frame and layer while unrelated attachments and canvas selection stay intact", true);

    await closeLayersCard(page);
    await page.evaluate(async () => {
      const { useDesignWorkspaceUiStore } =
        await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-ui.ts");
      const store = useDesignWorkspaceUiStore.getState();
      store.setPanels("ws_design_harness", { propertiesOpen: false });
      store.setViewport("ws_design_harness", {
        zoom: 0.25,
        panX: 64,
        panY: 96,
      });
    });
    const home = await page
      .locator('[data-design-frame="home.html"]')
      .boundingBox();
    const pricing = await page
      .locator('[data-design-frame="pricing.html"]')
      .boundingBox();
    await page.mouse.move(home.x - 12, home.y + home.height + 20);
    await page.mouse.down();
    await page.mouse.move(pricing.x + pricing.width + 12, pricing.y - 12, {
      steps: 12,
    });
    await page.mouse.up();
    await expect(pill).toContainText("2 selected");
    check(
      "a real outer marquee selects every intersecting scene frame instead of only one",
      true,
    );
    await page.mouse.move(1550, 980);
    await page.screenshot({
      path: ".context/design-selection-references-dark.png",
    });
    await page.evaluate(() => {
      document.documentElement.classList.remove("dark");
      document.documentElement.classList.add("light");
      document.documentElement.dataset.theme = "light";
    });
    await page.screenshot({
      path: ".context/design-selection-references-light.png",
    });
    await runDesignSelectedFrameDeletionSmoke({ page, check });
    await runDesignSelectionLimitSmoke({ page, check });
    await runDesignRuntimeCompletenessSmoke({ page, check });
  } finally {
    if (previousViewport) await page.setViewportSize(previousViewport);
    await page.evaluate((entries) => {
      window.dispatchEvent(new Event("beforeunload"));
      localStorage.clear();
      for (const [key, value] of entries) localStorage.setItem(key, value);
    }, previousStorage);
  }
  expect(await page.evaluate(() => Object.entries(localStorage))).toEqual(previousStorage);
  expect(page.viewportSize()).toEqual(previousViewport);
  check("selection reference fixtures drain pending persistence and restore the caller's storage and viewport", true);
}

export async function runDesignSelectedFrameDeletionSmoke({ page, check }) {
  for (const scoped of [false, true]) {
    // The continuity fixture releases source preparation normally; the raw
    // lazy fixture deliberately holds it until its loading test releases it.
    await page.goto(`${new URL(page.url()).origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html?selectionReferences${scoped ? "&scopedMutations&measureContinuity&engineDelayMs=0" : ""}`, { waitUntil: "networkidle" });
    await page.evaluate(async () => {
      const { useDesignWorkspaceUiStore } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-ui.ts");
      useDesignWorkspaceUiStore.getState().setPanels("ws_design_harness", { propertiesOpen: true, layersDrawerOpen: true });
    });
    await openLayersDrawer(page);
    await page.locator('[data-design-frame-row="home.html"]').click();
    const pricing = page.locator('[data-design-frame-row="pricing.html"]');
    await pricing.click({ modifiers: ["Shift"] });
    await expect(page.locator("[data-composer-design-pill]")).toContainText("2 selected");
    if (!scoped) {
      // Create component makes one component: two frames get no offer.
      await showPropertiesTab(page);
      check("two selected frames offer no Create component",
        (await page.locator("[data-design-create-component]").count()) === 0 &&
          (await page.getByRole("complementary", { name: "Properties" }).locator('[data-design-inspector-header][data-design-selection-type="Frames"]').isVisible()));
      await openLayersDrawer(page);
    }
    // Delete now removes the entire selection. Hold the second engine call
    // to check the surviving reference between the two saved deletions.
    await page.evaluate(async () => {
      const { designWorkspaceView, useDesignWorkspaceUiStore } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-ui.ts");
      const stop = useDesignWorkspaceUiStore.subscribe(() => {
        if (designWorkspaceView("ws_design_harness").selectedTargets.length !== 1) return;
        stop();
        window.__zerosHarnessDesignSurface.measurement.hold("design.frame.delete");
      });
    });
    await pricing.press("Delete");
    const frames = page.locator('[data-design-frame="home.html"], [data-design-frame="pricing.html"]');
    try {
      await expect(frames).toHaveCount(1);
      const remaining = await frames.getAttribute("data-design-frame");
      await expect(page.locator("[data-composer-design-pill]")).toContainText(remaining === "home.html" ? "Launch home" : "Pricing");
      expect(await page.evaluate(async () => {
        const { designWorkspaceView } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-ui.ts");
        const { selectedTargets, selectedFrame, frameSelected } = designWorkspaceView("ws_design_harness");
        return { selectedTargets, selectedFrame, frameSelected };
      })).toEqual({ selectedTargets: [{ frame: remaining }], selectedFrame: remaining, frameSelected: true });
    } finally {
      await page.evaluate(() => window.__zerosHarnessDesignSurface.measurement.release("design.frame.delete"));
    }
    await expect(frames).toHaveCount(0);
    await expect(page.locator("[data-composer-design-pill]")).toHaveCount(0);
    check(`actual frame deletion preserves the surviving canonical reference and inspector selection (${scoped ? "scoped" : "aggregate"} snapshot)`, true);
  }
}

export async function runDesignSelectionLimitSmoke({ page, check }) {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto(`${new URL(page.url()).origin}/apps/desktop/src/renderer/harnesses/harness-design-workspace.html?selectionReferences`, { waitUntil: "networkidle" });
  await page.evaluate(async () => {
    const cache = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-cache.ts");
    const { useDesignWorkspaceUiStore } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-ui.ts");
    const { DESIGN_RUNTIME_SOURCE } = await import("/packages/protocol/src/design-runtime.ts");
    const frames = Array.from({ length: 40 }, (_, index) => ({ file: `probe-${String(index).padStart(2, "0")}.html`, title: `Probe ${index}`, width: 130, height: 100, x: index % 8 * 150, y: Math.floor(index / 8) * 120, z: index, nodeCount: 1, modifiedAt: 1, sourceVersion: "c".repeat(24) }));
    for (const frame of frames) {
      const source = `<html><body style="margin:0"><main data-oid="node-${frame.z}" style="height:100px;background:white">Frame ${frame.z}</main></body></html>`;
      const srcDoc = source.replace("</body>", `<script>window.__zerosDesignSourceVersion=${JSON.stringify(frame.sourceVersion)};${DESIGN_RUNTIME_SOURCE}</script></body>`);
      cache.designFrameDocumentCache.setData(cache.designFrameDocumentKey("ws_design_harness", frame.file, frame.sourceVersion), { ...frame, source, srcDoc, tree: [] });
    }
    window.__zerosHarnessUseFrames(frames);
    const store = useDesignWorkspaceUiStore.getState();
    store.setSelectedTargets("ws_design_harness", []);
    store.setPanels("ws_design_harness", { propertiesOpen: false, layersDrawerOpen: false });
    store.setViewport("ws_design_harness", { zoom: 0.7, panX: 100, panY: 130 });
  });
  const first = await page.locator('[data-design-frame="probe-00.html"]').boundingBox();
  const last = await page.locator('[data-design-frame="probe-39.html"]').boundingBox();
  await page.mouse.move(first.x - 12, first.y - 12);
  await page.mouse.down();
  await page.mouse.move(last.x + last.width + 12, last.y + last.height + 12, { steps: 12 });
  await page.mouse.up();
  const pill = page.locator("[data-composer-design-pill]");
  await expect(pill).toContainText("32 selected");
  await expect(page.getByText("Selection limited to 32 targets", { exact: true })).toBeVisible();
  const outlined = await page.locator("[data-design-frame].zd-design-selection-outline").evaluateAll(nodes => nodes.map(node => node.dataset.designFrame));
  await page.getByRole("button", { name: "Send selection", exact: true }).click();
  const submitted = JSON.parse(await page.getByLabel("Submitted canvas references").textContent());
  expect(submitted.map(target => target.frame)).toEqual(outlined);
  expect(submitted).toHaveLength(32);
  await page.evaluate(async () => {
    const { designWorkspaceSnapshotCache } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-cache.ts");
    const { selectDesignFrame } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-selection.ts");
    const frame = designWorkspaceSnapshotCache.peekSnapshot("ws_design_harness").data.frames.find(frame => frame.file === "probe-39.html");
    await selectDesignFrame("ws_design_harness", frame, { selected: true });
  });
  await page.locator('[data-design-frame="probe-39.html"] iframe[data-design-document-ready]').waitFor();
  const ownerBounds = await page.locator('[data-design-frame="probe-39.html"]').boundingBox();
  // The owner is selected, so a plain drag on its body would move it; Command keeps the marquee.
  await page.keyboard.down("Meta");
  await page.mouse.move(ownerBounds.x + ownerBounds.width * 0.72, ownerBounds.y + ownerBounds.height * 0.72);
  await page.mouse.down();
  await page.mouse.move(first.x - 10, first.y - 10, { steps: 12 });
  await page.mouse.up();
  await page.keyboard.up("Meta");
  await expect.poll(async () => page.evaluate(async () => (await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-ui.ts")).designWorkspaceView("ws_design_harness").selectedTargets.length)).toBe(32);
    await expect(pill).toContainText("32 selected");
  const targets = await page.evaluate(async () => (await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-ui.ts")).designWorkspaceView("ws_design_harness").selectedTargets);
  expect(targets[0]).toEqual({ frame: "probe-39.html", nodeId: "node-39" });
  await expect(page.locator('[data-design-frame="probe-39.html"] [data-design-element-overlay="node-39"]')).toHaveCount(1);
  const selectedFrames = await page.locator("[data-design-frame].zd-design-selection-outline").evaluateAll(nodes => nodes.map(node => node.dataset.designFrame));
  expect(selectedFrames).toEqual(targets.filter(target => !target.nodeId).map(target => target.frame));
  await page.getByRole("button", { name: "Send selection", exact: true }).click();
  expect(JSON.parse(await page.getByLabel("Submitted canvas references").textContent()).map(({ frame, nodeId }) => ({ frame, ...(nodeId ? { nodeId } : {}) }))).toEqual(targets);
  check("bounded outer and inner marquees disclose overflow, preserve a late gesture owner, and submit exactly their highlighted membership", true);
}

export async function runDesignRuntimeCompletenessSmoke({ page, check }) {
  const result = await page.evaluate(async () => {
    const { DESIGN_RUNTIME_SOURCE, DESIGN_RUNTIME_TREE_DEPTH_LIMIT } = await import("/packages/protocol/src/design-runtime.ts");
    const { connectDesignFrameRuntime } = await import("/apps/desktop/src/renderer/platform/bridge/design-frame-runtime.ts");
    const { reconcileDesignRuntimeSnapshot } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-selection.ts");
    const { useDesignWorkspaceUiStore, designWorkspaceView } = await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-ui.ts");
    const workspaceId = "selection-completeness-smoke";
    const frame = { file: "deep.html", title: "Deep", width: 400, height: 400, x: 0, y: 0, z: 0, nodeCount: 180, modifiedAt: 1, sourceVersion: "d".repeat(24) };
    const warnings = Array.from({ length: 130 }, (_, index) => `<p data-oid="warning-${index}" style="padding:1px">${index}</p>`).join("");
    // Deeper than the emitted Layers bound, so the full bounded tree crosses
    // the real sandboxed channel and the deepest node stays out of it.
    const levels = DESIGN_RUNTIME_TREE_DEPTH_LIMIT + 8;
    const target = `deep-${levels - 1}`;
    const deep = Array.from({ length: levels }, (_, index) => `<div data-oid="deep-${index}">`).join("") + "Target" + "</div>".repeat(levels);
    const iframe = document.createElement("iframe");
    iframe.sandbox = "allow-scripts";
    iframe.style.cssText = "width:400px;height:400px";
    iframe.srcdoc = `<html><body>${warnings}${deep}<script>window.__zerosDesignSourceVersion=${JSON.stringify(frame.sourceVersion)};${DESIGN_RUNTIME_SOURCE}</script></body></html>`;
    const loaded = new Promise(resolve => { iframe.onload = resolve; });
    document.body.append(iframe);
    await loaded;
    let ready;
    const didReady = new Promise(resolve => { ready = resolve; });
    const runtime = connectDesignFrameRuntime(workspaceId, frame.file, frame.sourceVersion, iframe, { isActive: () => true, onReady: () => ready() });
    try {
      await didReady;
      const snapshot = await runtime.getSnapshot();
      const actual = await runtime.getNodeDetails(target);
      const has = nodes => nodes.some(node => node.oid === target || has(node.children));
      const store = useDesignWorkspaceUiStore.getState();
      store.bindDirectory(workspaceId, "directory");
      store.setSelectedTargets(workspaceId, [{ frame: frame.file, nodeId: target }]);
      reconcileDesignRuntimeSnapshot({ workspaceId, folder: "/synthetic", frame, snapshot });
      return { warningCount: snapshot.warnings.length, truncationWarning: snapshot.warnings.some(warning => warning.ruleId === "layer-tree-limit"), inTree: has(snapshot.tree), target, actual: actual.oid, selectedTargets: designWorkspaceView(workspaceId).selectedTargets };
    } finally {
      runtime.destroy();
      iframe.remove();
    }
  });
  expect(result.target).toMatch(/^deep-\d+$/);
  expect(result).toEqual({ warningCount: 128, truncationWarning: true, inTree: false, target: result.target, actual: result.target, selectedTargets: [{ frame: "deep.html", nodeId: result.target }] });
  check("the real opaque runtime retains its truncation warning under audit saturation and the reconciler preserves a live deep node", true);
}
