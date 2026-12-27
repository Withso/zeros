import "./find-highlights.css";

// Matches are painted as ranges over the page, so finding never changes the
// text it searches. The registry belongs to the document and several bars can be
// open at once: each owns only its own ranges.

const MATCH = "zeros-find-match";
const CURRENT = "zeros-find-current";

class OwnedRanges {
  private ranges: readonly AbstractRange[] = [];

  constructor(private readonly name: string, private readonly priority: number) {}

  set(ranges: readonly AbstractRange[]): void {
    const registry = globalThis.CSS?.highlights;
    if (!registry) return;
    const highlight = registry.get(this.name) ?? new Highlight();
    highlight.priority = this.priority;
    for (const range of this.ranges) highlight.delete(range);
    for (const range of ranges) highlight.add(range);
    this.ranges = ranges;
    if (highlight.size) registry.set(this.name, highlight);
    else registry.delete(this.name);
  }
}

export function createFindHighlights() {
  const matches = new OwnedRanges(MATCH, 0);
  const current = new OwnedRanges(CURRENT, 1);
  return {
    /** The current match is several ranges where it wraps over rows. */
    paint(ranges: readonly AbstractRange[], active: readonly AbstractRange[]): void {
      matches.set(ranges);
      current.set(active);
    },
    clear(): void {
      matches.set([]);
      current.set([]);
    },
  };
}
