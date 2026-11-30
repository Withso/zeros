import { useEffect, useState } from "react";
import { getActiveBridge } from "@/renderer/platform/bridge/active-bridge";
import { workspaceOp } from "@/renderer/platform/bridge/workspace-bridge";

export async function readLocalSetupRunning(): Promise<boolean | null> {
  const bridge = getActiveBridge();
  if (bridge?.executionIdentity?.kind !== "local") return null;
  try {
    const result = await workspaceOp(bridge, "workspace.localSetupActivity", {}, 5_000, true);
    if (bridge !== getActiveBridge() || bridge.executionIdentity?.kind !== "local") return null;
    const running = (result as { running?: unknown } | undefined)?.running;
    return typeof running === "boolean" ? running : null;
  } catch {
    return null;
  }
}

export function useLocalSetupRunning(enabled: boolean): boolean | null {
  const [running, setRunning] = useState<boolean | null>(null);
  useEffect(() => {
    if (!enabled) {
      setRunning(null);
      return;
    }
    let disposed = false;
    let timer = 0;
    // Sample only while an update is staged. Setup can be admitting or
    // retiring its process boundary without publishing a workspace-row change.
    const refresh = async () => {
      const next = await readLocalSetupRunning();
      if (disposed) return;
      setRunning(next);
      timer = window.setTimeout(refresh, 1_000);
    };
    void refresh();
    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, [enabled]);
  return enabled ? running : null;
}
