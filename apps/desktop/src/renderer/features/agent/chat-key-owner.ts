/** Whether a key pressed at `target` is meant for this chat: in its pane, in its
 * composer while the Design canvas shows it, or with nothing focused, the usual
 * state after reading the transcript. */
export function chatOwnsKey(target: EventTarget | null, scroller: HTMLElement | null, composerSlot: HTMLElement | null): boolean {
  const pane = scroller?.closest("[data-pane-root]") ?? scroller?.closest(".zeros-agent-surface");
  if (!pane || !(target instanceof Node)) return false;
  return target === document.body || target === document.documentElement || pane.contains(target) || !!composerSlot?.contains(target);
}
