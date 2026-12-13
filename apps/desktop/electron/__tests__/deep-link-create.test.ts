import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  channel: "stable",
  localDevelopment: false,
  navigate: vi.fn(),
  emit: vi.fn(),
  spawn: vi.fn(),
}));
vi.mock("electron", () => ({
  app: { setAsDefaultProtocolClient: vi.fn() },
  shell: {},
}));
vi.mock("../runtime-mode", () => ({
  get IS_LOCAL_DEVELOPMENT() {
    return state.localDevelopment;
  },
}));
vi.mock("../ipc/events", () => ({
  emitEvent: state.emit,
  emitLocalNavigation: state.navigate,
}));
vi.mock("../sidecar", () => ({ spawnEngine: state.spawn }));
vi.mock("../../src/engine/runtime", () => ({
  channel: () => state.channel,
  schemeForChannel: (channel: string) =>
    channel === "stable" ? "zeros" : `zeros-${channel}`,
}));
import { handleUrl } from "../deep-link";

beforeEach(() => {
  vi.clearAllMocks();
  state.channel = "stable";
  state.localDevelopment = false;
});

describe("Create links", () => {
  it.each(["stable", "alpha", "dev"])(
    "routes %s's link through the navigation intent only, normalized",
    async (channel) => {
      state.channel = channel;
      const scheme = channel === "stable" ? "zeros" : `zeros-${channel}`;
      await handleUrl(`${scheme}://create?repo=acme/web&branch=feature/x`);
      expect(state.navigate).toHaveBeenCalledExactlyOnceWith(
        `${scheme}://create?repo=acme%2Fweb&branch=feature%2Fx`,
      );
      expect(state.emit).not.toHaveBeenCalled();
      expect(state.spawn).not.toHaveBeenCalled();
    },
  );

  it("opens Create in a local development build, which creates Local workspaces", async () => {
    state.channel = "dev";
    state.localDevelopment = true;
    await handleUrl("zeros-dev://create?repo=acme/web");
    expect(state.navigate).toHaveBeenCalledExactlyOnceWith("zeros-dev://create?repo=acme%2Fweb");
  });

  it.each([
    "zeros-alpha://create?repo=acme/web",
    "zeros://create?branch=main",
    "zeros://create?repo=acme/web&branch=a..b",
    "zeros://create?repo=acme/web&prompt=hi",
    "zeros://create/x?repo=acme/web",
  ])("refuses a malformed or foreign link without forwarding it: %s", async (url) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await handleUrl(url);
    expect(state.navigate).not.toHaveBeenCalled();
    expect(state.emit).not.toHaveBeenCalled();
    expect(state.spawn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
