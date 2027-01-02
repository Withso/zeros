import { vi } from "vitest";

/** Clicks a card's button a second from now. A card takes no answer in its first moment (card-arming.test.ts). */
export function clickLater(element: HTMLElement): void {
  const now = performance.now.bind(performance);
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now() + 1_000);
  try { element.click(); } finally { clock.mockRestore(); }
}
