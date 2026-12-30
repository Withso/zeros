import type { RemotePageMark } from "../../../../shared/remote-pages";

/** What Annotate's picker marks in the page, over the picture that stands in its place. The picker says how each one looks, so
 * nothing here has a look of its own, and nothing of the app reaches into it. */
export function RemotePageMarks({ marks }: { marks: readonly RemotePageMark[] }) {
  return (
    <div data-browser-page-marks="" aria-hidden="true" style={{ all: "initial", display: "block", position: "absolute", inset: 0, overflow: "hidden", isolation: "isolate", pointerEvents: "none" }}>
      {marks.map(({ box, look, text }, index) => (
        <div key={index} style={{ ...look, position: "absolute", boxSizing: "border-box", left: box.x, top: box.y, width: box.width, height: box.height }}>{text}</div>
      ))}
    </div>
  );
}
