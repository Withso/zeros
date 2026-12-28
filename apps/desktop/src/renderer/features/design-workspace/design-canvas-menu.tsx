// PURPOSE: The right-click menu of the new Design tab: the layers at that
// place, then what is most often done with what is selected. Every other
// command is one ⌘K away.

import { useRef, type ComponentType, type RefObject } from "react";

import type { MenuAnchor } from "../../shared/ui/menu-anchor";
import {
  ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuLabel, ContextMenuSeparator, ContextMenuShortcut,
} from "../../shared/ui/primitives/context-menu";
import { Braces, BringToFront, Check, Component, Copy, Duplicate, Eye, EyeClosed, Frame, Image, Search, SendToBack, Spline, Type } from "./design-icons";
import { requestAppPalette } from "../../shell/palette-requests";
import { useShortcutText } from "../../state/shortcuts";
import { designCommand, pressDesignKeys } from "./design-palette";
import { DesignComponentSign } from "./design-component-sign";
import type { DesignLayerLabel } from "./design-layer-label";
import { designComponentPartHost } from "./state/design-component-parts";
import type { DesignSelectionHiding } from "./state/design-hide";

export interface DesignCanvasMenuLayer { oid: string; name: string; kind: DesignLayerLabel; instance: boolean }

const LAYER_ICONS: Record<DesignLayerLabel, ComponentType> = { Frame, Text: Type, Image, "Vector Path": Spline };

/** What a right-click selects: a layer that is selected already stays, also
 * when it lies around the one pointed at. */
export function designMenuTarget(input: {
  /** From the deepest layer at the pointer outward. */
  layers: readonly { oid: string }[];
  selected: readonly string[];
  frameSelected: boolean;
  /** With ⌘, always the deepest layer. */
  deepest: boolean;
  /** The layer a part of an instance belongs to; the layer itself otherwise. */
  hostOf: (oid: string) => string;
}): { keep: true } | { keep: false; layer: string | null } {
  const { layers, selected, frameSelected, deepest, hostOf } = input;
  if (!deepest && (frameSelected || layers.some(({ oid }) => selected.includes(oid)))) return { keep: true };
  const layer = layers[0]?.oid ?? null;
  if (!layer || deepest) return { keep: false, layer };
  // Inside an instance a click goes from part to part, and so does this one.
  const host = hostOf(layer), entered = selected.some((oid) => oid !== host && hostOf(oid) === host);
  return { keep: false, layer: entered ? layer : host };
}

interface Row { label: string; Icon: ComponentType; shortcut?: string; run(): void }

export function DesignCanvasMenu({ open, anchor, frame, layers, selected, stands, hiding, canvas, main, onClose, onSelectLayer, onSelectFrame, onMakeComponent, onShowCode, onDuplicateIndependent }: {
  open: boolean;
  anchor: MenuAnchor;
  frame: { title: string };
  layers: readonly DesignCanvasMenuLayer[];
  /** The selected layers of the frame; none for the frame itself. */
  selected: readonly string[];
  /** How they stand in their parent: free ones change places front to back,
   * and those of a row or a column can be put in a frame too. */
  stands: "free" | "flow" | null;
  hiding: DesignSelectionHiding | null;
  canvas: RefObject<HTMLElement>;
  /** The way from an instance to its main component. */
  main: { label: string; open(): void } | null;
  onClose(): void;
  onSelectLayer(oid: string): void;
  onSelectFrame(): void;
  onMakeComponent: (() => void) | null;
  onShowCode: (() => void) | null;
  onDuplicateIndependent: (() => void) | null;
}) {
  const chosen = useRef<(() => void) | null>(null);
  const commandsKeys = useShortcutText("command-palette");
  const command = (id: string, Icon: Row["Icon"], name?: string): Row => {
    const { label, shortcut, press } = designCommand(id);
    return { label: name ?? label, shortcut, Icon, run: () => { if (canvas.current) pressDesignKeys(canvas.current, press); } };
  };
  const groups: Row[][] = [
    [
      command("copy", Copy),
      // A part of an instance is its component's, there is only the one.
      ...(selected.some((oid) => designComponentPartHost(oid) !== oid) ? [] : [command("duplicate", Duplicate)]),
      ...(onDuplicateIndependent ? [{ label: "Duplicate as independent frame", Icon: Duplicate, run: onDuplicateIndependent }] : []),
      ...(hiding ? [command("hide", hiding.hidden ? Eye : EyeClosed, hiding.hidden ? "Show" : "Hide")] : []),
    ],
    stands === "free" || selected.length === 0 ? [command("front", BringToFront), command("back", SendToBack)] : [],
    [
      ...(main ? [{ label: main.label, Icon: Component, run: main.open }] : []),
      ...(onMakeComponent ? [{ label: "Make component", Icon: Component, run: onMakeComponent }] : []),
      ...(stands ? [command("frame-selection", Frame)] : []),
      ...(onShowCode ? [{ label: "Show the code", Icon: Braces, run: onShowCode }] : []),
    ],
    [{ label: "All commands", shortcut: commandsKeys, Icon: Search, run: () => requestAppPalette("commands") }],
  ];
  return (
    <ContextMenu open={open} anchor={anchor} modal={false} onOpenChange={(next) => { if (!next) onClose(); }}>
      <ContextMenuContent data-design-controls data-design-canvas-menu="" aria-label="Design" className="w-64" loop
        onPointerDown={(event) => event.stopPropagation()}
        onCloseAutoFocus={(event) => {
          // A command is a key on the canvas, so the canvas has the keys
          // first. A press elsewhere, as in the chat, has them already.
          event.preventDefault();
          const focused = document.activeElement;
          if (chosen.current || !focused || focused === document.body || canvas.current?.contains(focused))
            canvas.current?.focus({ preventScroll: true });
          chosen.current?.();
        }}>
        <ContextMenuLabel>Layers here</ContextMenuLabel>
        <div className="max-h-56 overflow-y-auto overscroll-contain">
          {layers.map((layer) => {
            const Icon = LAYER_ICONS[layer.kind];
            return (
              <ContextMenuItem key={layer.oid} data-design-menu-layer={layer.oid} aria-current={selected.includes(layer.oid) ? "true" : undefined}
                onSelect={() => { chosen.current = () => onSelectLayer(layer.oid); onClose(); }}>
                {layer.instance ? <DesignComponentSign kind="instance" aria-hidden="true" /> : <Icon />}
                <span className="min-w-0 flex-1 truncate">{layer.name}</span>
                {selected.includes(layer.oid) ? <Check className="ml-auto" /> : null}
              </ContextMenuItem>
            );
          })}
          <ContextMenuItem data-design-menu-layer="" aria-current={selected.length === 0 ? "true" : undefined}
            onSelect={() => { chosen.current = onSelectFrame; onClose(); }}>
            <Frame />
            <span className="min-w-0 flex-1 truncate">{frame.title}</span>
            {selected.length === 0 ? <Check className="ml-auto" /> : null}
          </ContextMenuItem>
        </div>
        {groups.filter((rows) => rows.length > 0).map((rows) => [
          <ContextMenuSeparator key={`${rows[0]!.label}-line`} />,
          ...rows.map(({ label, Icon, shortcut, run }) => (
            <ContextMenuItem key={label} onSelect={() => { chosen.current = run; onClose(); }}>
              <Icon />
              <span className="min-w-0 flex-1 truncate">{label}</span>
              {shortcut ? <ContextMenuShortcut aria-hidden="true">{shortcut}</ContextMenuShortcut> : null}
            </ContextMenuItem>
          )),
        ])}
      </ContextMenuContent>
    </ContextMenu>
  );
}
