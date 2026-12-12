// Note pill colours, one complete class set per pick colour so Tailwind sees
// every class at build time (never assembled at runtime). A pill is its pick
// colour's 25% tint with words in the matching -text token; it lights to 40%
// while its pick is lit on the page. `mark` is the solid swatch for the notes
// list and pin cards; `region` draws a region's box over the page. Pairings
// are in styles/policy/contrast-contract.json.

export interface AnnotatePillClasses {
  rest: string;
  lit: string;
  mark: string;
  /** A region's box on the page: its border, the dashed outline where a
   * moving region was, the tint while it is dragged out, and the tint while
   * its pill is lit. */
  region: { border: string; ghost: string; draft: string; lit: string };
}

export const ANNOTATE_PILL_CLASSES: readonly AnnotatePillClasses[] = [
  {
    rest: "bg-annotate-1/25 text-annotate-1-text",
    lit: "bg-annotate-1/40 text-annotate-1-text",
    mark: "bg-annotate-1",
    region: {
      border: "border-annotate-1",
      ghost: "border-annotate-1/55",
      draft: "border-annotate-1 bg-annotate-1/6",
      lit: "bg-annotate-1/15",
    },
  },
  {
    rest: "bg-annotate-2/25 text-annotate-2-text",
    lit: "bg-annotate-2/40 text-annotate-2-text",
    mark: "bg-annotate-2",
    region: {
      border: "border-annotate-2",
      ghost: "border-annotate-2/55",
      draft: "border-annotate-2 bg-annotate-2/6",
      lit: "bg-annotate-2/15",
    },
  },
  {
    rest: "bg-annotate-3/25 text-annotate-3-text",
    lit: "bg-annotate-3/40 text-annotate-3-text",
    mark: "bg-annotate-3",
    region: {
      border: "border-annotate-3",
      ghost: "border-annotate-3/55",
      draft: "border-annotate-3 bg-annotate-3/6",
      lit: "bg-annotate-3/15",
    },
  },
  {
    rest: "bg-annotate-4/25 text-annotate-4-text",
    lit: "bg-annotate-4/40 text-annotate-4-text",
    mark: "bg-annotate-4",
    region: {
      border: "border-annotate-4",
      ghost: "border-annotate-4/55",
      draft: "border-annotate-4 bg-annotate-4/6",
      lit: "bg-annotate-4/15",
    },
  },
  {
    rest: "bg-annotate-5/25 text-annotate-5-text",
    lit: "bg-annotate-5/40 text-annotate-5-text",
    mark: "bg-annotate-5",
    region: {
      border: "border-annotate-5",
      ghost: "border-annotate-5/55",
      draft: "border-annotate-5 bg-annotate-5/6",
      lit: "bg-annotate-5/15",
    },
  },
  {
    rest: "bg-annotate-6/25 text-annotate-6-text",
    lit: "bg-annotate-6/40 text-annotate-6-text",
    mark: "bg-annotate-6",
    region: {
      border: "border-annotate-6",
      ghost: "border-annotate-6/55",
      draft: "border-annotate-6 bg-annotate-6/6",
      lit: "bg-annotate-6/15",
    },
  },
  {
    rest: "bg-annotate-7/25 text-annotate-7-text",
    lit: "bg-annotate-7/40 text-annotate-7-text",
    mark: "bg-annotate-7",
    region: {
      border: "border-annotate-7",
      ghost: "border-annotate-7/55",
      draft: "border-annotate-7 bg-annotate-7/6",
      lit: "bg-annotate-7/15",
    },
  },
  {
    rest: "bg-annotate-8/25 text-annotate-8-text",
    lit: "bg-annotate-8/40 text-annotate-8-text",
    mark: "bg-annotate-8",
    region: {
      border: "border-annotate-8",
      ghost: "border-annotate-8/55",
      draft: "border-annotate-8 bg-annotate-8/6",
      lit: "bg-annotate-8/15",
    },
  },
];

export function annotatePillClasses(colorIndex: number): AnnotatePillClasses {
  const count = ANNOTATE_PILL_CLASSES.length;
  const index = Number.isInteger(colorIndex) ? ((colorIndex % count) + count) % count : 0;
  return ANNOTATE_PILL_CLASSES[index];
}
