import {
  Adjust as AdjustDrawing, Agent as AgentDrawing, createWonderIcon, type WonderIcon, type WonderIconProps,
} from "@wonder-design/icons-react";

import { cn } from "../../shared/ui/cn";

/** The 16px drawings keep 2px of air. Without 1px of it they land on whole
 * pixels in the 14px box of a control, at the weight of its other glyphs. */
const onGrid = (Drawing: WonderIcon) => function DesignIcon({ className, ...props }: WonderIconProps) {
  return <Drawing {...props} size={16} viewBox="1 1 14 14" className={cn("overflow-visible", className)} />;
};

/** The set has no layers: two sheets on its grid, with its 1px line. */
const LayersDrawing = createWonderIcon("Layers", {
  16: [["path", { stroke: "currentColor", d: "M3.12 5.04L7 2.81A2 2 0 0 1 9 2.81L12.88 5.04A1.25 1.25 0 0 1 12.88 7.21L9 9.44A2 2 0 0 1 7 9.44L3.12 7.21A1.25 1.25 0 0 1 3.12 5.04ZM4.5 8L3.12 8.79A1.25 1.25 0 0 0 3.12 10.96L7 13.19A2 2 0 0 0 9 13.19L12.88 10.96A1.25 1.25 0 0 0 12.88 8.79L11.5 8" }]],
});

export const Adjust = onGrid(AdjustDrawing);
export const Agent = onGrid(AgentDrawing);
export const Layers = onGrid(LayersDrawing);
