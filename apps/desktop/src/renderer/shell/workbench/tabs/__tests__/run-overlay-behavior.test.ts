// @vitest-environment jsdom

import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { chromium } from "@playwright/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunAction } from "@zeros/protocol/run-actions";
import type {
  Workspace,
  WorkspaceRunActionStatus,
} from "../../../../platform/git";

const { readRunInfo, readRunLog, refreshGeneration } = vi.hoisted(() => ({
  readRunInfo: vi.fn(),
  readRunLog: vi.fn(),
  refreshGeneration: { value: 0 },
}));

vi.mock("../../../../platform/git", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../../platform/git")>(),
  workspaceRunInfo: readRunInfo,
  workspaceRunLog: readRunLog,
}));
vi.mock("../../../use-git-refresh-key", () => ({
  useGitRefreshKey: () => refreshGeneration.value,
}));

import { useRunStatuses } from "../../../terminal/use-run-status";
import { toast } from "../../../../shared/ui/primitives/elements";
import { RemoteRunLog } from "../../../terminal/remote-run";
import { RunActionOverlay } from "../terminal-tab";
import {
  clearRunPending,
  getRunPending,
  setRunPending,
} from "../../../terminal/run-pending-store";
import { runSessionId } from "../../../../platform/workspace-run-identity";
import type { TerminalSession } from "../../../terminal/terminal-store";

const action: RunAction = {
  id: "fixture-check",
  name: "Fixture Check",
  command: "pnpm test",
  icon: "play",
};
const actions = [action];
const finished: WorkspaceRunActionStatus = {
  state: "finished",
  live: false,
  oneShot: true,
  startedAt: 0,
  endedAt: 1,
};
const failed: WorkspaceRunActionStatus = {
  state: "failed",
  live: false,
  oneShot: true,
  startedAt: 0,
  endedAt: 2,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const roots: Root[] = [];
const containers: HTMLElement[] = [];
let visibilityDescriptor: PropertyDescriptor | undefined;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  refreshGeneration.value = 0;
  readRunInfo.mockReset();
  visibilityDescriptor = Object.getOwnPropertyDescriptor(document, "visibilityState");
});

afterEach(async () => {
  await act(async () => {
    for (const root of roots.splice(0)) root.unmount();
  });
  for (const container of containers.splice(0)) container.remove();
  if (visibilityDescriptor) {
    Object.defineProperty(document, "visibilityState", visibilityDescriptor);
  } else {
    Reflect.deleteProperty(document, "visibilityState");
  }
  vi.unstubAllGlobals();
});

describe("Run action status presentation", () => {
  it.each([
    {
      label: "Personal Local",
      workspaceId: "ws-l16-failed-personal",
      folderKey: "/fixture/failed-personal",
    },
    {
      label: "historical organization Local",
      workspaceId: "ws-l16-failed-org-local",
      folderKey: "/fixture/failed-org-local",
    },
    {
      label: "organization Cloud",
      workspaceId: "ws-l16-failed-cloud",
      folderKey:
        "cloud://11111111-1111-4111-8111-111111111111/33333333-3333-4333-8333-333333333333",
    },
  ])("offers Start after a failed cold read and retries when $label becomes active", async ({
    workspaceId,
    folderKey,
  }) => {
    const initial = deferred<{
      actions: Record<string, WorkspaceRunActionStatus>;
    }>();
    const retry = deferred<{
      actions: Record<string, WorkspaceRunActionStatus>;
    }>();
    const activeRetry = deferred<{
      actions: Record<string, WorkspaceRunActionStatus>;
    }>();
    const refresh = deferred<{
      actions: Record<string, WorkspaceRunActionStatus>;
    }>();
    readRunInfo
      .mockReturnValueOnce(initial.promise)
      .mockReturnValueOnce(retry.promise)
      .mockReturnValueOnce(activeRetry.promise)
      .mockReturnValueOnce(refresh.promise);
    const workspace = { id: workspaceId, repoRoot: folderKey } as Workspace;
    let currentWorkspace = workspace;
    let currentFolder = folderKey;
    let active = true;
    const container = document.createElement("div");
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);
    const onStart = vi.fn();
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    function Harness() {
      const snapshot = useRunStatuses(currentWorkspace, currentFolder, actions, active);
      return h(RunActionOverlay, {
        folderKey: currentFolder,
        action,
        session: null,
        status: snapshot.statuses[action.id] ?? null,
        runStatusesReady: snapshot.ready,
        runStatusesFailed: snapshot.failed,
        visible: false,
        onStart,
      });
    }

    await act(async () => {
      root.render(h(Harness));
      await Promise.resolve();
    });
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
    expect(readRunInfo).toHaveBeenCalledTimes(1);

    await act(async () => {
      initial.reject(new Error("offline"));
      await initial.promise.catch(() => {});
      await Promise.resolve();
    });

    const start = container.querySelector("button") as HTMLButtonElement | null;
    expect(start).not.toBeNull();
    expect(start?.textContent).toContain("Start Fixture Check");
    expect(start?.disabled).toBe(false);
    expect(container.querySelector('[aria-busy="true"]')).toBeNull();
    expect(container.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(0);
    act(() => start?.click());
    expect(onStart).toHaveBeenCalledTimes(1);

    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
    });
    expect(readRunInfo).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[aria-busy="true"]')).toBeNull();
    expect(container.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(0);
    expect(container.querySelector("button")?.textContent).toContain("Start Fixture Check");
    expect(container.querySelector("button")?.disabled).toBe(false);
    await act(async () => {
      retry.reject(new Error("offline"));
      await retry.promise.catch(() => {});
      await Promise.resolve();
    });
    expect(container.querySelector("button")?.textContent).toContain("Start Fixture Check");
    expect(container.querySelector("button")?.disabled).toBe(false);

    active = false;
    currentWorkspace = {
      ...workspace,
      id: `${workspaceId}-other`,
      repoRoot: `${folderKey}-other`,
    } as Workspace;
    currentFolder = `${folderKey}-other`;
    await act(async () => {
      root.render(h(Harness));
      await Promise.resolve();
    });
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
    expect(container.querySelector("button")).toBeNull();
    expect(readRunInfo).toHaveBeenCalledTimes(2);

    currentWorkspace = workspace;
    currentFolder = folderKey;
    active = false;
    await act(async () => {
      root.render(h(Harness));
      await Promise.resolve();
    });
    active = true;
    await act(async () => {
      root.render(h(Harness));
      await Promise.resolve();
    });
    expect(readRunInfo).toHaveBeenCalledTimes(3);
    expect(container.querySelector('[aria-busy="true"]')).toBeNull();
    expect(container.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(0);
    expect(container.querySelector("button")?.disabled).toBe(false);
    await act(async () => {
      activeRetry.resolve({ actions: { [action.id]: finished } });
      await activeRetry.promise;
      await Promise.resolve();
    });
    expect(
      container.querySelector("[data-run-action-label-current]")?.textContent,
    ).toBe("Run Fixture Check again");

    refreshGeneration.value = 1;
    await act(async () => {
      root.render(h(Harness));
      await Promise.resolve();
    });
    expect(readRunInfo).toHaveBeenCalledTimes(4);
    expect(container.querySelector('[aria-busy="true"]')).toBeNull();
    expect(
      container.querySelector("[data-run-action-copy-current]")?.textContent,
    ).toContain("Last run finished successfully.");

    await act(async () => {
      refresh.reject(new Error("offline"));
      await refresh.promise.catch(() => {});
      await Promise.resolve();
    });
    expect(
      container.querySelector("[data-run-action-copy-current]")?.textContent,
    ).toContain("Last run finished successfully.");

    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
    });
    expect(readRunInfo).toHaveBeenCalledTimes(4);
  });

  it.each([
    {
      label: "Personal Local",
      workspaceId: "ws-l16-personal",
      folderKey: "/fixture/personal",
    },
    {
      label: "historical organization Local",
      workspaceId: "ws-l16-org-local",
      folderKey: "/fixture/org-local",
    },
    {
      label: "organization Cloud",
      workspaceId: "ws-l16-cloud",
      folderKey:
        "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222",
    },
  ])("shows a quiet placeholder and retains confirmed status in $label", async ({
    workspaceId,
    folderKey,
  }) => {
    const initial = deferred<{
      actions: Record<string, WorkspaceRunActionStatus>;
    }>();
    const refresh = deferred<{
      actions: Record<string, WorkspaceRunActionStatus>;
    }>();
    readRunInfo.mockReturnValueOnce(initial.promise).mockReturnValueOnce(refresh.promise);
    const workspace = { id: workspaceId, repoRoot: folderKey } as Workspace;
    const container = document.createElement("div");
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);

    function Harness() {
      const snapshot = useRunStatuses(workspace, folderKey, actions);
      return h(RunActionOverlay, {
        folderKey,
        action,
        session: null,
        status: snapshot.statuses[action.id] ?? null,
        runStatusesReady: snapshot.ready,
        runStatusesFailed: snapshot.failed,
        visible: false,
        onStart: () => {},
      });
    }

    await act(async () => {
      root.render(h(Harness));
      await Promise.resolve();
    });
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
    expect(container.querySelectorAll('[data-slot="skeleton"]').length).toBeGreaterThan(0);
    expect(container.querySelector("button")).toBeNull();

    await act(async () => {
      initial.resolve({ actions: { [action.id]: finished } });
      await initial.promise;
      await Promise.resolve();
    });
    expect(container.querySelector('[aria-busy="true"]')).toBeNull();
    expect(
      container.querySelector("[data-run-action-label-current]")?.textContent,
    ).toBe("Run Fixture Check again");

    refreshGeneration.value = 1;
    await act(async () => {
      root.render(h(Harness));
      await Promise.resolve();
    });
    expect(readRunInfo).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[aria-busy="true"]')).toBeNull();
    expect(
      container.querySelector("[data-run-action-label-current]")?.textContent,
    ).toBe("Run Fixture Check again");
    expect(
      container.querySelector("[data-run-action-copy-current]")?.textContent,
    ).toContain("Last run finished successfully.");

    await act(async () => {
      refresh.resolve({ actions: { [action.id]: failed } });
      await refresh.promise;
      await Promise.resolve();
    });
    expect(
      container.querySelector("[data-run-action-copy-current]")?.textContent,
    ).toContain("Last run failed.");
  });

  it("uses one reserved control layout for Start and Run again", () => {
    const renderControl = (status: WorkspaceRunActionStatus | null) => {
      const host = document.createElement("div");
      host.innerHTML = renderToStaticMarkup(
        h(RunActionOverlay, {
          folderKey: "/fixture/control",
          action,
          session: null,
          status,
          runStatusesReady: true,
          runStatusesFailed: false,
          visible: false,
          onStart: () => {},
        }),
      );
      return host.querySelector("[data-run-action-control]");
    };

    const start = renderControl(null);
    const rerun = renderControl(finished);
    expect(start?.querySelector("[data-run-action-label-current]")?.textContent)
      .toBe("Start Fixture Check");
    expect(rerun?.querySelector("[data-run-action-label-current]")?.textContent)
      .toBe("Run Fixture Check again");
    for (const control of [start, rerun]) {
      expect(control?.querySelectorAll("[data-run-action-label-reserve]")).toHaveLength(2);
      expect(control?.querySelector("[data-run-action-icon-slot]")).not.toBeNull();
    }
    expect(start?.className).toBe(rerun?.className);
  });

  it("reports a refused log in a toast, never as command output", async () => {
    const container = document.createElement("div"), root = createRoot(container);
    roots.push(root);
    const error = vi.spyOn(toast, "error").mockReturnValue(1);
    try {
      readRunLog.mockRejectedValueOnce(new Error("Access changed"));
      await act(async () => root.render(h(RemoteRunLog, {
        workspaceId: "/fixture/run", actionId: action.id, operationId: "first", running: true,
      })));
      expect(container.textContent).toBe("");
      expect(error).toHaveBeenCalledWith("Access changed");
    } finally { error.mockRestore(); }
  });

  it("keeps a blocked run on its usual empty surface without inline refusal text", () => {
    const markup = renderToStaticMarkup(h(RunActionOverlay, {
      folderKey: "/fixture/run", action, session: null, status: null, blocked: "Needs permission",
      runStatusesReady: true, runStatusesFailed: false, visible: true, onStart: () => {},
    }));
    expect(markup).toContain("data-run-action-control");
    expect(markup).toContain('aria-disabled="true"');
    expect(markup).not.toContain("Needs permission");
  });

  it("keeps the completed copy in a narrow pane when the hidden command is long", async () => {
    const longAction = {
      ...action,
      command: `pnpm run ${"verylongargument".repeat(40)}`,
    };
    const failedMarkup = renderToStaticMarkup(
      h(RunActionOverlay, {
        folderKey: "/fixture/narrow",
        action: longAction,
        session: null,
        status: null,
        runStatusesReady: false,
        runStatusesFailed: true,
        visible: false,
        onStart: () => {},
      }),
    );
    const markup = renderToStaticMarkup(
      h(RunActionOverlay, {
        folderKey: "/fixture/narrow",
        action: longAction,
        session: null,
        status: finished,
        runStatusesReady: true,
        runStatusesFailed: false,
        visible: false,
        onStart: () => {},
      }),
    );
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage({
        viewport: { width: 220, height: 180 },
      });
      await page.setContent(`<style>
        * { box-sizing: border-box; }
        body { margin: 0; }
        [data-run-pane] { position: relative; width: 220px; height: 180px; overflow: hidden; }
        .absolute { position: absolute; }
        .inset-0 { inset: 0; }
        .flex { display: flex; }
        .flex-col { flex-direction: column; }
        .items-center { align-items: center; }
        .justify-center { justify-content: center; }
        .gap-2 { gap: 8px; }
        .px-6 { padding-inline: 24px; }
        .h-full { height: 100%; }
        .min-h-0 { min-height: 0; }
        .min-w-0 { min-width: 0; }
        .flex-1 { flex: 1 1 0%; }
        .m-0 { margin: 0; }
        .max-w-sm { max-width: 24rem; }
        .text-center { text-align: center; }
        .text-xs { font-size: 12px; }
        [class~="leading-4.5"] { line-height: 18px; }
        .size-8 { width: 32px; height: 32px; }
        .grid { display: grid; }
        .invisible { visibility: hidden; }
        .col-start-1 { grid-column-start: 1; }
        .row-start-1 { grid-row-start: 1; }
        .block { display: block; }
        .truncate { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .overflow-hidden { overflow: hidden; }
        [data-run-action-control] { display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; padding: 4px 6px; }
        [data-run-action-icon-slot] { display: inline-flex; width: 14px; height: 14px; flex: 0 0 14px; }
      </style><div data-run-pane data-run-state="failed">${failedMarkup}</div><div data-run-pane data-run-state="success">${markup}</div>`);
      const bounds = await page.evaluate(() => {
        const pane = document.querySelector('[data-run-state="success"]')!.getBoundingClientRect();
        const copy = document.querySelector('[data-run-state="success"] [data-run-action-copy-current]')!;
        const failedControl = document.querySelector('[data-run-state="failed"] [data-run-action-control]');
        const successControl = document.querySelector('[data-run-state="success"] [data-run-action-control]')!;
        const range = document.createRange();
        range.selectNodeContents(copy);
        const text = range.getBoundingClientRect();
        return {
          paneLeft: pane.left,
          paneRight: pane.right,
          textLeft: text.left,
          textRight: text.right,
          failedControlWidth: failedControl?.getBoundingClientRect().width ?? null,
          successControlWidth: successControl.getBoundingClientRect().width,
        };
      });
      expect(bounds.failedControlWidth).not.toBeNull();
      expect(bounds.failedControlWidth).toBe(bounds.successControlWidth);
      expect(bounds.textLeft).toBeGreaterThanOrEqual(bounds.paneLeft);
      expect(bounds.textRight).toBeLessThanOrEqual(bounds.paneRight);
      expect(Math.abs((bounds.textLeft + bounds.textRight - bounds.paneLeft - bounds.paneRight) / 2))
        .toBeLessThanOrEqual(1);
    } finally {
      await browser.close();
    }
  });

  it.each([
    { label: "Local", folderKey: "/fixture/pending" },
    {
      label: "Cloud",
      folderKey:
        "cloud://11111111-1111-4111-8111-111111111111/44444444-4444-4444-8444-444444444444",
    },
  ])("shows Starting and a busy Rerun from the click until the engine answers ($label)", ({ folderKey }) => {
    const id = runSessionId(folderKey, action.id);
    const render = (session: TerminalSession | null) => {
      const host = document.createElement("div");
      host.innerHTML = renderToStaticMarkup(
        h(RunActionOverlay, {
          folderKey,
          action,
          session,
          status: finished,
          runStatusesReady: true,
          runStatusesFailed: false,
          visible: true,
          onStart: () => {},
        }),
      );
      return host;
    };
    const session = { id, folder: folderKey, title: action.name, createdAt: 0, alive: false } as TerminalSession;
    expect(render(null).textContent).not.toContain("Starting");
    expect(render(session).querySelector("button")?.disabled).toBe(false);
    setRunPending(id, "starting");
    try {
      const tab = render(null);
      expect(tab.textContent).toContain("Starting Fixture Check…");
      expect(tab.querySelector("[data-run-action-control]")).toBeNull();
      const rerun = render(session).querySelector("button");
      expect(rerun?.textContent).toContain("Rerun");
      expect(rerun?.disabled).toBe(true);
      expect(rerun?.getAttribute("aria-busy")).toBe("true");
    } finally {
      clearRunPending(id);
    }
  });

  it("ends a pending Stop only when a status read shows the run is no longer live", async () => {
    const folderKey = "/fixture/stopping";
    const id = runSessionId(folderKey, action.id);
    const running: WorkspaceRunActionStatus = { state: "running", live: true, oneShot: true, startedAt: 0, endedAt: null };
    readRunInfo
      .mockResolvedValueOnce({ actions: { [action.id]: running } })
      .mockResolvedValueOnce({ actions: { [action.id]: { ...running, state: "stopped", live: false, endedAt: 3 } } });
    const workspace = { id: "ws-stopping", repoRoot: folderKey } as Workspace;
    const container = document.createElement("div");
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);
    function Harness() {
      useRunStatuses(workspace, folderKey, actions, true);
      return null;
    }
    setRunPending(id, "stopping");
    await act(async () => {
      root.render(h(Harness));
      await Promise.resolve();
    });
    expect(getRunPending(id)).toBe("stopping");
    refreshGeneration.value = 1;
    await act(async () => {
      root.render(h(Harness));
      await Promise.resolve();
    });
    expect(readRunInfo).toHaveBeenCalledTimes(2);
    expect(getRunPending(id)).toBeNull();
  });
});
