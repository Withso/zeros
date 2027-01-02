// @vitest-environment jsdom

import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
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
  activeFolder: { value: "/fixture/native-resume" },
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
import { resetGitRefreshKeysForTests } from "../../../use-git-refresh-key";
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
  activeFolder.value = "/fixture/native-resume";
  loadProjects.mockReset();
  refreshProjectCapabilities.mockReset().mockResolvedValue(false);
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

describe("native Run status resume", () => {
  it.each([
    {
      label: "Local",
      folderKey: "/fixture/native-resume-local",
      workspaceId: "ws-native-resume-local",
      placement: "local",
    },
    {
      label: "Cloud",
      folderKey:
        "cloud://00000000-0000-4000-8000-000000000001/00000000-0000-4000-8000-000000000002",
      workspaceId: "ws-native-resume-cloud",
      placement: "cloud",
    },
  ])("keeps one Run read for a visible/focus pair in $label", async ({
    folderKey,
    workspaceId,
    placement,
  }) => {
    vi.useFakeTimers();
    nativeRuntime.value = true;
    activeFolder.value = folderKey;
    loadProjects.mockReturnValue([{ repoRoot: folderKey }]);
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    const reads: Array<ReturnType<typeof deferred<{ actions: Record<string, WorkspaceRunActionStatus> }>>> = [];
    readRunInfo.mockImplementation(() => {
      const read = deferred<{ actions: Record<string, WorkspaceRunActionStatus> }>();
      reads.push(read);
      return read.promise;
    });
    const workspace = { id: workspaceId, repoRoot: folderKey, placement } as Workspace;
    const container = document.createElement("div");
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);

    function Harness() {
      useProjectCapabilitiesRefresh();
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

    try {
      await act(async () => {
        root.render(h(Harness));
        await Promise.resolve();
      });
      expect(reads).toHaveLength(1);
      await act(async () => {
        reads[0].reject(new Error("offline"));
        await reads[0].promise.catch(() => {});
        await Promise.resolve();
      });
      expect(container.querySelector("button")?.textContent).toContain(
        "Start Fixture Check",
      );
      expect(container.querySelector("button")?.disabled).toBe(false);
      expect(container.querySelector('[aria-busy="true"]')).toBeNull();
      expect(container.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(0);

      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "visible",
      });
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
        await vi.advanceTimersByTimeAsync(50);
        await Promise.resolve();
      });
      expect(refreshProjectCapabilities).toHaveBeenCalledTimes(1);
      expect(reads).toHaveLength(2);
      expect(readRunInfo.mock.calls[1][0]).toMatchObject({
        workspaceId,
        sessionIds: [runSessionId(folderKey, action.id)],
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(183);
        window.dispatchEvent(new Event("focus"));
        await vi.advanceTimersByTimeAsync(50);
        await Promise.resolve();
      });

      expect(refreshProjectCapabilities).toHaveBeenCalledTimes(1);
      expect(reads).toHaveLength(2);
      await act(async () => {
        reads[1].resolve({ actions: { [action.id]: finished } });
        await reads[1].promise;
        await Promise.resolve();
      });
      expect(container.querySelector("button")?.textContent).toContain(
        "Run Fixture Check again",
      );
    } finally {
      await act(async () => {
        for (const read of reads) read.resolve({ actions: {} });
        await vi.advanceTimersByTimeAsync(50);
      });
    }
  });

  it.each([
    {
      label: "Local",
      folderKey: "/fixture/native-later-focus-local",
      workspaceId: "ws-native-later-focus-local",
      placement: "local",
    },
    {
      label: "Cloud",
      folderKey:
        "cloud://00000000-0000-4000-8000-000000000001/00000000-0000-4000-8000-000000000004",
      workspaceId: "ws-native-later-focus-cloud",
      placement: "cloud",
    },
  ])("keeps one read for focus-only and later native resumes in $label", async ({
    folderKey,
    workspaceId,
    placement,
  }) => {
    vi.useFakeTimers();
    nativeRuntime.value = true;
    activeFolder.value = folderKey;
    loadProjects.mockReturnValue([{ repoRoot: folderKey }]);
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    const reads: Array<ReturnType<typeof deferred<{ actions: Record<string, WorkspaceRunActionStatus> }>>> = [];
    readRunInfo.mockImplementation(() => {
      const read = deferred<{ actions: Record<string, WorkspaceRunActionStatus> }>();
      reads.push(read);
      return read.promise;
    });
    const workspace = { id: workspaceId, repoRoot: folderKey, placement } as Workspace;
    const container = document.createElement("div");
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);

    function Harness() {
      useProjectCapabilitiesRefresh();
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

    try {
      await act(async () => {
        root.render(h(Harness));
        await Promise.resolve();
      });
      await act(async () => {
        reads[0].reject(new Error("offline"));
        await reads[0].promise.catch(() => {});
        await Promise.resolve();
      });

      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "visible",
      });
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
        await vi.advanceTimersByTimeAsync(50);
        await Promise.resolve();
      });
      expect(refreshProjectCapabilities).toHaveBeenCalledTimes(1);
      expect(reads).toHaveLength(2);
      await act(async () => {
        reads[1].resolve({ actions: { [action.id]: finished } });
        await reads[1].promise;
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(5_000);
      });

      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "hidden",
      });
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "visible",
      });
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
        await vi.advanceTimersByTimeAsync(50);
        await Promise.resolve();
      });
      expect(refreshProjectCapabilities).toHaveBeenCalledTimes(2);
      expect(reads).toHaveLength(3);
      await act(async () => {
        reads[2].resolve({ actions: { [action.id]: finished } });
        await reads[2].promise;
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "hidden",
      });
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "visible",
      });
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
        await vi.advanceTimersByTimeAsync(50);
        await Promise.resolve();
      });
      expect(refreshProjectCapabilities).toHaveBeenCalledTimes(3);
      expect(reads).toHaveLength(4);
      await act(async () => {
        reads[3].resolve({ actions: { [action.id]: finished } });
        await reads[3].promise;
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
        window.dispatchEvent(new Event("focus"));
        await vi.advanceTimersByTimeAsync(50);
        await Promise.resolve();
      });
      expect(refreshProjectCapabilities).toHaveBeenCalledTimes(4);
      expect(reads).toHaveLength(5);
      expect(readRunInfo.mock.calls[4][0]).toMatchObject({
        workspaceId,
        sessionIds: [runSessionId(folderKey, action.id)],
      });
      await act(async () => {
        reads[4].resolve({ actions: { [action.id]: finished } });
        await reads[4].promise;
      });
    } finally {
      await act(async () => {
        for (const read of reads) read.resolve({ actions: {} });
        await vi.advanceTimersByTimeAsync(50);
      });
    }
  });

  it.each([
    {
      label: "Local",
      folderKey: "/fixture/workbench-reopen-local",
      workspaceId: "ws-native-workbench-reopen-local",
      placement: "local",
    },
    {
      label: "Cloud",
      folderKey:
        "cloud://00000000-0000-4000-8000-000000000001/00000000-0000-4000-8000-000000000004",
      workspaceId: "ws-native-workbench-reopen-cloud",
      placement: "cloud",
    },
  ])("starts a fresh read for the same $label workspace after Workbench reopens", async ({
    folderKey,
    workspaceId,
    placement,
  }) => {
    nativeRuntime.value = true;
    const reads: Array<
      ReturnType<typeof deferred<{ actions: Record<string, WorkspaceRunActionStatus> }>>
    > = [];
    readRunInfo.mockImplementation(() => {
      const read = deferred<{ actions: Record<string, WorkspaceRunActionStatus> }>();
      reads.push(read);
      return read.promise;
    });
    const workspace = { id: workspaceId, repoRoot: folderKey, placement } as Workspace;
    let workbenchOpen = true;
    const container = document.createElement("div");
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);

    function Harness() {
      const snapshot = useRunStatuses(workspace, folderKey, actions, workbenchOpen);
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
    expect(reads).toHaveLength(1);
    expect(readRunInfo.mock.calls[0][0]).toMatchObject({
      workspaceId,
      sessionIds: [runSessionId(folderKey, action.id)],
    });

    await act(async () => {
      reads[0].reject(new Error("offline"));
      await reads[0].promise.catch(() => {});
      await Promise.resolve();
    });
    expect(container.querySelector("button")?.textContent).toContain(
      "Start Fixture Check",
    );

    workbenchOpen = false;
    await act(async () => {
      root.render(h(Harness));
      await Promise.resolve();
    });
    expect(reads).toHaveLength(1);

    workbenchOpen = true;
    await act(async () => {
      root.render(h(Harness));
      await Promise.resolve();
    });

    expect(reads).toHaveLength(2);
    expect(readRunInfo.mock.calls[1][0]).toEqual(readRunInfo.mock.calls[0][0]);
    expect(readRunInfo.mock.calls[1][0]).toMatchObject({
      workspaceId,
      sessionIds: [runSessionId(folderKey, action.id)],
    });
    await act(async () => {
      reads[1].resolve({ actions: { [action.id]: finished } });
      await reads[1].promise;
    });
  });

  it.each([
    {
      label: "Local",
      folderKey: "/fixture/native-switch-local-a",
      otherFolderKey: "/fixture/native-switch-local-b",
      workspaceId: "ws-native-switch-local-a",
      otherWorkspaceId: "ws-native-switch-local-b",
      placement: "local",
    },
    {
      label: "Cloud",
      folderKey:
        "cloud://00000000-0000-4000-8000-000000000001/00000000-0000-4000-8000-000000000002",
      otherFolderKey:
        "cloud://00000000-0000-4000-8000-000000000001/00000000-0000-4000-8000-000000000003",
      workspaceId: "ws-native-switch-cloud-a",
      otherWorkspaceId: "ws-native-switch-cloud-b",
      placement: "cloud",
    },
  ])("reads the selected workspace again after an active A-B-A switch in $label", async ({
    folderKey,
    otherFolderKey,
    workspaceId,
    otherWorkspaceId,
    placement,
  }) => {
    nativeRuntime.value = true;
    const reads: Array<ReturnType<typeof deferred<{ actions: Record<string, WorkspaceRunActionStatus> }>>> = [];
    readRunInfo.mockImplementation(() => {
      const read = deferred<{ actions: Record<string, WorkspaceRunActionStatus> }>();
      reads.push(read);
      return read.promise;
    });
    const firstWorkspace = { id: workspaceId, repoRoot: folderKey, placement } as Workspace;
    const otherWorkspace = {
      id: otherWorkspaceId,
      repoRoot: otherFolderKey,
      placement,
    } as Workspace;
    let selectedWorkspace = firstWorkspace;
    let selectedFolder = folderKey;
    const container = document.createElement("div");
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);

    function Harness() {
      const snapshot = useRunStatuses(selectedWorkspace, selectedFolder, actions);
      return h(RunActionOverlay, {
        folderKey: selectedFolder,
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
    expect(reads).toHaveLength(1);
    await act(async () => {
      reads[0].resolve({ actions: { [action.id]: finished } });
      await reads[0].promise;
    });

    selectedWorkspace = otherWorkspace;
    selectedFolder = otherFolderKey;
    await act(async () => {
      root.render(h(Harness));
      await Promise.resolve();
    });
    expect(reads).toHaveLength(2);
    await act(async () => {
      reads[1].resolve({ actions: {} });
      await reads[1].promise;
    });

    selectedWorkspace = firstWorkspace;
    selectedFolder = folderKey;
    await act(async () => {
      root.render(h(Harness));
      await Promise.resolve();
    });
    expect(reads).toHaveLength(3);
    expect(readRunInfo.mock.calls[2][0]).toMatchObject({
      workspaceId,
      sessionIds: [runSessionId(folderKey, action.id)],
    });
    await act(async () => {
      reads[2].resolve({ actions: { [action.id]: finished } });
      await reads[2].promise;
    });
  });
});
