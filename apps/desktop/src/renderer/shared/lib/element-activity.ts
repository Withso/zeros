import { isElementActuallyVisible } from "./element-visibility";

/** Display work belongs to a visible, focused window. Request deadlines and
 * native lifecycle work must not use this presentation-only gate. */
export function documentIsForeground(): boolean {
  return typeof document === "undefined" || (document.visibilityState !== "hidden" &&
    (typeof document.hasFocus !== "function" || document.hasFocus()));
}

export function observeForeground(changed: () => void): () => void {
  if (typeof document === "undefined" || typeof window === "undefined") return () => {};
  const page = document, host = window;
  page.addEventListener("visibilitychange", changed);
  host.addEventListener("focus", changed);
  host.addEventListener("blur", changed);
  return () => {
    page.removeEventListener("visibilitychange", changed);
    host.removeEventListener("focus", changed);
    host.removeEventListener("blur", changed);
  };
}

/** Opt-in Local observation. The caller owns request sharing and late replies;
 * this owns only the foreground timer and refresh-on-return boundary. */
export function pollWhileForeground(poll: () => void, intervalMs: number): () => void {
  let timer: ReturnType<typeof setInterval> | undefined;
  let disposed = false;
  const stop = () => { if (timer !== undefined) clearInterval(timer); timer = undefined; };
  const resume = () => {
    stop();
    if (disposed || !documentIsForeground()) return;
    poll();
    timer = setInterval(() => {
      if (documentIsForeground()) poll();
      else stop();
    }, intervalMs);
  };
  const unwatch = observeForeground(resume);
  resume();
  return () => { disposed = true; stop(); unwatch(); };
}

type Entry = { listeners: Set<(active: boolean) => void>; intersects: boolean; active?: boolean };
const entries = new Map<Element, Entry>();
let intersection: IntersectionObserver | undefined;
let mutations: MutationObserver | undefined;
let unwatch: (() => void) | undefined;
let walkQueued = false;

const isActive = (element: Element, entry: Entry, foreground: boolean) =>
  foreground && entry.intersects && isElementActuallyVisible(element);

function refresh(force = false) {
  const foreground = documentIsForeground();
  for (const [element, entry] of entries) {
    const active = isActive(element, entry, foreground);
    if (!force && entry.active === active) continue;
    entry.active = active;
    for (const changed of [...entry.listeners]) changed(active);
  }
}

function watchAncestors() {
  if (!mutations) return;
  mutations.disconnect();
  const ancestors = new Set<Element>();
  for (const element of entries.keys()) {
    for (let node: Element | null = element; node; node = node.parentElement) {
      if (ancestors.has(node)) break;
      ancestors.add(node);
      // Watch visibility owners, never descendant text or animated tiles.
      mutations.observe(node, { attributes: true, attributeFilter: ["class", "style", "hidden", "inert"] });
    }
  }
}

/** Rows that come or go together share one walk of their parents. */
function queueWalk() {
  if (!mutations || walkQueued) return;
  walkQueued = true;
  queueMicrotask(() => {
    walkQueued = false;
    if (!entries.size) return;
    watchAncestors();
    // A parent can have changed before the walk reached it.
    refresh();
  });
}

/** Shared event-driven visibility for display work, wherever its workspace
 * runs. No polling and no per-frame layout reads. An element is answered at
 * once: its first paint waits neither for an IO delivery nor for the walk of
 * its parents. Off-screen and retained-hidden transitions disarm ongoing work. */
export function observeElementActivity(element: Element, changed: (active: boolean) => void): () => void {
  if (!entries.size) {
    unwatch = observeForeground(() => refresh(true));
    if (typeof IntersectionObserver !== "undefined") intersection = new IntersectionObserver(records => {
      for (const record of records) {
        const entry = entries.get(record.target);
        if (entry) entry.intersects = record.isIntersecting;
      }
      refresh();
    });
    if (typeof MutationObserver !== "undefined") mutations = new MutationObserver(() => refresh());
  }
  let entry = entries.get(element);
  if (!entry) {
    entry = { listeners: new Set(), intersects: true };
    entries.set(element, entry);
    intersection?.observe(element);
    queueWalk();
  }
  entry.listeners.add(changed);
  changed(entry.active ??= isActive(element, entry, documentIsForeground()));
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    entry.listeners.delete(changed);
    if (!entry.listeners.size) {
      entries.delete(element);
      intersection?.unobserve(element);
      queueWalk();
    }
    if (entries.size) return;
    intersection?.disconnect(); intersection = undefined;
    mutations?.disconnect(); mutations = undefined;
    unwatch?.(); unwatch = undefined;
  };
}
