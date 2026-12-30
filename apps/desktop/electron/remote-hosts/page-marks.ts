// What Annotate marks on a page of another computer, for the window to paint over the page's picture. The picker says it, and it's
// the page's word all the same: so many boxes, in plain colors and sizes, with a few letters in them.
import type { RemotePageMark } from "../../shared/remote-pages";

const MARKS = 400, LETTERS = 400, VALUE = 300, FAR = 1_000_000;
/** The same as in the picker (iframe-picker-script.ts). */
const LOOK = ["zIndex", "border", "borderRadius", "background", "color", "font", "padding", "textAlign", "whiteSpace", "overflow", "textOverflow", "boxShadow"] as const;
/** Nothing that is fetched or looked up. */
const PLAIN = /^(?:rgba?\([\d\s.,%]*\)|[\w\s.,#%"'/+-])*$/;

const is = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
const near = (value: unknown): value is number => typeof value === "number" && Math.abs(value) <= FAR;

export function readPageMarks(said: unknown): RemotePageMark[] {
  return (Array.isArray(said) ? said.slice(0, MARKS) as unknown[] : []).flatMap(mark => {
    const { box, look, text } = is(mark) ? mark : {}, { x, y, width, height } = is(box) ? box : {};
    if (!near(x) || !near(y) || !near(width) || !near(height) || width < 0 || height < 0) return [];
    const plain = LOOK.flatMap(name => { const value = is(look) ? look[name] : null; return typeof value === "string" && value.length <= VALUE && PLAIN.test(value) ? [[name, value]] : []; });
    return [{ box: { x, y, width, height }, look: Object.fromEntries(plain) as RemotePageMark["look"], text: typeof text === "string" ? text.slice(0, LETTERS) : "" }];
  });
}
