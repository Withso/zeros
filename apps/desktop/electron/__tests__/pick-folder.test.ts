import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { windowStub } from "./fixtures/main-window";

const mocks = vi.hoisted(() => ({ showOpenDialog: vi.fn(), window: null as unknown }));
vi.mock("electron", () => ({ dialog: { showOpenDialog: mocks.showOpenDialog } }));
vi.mock("../ipc/events", () => ({ getMainWindow: () => mocks.window }));

import { pickFolder } from "../ipc/pick-folder";

const OPTIONS = { properties: ["openDirectory"], title: "Open Folder" };
const PICKED = { canceled: false, filePaths: ["/work/app"] };

beforeEach(() => {
  vi.useFakeTimers();
  mocks.showOpenDialog.mockReset().mockResolvedValue(PICKED);
  mocks.window = null;
});
afterEach(() => { vi.useRealTimers(); });

describe("the folder picker", () => {
  it("is a sheet on the window", async () => {
    const { win } = windowStub();
    mocks.window = win;
    await expect(pickFolder()).resolves.toBe("/work/app");
    expect(mocks.showOpenDialog).toHaveBeenCalledExactlyOnceWith(win, OPTIONS);
  });

  it("waits for a window that is still on its way to the screen", async () => {
    const { win, screen } = windowStub();
    screen.isVisible.mockReturnValue(false);
    screen.isMinimized.mockReturnValue(true);
    mocks.window = win;
    const picked = pickFolder();
    await vi.advanceTimersByTimeAsync(200);
    screen.isVisible.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(200);
    expect(mocks.showOpenDialog).not.toHaveBeenCalled();
    screen.isMinimized.mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(50);
    await expect(picked).resolves.toBe("/work/app");
    expect(mocks.showOpenDialog).toHaveBeenCalledExactlyOnceWith(win, OPTIONS);
  });

  it.each(["is closed", "never shows"])("stands on its own when the window %s", async (how) => {
    if (how === "never shows") {
      const { win, screen } = windowStub();
      screen.isVisible.mockReturnValue(false);
      mocks.window = win;
    }
    const picked = pickFolder();
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(picked).resolves.toBe("/work/app");
    expect(mocks.showOpenDialog).toHaveBeenCalledExactlyOnceWith(OPTIONS);
  });

  it("opens once when it is chosen again, and again once it was closed", async () => {
    const { win, screen } = windowStub();
    mocks.window = win;
    let close!: (result: { canceled: boolean; filePaths: string[] }) => void;
    mocks.showOpenDialog.mockReturnValueOnce(new Promise((resolve) => { close = resolve; }));
    const first = pickFolder();
    await expect(pickFolder()).resolves.toBeNull();
    expect(mocks.showOpenDialog).toHaveBeenCalledOnce();
    expect(screen.focus).toHaveBeenCalledOnce();
    close({ canceled: true, filePaths: [] });
    await expect(first).resolves.toBeNull();
    await expect(pickFolder()).resolves.toBe("/work/app");
  });

  it("isn't blocked by a picker that went with its window", async () => {
    const gone = windowStub(), { win } = windowStub();
    mocks.window = gone.win;
    mocks.showOpenDialog.mockReturnValueOnce(new Promise(() => {}));
    void pickFolder();
    await vi.advanceTimersByTimeAsync(0);
    gone.screen.isDestroyed.mockReturnValue(true);
    mocks.window = win;
    await expect(pickFolder()).resolves.toBe("/work/app");
  });
});
