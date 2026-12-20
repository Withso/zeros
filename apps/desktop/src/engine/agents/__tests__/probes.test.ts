// Tests for the CLI auth probes: credential-file expiry, keychain and
// secret-store presence, and contained command probes. Probes return only a
// boolean or a modification time; credential values never leave them.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  clearVersionCache,
  cliVersionIn,
  evaluateAuthProbe,
  isOnPath,
  latestAuthFileMtimeMs,
  keychainAuthModifiedAtMs,
  probeCliVersion,
  type ProbeCommandRunner,
} from "../probes";
import { findAgent, type AuthProbe } from "../registry";

const HOUR_MS = 60 * 60_000;

it("recognizes a keychain credential rewrite using only its public modification date", () => {
  expect(
    keychainAuthModifiedAtMs(
      '    "mdat"<timedate>=0x00  "20260910123456Z\\000"',
    ),
  ).toBe(Date.UTC(2026, 8, 10, 12, 34, 56));
  expect(
    keychainAuthModifiedAtMs(
      '    "cdat"<timedate>=0x00  "20260910123456Z\\000"',
    ),
  ).toBe(0);
  expect(keychainAuthModifiedAtMs("unavailable")).toBe(0);
});

let dir = "";
let credPath = "";

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "zeros-probes-"));
  credPath = path.join(dir, "credentials.json");
});

afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function writeCreds(obj: unknown): Promise<void> {
  await writeFile(credPath, JSON.stringify(obj), "utf-8");
}

describe("CLI executable discovery", () => {
  it("notices Codex credential changes without treating the file as proof of authentication", async () => {
    await writeCreds({});
    const probe: AuthProbe = {
      kind: "command",
      binary: "codex",
      args: ["login", "status"],
      credentialFiles: [credPath],
    };
    expect(await latestAuthFileMtimeMs(probe)).toBeGreaterThan(0);
    expect(
      await evaluateAuthProbe(probe, {
        cacheKey: "rejected-codex",
        run: async () => ({ exitCode: 1, stdout: "" }),
      }),
    ).toBe(false);
  });
  it("accepts an explicit absolute executable outside PATH", async () => {
    const binary = path.join(dir, "custom-provider");
    await writeFile(binary, "#!/bin/sh\nexit 0\n", "utf8");
    await chmod(binary, 0o755);
    await expect(isOnPath(binary)).resolves.toBe(true);
  });
});

/** Claude's manifest expiry probe, pointed at a temp credentials file. */
function expiryProbe(file = credPath): AuthProbe {
  const probe = findAgent("claude")!.authProbe;
  const expiry =
    probe.kind === "any-of"
      ? probe.probes.find((inner) => inner.kind === "file-with-expiry")
      : undefined;
  if (expiry?.kind !== "file-with-expiry") throw new Error("Claude expiry probe missing");
  return { ...expiry, path: file };
}

describe("file-with-expiry probe", () => {
  it("is authenticated while the stored expiry is in the future", async () => {
    await writeCreds({ claudeAiOauth: { expiresAt: Date.now() + HOUR_MS } });
    expect(await evaluateAuthProbe(expiryProbe())).toBe(true);
  });

  it("is NOT authenticated once the stored expiry has passed", async () => {
    await writeCreds({ claudeAiOauth: { expiresAt: Date.now() - HOUR_MS } });
    expect(await evaluateAuthProbe(expiryProbe())).toBe(false);
  });

  it("is NOT authenticated when the field is missing or the JSON is malformed", async () => {
    await writeCreds({ claudeAiOauth: {} });
    expect(await evaluateAuthProbe(expiryProbe())).toBe(false);
    await writeFile(credPath, "{ not valid json", "utf-8");
    expect(await evaluateAuthProbe(expiryProbe())).toBe(false);
  });

  it("is NOT authenticated when the file is missing", async () => {
    expect(await evaluateAuthProbe(expiryProbe(path.join(dir, "missing.json")))).toBe(false);
  });
});

describe("latestAuthFileMtimeMs", () => {
  it("returns the credential file mtime for a file-with-expiry probe", async () => {
    await writeCreds({ claudeAiOauth: { expiresAt: Date.now() + HOUR_MS } });
    expect(await latestAuthFileMtimeMs(expiryProbe())).toBeGreaterThan(0);
  });

  it("returns 0 when the file-with-expiry credential file is missing", async () => {
    expect(await latestAuthFileMtimeMs(expiryProbe(path.join(dir, "nope.json")))).toBe(0);
  });
});

// secret-account backs API-key agents (Cursor's @cursor/sdk authenticates
// via CURSOR_API_KEY in the encrypted secret store, never a CLI dotfile).
// Regression context (2026-05-31): Cursor defaulted to API-key auth but its
// probe only checked CLI OAuth artifacts, so the default user's Agents-panel
// dot stayed gray "Not signed in" even when fully configured. The fix points
// the probe at the secret store the Electron shell hands over via
// ZEROS_SECRETS_FILE — checking KEY-PRESENCE only, never decrypting.
describe("secret-account probe", () => {
  let sdir = "";
  let secretsPath = "";
  const ORIGINAL_ENV = process.env.ZEROS_SECRETS_FILE;

  beforeEach(async () => {
    sdir = await mkdtemp(path.join(tmpdir(), "zeros-secrets-"));
    secretsPath = path.join(sdir, "secrets.json");
  });

  afterEach(async () => {
    if (ORIGINAL_ENV === undefined) delete process.env.ZEROS_SECRETS_FILE;
    else process.env.ZEROS_SECRETS_FILE = ORIGINAL_ENV;
    if (sdir) await rm(sdir, { recursive: true, force: true });
  });

  const probe: AuthProbe = {
    kind: "secret-account",
    account: "cursor-api-key",
  };

  async function writeSecrets(obj: unknown): Promise<void> {
    await writeFile(secretsPath, JSON.stringify(obj), "utf-8");
  }

  it("is authenticated when the account has a non-empty value", async () => {
    // Base64 of the literal string "encrypted-blob".
    await writeSecrets({ "cursor-api-key": "ZW5jcnlwdGVkLWJsb2I=" }); // gitleaks:allow
    process.env.ZEROS_SECRETS_FILE = secretsPath;
    expect(await evaluateAuthProbe(probe)).toBe(true);
  });

  it("checks key-presence only — never decodes the stored value", async () => {
    // The real store holds an encrypted base64 blob; the probe must accept
    // any non-empty string without decrypting it.
    await writeSecrets({ "cursor-api-key": "not-real-base64-or-cipher" });
    process.env.ZEROS_SECRETS_FILE = secretsPath;
    expect(await evaluateAuthProbe(probe)).toBe(true);
  });

  it("is NOT authenticated when the account is absent", async () => {
    await writeSecrets({ "openai-api-key": "x" });
    process.env.ZEROS_SECRETS_FILE = secretsPath;
    expect(await evaluateAuthProbe(probe)).toBe(false);
  });

  it("is NOT authenticated when the account value is an empty string", async () => {
    await writeSecrets({ "cursor-api-key": "" });
    process.env.ZEROS_SECRETS_FILE = secretsPath;
    expect(await evaluateAuthProbe(probe)).toBe(false);
  });

  it("is NOT authenticated when ZEROS_SECRETS_FILE is unset", async () => {
    await writeSecrets({ "cursor-api-key": "present" });
    delete process.env.ZEROS_SECRETS_FILE;
    expect(await evaluateAuthProbe(probe)).toBe(false);
  });

  it("is NOT authenticated when the secrets file is missing", async () => {
    process.env.ZEROS_SECRETS_FILE = path.join(sdir, "nope.json");
    expect(await evaluateAuthProbe(probe)).toBe(false);
  });

  it("is NOT authenticated when the secrets JSON is malformed", async () => {
    await writeFile(secretsPath, "{ not valid json", "utf-8");
    process.env.ZEROS_SECRETS_FILE = secretsPath;
    expect(await evaluateAuthProbe(probe)).toBe(false);
  });

  it("latestAuthFileMtimeMs returns 0 (TTL-only invalidation)", async () => {
    await writeSecrets({ "cursor-api-key": "present" });
    process.env.ZEROS_SECRETS_FILE = secretsPath;
    expect(await latestAuthFileMtimeMs(probe)).toBe(0);
  });

  it("any-of short-circuits true on the secret even if CLI probes fail", async () => {
    await writeSecrets({ "cursor-api-key": "present" });
    process.env.ZEROS_SECRETS_FILE = secretsPath;
    const anyOf: AuthProbe = {
      kind: "any-of",
      probes: [
        { kind: "secret-account", account: "cursor-api-key" },
        { kind: "file", paths: [path.join(sdir, "does-not-exist")] },
        { kind: "command", binary: "definitely-not-a-real-binary", args: [] },
      ],
    };
    expect(await evaluateAuthProbe(anyOf)).toBe(true);
  });
});

describe("Cursor manifest entry shape", () => {
  // Cursor runs on the bundled @cursor/sdk, which authenticates via the
  // Cursor API key only (cursor-api-key secret / CURSOR_API_KEY). There is no
  // `cursor-agent login` session in the run path, so the probe is a single
  // secret-account check — no file or subprocess probes.
  it("uses an API-key-only secret-account probe", () => {
    const entry = findAgent("cursor");
    expect(entry).toBeTruthy();
    const probe = entry!.authProbe;
    expect(probe.kind).toBe("secret-account");
    if (probe.kind !== "secret-account") throw new Error("expected secret-account");
    expect(probe.account).toBe("cursor-api-key");
  });
});

describe("contained command probes", () => {
  it("delegates command auth and version execution to the supplied runner", async () => {
    const run = vi
      .fn<ProbeCommandRunner["run"]>()
      .mockResolvedValueOnce({ exitCode: 0, stdout: "signed in\n" })
      .mockResolvedValueOnce({ exitCode: 0, stdout: "probe 9.8.7\n" });
    const runner: ProbeCommandRunner = {
      cacheKey: "contained-test",
      run,
    };
    const binary = "definitely-not-on-the-host-path-contained-probe";
    clearVersionCache();

    expect(
      await evaluateAuthProbe(
        { kind: "command", binary, args: ["login", "status"] },
        runner,
      ),
    ).toBe(true);
    expect(await probeCliVersion(binary, runner)).toBe("9.8.7");
    expect(run).toHaveBeenNthCalledWith(1, binary, ["login", "status"], {
      timeoutMs: 5_000,
    });
    expect(run).toHaveBeenNthCalledWith(2, binary, ["--version"], {
      timeoutMs: 8_000,
    });
  });

  it("reads each provider's version, with or without a leading v", async () => {
    expect(cliVersionIn("opencode v2.4.4")).toBe("2.4.4");
    expect(cliVersionIn("codex-cli 0.175.0")).toBe("0.175.0");
    expect(cliVersionIn("2.1.341 (Claude Code)")).toBe("2.1.341");
    expect(cliVersionIn("2025.11.06-8fe8a63")).toBe("2025.11.06-8fe8a63");
    expect(cliVersionIn("opencode v2.4.4 (bun 1.2.19, node 24.1.0)")).toBe("2.4.4");
    expect(cliVersionIn("cliv2.4.4")).toBeNull();
    expect(cliVersionIn("no version here")).toBeNull();

    clearVersionCache();
    const runner: ProbeCommandRunner = { cacheKey: "leading-v", run: async () => ({ exitCode: 0, stdout: "opencode v2.4.4\n" }) };
    expect(await probeCliVersion("definitely-not-on-the-host-path-opencode", runner)).toBe("2.4.4");
  });

  it("propagates a contained-runner failure instead of calling it signed out", async () => {
    const runner: ProbeCommandRunner = {
      cacheKey: "unavailable-boundary",
      run: async () => {
        throw new Error("provider boundary could not be prepared");
      },
    };

    await expect(
      evaluateAuthProbe(
        { kind: "command", binary: "codex", args: ["login", "status"] },
        runner,
      ),
    ).rejects.toThrow(/boundary could not be prepared/i);
  });
});
