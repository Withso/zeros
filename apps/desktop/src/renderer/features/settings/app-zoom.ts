import { useEffect, useState } from "react";
import { isElectron, nativeInvoke } from "../../platform/runtime";

export const APP_ZOOM_PERCENT = { min: 80, max: 150, step: 10 } as const;

/** The Mac window's zoom in percent (null outside the Mac app). View › Zoom
 *  changes it too and resizes the page, so a resize re-reads it. */
export function useAppZoom(): [number | null, (percent: number) => void] {
  const [percent, setPercent] = useState<number | null>(null);
  useEffect(() => {
    if (!isElectron()) return;
    let live = true;
    const read = () => void nativeInvoke<number>("app_zoom_get")
      .then((factor) => { if (live && typeof factor === "number") setPercent(Math.round(factor * 100)); })
      .catch(() => {});
    read();
    window.addEventListener("resize", read);
    return () => { live = false; window.removeEventListener("resize", read); };
  }, []);
  const apply = (next: number) => {
    setPercent(next);
    void nativeInvoke("app_zoom_set", { factor: next / 100 }).catch(() => {});
  };
  return [percent, apply];
}
