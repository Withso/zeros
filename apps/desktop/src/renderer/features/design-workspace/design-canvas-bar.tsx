// PURPOSE: The bar of the new Design tab: the four things a person draws with,
// the rest behind a plus. Asking the agent turns it into the chat box.

import React, { useCallback, useEffect, useRef, useState } from "react";

import { SOFT_EASE } from "../../shared/ui/motion/soft-motion";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuShortcut, DropdownMenuTrigger, Toolbar,
} from "../../shared/ui/primitives";
import { DesignDrawingTools, type DesignDrawingTool } from "./design-canvas-controls";
import { AppWindow, Hand, MousePointer2, Plus, StickyNote } from "./design-icons";
import { DesignToolbarButton } from "./design-inspector-kit";

const OPEN_MS = 260, CLOSE_MS = 180, RISE_MS = 150, FADE_MS = 120, WORDS_AFTER_MS = 80;
/** Past the edges, so that the shadow is there from the first picture on. */
const WHOLE = "inset(-48px round 18px)";

const MORE = [
  { tool: "hand", label: "Hand", shortcut: "H", Icon: Hand },
  { tool: "note", label: "Note", shortcut: "⇧N", Icon: StickyNote },
  { tool: "live", label: "Live page", shortcut: undefined, Icon: AppWindow },
] as const;

type Tool = DesignDrawingTool | "select" | (typeof MORE)[number]["tool"];

export function DesignCanvasBar({ activeTool, activateTool, disabled, creatingFrame, itemsUnavailable, presets, focusCanvas, asking, askUnavailable, onAsk, setAskSlot }: {
  activeTool: string;
  activateTool(tool: Tool): void;
  disabled: boolean;
  creatingFrame: boolean;
  /** Why notes and live pages can't be added now. */
  itemsUnavailable?: string | null;
  presets?: React.ReactNode;
  focusCanvas(): void;
  /** The chat box stands in place of the bar. */
  asking: boolean;
  askUnavailable?: string;
  onAsk(): void;
  setAskSlot(slot: HTMLDivElement | null): void;
}) {
  const bar = useRef<HTMLDivElement>(null);
  /** How large the chat box was last, and whether more than its one line was there. */
  const box = useRef<{ width: number; height: number; whole: boolean } | null>(null);
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  const slotRef = useCallback((element: HTMLDivElement | null) => {
    setSlot(element);
    setAskSlot(element);
  }, [setAskSlot]);

  // The chat lends its box a moment after the place for it is there. It has
  // its full size at once and is only uncovered, so a letter typed meanwhile
  // is at its place.
  useEffect(() => {
    if (!slot) return;
    let growing: Animation | null = null;
    const grow = (at = 0) => {
      const from = bar.current, to = slot.firstElementChild;
      if (!from || !to) return;
      const still = reducedMotion(), size = { width: slot.offsetWidth, height: slot.offsetHeight };
      box.current = { ...size, whole: isWhole(slot) };
      growing = slot.animate(still ? [{ opacity: 0 }, { opacity: 1 }] : [{ clipPath: barIn(size, from) }, { clipPath: WHOLE }],
        { duration: still ? FADE_MS : OPEN_MS, easing: still ? "linear" : SOFT_EASE });
      growing.currentTime = at;
      if (!still && !at) for (const words of to.children)
        // Up to its own value: some of it is only there while something is dragged in.
        words.animate([{ opacity: 0, offset: 0 }], { duration: OPEN_MS - WORDS_AFTER_MS, delay: WORDS_AFTER_MS, fill: "backwards" });
    };
    const lent = new MutationObserver(() => {
      if (!slot.firstElementChild) return;
      lent.disconnect();
      grow();
    });
    if (slot.firstElementChild) grow();
    else lent.observe(slot, { childList: true });
    // Empty it is one line. The first letter brings the row with the model and
    // the settings, and the line rises to its place above it.
    const sizes = new ResizeObserver(() => {
      const before = box.current, height = slot.offsetHeight;
      if (!height || !before) return;
      box.current = { width: slot.offsetWidth, height, whole: isWhole(slot) };
      const by = height - before.height;
      if (box.current.whole === before.whole || !by || reducedMotion()) return;
      if (growing?.playState === "running") {
        const at = Number(growing.currentTime);
        growing.cancel();
        grow(at);
      } else slot.animate([{ translate: `0 ${by}px`, clipPath: `inset(-48px -48px ${Math.max(0, by)}px round 18px)` }, { translate: "0 0", clipPath: WHOLE }],
        { duration: RISE_MS, easing: SOFT_EASE });
    });
    sizes.observe(slot);
    return () => {
      lent.disconnect();
      sizes.disconnect();
    };
  }, [slot]);

  // The box itself is back in the chat at once. Its ground becomes the bar's.
  const ground = useRef<HTMLDivElement>(null);
  const asked = useRef(asking);
  useEffect(() => {
    const closed = asked.current && !asking, size = box.current, from = bar.current;
    asked.current = asking;
    if (!closed || !size || !from) return;
    const still = reducedMotion();
    from.animate([{ opacity: 0 }, { opacity: 1 }], { duration: FADE_MS, delay: still ? 0 : CLOSE_MS - FADE_MS, fill: "backwards" });
    if (still || !ground.current) return;
    Object.assign(ground.current.style, { width: `${size.width}px`, height: `${size.height}px` });
    ground.current.animate([{ visibility: "visible", clipPath: WHOLE }, { visibility: "visible", clipPath: barIn(size, from) }],
      { duration: CLOSE_MS, easing: SOFT_EASE });
  }, [asking]);

  // A key that takes a drawing tool brings its bar back, with the sizes of a
  // new frame. What was written waits in the chat.
  const toolBefore = useRef(activeTool);
  useEffect(() => {
    const taken = toolBefore.current !== activeTool;
    toolBefore.current = activeTool;
    if (taken && asking && activeTool !== "select" && activeTool !== "hand") onAsk();
  }, [activeTool, asking, onAsk]);

  const other = MORE.find(({ tool }) => tool === activeTool), chosen = useRef<Tool | "ask" | null>(null);
  return (
    <>
      {asking ? (
        // The chat's composer renders in here; the canvas treats it as chrome.
        <div ref={slotRef} data-design-controls="" data-design-canvas-ask="" className="zd-design-ask-slot zd-design-ask-bar pointer-events-auto absolute" />
      ) : null}
      <div data-design-canvas-tools-rail="" className="zd-design-tools-rail pointer-events-none absolute flex" {...(asking ? { inert: "", "data-asking": "" } : {})}>
        <div className="relative">
          <div ref={ground} aria-hidden="true" className="zd-design-bar-ground" />
          <Toolbar ref={bar} data-design-controls role="toolbar" aria-label="Canvas tools"
            className="zd-design-floating-toolbar zd-canvas-toolbar zd-design-bar pointer-events-auto relative">
            {/* Color says that the next press draws, so the arrow and the hand stay grey. */}
            <DesignToolbarButton label="Select" shortcut="V" tooltipSide="top" pressed={activeTool === "select"}
              aria-keyshortcuts="V" onClick={() => activateTool("select")}>
              <MousePointer2 />
            </DesignToolbarButton>
            <DesignDrawingTools activeTool={activeTool} activateTool={activateTool} disabled={disabled} creatingFrame={creatingFrame} />
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <DesignToolbarButton label="More tools" tooltip={other ? other.label : "More tools"} shortcut={other?.shortcut}
                  tooltipSide="top" tool={other?.tool !== "hand"} disabled={disabled} data-active={other ? "" : undefined} data-design-more-tools="">
                  {other ? <other.Icon /> : <Plus />}
                </DesignToolbarButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent side="top" align="center" sideOffset={8} className="w-44" onCloseAutoFocus={(event) => {
                event.preventDefault();
                focusCanvas();
                const tool = chosen.current;
                chosen.current = null;
                if (tool === "ask") onAsk();
                else if (tool) activateTool(tool);
              }}>
                <DropdownMenuItem disabledReason={askUnavailable} onSelect={() => { chosen.current = "ask"; }}>
                  Ask agent
                  <DropdownMenuShortcut>⌘L</DropdownMenuShortcut>
                </DropdownMenuItem>
                {MORE.map(({ tool, label, shortcut }) => (
                  <React.Fragment key={tool}>
                    {tool === "note" && itemsUnavailable ? <DropdownMenuLabel>{itemsUnavailable}</DropdownMenuLabel> : null}
                    <DropdownMenuItem disabled={tool !== "hand" && Boolean(itemsUnavailable)} onSelect={() => { chosen.current = tool; }}>
                      {label}
                      {shortcut ? <DropdownMenuShortcut>{shortcut}</DropdownMenuShortcut> : null}
                    </DropdownMenuItem>
                  </React.Fragment>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          </Toolbar>
          {presets}
        </div>
      </div>
    </>
  );
}

const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const isWhole = (slot: HTMLElement) =>
  Boolean(slot.querySelector<HTMLElement>('[data-slot="prompt-input-toolbar"]')?.offsetHeight);

/** The bar's outline inside the larger box, both in the middle and at the
 * same bottom edge. */
function barIn(box: { width: number; height: number }, bar: HTMLElement): string {
  const side = Math.max(0, (box.width - bar.offsetWidth) / 2);
  return `inset(${Math.max(0, box.height - bar.offsetHeight)}px ${side}px 0px ${side}px round 12px)`;
}
