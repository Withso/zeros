import React, { useContext } from "react";

import { DesignColorField } from "./design-color-picker";
import { DesignCardContext, DesignCardRow, InspectorSection } from "./design-inspector-kit";
import { DesignPanelGroup } from "./design-style-panel";

interface DesignCanvasBackgroundEditorProps {
  value: string;
  disabled?: boolean;
  onPreview: (value: string) => void;
  onCancelPreview: () => void;
  onCommit: (value: string) => void;
}

/** With nothing selected the inspector edits the canvas itself: one Figma
 * "Page" color row (swatch, hex and opacity). */
export function DesignCanvasBackgroundEditor({
  value,
  disabled = false,
  onPreview,
  onCancelPreview,
  onCommit,
}: DesignCanvasBackgroundEditorProps) {
  const field = (
    <DesignColorField
      value={value}
      label="Canvas background"
      disabled={disabled}
      onPreview={onPreview}
      onCancelPreview={onCancelPreview}
      onCommit={onCommit}
    />
  );
  return useContext(DesignCardContext) ? (
    <DesignPanelGroup title="Canvas" data-design-canvas-background=""><DesignCardRow label="Color">{field}</DesignCardRow></DesignPanelGroup>
  ) : <InspectorSection title="Background" data-design-canvas-background="">{field}</InspectorSection>;
}
