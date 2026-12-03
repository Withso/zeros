import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AntigravitySettingsSnapshot } from "../../../../shared/antigravity-settings";

const state = vi.hoisted(() => ({
  data: undefined as AntigravitySettingsSnapshot | undefined,
  error: null as Error | null,
  loading: false,
}));
vi.mock("../../../state/use-cached-read", () => ({ useCachedRead: () => state }));

import { AntigravitySettings } from "../antigravity-settings";

const render = (active = true) => renderToStaticMarkup(createElement(AntigravitySettings, { surfaceActive: active }));

beforeEach(() => {
  state.data = {
    method: "cli", keyConfigured: false, executablePath: "",
    version: "1.5.23", installAvailable: false, status: "connected", limits: [],
  };
  state.error = null;
  state.loading = false;
});

describe("Antigravity Settings", () => {
  it("shows the account, plan, and switch action even when usage is unavailable", () => {
    state.data = { ...state.data!, plan: "Google AI Pro", upgrade: true, usageError: "Couldn’t load usage limits. Try Refresh." };
    const html = render();
    for (const content of [
      "Sign in with Google", "CLI", "API key", "Connected", "Google account", "Google AI Pro",
      "Switch account", "Upgrade", "Couldn’t load usage limits.", "Installed 1.5.23",
      "Open in Finder", "Antigravity executable path", "~/.gemini/antigravity-cli/settings.json",
    ]) expect(html).toContain(content);
    expect(html).not.toContain("Install Antigravity");
  });

  it("describes a saved key without claiming it is an authenticated Google account", () => {
    state.data = { ...state.data!, method: "apiKey", keyConfigured: true, status: "disconnected" };
    const html = render();
    expect(html).toContain("API key configured");
    expect(html).toContain('type="password"');
    expect(html).toContain("Replace saved key");
    expect(html).toContain(">Remove<");
    expect(html).not.toContain("Switch account");
    expect(html).not.toContain("Google account</dd>");
  });

  it("shows explicit installation on a missing managed runtime", () => {
    state.data = { ...state.data!, version: null, installAvailable: true, status: "disconnected" };
    const html = render();
    expect(html).toContain("Install to connect");
    expect(html).toContain("Install Antigravity");
  });

  it("removes the device surface when it becomes inactive", () => {
    expect(render(false)).toBe("");
  });
});
