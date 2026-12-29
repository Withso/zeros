/** A captured Design gesture owns one pointer until release or cancellation.
 * Sample movement once per paint, flush the release position, and restore all
 * browser state before a caller commits or rolls its preview back. */
export function beginDesignPointerGesture({
  target,
  pointerId,
  cursor,
  recapture = false,
  onMove,
  onFinish,
  onCancel,
}: {
  target: HTMLElement;
  pointerId: number;
  cursor: string;
  /** For an element that may move in its list while it is held, which loses the
   * pointer: take it back. Otherwise a lost pointer cancels. */
  recapture?: boolean;
  onMove: (event: PointerEvent) => void;
  onFinish: () => void;
  onCancel: () => void;
}): () => void {
  const ownerDocument = target.ownerDocument;
  const ownerWindow = ownerDocument.defaultView!;
  const body = ownerDocument.body;
  const previousCursor = body.style.cursor;
  const previousUserSelect = body.style.userSelect;
  let finished = false;
  let animationFrame: number | null = null;
  let pending: PointerEvent | null = null;

  const flush = () => {
    if (animationFrame !== null)
      ownerWindow.cancelAnimationFrame(animationFrame);
    animationFrame = null;
    const event = pending;
    pending = null;
    if (event) onMove(event);
  };
  const move = (event: PointerEvent) => {
    if (event.pointerId !== pointerId) return;
    pending = event;
    if (animationFrame === null)
      animationFrame = ownerWindow.requestAnimationFrame(flush);
  };
  const cleanup = () => {
    finished = true;
    ownerWindow.removeEventListener("pointermove", move);
    ownerWindow.removeEventListener("pointerup", finish);
    ownerWindow.removeEventListener("pointercancel", pointerCancel);
    ownerWindow.removeEventListener("keydown", keyDown, true);
    ownerWindow.removeEventListener("blur", cancel);
    ownerDocument.removeEventListener("visibilitychange", visibility);
    target.removeEventListener("lostpointercapture", captureLost);
    if (animationFrame !== null)
      ownerWindow.cancelAnimationFrame(animationFrame);
    animationFrame = null;
    pending = null;
    if (target.hasPointerCapture(pointerId))
      target.releasePointerCapture(pointerId);
    body.style.cursor = previousCursor;
    body.style.userSelect = previousUserSelect;
  };
  const finish = (event: PointerEvent) => {
    if (finished || event.pointerId !== pointerId) return;
    pending = event;
    flush();
    cleanup();
    onFinish();
  };
  const cancel = () => {
    if (finished) return;
    cleanup();
    onCancel();
  };
  const pointerCancel = (event: PointerEvent) => {
    if (event.pointerId === pointerId) cancel();
  };
  const captureLost = (event: PointerEvent) => {
    if (event.pointerId !== pointerId) return;
    if (!recapture || !target.isConnected) return cancel();
    try {
      target.setPointerCapture(pointerId);
    } catch {
      cancel();
    }
  };
  const keyDown = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.isComposing) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    cancel();
  };
  const visibility = () => {
    if (ownerDocument.visibilityState !== "visible") cancel();
  };

  try {
    target.setPointerCapture(pointerId);
  } catch {
    // Window listeners preserve ownership when the browser cannot capture.
  }
  body.style.cursor = cursor;
  body.style.userSelect = "none";
  ownerWindow.addEventListener("pointermove", move);
  ownerWindow.addEventListener("pointerup", finish);
  ownerWindow.addEventListener("pointercancel", pointerCancel);
  ownerWindow.addEventListener("keydown", keyDown, true);
  ownerWindow.addEventListener("blur", cancel);
  ownerDocument.addEventListener("visibilitychange", visibility);
  target.addEventListener("lostpointercapture", captureLost);
  return cancel;
}

/** A press on something that can't be dragged: a click, or once the pointer
 * leaves its place an end that says so. */
export function beginDesignClickGesture({ event, onClick, onEnd }: {
  event: Pick<React.PointerEvent<HTMLElement>, "currentTarget" | "pointerId" | "clientX" | "clientY">;
  onClick: () => void;
  onEnd: (moved: boolean) => void;
}): () => void {
  const { clientX, clientY } = event;
  let moved = false;
  const stop = beginDesignPointerGesture({
    target: event.currentTarget,
    pointerId: event.pointerId,
    cursor: "default",
    onMove: (pointer) => {
      if (Math.hypot(pointer.clientX - clientX, pointer.clientY - clientY) < 3) return;
      moved = true;
      stop();
    },
    onFinish: () => { if (!moved) onClick(); },
    onCancel: () => onEnd(moved),
  });
  return stop;
}
