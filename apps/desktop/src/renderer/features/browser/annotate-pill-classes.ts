// Note pill colours, one complete class set per pick colour so Tailwind sees
// every class at build time (never assembled at runtime). A pill is its pick
// colour's 25% tint with words in the matching -text token; it lights to 40%
// while its pick is lit on the page. `mark` is the solid swatch for the notes
// list and pin cards. Pairings are in styles/policy/contrast-contract.json.

export interface AnnotatePillClasses {
  rest: string;
  lit: string;
  mark: string;
}

export const ANNOTATE_PILL_CLASSES: readonly AnnotatePillClasses[] = [
  {
    rest: "bg-annotate-1/25 text-annotate-1-text",
    lit: "bg-annotate-1/40 text-annotate-1-text",
    mark: "bg-annotate-1",
  },
  {
    rest: "bg-annotate-2/25 text-annotate-2-text",
    lit: "bg-annotate-2/40 text-annotate-2-text",
    mark: "bg-annotate-2",
  },
  {
    rest: "bg-annotate-3/25 text-annotate-3-text",
    lit: "bg-annotate-3/40 text-annotate-3-text",
    mark: "bg-annotate-3",
  },
  {
    rest: "bg-annotate-4/25 text-annotate-4-text",
    lit: "bg-annotate-4/40 text-annotate-4-text",
    mark: "bg-annotate-4",
  },
  {
    rest: "bg-annotate-5/25 text-annotate-5-text",
    lit: "bg-annotate-5/40 text-annotate-5-text",
    mark: "bg-annotate-5",
  },
  {
    rest: "bg-annotate-6/25 text-annotate-6-text",
    lit: "bg-annotate-6/40 text-annotate-6-text",
    mark: "bg-annotate-6",
  },
  {
    rest: "bg-annotate-7/25 text-annotate-7-text",
    lit: "bg-annotate-7/40 text-annotate-7-text",
    mark: "bg-annotate-7",
  },
  {
    rest: "bg-annotate-8/25 text-annotate-8-text",
    lit: "bg-annotate-8/40 text-annotate-8-text",
    mark: "bg-annotate-8",
  },
];

export function annotatePillClasses(colorIndex: number): AnnotatePillClasses {
  const count = ANNOTATE_PILL_CLASSES.length;
  const index = Number.isInteger(colorIndex) ? ((colorIndex % count) + count) % count : 0;
  return ANNOTATE_PILL_CLASSES[index];
}
