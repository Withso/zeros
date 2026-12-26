import { useVirtualizer } from "@tanstack/react-virtual";
import { Check, ChevronDown } from "./design-icons";
import React, { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button, Input, ListRow, Popover, PopoverContent, PopoverTrigger } from "../../shared/ui/primitives";

import { designRuntimeLayerLabel } from "./design-layer-label";
import { DesignLayerDisclosure, LayerTypeIcon } from "./design-workspace-sidebar-panels";

interface FramePickerProps {
  label?: string;
  items: readonly { id: string; title: string; depth?: number; tag?: string }[];
  value: string;
  onChange: (id: string, additive?: boolean) => void;
}

const ROW_HEIGHT = 28;
const VIEW_ROWS = 10;

/** Mount just the visible rows. Searching and navigation never request a
 * frame from the host until the user actually selects it. */
export function DesignFrameList({ items, value, onChange, embedded, layers }: FramePickerProps & {
  embedded?: boolean;
  layers?: boolean;
}) {
  const choose = (id: string, shift: boolean) => layers && shift ? onChange(id, true) : onChange(id);
  const search = layers ? "Search layers" : "Search frames";
  const id = useId();
  const viewport = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(() => Math.max(0, items.findIndex(item => item.id === value)));
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const parents = useMemo(() => {
    const ids = new Set<string>();
    if (layers) items.forEach((item, index) => {
      if ((items[index + 1]?.depth ?? 0) > (item.depth ?? 0)) ids.add(item.id);
    });
    return ids;
  }, [items, layers]);
  const matches = useMemo(() => {
    const text = query.trim().toLowerCase();
    if (text) return items.filter(item => [item.title, item.id, item.tag].some(part => part?.toLowerCase().includes(text)));
    if (!layers || !collapsed.size) return items;
    let hiddenBelow = Infinity;
    return items.filter(item => {
      const depth = item.depth ?? 0;
      if (depth > hiddenBelow) return false;
      hiddenBelow = collapsed.has(item.id) ? depth : Infinity;
      return true;
    });
  }, [items, query, layers, collapsed]);
  const toggle = (id: string, index: number) => {
    setCursor(index);
    setCollapsed(previous => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const current = Math.min(matches.length - 1, cursor);
  const list = useVirtualizer({
    count: matches.length,
    getScrollElement: () => viewport.current,
    estimateSize: () => ROW_HEIGHT,
    initialOffset: () => Math.max(0, current - 4) * ROW_HEIGHT,
    overscan: 3,
  });
  useLayoutEffect(() => {
    if (!embedded || query || !value) return;
    const index = matches.findIndex(item => item.id === value);
    if (index < 0) return;
    setCursor(index);
    list.scrollToIndex(index, { align: "auto" });
  }, [embedded, matches, list, query, value]);
  const visible = list.getVirtualItems();
  return (
    <>
      <Input autoFocus={!embedded} role="combobox" aria-label={search} placeholder={search + "…"}
        aria-haspopup={layers ? "tree" : "listbox"} aria-controls={id} aria-expanded aria-autocomplete="list"
        aria-activedescendant={visible.some(row => row.index === current) ? id + "-" + current : undefined}
        value={query} onChange={event => {
          setQuery(event.target.value);
          setCursor(0);
          if (viewport.current) viewport.current.scrollTop = 0;
        }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || current < 0) return;
          const active = matches[current]!;
          if (layers && !query && (event.key === "ArrowLeft" || event.key === "ArrowRight") &&
              parents.has(active.id) && collapsed.has(active.id) === (event.key === "ArrowRight")) {
            event.preventDefault();
            toggle(active.id, current);
            return;
          }
          if (event.key === "Enter") {
            event.preventDefault();
            choose(matches[current]!.id, event.shiftKey);
            return;
          }
          const next = event.key === "ArrowDown" ? current + 1 : event.key === "ArrowUp" ? current - 1
            : event.key === "PageDown" ? current + VIEW_ROWS : event.key === "PageUp" ? current - VIEW_ROWS
            : !query && event.key === "Home" ? 0 : !query && event.key === "End" ? matches.length - 1 : null;
          if (next === null) return;
          event.preventDefault();
          const index = Math.min(Math.max(0, next), matches.length - 1);
          setCursor(index);
          list.scrollToIndex(index, { align: "auto" });
        }} />
      <div id={id} role={layers ? "tree" : "listbox"} aria-label={layers ? "Layers" : "Frames"} ref={viewport} className={embedded ? "mt-1 min-h-0 flex-1 overflow-y-auto overscroll-contain" : "mt-1 max-h-70 overflow-y-auto overscroll-contain"}>
        <div style={{ height: list.getTotalSize(), paddingTop: visible[0]?.start ?? 0 }}>
          {visible.map(({ index }) => {
            const item = matches[index]!;
            const branch = !query && parents.has(item.id);
            const depth = query ? 0 : item.depth ?? 0;
            return (
              <ListRow variant="panel" size="sm" key={item.id} role={layers ? "treeitem" : "option"} id={id + "-" + index} tabIndex={-1}
                aria-selected={item.id === value} aria-setsize={layers ? undefined : matches.length} aria-posinset={layers ? undefined : index + 1}
                aria-level={layers ? depth + 1 : undefined} aria-expanded={branch ? !collapsed.has(item.id) : undefined}
                className={current === index ? "bg-selected-bg" : undefined}
                onMouseDown={event => event.preventDefault()} onClick={event => {
                  if (branch && (event.target as Element).closest("[data-layer-disclosure]")) toggle(item.id, index);
                  else choose(item.id, event.shiftKey);
                }}>
                {layers && (
                  <span className="text-fg3 flex shrink-0 items-center gap-1 [&>svg]:size-3.5" style={{ marginInlineStart: Math.min(depth, 8) * 12 }}>
                    {branch ? <DesignLayerDisclosure open={!collapsed.has(item.id)} /> : <span className="size-3" />}
                    <LayerTypeIcon label={designRuntimeLayerLabel({ tag: item.tag ?? "" })} />
                  </span>
                )}
                <span className="min-w-0 flex-1 truncate">{item.title || item.id}</span>
                {item.id === value && <Check aria-hidden className="size-3.5" />}
              </ListRow>
            );
          })}
        </div>
      </div>
      {!matches.length && <div role="status" className="text-fg2 p-2 text-xs">{layers ? "No matching layers" : "No matching frames"}</div>}
    </>
  );
}

export function DesignFramePicker(props: FramePickerProps) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="secondary" aria-label="Frame" className="min-w-0 max-w-40">
          <span className="truncate">{props.label || props.items.find(item => item.id === props.value)?.title || props.value}</span>
          <ChevronDown aria-hidden />
        </Button>
      </PopoverTrigger>
      <PopoverContent aria-label="Choose frame" align="start" className="w-72 p-1">
        <DesignFrameList {...props} onChange={id => { setOpen(false); props.onChange(id); }} />
      </PopoverContent>
    </Popover>
  );
}
