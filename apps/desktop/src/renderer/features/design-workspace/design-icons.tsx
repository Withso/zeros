import {
  Adjust as AdjustDrawing, Agent as AgentDrawing, ListTree as ListTreeDrawing, type WonderIcon, type WonderIconProps,
} from "@wonder-design/icons-react";

import { cn } from "../../shared/ui/cn";

/** Icons of the Design tab. They are drawn for a 16px grid and keep that size
 * in controls that scale other glyphs to 12 or 14px. */
const onGrid = (Drawing: WonderIcon) => function DesignIcon({ className, ...props }: WonderIconProps) {
  return <Drawing {...props} size={16} className={cn("zd-design-icon", className)} />;
};

export const Adjust = onGrid(AdjustDrawing);
export const Agent = onGrid(AgentDrawing);
export const ListTree = onGrid(ListTreeDrawing);
