import { DATA_PROBLEM_MESSAGE, parseDataProblem, type DataProblem } from "../shared/data-problem";
import { isLocalAgentNotice, type LocalAgentNotice } from "../shared/notify-user";
import { ENGINE_DEBUG_MESSAGE, FAILED_CHECKS_MESSAGE } from "../shared/failed-checks";
import { appendLogRecord } from "./log-store";
import { isMacMessage } from "../shared/mac-access";
import { lifetimeChannel, lifetimeStore, localLifetime, type LocalLifetime } from "./local-engine-lifetime";
import { quitUnderway } from "./quit-confirm";
import { installedDevProfile } from "../shared/installed-dev-profile";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { app } from "electron";
import { emitEvent } from "./ipc/events";
import { IS_DEV, IS_PACKAGED, IS_LOCAL_DEVELOPMENT } from "./runtime-mode";
import { engineTurnIsActive } from "./dev-main-restart";
import { confirmSpawnResponses, ownedEngineResponsive } from "./engine-health-probe";
import { createLaunchTimeline } from "./launch-timeline";
import { resolveProductRipgrepPath } from "./ripgrep-runtime-asset";
import { createEngineWatchdogTick, sameEngineTarget } from "./engine-watchdog";
import { channel, engineBasePort, ENGINE_PORT_SPAN } from "../src/engine/runtime";
import {
  appIdentity,
  engineRuntimeDir,
  zerosStateRoot,
  zerosDataDir,
} from "../src/engine/db/paths";
import { secretsFilePath, getSecret, hasSecret, setSecret, readSecretValues, updateSecretValues } from "./secret-store";
import { agentGitCredentials, githubCredentialStore, hostedDevGithubReferencesEnabled } from "./github-auth-runtime";
import type { AgentGitCredentials } from "./github-agent-credentials";
import { requestCloudGithub } from "./cloud-github-client";
import { getValidSessionForMain, onMainAuthAccountChanged, tryGetSessionUserForMain } from "./ipc/commands/auth-session";
import { controlPlaneBaseUrl } from "./workos-desktop-account";
import { controlPlaneFetch } from "./control-plane-fetch";
import { McpControlClient, MCP_CONTROL_MAX_BYTES, mcpResolveFeatures, persistMcpVaultControl } from "./mcp-control-client";
import { githubCredentialForEngine } from "./github-engine-credential";
import { withoutRejectedGithubApp } from "./github-app-rejection";
import {
  EngineAppliedSync,
  ProviderCredentialSync,
  acceptEngineAuthority,
} from "./provider-credential-sync";
import { agentControlAvailability } from "./agent-control/rollout";
import { readProviderCredentialsForEngine } from "./provider-credentials";
import {
  MCP_VAULT_ACCOUNT,
  parseVaultBlob,
  vaultSeedFromStore,
  vaultSeedLine,
} from "../src/engine/agents/gateway/vault-persist";
import {
  isSameDevInstanceOrphan,
  parseProcessTable,
  shouldReapRangeListener,
} from "./orphan-engines";
import {
  ENGINE_STARTUP_TIMEOUT_MS,
  ENGINE_WATCHDOG_INTERVAL_MS,
  createEngineHealthActivityTracker,
  type EngineAgents,
  engineStartupWaitDecision,
  parseOwnedEngineManifest,
  retireStoppedProfile,
  selectEnginePort,
} from "./engine-health";
import { createSharedBackpressureGate } from "./stream-backpressure";
import { createBoundedLineForwarder } from "./bounded-line-forwarder";
import { classifyEngineStderrLine } from "./engine-stderr-level";
import {
  resolveDesktopEngineAuthEnv,
  stripWorkOSApiKeys,
} from "./desktop-engine-auth-config";
import { desktopAuthConfig } from "./workos-desktop-config";
import { loginShellRefresh, loginShellVariables } from "./shell-path";
import { packageVersionAbove } from "./agent-runtime-versions";

const installedProfile = installedDevProfile();
const forcedIndependent = installedProfile ||
  (IS_LOCAL_DEVELOPMENT && !IS_PACKAGED && process.platform === "darwin" && process.env.ZEROS_INDEPENDENT_ENGINE === "1");
let independentEngine = forcedIndependent;
let attachedOwner: { child: ChildProcess; pid: number } | null = null;
// main.ts seeds the channel after module initialization.
let resolvedEngineBasePort: number | null = null;
function currentEngineBasePort(): number {
  resolvedEngineBasePort ??= engineBasePort();
  return resolvedEngineBasePort;
}

function currentEnginePortRange(): string {
  const base = currentEngineBasePort();
  return `${base}-${base + ENGINE_PORT_SPAN - 1}`;
}

interface SidecarStateShape {
  child: ChildProcess | null;
  port: number | null;
  /** Per-boot nonce from the owned manifest; /health must echo it. */
  instance: string | null;
  /** Per-child loopback bearer received on private fd 3. Never in env/logs. */
  localToken: string | null;
  root: string | null;
  /** Flipped true by `shutdown()` so the watchdog stops respawning. */
  shuttingDown: boolean;
  /** Bumped every successful spawn; invalidates stale watchdog races
   *  so a post-respawn reachable probe doesn't respawn again. */
  spawnGeneration: number;
  healthActivity: ReturnType<typeof createEngineHealthActivityTracker> | null;
  watchdogTimer: NodeJS.Timeout | null;
}

const state: SidecarStateShape = {
  child: null,
  port: null,
  instance: null,
  localToken: null,
  root: null,
  shuttingDown: false,
  spawnGeneration: 0,
  healthActivity: null,
  watchdogTimer: null,
};
/** The last engine ended because it couldn't open the data. None is started by itself then: the window shows why, and somebody tries again. */
let dataProblem: DataProblem | null = null;
export const currentDataProblem = () => dataProblem;
export async function tryDataAgain(): Promise<void> {
  if (!dataProblem) return;
  await spawnEngine(currentRoot() ?? defaultProjectRoot());
}
let mcpControlClient: McpControlClient | null = null;
let macControl: ((message: unknown) => void) | undefined;
let macAttached: (() => void) | undefined;
let handoverRequest: ((message: unknown) => void) | undefined;
let handoverWrite: ((line: string) => boolean) | undefined;
let agentNotice: ((notice: LocalAgentNotice) => void) | undefined;
export function onLocalAgentNotice(receive: (notice: LocalAgentNotice) => void): void { agentNotice = receive; }

let engineActivity: ((agents: EngineAgents | null) => void) | undefined;
export function onEngineActivity(receive: (agents: EngineAgents | null) => void): void { engineActivity = receive; }

let failedChecks: ((message: unknown) => void) | undefined;
/** The engine reads pull requests also with no window; main tells the person. */
export function onFailedChecks(receive: (message: unknown) => void): void { failedChecks = receive; }
let otherComputers = false, resultsCome = false;

const tellOtherComputers = () => handoverWrite?.(`${JSON.stringify({ type: "host.handover.computers", any: otherComputers, results: resultsCome })}\n`);
/** Work that agents hand to another computer (remote-hosts/agent-handover-control.ts). `any`: whether the person has one, and `results`: whether a chat goes on by
 * itself when its work there is over, both also for the next engine. */
export function attachHandovers(receive: (message: unknown) => void) {
  handoverRequest = receive;
  return {
    write: (line: string) => handoverWrite?.(line) ?? false,
    ended: (sessionId: string) => { if (resultsCome) handoverWrite?.(`${JSON.stringify({ type: "host.handover.ended", sessionId })}\n`); },
    back: (hostId: string) => { if (resultsCome) handoverWrite?.(`${JSON.stringify({ type: "host.handover.back", hostId })}\n`); },
    any: (any: boolean, results: boolean) => { if (any !== otherComputers || results !== resultsCome) { otherComputers = any; resultsCome = results; tellOtherComputers(); } },
  };
}

/** `attached` runs for each engine this app attaches to, which knows nothing of the one before. */
export function attachMacControl(receive: (message: unknown) => void, attached: () => void) {
  if (!installedProfile) throw new Error("No installed app profile");
  macControl = receive;
  macAttached = attached;
  return (message: Record<string, unknown>) => {
    const child = state.child;
    if (macControl !== receive || !child?.stdin?.writable || child.killed || state.shuttingDown ||
        attachedOwner?.child !== child || child.stdin.writableLength > MCP_CONTROL_MAX_BYTES) return false;
    const line = JSON.stringify(message) + "\n";
    if (Buffer.byteLength(line) > MCP_CONTROL_MAX_BYTES) return false;
    child.stdin.write(line);
    return true;
  };
}

/** Current engine child identity for read-only diagnostics. Null while the
 * sidecar is stopped or between crash-recovery generations. */
export function getEnginePid(): number | null {
  const pid = attachedOwner && state.child === attachedOwner.child ? attachedOwner.pid : state.child?.pid;
  return typeof pid === "number" && pid > 0 ? pid : null;
}

class EngineHealthUnreachableError extends Error {
  constructor(readonly port: number) {
    super(`engine on port ${port} did not answer its exact /health identity`);
    this.name = "EngineHealthUnreachableError";
  }
}

/** A queued watchdog decision lost its authority before the actual kill. */
class EngineReplacementCancelledError extends Error {}

function archTriple(): string {
  if (process.arch === "arm64") return "aarch64-apple-darwin";
  if (process.arch === "x64") return "x86_64-apple-darwin";
  throw new Error(`unsupported arch: ${process.arch}`);
}

/** Resolve the engine to spawn. Two very different paths:
 *
 *  PROD (app.isPackaged): spawn the bun-compiled standalone binary
 *    at Contents/Resources/zeros-engine. One-process, pre-bundled,
 *    no Node runtime needed.
 *
 *  DEV (pnpm electron:dev): spawn `bun apps/desktop/src/cli.ts serve …` directly.
 *    bun handles TS + ESM/CJS interop natively. No build step; edits
 *    in apps/desktop/src/engine/** take effect on the next engine respawn triggered
 *    by startEngineCodeWatcher() below.
 *
 *    Falls back to the pre-built bun binary at
 *    binaries/zeros-engine-<triple> if bun isn't on PATH. */
function resolveEngineSpawn(): { cmd: string; args: string[] } {
  const triple = archTriple();

  if (IS_PACKAGED) {
    const candidates = [
      path.join(process.resourcesPath, "zeros-engine"),
      path.join(process.resourcesPath, `zeros-engine-${triple}`),
    ];
    for (const p of candidates) {
      if (existsSync(p)) return { cmd: p, args: [] };
    }
    throw new Error(
      `engine binary not found. Tried:\n${candidates
        .map((p) => `  ${p}`)
        .join("\n")}\nRun \`pnpm build:sidecar\` first.`,
    );
  }

  const repoRoot = path.resolve(__dirname, "..");
  const cliSrc = path.join(repoRoot, "apps", "desktop", "src", "cli.ts");

  // Dev default: run TS source directly with bun. Zero build step.
  if (existsSync(cliSrc)) {
    // Look for bun on PATH. `which` is synchronous here but cheap —
    // only runs once per spawnEngine call.
    const bunPath = resolveBunPath();
    if (bunPath) return { cmd: bunPath, args: [cliSrc] };
  }

  // Fallback: pre-compiled bun binary (dev without bun on PATH, or
  // `pnpm build:sidecar` was run and the binary is fresher).
  const devBin = path.join(repoRoot, "binaries", `zeros-engine-${triple}`);
  if (existsSync(devBin)) {
    return { cmd: devBin, args: [] };
  }
  throw new Error(
    `engine not found in dev mode. Install bun (https://bun.sh) or run \`pnpm build:sidecar\`.`,
  );
}

// Memoized: `which bun` is stable for the app's lifetime, and this runs on
// EVERY spawnEngine — under watchdog/HMR respawn churn the un-cached version
// re-shelled `which` on the main thread once per respawn for the same answer.
let bunPathCache: { path: string | null } | null = null;

function resolveBunPath(): string | null {
  if (bunPathCache) return bunPathCache.path;
  // spawnSync is imported lazily to avoid adding boot-time cost when
  // we're in prod and don't need to probe for bun. Sync is acceptable here
  // (unlike the reaper's lsof/ps) because it runs once per process now and
  // `which` only walks PATH.
  try {
    const { spawnSync } =
      require("node:child_process") as typeof import("node:child_process");
    const result = spawnSync("which", ["bun"], { encoding: "utf-8" });
    const p = result.status === 0 ? (result.stdout ?? "").trim() : "";
    bunPathCache = { path: p && existsSync(p) ? p : null };
  } catch {
    bunPathCache = { path: null };
  }
  return bunPathCache.path;
}

/** Resolve the two paths the engine needs to run the Node PTY host
 *  (apps/desktop/src/engine/pty/pty-host.cjs): the ABI-matching node-pty module and the
 *  host script. The engine runs under bun where node-pty I/O is broken, so it
 *  drives node-pty from a Node subprocess instead (see pty-host-client.ts). */
function resolvePtyHostPaths(): {
  script: string | null;
  nodePty: string | null;
} {
  // Packaged primary: use the dedicated Contents/Resources/node-pty copy.
  // Although app.asar.unpacked permits dlopen(), current macOS rejects
  // node-pty's separate spawn-helper executable from beneath that directory
  // (`posix_spawnp failed`). The same signed bytes work from ordinary Resources.
  // electron-builder.yml copies only lib + the target Darwin prebuild here.
  let nodePty: string | null = null;
  if (IS_PACKAGED) {
    const runtimeCopy = path.join(
      process.resourcesPath,
      "node-pty",
      "lib",
      "index.js",
    );
    if (existsSync(runtimeCopy)) nodePty = runtimeCopy;
  }
  // Dev and backwards-compatible packaged fallback: resolve the dependency,
  // rewriting app.asar to its unpacked native-module mirror when necessary.
  if (!nodePty) {
    try {
      const resolved = require.resolve("node-pty");
      const asarSeg = `${path.sep}app.asar${path.sep}`;
      const unpackedSeg = `${path.sep}app.asar.unpacked${path.sep}`;
      nodePty = resolved.includes(asarSeg)
        ? resolved.replace(asarSeg, unpackedSeg)
        : resolved;
    } catch {
      nodePty = null; // engine falls back to ordinary `node-pty` resolution
    }
  }

  // host script: packaged → Contents/Resources/pty-host.cjs (extraResources);
  // dev → the source .cjs in the repo.
  let script: string | null = null;
  if (IS_PACKAGED) {
    const packaged = path.join(process.resourcesPath, "pty-host.cjs");
    if (existsSync(packaged)) script = packaged;
  } else {
    const repoRoot = path.resolve(__dirname, "..");
    const dev = path.join(
      repoRoot,
      "apps",
      "desktop",
      "src",
      "engine",
      "pty",
      "pty-host.cjs",
    );
    if (existsSync(dev)) script = dev;
  }
  return { script, nodePty };
}

/** Resolve the Cursor SDK host script + the @cursor/sdk entry. The engine runs
 *  under bun, where @cursor/sdk's agent-run http2 transport can't reach Cursor
 *  (cert SAN mis-parse + flaky ALPN — see cursor-host.cjs), so it runs the SDK
 *  in a Node subprocess. Same shape as resolvePtyHostPaths: the host script
 *  ships via extraResources; @cursor/sdk resolves to its (asar-unpacked) entry
 *  because it pulls a native sqlite3 binding that can't be dlopen'd from inside
 *  asar. In dev both resolve to the repo unchanged. The Node runtime is shared
 *  with the PTY host (ZEROS_PTY_HOST_RUNTIME). */
function resolveCursorHostPaths(): {
  script: string | null;
  sdkEntry: string | null;
} {
  let sdkEntry: string | null = null;
  try {
    const resolved = require.resolve("@cursor/sdk");
    const asarSeg = `${path.sep}app.asar${path.sep}`;
    const unpackedSeg = `${path.sep}app.asar.unpacked${path.sep}`;
    sdkEntry = resolved.includes(asarSeg)
      ? resolved.replace(asarSeg, unpackedSeg)
      : resolved;
  } catch {
    sdkEntry = null; // host falls back to ordinary `@cursor/sdk` resolution
  }

  let script: string | null = null;
  if (IS_PACKAGED) {
    const packaged = path.join(process.resourcesPath, "cursor-host.cjs");
    if (existsSync(packaged)) script = packaged;
  } else {
    const repoRoot = path.resolve(__dirname, "..");
    const dev = path.join(
      repoRoot,
      "apps",
      "desktop",
      "src",
      "engine",
      "agents",
      "adapters",
      "cursor-sdk",
      "host",
      "cursor-host.cjs",
    );
    if (existsSync(dev)) script = dev;
  }
  return { script, sdkEntry };
}

/** The bundled @cursor/sdk version, read from disk beside its entry. */
export function resolveCursorSdkVersion(): string | null {
  const { sdkEntry } = resolveCursorHostPaths();
  return sdkEntry ? packageVersionAbove(sdkEntry, "@cursor/sdk") : null;
}

/** Resolve the provider lifecycle supervisor. It keeps exact owned process
 * groups recoverable and runs in Electron Node mode beside the compiled engine. */
function resolveHostProcessSupervisorPath(): string | null {
  if (IS_PACKAGED) {
    const packaged = path.join(
      process.resourcesPath,
      "host-process-supervisor.mjs",
    );
    return existsSync(packaged) ? packaged : null;
  }
  const development = path.resolve(
    __dirname,
    "..",
    "apps",
    "desktop",
    "src",
    "engine",
    "agents",
    "containment",
    "host-process-supervisor.mjs",
  );
  return existsSync(development) ? development : null;
}

/** The compiled Bun engine cannot resolve the SDK's on-disk CLI or version,
 * so main supplies the staged runtime. Null preserves the engine's fallback
 * tiers instead of making one missing provider prevent engine startup. */
export function resolveClaudeCliPaths(): {
  binary: string | null;
  version: string | null;
} {
  let binary: string | null = null;
  let version: string | null = null;

  if (IS_PACKAGED) {
    const staged = path.join(process.resourcesPath, "claude");
    if (existsSync(staged)) binary = staged;
    const versionFile = path.join(
      process.resourcesPath,
      "claude-cli-version.txt",
    );
    try {
      const raw = readFileSync(versionFile, "utf8").trim();
      if (raw) version = raw;
    } catch {
      /* absent/unreadable — the engine just reports no bundled version */
    }
  }

  // Dev (and a packaged fallback if staging regressed): resolve the platform
  // package through the SDK's OWN location. It has to be anchored there because
  // pnpm links the platform package as a SIBLING of sdk.mjs inside the virtual
  // store and never hoists it to the root node_modules/@anthropic-ai/.
  if (!binary) {
    try {
      const sdkMain = require.resolve("@anthropic-ai/claude-agent-sdk");
      const fromSdk = createRequire(sdkMain);
      const bin = process.platform === "win32" ? "claude.exe" : "claude";
      const candidates =
        process.platform === "linux"
          ? [
              `@anthropic-ai/claude-agent-sdk-linux-${process.arch}`,
              `@anthropic-ai/claude-agent-sdk-linux-${process.arch}-musl`,
            ]
          : [
              `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`,
            ];
      for (const pkg of candidates) {
        try {
          const resolved = fromSdk.resolve(`${pkg}/${bin}`);
          // An asar-packed copy is not executable; rewrite to the unpacked
          // mirror the way the node-pty / @cursor/sdk resolvers do.
          const asarSeg = `${path.sep}app.asar${path.sep}`;
          const unpackedSeg = `${path.sep}app.asar.unpacked${path.sep}`;
          const onDisk = resolved.includes(asarSeg)
            ? resolved.replace(asarSeg, unpackedSeg)
            : resolved;
          if (existsSync(onDisk)) {
            binary = onDisk;
            break;
          }
        } catch {
          /* not installed for this platform — try the next candidate */
        }
      }
      if (!version) {
        // Walk up from sdk.mjs to the SDK's manifest.json / package.json, the
        // same way scripts/stage-claude-cli.mjs does at pack time.
        let dir = path.dirname(sdkMain);
        for (let i = 0; i < 6; i++) {
          const manifest = path.join(dir, "manifest.json");
          if (existsSync(manifest)) {
            const v = JSON.parse(readFileSync(manifest, "utf8")).version;
            if (typeof v === "string") {
              version = v;
              break;
            }
          }
          const pkgJson = path.join(dir, "package.json");
          if (existsSync(pkgJson)) {
            const j = JSON.parse(readFileSync(pkgJson, "utf8")) as {
              name?: string;
              claudeCodeVersion?: string;
            };
            if (j.name === "@anthropic-ai/claude-agent-sdk") {
              if (typeof j.claudeCodeVersion === "string") {
                version = j.claudeCodeVersion;
              }
              break;
            }
          }
          const parent = path.dirname(dir);
          if (parent === dir) break;
          dir = parent;
        }
      }
    } catch {
      /* SDK not resolvable — engine falls back to a global `claude` */
    }
  }

  if (!binary) {
    // Loud, because in a packaged build this means the staged runtime is gone and
    // every Claude send will fall back to the user's own install (or fail).
    console.error(
      "[Zeros] Claude Code CLI not found (no staged Contents/Resources/claude, " +
        "no resolvable platform package) — Claude will fall back to a global " +
        "`claude` install if one exists. Run `pnpm stage:claude-cli`.",
    );
  }
  return { binary, version };
}

function codexTargetTriple(
  platform = process.platform,
  arch = process.arch,
): string | null {
  const triples: Record<string, string> = {
    "darwin:x64": "x86_64-apple-darwin",
    "darwin:arm64": "aarch64-apple-darwin",
    "linux:x64": "x86_64-unknown-linux-musl",
    "linux:arm64": "aarch64-unknown-linux-musl",
    "win32:x64": "x86_64-pc-windows-msvc",
    "win32:arm64": "aarch64-pc-windows-msvc",
  };
  return triples[`${platform}:${arch}`] ?? null;
}

/** Resolve the complete pinned Codex runtime staged in Resources. Development
 *  uses the same optional platform package directly; production must never
 *  depend on a user's PATH because that can select a different CLI/version than
 *  the app-server protocol bindings and live capability discovery were built
 *  against. */
export function resolveCodexCliPaths(): {
  binary: string | null;
  version: string | null;
  managedPackageRoot: string | null;
} {
  let binary: string | null = null;
  let version: string | null = null;
  let managedPackageRoot: string | null = null;

  if (IS_PACKAGED) {
    const triple = codexTargetTriple();
    managedPackageRoot = path.join(process.resourcesPath, "codex-runtime");
    const staged = path.join(
      managedPackageRoot,
      "vendor",
      triple ?? "unsupported-target",
      "bin",
      process.platform === "win32" ? "codex.exe" : "codex",
    );
    // The handoff is authoritative even when staging is corrupt. Returning the
    // expected path makes the engine surface ENOENT instead of silently running
    // a different global Codex whose protocol may not match this build.
    binary = staged;
    try {
      const raw = readFileSync(
        path.join(process.resourcesPath, "codex-cli-version.txt"),
        "utf8",
      ).trim();
      if (raw) version = raw;
    } catch {
      /* absent/unreadable — provider diagnostics report no bundled version */
    }
    if (!existsSync(staged)) {
      version = null;
      console.error(
        "[Zeros] staged Codex runtime not found under Contents/Resources/" +
          "codex-runtime — Codex will be unavailable until the app is reinstalled",
      );
    }
  } else {
    // Source checkouts ONLY, and deliberately not a fallback for a packaged
    // build with missing staging. electron-builder excludes the @openai/codex-*
    // platform packages from app.asar (and nothing can be exec'd from inside an
    // asar anyway), so this tier can never yield a packaged binary — while the
    // wrapper's package.json IS still in the asar and would happily yield a
    // version. Reading it there would make registry.ts report the pinned
    // version while binary-resolver.ts runs an unpinned `codex` from PATH,
    // hiding exactly the staging regression this pin exists to prevent.
    try {
      const wrapperPackageJson = require.resolve("@openai/codex/package.json");
      managedPackageRoot = path.dirname(wrapperPackageJson);
      const wrapper = JSON.parse(readFileSync(wrapperPackageJson, "utf8")) as {
        version?: string;
      };
      if (!version && typeof wrapper.version === "string") {
        version = wrapper.version;
      }
      if (!binary) {
        const targets: Record<string, { package: string; triple: string }> = {
          "darwin-arm64": {
            package: "@openai/codex-darwin-arm64",
            triple: "aarch64-apple-darwin",
          },
          "darwin-x64": {
            package: "@openai/codex-darwin-x64",
            triple: "x86_64-apple-darwin",
          },
          "linux-arm64": {
            package: "@openai/codex-linux-arm64",
            triple: "aarch64-unknown-linux-musl",
          },
          "linux-x64": {
            package: "@openai/codex-linux-x64",
            triple: "x86_64-unknown-linux-musl",
          },
          "win32-arm64": {
            package: "@openai/codex-win32-arm64",
            triple: "aarch64-pc-windows-msvc",
          },
          "win32-x64": {
            package: "@openai/codex-win32-x64",
            triple: "x86_64-pc-windows-msvc",
          },
        };
        const target = targets[`${process.platform}-${process.arch}`];
        if (target) {
          const fromWrapper = createRequire(wrapperPackageJson);
          const platformPackageJson = fromWrapper.resolve(
            `${target.package}/package.json`,
          );
          const resolved = path.join(
            path.dirname(platformPackageJson),
            "vendor",
            target.triple,
            "bin",
            process.platform === "win32" ? "codex.exe" : "codex",
          );
          if (existsSync(resolved)) binary = resolved;
        }
      }
    } catch {
      /* optional package not installed — engine retains its PATH fallback */
    }
  }

  // Source checkouts only: the packaged branch always returns the staged path
  // (and reports its own absence above), so reaching here means the optional
  // @openai/codex-<platform> package is missing from this dev install.
  if (!binary) {
    console.error(
      "[Zeros] pinned Codex runtime not found (no resolvable " +
        "@openai/codex platform package) — Codex will fall back to an " +
        "unpinned `codex` on PATH. Run `pnpm stage:codex-cli`.",
    );
  }
  return { binary, version, managedPackageRoot };
}

/** lsof/ps can stall for seconds; diagnostics must neither block Electron
 * main nor outlive their timeout. */
function execFileText(
  cmd: string,
  args: string[],
  timeoutMs = 4_000,
): Promise<{ ok: boolean; stdout: string }> {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { encoding: "utf-8", timeout: timeoutMs, killSignal: "SIGKILL" },
      (error, stdout) => {
        resolve({ ok: !error, stdout: stdout ?? "" });
      },
    );
  });
}

/** One lsof snapshot of everything LISTENing on this build's engine range —
 *  the first question to answer when a "ready" engine is unreachable is "who
 *  actually owns the port?", and by the time a human reads the log the moment
 *  has passed. Diagnostic only; failures degrade to a placeholder string. */
async function describeRangeListeners(): Promise<string> {
  const enginePortRange = currentEnginePortRange();
  const probe = await execFileText("lsof", [
    "-nP",
    `-iTCP:${enginePortRange}`,
    "-sTCP:LISTEN",
  ]);
  if (!probe.ok && probe.stdout.trim().length === 0) {
    // lsof exits non-zero BOTH for "no matches" (empty stdout — a real answer)
    // and for "not runnable" — only the latter should read as unavailable.
    return "(no listeners found / lsof unavailable)";
  }
  return probe.stdout.trim() || "(no listeners found)";
}

async function confirmSpawnReachable(
  port: number,
  generation: number,
  instance: string,
): Promise<boolean> {
  const outcome = await confirmSpawnResponses({
    probe: () => ownedEngineResponsive(state.child, port, instance),
    current: () => !state.shuttingDown && state.spawnGeneration === generation,
  });
  if (outcome === "confirmed") return true;
  if (outcome === "superseded") return false;
  console.error(
    `[Zeros] engine reported ready on port ${port} but its exact /health identity is unreachable from the host — ` +
      `the listener may be wedged or another process may own its traffic. Listeners on ${currentEnginePortRange()}:\n` +
      (await describeRangeListeners()),
  );
  return false;
}

/** Descendants may retain inherited sockets after the leader exits, so signal
 * the owned group. Cursor's separately detached runtime is reaped by its host;
 * Windows and non-leaders fall back to the individual pid. */
function signalEngineTree(
  child: ChildProcess | null,
  pid: number | undefined,
  signal: NodeJS.Signals,
): void {
  if (process.platform !== "win32" && pid !== undefined) {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      /* group gone or not a leader — fall back to the single pid below */
    }
  }
  try {
    if (child && !child.killed) child.kill(signal);
    else if (pid !== undefined) process.kill(pid, signal);
  } catch {
    /* already dead or perms */
  }
}

/** Await retirement before replacement so an unresponsive old child cannot
 * retain its port after state.child moves to the new process. */
async function killCurrentChild(): Promise<void> {
  const current = state.child;
  mcpControlClient?.dispose(); mcpControlClient = null;
  state.child = null;
  state.port = null;
  state.instance = null;
  state.localToken = null;
  state.healthActivity = null;
  engineActivity?.(null);
  if (!current || current.killed) return;
  const pid = current.pid;

  // SIGTERM first — gives the engine's signal handlers a chance to flush logs,
  // dispose the cursor/pty hosts (which cancel their runs → the SDK reaps the
  // detached cursor-agent group), close sockets, and exit cleanly. Sent to the
  // whole group so the hosts get their own SIGTERM too, not just via the engine.
  signalEngineTree(current, pid, "SIGTERM");

  // Outlast the engine's 12 s shutdown cap so provider teardown can flush state
  // and retire its processes before escalation; a clean exit resolves early.
  await new Promise<void>((resolve) => {
    let done = false;
    const t = setTimeout(() => {
      if (!done) {
        done = true;
        resolve();
      }
    }, 15_000);
    current.once("exit", () => {
      if (!done) {
        done = true;
        clearTimeout(t);
        resolve();
      }
    });
  });

  // A cleanly exited leader may leave hosts finishing their detached-runtime
  // cleanup; group-SIGKILL only while the leader remains alive after the grace.
  if (pid !== undefined) {
    let leaderAlive = false;
    try {
      process.kill(pid, 0);
      leaderAlive = true;
    } catch {
      /* leader exited cleanly — hosts self-reap via stdin-close + their SIGTERM */
    }
    if (leaderAlive) {
      signalEngineTree(current, pid, "SIGKILL");
      console.warn(
        `[Zeros] engine PID ${pid} ignored SIGTERM; SIGKILLed process group`,
      );
    }
  }

  // macOS releases the listening socket a bit after the process
  // exits. 250ms grace so the next spawnEngine doesn't bump to a
  // higher port thinking the channel's base is still in use.
  await new Promise<void>((r) => setTimeout(r, 250));
}

/** Once-per-process flag so we only reap on cold start. Re-spawning the
 *  engine for a different project should NOT reap — by that point we
 *  own the ports through `state.child` and the reaper can't distinguish
 *  our new child from an orphan before bind completes. */
let orphansReaped = false;

/** Reap only known engine-shaped PPID-1 processes in this channel's range;
 * a live parent or unknown shape keeps ownership. Dynamic dev ports also need
 * the exact source CLI and ZEROS_INSTANCE match outside the current range. */
async function reapOrphanEngines(skipPid?: number): Promise<void> {
  const enginePortRange = currentEnginePortRange();
  const rangePids = new Set<number>();
  // lsof/ps run through execFileText (async + bounded) — the old spawnSync
  // calls froze Electron main for the tools' full runtime on every cold start
  // and after every watchdog/HMR respawn. See execFileText.
  const probe = await execFileText("lsof", [
    `-iTCP:${enginePortRange}`,
    "-sTCP:LISTEN",
    "-t",
  ]);
  if (probe.ok) {
    for (const raw of probe.stdout.split(/\s+/)) {
      const pid = Number.parseInt(raw, 10);
      if (
        Number.isFinite(pid) &&
        pid > 0 &&
        pid !== process.pid &&
        pid !== skipPid
      ) {
        rangePids.add(pid);
      }
    }
  }
  // else: the exact-instance process-table scan below can still find dev orphans.

  let processRows: ReturnType<typeof parseProcessTable> = [];
  const table = await execFileText("ps", ["-axo", "pid=,ppid=,command="]);
  if (table.ok) {
    processRows = parseProcessTable(table.stdout);
  }
  // else: range candidates still get a per-PID command probe below.
  const rowByPid = new Map(processRows.map((row) => [row.pid, row]));
  const enginePids = new Set<number>();

  // A port-range match is intentionally command-shape-based, but before killing
  // we prove the candidate is engine-shaped (or an orphaned engine HOST holding
  // the engine's inherited listen socket) AND that no live parent still owns it.
  // Shape alone is never proof that this process is abandoned.
  for (const pid of rangePids) {
    const row = rowByPid.get(pid);
    let command = row?.command ?? "";
    let ppid: number | null = row?.ppid ?? null;
    if (!command) {
      const ps = await execFileText("ps", [
        "-p",
        String(pid),
        "-o",
        "ppid=,command=",
      ]);
      if (ps.ok) {
        const m = ps.stdout.trim().match(/^(\d+)\s+(.*)$/s);
        if (m) {
          ppid = Number.parseInt(m[1]!, 10);
          command = m[2]!.trim();
        }
      }
      // A failed probe (exited/unreadable candidate) is harmless — the
      // shouldReapRangeListener null-ppid case fails closed.
    }
    if (shouldReapRangeListener({ command, ppid })) enginePids.add(pid);
  }

  // Per-worktree dev ports are dynamic. Find only parentless engines carrying
  // this exact linked-worktree identity, even if they listen on an older block.
  const instance = process.env.ZEROS_INSTANCE?.trim() ?? "";
  if (IS_DEV && instance) {
    const cliPath = path.join(
      path.resolve(__dirname, ".."),
      "apps",
      "desktop",
      "src",
      "cli.ts",
    );
    for (const row of processRows) {
      if (
        row.ppid !== 1 ||
        row.pid === skipPid ||
        !row.command.includes(cliPath)
      ) {
        continue;
      }
      const envProbe = await execFileText("ps", [
        "eww",
        "-p",
        String(row.pid),
        "-o",
        "command=",
      ]);
      if (!envProbe.ok) continue;
      const processWithEnvironment = envProbe.stdout;
      if (
        isSameDevInstanceOrphan(row, {
          cliPath,
          instance,
          processWithEnvironment,
          skipPid,
        })
      ) {
        enginePids.add(row.pid);
      }
    }
  }

  if (enginePids.size === 0) return;

  // Signal the whole process GROUP, falling back to the single pid. Engines
  // are spawned as group leaders, so the group signal also reaches the
  // pty/cursor hosts and agent CLIs holding inherited copies of the engine's
  // LISTEN socket — the single-pid kill used to leave those alive, and the
  // port stayed black-holed for every later bind (a shipped respawn loop). A
  // non-leader candidate (an orphaned host) has no group of its own pgid, so
  // the group attempt throws ESRCH and the plain pid signal lands instead.
  const signalTree = (pid: number, signal: NodeJS.Signals): boolean => {
    let landed = false;
    try {
      process.kill(-pid, signal);
      landed = true;
    } catch {
      /* not a group leader, or the group is already empty */
    }
    try {
      process.kill(pid, signal);
      landed = true;
    } catch {
      /* already gone, or permissions issue */
    }
    return landed;
  };

  // SIGTERM first — gives the process a chance to flush logs / close sockets
  // cleanly. Track only PIDs we actually signalled.
  const signalled: number[] = [];
  for (const pid of enginePids) {
    if (signalTree(pid, "SIGTERM")) signalled.push(pid);
  }
  await new Promise<void>((r) => setTimeout(r, 500));

  // Escalate any orphan that ignored SIGTERM, then let macOS release sockets.
  const stillAlive = signalled.filter((pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  });
  for (const pid of stillAlive) {
    signalTree(pid, "SIGKILL");
  }
  await new Promise<void>((r) => setTimeout(r, 250));

  for (const pid of signalled) {
    console.log(
      rangePids.has(pid)
        ? `[Zeros] reaped orphan engine PID ${pid} on port range ${enginePortRange}`
        : `[Zeros] reaped orphan engine PID ${pid} for this dev instance`,
    );
  }
}

// HMR, watchdog and user requests share this chain: interleaved replacement
// could orphan a child. A failed spawn must not block the next request.
let spawnChain: Promise<unknown> = Promise.resolve();

let engineSpawnBarrier: Promise<void> = Promise.resolve();

/** Private main→engine capability couriers. Kept outside process.env so shell,
 * updater, and other main-process children cannot inherit a service bearer.
 * The engine captures and scrubs each URL/token pair before it spawns an
 * agent. */
let browserServiceEnvironment: { url: string; token: string } | null = null;
let designCaptureEnvironment: { url: string; token: string; renderer: string; recorder?: string } | null = null;
let agentControlServiceEnvironment: { url: string; token: string } | null =
  null;
export function setDesignCaptureEnvironment(value: { url: string; token: string; renderer: string; recorder?: string } | null): void {
  designCaptureEnvironment = value;
}


export function setBrowserServiceEnvironment(
  value: { url: string; token: string } | null,
): void {
  browserServiceEnvironment = value;
}

export function setAgentControlServiceEnvironment(
  value: { url: string; token: string } | null,
): void {
  agentControlServiceEnvironment = value;
}

export function setEngineSpawnBarrier(barrier: Promise<unknown>): void {
  engineSpawnBarrier = barrier.then(
    () => undefined,
    (error) => {
      console.warn(
        `[Zeros] engine spawn prerequisite failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    },
  );
}

// Coalesce: the root + promise of the most-recently-queued spawn while it is
// still pending. Several drivers can fire for the SAME root in quick succession
// — the crash watchdog, a deep-link, and a recent-project re-open all hitting
// one folder — and chaining each would serialize a full kill+respawn (≈ one
// kill grace apiece) for what should be a single spawn. If a request arrives
// for the root that's already the latest in-flight spawn, we hand back that
// promise instead of stacking another. Distinct roots still queue normally.
let pendingSpawnRoot: string | null = null;
let pendingSpawn: Promise<number> | null = null;

function enqueueEngineSpawn<T>(attempt: () => Promise<T>): Promise<T> {
  const next = spawnChain.then(attempt, attempt);
  spawnChain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

let stored: LocalLifetime | null = null;
let store: ReturnType<typeof lifetimeStore> | undefined;
let control: ReturnType<typeof lifetimeChannel> | undefined;
let refreshQuit: (() => void) | undefined;
let switching: Promise<number | null> | undefined;
/** The wanted lifetime. A new request replaces the record, an automatic retry goes on with its counts. */
let request = { target: false, deaths: 0, failedStarts: 0 };
let verifiedBoot: string | undefined;
let retry: NodeJS.Timeout | undefined;

export function configureLocalLifetime(refresh: () => void): void {
  if (!IS_LOCAL_DEVELOPMENT || IS_PACKAGED || process.platform !== "darwin" || forcedIndependent) return;
  const choice = lifetimeStore(zerosDataDir());
  stored = choice.read();
  request.target = independentEngine = stored?.independent === true;
  const enabled = process.env.LOCAL_ENGINE_LIFETIME_CONTROL === "1";
  if (!enabled && !stored?.independent && !stored?.revoked) return;
  store = choice;
  localLifetime.restart = restartEngine;
  refreshQuit = refresh;
  if (!enabled) return;
  const ask = (target: boolean) => {
    request = { target, deaths: 0, failedStarts: 0 };
    // A refusal has changed the target and was reported with it.
    void changeLocalLifetime().catch(() => { if (request.target === target) reportIncomplete(); });
  };
  const on = () => ask(true);
  const off = () => ask(false);
  process.on("SIGUSR2", on);
  process.on("SIGURG", off);
  app.once("will-quit", () => {
    process.off("SIGUSR2", on);
    process.off("SIGURG", off);
  });
  console.log(`[Zeros] Local lifetime control ready on desktop PID ${process.pid}`);
}

const reportIncomplete = () => console.warn("[Zeros] Local lifetime switch incomplete.");

/** True from the engine's word that it stops until the next one is verified.
 * An engine that still works, or has not answered, counts as before. */
function replacing(): boolean {
  return !!switching && (state.port === null || control?.draining === true);
}

function retryLocalLaunch(root: string, delay = 5000) {
  if (state.shuttingDown || dataProblem) return;
  if (retry) clearTimeout(retry);
  const generation = state.spawnGeneration;
  retry = setTimeout(() => {
    retry = undefined;
    if (state.shuttingDown || switching || dataProblem) return;
    if (control?.pending || stored?.revoked || request.target !== independentEngine) void changeLocalLifetime().catch(() => {});
    else if (!state.child && !pendingSpawn && generation === state.spawnGeneration) void spawnEngine(root).then(announceReplacement, () => {});
  }, delay);
}

function announceReplacement(port: number) {
  if (!state.shuttingDown && state.child && state.port === port) emitEvent("engine-restarted", port);
}

function adoptLifetime(choice: LocalLifetime | null) {
  stored = choice;
  independentEngine = stored?.independent === true;
  refreshQuit?.();
  stopWatcher?.();
  startEngineCodeWatcher();
}

function commitLifetime(root: string, revoked?: string) {
  adoptLifetime(store!.commit({ independent: request.target, root, revoked }));
  return stored?.independent === request.target && stored.revoked === revoked;
}

/** True once the window should start its own engine. While anybody holds the
 * profile a start did not fail: that engine could not have the lease either. */
async function giveUpService(root: string): Promise<boolean> {
  const { inspectProfileOwner } = await import("../src/engine/profile-owner");
  try {
    if (inspectProfileOwner(zerosDataDir())) return false;
  } catch { return false; }
  if (state.shuttingDown || ++request.failedStarts < 3) return false;
  request.failedStarts = 0;
  request.target = false;
  const saved = commitLifetime(root);
  if (!saved) adoptLifetime({ independent: false, root });
  console.warn("[Zeros] The Local engine service failed to start three times. " + (saved
    ? "It is switched off, and this window uses its own engine."
    : "This window uses its own engine, but the choice could not be saved."));
  return true;
}

/** Asks the current engine to stop, unless its lifetime is already the wanted one. */
async function askLifetime() {
  if (!store || state.shuttingDown || dataProblem) throw new Error("Local engine unavailable");
  const generation = state.spawnGeneration;
  if (!state.child) return { generation };
  if (control?.child !== state.child) throw new Error("Missing lifetime channel");
  const same = !!verifiedBoot === request.target;
  if (!same || control.pending) {
    const answer = control.stop(same);
    return { generation, answer, sent: control.pending };
  }
  if (state.port === null) throw new Error("Missing lifetime port");
  if (independentEngine !== request.target && !commitLifetime(state.root ?? defaultProjectRoot())) throw new Error("Preference unavailable");
  return state.port;
}

/** Saves the choice and starts the next engine. Null when that one has to be asked at once. */
async function replaceLifetime(generation: number, outcome: Awaited<ReturnType<NonNullable<typeof control>["stop"]>> | undefined, asked: typeof request): Promise<number | null> {
  if (state.shuttingDown || dataProblem) throw new Error("Local engine unavailable");
  if (generation !== state.spawnGeneration) return null;
  const root = state.root ?? defaultProjectRoot();
  const died = outcome === "lost" && !state.child;
  let failed = false;
  if (outcome === "failed" && !!verifiedBoot === request.target && state.child) return null;
  if (outcome === "stopped") failed = !commitLifetime(request.target ? defaultProjectRoot() : root);
  else if (outcome) {
    // A missing or suspended service can lose its next launch without
    // losing its writer lease. Only a previously verified boot may resume.
    if (verifiedBoot && !request.target && outcome !== "failed") failed = !commitLifetime(root, verifiedBoot);
    else failed = outcome === "failed" && !!verifiedBoot !== request.target;
    if (state.child) throw new Error("Owner did not confirm shutdown");
  } else if (independentEngine && !request.target) {
    failed = !commitLifetime(root, verifiedBoot);
  }
  const port = await spawnEngineWithRecovery(root, engineSpawnBarrier).catch(error => {
    // OFF may arrive while the attachment is still starting.
    if (!state.shuttingDown && independentEngine && !request.target) commitLifetime(root, verifiedBoot);
    throw error;
  });
  announceReplacement(port);
  if (failed) throw new Error("Restored the previous Local engine lifetime");
  // The requested lifetime may have changed during startup. Recovery
  // attachments also pass through here with OFF still selected.
  const same = !!verifiedBoot === request.target;
  if (same && independentEngine === request.target) return port;
  if (same || !died || request !== asked) return null;
  // Perhaps the question ends it. The window can use the new engine before that one is asked.
  if (++request.deaths < 3) retryLocalLaunch(root, 1000);
  else {
    request.target = independentEngine;
    console.warn("[Zeros] The Local engine ended three times when it was asked to stop. The lifetime switch waits for a new request.");
  }
  return port;
}

/** Null while the engine still works: it stays in use and is asked again. */
async function reconcileLifetime(): Promise<number | null> {
  for (;;) {
    const current = request;
    // Only the question takes a turn in the queue. Waiting there for an engine
    // that never answers would keep the watchdog and every other launch out.
    const asked = await enqueueEngineSpawn(askLifetime);
    if (typeof asked === "number") return asked;
    const outcome = await asked.answer;
    if (asked.sent && (outcome === "busy" || outcome === "stopped")) current.deaths = 0;
    if (outcome === "busy") {
      if (request !== current) continue;
      retryLocalLaunch(state.root ?? defaultProjectRoot(), 1000);
      return null;
    }
    const port = await enqueueEngineSpawn(() => replaceLifetime(asked.generation, outcome, current));
    if (port !== null) return port;
  }
}

function changeLocalLifetime(): Promise<number | null> {
  if (switching) return switching;
  if (retry) clearTimeout(retry);
  const attempt = reconcileLifetime();
  switching = attempt;
  const clear = () => { switching = undefined; };
  attempt.then(clear, () => {
    clear();
    if (!state.child || stored?.revoked || control?.pending) retryLocalLaunch(state.root ?? defaultProjectRoot());
    else {
      // This engine refused. Only a new request asks it again.
      request.target = independentEngine;
      reportIncomplete();
    }
  });
  return attempt;
}

const launchTimeline = createLaunchTimeline();

export function spawnEngine(projectRoot: string): Promise<number> {
  if (installedProfile) {
    // Project selection registers the repository on the existing bridge. A
    // relaunch or deep link must never replace the writer with a project root.
    projectRoot = defaultProjectRoot();
    const live = currentPort();
    if (live !== null && !pendingSpawn) return Promise.resolve(live);
  }
  if (state.root === projectRoot && (switching || control?.pending))
    return (switching ?? changeLocalLifetime()).then(port => port ?? spawnEngine(projectRoot));
  if (switching && replacing()) {
    const open = () => spawnEngine(projectRoot);
    return switching.then(open, error => {
      if (control?.pending) throw error;
      return open();
    });
  }
  // The service also serves other projects, and keeps the trusted root it was started with.
  if (verifiedBoot && state.child && state.port !== null && !pendingSpawn) return Promise.resolve(state.port);
  if (stored?.independent || stored?.revoked) projectRoot = defaultProjectRoot();
  if (pendingSpawnRoot === projectRoot && pendingSpawn) {
    return pendingSpawn;
  }
  const prerequisite = engineSpawnBarrier;
  // A switch queued behind a same-root restart owns the drain. Join it
  // outside the queue so its predecessor cannot wait on its own successor.
  const guard = store ? () => !switching || state.root !== projectRoot : undefined;
  const launch = () => enqueueEngineSpawn(() => spawnEngineWithRecovery(projectRoot, prerequisite, guard));
  const join = async (error: unknown): Promise<number> => {
    if (!(error instanceof EngineReplacementCancelledError)) throw error;
    return await switching ?? launch().catch(join);
  };
  return trackSpawn(projectRoot, guard ? launch().catch(join) : launch());
}

function trackSpawn(projectRoot: string, next: Promise<number>): Promise<number> {
  pendingSpawnRoot = projectRoot;
  pendingSpawn = next;
  // Clear the coalesce slot once THIS spawn settles (only if it's still the
  // latest — a newer queued spawn must keep its own slot).
  const clear = () => {
    if (pendingSpawn === next) {
      pendingSpawnRoot = null;
      pendingSpawn = null;
    }
  };
  next.then(clear, () => {
    clear();
    if (store && !switching && !pendingSpawn) retryLocalLaunch(projectRoot);
  });
  return next;
}

/** Replaces the engine, also one that has not answered a switch yet. Of services it
 * ends only the one that this window verified, never one that followed it. */
function restartEngine(root: string): Promise<number> {
  if (pendingSpawn && pendingSpawnRoot === root) return pendingSpawn;
  // The switch takes its own turn for the next start, so nobody may wait for it inside one.
  const join = async () => {
    const port = await (switching ?? changeLocalLifetime()) ?? currentPort();
    if (port === null) throw new Error("Local engine unavailable");
    return port;
  };
  // An engine that said that it stops leaves the next start to the switch.
  if (replacing() || control?.draining) return join();
  const boot = verifiedBoot;
  return trackSpawn(root, enqueueEngineSpawn(async () => {
    // A start that came first may have replaced it already.
    const current = boot && verifiedBoot === boot;
    // A service refuses to stop while it answers a switch. No other question can begin during this turn.
    if (current) await control?.answer;
    if (state.shuttingDown) throw new Error("Local engine unavailable");
    if (current) {
      if (control?.draining) throw new EngineReplacementCancelledError();
      await stopProfileOwner(boot);
    }
    return spawnEngineWithRecovery(root, engineSpawnBarrier, boot ? undefined : () => !replacing());
  }).catch((error: unknown) => {
    if (error instanceof EngineReplacementCancelledError) return join();
    throw error;
  }));
}

/** Start on the channel base, publish only after an external exact-identity
 *  health response, and move monotonically through the rest of this channel's
 *  range when a bound listener cannot answer.
 *
 *  LocalTransport still handles ordinary EADDRINUSE by walking within the
 *  span passed to it. This outer loop covers the harder case: Bun accepted a
 *  bind but traffic is black-holed (for example, a stale inherited socket).
 *  Keeping the retry here gives the verifier an independent process/network
 *  stack and makes it impossible to walk into another channel's footprint. */
async function spawnEngineWithRecovery(
  projectRoot: string,
  prerequisite: Promise<void>,
  beforeReplace?: () => boolean,
): Promise<number> {
  const rangeStart = currentEngineBasePort();
  const rangeEnd = rangeStart + ENGINE_PORT_SPAN - 1;
  console.log(
    `[Zeros] engine spawn entering externally-verified range ${rangeStart}-${rangeEnd}`,
  );
  launchTimeline.mark("spawn-requested");
  let requestedPort = rangeStart;
  let barrier = prerequisite;
  let lastFailedPort = rangeStart;
  let replacementGuard = beforeReplace;

  while (requestedPort <= rangeEnd) {
    if (state.shuttingDown) {
      throw new Error("engine spawn cancelled while the app is shutting down");
    }
    try {
      return await doSpawnEngine(
        projectRoot,
        barrier,
        rangeStart,
        requestedPort,
        rangeEnd - requestedPort + 1,
        replacementGuard,
      );
    } catch (err) {
      if (state.shuttingDown) throw err;
      if (store && (independentEngine || stored?.revoked)) {
        if (!independentEngine || err instanceof EngineReplacementCancelledError || !await giveUpService(projectRoot)) throw err;
        replacementGuard = undefined;
        continue;
      }
      if (!(err instanceof EngineHealthUnreachableError)) throw err;
      lastFailedPort = err.port;
      const nextPort = Math.max(requestedPort + 1, err.port + 1);
      if (nextPort > rangeEnd) break;
      console.warn(
        `[Zeros] external readiness failed on port ${err.port}; retrying engine at ${nextPort}`,
      );
      requestedPort = nextPort;
      // The first attempt already awaited the cold-start prerequisites.
      barrier = Promise.resolve();
      // Only guard replacement of the original child. Once its own new boot
      // fails readiness, the ordinary owned port walk must still recover it.
      replacementGuard = undefined;
    }
  }

  throw new Error(
    `engine could not answer /health on any channel-owned port ` +
      `${rangeStart}-${rangeEnd} (last failed port ${lastFailedPort})`,
  );
}

/** Resolve the current or already-queued engine start without guessing a port
 * or stacking a default-root spawn behind an in-flight project switch. */
export function ensureEngineRunning(): Promise<number> {
  if (switching && !state.child) return switching.then(port => port ?? ensureEngineRunning());
  const port = currentPort();
  if (port !== null) return Promise.resolve(port);
  if (pendingSpawn) return pendingSpawn;
  if (dataProblem) return Promise.reject(new Error("This Mac's data can't be opened."));
  return spawnEngine(currentRoot() ?? defaultProjectRoot());
}

async function doSpawnEngine(
  projectRoot: string,
  prerequisite: Promise<void> = Promise.resolve(),
  rangeBasePort = currentEngineBasePort(),
  requestedPort = currentEngineBasePort(),
  portSpan = ENGINE_PORT_SPAN,
  beforeReplace?: () => boolean,
): Promise<number> {
  let orphanCleanup: Promise<void> = Promise.resolve();
  if (!orphansReaped) {
    orphansReaped = true;
    orphanCleanup = reapOrphanEngines();
  }
  // Cold-start orphan cleanup and macOS shell-PATH hydration are independent.
  // Run them concurrently, then spawn only after both are complete.
  await Promise.all([prerequisite, orphanCleanup]);
  if (state.shuttingDown) {
    throw new Error("Engine stopped. Reopen the app to start it again.");
  }
  // Prerequisites can yield after the spawn queue's ownership check. Validate
  // the watchdog's evidence again immediately before clearing/signalling its
  // child; work that resumed while waiting must remain live.
  if (beforeReplace && !beforeReplace()) {
    throw new EngineReplacementCancelledError();
  }
  launchTimeline.mark("prerequisites");
  console.log(
    `[Zeros] engine spawn prerequisites complete; requesting ${requestedPort}-${requestedPort + portSpan - 1}`,
  );
  // The service binds its root into every attachment. Use the same
  // trusted launch root even after a legacy folder selection.
  if (stored?.independent || stored?.revoked) projectRoot = defaultProjectRoot();
  if ((independentEngine || verifiedBoot) && state.child && state.root && state.root !== projectRoot)
    throw new Error("Stop the independent engine before changing its project root.");
  let recover: string | undefined;
  if (stored?.revoked) {
    const { inspectProfileOwner } = await import("../src/engine/profile-owner");
    const owner = inspectProfileOwner(zerosDataDir());
    if (owner && (owner.mode !== "service" || owner.bootId !== stored.revoked))
      throw new Error("Another owner holds the Local profile");
    if (owner) recover = stored.revoked;
    if (state.shuttingDown || (beforeReplace && !beforeReplace())) throw new EngineReplacementCancelledError();
  }
  const service = independentEngine || !!recover;
  const { cmd, args: engineArgs } = resolveEngineSpawn();
  await killCurrentChild();
  const lifetimeLaunch = !!store;
  if (lifetimeLaunch && state.shuttingDown) throw new Error("Local engine launch cancelled");
  attachedOwner = null;
  let attachedBoot: string | undefined;
  let attachedManifest: ReturnType<typeof parseOwnedEngineManifest> = null;
  // Never delete another launcher's discovery record before writer
  // admission. Legacy readiness is still bound to this child's PID and nonce.
  const manifestFile = path.join(engineRuntimeDir(projectRoot), "engine.json");

  // Pipe both modes through main.log; packaged builds also retain raw engine.log.
  const isPackaged = IS_PACKAGED;

  // Hand the engine the path to the encrypted secret store so its
  // `secret-account` auth probes (e.g. Cursor's CURSOR_API_KEY) can check
  // key-presence. The engine is a separate process and can't call Electron
  // safeStorage; it reads key-presence only, never the (encrypted) value.
  // Guarded so a pre-`ready` spawn can't throw — an unset var just makes
  // those probes a no-op and the agent falls back to CLI/file probes.
  let secretsFile: string | undefined;
  try {
    secretsFile = secretsFilePath();
  } catch {
    /* userData unavailable — engine falls back to CLI/file probes */
  }

  // Hand the engine the path to the legacy Electron-main agent-history DB so it
  // can run the one-time legacy migration into the unified Zeros DB. The engine
  // reads it read-only and no-ops when the file is absent / already migrated.
  let legacyAgentDb: string | undefined;
  try {
    legacyAgentDb = path.join(
      app.getPath("userData"),
      "zeros-agent-history.db",
    );
  } catch {
    /* userData unavailable — migration is a no-op */
  }

  const extraEnv: Record<string, string> = {};
  if (designCaptureEnvironment) {
    extraEnv.ZEROS_DESIGN_CAPTURE_URL = designCaptureEnvironment.url;
    extraEnv.ZEROS_DESIGN_CAPTURE_TOKEN = designCaptureEnvironment.token;
    // Lets the engine match stored thumbnails to this host before it captures.
    extraEnv.ZEROS_DESIGN_CAPTURE_RENDERER = designCaptureEnvironment.renderer;
    // Present only when this host can record frames for the recorded canvas.
    if (designCaptureEnvironment.recorder) extraEnv.ZEROS_DESIGN_CAPTURE_RECORDER = designCaptureEnvironment.recorder;
  }

  if (browserServiceEnvironment) {
    extraEnv.ZEROS_BROWSER_SERVICE_URL = browserServiceEnvironment.url;
    extraEnv.ZEROS_BROWSER_SERVICE_TOKEN = browserServiceEnvironment.token;
  }
  if (agentControlServiceEnvironment) {
    extraEnv.ZEROS_AGENT_CONTROL_SERVICE_URL = agentControlServiceEnvironment.url;
    extraEnv.ZEROS_AGENT_CONTROL_SERVICE_TOKEN =
      agentControlServiceEnvironment.token;
  }
  if (secretsFile) extraEnv.ZEROS_SECRETS_FILE = secretsFile;
  // Kept apart from the engine's own environment so agent settings can still override these.
  const refresh = loginShellRefresh();
  if (refresh) extraEnv.ZEROS_LOGIN_SHELL_PENDING = "1";
  const shellVariables = loginShellVariables();
  if (process.platform === "darwin") extraEnv.NODE_USE_SYSTEM_CA = "1";
  if (Object.keys(shellVariables).length > 0) extraEnv.ZEROS_LOGIN_SHELL_ENV = JSON.stringify(shellVariables);
  if (legacyAgentDb) extraEnv.ZEROS_LEGACY_AGENT_DB = legacyAgentDb;

  // PTY host runtime. The engine runs under bun, where node-pty's PTY I/O is
  // broken (a spawned shell emits no bytes). It therefore runs the real
  // node-pty shells in a tiny Node subprocess (pty-host.cjs). Hand it the
  // runtime to spawn that with — THIS Electron binary, run as Node via
  // ELECTRON_RUN_AS_NODE — plus the ABI-matching node-pty path and the host
  // script path. (A standalone/source engine with no Electron host falls back
  // to `node` on PATH; see pty-host-client.ts.)
  extraEnv.ZEROS_PTY_HOST_RUNTIME = process.execPath;
  extraEnv.ZEROS_PTY_HOST_RUNTIME_ELECTRON = "1";
  extraEnv.ZEROS_HOST_SUPERVISOR_RUNTIME = process.execPath;
  // The compiler runs in an owned Node process even when the engine is Bun.
  // These paths come from the installed app, never a repository or its PATH.
  extraEnv.ZEROS_SASS_HOST_SCRIPT = IS_PACKAGED
    ? path.join(process.resourcesPath, "sass-host.cjs")
    : path.resolve(__dirname, "../apps/desktop/src/engine/design/sass-host.cjs");
  extraEnv.ZEROS_SASS_MODULE = require.resolve("sass");
  const hostProcessSupervisor = resolveHostProcessSupervisorPath();
  if (hostProcessSupervisor) {
    extraEnv.ZEROS_HOST_SUPERVISOR_SCRIPT = hostProcessSupervisor;
  }
  const ripgrep = resolveProductRipgrepPath({
    packaged: IS_PACKAGED, resourcesPath: process.resourcesPath,
    repoRoot: path.resolve(__dirname, ".."), env: process.env,
    platform: process.platform, arch: process.arch,
  });
  if (ripgrep) extraEnv.ZEROS_RIPGREP_PATH = ripgrep;

  // Parent-death watchdog opt-in: the engine self-exits (bounded graceful
  // stop) when THIS Electron process dies without cleanly stopping it —
  // stdin EOF or a ppid change away from this pid (engine/zeros-engine.ts
  // setupParentDeathWatchdog). Only the Electron host sets this; standalone
  // `zeros serve` / cloud runs keep their existing lifecycle.
  extraEnv.ZEROS_PARENT_PID = String(process.pid);
  const { script: ptyHostScript, nodePty: ptyNodePty } = resolvePtyHostPaths();
  if (ptyHostScript) extraEnv.ZEROS_PTY_HOST_SCRIPT = ptyHostScript;
  if (ptyNodePty) extraEnv.ZEROS_PTY_NODE_PTY = ptyNodePty;

  // Cursor SDK host. Same story as the PTY host: @cursor/sdk's agent-run streams
  // over node:http2, which bun can't reliably do against Cursor's backend, so
  // the engine runs the SDK in a Node subprocess (cursor-host.cjs), reusing the
  // PTY host runtime resolved above. Hand it the host script + the @cursor/sdk
  // entry to load.
  const { script: cursorHostScript, sdkEntry: cursorSdkEntry } =
    resolveCursorHostPaths();
  // Explicit env wins: ZEROS_CURSOR_HOST_SCRIPT / ZEROS_CURSOR_SDK_ENTRY are
  // documented override knobs (host-client.ts) — e.g. pointing the host at a
  // stand-in script to exercise the crash-loop guard in dev. The engine spawn
  // merges `{...process.env, ...extraEnv}`, so writing these unconditionally
  // silently clobbered a user-set value.
  if (cursorHostScript && !process.env.ZEROS_CURSOR_HOST_SCRIPT) {
    extraEnv.ZEROS_CURSOR_HOST_SCRIPT = cursorHostScript;
  }
  if (cursorSdkEntry && !process.env.ZEROS_CURSOR_SDK_ENTRY) {
    extraEnv.ZEROS_CURSOR_SDK_ENTRY = cursorSdkEntry;
  }

  // Claude Code CLI. NOT a host script — the SDK runs in-process under bun just
  // fine; what it cannot do is FIND its own executable, because that lives in a
  // platform-specific optional npm dep resolved relative to sdk.mjs and the
  // packaged engine has no node_modules (see resolveClaudeCliPaths). Hand over
  // the staged binary + its version so the engine never depends on module
  // resolution for either. Explicit env wins, same as the Cursor knobs above.
  const claudeCli = resolveClaudeCliPaths();
  if (claudeCli.binary && !process.env.ZEROS_CLAUDE_CLI_PATH) {
    extraEnv.ZEROS_CLAUDE_CLI_PATH = claudeCli.binary;
  }
  if (claudeCli.version && !process.env.ZEROS_CLAUDE_CLI_VERSION) {
    extraEnv.ZEROS_CLAUDE_CLI_VERSION = claudeCli.version;
  }

  // Codex native runtime. Keep the executable, version, and managed package
  // root atomic: an explicit binary override must not inherit metadata from a
  // different staged runtime.
  // Browser Use has a separate OpenAI `cua_node` helper in desktop bundles;
  // expose the resource root so the engine can discover a future staged copy
  // without guessing Electron's installation layout. An explicit developer
  // override remains authoritative.
  if (!process.env.ZEROS_RESOURCES_PATH) {
    extraEnv.ZEROS_RESOURCES_PATH = process.resourcesPath;
  }
  const codexCli = resolveCodexCliPaths();
  if (codexCli.binary && !process.env.ZEROS_CODEX_CLI_PATH) {
    extraEnv.ZEROS_CODEX_CLI_PATH = codexCli.binary;
    if (codexCli.version && !process.env.ZEROS_CODEX_CLI_VERSION) {
      extraEnv.ZEROS_CODEX_CLI_VERSION = codexCli.version;
    }
    if (
      codexCli.managedPackageRoot &&
      !process.env.CODEX_MANAGED_PACKAGE_ROOT
    ) {
      extraEnv.CODEX_MANAGED_PACKAGE_ROOT = codexCli.managedPackageRoot;
    }
  }

  // Account-binding config for the engine. Both code exchange and the engine
  // verifier consume the same selected desktop-auth contract. In WorkOS mode
  // this pins RS256, exact issuer/audience/client, and the complete required
  // application claim set. The engine receives public verification material
  // only; management API keys are scrubbed below.
  if (!IS_LOCAL_DEVELOPMENT) {
    Object.assign(
      extraEnv,
      resolveDesktopEngineAuthEnv(desktopAuthConfig(), process.env, IS_DEV),
    );
  }

  // Tell the engine that fd 3 is a private engine→host control pipe (added to
  // `stdio` below). The engine publishes its per-process loopback authority and
  // MCP OAuth-vault persistence messages there — a channel the host never logs
  // (unlike stdout) and the relay never sees. Absent this flag (a standalone /
  // CLI engine), the engine does not touch a stray fd 3.
  extraEnv.ZEROS_CONTROL_FD = "3";
  extraEnv.ZEROS_CONTROL_PLANE_URL = controlPlaneBaseUrl();

  const child = spawn(
    cmd,
    [
      ...engineArgs,
      ...(recover ? ["engine", "recover", "--owner-boot", recover] : service ? ["engine", "attach"] : ["serve"]),
      ...(lifetimeLaunch ? ["--local-lifetime"] : []),
      "--root",
      projectRoot,
      "--port",
      String(rangeBasePort),
      "--port-start",
      String(requestedPort),
      "--port-span",
      String(portSpan),
    ],
    {
      cwd: projectRoot,
      // [stdin, stdout, stderr, control] — fd 3 is the engine→host control pipe
      // (ZEROS_CONTROL_FD) for local authority and the MCP OAuth vault; the rest
      // are the usual pipes.
      stdio: ["pipe", "pipe", "pipe", "pipe"],
      // process.env is spread first; extraEnv overrides it. The engine is
      // local-only (no relay); only the loopback bridge listens.
      env: stripWorkOSApiKeys({ ...process.env, ...extraEnv }),
      // Own a process group so teardown reaches descendants holding inherited
      // sockets. Keep the child referenced; detached changes grouping, not ownership.
      detached: process.platform !== "win32",
    },
  );

  // Writes can emit EPIPE asynchronously as the engine exits. The exit handler owns cleanup.
  child.stdin?.on("error", () => undefined);

  // Publish the exact child before attaching fd-3 listeners. The engine emits
  // its authority immediately at start; assigning later risks dropping a
  // legitimate early control message as belonging to no active generation.
  state.child = child;
  const lifetime = store ? lifetimeChannel(child, !service) : undefined;
  let launchFailed = false;
  if (lifetimeLaunch) child.once("error", () => {
    if (child.pid === undefined) launchFailed = true;
  });
  const stoppedService = (code: number | null) => {
    if (switching) {
      state.port = null;
      state.instance = null;
      state.localToken = null;
      return;
    }
    if (lifetime?.pending || (service && lifetime && stored?.revoked)) retryLocalLaunch(projectRoot);
    if (lifetime?.pending || (service && lifetime && code === 0 && !quitUnderway())) {
      // Stop monitoring this service, but allow a later developer request
      // to restore desktop ownership while the window is still open.
      state.port = null;
      state.instance = null;
      state.localToken = null;
    } else retireStoppedProfile(state, service, code);
  };
  control = lifetime;
  void refresh?.then(data => {
    if (state.child !== child || child.killed || !child.stdin?.writable) return;
    child.stdin.write(JSON.stringify({ type: "host.loginShell", data }) + "\n");
  });
  launchTimeline.mark("child-started");
  state.root = projectRoot;
  state.localToken = null;
  // Wrapping add; JS numbers are safe up to 2^53.
  state.spawnGeneration = (state.spawnGeneration + 1) & 0xffffffff;
  const generation = state.spawnGeneration;
  mcpControlClient?.dispose();
  const currentMcpChild = () => state.child === child && state.spawnGeneration === generation && !state.shuttingDown &&
    !child.killed && child.exitCode === null && child.signalCode === null && !!child.stdin?.writable;
  const writeMcpControl = (line: string) => {
    if (!currentMcpChild() || !child.stdin) return false;
    // Bound queued credential responses; a tiny revocation signal may still
    // follow them so account changes always reach a draining private pipe.
    if (Buffer.byteLength(line) > MCP_CONTROL_MAX_BYTES || (line.length > 256 && child.stdin.writableLength + Buffer.byteLength(line) > 2 * MCP_CONTROL_MAX_BYTES)) return false;
    child.stdin.write(line);
    return true;
  };
  const mcpControl = new McpControlClient({
    session: getValidSessionForMain, baseUrl: controlPlaneBaseUrl, fetch: controlPlaneFetch,
    onSessionChanged: onMainAuthAccountChanged,
    admitRepository: async ({ organizationId, repository }) => {
      const { refreshGithubAppCredential, restoreDevGithubBinding } = await import("./github-app-flow");
      const [owner, name] = repository.split("/");
      await requestCloudGithub({ action: "source", organizationId, owner, repository: name }, {
        session: getValidSessionForMain, credential: refreshGithubAppCredential, baseUrl: controlPlaneBaseUrl, fetch: controlPlaneFetch,
        ...(hostedDevGithubReferencesEnabled() ? { reference: restoreDevGithubBinding } : {}),
      });
    },
    current: currentMcpChild,
    write: writeMcpControl,
    resolveFeatures: () => mcpResolveFeatures(channel()),
  });
  mcpControlClient = mcpControl;
  handoverWrite = writeMcpControl;
  child.once("close", () => { mcpControl.dispose(); if (mcpControlClient === mcpControl) mcpControlClient = null; });
  const healthActivity = createEngineHealthActivityTracker();
  state.healthActivity = healthActivity;

  // Forward child stdout/stderr line-by-line through the parent's
  // overridden console.log / console.error so they land in main.log
  // (set up in apps/desktop/electron/main.ts setupLogFile()). Without this every
  // engine `[agents] adapter created`, `[agents] adapterForSession
  // miss`, codex/claude/cursor stderr leak, and AGENT_ERROR breadcrumb
  // vanished into the void in dev — making remote diagnosis blind.
  const forwardLines = (
    stream: NodeJS.ReadableStream | null,
    write: (s: string) => void,
    observeOutput = true,
    maxChars?: number,
  ) => {
    if (!stream) return;
    // Bound both the partial-line buffer AND downstream log volume. A child
    // that never emits a newline gets one fixed diagnostic for that logical
    // line; the remaining bytes are discarded until its newline arrives.
    const forwarder = createBoundedLineForwarder(write, maxChars);
    stream.setEncoding?.("utf-8");
    stream.on("data", (chunk: string | Buffer) => {
      if (observeOutput && chunk.length > 0 && state.child === child) {
        healthActivity.recordOutput();
      }
      forwarder.push(chunk);
    });
    stream.on("end", () => forwarder.end());
  };
  // Strip ANSI escapes before the console sinks: the engine's startup banner
  // and run/setup surfaces emit color codes (apps/desktop/src/cli.ts), and forwarding them
  // verbatim put raw `\x1b[36m` sequences into main.log and the structured
  // app.jsonl store — breaking grep and the "machine-readable" promise both
  // make. The packaged engine.log side-stream below stays RAW on purpose (it
  // is the byte-exact spool for deep-dive parsing).
  // CSI sequences (colors, cursor) + the rare bare two-byte escapes. The
  // control character IS the thing being matched here, hence the lint opt-out.
  // eslint-disable-next-line no-control-regex
  const ANSI_CSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
  // eslint-disable-next-line no-control-regex
  const ANSI_BARE = /\x1b[@-Z\\-_]/g;
  const stripAnsi = (line: string): string =>
    line.replace(ANSI_CSI, "").replace(ANSI_BARE, "");
  forwardLines(child.stdout, (line) => {
    console.log(`[engine] ${stripAnsi(line)}`);
  });
  forwardLines(child.stderr, (line) => {
    const text = stripAnsi(line);
    const level = classifyEngineStderrLine(text);
    if (level === "log") console.log(`[engine] ${text}`);
    else if (level === "warn") console.warn(`[engine] ${text}`);
    else console.error(`[engine] ${text}`);
  });
  // fd 3 — the engine→host control pipe. It carries the child-minted loopback
  // bearer plus MCP vault persistence. Deliberately never routed to logs.
  forwardLines(
    (child.stdio[3] as unknown as NodeJS.ReadableStream | null) ?? null,
    (line) => {
      if (lifetime && state.spawnGeneration === generation && lifetime.accept(line)) return;
      if (state.child !== child) return;
      // The engine publishes its authority just before it reads host lines: what main already wrote it now has a
      // deadline to confirm.
      const authority = acceptEngineAuthority(line, child, [providerCredentialSync, agentControlAvailabilitySync]);
      if (authority) {
        // Bind the secret to the exact child generation whose pipe delivered
        // it. A stale child racing after replacement cannot overwrite state.
        if (state.child === child) state.localToken = authority;
        tellOtherComputers();
        return;
      }
      let controlValue: unknown;
      try {
        controlValue = JSON.parse(line) as unknown;
      } catch {
        controlValue = null;
      }
      if (service && controlValue && typeof controlValue === "object" && "type" in controlValue) {
        if (controlValue.type === "engine.profileReady" && "ownerPid" in controlValue) {
          const pid = controlValue.ownerPid;
          const manifest = parseOwnedEngineManifest(controlValue, child.pid);
          if (manifest && typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 && !attachedManifest) {
            if (lifetime) {
              const boot = "bootId" in controlValue ? controlValue.bootId : undefined;
              if (typeof boot !== "string" || !/^[a-f0-9-]{36}$/.test(boot) || (recover && recover !== boot)) return;
              attachedBoot = boot;
            }
            attachedManifest = manifest;
            attachedOwner = { child, pid };
            macAttached?.();
          }
          return;
        }
        if (isMacMessage(controlValue)) {
          if (attachedOwner?.child === child) macControl?.(controlValue);
          return;
        }
        if (controlValue.type === "engine.profileStopping") {
          // An explicit full shutdown must not trigger watchdog replacement.
          stoppedService(0);
          attachedManifest = null;
          return;
        }
      }
      if (controlValue && typeof controlValue === "object" && "type" in controlValue && controlValue.type === DATA_PROBLEM_MESSAGE) {
        dataProblem = parseDataProblem(controlValue);
        emitEvent("data-problem", dataProblem);
        return;
      }
      if (controlValue && typeof controlValue === "object" && "type" in controlValue && controlValue.type === "mcp.request") {
        void mcpControl.receive(controlValue);
        return;
      }
      if (controlValue && typeof controlValue === "object" && "type" in controlValue && (controlValue.type === "handover.request" || controlValue.type === "handover.cancel")) {
        if (currentMcpChild()) handoverRequest?.(controlValue);
        return;
      }
      if (isLocalAgentNotice(controlValue)) {
        if (currentMcpChild()) agentNotice?.(controlValue);
        return;
      }
      if (controlValue && typeof controlValue === "object" && "type" in controlValue && controlValue.type === FAILED_CHECKS_MESSAGE) {
        failedChecks?.(controlValue);
        return;
      }
      if (controlValue && typeof controlValue === "object" && "type" in controlValue && controlValue.type === ENGINE_DEBUG_MESSAGE) {
        if ("text" in controlValue && typeof controlValue.text === "string") appendLogRecord({ origin: "engine", level: "debug", text: controlValue.text });
        return;
      }
      if (
        state.child === child &&
        state.instance !== null &&
        healthActivity.recordHeartbeat(controlValue, state.instance)
      ) {
        engineActivity?.(healthActivity.agents());
        return;
      }
      if (
        state.child === child &&
        (providerCredentialSync.acknowledge(child, controlValue) ||
          agentControlAvailabilitySync.acknowledge(child, controlValue))
      ) {
        return;
      }
      const vault = lifetime?.vault;
      if (vault && controlValue && typeof controlValue === "object" && "type" in controlValue &&
          controlValue.type === "engine.lifetimeVault" && "id" in controlValue && "digest" in controlValue) {
        writeMcpControl(JSON.stringify({ type: "host.lifetimeVault", id: controlValue.id,
          clean: !!vault.receipt && controlValue.digest === vault.receipt }) + "\n");
        return;
      }
      persistMcpVaultControl(controlValue, {
        current: currentMcpChild, write: writeMcpControl,
        persist: snapshot => {
          const value = JSON.stringify(snapshot);
          if (!vault) return setSecret(MCP_VAULT_ACCOUNT, value);
          const next = vaultDigest(snapshot);
          updateSecretValues([MCP_VAULT_ACCOUNT], current => {
            const raw = current[MCP_VAULT_ACCOUNT];
            const saved = raw === null ? {} : parseVaultBlob(raw);
            if (!saved || !vault.receipt || vaultDigest(saved) !== vault.receipt)
              throw new Error("Vault changed");
            return next === vault.receipt ? current : { [MCP_VAULT_ACCOUNT]: value };
          });
          vault.receipt = next;
        },
      });
    },
    false,
    MCP_CONTROL_MAX_BYTES,
  );

  if (isPackaged) {
    // Side-stream into a raw engine log for deep-dive parsing — useful
    // when the line-buffered forwarding above can't keep up with bursty
    // codex/claude streams or when inspecting binary blobs. Keep the SAME
    // channel identity as main.log (com.zeros / com.zeros.alpha); the old
    // hard-coded `Logs/Zeros` path mixed channels' output and sent
    // diagnostics to the wrong directory.
    const engineLogDir = path.join(
      os.homedir(),
      "Library",
      "Logs",
      appIdentity(),
    );
    const engineLogPath = path.join(engineLogDir, "engine.log");
    try {
      mkdirSync(engineLogDir, { recursive: true });
      // Match main.log's bounded footprint. Rotate before opening, retain one
      // prior generation for failures that crossed an app restart — and keep
      // rotating MID-SESSION: a respawn storm inside one long-running session
      // used to grow this file without bound because the size check only ran
      // here at open time.
      const MAX_ENGINE_LOG_BYTES = 8 * 1024 * 1024;
      const nodeFs = require("node:fs") as typeof import("node:fs");
      try {
        if (statSync(engineLogPath).size > MAX_ENGINE_LOG_BYTES) {
          renameSync(engineLogPath, `${engineLogPath}.1`);
        }
      } catch {
        /* no prior log (or a harmless rotate race) */
      }
      let logStream = nodeFs.createWriteStream(engineLogPath, { flags: "a" });
      const logSources = [child.stdout, child.stderr].filter(
        (source): source is NonNullable<typeof source> => source != null,
      );
      const backpressure = createSharedBackpressureGate(logSources);
      let writtenBytes = 0;
      try {
        writtenBytes = statSync(engineLogPath).size;
      } catch {
        /* fresh file */
      }
      // Byte-counting writer instead of a raw pipe so the size cap holds while
      // the stream is live. Volume is line-buffered engine chatter — the write
      // path is not a throughput concern, and a swallowed write on a rotate
      // race is acceptable for a diagnostic spool.
      const writeRotating = (chunk: string | Buffer) => {
        writtenBytes += Buffer.isBuffer(chunk)
          ? chunk.byteLength
          : Buffer.byteLength(chunk, "utf8");
        backpressure.write(logStream, chunk);
        if (writtenBytes > MAX_ENGINE_LOG_BYTES) {
          writtenBytes = 0;
          // Order matters: end() flushes to the OLD inode via its fd, so the
          // rename must happen before a new stream re-creates the path —
          // otherwise the fresh stream would open the same inode and follow
          // it into `.1`, defeating the rotation.
          logStream.end();
          try {
            renameSync(engineLogPath, `${engineLogPath}.1`);
          } catch {
            /* rotate race — keep appending to the same file */
          }
          logStream = nodeFs.createWriteStream(engineLogPath, { flags: "a" });
        }
      };
      child.stdout?.on("data", writeRotating);
      child.stderr?.on("data", writeRotating);
      // `close` follows stdout/stderr closure; `exit` can fire while buffered
      // pipe data is still arriving and would end the sink too early.
      child.once("close", () => {
        backpressure.dispose();
        try {
          logStream.end();
        } catch {
          /* already closed */
        }
      });
    } catch {
      /* unable to create log stream — main.log forwarding still works */
    }
  }

  // Seed GitHub credentials over the private parent→child pipe. Keeping this
  // out of the spawn environment prevents the engine's terminal and agent
  // subprocesses from inheriting a durable credential.
  void pushGithubCredentialToEngine();
  void pushProviderCredentialsToEngine().catch(() => {});
  void pushAgentControlAvailabilityToEngine().catch(() => {});

  // Seed the engine's OAuth token vault from the durable store (safeStorage) so
  // the MCP gateway restores its sign-ins without re-auth. Pushed on stdin
  // (buffered until the engine reads it), NOT env — an env blob would be inherited
  // by every agent subprocess the engine spawns.
  pushMcpVaultToEngine();

  child.once("exit", (code, signal) => {
    mcpControl.dispose();
    providerCredentialSync.closed(child);
    agentControlAvailabilitySync.closed(child);
    // Only clear the child reference if this is still the active one
    // (a newer spawn may have already replaced it). CRITICAL: do NOT
    // clear `state.port` OR `state.instance` here — the watchdog needs the
    // owned identity to stay set so its observed child exit triggers recovery.
    // Clearing either on exit would make the
    // watchdog treat a dead engine as "nothing to monitor" and skip respawn.
    if (state.child === child) {
      stoppedService(code);
      state.child = null;
      engineActivity?.(null);
    }
    console.log(`[Zeros] engine exited code=${code} signal=${signal ?? ""}`);
    // Report genuine engine crashes to the renderer for PostHog error
    // tracking. Filter out deliberate kills: app shutdown (shuttingDown)
    // and SIGTERM/SIGKILL (our own restart/teardown). Only a non-zero
    // exit code or a hard fault signal counts as a crash. Metadata only.
    const hardSignal =
      !!signal &&
      ["SIGSEGV", "SIGABRT", "SIGBUS", "SIGILL", "SIGFPE"].includes(signal);
    if (
      (!lifetimeLaunch || state.spawnGeneration === generation) && !state.shuttingDown && !dataProblem &&
      ((typeof code === "number" && code !== 0) || hardSignal)
    ) {
      emitEvent("engine-crash", { code: code ?? null, signal: signal ?? null });
    }
  });

  const startupBeganAt = Date.now();
  while (true) {
    if (launchFailed) {
      if (state.child === child) state.child = null;
      throw new Error("Could not launch the Local engine");
    }
    const waitDecision = engineStartupWaitDecision({
      elapsedMs: Date.now() - startupBeganAt,
      ...(store && service && { timeoutMs: switching && !request.target ? 30_000 : 75_000 }),
      childExited: child.exitCode !== null || child.signalCode !== null,
    });
    if (waitDecision === "child-exited") {
      // The earlier service refused this window and was ended instead. Its profile is free now.
      if (recover && child.exitCode === 0)
        return doSpawnEngine(projectRoot, prerequisite, rangeBasePort, requestedPort, portSpan);
      throw new Error(
        `engine child exited before binding ` +
          `(code=${child.exitCode ?? "none"}, signal=${child.signalCode ?? "none"})`,
      );
    }
    if (waitDecision === "timed-out") {
      // A child that binds just after its supervisor gives up must not race the
      // next generation for the manifest or a channel-owned port.
      await killCurrentChild();
      throw new Error(
        `engine did not bind within ${ENGINE_STARTUP_TIMEOUT_MS / 60_000} minutes`,
      );
    }
    let manifest: ReturnType<typeof parseOwnedEngineManifest> = attachedManifest;
    if (!service) try {
      const raw = readFileSync(manifestFile, "utf-8");
      manifest = parseOwnedEngineManifest(
        JSON.parse(raw) as unknown,
        child.pid,
      );
    } catch {
      /* port file not written yet; keep polling */
    }
    // Two app instances serving the same repo (dogfooding: a second dev build
    // pointed at the same project) share this manifest path — same data dir,
    // same repoKey — and their engines race to write it, last writer wins.
    // Adopting the port blindly can point THIS app at the OTHER instance's
    // engine, whose /ws token differs → the socket upgrade is rejected and
    // every request dies as "Request timeout: WORKSPACE_REQUEST". Only accept
    // a manifest written by the child we just spawned.
    if (manifest && state.localToken) {
      const rangeEnd = requestedPort + portSpan - 1;
      // Reopening Local reserves a fresh port block. Only the authenticated
      // owner can provide an existing port on the private control pipe.
      const port = service ? manifest.port : selectEnginePort(manifest.port, requestedPort, portSpan);
      if (port === null) {
        console.error(
          `[Zeros] engine child ${child.pid ?? "unknown"} published out-of-range port ` +
            `${manifest.port}; expected ${requestedPort}-${rangeEnd}`,
        );
        await killCurrentChild();
        throw new EngineHealthUnreachableError(manifest.port);
      }
      launchTimeline.mark("engine-ready");
      const reachable = await confirmSpawnReachable(
        port,
        state.spawnGeneration,
        manifest.instance,
      );
      if (!reachable || !currentMcpChild() || !state.localToken) {
        await killCurrentChild();
        throw new EngineHealthUnreachableError(manifest.port);
      }
      // Publish port + identity atomically only after the independent host
      // proved this exact child can answer. ensureEngineRunning/currentPort
      // can never expose a manifest-only listener to the renderer.
      verifiedBoot = attachedBoot;
      if (attachedBoot) request.failedStarts = 0;
      state.instance = manifest.instance;
      state.port = port;
      if (dataProblem) emitEvent("data-problem", dataProblem = null);
      console.log(
        `[Zeros] engine ready and externally verified on port ${manifest.port}`,
      );
      launchTimeline.mark("verified");
      if (!service && stored?.revoked) {
        // A verified sidecar holds the real lease. The old boot is gone.
        stored = store!.commit({ independent: false, root: projectRoot });
        startEngineCodeWatcher();
      }
      if (recover && !switching) void changeLocalLifetime().catch(() => {});
      return port;
    }
    await new Promise<void>((r) => setTimeout(r, 100));
  }
}

/** Idempotent engine shutdown. Flips the shutting-down flag so the
 *  watchdog stops respawning. Called from app.on("before-quit"). */
export function shutdown(): void {
  state.shuttingDown = true;
  if (retry) clearTimeout(retry);
  mcpControlClient?.dispose(); mcpControlClient = null;
  if (state.watchdogTimer) {
    clearInterval(state.watchdogTimer);
    state.watchdogTimer = null;
  }
  const child = state.child;
  if (child && !child.killed) {
    // For an independent profile the group contains only the attachment.
    // The owner has its own session and outlives this desktop.
    signalEngineTree(child, child.pid, "SIGTERM");
    console.log(independentEngine ? "[Zeros] engine detached" : "[Zeros] engine stopped");
  }
  state.child = null;
  state.port = null;
  state.instance = null;
  state.localToken = null;
  state.healthActivity = null;
  engineActivity?.(null);
  state.root = null;
}

/** Stops the engine that would otherwise outlive this app, or undefined when it ends with the app. */
export function profileOwnerStop(): (() => Promise<void>) | undefined {
  return independentEngine ? () => stopProfileOwner() : undefined;
}

function stopProfileOwner(boot?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const root = state.root ?? defaultProjectRoot();
    const { cmd, args } = resolveEngineSpawn();
    // The attachment stays open: the engine confirms its last encrypted saves through it.
    execFile(cmd, [...args, "engine", "stop", "--root", root, ...(boot ? ["--owner-boot", boot] : [])], { cwd: root, timeout: 30_000, env: stripWorkOSApiKeys({ ...process.env }) },
      error => error ? reject(new Error("The engine did not confirm that it stopped.")) : resolve());
  });
}

export function currentLocalToken(): string {
  if (!state.localToken) {
    throw new Error("engine launch authority is not ready");
  }
  return state.localToken;
}

/** Courier the selected GitHub credential to the running engine over stdin —
 *  a trusted parent→child channel the renderer can't observe. Call after any
 *  connect / disconnect / method change. Refresh tokens stay in main. */
export async function pushGithubCredentialToEngine(): Promise<void> {
  const child = state.child;
  if (!child || child.killed || !child.stdin || !child.stdin.writable) return;
  let credential: Awaited<
    ReturnType<typeof githubCredentialStore.getSelectedCredential>
  > = null;
  let selectedMethod = "gh-cli";
  try {
    selectedMethod = await githubCredentialStore.getSelectedMethod();
    credential = withoutRejectedGithubApp(await githubCredentialStore.getSelectedCredential());
  } catch {
    credential = null;
  }
  const user = tryGetSessionUserForMain();
  // A null owner admits unscoped credentials, so an unknown owner must withhold them too.
  const engineCredential = user === undefined ? null : githubCredentialForEngine(credential, user?.accountId ?? null);
  let agentCredentials: AgentGitCredentials = "zeros";
  try {
    agentCredentials = agentGitCredentials.current();
    // The one-time migration probes for an own login; agents stay on the
    // Zeros method until it records a choice, then this push repeats.
    agentGitCredentials.migrate()?.then(() => pushGithubCredentialToEngine()).catch(() => {});
  } catch {
    agentCredentials = "zeros";
  }
  try {
    child.stdin.write(
      `${JSON.stringify({
        type: "host.githubCredential",
        method: selectedMethod,
        credential: engineCredential,
        agentCredentials,
      })}\n`,
    );
  } catch {
    /* engine exiting — the next spawn re-seeds over stdin */
  }
}

/** Private, synchronous projection. Reading and writing in one main turn
 * prevents a late asynchronous read from restoring a disconnected account. */
const providerCredentialSync = new ProviderCredentialSync();
export async function pushProviderCredentialsToEngine(): Promise<void> {
  const child = state.child;
  if (!child || child.killed || !child.stdin?.writable) {
    emitEvent("provider-auth-changed", {});
    return;
  }
  let credentials;
  try {
    credentials = readProviderCredentialsForEngine();
  } catch {
    credentials = {
      claude: null,
      codex: null,
      cursor: null,
      cursorSubscription: null,
      accountProfiles: {
        claude: { id: "00000000-0000-4000-8000-000000000000", state: "disconnected" as const },
        codex: { id: "00000000-0000-4000-8000-000000000000", state: "disconnected" as const },
        cursor: { id: "00000000-0000-4000-8000-000000000000", state: "disconnected" as const },
      },
    };
  }
  await providerCredentialSync.send(child, (requestId) => {
    if (state.child !== child || !child.stdin?.writable || child.killed)
      throw new Error("Engine changed");
    child.stdin.write(`${JSON.stringify({ type: "host.providerCredentials", requestId, credentials })}\n`);
  });
  emitEvent("provider-auth-changed", {});
}

/** Hand the engine main's agent control rollout, which it applies when it
 * admits and routes control tools. Resolves once that engine confirms, so a
 * capability refresh that follows boots the agent with it. */
const agentControlAvailabilitySync = new EngineAppliedSync(
  "engine.agentControlAvailabilityApplied",
  "The engine did not confirm the agent control change.",
);
export async function pushAgentControlAvailabilityToEngine(): Promise<void> {
  const child = state.child;
  if (!child || child.killed || !child.stdin?.writable) return;
  const availability = agentControlAvailability();
  await agentControlAvailabilitySync.send(child, (requestId) => {
    if (state.child !== child || !child.stdin?.writable || child.killed)
      throw new Error("Engine changed");
    child.stdin.write(
      `${JSON.stringify({ type: "host.agentControlAvailability", requestId, availability })}\n`,
    );
  });
}

function vaultDigest(snapshot: object) {
  return createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
}

/** Seed the engine's MCP OAuth token vault from the durable store (safeStorage)
 *  over stdin — the engine mints/refreshes these tokens but can't persist them
 *  itself, so the host restores them on (re)spawn. Stdin (not env) keeps the token
 *  blob out of agent subprocess environments; the engine→host persist direction
 *  rides the control fd (see spawnEngine). Nothing stored seeds an empty vault;
 *  no-op if the engine isn't running or a stored vault is unreadable. */
export function pushMcpVaultToEngine(): void {
  const child = state.child;
  if (!child || child.killed || !child.stdin || !child.stdin.writable) return;
  const vault = control?.child === child ? control.vault : undefined;
  let snapshot: ReturnType<typeof parseVaultBlob> = null;
  try {
    if (vault) {
      const raw = readSecretValues([MCP_VAULT_ACCOUNT])[MCP_VAULT_ACCOUNT];
      snapshot = raw === null ? {} : parseVaultBlob(raw);
    } else snapshot = vaultSeedFromStore(hasSecret(MCP_VAULT_ACCOUNT), getSecret(MCP_VAULT_ACCOUNT));
  } catch {
    return; // keychain unavailable — engine starts empty, user re-authenticates
  }
  if (!snapshot) return;
  try {
    child.stdin.write(vaultSeedLine(snapshot));
    if (vault) vault.receipt = vaultDigest(snapshot);
  } catch {
    /* engine exiting — the next spawn re-seeds */
  }
}

export function currentPort(): number | null {
  return state.port;
}

/** The running engine's own word on its agents at work; null when no engine runs or it has said nothing yet. */
export function engineAgents(): EngineAgents | null {
  const child = state.child;
  if (!child || child.exitCode !== null || child.signalCode !== null) return null;
  return state.healthActivity?.agents() ?? null;
}

export function currentRoot(): string | null {
  return state.root;
}

let stopWatcher: (() => void) | undefined;

/** Source changes request replacement directly instead of waiting for health
 * failure detection. Debounce, cooldown and path filtering coalesce editor and
 * checkout bursts; packaged builds never watch source. */
export function startEngineCodeWatcher(): void {
  if (IS_PACKAGED || independentEngine || stored?.revoked || stopWatcher) return;
  // Escape hatch for "develop in one place, TEST in another" setups
  // (e.g. a file-sync tool mirroring an active worktree's edits into the
  // checkout you're running): set ZEROS_NO_ENGINE_HMR=1 to disable
  // engine hot-reload entirely, so incoming source changes never respawn
  // the engine mid-turn (which silently drops the live stream — the
  // renderer disconnects and only sees the persisted result on reopen). The
  // crash watchdog still runs, so a genuinely dead engine still recovers;
  // you just pick up code changes on the next manual restart instead.
  if (process.env.ZEROS_NO_ENGINE_HMR === "1") {
    console.log(
      "[Zeros] engine HMR watcher disabled (ZEROS_NO_ENGINE_HMR=1) — " +
        "source changes will NOT respawn the engine; restart manually to apply.",
    );
    return;
  }
  const repoRoot = path.resolve(__dirname, "..");
  const cliSrc = path.join(repoRoot, "apps", "desktop", "src", "cli.ts");
  const engineDir = path.join(repoRoot, "apps", "desktop", "src", "engine");

  // `recursive: true` is supported on macOS + Windows (not Linux, but
  // we're macOS-only). Gives us events for every nested file in
  // apps/desktop/src/engine/** with a single watcher.
  let watchers: Array<import("node:fs").FSWatcher> = [];

  // Single-flight guard. Bursts of file events are coalesced by the
  // 250ms debounce below, but a slow respawn could still overlap with
  // a follow-up change (e.g. user keeps editing while bun is starting
  // the new engine). Without this guard the second triggerRespawn
  // call would race spawnEngine's killCurrentChild, leak an orphan,
  // and reaped-orphans flooded the log.
  let respawning = false;

  // Timestamp (ms) of the last successful respawn completion. Used by
  // the cooldown guard so burst-driven follow-up writes (tsup writing
  // dist-engine after we already respawned, secondary saves from an
  // editor's "auto-format + save" chain) don't queue ANOTHER respawn.
  let lastRespawnFinishedAt = 0;
  const POST_RESPAWN_COOLDOWN_MS = 2000;

  // Circuit-breaker — the hard ceiling the 15,311-respawn storm never had. The
  // debounce/cooldown/burst guards throttle bursts but cap NOTHING over time: a
  // steady ~2s phantom cadence slips every one of them and respawns forever. If
  // we complete more than RESPAWN_CAP respawns within RESPAWN_WINDOW_MS we TRIP:
  // close the watchers, stop respawning until the app restarts, log once, and
  // tell the renderer. Worst case is now RESPAWN_CAP respawns, not thousands.
  // Paired with the content-hash guard above this should only fire in a
  // genuinely pathological environment.
  const RESPAWN_CAP = 12;
  const RESPAWN_WINDOW_MS = 5 * 60_000;
  let respawnHistory: number[] = [];
  let hmrTripped = false;

  // HMR-safe hot reload: defer respawning while the engine is mid-turn so a
  // save doesn't kill the in-flight agent response (the "Agent is responding…
  // forever / no reply" symptom). The engine writes an app-data `busy` marker
  // (heartbeated every 10s, see ZerosEngine.enterPrompt) while any
  // AGENT_PROMPT is active; we re-check on a short poll until it clears, and
  // a stale marker from a crashed engine expires. A healthy long turn never
  // loses its process merely because a source update has waited five minutes.
  const BUSY_POLL_MS = 1500;
  let respawnDeferredSince = 0;
  let deferredRespawn: ReturnType<typeof setTimeout> | null = null;

  // Burst detection: when >= BURST_THRESHOLD events arrive within
  // BURST_WINDOW_MS we treat the run as a "checkout-class" burst
  // and extend the debounce so we coalesce the entire operation
  // into a single respawn instead of chaining several.
  const BURST_WINDOW_MS = 800;
  const BURST_THRESHOLD = 4;
  const DEBOUNCE_NORMAL_MS = 500;
  const DEBOUNCE_BURST_MS = 1500;
  let recentEventTimestamps: number[] = [];

  const isBurst = (): boolean => {
    const now = Date.now();
    recentEventTimestamps = recentEventTimestamps.filter(
      (t) => now - t < BURST_WINDOW_MS,
    );
    return recentEventTimestamps.length >= BURST_THRESHOLD;
  };

  // Filter for events we never care about even when chokidar/fs.watch
  // surfaces them. Atomic-save backup files (.swp, ~), Finder
  // metadata, and anything inside generated dirs nested under src/.
  const shouldIgnoreEventPath = (filename: string | null): boolean => {
    if (!filename) return false;
    const base = filename.includes("/")
      ? filename.slice(filename.lastIndexOf("/") + 1)
      : filename;
    // Editor atomic-save / swap / lock detritus + OS metadata. We do NOT
    // blanket-ignore every dotfile (the old `startsWith(".")` was too
    // blunt) — a future engine dotfile config (e.g. a `.zerosrc` or
    // `.env` under apps/desktop/src/engine) must still trigger a respawn.
    if (base === ".DS_Store") return true;
    if (base.endsWith("~")) return true; // backup files
    if (/\.sw[a-p]$/.test(base)) return true; // vim swap (.swp/.swo/.swn…)
    if (base.endsWith(".tmp")) return true; // generic atomic-save temp
    if (base.startsWith(".#")) return true; // emacs lock symlink
    // tsup --watch sometimes writes a stamp next to its config
    // resolution; that's harmless.
    if (filename.includes("__generated__")) return true;
    return false;
  };

  const triggerRespawn = async () => {
    if (stopWatcher !== dispose || replacing() || respawning) return;
    if (hmrTripped) return; // breaker open — HMR auto-disabled until restart
    const root = state.root;
    if (!root) return;
    if (state.shuttingDown) return;

    // Post-respawn cooldown — silently drop the trigger if we
    // respawned very recently. The fired event is almost always a
    // late echo of the previous batch (tsup completing its write,
    // node-fs delivering a buffered macOS FSEvent). Letting it
    // through would respawn the still-warm new engine for nothing.
    const sinceLast = Date.now() - lastRespawnFinishedAt;
    if (lastRespawnFinishedAt > 0 && sinceLast < POST_RESPAWN_COOLDOWN_MS) {
      return;
    }

    // Defer while an agent turn is in flight, so a save
    // mid-turn doesn't SIGTERM the engine out from under the running
    // response. Re-check the heartbeat until that turn is idle or has crashed.
    if (engineTurnIsActive(root)) {
      if (respawnDeferredSince === 0) {
        respawnDeferredSince = Date.now();
        console.log(
          "[Zeros] engine source changed — deferring respawn until the active agent turn finishes",
        );
      }
      if (deferredRespawn) clearTimeout(deferredRespawn);
      deferredRespawn = setTimeout(() => {
        deferredRespawn = null;
        void triggerRespawn().catch((error: unknown) => {
          console.warn(
            `[Zeros] deferred engine respawn failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      }, BUSY_POLL_MS);
      return;
    }
    respawnDeferredSince = 0;

    respawning = true;
    try {
      console.log("[Zeros] engine source changed — respawning");
      const newPort = await spawnEngine(root);
      if (stopWatcher !== dispose || state.shuttingDown || state.port !== newPort) return;
      console.log(`[Zeros] engine respawned on port ${newPort} (HMR)`);
      // Notify the renderer so ws-client.ts drops its cached port,
      // re-resolves via native IPC, and reconnects. Without this the
      // browser would still be pointed at the previous engine's
      // socket (now closed) and stay on "Engine connecting…" until
      // a manual reload.
      emitEvent("engine-restarted", newPort);
      // Belt-and-suspenders: same cleanup the watchdog runs after
      // its own respawns. Catches the rare case where bun forked a
      // grandchild that's still holding a port in this channel's
      // engine range.
      // range. Skips the freshly-spawned engine's own PID.
      await reapOrphanEngines(state.child?.pid);
    } catch (err) {
      console.error(
        `[Zeros] engine respawn failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    } finally {
      respawning = false;
      lastRespawnFinishedAt = Date.now();
      // Circuit-breaker bookkeeping: record this respawn, prune the window, and
      // trip if the cap is exceeded so a pathological churn source can't respawn
      // without bound.
      respawnHistory.push(lastRespawnFinishedAt);
      respawnHistory = respawnHistory.filter(
        (t) => lastRespawnFinishedAt - t < RESPAWN_WINDOW_MS,
      );
      if (respawnHistory.length > RESPAWN_CAP && !hmrTripped) {
        hmrTripped = true;
        console.warn(
          `[Zeros] engine HMR auto-disabled: ${respawnHistory.length} respawns in ` +
            `${Math.round(RESPAWN_WINDOW_MS / 60_000)}min exceeds the cap (${RESPAWN_CAP}). ` +
            `Source changes will NOT respawn the engine until you restart the app — ` +
            `this is almost always FSEvents / remote-sync churn, not your edits. ` +
            `Set ZEROS_NO_ENGINE_HMR=1 to disable HMR permanently for this instance.`,
        );
        for (const w of watchers) {
          try {
            w.close();
          } catch {
            /* best-effort */
          }
        }
        watchers = [];
        emitEvent("engine-hmr-disabled", {
          respawns: respawnHistory.length,
          windowMs: RESPAWN_WINDOW_MS,
        });
      }
    }
  };

  try {
    const { watch } = require("node:fs") as typeof import("node:fs");
    // Coalesce bursts of events (editors save in multiple writes,
    // tsup --watch writes dist-engine in a few stages, git checkout
    // dropping 30+ files, etc.).
    let scheduled: NodeJS.Timeout | null = null;

    // FSEvents and file-sync tools can report metadata-only or byte-identical
    // writes. Compare content after the stat fast path; unreadable paths count as
    // changes so deletes and renames still trigger recovery.
    interface FileSig {
      mtimeMs: number;
      size: number;
      hash: string;
    }
    const fileSig = new Map<string, FileSig>();
    // Only source files can drive an engine rebuild; anything else (binaries,
    // huge blobs) is given an empty hash so it degrades to the old mtime/size
    // verdict without slurping a large file into memory on every event.
    const HASHABLE = /\.(ts|tsx|cts|mts|cjs|mjs|js|json)$/;
    const MAX_HASH_BYTES = 4 * 1024 * 1024;
    const sigOf = (abs: string): FileSig | null => {
      // Open ONCE and derive both the stat and the content hash from the same
      // file descriptor. Doing path-based statSync(abs) then readFileSync(abs)
      // is a TOCTOU race: the path could be re-pointed (rename / swapped
      // symlink) between the check and the read, so the mtime/size and the
      // hashed bytes would describe different inodes. The fd pins the exact
      // inode we stat'd for the read too.
      let fd: number | null = null;
      try {
        fd = openSync(abs, "r");
        const st = fstatSync(fd);
        if (!HASHABLE.test(abs) || st.size > MAX_HASH_BYTES) {
          return { mtimeMs: st.mtimeMs, size: st.size, hash: "" };
        }
        const hash = createHash("sha1").update(readFileSync(fd)).digest("hex");
        return { mtimeMs: st.mtimeMs, size: st.size, hash };
      } catch {
        return null;
      } finally {
        // readFileSync(fd) does NOT close the descriptor — do it ourselves.
        if (fd !== null) closeSync(fd);
      }
    };
    const isRealChange = (abs: string): boolean => {
      const sig = sigOf(abs);
      if (sig === null) {
        fileSig.delete(abs);
        return true; // deleted / renamed / unreadable → real change (fail-open)
      }
      const prev = fileSig.get(abs);
      fileSig.set(abs, sig);
      if (!prev) return true; // first sight → real
      // Fast path: mtime+size unchanged → no content change, no respawn.
      if (prev.mtimeMs === sig.mtimeMs && prev.size === sig.size) return false;
      // mtime/size moved: respawn only if the CONTENT hash actually differs.
      // An empty hash (unhashable file) has no content to compare, so fall back
      // to the mtime/size verdict — which already differs here → treat as real.
      if (sig.hash === "" || prev.hash === "") return true;
      return prev.hash !== sig.hash;
    };
    // Seed the entry file's baseline so its first (usually phantom) event
    // compares against the real on-disk state instead of respawning once.
    const cliSig = sigOf(cliSrc);
    if (cliSig !== null) fileSig.set(cliSrc, cliSig);

    const onEvent = (base: string, filename: string | Buffer | null) => {
      const name =
        typeof filename === "string"
          ? filename
          : filename instanceof Buffer
            ? filename.toString("utf-8")
            : null;
      if (shouldIgnoreEventPath(name)) return;
      // Pin the concrete file the event is about: the cli.ts watcher always
      // means cliSrc; the recursive engineDir watcher carries a relative name.
      const abs =
        base === cliSrc ? cliSrc : name ? path.join(engineDir, name) : null;
      // Drop metadata-only (phantom) events AND unverifiable ones. Previously a
      // null `abs` (macOS omits the filename for some recursive FSEvents — and
      // Spotlight/remote-sync bulk touches are exactly those) short-circuited
      // the guard and fell straight through to a respawn. Since a genuine edit
      // almost always ALSO arrives as a named event on the same file (tsup and
      // every editor deliver a concrete relative name), dropping the unnamed
      // ones closes a direct phantom→respawn path without losing real reloads.
      if (!abs || !isRealChange(abs)) return;
      recentEventTimestamps.push(Date.now());
      const wait = isBurst() ? DEBOUNCE_BURST_MS : DEBOUNCE_NORMAL_MS;
      if (scheduled) clearTimeout(scheduled);
      scheduled = setTimeout(() => {
        void triggerRespawn().catch((error: unknown) => {
          console.warn(
            `[Zeros] debounced engine respawn failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      }, wait);
    };
    if (existsSync(cliSrc)) {
      watchers.push(watch(cliSrc, (_e, fn) => onEvent(cliSrc, fn)));
    }
    if (existsSync(engineDir)) {
      watchers.push(
        watch(engineDir, { recursive: true }, (_e, fn) =>
          onEvent(engineDir, fn),
        ),
      );
    }
  } catch (err) {
    console.warn(
      `[Zeros] engine source watcher setup failed: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }

  function dispose() {
    if (stopWatcher !== dispose) return;
    stopWatcher = undefined;
    app.off("before-quit", dispose);
    if (deferredRespawn) clearTimeout(deferredRespawn);
    for (const w of watchers) {
      try {
        w.close();
      } catch {
        /* best-effort */
      }
    }
    watchers = [];
  }
  stopWatcher = dispose;
  app.on("before-quit", dispose);
}

/** Monitor exact-child HTTP health and private work activity every 3 s.
 * Suspected stalls need confirmation; child exits recover promptly. */
export function startWatchdog(): void {
  if (state.watchdogTimer) return;
  const current = () =>
    replacing() || state.shuttingDown ||
    state.port === null ||
    state.instance === null ||
    !state.root
      ? null
      : {
          root: state.root,
          port: state.port,
          instance: state.instance,
          generation: state.spawnGeneration,
        };
  const tick = createEngineWatchdogTick({
    current,
    observe: (target) => {
      if (!sameEngineTarget(target, current())) return null;
      const child = state.child;
      return {
        childExited:
          !child || child.exitCode !== null || child.signalCode !== null,
        ...(state.healthActivity?.snapshot() ?? {
          lastOutputAt: null,
          lastHeartbeatAt: null,
          activeWork: false,
        }),
      };
    },
    probe: (port, instance, timeoutMs) =>
      ownedEngineResponsive(state.child, port, instance, timeoutMs),
    log: (message) => console.error(`[Zeros] ${message}`),
    describeListeners: async () =>
      `${currentEnginePortRange()}:\n${await describeRangeListeners()}`,
    restart: async (target, shouldRestart) => {
      // Serialize with ALL other spawn drivers, and recheck ownership when this
      // request actually reaches the front of the queue. An older health result
      // must never kill the replacement that got there first.
      const newPort = await enqueueEngineSpawn(async () => {
        if (!sameEngineTarget(target, current()) || !shouldRestart()) return null;
        try {
          return await spawnEngineWithRecovery(
            target.root,
            engineSpawnBarrier,
            shouldRestart,
          );
        } catch (error) {
          if (error instanceof EngineReplacementCancelledError) return null;
          if (store) retryLocalLaunch(target.root);
          throw error;
        }
      });
      if (newPort === null || state.shuttingDown) return null;
      const replacement = current();
      console.log(`[Zeros] watchdog respawned engine on port ${newPort}`);
      emitEvent("engine-restarted", newPort);
      await reapOrphanEngines(state.child?.pid);
      return replacement;
    },
  });
  state.watchdogTimer = setInterval(() => {
    void tick().catch((error: unknown) => {
      console.error(
        `[Zeros] watchdog timer failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }, ENGINE_WATCHDOG_INTERVAL_MS);
}

// Finder may launch with cwd=/; watching a system or home directory can exhaust
// file descriptors. Use an empty sentinel until a plausible project is opened.

const SENTINEL_DIR_NAME = "default-project";

function sentinelRoot(): string {
  // Dev-aware dot-dir so a dev run's sentinel lands in ~/.zeros-dev, not the
  // production ~/.zeros (zerosStateRoot honors HOME via os.homedir()).
  const dir = path.join(zerosStateRoot(), SENTINEL_DIR_NAME);
  try {
    if (!existsSync(dir)) {
      require("node:fs").mkdirSync(dir, { recursive: true });
    }
  } catch {
    /* falls back to the unwritable path — spawn surfaces the error */
  }
  return dir;
}

/** A directory is a "plausible project" when it has a .git, a
 *  package.json, or an existing .zeros subdir. Anything else is
 *  treated as "not a project" and redirected to the sentinel. */
export function isPlausibleProject(dir: string): boolean {
  if (!existsSync(dir)) return false;
  try {
    if (!statSync(dir).isDirectory()) return false;
  } catch {
    return false;
  }
  return (
    existsSync(path.join(dir, ".git")) ||
    existsSync(path.join(dir, "package.json")) ||
    existsSync(path.join(dir, ".zeros")) ||
    existsSync(path.join(dir, "pyproject.toml")) ||
    existsSync(path.join(dir, "Cargo.toml")) ||
    existsSync(path.join(dir, "go.mod"))
  );
}

/** Bail-out directories we KNOW aren't projects even if they happen
 *  to contain a git/package.json accidentally. $HOME, /, system dirs. */
export function isSystemDir(dir: string): boolean {
  if (!dir) return true;
  const home = process.env.HOME;
  if (home && path.resolve(dir) === path.resolve(home)) return true;
  // Any of the Unix system root dirs (/tmp, /private/tmp, /var, /etc,
  // /usr, /bin, /Applications, /Library, etc.) or the filesystem
  // root itself. Match by leading segment rather than a hardcoded
  // list so new macOS volumes don't slip through.
  if (
    /^\/(?:private\/)?(?:tmp|var|etc|usr|bin|sbin|opt|System|Library|Volumes|Applications|Network|cores|dev)(?:\/|$)/.test(
      dir,
    )
  ) {
    return true;
  }
  return dir === "/" || dir.includes(".app/Contents/");
}

export function defaultProjectRoot(): string {
  // The CLI binds this exact trusted checkout even on an external volume.
  // A Finder launch with an untrusted cwd still uses the normal sentinel.
  if (installedProfile) return sentinelRoot();
  if (forcedIndependent) return path.resolve(__dirname, "..");
  const cwd = process.cwd();

  // Legacy dev-tree tolerance (harmless to keep).
  if (path.basename(cwd) === "src-tauri") {
    return path.dirname(cwd);
  }

  // Is the CWD actually a user project we can safely index?
  if (!isSystemDir(cwd) && isPlausibleProject(cwd)) {
    return cwd;
  }

  // Otherwise: sentinel. The user picks a real project next.
  return sentinelRoot();
}

/** Validate a path exists and is a directory before we spawn into it.
 *  Used by open_project_folder_path / open_cloned_project so the UI
 *  gets a clear error for stale recent-projects entries. */
export function assertIsDirectory(p: string): void {
  if (!existsSync(p)) {
    throw new Error(`folder does not exist: ${p}`);
  }
  if (!statSync(p).isDirectory()) {
    throw new Error(`not a directory: ${p}`);
  }
}
