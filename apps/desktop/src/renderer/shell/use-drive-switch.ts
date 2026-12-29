import { useEffect } from "react";
import { useInternalFeatureActive } from "../features/settings/internal-features";
import { onActiveBridgeConnected } from "../platform/bridge/active-bridge";
import { drive } from "../platform/drive";

export function useDriveSwitch() {
  const enabled = useInternalFeatureActive("drive");
  useEffect(
    () =>
      onActiveBridgeConnected(() => {
        void drive.configure({ enabled });
      }),
    [enabled],
  );
}
