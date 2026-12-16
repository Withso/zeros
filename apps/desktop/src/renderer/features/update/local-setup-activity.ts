import { useEffect, useState } from "react";
import { getActiveBridge } from "@/renderer/platform/bridge/active-bridge";
import { workspaceOp } from "@/renderer/platform/bridge/workspace-bridge";

/** Local work that holds an update restart: setup scripts and run actions. */
export type LocalWork = "setup" | "run" | "setup and run";

export function localWorkFrom(result: unknown): LocalWork | false | null {
  const { running: setup, runActions: run } =
    (result as { running?: unknown; runActions?: unknown } | undefined) ?? {};
  if (setup === true) return run === true ? "setup and run" : "setup";
  if (run === true) return "run";
  return setup === false ? false : null;
}

export async function readLocalWork(): Promise<LocalWork | false | null> {
  const bridge = getActiveBridge();
  if (bridge?.executionIdentity?.kind !== "local") return null;
  try {
    const result = await workspaceOp(bridge, "workspace.localSetupActivity", {}, 5_000, true);
    if (bridge !== getActiveBridge() || bridge.executionIdentity?.kind !== "local") return null;
    return localWorkFrom(result);
  } catch {
    return null;
  }
}

export function useLocalWork(enabled: boolean): LocalWork | false | null {
  const [work, setWork] = useState<LocalWork | false | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    let timer = 0;
    // Setup and run process transitions can occur without publishing a workspace-row change.
    const refresh = async () => {
      const next = await readLocalWork();
      if (disposed) return;
      if (next !== null) setWork(next);
      timer = window.setTimeout(refresh, 1_000);
    };
    void refresh();
    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, [enabled]);
  return work;
}
