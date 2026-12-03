import { useEffect } from "react";
import { isNativeRuntime } from "../platform/runtime";
import { loadProjects } from "../state/projects-store";
import { refreshProjectCapabilities } from "../state/project-capabilities";
import { notifyProjectsChanged } from "../state/use-projects";
import {
  selectActiveFolder,
  useWorkspaceStore,
} from "../state/workspace-store";
import {
  triggerGitRefresh,
  triggerGitRefreshForRunStatusResume,
} from "./use-git-refresh-key";
import { onActiveBridgeConnected } from "../platform/bridge/active-bridge";
import {
  createRunStatusResumeIntentId,
  publishRunStatusResumeIntent,
} from "./terminal/run-status-resume-intent";

type ResumeIntent = { id: string; folder: string };

/** One shell-level observer, independent of the visible pane. Coalesce focus
 * and visibility notifications; bound native reads rather than probing rows. */
export function useProjectCapabilitiesRefresh(): void {
  useEffect(() => {
    if (!isNativeRuntime()) return;
    let disposed = false;
    let running = false;
    let scheduled: ReturnType<typeof setTimeout> | undefined;
    let resumeAgain = false;
    let scheduledResumeIntent: ResumeIntent | null = null;
    let resumeAgainIntent: ResumeIntent | null = null;
    let currentResumeIntent: ResumeIntent | null = null;
    let wasVisible = document.visibilityState === "visible";
    let pendingResumePair: "focus" | "visibility" | null = null;
    const refresh = async (resumeIntent?: ResumeIntent) => {
      if (disposed || document.visibilityState !== "visible") return;
      if (running) {
        resumeAgain = true;
        if (resumeIntent) resumeAgainIntent = resumeIntent;
        return;
      }
      running = true;
      const folder = selectActiveFolder(useWorkspaceStore.getState());
      const projects = loadProjects().sort(
        (a, b) => Number(b.repoRoot === folder) - Number(a.repoRoot === folder),
      );
      let next = 0;
      const worker = async () => {
        while (
          !disposed &&
          document.visibilityState === "visible" &&
          next < projects.length
        ) {
          const changed = await refreshProjectCapabilities(projects[next++], () => !disposed && document.visibilityState === "visible");
          if (changed) notifyProjectsChanged();
        }
      };
      await Promise.all([worker(), worker()]);
      // Refresh the live Changes/file views too, including branch/index changes
      // that leave Git and remote capabilities unchanged. No navigation writes.
      const completionIntent =
        currentResumeIntent?.folder === folder
          ? currentResumeIntent
          : resumeIntent?.folder === folder
            ? resumeIntent
            : null;
      if (!disposed && document.visibilityState === "visible" && folder) {
        if (completionIntent) {
          triggerGitRefreshForRunStatusResume(folder, completionIntent.id);
        } else {
          triggerGitRefresh(folder);
        }
      }
      running = false;
      if (resumeAgain) {
        const nextResumeIntent =
          resumeAgainIntent ??
          (currentResumeIntent?.folder === folder
            ? currentResumeIntent
            : undefined);
        resumeAgain = false;
        resumeAgainIntent = null;
        schedule(nextResumeIntent);
      } else if (completionIntent && currentResumeIntent === completionIntent) {
        currentResumeIntent = null;
      }
    };
    const schedule = (resumeIntent?: ResumeIntent) => {
      if (document.visibilityState !== "visible") return;
      if (resumeIntent) scheduledResumeIntent = resumeIntent;
      if (scheduled !== undefined) clearTimeout(scheduled);
      scheduled = setTimeout(() => {
        scheduled = undefined;
        const intent = scheduledResumeIntent ?? undefined;
        scheduledResumeIntent = null;
        void refresh(intent);
      }, 50);
    };
    const publishResume = () => {
      const folder = selectActiveFolder(useWorkspaceStore.getState());
      if (!folder) {
        schedule();
        return null;
      }
      const intent = { id: createRunStatusResumeIntentId(), folder };
      currentResumeIntent = intent;
      publishRunStatusResumeIntent(folder, intent.id);
      schedule(intent);
      return intent;
    };
    const onFocus = () => {
      if (document.visibilityState !== "visible") return;
      if (pendingResumePair === "focus") {
        pendingResumePair = null;
        return;
      }
      const wasHidden = !wasVisible;
      const intent = publishResume();
      if (wasHidden && intent) {
        pendingResumePair = "visibility";
      }
      if (!wasHidden) wasVisible = true;
    };
    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") {
        wasVisible = false;
        pendingResumePair = null;
        currentResumeIntent = null;
        resumeAgainIntent = null;
        return;
      }
      if (wasVisible) return;
      wasVisible = true;
      if (pendingResumePair === "visibility") {
        pendingResumePair = null;
        return;
      }
      const intent = publishResume();
      if (intent) pendingResumePair = "focus";
    };
    schedule();
    const stopConnected = onActiveBridgeConnected(() => schedule());
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      disposed = true;
      stopConnected();
      if (scheduled !== undefined) clearTimeout(scheduled);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);
}
