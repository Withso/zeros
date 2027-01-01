import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UpdaterStatus } from "../../../platform/updater";
import type { ClientUpgradeRequired } from "../../../../../shared/client-compatibility";

type Effect = { deps: unknown[]; cleanup?: () => void };
const fixture = vi.hoisted(() => ({
  status: { kind: "idle", revision: 0 } as UpdaterStatus,
  enabled: false,
  working: false,
  setup: false as boolean | null,
  run: false,
  readSetup: vi.fn(),
  readDeferredSetup: vi.fn(),
  page: new EventTarget() as EventTarget & { visibilityState: DocumentVisibilityState },
  idleSeconds: 600,
  required: null as ClientUpgradeRequired | null,
  install: vi.fn(async () => {}),
  invoke: vi.fn(),
  showToast: vi.fn(),
  dismissToast: vi.fn(),
  info: vi.fn(),
  warning: vi.fn(),
  error: vi.fn(),
  menuCheck: undefined as (() => void) | undefined,
  states: [] as unknown[],
  effects: [] as Effect[],
  pendingEffects: [] as Array<() => void>,
  stateIndex: 0,
  effectIndex: 0,
  dirty: false,
}));

// Exercise the real orchestration and its cleanup with controlled commits.
// Holding a render lets the tests deliver activity/opt-out at the deadline.
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useState: (initial: unknown) => {
    const index = fixture.stateIndex++;
    if (!(index in fixture.states)) fixture.states[index] = initial;
    return [
      fixture.states[index],
      (next: unknown) => {
        if (Object.is(fixture.states[index], next)) return;
        fixture.states[index] = next;
        fixture.dirty = true;
      },
    ];
  },
  useCallback: (callback: unknown) => callback,
  useRef: (initial: unknown) => {
    const index = fixture.stateIndex++;
    fixture.states[index] ??= { current: initial };
    return fixture.states[index];
  },
  useSyncExternalStore: (subscribe: (listener: () => void) => () => void, snapshot: () => unknown) => {
    const index = fixture.effectIndex++;
    if (fixture.effects[index]?.deps[0] !== subscribe) {
      fixture.pendingEffects.push(() => {
        fixture.effects[index]?.cleanup?.();
        fixture.effects[index] = { deps: [subscribe], cleanup: subscribe(() => {}) };
      });
    }
    return snapshot();
  },
  useEffect: (effect: () => void | (() => void), deps: unknown[]) => {
    const index = fixture.effectIndex++;
    const previous = fixture.effects[index];
    if (
      previous &&
      deps.every((value, i) => Object.is(value, previous.deps[i]))
    )
      return;
    fixture.pendingEffects.push(() => {
      previous?.cleanup?.();
      fixture.effects[index] = { deps, cleanup: effect() || undefined };
    });
  },
}));
vi.mock("../../../platform/updater", () => ({
  useUpdater: () => ({ status: fixture.status, install: fixture.install }),
}));
vi.mock("../../../platform/runtime", () => ({
  isElectron: () => true,
  nativeInvoke: fixture.invoke,
  nativeListen: async (event: string, listener: () => void) => {
    if (event !== "menu-check-for-updates") return () => {};
    fixture.menuCheck = listener;
    return () => {
      fixture.menuCheck = undefined;
    };
  },
}));
vi.mock("../../settings/update-settings", () => ({
  useRestartAutomaticallyOnUpdate: () => fixture.enabled,
  getRestartAutomaticallyOnUpdate: () => fixture.enabled,
}));
vi.mock("../../agent/sessions-store", () => ({
  useAnyAgentRunning: () => fixture.working,
  anyAgentHasActiveWork: (state: { working: boolean }) => state.working,
  useSessionsStore: { getState: () => ({ working: fixture.working }) },
}));
vi.mock("../../../platform/bridge/active-bridge", () => {
  const bridge = { executionIdentity: { kind: "local" } };
  return { getActiveBridge: () => bridge };
});
vi.mock("../../../platform/bridge/workspace-bridge", () => ({
  workspaceOp: fixture.readSetup,
}));
vi.mock("../local-setup-activity", async (original) => {
  const actual = await original<typeof import("../local-setup-activity")>();
  return {
    ...actual,
    readLocalWork: fixture.readDeferredSetup,
  };
});
vi.mock("../../../shared/ui/primitives/elements", () => ({
  showUpdateToast: fixture.showToast,
  dismissUpdateToast: fixture.dismissToast,
  pressUpdateToast: vi.fn(),
  toast: {
    info: fixture.info,
    warning: fixture.warning,
    success: vi.fn(),
    error: fixture.error,
  },
}));
vi.mock("../required-update-screen", () => ({
  RequiredUpdateScreen: () => null,
}));
vi.mock("../required-update-state", () => ({
  useRequiredUpdateStore: Object.assign(
    (select: (state: { required: ClientUpgradeRequired | null }) => unknown) =>
      select({ required: fixture.required }),
    {
      getState: () => ({
        required: fixture.required,
        requireUpdate: (value: ClientUpgradeRequired) => {
          fixture.required = value;
        },
      }),
    },
  ),
}));

import { UpdateNotifications } from "../update-notifications";
import { localWorkFrom } from "../local-setup-activity";

function render() {
  do {
    fixture.dirty = false;
    fixture.stateIndex = fixture.effectIndex = 0;
    UpdateNotifications();
    for (const effect of fixture.pendingEffects.splice(0)) effect();
  } while (fixture.dirty);
}

function ready(version = "1.2.3") {
  fixture.status = {
    kind: "ready",
    revision: fixture.status.revision + 1,
    version,
  };
  render();
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.stubGlobal("window", { setTimeout, clearTimeout });
  fixture.page.visibilityState = "visible";
  vi.stubGlobal("document", fixture.page);
  fixture.status = { kind: "idle", revision: 0 };
  fixture.enabled = fixture.working = fixture.dirty = false;
  fixture.setup = fixture.run = false;
  fixture.readSetup.mockImplementation(async () => ({ running: fixture.setup, runActions: fixture.run }));
  fixture.readDeferredSetup.mockImplementation(async () =>
    localWorkFrom({ running: fixture.setup, runActions: fixture.run }));
  fixture.required = null;
  fixture.idleSeconds = 600;
  fixture.invoke.mockImplementation(async (command: string) =>
    command === "system_idle_time" ? fixture.idleSeconds : undefined,
  );
  fixture.states = [];
  fixture.effects = [];
  fixture.pendingEffects = [];
});
afterEach(() => {
  for (const effect of fixture.effects) effect.cleanup?.();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("optional automatic update restarts", () => {
  it.each(["deferred", "automatic"])("offers Restart anyway after persistently running setup blocks %s restart", async mode => {
    fixture.setup = true;
    fixture.enabled = mode === "automatic";
    ready();
    await vi.advanceTimersByTimeAsync(0);
    render();
    if (mode === "deferred") {
      fixture.showToast.mock.lastCall![0].onRestartWhenIdle();
      render();
    }
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    render();
    expect(fixture.install).not.toHaveBeenCalled();
    const fallback = fixture.showToast.mock.lastCall?.[0];
    expect(fallback).toMatchObject({ activity: "Setup still running", restartLabel: "Restart anyway" });
    expect(fallback.onRestartWhenIdle).toBeUndefined();
    fallback.onRestart();
    expect(fixture.install).toHaveBeenCalledOnce();
  });

  it.each(["deferred", "automatic"])("resumes %s restart after setup finishes past the cap", async mode => {
    fixture.setup = true;
    fixture.enabled = mode === "automatic";
    ready();
    await vi.advanceTimersByTimeAsync(0);
    render();
    if (mode === "deferred") {
      fixture.showToast.mock.lastCall![0].onRestartWhenIdle();
      render();
    }
    await vi.advanceTimersByTimeAsync(330_000);
    render();
    expect(fixture.showToast).toHaveBeenLastCalledWith(expect.objectContaining({ activity: "Setup still running" }));
    fixture.readDeferredSetup.mockClear();
    fixture.dismissToast.mockClear();
    fixture.setup = false;
    await vi.advanceTimersByTimeAsync(4_999);
    expect(fixture.readDeferredSetup).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    render();
    expect(fixture.readDeferredSetup).toHaveBeenCalledOnce();
    expect(fixture.dismissToast).toHaveBeenCalled();
    expect(fixture.install).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fixture.install).toHaveBeenCalledExactlyOnceWith({ requireReady: true, whenIdle: true });
  });

  it("shows agents and offers deferred restart when work starts after the setup cap", async () => {
    fixture.enabled = fixture.setup = true;
    ready();
    await vi.advanceTimersByTimeAsync(330_000);
    render();
    expect(fixture.showToast).toHaveBeenLastCalledWith(expect.objectContaining({ activity: "Setup still running" }));

    fixture.working = true;
    render();
    expect(fixture.showToast).toHaveBeenLastCalledWith(expect.objectContaining({
      activity: "Agents running",
      onRestartWhenIdle: expect.any(Function),
    }));
    fixture.showToast.mock.lastCall![0].onRestartWhenIdle();
    fixture.enabled = false;
    render();
    fixture.setup = false;
    fixture.dismissToast.mockClear();
    await vi.advanceTimersByTimeAsync(35_000);
    render();
    expect(fixture.dismissToast).toHaveBeenCalled();
    expect(fixture.install).not.toHaveBeenCalled();

    fixture.working = false;
    render();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fixture.install).toHaveBeenCalledExactlyOnceWith({ requireReady: true, whenIdle: true });
  });

  it("retains the last setup activity while revalidating after the window returns", async () => {
    fixture.setup = true;
    ready();
    await vi.advanceTimersByTimeAsync(0);
    render();
    expect(fixture.showToast.mock.lastCall?.[0]).toMatchObject({ activity: "Setup script running" });
    fixture.page.visibilityState = "hidden";
    fixture.page.dispatchEvent(new Event("visibilitychange"));
    render();
    fixture.readSetup.mockImplementationOnce(() => new Promise(() => {}));
    fixture.showToast.mockClear();
    fixture.page.visibilityState = "visible";
    fixture.page.dispatchEvent(new Event("visibilitychange"));
    render();
    expect(fixture.showToast.mock.calls.map(([row]) => row.activity)).not.toContain(undefined);
    expect(fixture.readSetup).toHaveBeenCalledTimes(2);
  });

  it.each(["dismissed", "hidden"])("stops polling when the ready toast is %s", async (state) => {
    ready();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fixture.readSetup).toHaveBeenCalledTimes(2);

    if (state === "dismissed") {
      fixture.showToast.mock.lastCall![0].onDismiss();
    } else {
      fixture.page.visibilityState = "hidden";
      fixture.page.dispatchEvent(new Event("visibilitychange"));
    }
    render();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fixture.readSetup).toHaveBeenCalledTimes(2);

    if (state === "hidden") {
      fixture.page.visibilityState = "visible";
      fixture.page.dispatchEvent(new Event("visibilitychange"));
    } else {
      await vi.advanceTimersByTimeAsync(4 * 60 * 60 * 1_000);
    }
    render();
    expect(fixture.readSetup).toHaveBeenCalledTimes(3);
  });

  it("keeps the confirmed toast activity when a refresh fails", async () => {
    fixture.setup = true;
    ready();
    await vi.advanceTimersByTimeAsync(0);
    render();
    fixture.readSetup.mockRejectedValueOnce(new Error("unavailable"));
    await vi.advanceTimersByTimeAsync(1_000);
    render();
    expect(fixture.showToast).toHaveBeenLastCalledWith(expect.objectContaining({
      activity: "Setup script running",
      onRestartWhenIdle: expect.any(Function),
    }));
  });

  it("offers a quiet deferred restart while local setup is running", async () => {
    fixture.setup = true;
    ready();
    await vi.advanceTimersByTimeAsync(0);
    render();
    expect(fixture.showToast).toHaveBeenLastCalledWith(expect.objectContaining({
      description: "Version 1.2.3 is ready.",
      activity: "Setup script running",
      onRestartWhenIdle: expect.any(Function),
    }));
    fixture.showToast.mock.lastCall?.[0].onRestartWhenIdle();
    render();
    expect(fixture.info).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fixture.install).not.toHaveBeenCalled();
    expect(fixture.readSetup).toHaveBeenCalledTimes(1);
    expect(fixture.readDeferredSetup).toHaveBeenCalledTimes(12);
    fixture.setup = false;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fixture.readDeferredSetup).toHaveBeenCalledTimes(13);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fixture.install).toHaveBeenCalledExactlyOnceWith({ requireReady: true, whenIdle: true });
  });

  it("rechecks setup activity before an automatic restart can install", async () => {
    fixture.enabled = true;
    ready();
    fixture.setup = true;
    await vi.advanceTimersByTimeAsync(29_999);
    expect(fixture.readSetup).not.toHaveBeenCalled();
    expect(fixture.readDeferredSetup).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fixture.readDeferredSetup).toHaveBeenCalledTimes(1);
    expect(fixture.install).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(fixture.readDeferredSetup).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fixture.readDeferredSetup).toHaveBeenCalledTimes(2);
  });

  it("does not block an automatic restart on an unavailable setup read", async () => {
    fixture.enabled = true;
    fixture.setup = null;
    ready();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fixture.install).toHaveBeenCalledExactlyOnceWith({ requireReady: true, whenIdle: true });
  });

  it("holds an automatic restart while a run action is running and says so", async () => {
    fixture.enabled = fixture.run = true;
    ready();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fixture.install).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(330_000);
    render();
    const fallback = fixture.showToast.mock.lastCall?.[0];
    expect(fallback).toMatchObject({ activity: "Run action still running", restartLabel: "Restart anyway" });
    expect(fixture.install).not.toHaveBeenCalled();

    fixture.run = false;
    await vi.advanceTimersByTimeAsync(5_000);
    render();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fixture.install).toHaveBeenCalledExactlyOnceWith({ requireReady: true, whenIdle: true });
  });

  it("restarts now from Restart anyway while a run action keeps running", async () => {
    fixture.enabled = fixture.run = true;
    ready();
    await vi.advanceTimersByTimeAsync(360_000);
    render();
    fixture.showToast.mock.lastCall![0].onRestart();
    expect(fixture.install).toHaveBeenCalledOnce();
  });

  it.each([
    [false, false, true, "Run action running"],
    [false, true, true, "Setup and run action running"],
    [true, false, true, "Agents and run action running"],
    [true, true, true, "Agents, setup and run action running"],
  ])("names local run actions in the ready toast (agents %s, setup %s, run %s)", async (working, setup, run, activity) => {
    fixture.working = working;
    fixture.setup = setup;
    fixture.run = run;
    ready();
    await vi.advanceTimersByTimeAsync(0);
    render();
    expect(fixture.showToast).toHaveBeenLastCalledWith(expect.objectContaining({
      activity,
      onRestartWhenIdle: expect.any(Function),
    }));
  });

  it("shows when both an agent and setup are active", async () => {
    fixture.working = fixture.setup = true;
    ready();
    await vi.advanceTimersByTimeAsync(0);
    render();
    expect(fixture.showToast).toHaveBeenLastCalledWith(expect.objectContaining({
      activity: "Agents and setup running",
      onRestartWhenIdle: expect.any(Function),
    }));
    fixture.setup = false;
    await vi.advanceTimersByTimeAsync(1_000);
    render();
    expect(fixture.showToast).toHaveBeenLastCalledWith(expect.objectContaining({
      activity: "Agents running",
    }));
  });

  it("restarts by itself no more once an administrator has to be there, and leaves the button", async () => {
    fixture.enabled = true;
    fixture.status = { kind: "ready", revision: 1, version: "1.2.3", onlyByHand: true };
    render();
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(fixture.install).not.toHaveBeenCalled();
    const shown = fixture.showToast.mock.calls.at(-1)![0] as { title: string; onRestart(): void; onRestartWhenIdle?: unknown };
    expect(shown).toMatchObject({ title: "New update available" });
    expect(shown.onRestartWhenIdle).toBeUndefined();
    shown.onRestart();
    expect(fixture.install).toHaveBeenCalledOnce();
  });

  it("keeps the existing ready toast and never auto-restarts by default", async () => {
    ready();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fixture.install).not.toHaveBeenCalled();
    expect(fixture.showToast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "New update available" }),
    );
  });

  it.each<UpdaterStatus>([
    { kind: "idle", revision: 1 },
    { kind: "checking", revision: 1 },
    { kind: "available", revision: 1, version: "1.2.3" },
    {
      kind: "downloading",
      revision: 1,
      version: "1.2.3",
      downloaded: 100,
      total: 100,
    },
    { kind: "error", revision: 1, message: "Could not stage the update" },
  ])("waits for native staging during $kind", async (status) => {
    fixture.enabled = true;
    fixture.status = status;
    render();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fixture.install).not.toHaveBeenCalled();
    ready();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(fixture.install).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fixture.install).toHaveBeenCalledExactlyOnceWith({
      requireReady: true, whenIdle: true,
    });
    expect(fixture.showToast).not.toHaveBeenCalled();
  });

  it("arms an update that is already ready when the preference is enabled", async () => {
    ready();
    await vi.advanceTimersByTimeAsync(60_000);
    fixture.enabled = true;
    render();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fixture.install).toHaveBeenCalledExactlyOnceWith({
      requireReady: true, whenIdle: true,
    });
    // Revalidating the same ready version must not trigger a second install.
    ready();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fixture.install).toHaveBeenCalledOnce();
  });

  it("waits for a chat known only to the engine and then starts the grace period", async () => {
    fixture.enabled = true;
    fixture.status = { kind: "ready", revision: 1, version: "1.2.3", agentsWorking: true };
    render();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fixture.install).not.toHaveBeenCalled();
    ready();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fixture.install).toHaveBeenCalledExactlyOnceWith({ requireReady: true, whenIdle: true });
  });

  it("waits for work to finish and resets the full grace period when work resumes", async () => {
    fixture.enabled = fixture.working = true;
    ready();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fixture.install).not.toHaveBeenCalled();
    fixture.working = false;
    render();
    await vi.advanceTimersByTimeAsync(20_000);
    fixture.working = true;
    render();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fixture.install).not.toHaveBeenCalled();
    fixture.working = false;
    render();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(fixture.install).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fixture.install).toHaveBeenCalledExactlyOnceWith({
      requireReady: true, whenIdle: true,
    });
  });

  it("cancels an automatic restart on opt-out and restores the ready toast", async () => {
    fixture.enabled = true;
    ready();
    await vi.advanceTimersByTimeAsync(20_000);
    fixture.enabled = false;
    render();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fixture.install).not.toHaveBeenCalled();
    expect(fixture.showToast).toHaveBeenCalled();
  });

  it.each(["new work", "opt-out", "required update"])(
    "rechecks %s at the deadline before effect cleanup",
    async (change) => {
      fixture.enabled = true;
      ready();
      await vi.advanceTimersByTimeAsync(29_999);
      if (change === "new work") fixture.working = true;
      if (change === "opt-out") fixture.enabled = false;
      if (change === "required update")
        fixture.required = { minimumVersion: "2.0.0", latestVersion: "2.0.0" };
      await vi.advanceTimersByTimeAsync(1);
      expect(fixture.install).not.toHaveBeenCalled();
    },
  );

  it("cancels when readiness is lost and starts a fresh wait for a different staged version", async () => {
    fixture.enabled = true;
    ready();
    await vi.advanceTimersByTimeAsync(20_000);
    fixture.status = { kind: "error", revision: 2, message: "Staging failed" };
    render();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fixture.install).not.toHaveBeenCalled();
    ready();
    await vi.advanceTimersByTimeAsync(20_000);
    ready("1.2.4");
    await vi.advanceTimersByTimeAsync(29_999);
    expect(fixture.install).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fixture.install).toHaveBeenCalledOnce();
  });

  it("retains a separately requested manual idle restart after automatic opt-out", async () => {
    fixture.working = true;
    ready();
    fixture.showToast.mock.lastCall![0].onRestartWhenIdle();
    render();
    fixture.enabled = true;
    render();
    fixture.enabled = false;
    fixture.working = false;
    render();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fixture.install).toHaveBeenCalledExactlyOnceWith({
      requireReady: true, whenIdle: true,
    });
  });

  it("keeps manual immediate restart available with the preference off", () => {
    ready();
    fixture.showToast.mock.lastCall![0].onRestart();
    expect(fixture.install).toHaveBeenCalledOnce();
  });

  it("stops polling when a manual restart hides the toast", async () => {
    fixture.install.mockImplementationOnce(() => new Promise(() => {}));
    ready();
    fixture.showToast.mock.lastCall![0].onRestart();
    render();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fixture.readSetup).toHaveBeenCalledOnce();
  });

  it("keeps the toast in its restarting state until main's install finishes or fails, even after the click's call returns", async () => {
    ready();
    fixture.dismissToast.mockClear();
    fixture.showToast.mock.lastCall![0].onRestart();
    render();
    // It says so from the click on: macOS can take a minute before the app closes, and nothing else happens until then.
    const says = () => { const { title, description, progress, onRestart, onSeeChanges } = fixture.showToast.mock.lastCall![0]; return [title, description, progress, onRestart, onSeeChanges]; };
    const restarting = ["Restarting to update", "Zeros closes and opens again by itself. This can take a minute.", null, undefined, undefined];
    expect(says()).toEqual(restarting);
    fixture.status = { kind: "ready", revision: fixture.status.revision + 1, version: "1.2.3", installing: true };
    render();
    await vi.advanceTimersByTimeAsync(0);
    render();
    expect(says()).toEqual(restarting);
    expect(fixture.dismissToast).not.toHaveBeenCalled();
    fixture.showToast.mockClear();
    render();
    expect(fixture.showToast).not.toHaveBeenCalled();
    fixture.status = { kind: "error", revision: fixture.status.revision + 1, message: "The update couldn't be installed. Try again in a moment." };
    render();
    ready();
    expect(fixture.showToast).toHaveBeenCalled();
  });

  it("shows how far the download is when the press came while a newer version replaced the one that was ready", () => {
    ready();
    fixture.install.mockReturnValueOnce(new Promise<void>(() => {}));
    fixture.showToast.mock.lastCall![0].onRestart();
    fixture.status = { kind: "downloading", revision: fixture.status.revision + 1, version: "1.2.4", downloaded: 40, total: 100 };
    render();
    expect(fixture.showToast.mock.lastCall![0]).toMatchObject({ title: "Restarting to update", progress: 40 });
  });

  it("shows how far the download is when main has to fetch the update again for the restart", () => {
    for (const status of [{ kind: "checking" }, { kind: "available", version: "1.2.3" }, { kind: "downloading", version: "1.2.3", downloaded: 30, total: 100 }] as const) {
      fixture.status = { ...status, revision: fixture.status.revision + 1, installing: true };
      render();
      expect(fixture.showToast.mock.lastCall![0]).toMatchObject({ title: "Restarting to update", progress: status.kind === "downloading" ? 30 : null });
    }
    expect(fixture.dismissToast).not.toHaveBeenCalled();
  });

  it("says that the app restarts also when nobody pressed the notice's button", () => {
    fixture.status = { kind: "ready", revision: 1, version: "1.2.3", installing: true };
    render();
    expect(fixture.showToast.mock.lastCall![0]).toMatchObject({ title: "Restarting to update" });
  });

  it("does not restart again while main is installing", async () => {
    fixture.enabled = true;
    fixture.status = { kind: "ready", revision: 1, version: "1.2.3", installing: true };
    render();
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    render();
    expect(fixture.install).not.toHaveBeenCalled();
  });

  it("arms even if the user previously dismissed the ready toast", async () => {
    ready();
    fixture.showToast.mock.lastCall![0].onDismiss();
    render();
    fixture.enabled = true;
    render();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fixture.install).toHaveBeenCalledOnce();
  });

  it("reports a manual update check while automatic restart is armed without cancelling it", async () => {
    fixture.enabled = true;
    ready();
    await vi.advanceTimersByTimeAsync(20_000);
    fixture.invoke.mockImplementation(async (command: string) =>
      command === "updater_check" ? { version: "1.2.3" } : fixture.idleSeconds,
    );
    fixture.menuCheck!();
    await vi.advanceTimersByTimeAsync(0);
    render();
    expect(fixture.info).toHaveBeenCalledWith(
      "Zeros will restart to update once agents, setup and run actions are idle and you've been away for 10 minutes.",
    );
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fixture.install).toHaveBeenCalledOnce();
  });

  it("leaves required updates to their existing restart flow regardless of this preference", async () => {
    fixture.enabled = true;
    fixture.required = { minimumVersion: "1.2.3", latestVersion: "1.2.3" };
    ready();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fixture.install).not.toHaveBeenCalled();
    expect(fixture.showToast).not.toHaveBeenCalled();
  });

  it("waits until the user has been away for ten minutes", async () => {
    fixture.enabled = true;
    fixture.idleSeconds = 30;
    ready();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fixture.install).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(569_999);
    expect(fixture.install).not.toHaveBeenCalled();
    fixture.idleSeconds = 600;
    await vi.advanceTimersByTimeAsync(1);
    expect(fixture.install).toHaveBeenCalledExactlyOnceWith({
      requireReady: true, whenIdle: true,
    });
  });

  it("keeps waiting while the user stays active and reads idle time sparingly", async () => {
    fixture.enabled = true;
    fixture.idleSeconds = 0;
    ready();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(fixture.install).not.toHaveBeenCalled();
    const reads = fixture.invoke.mock.calls.filter(
      ([command]) => command === "system_idle_time",
    ).length;
    expect(reads).toBeGreaterThan(0);
    expect(reads).toBeLessThanOrEqual(7);
  });

  it("treats an unreadable idle time as activity", async () => {
    fixture.enabled = true;
    fixture.invoke.mockImplementation(async (command: string) => {
      if (command === "system_idle_time") throw new Error("unavailable");
    });
    ready();
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(fixture.install).not.toHaveBeenCalled();
  });

  it("rechecks agent work after the idle read returns", async () => {
    fixture.enabled = true;
    let away!: (seconds: number) => void;
    fixture.invoke.mockImplementation((command: string) =>
      command === "system_idle_time"
        ? new Promise<number>((resolve) => {
            away = resolve;
          })
        : Promise.resolve(undefined),
    );
    ready();
    await vi.advanceTimersByTimeAsync(30_000);
    fixture.working = true;
    away(600);
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.install).not.toHaveBeenCalled();
  });

  it("restarts a manually requested idle restart without waiting for the user to leave", async () => {
    fixture.working = true;
    fixture.idleSeconds = 0;
    ready();
    fixture.showToast.mock.lastCall![0].onRestartWhenIdle();
    render();
    fixture.working = false;
    render();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fixture.install).toHaveBeenCalledExactlyOnceWith({
      requireReady: true, whenIdle: true,
    });
  });

  it("cleans up a pending restart on unmount", async () => {
    fixture.enabled = true;
    ready();
    for (const effect of fixture.effects) effect.cleanup?.();
    fixture.effects = [];
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fixture.install).not.toHaveBeenCalled();
  });
});

describe("download progress after a manual check", () => {
  function status(next: Partial<UpdaterStatus> & { kind: UpdaterStatus["kind"] }) {
    fixture.status = { ...next, revision: fixture.status.revision + 1 } as UpdaterStatus;
    render();
  }
  async function checkFinds(version: string) {
    fixture.invoke.mockImplementation(async (command: string) =>
      command === "updater_check" ? { version } : fixture.idleSeconds,
    );
    fixture.menuCheck!();
    await vi.advanceTimersByTimeAsync(0);
    render();
  }
  const last = () => fixture.showToast.mock.lastCall![0];

  it("counts up in the update toast, then turns it into the ready toast", async () => {
    render();
    status({ kind: "available", version: "1.2.4" });
    await checkFinds("1.2.4");
    expect(last()).toMatchObject({ title: "Downloading update", description: "Version 1.2.4", progress: null });
    expect(last().onRestart).toBeUndefined();
    status({ kind: "downloading", version: "1.2.4", downloaded: 40, total: 100 });
    expect(last()).toMatchObject({ title: "Downloading update", description: "Version 1.2.4 · 40%", progress: 40 });
    status({ kind: "downloading", version: "1.2.4", downloaded: 250, total: 100 });
    expect(last()).toMatchObject({ description: "Version 1.2.4 · 100%", progress: 100 });
    ready("1.2.4");
    expect(last()).toMatchObject({ title: "New update available", description: "Version 1.2.4 is ready." });
    expect(last().onRestart).toBeTypeOf("function");
    expect(last().progress).toBeUndefined();
  });

  it("keeps a background download silent", () => {
    render();
    status({ kind: "available", version: "1.2.4" });
    status({ kind: "downloading", version: "1.2.4", downloaded: 40, total: 100 });
    expect(fixture.showToast).not.toHaveBeenCalled();
  });

  it("stops following when dismissed, and still offers the ready update", async () => {
    render();
    status({ kind: "downloading", version: "1.2.4", downloaded: 10, total: 100 });
    await checkFinds("1.2.4");
    expect(last().title).toBe("Downloading update");
    last().onDismiss();
    render();
    expect(fixture.dismissToast).toHaveBeenCalled();
    const shown = fixture.showToast.mock.calls.length;
    status({ kind: "downloading", version: "1.2.4", downloaded: 60, total: 100 });
    expect(fixture.showToast).toHaveBeenCalledTimes(shown);
    ready("1.2.4");
    expect(last().title).toBe("New update available");
  });

  it("says once when the followed download fails", async () => {
    render();
    status({ kind: "downloading", version: "1.2.4", downloaded: 10, total: 100 });
    await checkFinds("1.2.4");
    status({ kind: "idle" });
    expect(fixture.error).toHaveBeenCalledExactlyOnceWith("Couldn't download the update — try again in a bit.");
    expect(fixture.dismissToast).toHaveBeenCalled();
    const shown = fixture.showToast.mock.calls.length;
    status({ kind: "downloading", version: "1.2.4", downloaded: 20, total: 100 });
    expect(fixture.showToast).toHaveBeenCalledTimes(shown);
  });
});
