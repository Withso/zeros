import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  antigravityCredentialReady,
  antigravityEnvironment,
  GEMINI_KEY_SLOT,
} from "../launch";

describe("Antigravity Local launch", () => {
  const keyringEnvironment = {
    PATH: "/usr/bin",
    HOME: "/fixture/home",
    XDG_CONFIG_HOME: "/fixture/config",
    XDG_RUNTIME_DIR: "/fixture/runtime",
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/fixture/session-bus",
    HTTPS_PROXY: "http://proxy.example.test:8080",
    no_proxy: "127.0.0.1",
    APP_GOOGLE_CLOUD_PROJECT: "fixture-project",
    APP_AGY_LABEL: "fixture-app",
  };
  const inherited = Object.freeze({
    ...keyringEnvironment,
    GEMINI_API_KEY: "unselected",
    GOOGLE_API_KEY: "ambient-google-key",
    google_api_key: "ambient-alias",
    AGY_ADC_AUTH: "fixture",
    AGY_ACP_ENABLE_GATEWAY_AUTH: "fixture",
    AGY_LLM_GATEWAY_URL: "https://gateway.example.test",
    AGY_LLM_GATEWAY_KEY: "fixture",
    AGY_LLM_GATEWAY_HEADERS: "fixture",
    AGY_ACCOUNT: "fixture",
    AGY_CDE_ENTERPRISE_AUTH: "fixture",
    AGY_CDE_SEAMLESS_AUTH: "fixture",
    AGY_CLI_CDE_AUTH_ACTION: "fixture",
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "fixture",
    ANTIGRAVITY_CREDENTIAL_SCOPE: "fixture",
    ANTIGRAVITY_GEMINI_DIR: "/fixture/alternate-profile",
    ANTIGRAVITY_APP_DATA_DIR: "/fixture/alternate-profile",
    ANTIGRAVITY_CONFIG_REL_DIR: "alternate-profile",
    ANTIGRAVITY_CDE: "fixture",
    ANTIGRAVITY_REMOTE_OOB_AUTH: "fixture",
    ANTIGRAVITY_PROJECT_ID: "fixture-project",
    JETSKI_OAUTH_TOKEN: "fixture",
    jetSki_test_gaia_token: "fixture",
    JETSKI_SERVICE_ENDPOINT_URL: "https://service.example.test",
    JETSKI_APP_DATA_DIR: "/fixture/alternate-data",
    CLOUD_CODE_URL: "https://cloud-code.example.test",
    GOOGLE_APPLICATION_CREDENTIALS: "/fixture/adc.json",
    GOOGLE_CLOUD_PROJECT: "fixture-project",
    GOOGLE_CLOUD_LOCATION: "fixture-region",
    GOOGLE_CLOUD_REGION: "fixture-region",
    GOOGLE_CLOUD_QUOTA_PROJECT: "fixture-project",
    GOOGLE_CLOUD_UNIVERSE_DOMAIN: "fixture.invalid",
    GOOGLE_GENAI_USE_VERTEXAI: "fixture",
    GOOGLE_GENAI_USE_ENTERPRISE: "fixture",
    GOOGLE_GEMINI_BASE_URL: "https://gemini.example.test",
    GOOGLE_VERTEX_BASE_URL: "https://vertex.example.test",
    GEMINI_DEFAULT_PROJECT: "fixture-project",
    GCE_METADATA_HOST: "metadata.example.test",
    CLOUDSDK_CONFIG: "/fixture/cloudsdk",
    CLOUDSDK_ACTIVE_CONFIG_NAME: "fixture",
    CLOUDSDK_AUTH_IMPERSONATE_SERVICE_ACCOUNT: "fixture",
    CLOUDSDK_CORE_ACCOUNT: "fixture",
    CLOUDSDK_CORE_PROJECT: "fixture-project",
    AGY_CLI_DISABLE_AUTO_UPDATE: "false",
  });
  const native = { ...keyringEnvironment, AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
  const keys = { [GEMINI_KEY_SLOT]: "fixture-selected" };

  beforeEach(() => {
    vi.stubEnv("XDG_RUNTIME_DIR", keyringEnvironment.XDG_RUNTIME_DIR);
    vi.stubEnv("DBUS_SESSION_BUS_ADDRESS", keyringEnvironment.DBUS_SESSION_BUS_ADDRESS);
  });
  afterEach(() => vi.unstubAllEnvs());

  it("uses the device's keyring endpoints when the workspace supplies different ones", () => {
    const input = { XDG_RUNTIME_DIR: "/workspace/runtime", DBUS_SESSION_BUS_ADDRESS: "unix:path=/workspace/bus" };
    expect(antigravityEnvironment(input, null)).toEqual({
      XDG_RUNTIME_DIR: keyringEnvironment.XDG_RUNTIME_DIR,
      DBUS_SESSION_BUS_ADDRESS: keyringEnvironment.DBUS_SESSION_BUS_ADDRESS,
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    });
    vi.stubEnv("XDG_RUNTIME_DIR", undefined);
    vi.stubEnv("DBUS_SESSION_BUS_ADDRESS", undefined);
    expect(antigravityEnvironment(input, null)).toEqual({ AGY_CLI_DISABLE_AUTO_UPDATE: "true" });
  });

  it("keeps Google sign-in on the native keyring despite ambient auth selectors", () => {
    const credential = { method: "google", revision: "r", keys };
    expect(antigravityEnvironment(inherited, credential)).toEqual(native);
    expect(antigravityCredentialReady(credential)).toBeUndefined();
  });

  it("keeps CLI sign-in on the native keyring despite ambient auth selectors", () => {
    const credential = { method: "cli", revision: "r", keys };
    expect(antigravityEnvironment(inherited, credential)).toEqual(native);
    expect(antigravityCredentialReady(credential)).toBeUndefined();
  });

  it("uses the native keyring before the first device selection", () => {
    expect(antigravityEnvironment(inherited, null)).toEqual(native);
  });

  it("keeps a host's session off the key store on Linux, and with the Mac's own sign-in elsewhere", () => {
    const host = { ...inherited, ZEROS_ANTIGRAVITY_HOST_DIR: "/fixture/own" };
    for (const [platform, bus] of [["linux", "unix:path=/nonexistent/zeros"], ["darwin", keyringEnvironment.DBUS_SESSION_BUS_ADDRESS]] as const) {
      vi.spyOn(process, "platform", "get").mockReturnValue(platform);
      // A key this app saved is never the host account's.
      for (const credential of [null, { method: "api-key", revision: "r", keys }]) expect(antigravityEnvironment(host, credential)).toEqual({ ...native, DBUS_SESSION_BUS_ADDRESS: bus });
    }
    vi.restoreAllMocks();
  });

  it("gives the API-key mode only the saved device key and fails closed after removal", () => {
    const credential = { method: "api-key", revision: "r", keys };
    expect(antigravityEnvironment(inherited, credential)).toEqual({ ...native, GEMINI_API_KEY: "fixture-selected" });
    expect(inherited.GOOGLE_API_KEY).toBe("ambient-google-key");
    expect(inherited.GEMINI_API_KEY).toBe("unselected");
    expect(antigravityCredentialReady(credential)).toBe(true);
    expect(antigravityCredentialReady({ ...credential, keys: {} })).toBe(false);
    expect(() =>
      antigravityEnvironment(inherited, { ...credential, keys: {} }),
    ).toThrow(/API key/);
  });
});
