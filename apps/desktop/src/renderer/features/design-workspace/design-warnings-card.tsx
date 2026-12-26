// PURPOSE: The warnings of the page in the new Design tab, in the upper right
// corner of the canvas. They are away until a person asks for them with ⌘K.

import React, { useLayoutEffect, useMemo, useRef } from "react";

import type { DesignLintViolationWire } from "../../platform/git";
import { popoverBoundaryProps } from "../../shared/ui/popover-boundary";
import { Button, IconButton, PanelHeader, PanelHeaderActions, PanelHeaderTitle, toast, Tooltip } from "../../shared/ui/primitives";
import { designWarningsBrief, type DesignAgentBrief } from "./design-agent-brief";
import { designCanvasOf, designCardMovesAtOnce, designSurfaceAround, showDesignCard, type DesignCardSurface } from "./design-card-frame";
import { TriangleAlert, X } from "./design-icons";
import { designFrameDisplayName } from "./design-layer-label";
import { designFindingsLabel, designPageWarnings, type DesignWarning } from "./design-lint-summary";
import { showDesignFrame, showDesignLayer } from "./design-palette";
import { errorMessage } from "./design-workspace-error";
import { useDesignWarningsShown, toggleDesignWarnings } from "./state/design-cards";
import { designLayerDisplayName } from "./state/design-component-parts";
import type { DesignFrameView } from "./state/design-frame-view";
import { useDesignRuntimeStore } from "./state/design-runtime-store";
import { useDesignWorkspaceUiStore } from "./state/design-workspace-ui";

interface DesignWarningsCardProps extends DesignCardSurface {
  folder: string;
  directory: string;
  /** The frames of the page in view. */
  frames: readonly DesignFrameView[];
  violations: readonly DesignLintViolationWire[];
  onAskAgent(brief: DesignAgentBrief): void;
}

export function DesignWarningsCard(props: DesignWarningsCardProps) {
  return useDesignWarningsShown(props.workspaceId) ? <ShownWarnings {...props} /> : null;
}

type RuntimeFrames = ReturnType<typeof useDesignRuntimeStore.getState>["byWorkspace"][string]["frames"];

function layerName(frame: DesignFrameView, nodeId: string, frames: readonly DesignFrameView[], runtime: RuntimeFrames | undefined): string | null {
  const left = [...(runtime?.[frame.file]?.snapshot?.tree ?? [])];
  for (let node = left.pop(); node; node = left.pop()) {
    if (node.oid === nodeId) return designLayerDisplayName(frame, node, (file) => frames.find((candidate) => candidate.file === file)?.title);
    left.push(...node.children);
  }
  return null;
}

function ShownWarnings({ workspaceId, folder, directory, frames, violations, active, zoomActionsRef, onAskAgent }: DesignWarningsCardProps) {
  const elementRef = useRef<HTMLDivElement>(null);
  const runtime = useDesignRuntimeStore((state) => state.byWorkspace[workspaceId]?.frames);
  const selected = useDesignWorkspaceUiStore((state) => state.byWorkspace[workspaceId]?.selectedTargets);
  const warnings = useMemo(() => designPageWarnings(violations, frames.map(({ file }) => file)), [violations, frames]);
  const findings = useMemo(() => warnings.flatMap((warning) => warning.findings), [warnings]);

  useLayoutEffect(() => {
    const element = elementRef.current;
    if (!element) return;
    if (!designCardMovesAtOnce()) element.setAttribute("data-entering", "");
    const shown = requestAnimationFrame(() => showDesignCard(element));
    return () => {
      cancelAnimationFrame(shown);
      if (element.contains(document.activeElement)) designCanvasOf(designSurfaceAround(element))?.focus({ preventScroll: true });
    };
  }, []);

  /** Which of its layers is the selected one, or -1. */
  const at = ({ file, layers }: DesignWarning): number => {
    const only = selected?.length === 1 ? selected[0] : undefined;
    return only?.frame === file && only.nodeId ? layers.indexOf(only.nodeId) : -1;
  };
  const show = (warning: DesignWarning) => {
    const layer = warning.layers[(at(warning) + 1) % warning.layers.length], place = { workspaceId, folder, zoomActions: zoomActionsRef };
    void (layer ? showDesignLayer(place, warning.file, layer) : showDesignFrame(place, warning.file))
      .catch((error: unknown) => toast.error("Couldn’t go to that layer", { description: errorMessage(error) }));
  };
  const where = (warning: DesignWarning): string => {
    const frame = frames.find(({ file }) => file === warning.file)!, name = designFrameDisplayName(frame), count = warning.layers.length;
    if (count === 0) return name;
    if (count > 1) return at(warning) < 0 ? `${count} layers in ${name}` : `${at(warning) + 1} of ${count} layers in ${name}`;
    const only = warning.layers[0]!, layer = layerName(frame, only, frames, runtime);
    return runtime?.[warning.file]?.snapshot?.frame.oid === only ? name : layer ? `${layer} in ${name}` : `1 layer in ${name}`;
  };

  /** The arrow keys go along the list. The selected layer never hears them here. */
  const walk = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!event.key.startsWith("Arrow")) return;
    event.preventDefault();
    event.stopPropagation();
    const by = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    const lines = [...event.currentTarget.querySelectorAll<HTMLElement>("[data-design-warning]")];
    if (by) lines[lines.indexOf(document.activeElement as HTMLElement) + by]?.focus();
  };

  return (
    <div
      ref={elementRef}
      role="region"
      aria-label="Warnings"
      data-aside=""
      data-design-card="warnings"
      data-design-controls=""
      {...popoverBoundaryProps}
      className="zd-design-card bg-bg1 absolute flex flex-col overflow-hidden"
    >
      <PanelHeader size="panel" divider={false}>
        <PanelHeaderTitle>{findings.length ? designFindingsLabel(findings) : "Warnings"}</PanelHeaderTitle>
        <PanelHeaderActions>
          <Tooltip label="Close">
            <IconButton label="Close Warnings" onClick={() => toggleDesignWarnings(workspaceId)}><X /></IconButton>
          </Tooltip>
        </PanelHeaderActions>
      </PanelHeader>
      {warnings.length ? (
        <>
          <div data-design-warnings="" className="zd-design-warnings flex min-h-0 flex-col gap-0.5 px-1 pb-1" onKeyDown={walk}>
            {warnings.map((warning) => {
              const current = at(warning) >= 0;
              return (
                <Button
                  key={warning.key}
                  type="button"
                  variant="ghost"
                  disabled={!active}
                  data-design-warning={warning.severity}
                  aria-current={current || undefined}
                  className={`h-auto w-full items-start justify-start gap-2 rounded-lg px-2 py-1.5 text-left font-normal whitespace-normal ${current ? "bg-selected-bg" : ""}`}
                  onClick={() => show(warning)}
                >
                  <TriangleAlert className={`mt-0.5 size-3.5 shrink-0 ${warning.severity === "error" ? "text-red-text" : "text-yellow-text"}`} aria-hidden="true" />
                  <span className="min-w-0 flex-1">
                    <span className="text-fg1 block truncate text-xs leading-4.5">
                      {warning.severity === "error" ? <span className="sr-only">Error: </span> : null}{warning.title}
                    </span>
                    <span className="text-3xxs text-fg3 block truncate leading-4 tabular-nums">{where(warning)}</span>
                    <span className="text-3xxs text-fg2 mt-0.5 block break-words leading-4">{warning.detail}</span>
                  </span>
                </Button>
              );
            })}
          </div>
          <div className="border-border1 flex shrink-0 border-t p-2">
            <Button size="compact" variant="secondary" className="flex-1" disabled={!active} onClick={() => onAskAgent(designWarningsBrief(directory, findings))}>
              {findings.length === 1 ? "Ask agent to fix it" : "Ask agent to fix all"}
            </Button>
          </div>
        </>
      ) : <p className="text-fg3 px-3 pb-3 text-xs">Nothing to fix on this page</p>}
    </div>
  );
}
