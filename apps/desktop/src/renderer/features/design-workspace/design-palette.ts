// PURPOSE: What ⌘K knows of the Design tab in view: the commands that fit the
// selection and the page, and the frames and layers to go to. A command is its
// key, pressed on the canvas, so a key and its line can't drift apart.

import type { DesignPageSummary } from "@zeros/protocol/design-pages";
import { useLayoutEffect, useRef, type RefObject } from "react";

import { designCreateComponentBrief, type DesignAgentBrief } from "./design-agent-brief";
import { designComponentCandidate } from "./design-component-candidate";
import type { DesignCanvasZoomActions } from "./design-workspace-types";
import { designFrameDisplayName, designRuntimeLayerLabel, type DesignLayerLabel } from "./design-layer-label";
import { designFrameLayerChildren } from "./design-layer-tree";
import { saveDesignPicture } from "./design-picture";
import type { DesignCodeTarget } from "./design-show-code";
import { forgetDesignAgentChanges, setDesignAgentFollowing, useDesignAgentChangeStore, useDesignAgentDraftStore, useDesignAgentFollowStore } from "./state/design-agent-drafts";
import { designWarningsShown, toggleDesignWarnings } from "./state/design-cards";
import { designSelectableLayerTree } from "./state/design-component-bindings";
import { designLayerDisplayName } from "./state/design-component-parts";
import { designFramePlayback } from "./state/design-frame-playback";
import { designFrameViews, designPresentedFrame, type DesignFrameView } from "./state/design-frame-view";
import { designSelectionHiding } from "./state/design-hide";
import { offeredDesignCommands } from "./state/design-offered-commands";
import { useDesignRuntimeStore } from "./state/design-runtime-store";
import { selectDesignTargets } from "./state/design-selection";
import { provideDesignPalette, type DesignPalette, type DesignPaletteEntry, type DesignPaletteIcon } from "./state/design-palette-source";
import { designWorkspaceSnapshotCache } from "./state/design-workspace-cache";
import { designWorkspaceView } from "./state/design-workspace-ui";

export interface DesignKeys { key: string; meta?: boolean; shift?: boolean; alt?: boolean }

interface DesignCommand {
  id: string;
  label: string;
  shortcut: string;
  press: DesignKeys;
  /** What it needs: something, a layer, layers that stand free in one parent,
   * those or frames, layers with an eye in Layers, one text or one frame
   * selected. */
  needs?: "selection" | "layer" | "free" | "stack" | "hide" | "text" | "frame";
  first?: true;
  keywords?: readonly string[];
}

const COMMANDS: readonly DesignCommand[] = [
  { id: "duplicate", label: "Duplicate", shortcut: "⌘D", press: { key: "d", meta: true }, needs: "selection", first: true, keywords: ["copy", "again"] },
  { id: "copy", label: "Copy", shortcut: "⌘C", press: { key: "c", meta: true }, needs: "selection", first: true, keywords: ["clipboard"] },
  { id: "rename", label: "Rename", shortcut: "F2", press: { key: "F2" }, needs: "frame", first: true, keywords: ["name", "title"] },
  { id: "delete", label: "Delete", shortcut: "⌫", press: { key: "Backspace" }, needs: "selection", first: true, keywords: ["remove"] },
  { id: "cut", label: "Cut", shortcut: "⌘X", press: { key: "x", meta: true }, needs: "selection", keywords: ["clipboard", "move"] },
  { id: "style", label: "Style", shortcut: "S", press: { key: "s" }, needs: "selection", keywords: ["card", "color", "size", "font"] },
  { id: "agent", label: "Ask agent", shortcut: "⌘L", press: { key: "l", meta: true }, keywords: ["chat", "prompt"] },
  { id: "auto-layout", label: "Add auto layout", shortcut: "⇧A", press: { key: "A", shift: true }, needs: "layer", keywords: ["flex", "row", "column", "stack"] },
  { id: "group", label: "Group", shortcut: "⌘G", press: { key: "g", meta: true }, needs: "free" },
  { id: "frame-selection", label: "Put in a frame", shortcut: "⌥⌘G", press: { key: "g", meta: true, alt: true }, needs: "free", keywords: ["wrap", "group"] },
  { id: "front", label: "Bring to the front", shortcut: "]", press: { key: "]" }, needs: "stack", keywords: ["above", "top", "order"] },
  { id: "back", label: "Send to the back", shortcut: "[", press: { key: "[" }, needs: "stack", keywords: ["below", "behind", "order"] },
  { id: "hide", label: "Hide", shortcut: "⇧H", press: { key: "H", shift: true }, needs: "hide", keywords: ["show", "visible", "invisible", "eye"] },
  { id: "ungroup", label: "Ungroup", shortcut: "⇧⌘G", press: { key: "G", meta: true, shift: true }, needs: "layer" },
  { id: "bold", label: "Bold", shortcut: "⌘B", press: { key: "b", meta: true }, needs: "text", keywords: ["weight", "font"] },
  { id: "enter", label: "Select what is inside", shortcut: "↵", press: { key: "Enter" }, needs: "selection", keywords: ["child", "children"] },
  { id: "parent", label: "Select what is around it", shortcut: "⇧↵", press: { key: "Enter", shift: true }, needs: "layer", keywords: ["parent"] },
  { id: "fit", label: "Show everything", shortcut: "⇧1", press: { key: "!", shift: true }, first: true, keywords: ["zoom to fit", "all frames", "overview"] },
  { id: "fit-selection", label: "Zoom to the selection", shortcut: "⇧2", press: { key: "@", shift: true }, needs: "selection", first: true, keywords: ["zoom to fit"] },
  { id: "actual-size", label: "Zoom to 100%", shortcut: "⇧0", press: { key: ")", shift: true }, first: true, keywords: ["actual size", "real size"] },
  { id: "zoom-in", label: "Zoom in", shortcut: "+", press: { key: "+" }, keywords: ["bigger", "closer"] },
  { id: "zoom-out", label: "Zoom out", shortcut: "−", press: { key: "-" }, keywords: ["smaller", "further"] },
  { id: "layers", label: "Layers", shortcut: "L", press: { key: "l" }, keywords: ["tree", "list"] },
  { id: "panel", label: "Full style panel", shortcut: "⇧S", press: { key: "S", shift: true }, keywords: ["properties", "inspector", "design"] },
  { id: "only-canvas", label: "Show only the canvas", shortcut: "⌘.", press: { key: ".", meta: true }, keywords: ["hide", "panels", "focus", "full screen"] },
  { id: "frame", label: "Draw a frame", shortcut: "F", press: { key: "f" }, keywords: ["tool", "screen", "artboard", "new"] },
  { id: "text", label: "Write a text", shortcut: "T", press: { key: "t" }, keywords: ["tool", "type", "new"] },
  { id: "rectangle", label: "Draw a rectangle", shortcut: "R", press: { key: "r" }, keywords: ["tool", "shape", "box", "new"] },
  { id: "note", label: "Add a note", shortcut: "⇧N", press: { key: "N", shift: true }, keywords: ["tool", "comment", "sticky", "new"] },
  { id: "hand", label: "Move the canvas", shortcut: "H", press: { key: "h" }, keywords: ["tool", "hand", "pan"] },
  { id: "undo", label: "Undo", shortcut: "⌘Z", press: { key: "z", meta: true }, keywords: ["back"] },
  { id: "redo", label: "Redo", shortcut: "⇧⌘Z", press: { key: "z", meta: true, shift: true }, keywords: ["again"] },
  { id: "themes", label: "Themes", shortcut: "⌥T", press: { key: "t", alt: true }, keywords: ["colors", "tokens", "dark", "light"] },
];

const DIGIT_CODES: Record<string, string> = { "!": "Digit1", "@": "Digit2", ")": "Digit0" };

/** Whether the selected layers can be wrapped: a layer in a row or a column has
 * its place from its parent. */
export function designSelectionStandsFree(workspaceId: string): boolean {
  const targets = designWorkspaceView(workspaceId).selectedTargets, frames = useDesignRuntimeStore.getState().byWorkspace[workspaceId]?.frames;
  const layers = targets.map(({ frame, nodeId }) => nodeId ? frames?.[frame]?.detailsByNode[nodeId] : undefined), parent = layers[0]?.layout?.parentId;
  return Boolean(parent) && layers.every((layer, index) => layer?.styles.position === "absolute" && layer.layout?.parentId === parent &&
    targets[index]!.frame === targets[0]!.frame);
}

/** A command as the right-click menu shows it. */
export function designCommand(id: string): DesignCommand {
  return COMMANDS.find((command) => command.id === id)!;
}

export function pressDesignKeys(canvas: HTMLElement, { key, meta = false, shift = false, alt = false }: DesignKeys): void {
  canvas.focus({ preventScroll: true });
  const chord = { key, code: DIGIT_CODES[key] ?? (key.length === 1 ? `Key${key.toUpperCase()}` : key),
    metaKey: meta, shiftKey: shift, altKey: alt, bubbles: true, cancelable: true };
  canvas.dispatchEvent(new KeyboardEvent("keydown", chord));
  canvas.dispatchEvent(new KeyboardEvent("keyup", chord));
}

/** Everything a name can be looked up for. Further layers stay unlisted. */
const LAYER_LIMIT = 20_000;
const WORDS_LIMIT = 200;

const LAYER_ICONS: Record<DesignLayerLabel, DesignPaletteIcon> = { Frame: "frame", Text: "text", Image: "image", "Vector Path": "shape" };

export interface DesignFoundLayer { frame: DesignFrameView; id: string; name: string; words: string | null; icon: DesignPaletteIcon }

/** The layers that have a name to look for: their own, or their words. */
export function designNamedLayers(
  frames: readonly DesignFrameView[],
  snapshotOf: (file: string) => { tree: Parameters<typeof designFrameLayerChildren>[0]; frame: { oid: string } } | null | undefined,
  mainTitle: (file: string) => string | undefined,
  limit = LAYER_LIMIT,
): DesignFoundLayer[] {
  const found: DesignFoundLayer[] = [];
  for (const frame of frames) {
    const snapshot = frame.kind === "text" ? null : snapshotOf(frame.file);
    if (!snapshot) continue;
    const presented = designPresentedFrame(frame), hosts = presented?.instances?.hosts ?? {};
    const left = [...designSelectableLayerTree(designFrameLayerChildren(snapshot.tree, snapshot.frame.oid), presented)].reverse();
    for (let node = left.pop(); node; node = left.pop()) {
      const name = designLayerDisplayName(frame, node, mainTitle), kind = designRuntimeLayerLabel(node);
      const instance = Object.hasOwn(hosts, node.oid);
      if (instance || name !== kind) found.push({ frame, id: node.oid, name,
        words: node.text && node.text !== name ? node.text.slice(0, WORDS_LIMIT) : null, icon: instance ? "instance" : LAYER_ICONS[kind] });
      if (found.length >= limit) return found;
      for (let index = node.children.length - 1; index >= 0; index -= 1) left.push(node.children[index]!);
    }
  }
  return found;
}

interface DesignPaletteOwner {
  workspaceId: string;
  folder: string;
  viewport: RefObject<HTMLElement>;
  zoomActions: RefObject<DesignCanvasZoomActions | null>;
  /** The way to the main component of a selected instance, when there is one. */
  main: { label: string; open(): void } | null;
  /** Opens the file of what is selected at its line. */
  showCode: ((target: DesignCodeTarget) => void) | null;
  askAgent: ((brief: DesignAgentBrief) => void) | null;
  openDesignSystem: (() => void) | null;
}

interface DesignPlaceOwner { workspaceId: string; folder: string; zoomActions: RefObject<DesignCanvasZoomActions | null> }

const pageWith = (workspaceId: string, file: string) =>
  designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data?.pages?.find((page) => page.frameFiles.includes(file))?.id;

/** Selects a frame and brings it into view, on its page. */
export async function showDesignFrame({ workspaceId, folder, zoomActions }: DesignPlaceOwner, file: string): Promise<void> {
  zoomActions.current?.revealFrames?.({ files: [file], pageId: pageWith(workspaceId, file) });
  await selectDesignTargets({ workspaceId, folder, targets: [{ frame: file }] });
}

/** Its place is known once it is selected: a long frame in view may hide it. */
export async function showDesignLayer({ workspaceId, folder, zoomActions }: DesignPlaceOwner, file: string, nodeId: string): Promise<void> {
  // Only the open page's layers can be selected.
  const pageId = pageWith(workspaceId, file);
  if (pageId && pageId !== designWorkspaceView(workspaceId).activePageId) zoomActions.current?.revealFrames?.({ files: [file], pageId });
  const details = await selectDesignTargets({ workspaceId, folder, targets: [{ frame: file, nodeId }] });
  const rect = details?.[0]?.rect;
  const frame = designFrameViews(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data).find((candidate) => candidate.file === file);
  // A frame that is read again right now, or that lost the layer, still comes into view.
  zoomActions.current?.revealFrames?.(rect && frame ? { files: [], rects: [{ ...rect, x: frame.x + rect.x, y: frame.y + rect.y }] } : { files: [file] });
}

/** The canvas in view answers ⌘K; a hidden one is never asked. */
export function useDesignPalette(on: boolean, input: Omit<DesignPaletteOwner, "workspaceId" | "folder"> & { workspaceId: string | null; folder: string | null }): void {
  const ref = useRef(input as DesignPaletteOwner);
  ref.current = input as DesignPaletteOwner;
  const ready = on && Boolean(input.workspaceId && input.folder);
  useLayoutEffect(() => ready ? provideDesignPalette(() => paletteOf(ref.current)) : undefined, [ready]);
}

function paletteOf({ workspaceId, folder, viewport, zoomActions, main, showCode, askAgent, openDesignSystem }: DesignPaletteOwner): DesignPalette {
  const view = designWorkspaceView(workspaceId), snapshot = designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data;
  const frames = designFrameViews(snapshot), byFile = new Map(frames.map((frame) => [frame.file, frame]));
  const pages: readonly DesignPageSummary[] = snapshot?.pages ?? [];
  const pageOf = new Map(pages.flatMap((page) => page.frameFiles.map((file) => [file, page] as const)));
  const runtime = useDesignRuntimeStore.getState().byWorkspace[workspaceId]?.frames;
  const mainTitle = (file: string) => byFile.get(file)?.title;

  const targets = view.selectedTargets, target = targets[0], targetFrame = target && byFile.get(target.frame);
  const node = target?.nodeId ? runtime?.[target.frame]?.detailsByNode[target.nodeId] : undefined;
  const hiding = designSelectionHiding(workspaceId);
  const has = {
    selection: targets.length > 0,
    layer: Boolean(target?.nodeId),
    free: designSelectionStandsFree(workspaceId),
    stack: targets.length > 0 && (targets.every(({ nodeId }) => !nodeId) || designSelectionStandsFree(workspaceId)),
    hide: hiding !== null,
    frame: targets.length === 1 && Boolean(target && !target.nodeId),
    text: targets.length === 1 && Boolean(node && designRuntimeLayerLabel(node) === "Text"),
  };
  const selected = targets.length > 1 ? `${targets.length} selected`
    : target?.nodeId ? node && targetFrame ? designLayerDisplayName(targetFrame, node, mainTitle) : "Selected layer"
      : targetFrame ? designFrameDisplayName(targetFrame) : "";

  /** The palette had the keyboard. What stays on the canvas gives it back. */
  const onCanvas = (run: () => void) => () => {
    viewport.current?.focus({ preventScroll: true });
    run();
  };
  const entries: DesignPaletteEntry[] = COMMANDS.filter(({ needs }) => !needs || has[needs]).map((command) => ({
    id: `design:${command.id}`, group: command.needs && selected ? selected : "This page",
    label: command.id === "hide" && hiding?.hidden ? "Show" : command.label, shortcut: command.shortcut,
    keywords: command.keywords, icon: "command", first: command.first === true,
    run: () => { if (viewport.current) pressDesignKeys(viewport.current, command.press); },
  }));
  if (main) entries.splice(entries.findIndex((entry) => entry.id === "design:delete"), 0,
    { id: "design:main", group: selected, label: main.label, icon: "component", first: true, keywords: ["component", "main"],
      run: onCanvas(main.open) });
  if (showCode && targets.length === 1) entries.push({ id: "design:code", group: selected, label: "Show the code", icon: "command", first: false,
    keywords: ["file", "source", "html", "css", "line"], run: () => showCode({ frame: target!.frame, nodeId: target!.nodeId }) });
  const playback = designFramePlayback(workspaceId), plays = playback?.playing?.file ?? (has.frame && targetFrame?.kind !== "text" ? target!.frame : null);
  if (plays && playback && !playback.disabled) entries.push({ id: "design:play", group: playback.playing ? "This page" : selected, label: playback.playing ? "Stop playing" : "Play the frame",
    icon: "command", first: false, keywords: ["preview", "run", "try", "scripts", "motion"], run: onCanvas(() => playback.toggle(plays)) });
  if (targets.length === 1 && targetFrame?.sourceVersion) {
    const picture = { file: targetFrame.file, sourceVersion: targetFrame.sourceVersion };
    // Its own root stands for the whole frame.
    const nodeId = target!.nodeId && target!.nodeId !== runtime?.[target!.frame]?.snapshot?.frame.oid ? target!.nodeId : null;
    entries.push({ id: "design:picture", group: selected, label: "Save as PNG", icon: "command", first: false, keywords: ["export", "picture", "image", "download", "share"],
      run: onCanvas(() => void saveDesignPicture({ workspaceId, folder, frame: picture, nodeId, scale: 2, name: nodeId ? `${targetFrame.title} ${selected}` : targetFrame.title })) });
  }
  const candidate = askAgent && designComponentCandidate(workspaceId);
  if (candidate) entries.push({ id: "design:component", group: selected, label: "Make component", icon: "command", first: false,
    keywords: ["create", "reuse", "variant"], run: () => askAgent(designCreateComponentBrief(candidate)) });
  if (openDesignSystem) entries.push({ id: "design:system", group: "This page", label: "Design system", icon: "command", first: false,
    keywords: ["tokens", "fonts", "components", "colors"], run: openDesignSystem });
  for (const percent of [50, 200]) entries.push({ id: `design:zoom-${percent}`, group: "This page", label: `Zoom to ${percent}%`, icon: "command", first: false,
    keywords: ["half", "double", "size"], run: onCanvas(() => zoomActions.current?.zoomTo(percent / 100)) });
  for (const { id, label, keywords, selection, run } of offeredDesignCommands(() => JSON.stringify(designWorkspaceView(workspaceId).selectedTargets.map(({ frame, nodeId }) => [frame, nodeId])))) entries.push({
    id: `design:${id}`, group: selection && selected ? selected : "This page", label, icon: "command", first: false, keywords, run: onCanvas(run) });
  const onPage = new Set((pages.find(({ id }) => id === view.activePageId)?.frameFiles) ?? byFile.keys());
  const warnings = (snapshot?.lint?.violations ?? []).filter(({ file }) => onPage.has(file)), warningsShown = designWarningsShown(workspaceId);
  if (warnings.length || warningsShown) entries.push({ id: "design:warnings", group: "This page", label: warningsShown ? "Hide the warnings" : "Show the warnings",
    detail: String(warnings.length), icon: "command", first: false, keywords: ["errors", "problems", "check", "lint", "review", "fix"],
    run: onCanvas(() => toggleDesignWarnings(workspaceId)) });
  const following = useDesignAgentFollowStore.getState().following[workspaceId] === true;
  if (following || Object.keys(useDesignAgentDraftStore.getState().byWorkspace[workspaceId] ?? {}).length) entries.push({
    id: "design:follow", group: "This page", label: following ? "Stop following the agent" : "Follow the agent", icon: "command", first: false,
    keywords: ["watch", "camera", "show"], run: onCanvas(() => setDesignAgentFollowing(workspaceId, !following)) });
  if (useDesignAgentChangeStore.getState().byWorkspace[workspaceId]?.length) entries.push({
    id: "design:seen", group: "This page", label: "Mark the agent's changes as seen", icon: "command", first: false,
    keywords: ["changed", "clear", "read"], run: onCanvas(() => forgetDesignAgentChanges(workspaceId)) });
  // One group each: what is selected, then its page.
  entries.sort((a, b) => Number(a.group !== selected) - Number(b.group !== selected));

  const place = { workspaceId, folder, zoomActions };
  const go = (way: () => Promise<void>) => onCanvas(() => void way().catch(() => {}));

  for (const page of pages) if (page.id !== view.activePageId) entries.push({
    id: `design-page:${encodeURIComponent(page.id)}`, group: "Pages", label: page.title, icon: "page", first: false,
    run: onCanvas(() => zoomActions.current?.revealFrames?.({ files: [], pageId: page.id })),
  });
  for (const frame of frames) {
    const page = pageOf.get(frame.file);
    entries.push({
      id: `design-frame:${encodeURIComponent(frame.file)}`, group: "Frames", label: designFrameDisplayName(frame), first: false,
      detail: pages.length > 1 ? page?.title : undefined, icon: "component" in frame && frame.component ? "component" : frame.kind === "text" ? "text" : "frame",
      run: go(() => showDesignFrame(place, frame.file)),
    });
  }
  for (const { frame, id, name, words, icon } of designNamedLayers(frames, (file) => runtime?.[file]?.snapshot, mainTitle)) entries.push({
    id: `design-layer:${encodeURIComponent(frame.file)}:${encodeURIComponent(id)}`, group: "Layers", label: name, detail: designFrameDisplayName(frame), icon, first: false, wordsOnly: true, keywords: words ? [words] : undefined,
    run: go(() => showDesignLayer(place, frame.file, id)),
  });
  const focus = document.activeElement;
  return { entries, focused: !focus || focus === document.body || !!viewport.current?.closest("[data-design-workspace-surface]")?.contains(focus),
    partial: frames.some((frame) => frame.kind !== "text" && !runtime?.[frame.file]?.snapshot) };
}
