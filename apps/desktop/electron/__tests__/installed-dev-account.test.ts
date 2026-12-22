import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { appBaseUrl } from "../app-base-url";
import { controlPlaneBaseUrl } from "../workos-desktop-account";
import { desktopAuthConfig } from "../workos-desktop-config";

vi.mock("../../shared/installed-dev-profile", () => ({ installedDevProfile: () => true }));
vi.mock("../runtime-mode", () => ({ IS_DEV: false }));

const preview = "https://dev-api.zeros.build/p/zd-2/0123456789ab";
const app = "https://dev-app.zeros.build";
beforeEach(() => {
  vi.stubGlobal("__ZEROS_CONTROL_PLANE_URL_BAKED__", preview);
  vi.stubGlobal("__ZEROS_APP_BASE_URL_BAKED__", app);
  vi.stubEnv("ZEROS_APP_BASE_URL", "https://unrelated.example");
  vi.stubEnv("ZEROS_CONTROL_PLANE_URL", "https://unrelated.example");
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it("keeps an installed Dev desktop on its own preview and sign-in origin", () => {
  expect(controlPlaneBaseUrl()).toBe(preview);
  expect(appBaseUrl()).toBe(app);
  vi.stubEnv("AUTH_PROVIDER", "workos");
  vi.stubEnv("AUTH_DESKTOP_CLIENT_ID", "client_inherited");
  vi.stubGlobal("__ZEROS_AUTH_PROVIDER_BAKED__", "");
  expect(desktopAuthConfig()).toEqual({ provider: "none" });
});

it.each(["", "https://api.zeros.build", preview + "/extra"])("does not resolve a different API for %s", value => {
  vi.stubGlobal("__ZEROS_CONTROL_PLANE_URL_BAKED__", value);
  expect(() => controlPlaneBaseUrl()).toThrow();
});

it("does not fall through to the production sign-in site", () => {
  vi.stubGlobal("__ZEROS_APP_BASE_URL_BAKED__", "");
  expect(() => appBaseUrl()).toThrow();
});
