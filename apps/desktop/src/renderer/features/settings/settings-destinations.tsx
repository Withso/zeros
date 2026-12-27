import { useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from "react";

const destinations = (list: HTMLElement) =>
  [...list.querySelectorAll<HTMLButtonElement>("[data-settings-destination]:enabled")];

// While moving through the list, Tab must leave from the focused row in either
// direction. On re-entry use the open page, even if its row arrived late.
function syncTabStop(list: HTMLElement, focused: EventTarget | null) {
  const rows = destinations(list);
  const stop = rows.find(row => row === focused)
    ?? rows.find(row => row.getAttribute("aria-current") === "page")
    ?? rows[0];
  for (const row of rows) {
    const index = row === stop ? 0 : -1;
    if (row.tabIndex !== index) row.tabIndex = index;
  }
}

function moveFocus(event: KeyboardEvent<HTMLDivElement>) {
  if (event.defaultPrevented || event.nativeEvent.isComposing ||
    event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const { key, currentTarget } = event;
  if (key !== "ArrowUp" && key !== "ArrowDown" && key !== "Home" && key !== "End") return;
  const rows = destinations(currentTarget);
  const index = rows.findIndex(row => row === event.target && row === row.ownerDocument.activeElement);
  if (index < 0) return;
  event.preventDefault();
  const next = key === "Home" ? rows[0] : key === "End" ? rows.at(-1)
    : rows[index + (key === "ArrowDown" ? 1 : -1)];
  next?.focus({ preventScroll: true });
  next?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
}

export function SettingsDestinations({ children }: { children: ReactNode }) {
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (list.current) syncTabStop(list.current, list.current.ownerDocument.activeElement);
  });
  return (
    <div ref={list} role="toolbar" aria-label="Settings pages" aria-orientation="vertical"
      className="flex shrink-0 flex-col" onKeyDown={moveFocus}
      onFocus={event => syncTabStop(event.currentTarget, event.target)}
      onBlur={event => syncTabStop(event.currentTarget, event.relatedTarget)}>
      {children}
    </div>
  );
}
