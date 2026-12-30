import { Cloud, Laptop } from "lucide-react";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import { cn } from "../../shared/ui/cn";
import { useTerminalStore } from "./terminal-store";

/** Location stays visible alongside the terminal's activity or Run icon. */
export function CloudTerminalIndicator({
  folder,
  terminalId,
  className,
}: {
  folder?: string | null;
  terminalId?: string;
  className?: string;
}) {
  // One that runs on this Mac for a workspace that is somewhere else.
  const here = useTerminalStore((s) => !!terminalId && s.sessions.some((session) => session.id === terminalId && session.cwd));
  if (here) return <Laptop role="img" aria-label="Local terminal" className={cn("size-3.5 shrink-0", className)} />;
  if (!isCloudWorkspace(folder)) return null;
  return (
    <Cloud
      role="img"
      aria-label="Cloud terminal"
      className={cn("size-3.5 shrink-0", className)}
    />
  );
}
