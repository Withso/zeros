import { readDesignWorkspaceSource } from "./workspace-source";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

const source = readDesignWorkspaceSource();
const themeSource = readFileSync(
  resolve(
    process.cwd(),
    "apps/desktop/src/renderer/features/design-workspace/design-theme-editor.tsx",
  ),
  "utf8",
);
const uiSource = readFileSync(
  resolve(
    process.cwd(),
    "apps/desktop/src/renderer/features/design-workspace/design-workspace-ui.css",
  ),
  "utf8",
);
const semanticTokensSource = readFileSync(
  resolve(process.cwd(), "styles/semantic-tokens.css"),
  "utf8",
);
const layersSource = readFileSync(
  resolve(
    process.cwd(),
    "apps/desktop/src/renderer/features/design-workspace/design-workspace-sidebar-panels.tsx",
  ),
  "utf8",
);
const layerRowsSource = readFileSync(
  resolve(
    process.cwd(),
    "apps/desktop/src/renderer/features/design-workspace/design-layer-panel-rows.ts",
  ),
  "utf8",
);
const disclosureSource = readFileSync(
  resolve(
    process.cwd(),
    "apps/desktop/src/renderer/features/design-workspace/state/design-layer-disclosure.ts",
  ),
  "utf8",
);
const selectionSource = readFileSync(
  resolve(
    process.cwd(),
    "apps/desktop/src/renderer/features/design-workspace/state/design-selection.ts",
  ),
  "utf8",
);
const styleEditorSource = readFileSync(
  resolve(
    process.cwd(),
    "apps/desktop/src/renderer/features/design-workspace/design-style-editor.tsx",
  ),
  "utf8",
);
const readSection = (file: string) =>
  readFileSync(
    resolve(
      process.cwd(),
      `apps/desktop/src/renderer/features/design-workspace/${file}`,
    ),
    "utf8",
  );
const inspectorKitSource = readSection("design-inspector-kit.tsx");
const typographySource = readSection("design-typography-editor.tsx");
const effectSource = readSection("design-effect-editor.tsx");
const strokeSource = readSection("design-stroke-editor.tsx");
const motionTimelineSource = readFileSync(
  resolve(
    process.cwd(),
    "apps/desktop/src/renderer/features/design-workspace/design-motion-timeline.tsx",
  ),
  "utf8",
);
const runtimeIframeSource = readFileSync(
  resolve(
    process.cwd(),
    "apps/desktop/src/renderer/features/design-workspace/design-frame-runtime-iframe.tsx",
  ),
  "utf8",
);
const appShellSource = readFileSync(
  resolve(process.cwd(), "apps/desktop/src/renderer/app-shell.tsx"),
  "utf8",
);
const DESIGN_BLUE = `#${"4489FF"}`;
const DESIGN_GAP_PINK = `#${"F531B3"}`;
const DESIGN_WHITE = `#${"FFFFFF"}`;

describe("design workspace interaction wiring", () => {
  it("paints a new selection's outline before the Style panel re-renders", () => {
    const workspace = readSection("design-workspace.tsx");
    // Only a selection change waits, for one painted frame; a drag's live
    // readback of the same selection does not, and continuous updates cannot
    // starve it the way a deferred render can.
    expect(workspace).toContain("const inspectorSelection = inspectorSelectionPresented ? liveInspectorSelection : heldInspectorSelection.current.selection;");
    // Another owner's selection is never held, and the held panel cannot
    // write to the layer the user just left.
    expect(workspace).toContain("const ownerChanged = heldInspectorSelection.current.owner !== inspectorOwnerKey;");
    // A first page or directory binding (the first frame) is not a switch.
    expect(workspace).toContain("const inspectorOwnerKey = `${workspaceId ?? \"\"}\\u0000${folder ?? \"\"}\\u0000${ownerRevision}`;");
    expect(workspace).toContain("presentedInspectorSelectionKey === inspectorSelectionKey || ownerChanged;");
    // A ref read at edit time: the hold itself re-renders no panel, which
    // would show a new frame before its details read back.
    expect(workspace).toContain("inspectorSettlingRef.current = !inspectorSelectionPresented;");
    expect(workspace).toContain("selectionSettlingRef={inspectorSettlingRef}");
    expect(workspace).toContain('data-design-selection-settling={inspectorSelectionPresented ? undefined : ""}');
    const inspector = readSection("design-inspector.tsx");
    expect(inspector).toContain("get active() { return styleActiveNow && !selectionSettlingRef?.current; },");
    expect(inspector).toContain("get editable() { return styleEditableNow && !selectionSettlingRef?.current; },");
    expect(workspace).toContain("timer = window.setTimeout(() => setPresentedInspectorSelectionKey(inspectorSelectionKey), 0);");
    expect(workspace).not.toContain("useDeferredValue");
    expect(workspace).toContain("details={inspectorSelection.details}");
    expect(workspace).toContain("selectedNodeId={inspectorSelection.selectedNodeId}");
    expect(workspace).not.toContain("details={presentedDetails}");
  });
  it("brings back the node selection of the state an undo or redo returns to", () => {
    const inspector = readSection("design-inspector.tsx");
    // Opened with the request, so the runtime snapshot that follows the
    // engine's reply can restore the selection remembered for its generation.
    expect(inspector).toContain(`beginDesignHistorySelection(workspaceId);
      void applyDesignHistoryCached(workspaceId, frame?.file ?? null, direction)`);
    expect(inspector).toContain("settleDesignHistorySelection(workspaceId, result.historySelection === undefined ? result.historyFrame ?? null : null);");
  });

  it("creates drawn frames and canvas text on whole canvas pixels", () => {
    // The Frame tool's rectangle and the Text tool's point came straight from
    // the zoomed pointer: a new text landed at x = -103.285.
    expect(source).toContain("? designWholeCanvasRect(designCanvasRectFromPoints(start, latest, frameSizeLimit))");
    expect(source).toContain(": { x: Math.round(start.x), y: Math.round(start.y), width: 100, height: 100 };");
    expect(source).toContain("? designWholeCanvasRect(designCanvasRectFromPoints(start, latest))");
    expect(source).toContain(": { x: Math.round(start.x), y: Math.round(start.y), width: undefined, height: undefined };");
  });

  it("keeps the selected frame and engine selection aligned on canvas clicks", () => {
    // An empty-canvas click keeps the frame active for the Layers panel but
    // deselects — activation, not frame selection.
    expect(source).toContain(
      "if (event.target === event.currentTarget) publishSelection(selectedDescription ?? null);",
    );
    expect(source).not.toContain(
      "if (event.target === event.currentTarget) publishSelection(null);",
    );
  });

  it("shares frame selection between body, label, and keyboard navigation", () => {
    // A label click is a user gesture: it also brings the frame's Layers row
    // into view, while the resting activation never scrolls the list.
    expect(source).toContain(
      "publishSelection(frame, { selected: true, reveal: true });",
    );
    expect(source).toContain(
      "publishSelection(selectedDescription ?? null, { selected: view.frameSelected, explicit: false, onError: forgetPassiveSelection });",
    );
    expect(source).toContain(
      "paintedSelectedTargets.some(target => target.frame === frame.file && !target.nodeId)",
    );
    // History may paint the frame it selects first; gestures keep the view.
    expect(source).toContain(
      "const paintedSelectedTargets = historySelection?.selectedTargets ?? view.selectedTargets;",
    );
    // Body hit tests use the same stale-response guard as other selections.
    expect(source).toContain("selectDesignFrameBodyAtLocation({");
    expect(selectionSource).toContain("resolveDesignFrameBodyTarget({");
    expect(source).toContain(
      "designFrameLayerChildren(selectedRuntimeTree, selectedFrameRootId)",
    );
    // Escape steps node → frame → nothing.
    expect(source).toContain(
      'if (event.key === "Escape" && view.frameSelected && selectedDescription)',
    );
  });

  it("draws resting constraint guides and Option-measured target distances", () => {
    // Dashed runs reach only the parent edges the element's own CSS pins it to
    // — Figma's constraint, in the properties HTML actually has.
    expect(source).toContain("function DesignConstraintGuides({");
    expect(source).toContain("designConstraintSides({");
    expect(source).toContain("data-design-parent-guide={guide.side}");
    expect(source).toContain("data-design-parent-guides={nodeId}");
    // They live in frame space beside the rotated overlay, not inside it, so a
    // turned element keeps screen-aligned constraint lines.
    expect(source).toContain("designSelectionBoxBounds(");
    expect(source).toContain("function paintDesignConstraintGuides(");
    expect(source).not.toContain("function DesignParentGuides({");
    expect(source).toContain("const DesignMeasureOverlay = React.memo(");
    expect(source).toContain("designMeasureSpacing(selected.rect, target)");
    expect(source).toContain('data-design-measure-target=""');
    expect(source).toContain("parentGuideRect &&");
    expect(uiSource).toContain(".zd-design-parent-guide");
  });

  it("keeps style previews transient, scalar-keyed, and stable across source commits", () => {
    expect(source).toContain("onCancelPreview");
    expect(source).toContain("clearDesignNodeStylePreviewTransient(input)");
    expect(source).toContain("useDesignLivePreviewValue(");
    expect(source).toContain("finishCommittedPreview");
    expect(source).toContain("paintDesignInspectorPreviewDetails(");
    expect(source).toContain("designStylePropertyAffectsLayout");
    expect(source).toContain(
      'key={`${styleContext.workspaceId}:${styleContext.frame.file}:${styleNodeIds.join(":")}:${property}`}',
    );
    expect(source).not.toContain(
      "previewDesignNodeStyles({ ...input, folder })",
    );
  });

  /** A held pointer gesture is modal: for as long as one runs it owns the
   * keyboard. Escape used to fall through to the canvas selection stack, so a
   * drag jumped the selection to the parent — unmounting the overlay it was
   * painting — and then committed anyway on release. Delete, Cmd+D and the
   * arrow-key resize reached the same held element. */
  it("gives a running gesture the keyboard, and Escape to abort with", () => {
    const guard = source.indexOf("if (gestureCancelRef.current) {");
    expect(guard).toBeGreaterThan(-1);
    // Before the focus gate: a drag is as often started from a Layers
    // selection, which leaves focus outside the canvas viewport entirely.
    expect(guard).toBeLessThan(
      source.indexOf(
        "if (!viewport.contains(document.activeElement) && !panelShortcutFocus) return;",
      ),
    );
    expect(guard).toBeLessThan(
      source.indexOf(
        "const editableTarget = isEditableHotkeyTarget(event.target);",
      ),
    );
    // One owner, not one listener per gesture: the three that had wired their
    // own window keydown are covered by the same guard.
    expect(source).not.toContain('if (keyboardEvent.key !== "Escape") return;');
  });

  it("scopes tool and nudge shortcuts to the visible design surface", () => {
    expect(source).toContain("activeElement === document.body");
    expect(source).toContain("const arrowShortcut =");
    expect(source).toContain("const toolShortcut =");
    expect(source).toContain("!panelControlKeepsArrows");
    expect(layersSource).toContain('event.currentTarget.dataset.designPointerFocus = "";');
    expect(layersSource).toContain("layerRowFocusIsPointerDriven(event.currentTarget)");
    expect(source).toContain("const keyboardSegmentFocus =");
    expect(readFileSync(resolve(process.cwd(), "apps/desktop/src/renderer/features/design-workspace/design-inspector-kit.tsx"), "utf8"))
      .toContain("event.metaKey || event.ctrlKey || event.altKey || event.shiftKey");
    expect(source).toContain("keyboardSegmentFocus && !event.shiftKey");
    expect(source).toContain("!viewport.contains(document.activeElement) && !keyboardTreeFocus");
    expect(source).toContain("const escapeShortcut = event.key === \"Escape\";");
    expect(source).toContain("confirmed.sourceVersion !== queued.sourceVersion");
    expect(source).toContain("if (selectedFrame.sourceVersion !== queued.sourceVersion) return;");
    expect(source).toContain(
      "if (!viewport.contains(document.activeElement) && !panelShortcutFocus) return;",
    );
  });

  it("routes copy, duplicate, and delete through the active semantic selection", () => {
    expect(source).toContain("resolveDesignSelectionShortcut(");
    expect(source).toContain(
      "activeElement.closest(DESIGN_SURFACE_SELECTOR)",
    );
    expect(source).toContain("keyboardCopyRef.current()");
    // Cut deletes only once its source is captured for the paste.
    expect(source).toContain("void keyboardCutRef.current().then(");
    expect(source).toContain("clipboardRef.current = { ...clip, cut: { source: document.source, sourceVersion: document.sourceVersion } };");
    expect(source).toContain("cutSource: clip.cut?.source");
    expect(source).toContain("navigator.clipboard.writeText");
    expect(source).not.toContain('document.execCommand("copy")');
    expect(source).toContain('window.addEventListener("paste", paste)');
    expect(source).toContain("void duplicateSelectedFrame()");
    expect(source).toContain("void duplicateSelectedNode()");
    expect(source).toContain(
      "if (selectedNodeIsTarget) void deleteSelectedNode()",
    );
    // Layers leaves structural shortcuts to the canvas's one selection owner,
    // so multi-selection and frame selection behave identically everywhere.
    expect(layersSource).not.toContain('mutateLayer("duplicate"');
    expect(layersSource).not.toContain('mutateLayer("delete"');
  });

  it("presents authored names while retaining the type-based layer icons", () => {
    expect(layersSource).toContain("designFrameDisplayName(frame)");
    expect(layersSource).toContain("designLayerDisplayName(frame, layer.node, mainTitle)");
    expect(layersSource).toContain("<DesignLayerRowIcon kind={kind} node={layer.node} />");
    expect(layersSource).toContain("designRuntimeLayerLabel(node)");
    expect(layersSource).not.toContain("frame.title}");
    expect(layersSource).not.toContain("layer.node.name.trim()");
    expect(layersSource).not.toContain("${layer.node.tag}");
  });

  /** A trackpad pinch repaints the camera up to 80ms before the store learns
   * the new zoom. Every gesture that divides pointer travel by a zoom has to
   * divide by the painted one, or it tracks the pointer at the wrong rate for
   * the rest of the drag. */
  it("measures every gesture's pointer travel against the painted zoom", () => {
    // No gesture may divide pointer travel, a snap tolerance, or a movement
    // threshold by the store's zoom.
    expect(source).not.toMatch(/\/ view\.zoom;/);
    expect(source).not.toMatch(/< 3 \/ view\.zoom\)/);
    expect(source).not.toMatch(/, 6 \/ view\.zoom\)/);
    // Spacing travel is projected onto the owner's own axis at that zoom.
    expect(source).toContain("zoom: liveDesignZoom(),");
    expect(source).toContain("delta: designLocalAxisDelta({");
  });

  /** A second drag can begin before the first one's commit has been adopted,
   * and the store still holds the pre-commit details until it is. Every gesture
   * that authors a length rebases on the speculative value instead — but only
   * where that value is a length it can add to, since an inspector can leave
   * `50%` or `calc(…)` there and only the computed value resolves it. */
  it("rebases every gesture on the value the commit is still landing", () => {
    expect(source).toContain("function designGesturePixelBase(");
    // Only a length the gesture can add to; otherwise the computed value.
    expect(source).toContain("designPixelLength(computed) ??");
    // The direct reads the three gestures used before, in offsets and in sizes.
    expect(source).not.toContain("pixelOffset(details.styles.left)");
    expect(source).not.toContain("pixelOffset(details.styles.top)");
    expect(source).not.toContain("start.details.styles.width");
    expect(source).not.toContain("start.details.styles.height");
  });

  /** Typing in an inspector field is a draft. A canvas write per keystroke
   * reflowed the document through every intermediate string — including the
   * empty one a backspace leaves behind, which removes the declaration
   * outright. Direct manipulation (the label scrub, sliders, colour drags)
   * stays live; those call preview() from their own handlers. */
  it("keeps a typed inspector value out of the canvas until it is committed", () => {
    expect(source).not.toContain(
      "preview(resolveDraft(next, baselineRef.current))",
    );
    expect(source).toContain("const text = event.target.value;");
    expect(source).toContain("setPresentedDraft(text);");
    // Commit/Escape ordering is exercised with delayed writes in the browser.
    // The scrub drag is direct manipulation and must stay live.
    expect(source).toContain("scrub.latestValue = resolved;");
    expect(source).toContain("preview(resolved);");
  });

  /** Every gesture shares one dispatcher: one flight, newest styles win, and
   * the measurement it answers with describes the element as it stands. That is
   * what stops an overlay from leading the element it describes. */
  it("routes every canvas gesture through one coalesced preview loop", () => {
    expect(source).toContain(
      "createDesignGestureLoop<DesignRuntimeNodeGeometry>",
    );
    expect(source).toContain("previewDesignNodeGeometry({");
    expect(source).toContain("loop.author(");
    expect(source).toContain("loop.stop();");
    // No gesture may keep its own rAF/in-flight bookkeeping any more.
    expect(source).not.toContain("previewInFlight");
    expect(source).not.toContain("previewQueued");
    expect(source).not.toContain("const schedulePreview");
  });

  /** A gesture authors whole pixels. Painting the pointer's fractional
   * rectangle instead left the overlay half a pixel from the element, and
   * rounding an offset and a size independently made the edge the user was
   * holding oscillate a full pixel twice per pixel of travel. */
  it("paints a gesture from the integers it authors", () => {
    expect(source).toContain("designAuthoredResizeAxis({");
    expect(source).toContain("authorsSize: axes.width");
    expect(source).toContain(
      "start.width + horizontal.sizeTravel * box.scaleX",
    );
    expect(source).not.toContain("latestStyles = stylesForRect(snapped.rect)");
  });

  /** Reading the overlay's rect on every pointer event forced a host layout
   * mid-drag; the containment test it fed is a CSS question. */
  it("answers the spacing hover state without a layout read", () => {
    expect(source).toContain('data-design-spacing-hover-zone=""');
    expect(source).not.toContain('"data-design-spacing-hover",');
    expect(uiSource).toContain("[data-design-spacing-hover-zone]:hover");
  });

  /** An imperative label paint must keep the text node React rendered: both
   * `replaceChildren` and `textContent` detach it, after which React's own
   * updates write into a node that is no longer in the document. */
  it("paints canvas labels through the node React owns", () => {
    expect(source).toContain("function paintDesignLabelText(");
    expect(source).toContain("first.nodeValue = text;");
    expect(source).not.toContain("?.replaceChildren(");
  });

  it("keeps the empty motion-definition identity stable while foundation data is cold", () => {
    expect(source).toContain("EMPTY_DESIGN_KEYFRAME_DEFINITIONS");
    expect(source).not.toContain("foundation.keyframes ?? []");
  });

  it("does not reset a motion draft when its own preview refreshes node details", () => {
    expect(motionTimelineSource).toContain("detailsOwner");
    expect(motionTimelineSource).toContain(
      'const detailsOwner = details?.oid ?? ""',
    );
    expect(motionTimelineSource).not.toContain("[definitions, details]");
    expect(source).not.toContain(
      'key={`${selectedFrame?.sourceVersion ?? "none"}',
    );
    expect(source).toContain("key={motionOverlayOwner}");
    expect(source).toContain('snapshot?.directoryId ?? view.directoryId ?? ""');
  });

  it("keeps style generations mounted and live-buffers structural navigation", () => {
    expect(runtimeIframeSource).toContain("documentSourceVersion");
    expect(runtimeIframeSource).toContain(
      'type DesignDocumentBuffer = "displayed" | "incoming"',
    );
    expect(runtimeIframeSource).toContain(
      "designFrameRuntime(current.workspaceId, current.frame.file)",
    );
    expect(runtimeIframeSource).toContain(
      "data-design-document-buffer={buffer}",
    );
    expect(runtimeIframeSource).toContain(
      "setDisplayedSourceVersion(sourceVersion)",
    );
    expect(runtimeIframeSource).toContain("setIncomingSourceVersion(null)");
    expect(runtimeIframeSource).toContain(
      'entry.buffer === "incoming" || incomingSourceVersion === null',
    );
    expect(runtimeIframeSource).not.toContain("pinnedTransitionCover");
    expect(runtimeIframeSource).not.toContain("outgoingSourceVersion");
  });

  it("localizes animation-frame and Layers-hover updates outside the canvas parent", () => {
    expect(source).toContain("publishDesignMotionPlayhead(");
    expect(source).toContain("useDesignMotionPlayhead(owner)");
    expect(source).toContain("DesignLayerHoverOverlay");
    expect(source).not.toContain("const hoveredFrame = useDesignRuntimeStore(");
  });

  it("retains a bounded inert MRU deck for design-workspace switches", () => {
    const deck = readFileSync(resolve(process.cwd(), "apps/desktop/src/renderer/shell/workbench/design-deck.tsx"), "utf8");
    expect(deck).toContain("useRetainedViewKeys(active ? currentKey : null, 2, available)");
    expect(deck).toContain("data-design-retained-workspace");
    expect(deck).toContain("active={visible}");
    expect(deck).toContain('inert: ""');
    expect(deck).toContain('"pointer-events-none invisible opacity-0"');
    expect(appShellSource).toContain("surfaceActive={!isHome && !workbenchCollapsed}");
  });

  it("keeps column collapse in the shared workbench and makes hidden Design inactive", () => {
    const workbench = readFileSync(resolve(process.cwd(), "apps/desktop/src/renderer/shell/workbench/workbench-pane.tsx"), "utf8");
    expect(workbench).toContain('active={surfaceActive && !collapsed && activeWorkbenchTab?.type === "design"}');
    expect(source).not.toContain("WorkbenchToggleButton");
    expect(source).not.toContain("onToggleWorkbench");
  });

  it("keeps inverse-scaled motion-path strokes stable at low canvas zoom", () => {
    expect(source).toContain("strokeWidth: designCanvasScreenPixels(2)");
    expect(source).not.toContain('vectorEffect="non-scaling-stroke"');
  });

  it("paints camera transforms and screen-space chrome from one synchronous zoom", () => {
    expect(source).toContain("function paintDesignCanvasCamera(");
    expect(source).toContain('"--design-canvas-zoom"');
    expect(source).toContain('"--design-canvas-inverse-zoom"');
    expect(source).toContain(
      'world.toggleAttribute("data-design-camera-gesture", gestureActive)',
    );
    expect(source).not.toContain(
      "worldRef.current.style.transform = `translate(",
    );
  });

  it("suppresses layout tooling during camera gestures and uses a projected-width frame name", () => {
    expect(uiSource).toContain(
      "[data-design-camera-gesture] [data-design-inline-spacing-root]",
    );
    expect(source).toContain('data-design-frame-name=""');
    expect(source).toContain('"--design-frame-label-max-width"');
    // The frame's dimensions sit in the size badge below it, never beside
    // the name competing for the label's width.
    expect(source).not.toContain('data-design-frame-size=""');
    expect(source).toContain('data-design-frame-size-badge=""');
  });

  it("keeps stale world-anchored tiles painted until the decoded replacement lands", () => {
    expect(source).toContain("designHighResolutionTileKey(");
    expect(source).toContain("await decodeDesignHighResolutionCapture(");
    expect(source).toContain(
      "mountedHighResolutionCapture?.tileKey === requestedTileKey",
    );
    // Hiding a stale tile flashes the compositor-magnified iframe on every
    // settled zoom step; the previous capture must stay painted instead.
    expect(source).not.toContain("visibleHighResolutionCapture");
    expect(source).not.toContain('? "visible" : "hidden"');
    expect(source).not.toContain("window.setTimeout(capture, 60)");
  });

  it("serializes viewport rasterizations with a latest-wins capture queue", () => {
    expect(source).toContain("captureFlightRef");
    expect(source).toContain("flight.queued = capture");
    expect(source).toContain(
      "if (flight.queued === capture) flight.queued = null;",
    );
  });

  it("keeps inline text paintable by suppressing runtime glyphs only after the editor mounts", () => {
    // Editing must carry its start-of-edit details so the editor mounts in
    // the same commit, and glyph suppression must be requested by the mounted
    // editor — never speculatively before it exists. A slow or failed
    // selection readback then degrades to a brief identical double-paint
    // instead of invisible text.
    expect(source).toContain("initialDetails: details,");
    expect(source).toContain(
      'details ?? (edit.kind === "existing" ? edit.initialDetails : null)',
    );
    expect(source).toContain("const suppressInlineTextGlyphs = useCallback(");
    expect(source).toContain("onMounted={suppressInlineTextGlyphs}");
    expect(source).toContain("onMounted(edit);");
  });

  it("keeps new-text drafts purely typographic without parent box constraints", () => {
    expect(source).toContain("padding: isExisting ? computed.padding : 0");
    expect(source).toContain(
      "borderTopWidth: isExisting ? computed.borderTopWidth : 0",
    );
    expect(source).toContain("const authoredMinHeight = isExisting");
  });

  it("zooms pinch and command-scroll through one shared factor helper", () => {
    expect(source).toContain("designWheelZoomFactor({");
    expect(source).toContain("ctrlKey: event.ctrlKey");
    expect(source).toContain("metaKey: event.metaKey");
    expect(source).not.toContain("-delta * 0.002");
  });

  it("keeps heavy Motion and Theme surfaces outside camera-only reconciliation", () => {
    expect(motionTimelineSource).toContain(
      "export const DesignMotionTimeline = React.memo(",
    );
    expect(themeSource).toContain(
      "export const DesignThemeEditor = React.memo(",
    );
    expect(source).toContain("const changeActiveTheme = useCallback(");
  });

  it("keeps visible selection affordances minimal while every outer edge resizes", () => {
    expect(source).toContain("data-design-resize-edge");
    expect(source).toContain("DESIGN_EDGE_RESIZE_HANDLES");
    // Visible squares are corner-only for every selection; edges keep their
    // invisible resize strips. A selection too small on screen for them keeps
    // its body for moving instead (zoom in to resize).
    expect(source).toContain(
      "const handles = layout.corners ? DESIGN_CORNER_RESIZE_HANDLES : [];",
    );
    expect(source).not.toContain("cornersOnly");
  });

  it("carries no identity-and-actions pill above a selected element", () => {
    // Identity lives in Layers and the inspector; duplicate, delete, and text
    // editing keep their shortcuts and their double-click.
    expect(source).not.toContain("` · ${details.tag}`");
    expect(source).not.toContain("aria-label={`Duplicate ${details.name}`}");
    expect(source).not.toContain("aria-label={`Delete ${details.name}`}");
    expect(source).not.toContain("aria-label={`Edit text in ${details.name}`}");
    expect(source).toContain('selectionShortcut === "copy"');
    expect(source).toContain('selectionShortcut === "delete"');
    expect(source).toContain("void deleteSelectedNode();");
    expect(source).toContain("finishInlineTextTool(frame, details)");
  });

  it("checks a confirmed deletion against its workspace before any branch can delete", () => {
    // A text frame's branch deletes the whole frame; a confirmation from
    // another workspace or an outdated selection must never reach it.
    const body = source.slice(source.indexOf("const deleteSelectedNode = useCallback"));
    const check = body.indexOf("if (confirmed && !boundDeleteConfirmable(confirmed)) return;");
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(body.indexOf('frame?.kind === "text"'));
    // The question itself (closing when inactive or stale) is mounted in design-bound-delete.test.ts.
    expect(source).toContain("const boundDelete = useDesignBoundDelete(workspaceId, active);");
  });

  it("rotates from outside every corner instead of one floating button", () => {
    // No separate rotate button, and no icon import left behind for one.
    expect(source).not.toContain("DesignRotateHandle");
    expect(source).not.toContain("RotateCw");
    expect(source).toContain("data-design-rotate-corner={corner}");
    expect(source).toContain("DESIGN_ROTATION_CORNERS.map(");
    // The zone starts outside the box so the corner resize square keeps its
    // own hit area, and its cursor is aimed by the selection's own rotation —
    // or, for a mirrored selection, by where the corner sits on screen.
    expect(source).toContain("`calc(100% - ${inset})`");
    expect(source).toContain(": rotation + cursorAngle,");
    expect(source).toContain("designRotationCornerCursorAngle({ x, y }, box)");
    // Rotation and its pivot belong to the Select tool only.
    expect(source).toContain(
      'const rotationToolsActive = activeTool === "select";',
    );
    expect(source).toContain("{rotationToolsActive ? (");
  });

  it("turns the selection box with the element it outlines", () => {
    // The overlay is anchored on the pivot, so a predicted rotation repaints
    // nothing but its transform; once the runtime answers, the outline paints
    // what the element became instead of leading its pixels by a frame.
    expect(source).toContain("designSelectionOverlayStyle(overlayFrame)");
    expect(source).toContain(
      "overlay.style.transform = `rotate(${rotation}deg)`",
    );
    expect(source).toContain(
      "overlay.style.transformOrigin = `${overlayFrame.pivotX}px ${overlayFrame.pivotY}px`",
    );
    expect(source).toContain("if (!measuring) paintPredicted(latestRotation);");
    // Hover outlines and the inline text editor turn with their element too.
    expect(source).toContain(
      "designSelectionOverlayFrame(designSelectionBox(details)),",
    );
    expect(source).toContain("transform: `rotate(${turned.rotation}deg)`,");
  });

  it("authors a movable rotation origin as real CSS", () => {
    expect(source).toContain("data-design-origin-handle");
    expect(source).toContain('"transform-origin": `${roundedOriginPercentage(');
    // Moving the pivot of a transformed element must not move the element.
    expect(source).toContain("designOriginTranslationShift({");
    // The reticle keeps a constant screen size and retires on a selection it
    // would cover, which is what zooming out far enough produces.
    expect(source).toContain("const DESIGN_ORIGIN_HANDLE_MINIMUM = 108;");
    expect(source).toContain("DESIGN_ORIGIN_HANDLE_MINIMUM / view.zoom");
    expect(source).toContain('viewBox="0 0 16 16"');
    expect(source).toContain("strokeWidth={1.4}");
    expect(uiSource).toContain(".zd-design-origin-marker");
    // Snap anchors appear only while the pivot is being dragged.
    expect(source).toContain('anchors.style.display = "block"');
  });

  it("holds the released rotation until its commit republishes", () => {
    // Repainting the pre-gesture angle on release snapped the outline upright
    // for a frame while the transient preview kept the element turned.
    expect(source).toContain("settle(latestRotation);");
    // A mirrored overlay is anchored on its corner, so the held angle turns
    // that corner about the pivot rather than only changing its rotation.
    expect(source).toContain(
      "const settle = (rotation: number) => {\n        paintDesignNodeOverlayGeometry(\n          overlay,\n          designRotatedOverlayFrame(overlayFrame, rotation - overlayFrame.rotation),\n        );",
    );
    // A failed save retires the loop first, so a late preview answer cannot
    // turn the restored outline again.
    expect(source).toContain(
      "const restore = () => {\n        loop.stop();\n        settle(overlayFrame.rotation);",
    );
    // The release sample reaches the runtime before the save is adopted.
    expect(source).toContain("cleanup(moved);");
    expect(source).toContain("if (committing) loop.finish();");
  });

  it("keeps rotated direct manipulation on the element's own axes", () => {
    // Resize travel maps into the element's own axes — through the inverse of
    // its whole linear map, so a mirrored axis is not read backwards — and the
    // authored offset cancels the drift CSS growth-plus-pivot introduces.
    expect(source).toContain(
      "designSelectionLocalDelta({ x: screenX, y: screenY }, box)",
    );
    expect(source).toContain("designResizeLayoutOffset({");
    expect(source).toContain("designRotatedResizeOrigin({");
    // A rotated selection cannot snap to peer edges it does not share.
    expect(source).toContain("const snappingDisabled =\n          turned ||");
  });

  it("paints exact gap strips independently from their larger pointer targets", () => {
    // The strip keeps its real size; only a dedicated tick target grows.
    expect(source).toContain("Math.max(gap.width, tickThick)");
    expect(source).toContain('data-design-inline-gap-tick=""');
    expect(source).toContain('data-design-inline-gap-visual=""');
    expect(source).not.toContain(
      'className="zd-design-inline-spacing-highlight pointer-events-none absolute inset-0"',
    );
  });

  it("keeps empty nodes motion-free and gates every preview to Motion mode", () => {
    expect(motionTimelineSource).toContain("keyframes: []");
    expect(motionTimelineSource).toContain("onDeleteMotion");
    expect(motionTimelineSource).toContain(
      "motionOwnerHash(`${ownerKey}\\u0000${details.oid}`)",
    );
    expect(motionTimelineSource).not.toContain(
      "points.filter(\n                  (point) => point.property === selectedPoint.property,\n                ).length <= 2",
    );
    expect(source).toContain("!motionTimelineOpen ||");
    expect(source).toContain("deleteMotion");
    expect(source).toContain('"animation-name": "none"');
    expect(source).toContain('"animation-duration": null');
  });

  it("keeps the theme editor non-modal, draggable, and isolated from canvas wheel input", () => {
    expect(themeSource).toContain("modal={false}");
    expect(themeSource).toContain('data-design-theme-drag-handle=""');
    expect(themeSource).toContain("onWheelCapture={(event) =>");
    expect(themeSource).not.toContain("<DialogContent");
  });

  it("keeps theme modes and variable types directly filterable", () => {
    expect(themeSource).toContain("data-design-theme-type-filter");
    expect(themeSource).toContain("zd-design-theme-mode-active");
    expect(uiSource).toContain(".zd-design-theme-mode-active");
  });

  it("prevents native document selection in editor chrome while preserving editable controls", () => {
    expect(uiSource).toContain("user-select: none");
    expect(uiSource).toContain("user-select: text");
    expect(source).toContain('event.key.toLowerCase() === "a"');
  });

  it("uses dedicated design-workspace colors for selection, padding, and gaps", () => {
    expect(semanticTokensSource).toContain(
      `--design-selection-stroke: ${DESIGN_BLUE}`,
    );
    expect(semanticTokensSource).toContain(
      `--design-padding-stroke: ${DESIGN_BLUE}`,
    );
    expect(semanticTokensSource).toContain(
      `--design-gap-stroke: ${DESIGN_GAP_PINK}`,
    );
    expect(semanticTokensSource).toContain(
      `--design-spacing-line-border: ${DESIGN_WHITE}`,
    );
    expect(semanticTokensSource).toContain("--design-selection-handle-fill:");
    const radiusHandle = /\.zd-design-radius-handle \{([^}]*)\}/.exec(uiSource)?.[1] ?? "";
    // Each dot's hover cursor runs along its corner's diagonal, as its drag does.
    for (const [corner, cursor] of [["top-left", ""], ["top-right", "nesw"], ["bottom-left", "nesw"], ["bottom-right", ""]]) {
      const cornerCursor = [...uiSource.matchAll(/\.zd-design-radius-handle\[data-design-radius-handle([$^]?)="([a-z-]+)"\] \{([^}]*)\}/g)]
        .filter(([, op, value]) => (op === "$" ? corner.endsWith(value!) : op === "^" ? corner.startsWith(value!) : corner === value))
        .map(([, , , body]) => /cursor: ([^;]+);/.exec(body!)?.[1])
        .filter(Boolean)
        .at(-1) ?? /cursor: ([^;]+);/.exec(radiusHandle)?.[1];
      expect(cornerCursor).toBe(`var(--design-radius${cursor ? `-${cursor}` : ""}-cursor, ${cursor || "nwse"}-resize)`);
    }
    expect(source).toContain("const DESIGN_RADIUS_CURSOR = designResizeCursor(45);");
    expect(source).toContain("const DESIGN_RADIUS_NESW_CURSOR = designResizeCursor(135);");
    expect(source).toContain('"--design-radius-cursor": DESIGN_RADIUS_CURSOR');
    expect(source).toContain('"--design-radius-nesw-cursor": DESIGN_RADIUS_NESW_CURSOR');
    expect(radiusHandle).toContain("background: var(--design-selection-handle-fill)");
    expect(radiusHandle).not.toContain("var(--bg1)");
    expect(radiusHandle).toContain("var(--design-radius-inset)");
    expect(radiusHandle).toContain("opacity: 0");
    expect(radiusHandle).toContain("pointer-events: none");
    // A dot that lands in a layout gap still takes the drag, not the gap handle.
    const overlaySource = readFileSync(
      resolve(process.cwd(), "apps/desktop/src/renderer/features/design-workspace/design-layout-tools-overlay.tsx"),
      "utf8",
    );
    const gapZ = Number(/zd-design-inline-gap-handle[^"]*z-\[(\d+)\]/.exec(overlaySource)?.[1]);
    const radiusZToken = /z-index: var\((--z-[a-z]+)\);/.exec(radiusHandle)?.[1];
    const platformSource = readFileSync(resolve(process.cwd(), "styles/global/platform.css"), "utf8");
    const radiusZ = Number(new RegExp(`${radiusZToken}: (\\d+);`).exec(platformSource)?.[1]);
    expect(gapZ).toBeGreaterThan(0);
    expect(radiusZ).toBeGreaterThan(gapZ);
    expect(uiSource).toMatch(/\.zd-design-radius-handle:is\(\[data-near\], \[data-value\], :focus-visible\) \{[^}]*pointer-events: auto/);
    expect(source).toContain("target.dataset.value = String(value)");
    // Cmd/Ctrl-drag from a corner marquees inside the layer instead of grabbing the hidden dot.
    expect(source).toContain("const near = !event.metaKey && !event.ctrlKey && Math.hypot(");
    // Releasing Cmd/Ctrl over a corner shows the dot again without a pointer move.
    expect(source).toMatch(/function DesignRadiusDot[\s\S]*?window\.addEventListener\("keyup", update\)/);
    expect(source).not.toContain("`Radius ${value}`");
    const componentSelection = /\[data-design-frame-component\]\[data-design-frame-root-selected\] \{([^}]*)\}/
      .exec(uiSource)?.[1] ?? "";
    expect(componentSelection).toContain("--design-selection-stroke:");
    expect(componentSelection).not.toContain("--design-selection-handle-fill:");
    expect(uiSource).toContain(".zd-design-selection-outline");
    expect(uiSource).toContain(".zd-design-selection-handle");
    expect(uiSource).toContain("var(--design-padding-stroke)");
    expect(uiSource).toContain("var(--design-gap-stroke)");
    expect(source).toContain("zd-design-selection-outline");
    expect(source).toContain("zd-design-selection-handle");
  });

  it("coordinates semantic selected and hovered states across Layers and canvas", () => {
    expect(layersSource).toContain("zd-design-layer-selected");
    expect(layersSource).toContain("zd-design-layer-hovered");
    // Selecting a container tints every row it owns, Figma-style, and hidden
    // subtrees fade without indent guide lines cluttering the tree.
    expect(layersSource).toContain("zd-design-layer-in-selection");
    expect(layersSource).toContain("zd-design-layer-dimmed");
    expect(layersSource).not.toContain("data-design-layer-guide");
    expect(uiSource).toContain(".zd-design-layer-selected");
    expect(uiSource).toContain(".zd-design-layer-hovered");
    expect(uiSource).toContain(".zd-design-layer-in-selection");
    // Hover and selection are matched per frame, because several frames can be
    // open at once and two documents may author the same node id.
    expect(layersSource).toContain("hoveredFrameFile === frame.file &&");
    expect(layersSource).toContain(
      "const activeFrame = selectedFrame?.file === frame.file;",
    );
  });

  it("keeps the Layers tree quiet, indented, and neutral", () => {
    // A tree this dense reads better without search chrome or a layer tally.
    expect(layersSource).not.toContain("Search layers");
    expect(layersSource).not.toContain("InputGroup");
    expect(layersSource).not.toContain("totalLayerCount");
    // The panel has the code workspace's one 13px type scale for headings,
    // layer names, status messages, and selection metadata.
    expect(layersSource).toContain(
      'className="bg-bg1 flex min-h-0 flex-1 flex-col overflow-hidden text-xs"',
    );
    expect(layersSource).not.toMatch(
      /\btext-(?:xxs|2xxs|3xxs|sm|base|lg|xl)\b|\btext-\[\d+px\]/,
    );
    // Rows indent from the frame row that owns them, one chevron-plus-gap per
    // level, and a row with nothing to disclose reserves the chevron's
    // footprint instead of drawing one.
    expect(layersSource).toContain("Math.min(depth + 1, 16)");
    expect(layersSource).toContain("const DESIGN_LAYER_INDENT = 16;");
    expect(layersSource).toContain("DESIGN_LAYER_DISCLOSURE_SPACER");
    // Disclosure follows the live tree, else the engine's layer count (which
    // excludes a seeded frame root); see designFrameRowDiscloses. A frame
    // revalidating its source answers from its last confirmed generation.
    expect(layersSource).toContain("designLayerPanelRows({ frames, treesByFile, disclosures })");
    expect(layerRowsSource).toContain(
      "const discloses = designFrameRowDiscloses(tree, presented ?? frame);",
    );
    const layerRulesStart = uiSource.indexOf(".zd-design-layer-row {");
    const layerRulesEnd = uiSource.indexOf(".zd-design-theme-mode-active {");
    expect(layerRulesStart).toBeGreaterThan(-1);
    expect(layerRulesEnd).toBeGreaterThan(layerRulesStart);
    const layerRules = uiSource.slice(layerRulesStart, layerRulesEnd);
    // Layer selection is chrome: neutral surfaces only, so the design accent
    // stays unique to the canvas.
    expect(layerRules).toContain("var(--bg2-hover)");
    expect(layerRules).not.toContain("--design-selection");
    // The selected row is the trees' one selection fill.
    expect(layerRules).toMatch(/\.zd-design-layer-selected:hover \{[^}]*background-color: var\(--selected-bg\)/);
    // Selection moves in one commit. A colour transition left the outgoing
    // frame's block fading in place while the incoming one faded in above it.
    expect(layerRules).toContain("transition: none");
    // Hiding a layer fades its label, never the fill it sits inside.
    expect(layerRules).not.toContain("opacity: 0.45");
  });

  it("keeps every frame's disclosure independent of the selection", () => {
    // Expansion is frame-owned state, not panel-local and not tied to which
    // frame is selected: any number of frames can stand open, each staying
    // exactly as the user left it.
    expect(layersSource).toContain("useDesignWorkspaceDisclosure");
    expect(layersSource).toContain("toggleDesignLayerExpanded");
    expect(layersSource).toContain("toggleDesignFrameTreeExpanded");
    expect(layersSource).not.toContain("CollapsedLayerState");
    expect(layersSource).not.toContain("collapsedNodeIds");
    // Only the chevron folds a frame; choosing one merely selects it.
    expect(layersSource).toContain("const toggleFrameTree = (");
    expect(layersSource).not.toContain("chooseFrame(frame);\n      return;");
    expect(disclosureSource).toContain("MAX_EXPANDED_NODE_IDS");
    expect(disclosureSource).toContain("MAX_FRAMES_PER_WORKSPACE");
    // A canvas click publishes the path that makes its row reachable.
    expect(selectionSource).toContain("revealDesignSelectionPath");
    // Collapse all closes the whole workspace, and stays available whenever
    // anything is open anywhere.
    expect(layersSource).toContain("collapseAllDesignLayers(workspaceId)");
    expect(layersSource).toContain("disabled={!hasExpandedLayers}");
    expect(disclosureSource).toContain("collapseWorkspace(workspaceId)");
  });

  it("renders every open frame in one virtualized tree", () => {
    // One row list interleaves frame rows, their layers, and pending frames, so
    // virtualization, keyboard travel, and the roving tab stop keep working
    // across frame boundaries.
    expect(layerRowsSource).toContain("export type DesignPanelRow =");
    expect(layerRowsSource).toContain('kind: "pending"');
    expect(layersSource).toContain('row.kind === "pending"');
    expect(layersSource).toContain("data-design-panel-row={row.key}");
    expect(layersSource).toContain(
      "panelRows.length * DESIGN_LAYER_ROW_HEIGHT",
    );
    expect(layersSource).toContain('aria-label="Design layers"');
    // Rows fill the panel and round only at the run's outer edges, so the fill
    // reads as one container the selection owns.
    expect(layersSource).toContain("designLayerBlockEdges(");
    expect(layersSource).toContain('return "rounded-t-md rounded-b-none"');
    expect(layersSource).toContain('return "rounded-t-none rounded-b-md"');
    expect(layersSource).not.toContain("gap-px");
    // Structural shortcuts are declared by every row but execute through the
    // canvas's one semantic selection owner.
    expect(layersSource).toContain(
      'aria-keyshortcuts="F2 Meta+C Control+C Meta+D Control+D Delete Backspace"',
    );
    expect(layersSource).not.toContain("readFrameFoundation");
    expect(layersSource).toContain(
      "const parentRowIndex = (index: number): number =>",
    );
    // An open frame is a live-runtime demand: its tree is the only thing that
    // can fill those rows, so it must not wait behind the viewport ranking.
    expect(source).toContain("requiredFiles: layersOpenFiles");
  });

  it("warms the editor of the frame the pointer or Layers focus rests on", () => {
    // The likely next selection boots before the click, so selecting it
    // paints Layers and the full inspector instead of a fallback view.
    expect(source).toContain("const intentFile = useDesignFrameIntent(active ? workspaceId : null);");
    expect(source).toContain("...(intentFile && !currentPlayback ? [intentFile] : []),");
    expect(source).toContain("onPointerOver={(event) => {");
    expect(source).toContain(`target?.closest("[data-design-frame-chrome]")`);
    expect(source).toContain("if (!active && workspaceId) clearDesignFrameIntent(workspaceId);");
    // A selected frame is never noted again, so hovering its rows cannot
    // publish and clear intent (and re-render the canvas) on every row.
    expect(layersSource).toContain("if (workspaceId && !selectedTargets?.some((target: DesignSelectionTarget) => target.frame === file))");
    expect(layersSource).toContain("onPointerEnter={() => actions.frameIntent(frame.file)}");
    expect(layersSource).toContain("frameIntent: noteFrameIntent,");
  });

  it("reads the Option measure modifier outside the canvas focus scope", () => {
    // The overlay is a display affordance, so it follows the live modifier
    // instead of a keydown that the sidebar's focus owner would have kept.
    expect(source).toContain("syncMeasureModifier(event.altKey)");
    // ⌘/Ctrl structure follows the same live modifier on every pointer move.
    expect(source).toMatch(
      /onPointerMove=\{\(event\) => \{\s*syncMeasureModifier\(event\.altKey\);\s*syncStructureModifier\(designStructureModifierPressed\(event\)\);/,
    );
    expect(source).toContain('document.addEventListener("visibilitychange"');
    expect(source).not.toContain('if (event.key === "Alt") {');
  });

  it("keeps the layout inspector separate from unrestricted CSS editing", () => {
    expect(styleEditorSource).toContain("DesignAutoLayoutControls");
    expect(styleEditorSource).not.toContain('"margin-top"');
    expect(styleEditorSource).not.toContain('"flex-grow"');
    expect(styleEditorSource).not.toContain('"grid-auto-columns"');
    expect(source).toContain("DesignComputedCssEditor");
  });

  it("groups common style controls while retaining independent and advanced CSS properties", () => {
    expect(styleEditorSource).toContain('title="Layout"');
    expect(styleEditorSource).toContain('title="Appearance"');
    expect(typographySource).toContain('title="Typography"');
    expect(strokeSource).toContain('title="Stroke"');
    // Shadows and blurs are two sections over the same effect properties.
    expect(effectSource).toContain('const title = group === "shadow" ? "Shadow" : "Blur";');
    expect(styleEditorSource).toContain('for (const group of ["shadow", "blur"] as const)');
    // Independent corners stay one toggle away; the long tail of text and
    // transform properties lives in popovers instead of inline disclosures.
    expect(styleEditorSource).toContain('"border-top-left-radius"');
    expect(styleEditorSource).toContain('label="Independent corners"');
    expect(typographySource).toContain('label="Type settings"');
    expect(typographySource).toContain('"overflow-wrap"');
    expect(effectSource).toContain('"perspective-origin"');
    expect(styleEditorSource).not.toContain("showAdvancedAppearance");
    expect(styleEditorSource).not.toContain("showAdvancedTypography");
  });

  it("exposes style keyframe actions only while Motion mode is active", () => {
    // Ordinary inspector fields and compound controls (fill, shadow, and
    // transform) have separate action renderers. Neither may leave an
    // Animate/keyframe button in the hover or keyboard path outside Motion.
    expect(source).toMatch(/motion=\{\s*motionModeActive\s*\?\s*\{/);
    expect(styleEditorSource).toMatch(
      /function MotionPropertyAction[\s\S]*?if \(!timelineOpen\) return null;/,
    );
  });

  it("keeps one Design control geometry for every inspector section", () => {
    // 28px fields, 36px section headers and one 13px value size, applied by
    // shared recipes rather than by overriding every child control.
    expect(uiSource).toContain(".zd-field {");
    expect(uiSource).toMatch(/\.zd-field \{[^}]*height: 28px;/);
    expect(uiSource).toMatch(/\.zd-section-header \{[^}]*height: 40px;/);
    expect(uiSource).not.toContain(".zd-design-field-actions");
    expect(source).toContain("aria-label={`Unit for ${label}`}");
    expect(styleEditorSource).toMatch(
      /<InspectorSection\s+title="Layout"\s+data-design-layout-section=""/,
    );
    expect(styleEditorSource).not.toContain('label="Box sizing"');
    // Sections never collapse; empty ones are a header with its add action.
    expect(inspectorKitSource).not.toContain("Collapsible");
    expect(inspectorKitSource).toContain('data-empty={empty ? "true" : undefined}');
  });

  it("keeps one Style inspector with PNG export and no Data or PR surface", () => {
    const inspector = source.match(
      /<aside[\s\S]*?data-design-inspector=""[\s\S]*?<\/aside>/,
    )?.[0];

    expect(inspector).toBeDefined();
    expect(source).toContain('aria-label="Export PNG"');
    expect(inspector).not.toContain('aria-label="Inspector modes"');
    expect(inspector).not.toContain('value="foundation"');
    expect(inspector).not.toContain("Tweaks");
    expect(inspector).not.toContain("Components");
    expect(inspector).not.toContain("CreatePrButton");
    expect(inspector).not.toMatch(/Open PR #|Create PR/);
  });

  it("programmatically names style selects and segmented control groups", () => {
    expect(inspectorKitSource).toContain("aria-label={label}");
    expect(inspectorKitSource).toContain('role="group"');
    expect(inspectorKitSource).toContain(
      "qualifiedNames ? `${label}: ${option.label}` : option.label",
    );
  });

  it("keeps the motion timeline usable at its minimum canvas width", () => {
    const motionStyles = readFileSync(
      resolve(
        process.cwd(),
        "apps/desktop/src/renderer/features/design-workspace/design-motion-timeline.css",
      ),
      "utf8",
    );
    expect(motionTimelineSource).toContain("zd-motion-grid");
    expect(motionStyles).toContain("grid-template-columns: subgrid");
    expect(motionTimelineSource).toContain("designMotionPlaybackStartOffset(");
    expect(motionTimelineSource).toContain('label="More motion settings"');
  });

  it("retains an unsaved motion draft by exact layer across selection changes", () => {
    expect(motionTimelineSource).toContain("motionDraftCache");
    expect(motionTimelineSource).toContain("sessionOwnerKey");
    expect(source).toContain("sessionOwnerKey={motionOverlayOwner}");
  });

  it("returns the one-shot text tool to Select after entering or finishing inline editing", () => {
    expect(source).toContain("finishInlineTextTool");
    expect(source).toContain("finishInlineTextEditing");
    expect(source).toContain("event.detail > 1");
  });

  it("adds auto layout with Shift+A and moves the motion timeline to Shift+M", () => {
    const inspector = readSection("design-inspector.tsx");
    // Never in a text field, even one that hands Command-Z to the design: a
    // capital A belongs to the focused field.
    expect(inspector).toContain(`if (!isDesignTextEntryTarget(event.target) && event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey &&
        event.key.toLowerCase() === "a") {`);
    expect(inspector).toContain('layoutShortcutRef.current({ type: "auto-layout", flow: "column", infer: true })');
    // One selected frame layer is laid out in place; the canvas wraps the rest.
    expect(inspector).toContain("!designShiftAConvertsInPlace([context.elementDetails]))) return;");
    expect(inspector).toContain("layoutShortcutRef.current = commitLayoutAction;");
    // Only where there is no auto layout yet, in the children's own direction.
    expect(inspector).toContain("designInferredAutoLayoutFlow(liveChildren)");
    // Only Shift+A turns drawn offsets into gap and padding.
    expect(inspector).toContain("{ drawnSpacing: action.infer === true })");
    expect(source).toContain('aria-keyshortcuts="Shift+M"');
    expect(source).not.toContain('aria-keyshortcuts="Shift+A"');
    expect(source).toContain(`event.key.toLowerCase() === "m" &&
        motionTargetSelected`);
  });

  it("shows a frame's position and size in the inspector while it is dragged or resized", () => {
    const inspector = readSection("design-inspector.tsx");
    // The gesture publishes each painted geometry; the saved snapshot takes
    // over when the gesture settles or is cancelled.
    expect(source).toContain("publishDesignFrameGeometryLive(workspaceId, frame.file, latest);");
    expect(source).toContain("clearDesignFrameGeometryLive(workspaceId, frame.file);");
    // Both frame field groups subscribe only while their Style panel is active.
    expect(inspector).toContain("useDesignFrameGeometryLiveValue(workspaceId, frame, geometryKey, active)");
    expect(inspector).toContain("active={active && styleActive}");
    expect(inspector.match(/<InspectorFrameGeometryField/g)).toHaveLength(2);
  });

  it("keeps typed text on Escape, as Figma does, instead of discarding it", () => {
    const editor = readSection("design-inline-text-editor.tsx");
    // Escape ends the edit through the same commit as blur and Cmd/Ctrl+Enter.
    expect(editor).toContain(`if (event.key === "Escape") {
            event.preventDefault();
            if (edit.status === "editing") onEscape(edit, measure(event.currentTarget));`);
    expect(editor).not.toContain("onCancel");
    // The canvas commits, then takes focus back for the next shortcut.
    expect(source).toContain("void commitInlineText(edit, measured);");
    expect(source).not.toContain("cancelInlineTextEditing");
  });

  it("supports Figma-style frame and text insertion without per-keystroke React state", () => {
    expect(source).toContain(
      'type DesignCanvasTool = "select" | "frame" | "rectangle" | "text"',
    );
    expect(source).toContain("startFrameCreation");
    expect(source).toContain("startTextInsertion");
    expect(source).toContain('event.key.toLowerCase() === "f"');
    expect(source).toContain("contentEditable");
    expect(source).toContain("previewDesignNodeTextTransient");
    expect(source).not.toContain(
      "setInlineTextEdit((current) =>\n                        current ? { ...current, draft } : current,",
    );
  });

  it("separates text selection, text editing, empty-canvas insertion, and deletion intent", () => {
    expect(source).toContain("editingThisElement");
    expect(source).toContain("startCanvasTextInsertion");
    expect(source).toContain("onDeleteFrame");
    expect(source).toContain("designResizeStyleAxes");
  });

  it("does not let spacing hit regions or the radius dot swallow nested double clicks", () => {
    expect(source).toContain("blocksDesignCanvasDoubleClick(");
    expect(source).toContain(
      'control.closest("[data-design-inline-spacing]") === null',
    );
    expect(source).toContain('!control.hasAttribute("data-design-radius-handle")');
  });
});
