import React, { useCallback, useLayoutEffect } from "react";

import type { DesignCanvasFrameWire } from "../../platform/git";
import { cn } from "../../shared/ui/cn";
import { Button, Input, Tooltip } from "../../shared/ui/primitives";
import { DesignAgentDraftFrameOverlay } from "./design-agent-drafts";
import { DesignAgentFrameMark } from "./design-agent-mark";
import { hasDesignAssetDrag } from "./design-assets";
import { DESIGN_CANVAS_INVERSE_ZOOM, designCanvasScreenPixels } from "./design-canvas-camera";
import type { DesignHighResolutionViewportTile } from "./design-canvas-math";
import { DesignFrameLoadError, DesignFrameProblemLabel, DesignFrameProblemMark } from "./design-frame-load-error";
import { DesignFrameCover, DesignFrameRenderSurface } from "./design-frame-render-surface";
import { DesignComponentSign, type DesignComponentSignKind } from "./design-component-sign";
import { DesignLayerHoverOverlay, designStrokeWidth } from "./design-workspace-overlays";
import { designFrameMissingComponents, designFrameOptionsProblem } from "./state/design-component-parts";
import type { DesignPreviewLevel, DesignPreviewOwner } from "./state/design-frame-previews";
import { isPreparedDesignFrame, type DesignFrameView } from "./state/design-frame-view";
import { retainDesignResource } from "./state/design-resource-counters";

/** What a frame asks of its canvas. One object for the canvas's lifetime: each
 * function reads the newest canvas state when it is called. */
export interface DesignCanvasFrameActions {
  press(event: React.PointerEvent<HTMLElement>, frame: DesignCanvasFrameWire): void;
  selectUnprepared(event: React.PointerEvent<HTMLElement>, frame: DesignFrameView): void;
  enter(event: React.MouseEvent<HTMLElement>, frame: DesignCanvasFrameWire): void;
  hover(event: React.PointerEvent<HTMLElement>, frame: DesignCanvasFrameWire): void;
  leave(frame: DesignCanvasFrameWire): void;
  openMenu(event: React.MouseEvent<HTMLElement>, frame: DesignCanvasFrameWire): void;
  drop(event: React.DragEvent<HTMLElement>, frame: DesignCanvasFrameWire): void;
  move(event: React.PointerEvent<HTMLElement>, frame: DesignCanvasFrameWire): void;
  startRename(frame: DesignCanvasFrameWire): void;
  changeRename(title: string): void;
  commitRename(frame: DesignCanvasFrameWire): void;
  cancelRename(): void;
  reload(): void;
  playbackStopped(sessionId: string, error?: Error): void;
}

export interface DesignCanvasFrameProps {
  workspaceId: string | null;
  folder: string | null;
  description: DesignFrameView;
  /** The newest elements by file, which the canvas moves and measures. */
  elements: React.MutableRefObject<Map<string, HTMLElement>>;
  actions: DesignCanvasFrameActions;
  /** Why the source could not be read. */
  problem: string | null;
  active: boolean;
  directory: string | undefined;
  protocolCapability: string | null;
  previewOwner: DesignPreviewOwner | null;
  gpuCanvas: boolean;
  theme: string | null;
  baseTheme: string | null;
  // Where the canvas paints the frame, which a move or an unconfirmed Undo
  // sets before its file does.
  x: number;
  y: number;
  width: number;
  height: number;
  z: number;
  component: DesignComponentSignKind | null;
  /** The name a component or an instance shows instead of the frame's title. */
  identity: string | null;
  live: boolean;
  sourceSurface: boolean;
  onSourceReady(file: string, version: string): void;
  onSourceUnavailable(file: string, version: string): void;
  onSourceRetired(file: string, version: string): void;
  tile: DesignHighResolutionViewportTile | null;
  tileDisabled: boolean;
  coverLevel: DesignPreviewLevel;
  previewLevel: DesignPreviewLevel;
  playbackSessionId: string | null;
  /** The frame the inspector shows, also without a selection. */
  selected: boolean;
  /** The frame itself is selected, not a layer in it. */
  frameSelected: boolean;
  hasSelection: boolean;
  selectedNodeIds: readonly string[];
  /** Screen chrome must keep its exact size while the camera moves. */
  chromeProtected: boolean;
  stackProtected: boolean;
  /** The frame root alone is selected and is a component. */
  rootSelected: boolean;
  renameDraft: string | null;
  /** The name line says what an agent does here. */
  agentMarks: boolean;
  /** Selection chrome below and above the hovered layer's outline. Null for
   * every frame without any, so those frames draw only when they change. */
  chromeBelowHover: React.ReactNode;
  chromeAboveHover: React.ReactNode;
}

/** A frame label's hint: its full name, which the label may cut, and its size. */
const designFrameLabelTooltip = (name: string, frame: { width: number; height: number }) =>
  `${name} · ${Math.round(frame.width)} × ${Math.round(frame.height)}`;

const designMissingComponentsLabel = (components: readonly string[]) =>
  `${components.length === 1 ? "Missing component" : "Missing components"} ${components.map((name) => `zd-${name}`).join(", ")}`;

// Retry on a frame's problem surface must reach its button; every other
// press on a frame that is not prepared only selects the frame.
const isDesignFrameRetry = (target: EventTarget) =>
  target instanceof Element && target.closest("[data-design-frame-problem-surface] [data-design-frame-retry]") !== null;

const DesignPreparingFrame = React.forwardRef<HTMLElement, React.ComponentPropsWithoutRef<"article">>(function DesignPreparingFrame(props, ref) {
  useLayoutEffect(() => retainDesignResource("frameSurfaces"), []);
  return <article {...props} ref={ref} />;
});

/** One frame on the canvas. The camera, a selection or a change elsewhere draws
 * the canvas again but not this frame, unless something it shows is different.
 * The article stays a direct child of the canvas world and its name a direct
 * child of the article: the camera and the pointer find them by that. */
export const DesignCanvasFrame = React.memo(function DesignCanvasFrame({
  workspaceId, folder, description, elements, actions, problem, active, directory, protocolCapability, previewOwner,
  gpuCanvas, theme, baseTheme, x, y, width, height, z, component, identity, live, sourceSurface, onSourceReady,
  onSourceUnavailable, onSourceRetired, tile, tileDisabled,
  coverLevel, previewLevel, playbackSessionId, selected, frameSelected, hasSelection, selectedNodeIds, chromeProtected,
  stackProtected, rootSelected, renameDraft, agentMarks, chromeBelowHover, chromeAboveHover,
}: DesignCanvasFrameProps) {
  const { file } = description;
  const element = useCallback((article: HTMLElement | null) => {
    if (article) elements.current.set(file, article);
    else elements.current.delete(file);
  }, [elements, file]);
  const prepared = isPreparedDesignFrame(description);
  const frame = prepared ? description : description.previous;
  // A frame whose source cannot be read shows that on itself only; the rest of
  // the page stays usable and a restored file recovers it.
  if (!frame) return (
    <DesignPreparingFrame
      ref={element}
      data-design-frame={file} data-design-preparing=""
      // Where the frame is, before its source is prepared: the same
      // surface fill a cold prepared frame shows until its content.
      className={cn("pointer-events-none absolute", description.kind === "text" ? "invisible" : "bg-bg1")}
      style={{ left: x, top: y, width, height, zIndex: z }}
    >
      {problem !== null && description.kind !== "text" ? (
        <>
          <DesignFrameProblemLabel title={description.title} message={problem} width={description.width} />
          <DesignFrameLoadError labelled message={problem} className="pointer-events-auto" onRetry={actions.reload} />
        </>
      ) : previewOwner && active && !gpuCanvas ? <DesignFrameCover owner={previewOwner} file={file} theme={theme}
        level={coverLevel} /> : null}
    </DesignPreparingFrame>
  );
  const playing = playbackSessionId !== null;
  const missingComponents = designFrameMissingComponents(frame);
  const optionsProblem = designFrameOptionsProblem(frame);
  return (
    <article
      ref={element}
      data-design-frame={file}
      data-design-preparing={!prepared ? "" : undefined}
      onPointerDownCapture={(event) => { if (!prepared && !isDesignFrameRetry(event.target)) actions.selectUnprepared(event, description); }}
      onClickCapture={(event) => { if (!prepared && !isDesignFrameRetry(event.target)) event.stopPropagation(); }}
      onDoubleClickCapture={(event) => { if (!prepared) event.stopPropagation(); }}
      onContextMenuCapture={(event) => { if (!prepared) { event.preventDefault(); event.stopPropagation(); } }}
      onPointerMoveCapture={(event) => { if (!prepared) event.stopPropagation(); }}
      onDropCapture={(event) => { if (!prepared) { event.preventDefault(); event.stopPropagation(); } }}
      data-design-frame-kind={frame.kind ?? "frame"}
      data-design-frame-component={component ? "" : undefined}
      data-design-frame-root-selected={rootSelected ? "" : undefined}
      data-design-frame-playing={playing ? "" : undefined}
      data-design-frame-selected={hasSelection ? "" : undefined}
      data-design-frame-chrome-protected={chromeProtected ? "" : undefined}
      data-design-frame-stack-protected={stackProtected ? "" : undefined}
      // The camera resolves automatic controls against current geometry,
      // including gestures between React renders. Editing stays expanded.
      data-design-frame-controls={hasSelection || playing || renameDraft !== null ? "expanded" : "automatic"}
      className={cn(
        "zd-design-frame zd-design-stroke pointer-events-auto absolute",
        frame.kind === "text" ? "bg-transparent" : "bg-bg1",
        frameSelected
          ? "zd-design-selection-outline"
          : frame.kind !== "text" && "zd-design-frame-edge",
      )}
      style={{
        left: x,
        top: y,
        width,
        height,
        zIndex: z,
        // A selected frame's width follows the pointer in CSS.
        ...(frameSelected ? null : designStrokeWidth(frame.kind === "text" ? 0 : 1)),
      }}
      onPointerDown={(event) => { if (!playing) actions.press(event, frame); }}
      onDoubleClick={(event) => { if (!playing) actions.enter(event, frame); }}
      onPointerMove={(event) => { if (!playing) actions.hover(event, frame); }}
      onPointerLeave={() => actions.leave(frame)}
      onContextMenu={(event) => { if (!playing) actions.openMenu(event, frame); }}
      onDragOver={(event) => {
        if (!hasDesignAssetDrag(event.dataTransfer)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
      }}
      onDrop={(event) => actions.drop(event, frame)}
    >
      {frame.kind !== "text" ? (
        <div
          data-design-controls
          data-design-frame-chrome=""
          className="absolute bottom-full left-0 flex h-4 origin-bottom-left items-center"
          style={{
            // The name only: Play is in the Properties panel header (Q3).
            maxWidth: `calc(${frame.width}px * var(--design-canvas-zoom))`,
            transform: `translateY(${designCanvasScreenPixels(-4)}) scale(${DESIGN_CANVAS_INVERSE_ZOOM})`,
          }}
        >
          {renameDraft !== null ? (
            <Input
              autoFocus
              value={renameDraft}
              className="text-2xxs h-5 w-48 min-w-0 max-w-full px-1"
              aria-label={`Rename ${frame.title}`}
              onChange={(event) => actions.changeRename(event.target.value)}
              onPointerDown={(event) => event.stopPropagation()}
              onBlur={() => actions.commitRename(frame)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  actions.commitRename(frame);
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  actions.cancelRename();
                }
              }}
            />
          ) : (
            <Tooltip
              side="top"
              align="start"
              label={problem !== null ? `${frame.title}: ${problem}`
                : missingComponents.length
                ? `${frame.title}: ${designMissingComponentsLabel(missingComponents)}`
                : optionsProblem !== null ? `${frame.title}: ${optionsProblem}`
                : designFrameLabelTooltip(identity ?? frame.title, frame)}
            >
            <Button
              type="button"
              variant="accent"
              data-design-frame-label=""
              // A name on the canvas, not a control in a row: no box and no motion.
              className={cn(
                "text-2xxs block max-w-full min-w-0 justify-start overflow-hidden rounded-none border-0 p-0 text-left leading-4 transition-none outline-none hover:bg-transparent",
                (component || missingComponents.length > 0 || optionsProblem !== null || problem !== null) && "flex",
                component
                  ? "text-violet-text"
                  : frameSelected
                  ? "text-[var(--design-selection-stroke)]"
                  : "text-fg3 hover:text-fg2",
              )}
              onPointerDown={(event) => actions.move(event, frame)}
              onDoubleClick={(event) => {
                event.stopPropagation();
                actions.startRename(frame);
              }}
            >
              {component ? <DesignComponentSign kind={component} data-design-component-mark={component} className="size-[11px]" /> : null}
              {problem !== null ? <DesignFrameProblemMark message={problem} /> : null}
              {missingComponents.length ? (
                <DesignFrameProblemMark kind="missing-component" message={designMissingComponentsLabel(missingComponents)} />
              ) : null}
              {optionsProblem !== null ? <DesignFrameProblemMark kind="options-not-applied" message={optionsProblem} /> : null}
              <span
                data-design-frame-name=""
                className="block max-w-full min-w-0 overflow-hidden text-ellipsis"
              >
                {identity ?? frame.title}
              </span>
            </Button>
            </Tooltip>
          )}
          {agentMarks && workspaceId && !playing && renameDraft === null
            ? <DesignAgentFrameMark workspaceId={workspaceId} folder={folder} directory={directory} file={file} selected={hasSelection} /> : null}
        </div>
      ) : null}
      {problem !== null && frame.kind !== "text" ? (
        <DesignFrameLoadError labelled message={problem} onRetry={actions.reload} />
      ) : null}

      {workspaceId && folder ? (
        <DesignFrameRenderSurface
          workspaceId={workspaceId}
          protocolCapability={protocolCapability}
          folder={folder}
          frame={frame}
          active={active}
          playbackSessionId={playbackSessionId}
          onPlaybackStopped={actions.playbackStopped}
          selected={selected && !playing}
          selectedNodeIds={selectedNodeIds}
          // Residency keeps a revalidating frame live only if it
          // already was: it presents its last confirmed generation.
          live={live}
          sourceSurface={sourceSurface}
          sourceReadOnly={!prepared}
          onSourceReady={onSourceReady}
          onSourceUnavailable={onSourceUnavailable}
          onSourceRetired={onSourceRetired}
          theme={theme}
          baseTheme={baseTheme}
          highResolutionTile={tile}
          highResolutionDisabled={tileDisabled}
          designDirectory={directory}
          previewOwner={gpuCanvas ? null : previewOwner}
          previewLevel={previewLevel}
          recorded={gpuCanvas}
        />
      ) : (
        <div className="bg-bg2 text-fg3 flex size-full items-center justify-center text-xs">
          Preparing {frame.title}…
        </div>
      )}

      {workspaceId && !playing && frame.kind !== "text" ? (
        <DesignAgentDraftFrameOverlay
          workspaceId={workspaceId}
          directory={directory}
          frame={frame}
          live={prepared && live}
          active={active}
          theme={theme}
          named={agentMarks}
        />
      ) : null}

      {chromeBelowHover}

      {workspaceId && !playing ? (
        <DesignLayerHoverOverlay
          workspaceId={workspaceId}
          frame={frame.file}
          sourceVersion={frame.sourceVersion}
          selectedNodeIds={selectedNodeIds}
        />
      ) : null}

      {chromeAboveHover}
    </article>
  );
});
