// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AntigravitySettingsSnapshot } from "../../../../../shared/antigravity-settings";

const state = vi.hoisted(() => ({
  data: undefined as AntigravitySettingsSnapshot | undefined,
  error: null as Error | null,
  loading: false,
  invoke: vi.fn(),
  listen: vi.fn(),
}));
vi.mock("../../../state/use-cached-read", () => ({ useCachedRead: () => state }));
vi.mock("../../../platform/runtime", async original => ({
  ...(await original<typeof import("../../../platform/runtime")>()),
  nativeInvoke: state.invoke,
  nativeListen: state.listen,
}));

import { AntigravitySettings } from "../antigravity-settings";
import { providerAuthChanged } from "../../../platform/provider-auth-state";

let container: HTMLDivElement;
let root: Root;
async function render(active = true) {
  await act(async () => root.render(createElement(AntigravitySettings, { surfaceActive: active })));
  return container.innerHTML;
}

function recoverySnapshot() {
  state.data = {
    ...state.data!, method: null, status: "unavailable", credentialRecovery: true,
    accountError: "Couldn’t read the saved Antigravity connection.",
  };
}

function button(label: string, scope: ParentNode = document) {
  return [...scope.querySelectorAll("button")].find(candidate => candidate.textContent?.trim() === label);
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.data = {
    method: "cli", keyConfigured: false, executablePath: "",
    version: "1.5.23", installAvailable: false, status: "connected", limits: [],
  };
  state.error = null;
  state.loading = false;
  state.invoke.mockReset();
  state.listen.mockReset().mockResolvedValue(() => {});
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("Antigravity Settings", () => {
  it("shows the account, plan, and switch action even when usage is unavailable", async () => {
    state.data = { ...state.data!, plan: "Google AI Pro", upgrade: true, usageError: "Couldn’t load usage limits. Try Refresh." };
    const html = await render();
    for (const content of [
      "Sign in with Google", "CLI", "API key", "Connected", "Google account", "Google AI Pro",
      "Switch account", "Upgrade", "Couldn’t load usage limits.", "Installed 1.5.23",
      "Open in Finder", "Antigravity executable path", "~/.gemini/antigravity-cli/settings.json",
    ]) expect(html).toContain(content);
    expect(html).not.toContain("Install Antigravity");
  });

  it("describes a saved key without claiming it is an authenticated Google account", async () => {
    state.data = { ...state.data!, method: "apiKey", keyConfigured: true, status: "disconnected" };
    const html = await render();
    expect(html).toContain("API key configured");
    expect(html).toContain('type="password"');
    expect(html).toContain("Replace saved key");
    expect(html).toContain(">Remove<");
    expect(html).not.toContain("Switch account");
    expect(html).not.toContain("Google account</dd>");
  });

  it("clears the entered key after the native save acknowledges it", async () => {
    state.data = { ...state.data!, method: "apiKey", keyConfigured: false, status: "disconnected" };
    state.invoke.mockResolvedValue(undefined);
    await render();
    const field = container.querySelector<HTMLInputElement>('input[type="password"]')!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    const key = "fixture-key-input";
    await act(async () => {
      setValue.call(field, key);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => field.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(state.invoke).toHaveBeenCalledWith("antigravity_settings", { action: "saveKey", key });
    expect(field.value).toBe("");
  });

  it.each([
    ["install", "Install Antigravity"],
    ["login", "Sign in with Google"],
  ])("shows native install progress during %s and unsubscribes on completion", async (action, label) => {
    state.data = { ...state.data!, version: null, installAvailable: true, status: "disconnected" };
    const off = vi.fn();
    let report!: (value: number | string) => void;
    state.listen.mockImplementation(async (event, listener) => {
      if (event !== "antigravity-install-progress") return () => {};
      report = listener;
      return off;
    });
    let finish!: () => void;
    state.invoke.mockImplementation(async (_command, request) => {
      if (request?.action !== action) return;
      await new Promise<void>(resolve => { finish = resolve; });
      if (action === "login") return { attemptId: "00000000-0000-4000-8000-000000000001" };
    });
    await render();
    await act(async () => button(label)!.click());
    expect(state.invoke).toHaveBeenCalledWith("antigravity_settings", { action });
    expect(state.listen).toHaveBeenCalledWith("antigravity-install-progress", expect.any(Function));
    await act(async () => report(40));
    expect(container.textContent).toContain("Downloading Antigravity… 40%");
    await act(async () => report("installing"));
    expect(container.textContent).toContain("Installing Antigravity…");
    await act(async () => finish());
    expect(off).toHaveBeenCalledOnce();
    expect(container.textContent).not.toContain("Installing Antigravity…");
    if (action === "login") expect(container.textContent).toContain("Google verification code");
  });

  it("shows explicit installation on a missing managed runtime", async () => {
    state.data = { ...state.data!, version: null, installAvailable: true, status: "disconnected" };
    const html = await render();
    expect(html).toContain("Install to connect");
    expect(html).toContain("Install Antigravity");
  });

  it("requires confirmation before resetting an unreadable saved connection", async () => {
    recoverySnapshot();
    state.invoke.mockImplementation(async (_command, request) => {
      if (request.action === "resetConnection") {
        state.data = { ...state.data!, method: "cli", status: "connected", credentialRecovery: undefined, accountError: undefined };
      }
    });
    await render();
    expect(state.invoke).not.toHaveBeenCalled();
    await act(async () => button("Reset saved connection", container)?.click());
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain("Reset saved connection?");
    expect(state.invoke).not.toHaveBeenCalled();

    await act(async () => button("Reset connection", dialog!)?.click());
    expect(state.invoke).toHaveBeenCalledExactlyOnceWith("antigravity_settings", { action: "resetConnection" });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(button("Reset saved connection", container)).toBeUndefined();
    expect(container.textContent).toContain("Connected");
  });

  it("dismisses a stale confirmation when the device credential revision changes", async () => {
    recoverySnapshot();
    await render();
    await act(async () => button("Reset saved connection", container)?.click());
    expect(document.querySelector('[role="dialog"]')).toBeTruthy();
    await act(async () => providerAuthChanged());
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(state.invoke).not.toHaveBeenCalled();
  });

  it("cancels only the sign-in attempt started by a surface that became inactive", async () => {
    let deliver!: (result: { attemptId: string }) => void;
    const login = new Promise(accept => { deliver = accept; });
    state.invoke.mockImplementation((_command, request) =>
      request.action === "login" ? login : Promise.resolve(),
    );
    await render();
    expect(state.invoke).not.toHaveBeenCalled();
    const button = Array.from(container.querySelectorAll("button"))
      .find(candidate => candidate.textContent === "Switch account");
    expect(button).toBeDefined();
    await act(async () => button!.click());
    expect(state.invoke).toHaveBeenCalledWith("antigravity_settings", { action: "login" });
    expect(await render(false)).toBe("");
    const attemptId = "00000000-0000-4000-8000-000000000001";
    await act(async () => deliver({ attemptId }));
    expect(state.invoke).toHaveBeenCalledWith("antigravity_settings", { action: "cancelLogin", attemptId });
    expect(container.textContent).toBe("");
  });
});
