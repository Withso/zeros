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
import { runSessionId } from "../../../../platform/workspace-run-identity";

const {
  readRunInfo,
  nativeRuntime,
  activeFolder,
  loadProjects,
  refreshProjectCapabilities,
} = vi.hoisted(() => ({
  readRunInfo: vi.fn(),
  nativeRuntime: { value: false },
  activeFolder: { value: "/fixture/native-focus" },
  loadProjects: vi.fn(),
  refreshProjectCapabilities: vi.fn(),
}));

vi.mock("../../../../platform/git", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../../platform/git")>(),
  workspaceRunInfo: readRunInfo,
}));
vi.mock("../../../../platform/runtime", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../../platform/runtime")>(),
  isNativeRuntime: () => nativeRuntime.value,
}));
vi.mock("../../../../platform/bridge/active-bridge", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../../platform/bridge/active-bridge")>(),
  onActiveBridgeConnected: () => () => {},
}));
vi.mock("../../../../state/projects-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../../state/projects-store")>(),
  loadProjects,
}));
vi.mock("../../../../state/project-capabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../../state/project-capabilities")>(),
  refreshProjectCapabilities,
}));
vi.mock("../../../../state/use-projects", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../../state/use-projects")>(),
  notifyProjectsChanged: vi.fn(),
}));
vi.mock("../../../../state/workspace-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../../state/workspace-store")>(),
  selectActiveFolder: () => activeFolder.value,
}));

import { useRunStatuses } from "../../../terminal/use-run-status";
import { useProjectCapabilitiesRefresh } from "../../../use-project-capabilities-refresh";
import { subscribeRunStatusResumeIntent } from "../../../terminal/run-status-resume-intent";
import {
  resetGitRefreshKeysForTests,
  triggerGitRefresh,
  triggerGitRefreshForRunStatusResume,
  triggerGitRefreshForWorkspaceIdsForTests,
} from "../../../use-git-refresh-key";
import { RunActionOverlay } from "../terminal-tab";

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
  resetGitRefreshKeysForTests();
  nativeRuntime.value = false;
  activeFolder.value = "/fixture/native-focus";
  loadProjects.mockReset();
  refreshProjectCapabilities.mockReset();
  loadProjects.mockReturnValue([{ repoRoot: activeFolder.value }]);
  refreshProjectCapabilities.mockResolvedValue(false);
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
  vi.useRealTimers();
});

describe("Run action status presentation", () => {
  it.each([
    {
      label: "focus in native Local",
      folderKey: "/fixture/native-focus-local",
      workspaceId: "ws-native-focus-local",
      signal: "focus",
      cloud: false,
      laterFocus: false,
      postActionRace: true,
    },
    {
      label: "second genuine focus after visibility-only recovery",
      folderKey: "/fixture/native-success-focus-local",
      workspaceId: "ws-native-success-focus-local",
      signal: "visibility",
      cloud: false,
      laterFocus: false,
      postActionRace: false,
      followup: "visibility-second-focus",
    },
    {
      label: "fresh retry after reactivating following rejection",
      folderKey: "/fixture/native-reactivate",
      workspaceId: "ws-native-reactivate",
      signal: "focus",
      cloud: false,
      laterFocus: false,
      postActionRace: false,
      followup: "reactivate",
    },
    {
      label: "rejoins a pending retry after reactivating native Workbench",
      folderKey: "/fixture/native-reactivate-pending",
      workspaceId: "ws-native-reactivate-pending",
      signal: "focus",
      cloud: false,
      laterFocus: false,
      postActionRace: false,
      followup: "reactivate-pending",
    },
    {
      label: "older resume completion after newer resume and workspace refresh",
      folderKey: "/fixture/native-old-resume",
      workspaceId: "ws-native-old-resume",
      signal: "focus",
      cloud: false,
      laterFocus: false,
      postActionRace: false,
      followup: "older-intent-race",
    },
    {
      label: "active Local workspace switch after settled resume",
      folderKey: "/fixture/native-active-switch",
      workspaceId: "ws-native-active-switch",
      signal: "focus",
      cloud: false,
      laterFocus: false,
      postActionRace: false,
      followup: "active-switch",
    },
    {
      label: "active Cloud workspace switch after settled resume",
      folderKey: "cloud://00000000-0000-4000-8000-000000000001/00000000-0000-4000-8000-000000000003",
      workspaceId: "ws-native-active-switch-cloud",
      signal: "focus",
      cloud: true,
      laterFocus: false,
      postActionRace: false,
      followup: "active-switch",
    },
    {
      label: "focus immediately before native visibility return",
      folderKey: "/fixture/native-focus-visibility-local",
      workspaceId: "ws-native-focus-visibility-local",
      signal: "focus-visibility",
      cloud: false,
      laterFocus: false,
      postActionRace: false,
    },
    {
      label: "visibility/focus burst in native Local",
      folderKey: "/fixture/native-burst-local",
      workspaceId: "ws-native-burst-local",
      signal: "visibility-focus",
      cloud: false,
      laterFocus: true,
      postActionRace: false,
    },
    {
      label: "visibility/focus burst in native Cloud with unrelated Local work",
      folderKey: "cloud://00000000-0000-4000-8000-000000000001/00000000-0000-4000-8000-000000000002",
      workspaceId: "ws-native-burst-cloud",
      signal: "visibility-focus",
      cloud: true,
      laterFocus: false,
      postActionRace: false,
    },
  ])(
    "starts one Run read for $label while capability work is pending",
    async ({ folderKey, workspaceId, signal, cloud, laterFocus, postActionRace, followup }) => {
      const workspace = {
        id: workspaceId,
        repoRoot: folderKey,
        placement: cloud ? "cloud" : "local",
      } as Workspace;
      const capabilityRead = deferred<boolean>();
      const unrelatedLocalRead = deferred<boolean>();
      const reads: Array<ReturnType<typeof deferred<{
        actions: Record<string, WorkspaceRunActionStatus>;
      }>>> = [];
      let statusActive = true;
      let selectedWorkspace = workspace;
      let selectedFolder = folderKey;

      nativeRuntime.value = true;
      activeFolder.value = folderKey;
      vi.useFakeTimers();
      loadProjects.mockReturnValue(
        cloud
          ? [
              { repoRoot: folderKey },
              { repoRoot: "/fixture/unrelated-local" },
            ]
          : [{ repoRoot: folderKey }],
      );
      refreshProjectCapabilities.mockImplementation((project) =>
        cloud && project.repoRoot !== folderKey
          ? unrelatedLocalRead.promise
          : cloud
            ? Promise.resolve(false)
            : capabilityRead.promise,
      );
      readRunInfo.mockImplementation(() => {
        const read = deferred<{
          actions: Record<string, WorkspaceRunActionStatus>;
        }>();
        reads.push(read);
        return read.promise;
      });

      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "visible",
      });
      const container = document.createElement("div");
      containers.push(container);
      const root = createRoot(container);
      roots.push(root);
      const resumeIntentIds: string[] = [];
      const stopCapturingIntent = subscribeRunStatusResumeIntent(folderKey, (id) => {
        resumeIntentIds.push(id);
      });
      function Harness() {
        useProjectCapabilitiesRefresh();
        const snapshot = useRunStatuses(selectedWorkspace, selectedFolder, actions, statusActive);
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

      try {
        await act(async () => {
          root.render(h(Harness));
          await Promise.resolve();
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(50);
        });
        expect(refreshProjectCapabilities).toHaveBeenCalledTimes(cloud ? 2 : 1);
        expect(reads).toHaveLength(1);

        await act(async () => {
          reads[0].reject(new Error("offline"));
          await reads[0].promise.catch(() => {});
          await Promise.resolve();
        });
        expect(container.querySelector("button")?.textContent).toContain(
          "Start Fixture Check",
        );

        const setVisibility = (value: "hidden" | "visible") => {
          Object.defineProperty(document, "visibilityState", {
            configurable: true,
            value,
          });
          document.dispatchEvent(new Event("visibilitychange"));
        };
        if (signal === "focus") {
          await act(async () => {
            window.dispatchEvent(new Event("focus"));
            await Promise.resolve();
          });
        } else if (signal === "focus-visibility") {
          await act(async () => {
            setVisibility("hidden");
            Object.defineProperty(document, "visibilityState", {
              configurable: true,
              value: "visible",
            });
            window.dispatchEvent(new Event("focus"));
            document.dispatchEvent(new Event("visibilitychange"));
            await Promise.resolve();
          });
        } else {
          await act(async () => {
            setVisibility("hidden");
            setVisibility("visible");
            await Promise.resolve();
          });
          if (signal === "visibility-focus") {
            await act(async () => {
              await vi.advanceTimersByTimeAsync(183);
              window.dispatchEvent(new Event("focus"));
              await Promise.resolve();
            });
          }
        }

        expect(reads).toHaveLength(2);
        if (cloud) {
          expect(readRunInfo.mock.calls[1][0]).toMatchObject({
            workspaceId,
            sessionIds: [runSessionId(folderKey, action.id)],
          });
        }
        expect(container.querySelector("button")?.textContent).toContain(
          "Start Fixture Check",
        );
        expect(container.querySelector("button")?.disabled).toBe(false);
        expect(container.querySelector('[aria-busy="true"]')).toBeNull();
        expect(container.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(0);

        if (followup === "visibility-second-focus") {
          await act(async () => {
            reads[1].resolve({ actions: { [action.id]: finished } });
            await reads[1].promise;
            await Promise.resolve();
          });
          await act(async () => {
            window.dispatchEvent(new Event("focus"));
            await Promise.resolve();
          });
          expect(reads).toHaveLength(2);
          await act(async () => {
            window.dispatchEvent(new Event("focus"));
            await vi.advanceTimersByTimeAsync(50);
            await Promise.resolve();
          });
          capabilityRead.resolve(false);
          await act(async () => {
            await capabilityRead.promise;
            await Promise.resolve();
          });
          expect(reads).toHaveLength(3);
          await act(async () => {
            reads[2].resolve({ actions: { [action.id]: finished } });
            await reads[2].promise;
            await Promise.resolve();
          });
        } else if (followup === "active-switch") {
          await act(async () => {
            reads[1].resolve({ actions: { [action.id]: finished } });
            await reads[1].promise;
            capabilityRead.resolve(false);
            unrelatedLocalRead.resolve(false);
            await vi.advanceTimersByTimeAsync(50);
          });
          expect(reads).toHaveLength(2);
          selectedFolder = "/fixture/native-active-switch-other";
          selectedWorkspace = { id: `${workspaceId}-other`, repoRoot: selectedFolder } as Workspace;
          await act(async () => {
            root.render(h(Harness));
            await Promise.resolve();
          });
          expect(reads).toHaveLength(3);
          await act(async () => {
            reads[2].resolve({ actions: {} });
            await reads[2].promise;
          });
          selectedWorkspace = workspace;
          selectedFolder = folderKey;
          await act(async () => {
            root.render(h(Harness));
            await Promise.resolve();
          });
          expect(reads).toHaveLength(4);
          expect(readRunInfo.mock.calls[3][0].workspaceId).toBe(workspaceId);
          await act(async () => {
            reads[3].resolve({ actions: { [action.id]: finished } });
            await reads[3].promise;
          });
        } else if (followup === "reactivate") {
          await act(async () => {
            reads[1].reject(new Error("still offline"));
            await reads[1].promise.catch(() => {});
            await Promise.resolve();
          });
          capabilityRead.resolve(false);
          await act(async () => {
            await capabilityRead.promise;
            await vi.advanceTimersByTimeAsync(50);
            await Promise.resolve();
          });
          statusActive = false;
          await act(async () => {
            root.render(h(Harness));
            await Promise.resolve();
          });
          statusActive = true;
          await act(async () => {
            root.render(h(Harness));
            await Promise.resolve();
          });
          expect(reads).toHaveLength(3);
          expect(container.querySelector("button")?.textContent).toContain(
            "Start Fixture Check",
          );
          expect(container.querySelector("button")?.disabled).toBe(false);
          expect(container.querySelector('[aria-busy="true"]')).toBeNull();
          expect(container.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(0);
          await act(async () => {
            reads[2].resolve({ actions: { [action.id]: finished } });
            await reads[2].promise;
            await Promise.resolve();
          });
        } else if (followup === "reactivate-pending") {
          statusActive = false;
          await act(async () => {
            root.render(h(Harness));
            await Promise.resolve();
          });
          statusActive = true;
          await act(async () => {
            root.render(h(Harness));
            await Promise.resolve();
          });
          expect(reads).toHaveLength(2);
          expect(container.querySelector("button")?.textContent).toContain(
            "Start Fixture Check",
          );
          expect(container.querySelector("button")?.disabled).toBe(false);
          expect(container.querySelector('[aria-busy="true"]')).toBeNull();
          expect(container.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(0);
          await act(async () => {
            reads[1].resolve({ actions: { [action.id]: finished } });
            await reads[1].promise;
            await Promise.resolve();
          });
        } else if (followup === "older-intent-race") {
          await act(async () => {
            window.dispatchEvent(new Event("focus"));
            await Promise.resolve();
          });
          expect(resumeIntentIds).toHaveLength(2);
          expect(reads).toHaveLength(3);
          await act(async () => {
            triggerGitRefreshForWorkspaceIdsForTests([workspaceId]);
            await Promise.resolve();
          });
          expect(reads).toHaveLength(4);
          await act(async () => {
            triggerGitRefreshForRunStatusResume(folderKey, resumeIntentIds[0]);
            await Promise.resolve();
          });
          expect(reads).toHaveLength(4);
          await act(async () => {
            reads[3].resolve({ actions: { [action.id]: finished } });
            await reads[3].promise;
            await Promise.resolve();
          });
          await act(async () => {
            reads[1].reject(new Error("old resume failed"));
            reads[2].reject(new Error("new resume failed"));
            await Promise.all([reads[1].promise, reads[2].promise].map((p) => p.catch(() => {})));
            await Promise.resolve();
          });
          expect(
            container.querySelector("[data-run-action-copy-current]")?.textContent,
          ).toContain("Last run finished successfully.");
        } else if (postActionRace) {
          await act(async () => {
            triggerGitRefreshForWorkspaceIdsForTests([workspaceId]);
            await Promise.resolve();
          });
          expect(reads).toHaveLength(3);
          await act(async () => {
            capabilityRead.resolve(false);
            await capabilityRead.promise;
            await vi.advanceTimersByTimeAsync(50);
            await Promise.resolve();
          });
          expect(reads).toHaveLength(3);
          await act(async () => {
            reads[1].resolve({ actions: { [action.id]: failed } });
            await reads[1].promise;
            await Promise.resolve();
          });
          await act(async () => {
            reads[2].resolve({ actions: { [action.id]: finished } });
            await reads[2].promise;
            await Promise.resolve();
          });
          expect(
            container.querySelector("[data-run-action-copy-current]")?.textContent,
          ).toContain("Last run finished successfully.");
        } else if (laterFocus) {
          await act(async () => {
            window.dispatchEvent(new Event("focus"));
            await Promise.resolve();
          });
          expect(reads).toHaveLength(3);
          await act(async () => {
            reads[1].resolve({ actions: { [action.id]: failed } });
            await reads[1].promise;
            await Promise.resolve();
          });
          await act(async () => {
            reads[2].resolve({ actions: { [action.id]: finished } });
            await reads[2].promise;
            await Promise.resolve();
          });
        } else {
          await act(async () => {
            reads[1].resolve({ actions: { [action.id]: finished } });
            await reads[1].promise;
            await Promise.resolve();
          });
        }
        expect(
          container.querySelector("[data-run-action-label-current]")?.textContent,
        ).toBe("Run Fixture Check again");

        capabilityRead.resolve(false);
        unrelatedLocalRead.resolve(false);
        await act(async () => {
          await Promise.resolve();
          await vi.advanceTimersByTimeAsync(50);
          await Promise.resolve();
        });
        expect(reads).toHaveLength(
          followup === "older-intent-race" || followup === "active-switch"
            ? 4
            : followup === "reactivate-pending"
              ? 2
            : postActionRace || laterFocus || followup
              ? 3
              : 2,
        );
        expect(
          container.querySelector("[data-run-action-label-current]")?.textContent,
        ).toBe("Run Fixture Check again");
      } finally {
        stopCapturingIntent();
        capabilityRead.resolve(false);
        unrelatedLocalRead.resolve(false);
        await act(async () => {
          for (const read of reads) read.resolve({ actions: {} });
          await vi.advanceTimersByTimeAsync(50);
          await Promise.resolve();
        });
      }
    },
  );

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

    triggerGitRefresh(folderKey);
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

    triggerGitRefresh(folderKey);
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
});
