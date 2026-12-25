// ============================================
// COMPONENT: The full panel's parts
// PURPOSE: The full panel shows every property a layer can have, in the calm
//          rows of the style card: its parts, what a layer doesn't have yet,
//          switches, and what is seldom used
// USED IN: DesignStyleEditor, DesignAutoLayoutControls, DesignInspector
// ============================================

import React, { useSyncExternalStore } from "react";

import { cn } from "../../shared/ui/cn";
import { Button, Switch, Tooltip } from "../../shared/ui/primitives";
import { ChevronDown, Minus, Plus } from "./design-icons";
import { DesignCardRow, InspectorIconButton } from "./design-inspector-kit";

/** One part of the panel: its name, then its rows. */
export function DesignPanelGroup({ title, actions, children, ...rest }: {
  title: string;
  actions?: React.ReactNode;
} & Omit<React.HTMLAttributes<HTMLElement>, "title">) {
  return (
    <section aria-label={title} data-design-panel-group={title} {...rest}>
      <div className="zd-panel-head">
        <h3 className="zd-panel-title">{title}</h3>
        {actions ? <div className="flex shrink-0 items-center gap-0.5">{actions}</div> : null}
      </div>
      {children}
    </section>
  );
}

/** The mark that was pressed goes with what it changes, and with it the
 * keyboard: it moves on to the new value, or to the plus that is back. */
function focusChangedRow(mark: HTMLElement, kind: "add" | "remove"): void {
  const panel = mark.closest("[data-design-inspector]");
  const name = mark.closest<HTMLElement>("[data-design-card-row]")?.dataset.designCardRow;
  const group = mark.closest("[data-design-panel-group]");
  if (!panel || !group) return;
  let frames = 60;
  const look = () => {
    if (mark.isConnected && frames-- > 0) return void window.requestAnimationFrame(look);
    if (mark.isConnected || document.activeElement !== document.body) return;
    const row = name ? [...group.querySelectorAll<HTMLElement>("[data-design-card-row]")].find((candidate) => candidate.dataset.designCardRow === name) : group;
    const value = [".zd-inspector-field input:enabled", "input:enabled", "button:enabled"].slice(kind === "add" ? 0 : 2)
      .map((control) => row?.querySelector<HTMLElement>(control)).find(Boolean);
    value?.focus({ preventScroll: true });
    if (value instanceof HTMLInputElement) value.select();
  };
  window.requestAnimationFrame(look);
}

/** The plus that stands where a value will be, or the minus that takes one
 * off the layer again. */
export function DesignPanelMark({ kind, label, disabled, onClick }: { kind: "add" | "remove"; label: string; disabled?: boolean; onClick: () => void }) {
  return (
    <InspectorIconButton label={`${kind === "add" ? "Add" : "Remove"} ${label.toLocaleLowerCase()}`} disabled={disabled} onClick={(event) => {
      focusChangedRow(event.currentTarget, kind);
      onClick();
    }}>
      {kind === "add" ? <Plus /> : <Minus />}
    </InspectorIconButton>
  );
}

/** A property the layer doesn't have: it keeps its place, with a plus. */
export function DesignPanelAddRow({ label, disabled, onAdd }: { label: string; disabled?: boolean; onAdd: () => void }) {
  return <DesignCardRow label={label}><DesignPanelMark kind="add" label={label} disabled={disabled} onClick={onAdd} /></DesignCardRow>;
}

/** Something a layer does or doesn't do. Layers that differ say so. */
export function DesignPanelSwitch({ label, checked, mixed = false, disabled, title, onChange, ...rest }: {
  label: string; checked: boolean; mixed?: boolean; disabled?: boolean; title?: string; onChange: (on: boolean) => void;
} & { [attribute: `data-${string}`]: string | undefined }) {
  return (
    <DesignCardRow label={label} {...rest}>
      {mixed ? <span className="text-fg3">Mixed</span> : null}
      <Tooltip label={title} disabled={!title}>
        <span className="flex pr-1">
          <Switch aria-label={label} checked={!mixed && checked} disabled={disabled} onCheckedChange={onChange} />
        </span>
      </Tooltip>
    </DesignCardRow>
  );
}

const rareOpen = new Set<string>();
const rareListeners = new Set<() => void>();
const watchRare = (listener: () => void) => {
  rareListeners.add(listener);
  return () => void rareListeners.delete(listener);
};

/** The settings of a part that are seldom needed. They open in their place,
 * and stay open for every layer until they are folded again. Folded, a dot
 * says that the layer uses one of them. */
export function DesignPanelRare({ of, used = false, children }: { of: string; used?: boolean; children: React.ReactNode }) {
  const open = useSyncExternalStore(watchRare, () => rareOpen.has(of), () => false);
  const toggle = () => {
    if (!rareOpen.delete(of)) rareOpen.add(of);
    for (const listener of rareListeners) listener();
  };
  return (
    <>
      <Button variant="ghost" size="compact" className="zd-panel-rare" aria-expanded={open} aria-label={`Rarely used: ${of}${used && !open ? ", one is set" : ""}`} onClick={toggle}>
        Rarely used
        {used && !open ? <span data-design-rare-used="" aria-hidden="true" className="bg-fg3 size-1 rounded-full" /> : null}
        <ChevronDown className={cn("text-fg3 transition-transform duration-base ease-move motion-reduce:transition-none", !open && "-rotate-90")} />
      </Button>
      {open ? children : null}
    </>
  );
}
