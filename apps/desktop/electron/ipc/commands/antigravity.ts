import { shell } from "electron";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { createPrivateDirectory } from "../../../src/engine/env/private-directory";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { redactSensitive } from "@zeros/protocol/scrub";
import { emitEvent } from "../events";
import { acpRuntimeLocation, onAcpInstall, resolveAcpRuntime } from "../../../src/engine/agents/adapters/acp/runtime";
import { AntigravityCatalogError, readAntigravityCatalog } from "../../../src/engine/agents/adapters/antigravity/catalog";
import { antigravityEnvironment } from "../../../src/engine/agents/adapters/antigravity/launch";
import {
  ANTIGRAVITY_CHILD_APPROVAL_MINIMUM_VERSION,
  ANTIGRAVITY_USAGE_MINIMUM_VERSION,
  antigravityForwardsChildApprovals,
  antigravityPackage,
  antigravitySupportsUsage,
} from "../../../src/engine/agents/adapters/antigravity/runtime";
import { readAntigravityUsage } from "../../../src/engine/agents/adapters/antigravity/usage";
import { spawnStdioAgent, type StdioAgentProcess } from "../../../src/engine/agents/adapters/shared/stdio-process";
import { deviceProviderExecutable } from "../../../src/engine/settings/device-provider-path";
import {
  ANTIGRAVITY_SETTINGS_RELATIVE_PATH,
  antigravitySettingsRequest,
  type AntigravityLoginAttempt,
  type AntigravitySettingsSnapshot,
} from "../../../shared/antigravity-settings";
import {
  antigravityCredentialRecoveryAvailable,
  completeAntigravityGoogleLogin,
  readAntigravityCredentials,
  readAntigravityPublicStatus,
  resetAntigravityCredential,
  saveAntigravityKey,
  selectAntigravityAuth,
} from "../../antigravity-credentials";
import { subscriptionEnvironment } from "../../provider-subscription-drivers";
import { pushProviderCredentialsToEngine } from "../../sidecar";
import type { CommandHandler } from "../router";

const DOCS_URL = "https://antigravity.google/docs/cli/acp";
const UPGRADE_URL = "https://antigravity.google/g1-upgrade";
const SIGN_IN_ERROR = "Couldn’t complete Google sign-in. Try again.";
const SETTINGS_CHANGED = "Antigravity settings changed. Try Refresh.";
const BROWSER_DEADLINE_MS = 30_000;
const SIGN_IN_DEADLINE_MS = 10 * 60_000;
const MAX_LOGIN_OUTPUT_TAIL = 16_384;

class SettingsError extends Error {}

const deviceOverride = () => deviceProviderExecutable("antigravity");
const deviceEnvironment = () => antigravityEnvironment(subscriptionEnvironment(process.env), null);

async function checkedRuntime(override: string | undefined, allowInstall = false) {
  let candidate: string;
  try {
    candidate = override ?? acpRuntimeLocation(antigravityPackage).executable;
  } catch {
    throw new SettingsError("A managed Antigravity install is unavailable on this Mac.");
  }
  if (!path.isAbsolute(candidate))
    throw new SettingsError("Use an absolute Antigravity executable path.");
  if (override || !allowInstall) {
    try {
      if (!(await stat(candidate)).isFile()) throw new Error();
      await access(candidate, constants.X_OK);
    } catch (error) {
      if (!override && (error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new SettingsError("Check the Antigravity executable path and permissions.");
    }
  }
  try {
    // An absolute candidate keeps passive native reads from starting an install.
    const target = allowInstall && !override ? undefined : candidate;
    const runtime = await resolveAcpRuntime(antigravityPackage, target, { cwd: homedir(), env: deviceEnvironment() });
    if (!override && runtime.version !== antigravityPackage.runtime.version) throw new Error();
    return runtime;
  } catch {
    const minimum = antigravityPackage.runtime.minimumVersion;
    throw new SettingsError(override
      ? `Couldn’t run Antigravity. Choose version ${minimum} or later.`
      : "Couldn’t prepare the managed Antigravity version. Try again.");
  }
}

function displayLabel(value: string | undefined): string | undefined {
  const label = value?.trim();
  if (
    label && /^[\p{L}\p{N}][\p{L}\p{N} .·()'’\p{Pd}]{0,95}$/u.test(label) &&
    redactSensitive(label) === label
  ) return label;
}

async function probeAccount(
  runtime: { executable: string; version: string },
  snapshot: AntigravitySettingsSnapshot,
  includeAccountQuota: boolean,
): Promise<void> {
  if (snapshot.method === "apiKey" && !snapshot.keyConfigured) return;
  const useKey = snapshot.method === "apiKey";
  const credential = useKey ? readAntigravityCredentials() : null;
  const env = antigravityEnvironment(subscriptionEnvironment(process.env), credential);
  if (useKey && !env.GEMINI_API_KEY) throw new SettingsError(SETTINGS_CHANGED);
  const cwd = createPrivateDirectory("zeros-antigravity-account-");
  const opts = { command: runtime.executable, cwd, env };
  const quotaSupported = antigravitySupportsUsage(runtime.version);
  try {
    const [catalog, quota] = await Promise.allSettled([
      readAntigravityCatalog(opts),
      includeAccountQuota && !useKey && quotaSupported
        ? readAntigravityUsage({ ...opts, version: runtime.version })
        : Promise.resolve([]),
    ]);
    if (catalog.status === "rejected") {
      const reason = catalog.reason;
      const authenticationRequired = reason instanceof AntigravityCatalogError && reason.reason === "authenticationRequired";
      if (authenticationRequired && !useKey) return;
      snapshot.status = "unavailable";
      snapshot.accountError = authenticationRequired
        ? "Couldn’t use the saved API key."
        : "Couldn’t check the account. Try Refresh.";
      return;
    }
    if (useKey) return;
    snapshot.status = "connected";
    snapshot.plan = displayLabel(catalog.value.tier?.name);
    snapshot.upgrade = catalog.value.tier?.upgradeUri === UPGRADE_URL;
    if (includeAccountQuota && !quotaSupported) {
      snapshot.usageError = `Usage limits require Antigravity ${ANTIGRAVITY_USAGE_MINIMUM_VERSION} or later.`;
    } else if (quota.status === "rejected") {
      snapshot.usageError = "Couldn’t load usage limits. Try Refresh.";
    } else {
      snapshot.limits = quota.value.slice(0, 24).flatMap(limit => {
        const label = displayLabel(limit.label);
        return label ? [{ label, usedPercent: limit.usedPercent, resetsAt: limit.resetsAt }] : [];
      });
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

async function accountStatus(includeAccountQuota: boolean): Promise<AntigravitySettingsSnapshot> {
  let saved: ReturnType<typeof readAntigravityPublicStatus>;
  try {
    saved = readAntigravityPublicStatus();
  } catch {
    const credentialRecovery = antigravityCredentialRecoveryAvailable();
    return {
      method: null,
      keyConfigured: false,
      executablePath: "",
      version: null,
      installAvailable: false,
      status: "unavailable",
      limits: [],
      ...(credentialRecovery ? { credentialRecovery: true } : {}),
      accountError: credentialRecovery
        ? "Couldn’t read the saved Antigravity connection."
        : "Couldn’t check the account. Try Refresh.",
    };
  }
  const { method, keyConfigured, revision } = saved;
  const snapshot: AntigravitySettingsSnapshot = {
    method, keyConfigured, executablePath: "", version: null, installAvailable: false,
    status: "disconnected", limits: [],
  };
  let override: string | undefined;
  let runtime: Awaited<ReturnType<typeof checkedRuntime>>;
  try {
    override = deviceOverride();
    snapshot.executablePath = override ?? "";
    runtime = await checkedRuntime(override);
  } catch (error) {
    snapshot.runtimeError = error instanceof SettingsError
      ? error.message
      : "Couldn’t read Antigravity’s device settings.";
    return snapshot;
  }
  assertCurrentSettings(revision, override);
  if (!runtime) return { ...snapshot, installAvailable: true };
  snapshot.version = runtime.version;
  if (!antigravityForwardsChildApprovals(runtime.version))
    snapshot.runtimeWarning = `Child approvals require Antigravity ${ANTIGRAVITY_CHILD_APPROVAL_MINIMUM_VERSION} or later.`;
  try {
    await probeAccount(runtime, snapshot, includeAccountQuota);
  } catch {
    snapshot.status = "unavailable";
    snapshot.accountError = "Couldn’t check the account. Try Refresh.";
  }
  assertCurrentSettings(revision, override);
  return snapshot;
}

function assertCurrentSettings(revision: string, override: string | undefined) {
  if (readAntigravityPublicStatus().revision !== revision || deviceOverride() !== override)
    throw new SettingsError(SETTINGS_CHANGED);
}

interface Login {
  id: string;
  revision: string;
  override: string | undefined;
  process?: StdioAgentProcess;
  timeout?: ReturnType<typeof setTimeout>;
  stopping?: Promise<void>;
  submitted?: boolean;
}

let currentLogin: Login | undefined;

function stopLogin(login: Login): Promise<void> {
  clearTimeout(login.timeout);
  login.stopping ??= Promise.resolve(login.process?.stop()).then(() => {
    if (currentLogin === login) currentLogin = undefined;
  });
  return login.stopping;
}

export async function stopAntigravitySignIn(): Promise<void> {
  if (currentLogin) await stopLogin(currentLogin);
}

function assertActiveLogin(login: Login) {
  if (login !== currentLogin || login.stopping) throw new SettingsError(SIGN_IN_ERROR);
  assertCurrentSettings(login.revision, login.override);
}

function googleAuthorizationUrl(raw: string): string | undefined {
  try {
    const url = new URL(raw);
    if (
      url.origin === "https://accounts.google.com" && !url.username && !url.password && !url.hash &&
      ["/o/oauth2/auth", "/o/oauth2/v2/auth"].includes(url.pathname)
    ) return url.href;
  } catch {
    // Native output may include non-URL text.
  }
}

async function waitForAuthorizationUrl(process: StdioAgentProcess): Promise<string> {
  let accept!: (url: string) => void;
  let fail!: (error: Error) => void;
  const pendingUrl = new Promise<string>((resolve, reject) => {
    accept = resolve;
    fail = reject;
  });
  const tails = { stdout: "", stderr: "" };
  const read = (stream: keyof typeof tails) => (chunk: Buffer) => {
    // The CLI may split the OAuth query across chunks. Keep only a bounded
    // tail and accept complete URLs so PKCE and state reach the browser intact.
    tails[stream] = (tails[stream] + chunk.toString()).slice(-MAX_LOGIN_OUTPUT_TAIL);
    const text = stripVTControlCharacters(tails[stream]);
    for (const match of text.matchAll(/https:\/\/[^\s<>"']+(?=[\s<>"'])/g)) {
      const url = googleAuthorizationUrl(match[0]);
      if (url) {
        accept(url);
        break;
      }
    }
  };
  const stdout = read("stdout");
  const stderr = read("stderr");
  const timeout = setTimeout(() => fail(new SettingsError(SIGN_IN_ERROR)), BROWSER_DEADLINE_MS);
  timeout.unref();
  process.child.stdout?.on("data", stdout);
  process.child.stderr?.on("data", stderr);
  try {
    return await Promise.race([pendingUrl, process.exited.then(() => { throw new SettingsError(SIGN_IN_ERROR); })]);
  } finally {
    clearTimeout(timeout);
    process.child.stdout?.off("data", stdout).resume();
    process.child.stderr?.off("data", stderr).resume();
  }
}

async function startLogin(): Promise<AntigravityLoginAttempt> {
  if (currentLogin) throw new SettingsError("Google sign-in is already open.");
  const { method, revision } = readAntigravityPublicStatus();
  if (method === "apiKey") throw new SettingsError("Choose Google or CLI authentication first.");
  const login: Login = { id: randomUUID(), revision, override: deviceOverride() };
  currentLogin = login;
  try {
    const runtime = await checkedRuntime(login.override, true);
    if (!runtime) throw new SettingsError(SIGN_IN_ERROR);
    assertActiveLogin(login);
    const process = spawnStdioAgent({
      command: runtime.executable,
      args: ["acp", "--login"],
      cwd: homedir(),
      env: {
        ...deviceEnvironment(),
        // Native SSH mode prints the authorization URL and accepts a code
        // over stdin. Main opens the exact Google origin and owns the child.
        SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0",
      },
    });
    login.process = process;
    process.child.stdin?.on("error", () => {});
    login.timeout = setTimeout(() => void stopLogin(login).catch(() => {}), SIGN_IN_DEADLINE_MS);
    login.timeout.unref();
    void process.exited.then(() => {
      if (!login.submitted) void stopLogin(login).catch(() => {});
    });
    const url = await waitForAuthorizationUrl(process);
    assertActiveLogin(login);
    await shell.openExternal(url);
    assertActiveLogin(login);
    return { attemptId: login.id };
  } catch (error) {
    await stopLogin(login);
    throw error instanceof SettingsError ? error : new SettingsError(SIGN_IN_ERROR);
  }
}

async function submitLoginCode(attemptId: string, code: string): Promise<void> {
  const login = currentLogin;
  const process = login?.process;
  const stdin = process?.child.stdin;
  if (!login || login.id !== attemptId || !process || !stdin?.writable || login.submitted)
    throw new SettingsError(SIGN_IN_ERROR);
  try {
    assertActiveLogin(login);
    login.submitted = true;
    await new Promise<void>((resolve, reject) => {
      stdin.write(`${code}\n`, error => error ? reject(error) : resolve());
    });
    const result = await process.exited;
    assertActiveLogin(login);
    if (result.code !== 0 || result.error || result.signal) throw new SettingsError(SIGN_IN_ERROR);
    if (!completeAntigravityGoogleLogin(login.revision)) throw new SettingsError(SETTINGS_CHANGED);
    await pushProviderCredentialsToEngine();
  } finally {
    await stopLogin(login);
  }
}

async function openSettingsFile() {
  const file = path.join(homedir(), ANTIGRAVITY_SETTINGS_RELATIVE_PATH);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    await writeFile(file, "{}\n", { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  if (await shell.openPath(file)) throw new SettingsError("Couldn’t open Antigravity settings.");
}

export const antigravitySettings: CommandHandler = async args => {
  const parsed = antigravitySettingsRequest.safeParse(args);
  if (!parsed.success) throw new Error("Invalid Antigravity settings request.");
  const request = parsed.data;
  try {
    switch (request.action) {
      case "status":
        return await accountStatus(request.includeAccountQuota ?? false);
      case "resetConnection":
        if (!antigravityCredentialRecoveryAvailable() || !resetAntigravityCredential()) return;
        await stopAntigravitySignIn();
        await pushProviderCredentialsToEngine();
        return;
      case "select":
      case "saveKey":
        await stopAntigravitySignIn();
        if (request.action === "select") selectAntigravityAuth(request.method);
        else saveAntigravityKey(request.key);
        await pushProviderCredentialsToEngine();
        return;
      case "login":
        return await startLogin();
      case "submitCode":
        return await submitLoginCode(request.attemptId, request.code);
      case "cancelLogin":
        if (currentLogin?.id === request.attemptId) await stopLogin(currentLogin);
        return;
      case "docs":
        return await shell.openExternal(DOCS_URL);
      case "upgrade":
        return await shell.openExternal(UPGRADE_URL);
      case "settings":
        return await openSettingsFile();
      case "install": {
        const off = onAcpInstall((agentId, progress) => {
          if (agentId === "antigravity") emitEvent("antigravity-install-progress", progress);
        });
        try {
          await checkedRuntime(deviceOverride(), true);
        } finally {
          off();
        }
        return;
      }
      case "reveal": {
        const runtime = await checkedRuntime(deviceOverride());
        if (!runtime) throw new SettingsError("Install Antigravity first.");
        return shell.showItemInFolder(runtime.executable);
      }
    }
  } catch (error) {
    throw error instanceof SettingsError ? error : new SettingsError("Couldn’t update Antigravity settings. Try again.");
  }
};
