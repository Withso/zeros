import { useEffect, useState } from "react";
import { isElectron, nativeInvoke, observeAppZoom } from "../../platform/runtime";

export const APP_ZOOM_PERCENT = { min: 80, max: 150, step: 10 } as const;

/** The Mac window's zoom in percent (null outside the Mac app). */
export function useAppZoom(): [number | null, (percent: number) => void] {
  const [percent, setPercent] = useState<number | null>(null);
  useEffect(() => {
    if (!isElectron()) return;
    return observeAppZoom((factor) => setPercent(Math.round(factor * 100)));
  }, []);
  const apply = (next: number) => {
    setPercent(next);
    void nativeInvoke("app_zoom_set", { factor: next / 100 }).catch(() => {});
  };
  return [percent, apply];
}
