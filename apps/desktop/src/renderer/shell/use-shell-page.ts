import { isMacPlatform } from "../platform/mac";
import { useNativeRuntime } from "../platform/runtime";
import { useBotsScope } from "../features/bots/bots-data";
import { useActivePage } from "../state/store";

function useDriveAvailable() {
  const { ready } = useNativeRuntime();
  return ready && isMacPlatform();
}

export function useShellPageAccess() {
  const drive = useDriveAvailable();
  const bots = !!useBotsScope();
  return { drive, bots };
}

// The saved destination still belongs to this owner. Show Home while its
// account or device is unresolved, and again if access is withdrawn.
export function useShellPage() {
  const saved = useActivePage();
  const { drive, bots } = useShellPageAccess();
  const unavailable = (saved === "drive" && !drive) || (saved === "bots" && !bots);
  return { activePage: unavailable ? "dashboard" as const : saved, driveAvailable: drive };
}
