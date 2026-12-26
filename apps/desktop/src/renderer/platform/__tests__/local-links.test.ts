import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
  native: true,
}));
vi.mock("../runtime", () => ({
  nativeInvoke: state.invoke,
  nativeListen: state.listen,
  isNativeRuntime: () => state.native,
}));
vi.mock("../../config/release-channel", () => ({ CHANNEL: "alpha" }));

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  state.native = true;
});

describe("Local link native boundary", () => {
  it("routes inline click intents through the same channel fence and retires them on unsubscribe", async () => {
    state.native = false;
    state.invoke.mockResolvedValue({ channel: "dev" });
    const { onLocalNavigation, openLocalLink } = await import("../local-links");
    const handler = vi.fn();
    const off = await onLocalNavigation(handler);
    openLocalLink("zeros-dev://chat/clicked");
    await vi.waitFor(() => expect(handler).toHaveBeenCalledExactlyOnceWith({ scheme: "zeros-dev", kind: "chat", id: "clicked" }));
    openLocalLink("zeros-alpha://chat/foreign");
    await Promise.resolve();
    expect(handler).toHaveBeenCalledTimes(1);
    off();
    openLocalLink("zeros-dev://chat/retired");
    await Promise.resolve();
    expect(handler).toHaveBeenCalledTimes(1);
    expect(state.listen).not.toHaveBeenCalled();
  });

  it("opens a paired computer's workspace from this window's own link, never from the operating system's", async () => {
    const remote = "remote://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
    let fromSystem!: (value: unknown) => void;
    state.listen.mockImplementation(async (_name, handler) => { fromSystem = handler; return vi.fn(); });
    state.invoke.mockImplementation(async (name) => name === "app_info" ? { channel: "dev" } : null);
    const { onLocalNavigation, openLocalLink } = await import("../local-links");
    const handler = vi.fn();
    const off = await onLocalNavigation(handler);
    fromSystem(remote);
    openLocalLink(remote);
    await vi.waitFor(() => expect(handler).toHaveBeenCalledExactlyOnceWith({ kind: "remote", destination: remote }));
    off();
  });

  it("marks what a computer link names, and drops one of another channel", async () => {
    let fromSystem!: (value: unknown) => void;
    state.listen.mockImplementation(async (_name, handler) => { fromSystem = handler; return vi.fn(); });
    state.invoke.mockImplementation(async (name) => name === "app_info" ? { channel: "dev" } : null);
    const { onLocalNavigation } = await import("../local-links");
    const handler = vi.fn();
    const off = await onLocalNavigation(handler), path = "computer/11111111-1111-4111-8111-111111111111/w/22222222-2222-4222-8222-222222222222";
    fromSystem(`zeros-alpha://${path}`);
    fromSystem(`zeros-dev://${path}?prompt=hello`);
    fromSystem(`zeros-dev://${path}`);
    await vi.waitFor(() => expect(handler).toHaveBeenCalled());
    expect(handler.mock.calls).toEqual([[{ kind: "remote", destination: "remote://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222", fromLink: true }]]);
    off();
  });

  it("delivers a channel's Create link and drops a foreign one", async () => {
    state.native = false;
    state.invoke.mockResolvedValue({ channel: "dev" });
    const { onLocalNavigation, openLocalLink } = await import("../local-links");
    const handler = vi.fn();
    const off = await onLocalNavigation(handler);
    openLocalLink("zeros-alpha://create?repo=acme/web");
    openLocalLink("zeros-dev://create?repo=acme/web&branch=x");
    await vi.waitFor(() => expect(handler).toHaveBeenCalledExactlyOnceWith({
      scheme: "zeros-dev", kind: "create", repository: "acme/web", branch: "x",
    }));
    off();
  });

  it("does not overwrite an inline click with an older pending native intent", async () => {
    state.listen.mockResolvedValue(vi.fn());
    let finish!: (value: unknown) => void;
    state.invoke.mockImplementation((name) => name === "app_info" ? Promise.resolve({ channel: "dev" }) : new Promise((resolve) => { finish = resolve; }));
    const { onLocalNavigation, openLocalLink } = await import("../local-links");
    const handler = vi.fn();
    const off = await onLocalNavigation(handler);
    openLocalLink("zeros-dev://chat/clicked");
    finish("zeros-dev://chat/old");
    await vi.waitFor(() => expect(handler).toHaveBeenCalledExactlyOnceWith({ scheme: "zeros-dev", kind: "chat", id: "clicked" }));
    off();
  });

  it.each(["stable", "alpha", "dev"])(
    "copies main's authoritative %s channel",
    async (channel) => {
      state.invoke.mockResolvedValue({ channel });
      const { resolveLocalLinkScheme } = await import("../local-links");
      const expected = channel === "stable" ? "zeros" : `zeros-${channel}`;
      expect(await resolveLocalLinkScheme()).toBe(expected);
      expect(await resolveLocalLinkScheme()).toBe(expected);
      expect(state.invoke).toHaveBeenCalledExactlyOnceWith("app_info");
    },
  );

  it("falls back to the build channel when native info is unavailable", async () => {
    state.invoke.mockRejectedValue(new Error("older shell"));
    expect(
      await (await import("../local-links")).resolveLocalLinkScheme(),
    ).toBe("zeros-alpha");
  });

  it("subscribes before consuming a pending link and rejects foreign or malformed events", async () => {
    let listener!: (value: unknown) => void;
    state.listen.mockImplementation(async (_name, callback) => {
      listener = callback;
      return vi.fn();
    });
    state.invoke.mockImplementation(async (name) => {
      if (name === "app_info") return { channel: "alpha" };
      expect(listener).toBeTypeOf("function");
      return "zeros-alpha://chat/one";
    });
    const handler = vi.fn();
    const off = await (
      await import("../local-links")
    ).onLocalNavigation(handler);
    await vi.waitFor(() =>
      expect(handler).toHaveBeenCalledWith({
        scheme: "zeros-alpha",
        kind: "chat",
        id: "one",
      }),
    );
    handler.mockClear();
    listener("zeros://chat/one");
    listener("zeros-alpha://chat/one?start=true");
    listener({ id: "one" });
    await Promise.resolve();
    expect(handler).not.toHaveBeenCalled();
    off();
    expect(state.invoke).toHaveBeenLastCalledWith("local_navigation_ready", {
      ready: false,
    });
    listener("zeros-alpha://chat/two");
    await Promise.resolve();
    expect(handler).not.toHaveBeenCalled();
  });

  it("delivers this channel's cloud workspace link, normalized, and refuses another channel's", async () => {
    let listener!: (value: unknown) => void;
    state.listen.mockImplementation(async (_name, callback) => {
      listener = callback;
      return vi.fn();
    });
    state.invoke.mockImplementation(async (name) => (name === "app_info" ? { channel: "alpha" } : null));
    const handler = vi.fn();
    const off = await (await import("../local-links")).onLocalNavigation(handler);
    const org = "5d2f8c1a-3b7e-4f90-a6d4-9c1e2b7f8a35", ws = "6e3a9d2b-4c8f-4a01-b7e5-0d2f3c8a9b46";
    listener(`zeros://cloud-workspace/${org}/${ws}`);
    listener(`zeros-alpha://cloud-workspace/${org}/${ws}?x=1`);
    listener(`zeros-alpha://cloud-workspace/${org.toUpperCase()}/${ws}`);
    await vi.waitFor(() => expect(handler).toHaveBeenCalledExactlyOnceWith({
      scheme: "zeros-alpha", kind: "cloud-workspace", organizationId: org, workspaceId: ws,
    }));
    off();
  });

  it("does not replay a pending IPC reply over a newer live intent", async () => {
    let listener!: (value: unknown) => void;
    let finish!: (value: unknown) => void;
    state.listen.mockImplementation(async (_name, callback) => {
      listener = callback;
      return vi.fn();
    });
    state.invoke.mockImplementation((name) =>
      name === "app_info"
        ? Promise.resolve({ channel: "stable" })
        : new Promise((resolve) => {
            finish = resolve;
          }),
    );
    const handler = vi.fn();
    await (await import("../local-links")).onLocalNavigation(handler);
    listener("zeros://chat/new");
    finish("zeros://chat/old");
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
    expect(handler.mock.calls[0]?.[0].id).toBe("new");
  });

  it("does not let an older asynchronous mount suspend its replacement", async () => {
    const listeners: Array<(value: unknown) => void> = [];
    state.listen.mockImplementation(async (_name, callback) => {
      listeners.push(callback);
      return vi.fn();
    });
    state.invoke.mockImplementation(async (name) =>
      name === "app_info" ? { channel: "stable" } : null,
    );
    const { onLocalNavigation } = await import("../local-links");
    const oldHandler = vi.fn(), nextHandler = vi.fn();
    const first = onLocalNavigation(oldHandler);
    const second = onLocalNavigation(nextHandler);
    const [stopOld, stopNext] = await Promise.all([first, second]);
    stopOld();
    expect(state.invoke).not.toHaveBeenCalledWith("local_navigation_ready", {
      ready: false,
    });
    for (const listener of listeners) listener("zeros://chat/current");
    await vi.waitFor(() => expect(nextHandler).toHaveBeenCalledOnce());
    expect(oldHandler).not.toHaveBeenCalled();
    stopNext();
    expect(state.invoke).toHaveBeenLastCalledWith("local_navigation_ready", {
      ready: false,
    });
  });
});
