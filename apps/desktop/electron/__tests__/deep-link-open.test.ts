import { beforeEach, describe, expect, it, vi } from "vitest";

// `zeros://open?path=…` is an UNTRUSTED entry point — any web page can fire one
// with a single click — so these cases pin both halves of its contract: the
// guards that decide whether the engine re-roots at all, and the fact that a
// refusal is now reported to the renderer instead of dying in a console.error.

const emitEvent = vi.fn<(name: string, payload: unknown) => void>();
const tellWindow = vi.fn<(name: string, payload: unknown, options?: { open?: boolean }) => void>();
const windowListens = vi.fn<(name: string, about: string) => Promise<boolean>>(async () => true);
const spawnEngine = vi.fn<(p: string) => Promise<number>>(async () => 4242);
const assertIsDirectory = vi.fn<(p: string) => void>();
const isSystemDir = vi.fn<(p: string) => boolean>(() => false);
const isPlausibleProject = vi.fn<(p: string) => boolean>(() => true);

vi.mock("electron", () => ({ app: { on: vi.fn(), setAsDefaultProtocolClient: vi.fn() } }));
vi.mock("../ipc/events", () => ({
  emitEvent: (name: string, payload: unknown) => emitEvent(name, payload),
  tellWindow: (...args: Parameters<typeof tellWindow>) => tellWindow(...args),
  windowListens: (name: string, about: string) => windowListens(name, about),
}));
vi.mock("../sidecar", () => ({
  assertIsDirectory: (p: string) => assertIsDirectory(p),
  isSystemDir: (p: string) => isSystemDir(p),
  isPlausibleProject: (p: string) => isPlausibleProject(p),
  spawnEngine: (p: string) => spawnEngine(p),
}));
vi.mock("../../src/engine/runtime", () => ({
  channel: () => "stable",
  schemeForChannel: () => "zeros",
}));

const { handleUrl } = await import("../deep-link");

const told = (name: string) =>
  tellWindow.mock.calls.filter((c) => c[0] === name).map((c) => c[1]);

beforeEach(() => {
  vi.clearAllMocks();
  isSystemDir.mockReturnValue(false);
  isPlausibleProject.mockReturnValue(true);
});

describe("zeros://open", () => {
  it("escapes decoded control characters in failure logs", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      isPlausibleProject.mockReturnValue(false);
      await handleUrl("zeros://open?path=" + encodeURIComponent("/tmp/a\nFORGED\u001b[31m"));
      const logged = String(error.mock.calls[0]?.[0]);
      for (const control of ["\r", "\n", "\u001b"]) expect(logged).not.toContain(control);
    } finally { error.mockRestore(); }
  });
  it("re-roots the engine and announces the root for a real project", async () => {
    await handleUrl("zeros://open?path=/Users/me/proj");
    expect(spawnEngine).toHaveBeenCalledWith("/Users/me/proj");
    expect(told("project-changed")).toEqual([
      { root: "/Users/me/proj", port: 4242 },
    ]);
    expect(told("project-open-failed")).toEqual([]);
  });

  it("leaves the engine where it is until the window's page can add the folder", async () => {
    let listen!: (listening: boolean) => void;
    windowListens.mockImplementationOnce(() => new Promise((resolve) => { listen = resolve; }));
    const opening = handleUrl("zeros://open?path=/Users/me/proj");
    expect(windowListens).toHaveBeenCalledExactlyOnceWith("project-changed", "/Users/me/proj");
    expect(spawnEngine).not.toHaveBeenCalled();
    listen(true);
    await opening;
    expect(spawnEngine).toHaveBeenCalledOnce();
  });

  it("forgets the folder when the window went away meanwhile", async () => {
    windowListens.mockResolvedValueOnce(false);
    await handleUrl("zeros://open?path=/Users/me/proj");
    expect(spawnEngine).not.toHaveBeenCalled();
    expect(tellWindow).not.toHaveBeenCalled();
  });

  it("reports a link with no path instead of failing silently", async () => {
    await handleUrl("zeros://open");
    expect(spawnEngine).not.toHaveBeenCalled();
    expect(told("project-open-failed")).toEqual([
      { root: null, reason: expect.stringContaining("folder") },
    ]);
  });

  it("refuses a system directory and says why", async () => {
    // A web page can fire zeros://open?path=/ with one click; re-rooting there
    // would widen the remotely-reachable file/PTY surface.
    isSystemDir.mockReturnValue(true);
    await handleUrl("zeros://open?path=/");
    expect(spawnEngine).not.toHaveBeenCalled();
    const [failure] = told("project-open-failed") as {
      root: string;
      reason: string;
    }[];
    expect(failure.root).toBe("/");
    expect(failure.reason).toContain("system directory");
  });

  it("refuses a folder that isn't a project and says why", async () => {
    isPlausibleProject.mockReturnValue(false);
    await handleUrl("zeros://open?path=/Users/me/Downloads");
    expect(spawnEngine).not.toHaveBeenCalled();
    expect(
      (told("project-open-failed") as { reason: string }[])[0].reason,
    ).toContain("not a project folder");
  });

  it("reports a failed engine respawn", async () => {
    spawnEngine.mockRejectedValueOnce(new Error("port in use"));
    await handleUrl("zeros://open?path=/Users/me/proj");
    expect(told("project-changed")).toEqual([]);
    expect(
      (told("project-open-failed") as { reason: string }[])[0].reason,
    ).toBe("port in use");
  });

  it("opens the window for an invite, and for nothing else that it can't use", async () => {
    // The team-invite handler is the sole `deep-link` subscriber — routing
    // open-failures away from that channel must not strand invites.
    for (const link of ["zeros://invite?token=abc", "zeros://invite?invitation_token=abc"]) {
      await handleUrl(link);
      expect(tellWindow).toHaveBeenLastCalledWith("deep-link", link);
    }
    tellWindow.mockClear();
    for (const link of ["zeros://invite?code=abc", "zeros://something"]) {
      await handleUrl(link);
      expect(emitEvent).toHaveBeenLastCalledWith("deep-link", link);
    }
    expect(tellWindow).not.toHaveBeenCalled();
  });
});
