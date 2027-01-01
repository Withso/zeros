// ──────────────────────────────────────────────────────────
// AI Elements — Update toast (persistent, multi-action)
// ──────────────────────────────────────────────────────────
//
// A dedicated variant of the bottom-right toast for the auto-updater's
// "New update available" prompt (and, after a manual check, its download).
// Unlike the transient `toast()` helpers it is
// PERSISTENT (duration: Infinity) and carries a ROW of actions — See changes,
// an optional "Restart when idle" while work is active, and
// Restart — instead of a single action button below the text.
//
// Driven imperatively by <UpdateNotifications/> (apps/desktop/src/renderer/features/update), which
// shows / updates / dismisses the single instance by its stable id as updater
// status + agent-running state change. Kept in this module so the sonner call
// stays centralised — same rule as toast.tsx, never call sonner elsewhere.
// ──────────────────────────────────────────────────────────

import type * as React from "react";
import { toast as sonnerToast } from "sonner";

import { Button } from "@/renderer/shared/ui/primitives/button";
import { ProgressBar } from "@/renderer/shared/ui/primitives/progress-bar";
import { ToastCard } from "./toast";
import { createNativeSurfaceOverlayIntent } from "@/renderer/shared/ui/native-surface-overlay";

const publishUpdateOverlay = createNativeSurfaceOverlayIntent();

/** Stable id so repeat calls UPDATE the one update toast in place (rather than
 *  stacking duplicates) and so <UpdateNotifications/> can dismiss it by id. */
export const UPDATE_TOAST_ID = "zeros-update-available";

export interface UpdateToastProps {
  title: string;
  description?: React.ReactNode;
  activity?: string;
  /** Open the changelog. Omitted while the app restarts. */
  onSeeChanges?: () => void;
  /** Restart + install now. Omitted while the update is still downloading. */
  onRestart?: () => void;
  /** Downloading: the percent received, or null while the size is unknown or the app restarts. */
  progress?: number | null;
  restartLabel?: string;
  /** Defer the restart until active work finishes. */
  onRestartWhenIdle?: () => void;
  /** User clicked × — the caller suppresses + arms the re-show timer. */
  onDismiss: () => void;
}

function UpdateToastCard({
  id,
  title,
  description,
  activity,
  onSeeChanges,
  onRestart,
  progress,
  restartLabel = "Restart",
  onRestartWhenIdle,
  onDismiss,
}: UpdateToastProps & { id: string | number }) {
  // The one toast shape (ToastCard) with a row of actions; the caller's
  // dismiss arms the re-show timer before the toast tears down.
  return (
    <ToastCard
      id={id}
      variant="default"
      message={title}
      description={
        <>
          {description}
          {activity && <span className="block text-accent-text">{activity}</span>}
          {progress !== undefined && (
            <ProgressBar value={progress ?? undefined} aria-label={title} className="mt-2" />
          )}
        </>
      }
      onDismiss={onDismiss}
      actions={
        <>
          {onSeeChanges && (
            <Button variant="secondary" onClick={onSeeChanges}>
              See changes
            </Button>
          )}
          {onRestartWhenIdle && (
            <Button variant="secondary" onClick={onRestartWhenIdle}>
              Restart when idle
            </Button>
          )}
          {onRestart && (
            <Button variant="primary" onClick={onRestart}>
              {restartLabel}
            </Button>
          )}
        </>
      }
    />
  );
}

/** Show — or update in place — the single persistent update toast. */
export function showUpdateToast(props: UpdateToastProps): void {
  publishUpdateOverlay(true);
  sonnerToast.custom((id) => <UpdateToastCard id={id} {...props} />, {
    id: UPDATE_TOAST_ID,
    duration: Infinity,
    onDismiss: () => publishUpdateOverlay(false),
  });
}

/** Tear down the update toast (no-op if it isn't showing). */
export function dismissUpdateToast(): void {
  publishUpdateOverlay(false);
  sonnerToast.dismiss(UPDATE_TOAST_ID);
}

type Point = { x: number; y: number };

/** Works the notice's button under a press the page itself never got: the click that brought Zeros to the front. */
export function pressUpdateToast({ down, up }: { down: Point; up: Point }): void {
  const at = ({ x, y }: Point) => document.elementFromPoint(x, y)?.closest<HTMLElement>(`[data-toast-id="${UPDATE_TOAST_ID}"] button`);
  const button = at(down);
  if (button && button === at(up)) button.click();
}
