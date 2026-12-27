import React from "react";
import { DESIGN_FRAME_MAX_SIZE } from "@zeros/design-core";

import { popoverBoundaryProps } from "../../shared/ui/popover-boundary";
import { PanelHeader, PanelHeaderTitle, ScrollArea } from "../../shared/ui/primitives";
import { designFramesRow, designSharedValue, type DesignFramesChange } from "./design-frames-arrange";
import { InspectorEditField } from "./design-inspector";
import { DesignPanelClose, DesignSelectionHeader } from "./design-inspector-tabs";
import { DesignCardContext, DesignCardRow, type DesignCalmForm } from "./design-inspector-kit";
import { DesignArrangeActionRows } from "./design-layout-controls";
import type { DesignLayoutAxis } from "./design-layout-values";
import { frameGeometry } from "./design-workspace-overlays";
import type { DesignFrameView } from "./state/design-frame-view";
import { changeDesignFrames, previewDesignFramesChange } from "./state/design-frames-change";

const SIZE_RANGE = { min: 1, max: DESIGN_FRAME_MAX_SIZE };
const GAP_RANGE = { min: 0, max: DESIGN_FRAME_MAX_SIZE };

/** What several selected frames share: their place to each other and their
 * size. Everything else belongs to one frame. */
export function DesignFramesInspector({ workspaceId, frames, disabled, form }: {
  workspaceId: string;
  frames: readonly DesignFrameView[];
  disabled: boolean;
  form: DesignCalmForm;
}) {
  const title = `${frames.length} ${frames.every(({ kind }) => kind === "text") ? "texts" : "frames"}`;
  const files = frames.map(({ file }) => file);
  const placed = frames.map((frame) => ({ file: frame.file, geometry: frameGeometry(frame) }));
  const row = designFramesRow(placed);
  const change = (next: DesignFramesChange) => changeDesignFrames(workspaceId, files, next);
  const field = (label: string, shortLabel: string | undefined, type: "gap" | "size", axis: DesignLayoutAxis, values: readonly number[]) => {
    const shared = designSharedValue(values);
    const preview = (next: DesignFramesChange) => previewDesignFramesChange(workspaceId, files, next);
    const cancel = () => previewDesignFramesChange(workspaceId, files, null);
    return (
      <InspectorEditField
        key={`${files.join()}:${type}:${axis}`}
        row={type === "gap"}
        compact
        whole
        applied
        label={label}
        shortLabel={shortLabel}
        range={type === "gap" ? GAP_RANGE : SIZE_RANGE}
        value={shared ?? ""}
        placeholder={shared === null ? "Mixed" : undefined}
        disabled={disabled}
        onPreview={(value) => { if (value.trim() && Number.isFinite(Number(value))) preview({ type, axis, to: Number(value) }); }}
        onCancelPreview={cancel}
        onCommit={(value) => value.trim() && Number.isFinite(Number(value)) ? change({ type, axis, to: Number(value) }) : Promise.reject(new Error("Enter a finite number."))}
        mixedSteps={shared === null ? {
          preview: (steps) => preview({ type, axis, by: steps }),
          commit: (steps) => { void change({ type, axis, by: steps }); return null; },
          cancel,
        } : undefined}
      />
    );
  };
  return (
    <DesignCardContext.Provider value={form}>
      <aside data-design-inspector="" data-design-frames-inspector="" data-design-inspector-view={form || undefined}
        {...(form === "panel" ? popoverBoundaryProps : null)}
        className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-xl">
        {form === "card" ? (
          <PanelHeader size="panel" divider={false} data-design-card-head="" data-design-inspector-header="">
            <PanelHeaderTitle data-design-inspector-title="">{title}</PanelHeaderTitle>
          </PanelHeader>
        ) : (
          <DesignSelectionHeader type="Frames">
            <span data-design-inspector-title="" className="text-fg1 min-w-0 flex-1 truncate text-xs font-medium">{title}</span>
            <DesignPanelClose workspaceId={workspaceId} />
          </DesignSelectionHeader>
        )}
        <ScrollArea className="min-h-0 flex-1">
          <div className="zd-card-rows">
            <DesignArrangeActionRows spread={frames.length > 2} disabled={disabled}
              onAction={(action) => { if (action.type === "align" || action.type === "distribute") void change(action); }} />
            {row ? field("Gap", undefined, "gap", row.axis, row.gaps) : null}
            <DesignCardRow label="Size">
              {field("Width", "W", "size", "x", frames.map(({ width }) => width))}
              {field("Height", "H", "size", "y", frames.map(({ height }) => height))}
            </DesignCardRow>
          </div>
        </ScrollArea>
      </aside>
    </DesignCardContext.Provider>
  );
}
