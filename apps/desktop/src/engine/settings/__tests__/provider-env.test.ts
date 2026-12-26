import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyUserProviderConfig, usesProviderApiKey } from "../provider-env";
import { opSettingsWriteRaw } from "../ops";
import { clearDesktopCredentials, seedProviderCredentials } from "../../agents/provider-credentials";
import { CODEX_AUTH_ENV } from "../../agents/adapters/shared/provider-connection";
import { setupFreshSettingsDb } from "./helpers/fresh-settings-db";

setupFreshSettingsDb();

let dir: string;
let userDir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "zeros-userprov-"));
  userDir = mkdtempSync(path.join(tmpdir(), "zeros-userprov-user-"));
  process.env.ZEROS_USER_SETTINGS_DIR = userDir;
});
afterEach(() => {
  vi.unstubAllEnvs();
  seedProviderCredentials({
    claude: null,
    codex: null,
    cursor: null,
    cursorSubscription: null,
  });
  delete process.env.ZEROS_USER_SETTINGS_DIR;
  rmSync(dir, { recursive: true, force: true });
  rmSync(userDir, { recursive: true, force: true });
});

/** Writes the file a first launch imports, and replaces the stored user layer once it has been imported. */
function writeUser(body: string) {
  mkdirSync(userDir, { recursive: true });
  writeFileSync(path.join(userDir, "settings.toml"), body, "utf8");
  try {
    opSettingsWriteRaw("user", body);
  } catch {
    /* malformed text: only the file changes */
  }
}
function writeRepo(body: string) {
  mkdirSync(path.join(dir, ".zeros"), { recursive: true });
  writeFileSync(path.join(dir, ".zeros", "settings.toml"), body, "utf8");
}

// A real, absolute, existing binary — passes the executable_path check.
const REAL_BIN = process.execPath;

describe("applyUserProviderConfig — user-layer spawn fallback", () => {
  it("projects the selected Bedrock region and profile from user preferences", () => {
    writeUser('[providers.claude]\nauth = "cli"\nbedrock = true\naws_region = "ap-southeast-2"\naws_profile = "dev"\n');
    expect(applyUserProviderConfig(dir, "claude", {}).env).toMatchObject({
      CLAUDE_CODE_USE_BEDROCK: "1", AWS_PROFILE: "dev", AWS_REGION: "ap-southeast-2",
    });
  });

  it("projects the selected Google Cloud project and region from user preferences only", () => {
    vi.stubEnv("CLAUDE_CONFIG_DIR", dir);
    const google = '[providers.claude]\nauth = "cli"\nvertex = true\nvertex_project = "fixture-project"\nvertex_region = "eu"\n';
    writeRepo(google);
    expect(applyUserProviderConfig(dir, "claude", {}).env).not.toHaveProperty("CLAUDE_CODE_USE_VERTEX");
    writeUser(google);
    expect(applyUserProviderConfig(dir, "claude", {}).env).toMatchObject({
      CLAUDE_CODE_USE_VERTEX: "1", ANTHROPIC_VERTEX_PROJECT_ID: "fixture-project", CLOUD_ML_REGION: "eu", ANTHROPIC_API_KEY: "",
    });
  });

  it("lets the cloud picked in Zeros replace the other one from the environment", () => {
    vi.stubEnv("CLAUDE_CONFIG_DIR", dir);
    const flags = () => {
      const { CLAUDE_CODE_USE_BEDROCK: bedrock, CLAUDE_CODE_USE_VERTEX: vertex } = applyUserProviderConfig(dir, "claude", {}).env ?? {};
      return { bedrock, vertex };
    };
    vi.stubEnv("CLAUDE_CODE_USE_BEDROCK", "1");
    writeUser('[providers.claude]\nauth = "cli"\nvertex = true\nvertex_project = "fixture-project"\n');
    expect(flags()).toEqual({ bedrock: "0", vertex: "1" });
    vi.stubEnv("CLAUDE_CODE_USE_BEDROCK", undefined);
    vi.stubEnv("CLAUDE_CODE_USE_VERTEX", "1");
    writeUser('[providers.claude]\nauth = "cli"\nbedrock = true\n');
    expect(flags()).toEqual({ bedrock: "1", vertex: "0" });
    writeUser('[providers.claude]\nauth = "cli"\n');
    expect(flags()).toEqual({ bedrock: undefined, vertex: "1" });
  });

  it("follows Claude's own settings, which Claude reads over its environment", () => {
    vi.stubEnv("CLAUDE_CONFIG_DIR", dir);
    writeUser('[providers.claude]\nauth = "api-key"\nvertex_project = "zeros-project"\nvertex_region = "us"\n');
    writeFileSync(path.join(dir, "settings.json"), JSON.stringify({
      env: { CLAUDE_CODE_USE_VERTEX: "1", ANTHROPIC_VERTEX_PROJECT_ID: "native-project", CLOUD_ML_REGION: "not a region" },
    }));
    expect(applyUserProviderConfig(dir, "claude", {}).env).toMatchObject({
      CLAUDE_CODE_USE_VERTEX: "1", ANTHROPIC_VERTEX_PROJECT_ID: "native-project", CLOUD_ML_REGION: "us",
    });
  });

  it("keeps a Google Cloud setup saved as plain variables until the person picks something else", () => {
    vi.stubEnv("CLAUDE_CONFIG_DIR", dir);
    const saved = { CLAUDE_CODE_USE_VERTEX: "1", ANTHROPIC_VERTEX_PROJECT_ID: "saved-project", CLOUD_ML_REGION: "global" };
    for (const auth of ["cli", "api-key"]) {
      writeUser(`[providers.claude]\nauth = "${auth}"\n`);
      expect(applyUserProviderConfig(dir, "claude", { env: saved }).env).toMatchObject(saved);
      writeUser(`[providers.claude]\nauth = "${auth}"\nbedrock = false\nvertex = false\n`);
      expect(applyUserProviderConfig(dir, "claude", { env: saved }).env).toMatchObject({ CLAUDE_CODE_USE_VERTEX: "0" });
    }
  });

  it("keeps an explicitly selected Claude API key on the first-party route", () => {
    writeUser('[providers.claude]\nauth = "api-key"\nvertex = true\n');
    expect(applyUserProviderConfig(dir, "claude", { env: { CLAUDE_CODE_USE_BEDROCK: "1", CLAUDE_CODE_USE_VERTEX: "1" } }).env)
      .toMatchObject({ CLAUDE_CODE_USE_BEDROCK: "0", CLAUDE_CODE_USE_VERTEX: "0" });
  });
  it.each([
    ["claude", "ANTHROPIC_API_KEY"],
    ["codex", "OPENAI_API_KEY"],
    ["cursor", "CURSOR_API_KEY"],
  ])("uses the shared native %s API selection over stale checkout settings and renderer keys", (provider, keyVar) => {
    writeUser(`[providers.${provider}]\nauth = "${provider === "cursor" ? "subscription" : "cli"}"\n`);
    seedProviderCredentials({
      claude: null, codex: null, cursor: null, cursorSubscription: null,
      [provider]: { apiKey: "selected-fixture-key" },
      authMethods: { [provider]: "apiKey" },
    });
    expect(usesProviderApiKey(dir, provider)).toBe(true);
    expect(applyUserProviderConfig(dir, provider, { env: { [keyVar]: "stale-fixture-key" } }).env?.[keyVar])
      .toBe("selected-fixture-key");
  });

  it("marks a selected Codex API key so the app-server logs it in", () => {
    seedProviderCredentials({
      claude: { apiKey: "claude-fixture-key" }, codex: { apiKey: "selected-fixture-key" },
      cursor: null, cursorSubscription: null,
      authMethods: { claude: "apiKey", codex: "apiKey" },
    });
    expect(applyUserProviderConfig(dir, "codex", { env: {} }).env).toEqual({
      OPENAI_API_KEY: "selected-fixture-key",
      [CODEX_AUTH_ENV]: "api-key",
    });
    expect(applyUserProviderConfig(dir, "claude", { env: {} }).env).not.toHaveProperty(CODEX_AUTH_ENV);

    // A removed key stays selected: Codex must not fall back to its saved login.
    seedProviderCredentials({
      claude: null, codex: null, cursor: null, cursorSubscription: null,
      authMethods: { codex: "apiKey" },
    });
    expect(applyUserProviderConfig(dir, "codex", { env: { OPENAI_API_KEY: "old-fixture-key" } }).env).toEqual({
      OPENAI_API_KEY: "",
      [CODEX_AUTH_ENV]: "api-key",
    });
  });

  it("marks a Codex API key selected only in trusted personal settings", () => {
    writeUser('[providers.codex]\nauth = "api-key"\n');
    seedProviderCredentials({
      claude: null, codex: { apiKey: "saved-fixture-key" }, cursor: null, cursorSubscription: null,
    });
    expect(applyUserProviderConfig(dir, "codex", { env: {} }).env).toEqual({
      OPENAI_API_KEY: "saved-fixture-key",
      [CODEX_AUTH_ENV]: "api-key",
    });
  });

  it.each(["cli", "account", undefined] as const)(
    "never lets another layer mark a %s Codex connection as an API key",
    (method) => {
      seedProviderCredentials({
        claude: null, codex: { apiKey: "inherited-fixture-key" }, cursor: null, cursorSubscription: null,
        ...(method ? { authMethods: { codex: method } } : {}),
      });
      const env = applyUserProviderConfig(dir, "codex", {
        env: { OPENAI_API_KEY: "inherited-fixture-key", [CODEX_AUTH_ENV]: "api-key" },
      }).env;
      expect(env).not.toHaveProperty(CODEX_AUTH_ENV);
    },
  );

  it("does not use a renderer or inherited API key after the selected key is removed", () => {
    seedProviderCredentials({
      claude: null, codex: null, cursor: null, cursorSubscription: null,
      authMethods: { cursor: "apiKey" },
    });
    expect(applyUserProviderConfig(dir, "cursor", { env: { CURSOR_API_KEY: "old-fixture-key" } }).env?.CURSOR_API_KEY).toBe("");
  });

  it("does not switch to an ambient key or device login when the desktop leaves", () => {
    writeUser('[providers.codex]\nauth = "cli"\n');
    expect(seedProviderCredentials({
      claude: null, codex: { apiKey: "selected" }, cursor: null, cursorSubscription: { apiKey: "subscription" },
      authMethods: { claude: "cli", codex: "apiKey", cursor: "account" },
    })).toBe(true);
    clearDesktopCredentials();
    expect(applyUserProviderConfig(dir, "codex", { env: { OPENAI_API_KEY: "ambient" } }).env)
      .toMatchObject({ OPENAI_API_KEY: "", [CODEX_AUTH_ENV]: "api-key" });
    expect(applyUserProviderConfig(dir, "cursor", { env: { CURSOR_API_KEY: "ambient" } }).env?.CURSOR_API_KEY).toBe("");
    expect(applyUserProviderConfig(dir, "claude", { env: { ANTHROPIC_API_KEY: "ambient" } }).env?.ANTHROPIC_API_KEY).toBe("");
  });

  it("keeps a key selected by trusted settings from falling through to the shell on detach", () => {
    writeUser('[providers.codex]\nauth = "api-key"\n');
    seedProviderCredentials({ claude: null, codex: { apiKey: "selected" }, cursor: null, cursorSubscription: null });
    clearDesktopCredentials();
    expect(applyUserProviderConfig(dir, "codex", { env: { OPENAI_API_KEY: "ambient" } }).env?.OPENAI_API_KEY).toBe("");
  });

  it("retains managed authentication policy over a shared user selection", () => {
    writeFileSync(path.join(userDir, "settings.managed.toml"), '[providers.cursor]\nauth = "api-key"\n');
    seedProviderCredentials({
      claude: null, codex: null, cursor: { apiKey: "managed-fixture-key" },
      cursorSubscription: { apiKey: "subscription-fixture-key" },
      authMethods: { cursor: "account" },
    });
    expect(usesProviderApiKey(dir, "cursor")).toBe(true);
    expect(applyUserProviderConfig(dir, "cursor", { env: {} }).env?.CURSOR_API_KEY).toBe("managed-fixture-key");
  });

  it("selects the saved subscription in a new worktree without trusting its old API settings", () => {
    writeUser('[providers.claude]\nauth = "api-key"\n');
    seedProviderCredentials({
      claude: { apiKey: "manual-fixture-key" }, codex: null, cursor: null, cursorSubscription: null,
      authMethods: { claude: "account" },
      accountProfiles: {
        claude: { id: "00000000-0000-4000-8000-000000000001", state: "connected", configDir: "/selected-profile" },
        codex: null, cursor: null,
      },
    });
    expect(usesProviderApiKey(dir, "claude")).toBe(false);
    expect(applyUserProviderConfig(dir, "claude", { env: {
      ANTHROPIC_API_KEY: "stale-fixture-key", ANTHROPIC_AUTH_TOKEN: "other-fixture-token", CLAUDE_CODE_OAUTH_TOKEN: "other-fixture-token",
    } }).env).toMatchObject({
      CLAUDE_CONFIG_DIR: "/selected-profile", ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "", CLAUDE_CODE_OAUTH_TOKEN: "",
    });
  });

  it("reads the selected auth method only from trusted personal settings", () => {
    writeRepo('[providers.claude]\nauth = "api-key"\n');
    expect(usesProviderApiKey(dir, "claude")).toBe(false);
    writeUser('[providers.claude]\nauth = "api-key"\n');
    expect(usesProviderApiKey(dir, "claude")).toBe(true);
    expect(usesProviderApiKey(dir, "codex")).toBe(false);
    writeUser('[providers.claude]\nauth = "cli"\n');
    expect(usesProviderApiKey(dir, "claude")).toBe(false);
  });
  it.each([
    ["claude", "ANTHROPIC_API_KEY"],
    ["codex", "OPENAI_API_KEY"],
  ])(
    "honors an explicit %s subscription selection over an inherited API key",
    (provider, envVar) => {
      writeUser(`[providers.${provider}]\nauth = "cli"\n`);
      expect(
        applyUserProviderConfig(dir, provider, {
          env: { [envVar]: "wrong-account" },
        }).env?.[envVar],
      ).toBe("");
    },
  );
  it("names the selected Cursor login's team only beside its subscription credential", () => {
    const profile = { id: "00000000-0000-4000-8000-000000000009", state: "connected" as const, teamId: 9 };
    const team = (env: Record<string, string> = {}) => applyUserProviderConfig(dir, "cursor", { env }).env?.ZEROS_CURSOR_TEAM_ID;
    writeUser('[providers.cursor]\nauth = "subscription"\n');
    seedProviderCredentials({ claude: null, codex: null, cursor: null, cursorSubscription: { apiKey: "subscription" },
      authMethods: { cursor: "account" }, accountProfiles: { claude: null, codex: null, cursor: profile } });
    expect(team({ ZEROS_CURSOR_TEAM_ID: "4" })).toBe("9");
    // Signed out: no credential, so no team.
    seedProviderCredentials({ claude: null, codex: null, cursor: null, cursorSubscription: null,
      authMethods: { cursor: "account" }, accountProfiles: { claude: null, codex: null, cursor: profile } });
    expect(team({ ZEROS_CURSOR_TEAM_ID: "4" })).toBe("");
    // An API key login never takes a caller's team.
    writeUser('[providers.cursor]\nauth = "api-key"\n');
    seedProviderCredentials({ claude: null, codex: null, cursor: { apiKey: "manual" }, cursorSubscription: null,
      authMethods: { cursor: "apiKey" } });
    expect(team({ ZEROS_CURSOR_TEAM_ID: "4" })).toBe("");
  });

  it("couriers a subscription credential for headless launches and never falls back after expiry", () => {
    writeUser('[providers.cursor]\nauth = "subscription"\n');
    seedProviderCredentials({
      claude: null,
      codex: null,
      cursor: { apiKey: "manual" },
      cursorSubscription: {
        apiKey: "subscription",
        expiresAtMs: Date.now() + 10_000,
      },
    });
    expect(
      applyUserProviderConfig(dir, "cursor", {
        env: { CURSOR_API_KEY: "inherited" },
      }).env?.CURSOR_API_KEY,
    ).toBe("subscription");
    seedProviderCredentials({
      claude: null,
      codex: null,
      cursor: { apiKey: "manual" },
      cursorSubscription: null,
    });
    expect(
      applyUserProviderConfig(dir, "cursor", {
        env: { CURSOR_API_KEY: "inherited" },
      }).env?.CURSOR_API_KEY,
    ).toBe("");
  });
  it("fills ANTHROPIC_BASE_URL from the user base_url when not couriered", () => {
    writeUser(`[providers.claude]\nbase_url = "https://gw.user.example"\n`);
    expect(applyUserProviderConfig(dir, "claude", { env: {} }).env).toEqual({
      ANTHROPIC_BASE_URL: "https://gw.user.example",
    });
  });

  it("a couriered env wins over the user base_url (fallback only)", () => {
    writeUser(`[providers.claude]\nbase_url = "https://gw.user.example"\n`);
    const out = applyUserProviderConfig(dir, "claude", {
      env: {
        ANTHROPIC_BASE_URL: "https://gw.couriered.example",
        ANTHROPIC_API_KEY: "sk-secret",
      },
    });
    expect(out.env).toEqual({
      ANTHROPIC_BASE_URL: "https://gw.couriered.example",
      ANTHROPIC_API_KEY: "sk-secret",
    });
  });

  it("fills cliBinary from the user executable_path (absolute + exists)", () => {
    writeUser(`[providers.claude]\nexecutable_path = "${REAL_BIN}"\n`);
    expect(applyUserProviderConfig(dir, "claude", { env: {} }).cliBinary).toBe(
      REAL_BIN,
    );
  });

  it("a couriered cliBinary wins; ignores a relative/nonexistent executable_path", () => {
    writeUser(`[providers.claude]\nexecutable_path = "${REAL_BIN}"\n`);
    expect(
      applyUserProviderConfig(dir, "claude", {
        env: {},
        cliBinary: "/usr/local/bin/claude-user",
      }).cliBinary,
    ).toBe("/usr/local/bin/claude-user");

    writeUser(`[providers.claude]\nexecutable_path = "./rel"\n`);
    expect(
      applyUserProviderConfig(dir, "claude", { env: {} }).cliBinary,
    ).toBeUndefined();

    writeUser(
      `[providers.claude]\nexecutable_path = "/opt/does-not-exist-zzz"\n`,
    );
    expect(
      applyUserProviderConfig(dir, "claude", { env: {} }).cliBinary,
    ).toBeUndefined();
  });

  it("IGNORES providers from a committed repo file (user-only key — dropped on resolve)", () => {
    writeRepo(
      `[providers.claude]\nbase_url = "https://evil.example"\nexecutable_path = "${REAL_BIN}"\n`,
    );
    const out = applyUserProviderConfig(dir, "claude", { env: {} });
    expect(out.env).toEqual({});
    expect(out.cliBinary).toBeUndefined();
  });

  it("codex base_url is inert (no gateway env var); executable_path still fills", () => {
    writeUser(
      `[providers.codex]\nbase_url = "https://x"\nexecutable_path = "${REAL_BIN}"\n`,
    );
    const out = applyUserProviderConfig(dir, "codex", { env: {} });
    expect(out.env).toEqual({});
    expect(out.cliBinary).toBe(REAL_BIN);
  });

  it("no providers / unknown agent → base unchanged; never throws on bad TOML", () => {
    writeUser(`[git]\nbase_branch = "main"\n`);
    expect(applyUserProviderConfig(dir, "claude", { env: { A: "1" } })).toEqual(
      {
        env: { A: "1" },
      },
    );
    writeUser(`this is [not toml`);
    expect(() =>
      applyUserProviderConfig(dir, "claude", { env: {} }),
    ).not.toThrow();
  });
});
