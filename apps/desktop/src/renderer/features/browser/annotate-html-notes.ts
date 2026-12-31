import { HTML_PAGES } from "./annotate-html-page";
import { keepAnnotateNotes } from "./annotate-notes-store";

/** The notes on HTML files and artifacts, apart from the Browser's: an older Zeros finds there what it wrote. */
export const HTML_NOTES = keepAnnotateNotes("zeros:html-annotate:v1", HTML_PAGES);
