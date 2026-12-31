import { expect } from "@playwright/test";

// The picture canvas still edits declarations in DesignComputedCssEditor.
// The document inspector opens Files instead. Mount the real editor separately
// with a real document, preview and edit lane, without changing the inspector.
export async function withDeclarationEditor(page, nodeId, exercise) {
  await page.evaluate(async (nodeId) => {
    const { React, createRoot } = window.__zerosDesignHarnessRuntime;
    const { DesignComputedCssEditor } =
      await import("/apps/desktop/src/renderer/features/design-workspace/design-computed-css-editor.tsx");
    const { useDesignStyleOriginLabel } =
      await import("/apps/desktop/src/renderer/features/design-workspace/design-style-provenance.ts");
    const { designFrameRuntime } =
      await import("/apps/desktop/src/renderer/platform/bridge/design-frame-runtime.ts");
    const { updateDesignNodeStylesCached, designWorkspaceSnapshotCache } =
      await import("/apps/desktop/src/renderer/features/design-workspace/state/design-workspace-cache.ts");
    const workspace = "ws_design_harness";
    const runtime = designFrameRuntime(workspace, "home.html");
    const details = await runtime.getNodeDetails(nodeId);
    const host = document.createElement("div");
    host.style.cssText = "position:fixed;inset:10%;display:flex;z-index:1000";
    document.body.append(host);
    const root = createRoot(host);
    const previews = [];
    function Editor() {
      return React.createElement(DesignComputedCssEditor, {
        active: true, details, originLabel: useDesignStyleOriginLabel(workspace),
        onPreviewStyles: async (styles) => {
          const preview = await runtime.previewStyles(nodeId, styles);
          previews.push(preview.styles.justifyContent);
        },
        onCancelStylePreview: () => runtime.clearPreviewStyles(nodeId),
        onCommitStyles: async (styles) => {
          const home = designWorkspaceSnapshotCache.peekSnapshot(workspace).data.frames
            .find(({ file }) => file === "home.html");
          await updateDesignNodeStylesCached(workspace, {
            frame: home.file, sourceVersion: home.sourceVersion, nodeId, styles,
          });
        },
      });
    }
    window.__declarations = {
      previews,
      close() { root.unmount(); host.remove(); delete window.__declarations; },
    };
    root.render(React.createElement(Editor));
  }, nodeId);
  try {
    const editor = page.getByLabel("Computed CSS declarations");
    await expect(editor).toBeVisible();
    await exercise(editor);
  } finally {
    await page.evaluate(() => window.__declarations.close());
  }
}

export async function checkDeclarationEditor({ page, check, waitFor, homeRuntime }) {
  await withDeclarationEditor(page, "home-heading", async (computedCssEditor) => {
    const lines = await computedCssEditor.locator(".cm-line").allTextContents();
    const originalComputedCss = lines.join("\n");
    check("CSS declarations are one per line, without an Apply step",
      lines.length > 0 && lines.every((line) => !line.includes("\n")) &&
      (await page.getByText("Apply CSS", { exact: true }).count()) === 0);
    const cssStyleOperationStart = await page.evaluate(
      () => window.__zerosHarnessDesignShortcutOperations?.length ?? 0,
    );
    await computedCssEditor.click();
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await page.keyboard.type("justi");
    await page.keyboard.press("Control+Space");
    const cssPropertyCompletion = page
      .locator(".cm-tooltip-autocomplete .cm-completionLabel")
      .filter({ hasText: /^justify-content$/ });
    await waitFor(
      () => cssPropertyCompletion.isVisible().catch(() => false),
      "design-css-property-completion",
    );
    const propertySuggestionVisible = await cssPropertyCompletion.isVisible();
    if (propertySuggestionVisible) await cssPropertyCompletion.click();
    await page.keyboard.type("c");
    await page.keyboard.press("Control+Space");
    const centerValueCompletion = page
      .locator(".cm-tooltip-autocomplete .cm-completionLabel")
      .filter({ hasText: /^center$/ });
    const spacedValueCompletion = page
      .locator(".cm-tooltip-autocomplete .cm-completionLabel")
      .filter({ hasText: /^space-between$/ });
    await waitFor(
      () => centerValueCompletion.isVisible().catch(() => false),
      "design-css-value-completion",
    );
    const centerSuggestionVisible = await centerValueCompletion.isVisible();
    const spacedSuggestionVisible = await spacedValueCompletion.isVisible();
    check(
      "CSS editor recommends both properties and property-aware values",
      propertySuggestionVisible &&
        centerSuggestionVisible &&
        spacedSuggestionVisible,
      JSON.stringify({
        propertySuggestionVisible,
        centerSuggestionVisible,
        spacedSuggestionVisible,
      }),
    );
    if (centerSuggestionVisible) await centerValueCompletion.click();
    await page.keyboard.type(";");
    const cssEditCommitted = await waitFor(async () => {
      const operations = await page.evaluate(
        () => window.__zerosHarnessDesignShortcutOperations ?? [],
      );
      const justifyContent = await homeRuntime
        .locator('[data-oid="home-heading"]')
        .evaluate((heading) => getComputedStyle(heading).justifyContent)
        .catch(() => null);
      return (
        operations.length >= cssStyleOperationStart + 2 &&
        operations.at(-2) === "style:start" &&
        operations.at(-1) === "style:end" &&
        justifyContent === "center"
      );
    }, "design-css-autosave");
    check(
      "valid CSS previews and persists without a save or add action",
      cssEditCommitted,
    );
    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.insertText(originalComputedCss);
    const cssEditRestored = await waitFor(async () => {
      const operations = await page.evaluate(
        () => window.__zerosHarnessDesignShortcutOperations ?? [],
      );
      const justifyContent = await homeRuntime
        .locator('[data-oid="home-heading"]')
        .evaluate((heading) => getComputedStyle(heading).justifyContent)
        .catch(() => null);
      return (
        operations.length >= cssStyleOperationStart + 4 &&
        operations.at(-2) === "style:start" &&
        operations.at(-1) === "style:end" &&
        justifyContent !== "center"
      );
    }, "design-css-autosave-restore");
    check("removing a CSS line also persists automatically", cssEditRestored);
    await expect.poll(() => page.evaluate(() => window.__declarations.previews)).toContain("center");
  });
}
