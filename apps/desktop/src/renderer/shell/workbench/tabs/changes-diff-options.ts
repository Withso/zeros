import findHighlights from "@/renderer/shared/ui/find-highlights.css?inline";
import { DEFAULT_CODE_VIEW_LAYOUT, type CodeViewOptions } from "@pierre/diffs";
import { zerosCodeViewOptions } from "@/renderer/shared/theme/diff-theme";

export const CHANGES_LOADING_LINE_SELECTOR =
  '[data-file] [data-line]:has(> span:empty)';
export const CHANGES_LOADING_BAR_WIDTHS = [72, 54, 88, 40, 66, 30] as const;

export function setChangesDiffLoadingState(
  element: HTMLElement,
  loading: boolean,
): void {
  element.toggleAttribute("data-changes-loading", loading);
  if (loading) element.setAttribute("aria-busy", "true");
  else element.removeAttribute("aria-busy");
}

const loadingBarWidthsCss = CHANGES_LOADING_BAR_WIDTHS.map(
  (width, index) => `
  :host([data-changes-loading]) ${CHANGES_LOADING_LINE_SELECTOR}:nth-child(${index + 1})::before {
    width: ${width}%;
  }`,
).join("\n");

/** One card per file (plans.md §2): a 12px inset and gap on bg1, a border1
 * edge and 8px corners. The corners clip without a scroll container, so the
 * file headers keep sticking. The inset and edge are important because the
 * document's preflight resets every element's margin and border, and a
 * document rule outranks a normal `:host` one. */
export const CHANGES_FILE_CARD_CSS = `
  :host {
    margin-inline: 12px !important;
    border: 1px solid var(--border1) !important;
    border-radius: 8px;
    overflow: clip;
  }
  :host([data-changes-loading]) ${CHANGES_LOADING_LINE_SELECTOR}:nth-child(-n+6) {
    color: transparent;
    position: relative;
  }
  :host([data-changes-loading]) ${CHANGES_LOADING_LINE_SELECTOR}:nth-child(-n+6)::before {
    content: "";
    position: absolute;
    inset-inline-start: 0;
    inset-block-start: 6px;
    display: block;
    height: 8px;
    border-radius: 2px;
    background: color-mix(in srgb, var(--fg1) 5%, transparent);
  }
  ${loadingBarWidthsCss}
`;

/** Changes-specific chrome lives in Pierre's shadow DOM. Keep the painted
 * dimensions and the virtualizer's estimates together: mismatches accumulate
 * across files and can leave the last card outside the scrollable extent. */
export function changesDiffOptions<LAnnotation = undefined>(options: {
  diffStyle: "unified" | "split";
  codeThemeId: string;
  fontRevision?: number;
}): CodeViewOptions<LAnnotation, undefined> {
  const shared = zerosCodeViewOptions<LAnnotation>(options);
  return {
    ...shared,
    unsafeCSS: `${shared.unsafeCSS ?? ""}\n${CHANGES_FILE_CARD_CSS}\n${findHighlights}`,
    // Pierre's layout owns the gaps and the ends of the scroll range, so its
    // estimates include them; 64px at the end keeps the final lines and fold
    // controls clear of the pane edge.
    layout: {
      ...DEFAULT_CODE_VIEW_LAYOUT,
      ...shared.layout,
      paddingTop: 12,
      gap: 12,
      paddingBottom: 64,
    },
    itemMetrics: {
      ...shared.itemMetrics,
      hunkLineCount: 1,
      // The 36px header plus the card's top and bottom edges. Pierre sizes a
      // collapsed file as its header region alone, so both edges count here.
      diffHeaderHeight: 38,
    },
  };
}
