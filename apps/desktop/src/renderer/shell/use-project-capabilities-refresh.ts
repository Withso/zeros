import { useEffect } from "react";
import { isNativeRuntime } from "../platform/runtime";
import { loadProjects, type Project } from "../state/projects-store";
import { refreshProjectCapabilities } from "../state/project-capabilities";
import { notifyProjectsChanged, peekLiveWorkspaceUnion } from "../state/use-projects";
import { findProjectForFolder, findWorkspaceForFolder } from "../state/workspace-resolution";
import {
  selectActiveFolder,
  useWorkspaceStore,
} from "../state/workspace-store";
import { triggerGitRefresh } from "./use-git-refresh-key";
import { onActiveBridgeConnected } from "../platform/bridge/active-bridge";
import { documentIsForeground } from "../shared/lib/element-activity";

const RESUME_PAIR_WINDOW_MS = 750;
const RETURN_READ_PACE_MS = 5_000;

const activeFolder = () => selectActiveFolder(useWorkspaceStore.getState());

function isActiveProject(project: Project): boolean {
  const folder = activeFolder();
  const root = findWorkspaceForFolder(folder, peekLiveWorkspaceUnion())?.repoRoot ?? folder;
  return findProjectForFolder(root, loadProjects())?.id === project.id;
}

/** One shell-level observer, independent of the visible pane. Coalesce focus
 * and visibility notifications; bound native reads rather than probing rows.
 * Coming back reads the workspace on screen at most once per pace, and once
 * more at its end for whoever came back in between. */
export function useProjectCapabilitiesRefresh(): void {
  useEffect(() => {
    if (!isNativeRuntime()) return;
    let disposed = false;
    let running = false;
    let scheduled: ReturnType<typeof setTimeout> | undefined;
    let resumeAgain = false;
    let readAtOnce = false;
    let lastRead: { folder: string; at: number } | undefined;
    let trailingRead: ReturnType<typeof setTimeout> | undefined;
    let recentResumeEvent: { type: "focus" | "visibility"; at: number } | undefined;
    // The live Changes/file views too, including branch/index changes that
    // leave Git and remote capabilities unchanged. No navigation writes.
    const readFiles = () => {
      clearTimeout(trailingRead);
      trailingRead = undefined;
      const folder = activeFolder();
      if (!folder) return;
      lastRead = { folder, at: Date.now() };
      triggerGitRefresh(folder);
    };
    const readFilesOnReturn = () => {
      const since = lastRead && lastRead.folder === activeFolder()
        ? Math.abs(Date.now() - lastRead.at)
        : RETURN_READ_PACE_MS;
      if (since >= RETURN_READ_PACE_MS) return readFiles();
      trailingRead ??= setTimeout(() => {
        trailingRead = undefined;
        if (documentIsForeground()) readFiles();
      }, RETURN_READ_PACE_MS - since);
    };
    const inspectProjects = async () => {
      if (running) {
        resumeAgain = true;
        return;
      }
      running = true;
      const folder = activeFolder();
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
          const project = projects[next++];
          const changed = await refreshProjectCapabilities(project, () => !disposed && document.visibilityState === "visible");
          if (!changed) continue;
          notifyProjectsChanged();
          if (!disposed && document.visibilityState === "visible" && isActiveProject(project)) readFiles();
        }
      };
      await Promise.all([worker(), worker()]);
      running = false;
      if (resumeAgain) {
        resumeAgain = false;
        void inspectProjects();
      }
    };
    const schedule = ({ returned = false } = {}) => {
      if (document.visibilityState !== "visible") return;
      readAtOnce ||= !returned;
      if (scheduled !== undefined) clearTimeout(scheduled);
      scheduled = setTimeout(() => {
        scheduled = undefined;
        if (document.visibilityState !== "visible") return;
        if (readAtOnce) readFiles();
        else readFilesOnReturn();
        readAtOnce = false;
        void inspectProjects();
      }, 50);
    };
    const scheduleResume = (type: "focus" | "visibility") => {
      if (document.visibilityState !== "visible") {
        recentResumeEvent = undefined;
        return;
      }
      const now = Date.now();
      if (
        recentResumeEvent &&
        recentResumeEvent.type !== type &&
        now - recentResumeEvent.at <= RESUME_PAIR_WINDOW_MS
      ) {
        recentResumeEvent = undefined;
        return;
      }
      recentResumeEvent = { type, at: now };
      schedule({ returned: true });
    };
    const onFocus = () => scheduleResume("focus");
    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") {
        recentResumeEvent = undefined;
        return;
      }
      scheduleResume("visibility");
    };
    schedule();
    const stopConnected = onActiveBridgeConnected(() => schedule());
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      disposed = true;
      stopConnected();
      if (scheduled !== undefined) clearTimeout(scheduled);
      clearTimeout(trailingRead);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);
}
