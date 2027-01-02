import * as React from "react";

import { cn } from "@/renderer/shared/ui/cn";
import type { LayoutElement } from "./layout-props";

export interface SurfaceProps extends React.HTMLAttributes<HTMLElement> {
  as?: LayoutElement;
  kind: "canvas" | "raised" | "frame" | "floating" | "sidebar";
}

const SURFACE_CLASSES = {
  canvas:
    "bg-bg1 [--surface-hover:var(--bg1-hover)] [--surface-border:var(--border1)]",
  raised:
    "bg-bg2 [--surface-hover:var(--bg2-hover)] [--surface-border:var(--border2)]",
  // Around the new message box, a grey card in the chat, the small card of a pill.
  frame:
    "bg-frame-bg [--surface-hover:var(--frame-bg-hover)] [--surface-border:var(--border2)]",
  floating:
    "bg-bg3 [--surface-hover:var(--bg3-hover)] [--surface-border:var(--border2)]",
  sidebar:
    "bg-nav-bg [--surface-hover:var(--nav-bg-hover)] [--surface-border:var(--border2)]",
} as const;

/** The floating fill and its bindings as a class string, for the floating
 * family that renders its own element (tooltips, hover cards, toasts). */
export const FLOATING_SURFACE = SURFACE_CLASSES.floating;

/** Paints a surface and binds its descendants' hover/selected fill and border.
 * Use hover:bg-(--surface-hover) and border-(--surface-border) within it. */
const Surface = React.forwardRef<HTMLElement, SurfaceProps>(
  ({ as = "div", kind, className, ...props }, ref) =>
    React.createElement(as, {
      ...props,
      ref,
      "data-surface": kind,
      className: cn(SURFACE_CLASSES[kind], className),
    }),
);
Surface.displayName = "Surface";

export { Surface };
