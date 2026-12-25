import type { BrowserWindow } from "electron";

import { githubQuestionText } from "../../shared/remote-github-confirmation";
import { onWindowClosed } from "../window-closed";

export type GithubDialog = (machine: string, repository: string, project: string, lasting?: boolean) => Promise<boolean>;

const line = (name: string) => name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").trim();

export function githubDialog(window: BrowserWindow | null, current: () => boolean): GithubDialog {
  return async (machine, repository, project, lasting) => {
    if (!window) return false;
    const { dialog } = await import("electron");
    if (window.isDestroyed() || !current()) return false;
    const controller = new AbortController();
    const unsubscribe = onWindowClosed(window, () => controller.abort());
    try {
      const reply = await dialog.showMessageBox(window, {
        type: "question",
        ...githubQuestionText(line(machine), line(repository), project, lasting),
        defaultId: 1, cancelId: 1, signal: controller.signal,
      });
      return reply.response === 0 && !controller.signal.aborted && !window.isDestroyed() && current();
    } finally {
      unsubscribe();
    }
  };
}
