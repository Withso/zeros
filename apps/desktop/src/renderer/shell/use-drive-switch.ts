import { useEffect, useRef } from "react";
import { useInternalFeatureActive } from "../features/settings/internal-features";
import { onActiveBridgeConnected } from "../platform/bridge/active-bridge";
import { drive } from "../platform/drive";

export function useDriveSwitch() {
  const enabled = useInternalFeatureActive("drive");
  const wasEnabled = useRef(false);
  useEffect(() => {
    if (!enabled && !wasEnabled.current) return;
    wasEnabled.current = enabled;
    return onActiveBridgeConnected(() => {
      void drive.configure({ enabled });
    });
  }, [enabled]);
}
