import { useEffect, useRef } from "react";
import { isNativeRuntime } from "../../platform/runtime";
import { useShortcut } from "../../state/shortcuts";
import { type WorkspaceRunActionStatus } from "../../platform/git";
import { type RunControl } from "./use-run-control";
import { setRunShortcutTarget } from "./run-shortcut-request";

/** ⌘R starts the default action, or reveals it when already running.
 * Keep the binding on the workspace controller so it also works from Files
 * and collapsed panels, independently of the sidebar's visible controls. */
export function useRunShortcut({
  control,
  runStatuses,
  active,
  onRevealTerminal,
}: {
  control: RunControl;
  runStatuses: Record<string, WorkspaceRunActionStatus>;
  active: boolean;
  onRevealTerminal(id: string, title: string): void;
}) {
  const { defaultAction, runIdFor, startRun } = control;
  const shortcutRef = useRef<() => void>(() => {});
  shortcutRef.current = () => {
    if (!defaultAction) return;
    if (runStatuses[defaultAction.id]?.state === "running")
      onRevealTerminal(runIdFor(defaultAction.id), defaultAction.name);
    else startRun(defaultAction.id);
  };
  // In a browser ⌘R stays Reload.
  useShortcut("run", () => shortcutRef.current(), { enabled: active && isNativeRuntime(), capture: true });
  const runnable = active && !!defaultAction;
  useEffect(
    () => (runnable ? setRunShortcutTarget(() => shortcutRef.current()) : undefined),
    [runnable],
  );
}
