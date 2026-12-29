import { useEffect, useRef } from "react";
import { useInternalFeatureActive } from "../features/settings/internal-features";
import { onActiveBridgeConnected } from "../platform/bridge/active-bridge";
import { useTeams } from "../features/team/team-store";
import { drive } from "../platform/drive";

export function useDriveSwitch() {
  const enabled = useInternalFeatureActive("drive");
  const cloud = useInternalFeatureActive("driveCloud");
  const { me } = useTeams();
  const cloudAccount = enabled && cloud ? me?.user.id : undefined;
  const wasEnabled = useRef(false);
  useEffect(() => {
    if (!enabled && !wasEnabled.current) return;
    wasEnabled.current = enabled;
    return onActiveBridgeConnected(() => {
      void drive.configure({ enabled, cloudAccount });
    });
  }, [enabled, cloudAccount]);
}
