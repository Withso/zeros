import type { CaptureRect } from "./iframe-picker-policy";

/** How long the app stays without what lies over the frame when nobody asks for it back. */
const HTML_FRAME_ALONE_MS = 6_000;

/** Script evaluated in the trusted app renderer before a picture of a closed-off frame. A picture is taken of the
 * window, so whatever the app draws over the frame (the note, a menu, a toast) steps aside for it, by opacity: the
 * note keeps its focus. What lies behind the frame, as the app does behind a dialog, stays. Answers with the part of
 * the frame a person can see, or null when there is none or the app draws no new picture. */
export function htmlFrameAloneScript(frameName: string, rect: CaptureRect): string {
  return `(async () => {
  const KEY = "__zerosHtmlFrameAlone", MARK = "data-html-frame-aside", run = Math.random().toString(36).slice(2);
  const marked = "[" + MARK + '="' + run + '"]';
  window[KEY]?.();
  const named = Array.prototype.filter.call(document.getElementsByTagName("iframe"), (each) => each.getAttribute("name") === ${JSON.stringify(frameName)});
  const frame = named[0], shown = { opacityProperty: true, visibilityProperty: true };
  if (named.length !== 1 || frame.closest("[inert]") || !frame.checkVisibility(shown)) return null;
  const rect = ${JSON.stringify({ left: rect.x, top: rect.y, right: rect.x + rect.width, bottom: rect.y + rect.height })};
  const cut = (a, b) => ({ left: Math.max(a.left, b.left), top: Math.max(a.top, b.top), right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom) });
  const some = (box) => box.right > box.left && box.bottom > box.top;
  const everywhere = { left: -Infinity, top: -Infinity, right: Infinity, bottom: Infinity };
  const visible = () => {
    let box = cut(frame.getBoundingClientRect(), everywhere);
    for (let at = frame.parentElement; at; at = at.parentElement) {
      const { overflowX, overflowY } = getComputedStyle(at), { left, top, right, bottom } = at.getBoundingClientRect();
      box = cut(box, { ...everywhere, ...(overflowX !== "visible" && { left, right }), ...(overflowY !== "visible" && { top, bottom }) });
    }
    return box;
  };
  const sheet = (text) => {
    const made = new CSSStyleSheet();
    made.replaceSync(text);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, made];
    return { set: (next) => made.replaceSync(next), remove: () => { document.adoptedStyleSheets = document.adoptedStyleSheets.filter((each) => each !== made); } };
  };
  const over = () => {
    const area = cut(visible(), rect), found = [];
    if (!some(area)) return found;
    const reach = sheet("*{pointer-events:auto!important}");
    const visit = (element) => {
      const box = cut(element.getBoundingClientRect(), area);
      if (some(box)) {
        const style = getComputedStyle(element);
        if (style.opacity === "0") return;
        const lifted = style.position !== "static" || style.zIndex !== "auto" || style.opacity !== "1" || style.willChange !== "auto" || style.isolation === "isolate"
          || ["transform", "translate", "scale", "rotate", "filter", "backdropFilter", "perspective", "clipPath", "contain"].some((way) => style[way] !== "none");
        if (lifted && style.visibility === "visible") {
          const stack = document.elementsFromPoint((box.left + box.right) / 2, (box.top + box.bottom) / 2);
          const at = stack.indexOf(element), ours = stack.indexOf(frame);
          if (element.closest("[inert]") || (at !== -1 && (ours === -1 || at < ours))) found.push(element);
        }
      }
      for (const child of element.children) visit(child);
    };
    try {
      for (let at = frame; at.parentElement; at = at.parentElement)
        for (const sibling of at.parentElement.children) if (sibling !== at) visit(sibling);
    } finally { reach.remove(); }
    return found;
  };
  const drawn = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))));
  const box = visible(), aside = over();
  const hide = sheet(marked + "{opacity:0!important;transition:none!important}");
  for (const element of aside) element.setAttribute(MARK, run);
  const back = () => {
    if (window[KEY] !== back) return false;
    delete window[KEY];
    clearTimeout(timer);
    const now = visible(), alone = over().length === 0 && Object.keys(box).every((side) => box[side] === now[side]);
    // At once, whatever fade an element has for its own opacity.
    hide.set(marked + "{transition:none!important}");
    void drawn().then(() => { hide.remove(); for (const element of aside) if (element.getAttribute(MARK) === run) element.removeAttribute(MARK); });
    return alone;
  };
  window[KEY] = back;
  const timer = setTimeout(back, ${HTML_FRAME_ALONE_MS});
  if (await Promise.race([drawn(), new Promise((resolve) => setTimeout(resolve, 1000))]) && window[KEY] === back) return box;
  back();
  return null;
})()`;
}

/** Brings back what stepped aside. True when nothing else came over the frame meanwhile and it stayed in its place. */
export const HTML_FRAME_BACK_SCRIPT = `(() => window.__zerosHtmlFrameAlone?.() ?? false)()`;
