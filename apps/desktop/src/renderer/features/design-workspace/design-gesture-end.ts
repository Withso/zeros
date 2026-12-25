/** Ends a scroll or pinch once its input pauses. On a slow canvas the pause
 * can pass between two display frames of a live gesture: wheel input waits for
 * the next frame, which dispatches it before animation callbacks. So the end
 * waits for that frame too, and new input there calls it off. Otherwise each
 * late frame settled the whole canvas in the middle of the movement and made
 * the next one later still. */
export interface DesignGestureEnd {
  /** Input arrived. Ends the gesture unless more follows within the pause. */
  touch(end: () => void): void;
  cancel(): void;
}

export function createDesignGestureEnd(
  pauseMs: number,
  request: (callback: FrameRequestCallback) => number = (callback) => window.requestAnimationFrame(callback),
  cancelRequest: (id: number) => void = (id) => window.cancelAnimationFrame(id),
  /** A page nobody sees draws no frames, and gets no wheel input either. */
  hidden: () => boolean = () => document.hidden,
): DesignGestureEnd {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let frame: number | null = null;
  const cancel = () => {
    if (timer !== null) clearTimeout(timer);
    if (frame !== null) cancelRequest(frame);
    timer = frame = null;
  };
  return {
    touch(end) {
      cancel();
      timer = setTimeout(() => {
        timer = null;
        if (hidden()) return end();
        frame = request(() => {
          frame = null;
          end();
        });
      }, pauseMs);
    },
    cancel,
  };
}
