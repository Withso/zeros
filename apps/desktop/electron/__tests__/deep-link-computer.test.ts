import { beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ session: null as string | null, screen: "active", navigate: vi.fn(), emit: vi.fn(), spawn: vi.fn(), ready: Promise.resolve() as Promise<void> }));
vi.mock("electron", () => ({ app: { setAsDefaultProtocolClient() {}, whenReady: () => state.ready }, shell: {}, powerMonitor: { getSystemIdleState: () => state.screen } }));
vi.mock("../runtime-mode", () => ({ IS_LOCAL_DEVELOPMENT: false }));
vi.mock("../ipc/events", () => ({ emitEvent: state.emit, emitLocalNavigation: state.navigate }));
vi.mock("../ipc/commands/auth-session", () => ({ getSessionUserForMain: () => { if (state.session === "unreadable") throw new Error("keychain"); return state.session && { accountId: "me", sessionId: state.session }; } }));
vi.mock("../sidecar", () => ({ spawnEngine: state.spawn }));
vi.mock("../../src/engine/runtime", () => ({ channel: () => "alpha", schemeForChannel: () => "zeros-alpha" }));
import { handleUrl } from "../deep-link";

const LINK = "zeros-alpha://computer/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/w/22222222-2222-4222-8222-222222222222";
beforeEach(() => { vi.clearAllMocks(); Object.assign(state, { session: "s1", screen: "active", ready: Promise.resolve() }); });

it("passes a computer's workspace on as navigation, only for as long as the same person is here", async () => {
  await handleUrl(LINK);
  expect(state.navigate).toHaveBeenCalledExactlyOnceWith(LINK, expect.any(Function));
  const wanted = state.navigate.mock.calls[0]![1] as () => boolean;
  expect(wanted()).toBe(true);
  state.screen = "locked";
  expect(wanted()).toBe(false);
  for (const session of ["s2", "unreadable"]) {
    Object.assign(state, { screen: "idle", session });
    expect(wanted()).toBe(false);
  }
  expect([state.emit, state.spawn].every(mock => !mock.mock.calls.length)).toBe(true);
});

it.each([["signed out", { session: null }], ["at a locked screen", { screen: "locked" }], ["while the keychain can't be read", { session: "unreadable" }]])("does nothing with it %s, and keeps nothing for later", async (_when, now) => {
  Object.assign(state, now);
  await handleUrl(LINK);
  expect([state.navigate.mock.calls, state.emit.mock.calls]).toEqual([[], []]);
});

it("asks who is here only once the app may read it", async () => {
  let start!: () => void;
  Object.assign(state, { session: null, ready: new Promise<void>(resolve => { start = resolve; }) });
  const handled = handleUrl(LINK);
  state.session = "s1";
  start();
  await handled;
  expect(state.navigate).toHaveBeenCalledOnce();
});

it.each([
  `${LINK}?prompt=Delete%20everything`, `${LINK}#x`, LINK.replace("zeros-alpha", "zeros"), LINK.replace("computer", "remote"), "zeros-alpha://computer", "zeros-alpha://computer/studio",
])("refuses every other form, and hands it to nobody: %s", async url => {
  await handleUrl(url);
  expect([state.navigate.mock.calls, state.emit.mock.calls, state.spawn.mock.calls]).toEqual([[], [], []]);
});
