import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({ invoke: vi.fn(async (..._args: unknown[]) => undefined as unknown) }));
vi.mock("../../../platform/runtime", async (original) => ({
  ...(await original<typeof import("../../../platform/runtime")>()),
  nativeInvoke: native.invoke,
  useNativeRuntime: () => ({ ready: true }),
}));

import { BLANK, useSessionsStore } from "../../agent/sessions-store";
import { startQuitConfirmReporter } from "../quit-confirm";

const LOCAL_CWD = "/Users/dev/zeros/workspaces/Todoist/Independence";
const reports = () => native.invoke.mock.calls
  .filter(([command]) => command === "quit_confirm_report")
  .map(([, args]) => (args as { working: number }).working);

beforeEach(() => {
  vi.clearAllMocks();
  useSessionsStore.getState().clearAll();
});

describe("quit confirm reporter", () => {
  it("reports the Local working count only when it changes, and zero when it stops", () => {
    const stop = startQuitConfirmReporter();
    expect(reports()).toEqual([0]);

    useSessionsStore.getState().setSession("chat-a", { ...BLANK, agentId: "claude", cwd: LOCAL_CWD, status: "streaming" });
    useSessionsStore.getState().setSession("chat-a", { ...BLANK, agentId: "claude", cwd: LOCAL_CWD, status: "streaming" });
    expect(reports()).toEqual([0, 1]);

    useSessionsStore.getState().setSession("chat-a", { ...BLANK, agentId: "claude", cwd: LOCAL_CWD, status: "ready" });
    expect(reports()).toEqual([0, 1, 0]);

    useSessionsStore.getState().setSession("chat-b", { ...BLANK, agentId: "codex", cwd: LOCAL_CWD, status: "streaming" });
    stop();
    expect(reports()).toEqual([0, 1, 0, 1, 0]);
  });
});

describe("Ask before quitting setting", () => {
  it("reads on and explains when it applies", async () => {
    native.invoke.mockResolvedValueOnce({ enabled: true });
    const { loadQuitConfirmPreference } = await import("../quit-confirm");
    await loadQuitConfirmPreference();
    const { QuitConfirmSetting } = await import("../quit-confirm-setting");
    const html = renderToStaticMarkup(createElement(QuitConfirmSetting, { surfaceActive: true }));
    expect(html).toContain("Ask before quitting");
    expect(html).toContain("While Local agents are working.");
    expect(html).toContain('aria-checked="true"');
  });

  it("saves through main", async () => {
    native.invoke.mockResolvedValueOnce({ enabled: false });
    const { setQuitConfirmEnabled } = await import("../quit-confirm");
    await setQuitConfirmEnabled(false);
    expect(native.invoke).toHaveBeenCalledWith("quit_confirm_set", { enabled: false });
  });
});
