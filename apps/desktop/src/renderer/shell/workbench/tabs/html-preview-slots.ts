import { useState } from "react";

/** The places in the viewer's own row for Annotate, which belongs to the page below it. */
export function useHtmlPreviewSlots() {
  const [button, setButton] = useState<HTMLElement | null>(null), [bar, setBar] = useState<HTMLElement | null>(null);
  const [annotating, setAnnotating] = useState(false);
  return { button, setButton, bar, setBar, annotating, setAnnotating };
}
export type HtmlPreviewSlots = ReturnType<typeof useHtmlPreviewSlots>;
