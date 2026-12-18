import { useVirtualizer } from "@tanstack/react-virtual";
import { Check, ChevronDown } from "lucide-react";
import React, { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button, Input, ListRow, Popover, PopoverContent, PopoverTrigger } from "../../shared/ui/primitives";

interface FramePickerProps {
  label?: string;
  items: readonly { id: string; title: string }[];
  value: string;
  onChange: (id: string) => void;
}

const ROW_HEIGHT = 28;
const VIEW_ROWS = 10;

/** Mount just the visible rows. Searching and navigation never request a
 * frame from the host until the user actually selects it. */
export function DesignFrameList({ items, value, onChange, embedded }: FramePickerProps & { embedded?: boolean }) {
  const id = useId();
  const viewport = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(() => Math.max(0, items.findIndex(item => item.id === value)));
  const matches = useMemo(() => {
    const text = query.trim().toLowerCase();
    return text ? items.filter(item => item.title.toLowerCase().includes(text) || item.id.toLowerCase().includes(text)) : items;
  }, [items, query]);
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
    const index = items.findIndex(item => item.id === value);
    if (index < 0) return;
    setCursor(index);
    list.scrollToIndex(index, { align: "auto" });
  }, [embedded, items, list, query, value]);
  const visible = list.getVirtualItems();
  return (
    <>
      <Input autoFocus={!embedded} role="combobox" aria-label="Search frames" placeholder="Search frames…"
        aria-controls={id} aria-expanded aria-autocomplete="list"
        aria-activedescendant={visible.some(row => row.index === current) ? id + "-" + current : undefined}
        value={query} onChange={event => {
          setQuery(event.target.value);
          setCursor(0);
          if (viewport.current) viewport.current.scrollTop = 0;
        }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || current < 0) return;
          if (event.key === "Enter") {
            event.preventDefault();
            onChange(matches[current]!.id);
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
      <div id={id} role="listbox" aria-label="Frames" ref={viewport} className={embedded ? "mt-1 min-h-0 flex-1 overflow-y-auto overscroll-contain" : "mt-1 max-h-70 overflow-y-auto overscroll-contain"}>
        <div style={{ height: list.getTotalSize(), paddingTop: visible[0]?.start ?? 0 }}>
          {visible.map(({ index }) => {
            const item = matches[index]!;
            return (
              <ListRow variant="panel" size="sm" key={item.id} role="option" id={id + "-" + index} tabIndex={-1}
                aria-selected={item.id === value} aria-setsize={matches.length} aria-posinset={index + 1}
                className={current === index ? "bg-selected-bg" : undefined}
                onMouseDown={event => event.preventDefault()} onClick={() => onChange(item.id)}>
                <span className="min-w-0 flex-1 truncate">{item.title || item.id}</span>
                {item.id === value && <Check aria-hidden className="size-3.5" />}
              </ListRow>
            );
          })}
        </div>
      </div>
      {!matches.length && <div role="status" className="text-fg2 p-2 text-xs">No matching frames</div>}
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
