type ZoomContents = {
  setVisualZoomLevelLimits(minimumLevel: number, maximumLevel: number): Promise<void>;
  isDestroyed(): boolean;
  on(event: "did-finish-load", listener: () => void): unknown;
};

/** Electron applies the limits through the current main frame and rejects while it is not ready or already disposed
 * (at launch, or a renderer swap): the lock is applied again after every load, and a rejection is never unhandled. */
export function lockVisualZoom(contents: ZoomContents): void {
  const apply = () => {
    if (contents.isDestroyed()) return;
    try { contents.setVisualZoomLevelLimits(1, 1).catch(() => {}); } catch { /* the next load applies it */ }
  };
  apply();
  contents.on("did-finish-load", apply);
}
