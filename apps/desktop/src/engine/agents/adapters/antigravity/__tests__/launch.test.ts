import { describe, expect, it } from "vitest";
import {
  antigravityCredentialReady,
  antigravityEnvironment,
  GEMINI_KEY_SLOT,
} from "../launch";

describe("Antigravity Local launch", () => {
  const inherited = {
    PATH: "/usr/bin",
    GEMINI_API_KEY: "unselected",
    GOOGLE_API_KEY: "ambient-google-key",
    AGY_CLI_DISABLE_AUTO_UPDATE: "false",
  };
  const keys = { [GEMINI_KEY_SLOT]: "fixture-selected" };

  it.each(["cli", "google"])(
    "uses the provider keyring in %s mode with an inactive saved key",
    (method) => {
      const credential = { method, revision: "r", keys };
      const env = antigravityEnvironment(inherited, credential);
      expect(env.GEMINI_API_KEY).toBeUndefined();
      expect(env.GOOGLE_API_KEY).toBe("ambient-google-key");
      expect(env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");
      expect(inherited.GEMINI_API_KEY).toBe("unselected");
      expect(antigravityCredentialReady(credential)).toBeUndefined();
    },
  );

  it("removes the inherited key before the first device selection", () => {
    const env = antigravityEnvironment(inherited, null);
    expect(env.GEMINI_API_KEY).toBeUndefined();
    expect(env.GOOGLE_API_KEY).toBe("ambient-google-key");
  });

  it("uses the selected private key, and fails closed after removal", () => {
    const credential = { method: "api-key", revision: "r", keys };
    const env = antigravityEnvironment(inherited, credential);
    expect(env.GEMINI_API_KEY).toBe("fixture-selected");
    expect(env.GOOGLE_API_KEY).toBeUndefined();
    expect(inherited.GOOGLE_API_KEY).toBe("ambient-google-key");
    expect(antigravityCredentialReady(credential)).toBe(true);
    expect(antigravityCredentialReady({ ...credential, keys: {} })).toBe(false);
    expect(() =>
      antigravityEnvironment(inherited, { ...credential, keys: {} }),
    ).toThrow(/API key/);
  });
});
