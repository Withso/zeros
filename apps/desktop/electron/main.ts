import { assertInstalledDevProfile, installedDevProfile } from "../shared/installed-dev-profile";
import { isGithubCredentialAccount } from "./github-credential-store";
import { runQuitSteps } from "./quit-barrier";
import {
  IS_DEV,
  IS_PACKAGED,
  IS_LOCAL_DEVELOPMENT,
  LOCAL_DEVELOPMENT_BUILD_ERROR,
} from "./runtime-mode";
import { performance } from "node:perf_hooks";

// Shared outputs belong to one launcher mode. Fail before main initializes
// identity, data directories, secrets, auth or the engine. Imported modules
// must remain free of initialization side effects: ES imports evaluate first.
if (LOCAL_DEVELOPMENT_BUILD_ERROR) {
  console.error(LOCAL_DEVELOPMENT_BUILD_ERROR);
  process.exit(1);
}

import { SignInNotices } from "./sign-in-notice";
import { hydrateShellPath } from "./shell-path";
import { pathToFileURL } from "node:url";
import { appDocumentPolicy, installAppDocumentPermissions } from "./app-document-security";
import { onWindowClosed } from "./window-closed";
import { runWindowCommand } from "./window-command";
import { rendererProcessOwners } from "./renderer-process-owners";
import { closePastPageQuestions, keepSimpleGraphics, logChildProcessGone, logMainWindowLifecycle, type MainWindowOrigin } from "./main-window-lifecycle";
import { recoverMainWindow, reviveMainWindow } from "./main-window-recovery";
import { createStoppedPage } from "./main-window-stopped-page";
import { registerDesignCaptureSheetPrivileges, startElectronDesignCapture } from "./design-capture";
import { DESIGN_CAPTURE_RENDERER } from "./design-capture-batch";
import { createDesignRecorder, designRecorderEnabled, designRecorderIdentity } from "./design-recorder";
import { onEngineActivity, onFailedChecks, onLocalAgentNotice, setDesignCaptureEnvironment } from "./sidecar";
import type { DesignCaptureService } from "../src/engine/design/capture-service";

import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  nativeImage,
  nativeTheme,
  Notification,
  powerMonitor,
  screen,
  shell,
  systemPreferences,
  WebContentsView,
  type IpcMainInvokeEvent,
} from "electron";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeExternalHttpUrl } from "@zeros/protocol/external-url";
import { isAgentControlConfirmationDecision } from "@zeros/protocol/agent-control";
import { readAgentControlAvailability } from "@zeros/protocol/agent-control-rollout";
import {
  isBrowserConfirmationDecision,
  isBrowserProductId,
  normalizeBrowserAppearance,
  type BrowserJsonValue,
} from "@zeros/protocol/browser-tools";
import {
  readComputerUsePreferences,
  type ComputerUsePreferences,
} from "@zeros/protocol/computer-use-tools";
import { registerIpcHandlers } from "./ipc/router";
import { installKeepAwake } from "./keep-awake-runtime";
import { installQuitConfirm } from "./quit-confirm-runtime";
import { holdQuitForConfirm, quitUnderway, skipQuitConfirm } from "./quit-confirm";
import { installLocalCommands } from "./local-commands/install";
import { installDirectTerminals } from "./cloud-terminal/install";
import { installDirectReads } from "./cloud-reads/install";
import { installNotifyUser } from "./notify-user/install";
import { installWorkspaceSync } from "./workspace-sync/install";
import { registerIframeSessionCommands } from "./ipc/iframe-session";
import { attachIframePageAsks } from "./ipc/iframe-page-asks";
import { attachIframeFrameAsks } from "./ipc/iframe-frame-asks";
import { registerTabDownloadCommands } from "./ipc/tab-downloads";
import { openLinkElsewhere, registerIframePickerCommands } from "./ipc/iframe-picker";
import { registerBrowserFrameDevToolsCommand } from "./browser-frame-devtools";
import { registerBrowserPreviewWindowCommands } from "./browser-preview-window";
import { cameFromHere } from "./elsewhere-frames";
import { installIframeHeaderStripping } from "./iframe-headers";
import { installLocalClones } from "./ipc/commands/local-clones";
import { registerAllCommands } from "./ipc/commands";
import { showLogs } from "./ipc/commands/logs";
import { stopAntigravitySignIn } from "./ipc/commands/antigravity";
import { stopProviderSubscriptions } from "./ipc/commands/provider-subscription";
import { stopCloudProviderAuth } from "./ipc/commands/cloud-provider-auth";
import { startMemorySeriesLogging, startProcessMetricsLogging } from "./ipc/commands/process-metrics";
import {
  readPersistedAppearanceMode,
  readPersistedWindowBackground,
} from "./ipc/commands/window";
import {
  attachWindowStatePersistence,
  boundsVisibleOnAnyDisplay,
  MAIN_WINDOW_MIN_HEIGHT,
  MAIN_WINDOW_MIN_WIDTH,
  readPersistedWindowState,
} from "./window-state";
import {
  getMainWindow,
  setMainWindow,
  setLocalNavigationWindowOpener,
  tellWindow,
  emitEvent,
  whenRendererReady,
} from "./ipc/events";
import { setCommand } from "./ipc/router";
import { prepareAttachmentsForQuit } from "./ipc/attachment-source";
import {
  defaultProjectRoot,
  currentRoot,
  engineAgents,
  profileOwnerStop,
  shutdown as shutdownSidecar,
  setEngineSpawnBarrier,
  setAgentControlServiceEnvironment,
  setBrowserServiceEnvironment,
  spawnEngine,
  startEngineCodeWatcher,
  startWatchdog,
  pushGithubCredentialToEngine,
  resolveClaudeCliPaths,
  resolveCodexCliPaths,
  resolveCursorSdkVersion,
} from "./sidecar";
import { agentRuntimeCredits } from "./agent-runtime-versions";
import { seedCloudWorkspaceDesktopCapabilityEnvironment } from "../src/engine/cloud-workspace-capability";
import { installAppMenu, setAppMenuSignedIn } from "./menu";
import { appendLogRecord, flushLogStore, initLogStore } from "./log-store";
import { setupContextMenu } from "./context-menu";
import { installMediaSaveNotices } from "./media-saves";
import { installDevToolsGuard } from "./devtools";
import { installDevMainRestartCheck } from "./dev-main-restart";
import { setupDeepLink } from "./deep-link";
import { installSystemCertificates } from "./system-certificates";
import { holdSingleInstanceLock } from "./single-instance-lock";
import { chooseRendererProfile } from "./renderer-profile-location";
import { setUpdateAgentsWorking, setupUpdater } from "./updater";
import {
  pushAgentControlAvailabilityToEngine,
  pushProviderCredentialsToEngine,
} from "./sidecar";
import { watchSecrets } from "./secret-store";
import { migrateLocalProviderSecrets } from "./local-provider-secrets";
import { setTokenStore as setGithubTokenStore } from "../src/engine/git/github";
import {
  githubSelectedTokenStore,
  initializeGithubCredentialStore,
  logGithubLaunchState,
} from "./github-auth-runtime";
import {
  handleSharedGithubCredentialChange,
  initializeGithubAppFlow,
  scheduleGithubAppRefresh,
  selectGithubAppConnectionForActiveAccount,
  syncGithubAccountConnection,
} from "./github-app-flow";
import {
  clearWorkOSSessionAfterServerRevocation,
  getAccessTokenReplacingForMain,
  getProductAccountIdForMain,
  getSessionUserForMain,
  initialMainAuthIdentity,
  onMainAuthIdentityChanged,
  tryGetSessionUserForMain,
  getValidSessionForMain,
  onMainAuthSessionChanged,
} from "./ipc/commands/auth-session";
import { askForRemoteDownloads, remoteHostsAuthorizationChanged, remoteHostsAuthorizationSignal, remoteHostsLocked, remoteHostsReachable, remoteHostsSleeping, remoteQuestionsHeard, showRemoteNotices, sweepRemotePages, tidyMessageFiles } from "./ipc/commands/remote-hosts";
import { namePagesByPort } from "./remote-hosts/page-warnings";
import { cloudCacheStoredRevision } from "./ipc/commands/cloud-chat-cache";
import { lockVisualZoom } from "./visual-zoom-lock";
import { readPersistedAppZoom } from "./app-zoom";
import { guardWindowKeys } from "./window-keys";
import { accountStreamOffer, accountStreamResumed, accountStreamSessionChanged, accountStreamTopic, installAccountStream } from "./cloud-account-stream/install";
import { controlPlaneBaseUrl } from "./workos-desktop-account";
import { WorkOSDesktopSecurityMonitor } from "./auth-security-monitor";
import { controlPlaneFetch } from "./control-plane-fetch";
import {
  appIdentity,
  realProfileRoots,
  zerosChannelDataDir,
  zerosDataDir,
  zerosDesignWorkspacesRoot,
  zerosLocalLogDir,
  zerosLocalSessionDataDir,
  zerosRendererProfileDir,
} from "../src/engine/db/paths";
import { assertLocalAdmission, assertLocalOverrideIsolated } from "./storage-identity";
import { bindTranscriptPaintBenchmarkProfile } from "./transcript-paint-benchmark-profile.cjs";
import { removeEmptyLegacyDesignFolder } from "./legacy-design-folder";
// CHANNELS/isChannel only — importing the runtime module is side-effect-free, so
// this cannot read ZEROS_CHANNEL before the seeding block below sets it.
import { CHANNELS, isChannel, type Channel } from "../src/engine/runtime";
import { migrateElectronIdentity } from "./migrate-identity";
import { installFileMediaProtocol, registerFileMediaProtocolPrivileges } from "./file-media-protocol";
import { guardHtmlFrames } from "./html-frames";
import { listenForAnnotateKey } from "./html-frame-keys";
import { guardArtifactFrames, installArtifactProtocol, registerArtifactProtocolPrivileges } from "./artifact-protocol";
import {
  installDesignProtocol,
  registerDesignProtocolPrivileges,
} from "./design-protocol";
import { browserErrorMessage } from "./browser/errors";
import { installBrowserDownloads, type InstalledDownloads } from "./browser/install-downloads";
import {
  startZerosBrowserService,
  type ZerosBrowserServiceHandle,
} from "./browser/service";
import {
  agentControlOverlayWebPreferences,
  createAgentControlOverlayHost,
} from "./agent-control/overlay";
import {
  agentControlAvailability,
  setAgentControlAvailability,
} from "./agent-control/rollout";
import {
  createAgentControlRuntime,
  type AgentControlRuntime,
} from "./agent-control/runtime";
import {
  browserRendererEventIsCurrent,
  normalizeBrowserAgentColors,
  normalizeBrowserViewBoundsForHost,
  parseBrowserRestoreRequest,
  shouldRevokeBrowserSurfaceForNavigation,
} from "./browser/surface";
import { createComputerControlPanel } from "./computer-use/control-panel";
import { openUrlInApp } from "./computer-use/launch-services";
import {
  createCuaDriverHost,
  cuaDriverBinaryPath,
  importCuaSdk,
  runningAppBundleId,
} from "./computer-use/driver";
import {
  createMacComputerPermissions,
  isComputerPermissionKind,
} from "./computer-use/permissions";
import { chooseComputerApp } from "./ipc/commands/computer-use";
import { simulatorCommands } from "./ipc/commands/simulators";
import { captureDragIcon, captureThumbnail } from "./devices/capture-images";
import { scaleScreenImage } from "./devices/screen-images";
import {
  createSimulatorRuntime,
  type SimulatorRuntime,
} from "./devices/simulator-runtime";
import { takeDevSessionAssignmentPath } from "./dev-workos-desktop-session";
import { importDevFixtureSession } from "./ipc/commands/workos-auth";

// A Dev copy launched with `--fixture` names its private session assignment.
// Take it before any child process starts, so none inherits the path.
const devSessionAssignment = takeDevSessionAssignmentPath();

let browserService: ZerosBrowserServiceHandle | null = null;
let agentControlRuntime: AgentControlRuntime | null = null;
let simulatorRuntime: SimulatorRuntime | null = null;
let designCaptureService: DesignCaptureService | null = null;

// Custom schemes must be privileged before Electron reaches ready. The handler
// itself is installed after ready, before the first renderer window loads.
registerDesignProtocolPrivileges();
registerFileMediaProtocolPrivileges();
registerArtifactProtocolPrivileges();
registerDesignCaptureSheetPrivileges();

// Release channel baked at electron:compile time by apps/desktop/electron/tsup.config.ts's
// `define`. "" in a normal dev compile; "alpha" when the alpha release workflow
// sets ZEROS_CHANNEL for the compile step. Seeded into process.env below so the
// engine + db/paths.ts resolve the SAME channel.
declare const __ZEROS_CHANNEL_BAKED__: string | undefined;

// scripts/dev-instance.mjs derives ONE name from the git worktree (or an
// explicit $ZEROS_INSTANCE) and exports it so a `pnpm electron:dev` in each
// git worktree is its OWN app — distinct name, userData, Chromium cache,
// engine data dir (com.zeros.dev.<slug>, resolved in apps/desktop/src/engine/db/paths.ts),
// and single-instance lock (Chromium keys the lock off userData, so a
// per-instance userData makes the lock per-instance too → instances coexist).
// Empty for the primary checkout, which keeps the plain "Zeros Dev" identity.
// The slug is filesystem-/reverse-DNS-safe. INSTANCE_LABEL (a titleized form) is
// retained ONLY for the one-time legacy-userData migration below; the user-visible
// Dock + window name is INSTANCE_NAME ("zeros-<worktree>"). Kept in sync with
// db/paths.ts devInstanceSlug().
const INSTANCE_SLUG = (process.env.ZEROS_INSTANCE ?? "")
  .trim()
  .toLowerCase()
  .replace(/[^a-z0-9._-]+/g, "-")
  .replace(/^[-._]+|[-._]+$/g, "")
  .slice(0, 40);
const INSTANCE_LABEL = INSTANCE_SLUG
  ? INSTANCE_SLUG.replace(/[-._]+/g, " ").replace(/\b\w/g, (c) =>
      c.toUpperCase(),
    )
  : "";
// The Dock/window name for this instance. The launcher (scripts/dev-instance.mjs)
// passes "zeros-<worktree>" via ZEROS_INSTANCE_NAME; fall back to deriving it from
// the slug for a bare launch. Empty for the primary checkout (plain "Zeros Dev").
const INSTANCE_NAME =
  (process.env.ZEROS_INSTANCE_NAME ?? "").trim() ||
  (INSTANCE_SLUG ? `zeros-${INSTANCE_SLUG}` : "");

// Seed ZEROS_DEV, then ZEROS_CHANNEL, before resolving appIdentity/zerosDataDir
// or reading app name/userData. One channel-and-instance identity keeps engine,
// Electron storage, cache and singleton locks isolated across launches.
const explicitDevEnv =
  process.env.ZEROS_DEV === "1" || process.env.ZEROS_RUNTIME_MODE === "dev";
const runningDev = IS_DEV || explicitDevEnv;

// (1) ZEROS_DEV — the engine (spawned sidecar OR imported in-process) resolves its
// data dirs purely from env (apps/desktop/src/engine/runtime.ts isDevRuntime()); seed it so
// BOTH writers agree before any engine code or spawnEngine runs (sidecar inherits
// it via {...process.env}). Without it a dev run would write the packaged build's
// zeros.db / ~/zeros/workspaces, trampling real user data.
if (runningDev) process.env.ZEROS_DEV = "1";

// Main is the authority. Packaged/full Dev cannot inherit Local admission;
// Local cannot read a hosted Dev account store, even from a parent app shell.
if (IS_LOCAL_DEVELOPMENT) {
  // Sharing is resolved below against Local's own channel root. Preserve an
  // explicit isolation choice, but never inherit a hosted Dev store path.
  delete process.env.ZEROS_SHARED_SECRETS_DIR;
} else {
  delete process.env.ZEROS_LOCAL_DEVELOPMENT;
}

// (2) ZEROS_CHANNEL — travels by env so the spawned engine AND every in-process
// db/paths.ts caller resolve the SAME channel. Seed ONCE, before any data-dir /
// updater code: explicit env wins; else the value baked at electron:compile
// (release workflows set it); else the dev/packaged signal.
//
// A set-but-INVALID value is rejected here rather than absorbed. The old form was
// `if (!process.env.ZEROS_CHANNEL) { … }`, which skipped the whole block when the
// var was set to anything non-empty — so a typo'd `ZEROS_CHANNEL=alphaa` survived
// untouched, and channel() then resolved it to "stable". That silently pointed the
// build at PRODUCTION's data dir, engine ports, update feed and zeros:// scheme.
// Fail here, at boot, where the message is greppable in main.log, instead of
// letting a mislabeled build read and write real user data.
{
  const baked =
    typeof __ZEROS_CHANNEL_BAKED__ === "string"
      ? __ZEROS_CHANNEL_BAKED__
      : "";
  // A retired or mistyped bake must not fall through to Production's identity.
  if (baked !== "" && !isChannel(baked)) {
    throw new Error(
      `[Zeros] This build's baked channel "${baked}" is not a known channel ` +
        `(expected one of: ${CHANNELS.join(" | ")}). Rebuild it with a supported channel.`,
    );
  }
  const fromEnv = process.env.ZEROS_CHANNEL;
  if (fromEnv !== undefined && fromEnv !== "" && !isChannel(fromEnv)) {
    throw new Error(
      `[Zeros] ZEROS_CHANNEL="${fromEnv}" is not a known channel ` +
        `(expected one of: ${CHANNELS.join(" | ")}). Unset it or fix the value.`,
    );
  }
  if (!fromEnv) {
    process.env.ZEROS_CHANNEL = isChannel(baked)
      ? baked
      : runningDev
        ? "dev"
        : "stable";
  }
}

if (installedDevProfile()) {
  assertInstalledDevProfile();
  process.env.ZEROS_ISOLATE = "1";
  delete process.env.ZEROS_SHARED_SECRETS_DIR;
}

// Cloud workspaces are a release/build capability, not a user preference. A
// packaged compile replaces the shared resolver's baked constant, then this
// pins the inherited engine environment so an arbitrary launch environment
// cannot enable a release that shipped with the capability off.
seedCloudWorkspaceDesktopCapabilityEnvironment();

// Account-free Local runs only on its checkout's own id, and its override may
// not resolve to a real profile, so it can never open another app's store.
if (IS_LOCAL_DEVELOPMENT) {
  assertLocalAdmission(INSTANCE_SLUG);
  assertLocalOverrideIsolated(process.env.ZEROS_DATA_DIR, realProfileRoots());
}

// (3) One identity for EVERY channel. app.getName() is pinned to the CHANNEL name
// only — NEVER the per-worktree slug — so macOS safeStorage derives ONE keychain
// key per channel ("Zeros Dev Safe Storage"), shared by every dev worktree. The
// human worktree label is cosmetic: it drives the window title + Dock tooltip only
// (see WINDOW_TITLE), never userData/app.getName()/the keychain.
// A total Record keyed on Channel, so adding a channel is a COMPILE ERROR here
// rather than silently inheriting Production's name — which would also silently
// share Production's safeStorage keychain key ("Zeros Safe Storage") and sign the
// new channel's users into the wrong secret store.
const CHANNEL_DISPLAY_NAME: Record<Channel, string> = {
  dev: "Zeros Dev",
  alpha: "Zeros Alpha",
  stable: "Zeros",
};
const CHANNEL_NAME = IS_LOCAL_DEVELOPMENT
  ? "Zeros Local"
  : isChannel(process.env.ZEROS_CHANNEL)
    ? CHANNEL_DISPLAY_NAME[process.env.ZEROS_CHANNEL]
    : runningDev
      ? CHANNEL_DISPLAY_NAME.dev
      : CHANNEL_DISPLAY_NAME.stable;
const WINDOW_TITLE = INSTANCE_NAME || CHANNEL_NAME;

function markTranscriptBenchmarkProcessStart(): void {
  if (app.commandLine?.hasSwitch?.("zeros-transcript-paint-benchmark") !== true) return;
  performance.mark("zeros:main:process-start", { detail: { epochMs: performance.timeOrigin } });
}
markTranscriptBenchmarkProcessStart();

function assertTranscriptPaintBenchmarkProfileIsolated(dataRoot: string, rendererProfile: string): void {
  // @ts-expect-error - Electron exposes runtime "cache" outside the path-name union.
  const cacheRoot = app.getPath("cache");
  const roots = realProfileRoots();
  const legacyBase = process.env.ZEROS_CHANNEL === "dev" ? "design.zeros.app.dev" : "design.zeros.app";
  const legacyDirName = process.env.ZEROS_CHANNEL === "dev" && INSTANCE_SLUG
    ? `${legacyBase}.${INSTANCE_SLUG}`
    : legacyBase;
  const profileRoots = [
    ...roots.profileRoots,
    path.join(cacheRoot, appIdentity()),
    path.join(cacheRoot, legacyDirName),
  ];
  const isolationRoots = {
    ...roots,
    profileRoots,
  };
  assertLocalOverrideIsolated(dataRoot, isolationRoots);
  assertLocalOverrideIsolated(rendererProfile, isolationRoots, "Chromium sessionData");
}

function configureTranscriptPaintBenchmarkProfile(): boolean {
  if (app.commandLine?.hasSwitch?.("zeros-transcript-paint-benchmark") !== true) return false;
  const dataRoot = process.env.ZEROS_DATA_DIR;
  if (!dataRoot?.trim()) {
    throw new Error("[Zeros] transcript paint benchmark requires an isolated ZEROS_DATA_DIR.");
  }
  // getPath("cache") must resolve against this channel before checking overlap.
  app.setName(CHANNEL_NAME);
  const rendererProfile = zerosRendererProfileDir();
  assertTranscriptPaintBenchmarkProfileIsolated(dataRoot, rendererProfile);
  return bindTranscriptPaintBenchmarkProfile({
    app,
    dataRoot,
    rendererProfile,
    userDataDir: zerosDataDir(),
  });
}

const transcriptPaintBenchmarkMode = configureTranscriptPaintBenchmarkProfile();

// Regular launches relocate legacy name-based Electron state before userData is
// redirected; benchmark fixtures already contain the complete profile and skip it.
// Secrets are NOT migrated: the old per-name key can't decrypt into the new shared
// key, so users re-login once and Chromium regenerates its session.
function migrateLegacyElectronIdentityForLaunch(): void {
  try {
    if (!IS_LOCAL_DEVELOPMENT && !transcriptPaintBenchmarkMode && !installedDevProfile()) {
      migrateElectronIdentity({
        appDataDir: app.getPath("appData"),
        newUserData: zerosDataDir(),
        legacyChannelName: CHANNEL_NAME,
        legacyInstanceName: INSTANCE_LABEL ? `Zeros — ${INSTANCE_LABEL}` : null,
      });
    }
  } catch (err) {
    console.warn("[Zeros] identity migration skipped:", err);
  }
}
migrateLegacyElectronIdentityForLaunch();

// Redirect Electron's OWN userData to the SAME id dir the engine uses for the DB.
// THE crux: secrets.json / app-settings.json / the Chromium Singleton lock now
// live beside zeros.db under com.zeros[.dev|.alpha][.<slug>], ending the split
// where they fell into the name-based "Zeros — <Label>" default. Per-instance
// userData also keeps each dev worktree's Singleton lock distinct → windows
// coexist (the single-instance lock in deep-link.ts keys off userData).
app.setName(CHANNEL_NAME);
app.setPath("userData", zerosDataDir());

// (dev) Shared login: point secrets at the channel-PRIMARY dir (com.zeros.dev
// or com.zeros.local for account-free Local development),
// so every worktree shares ONE secrets.json — decrypted by the ONE per-channel
// keychain key above → log in once, every worktree authed. ZEROS_ISOLATE=1 opts a
// worktree OUT (its secrets stay in its own per-instance userData). Only
// meaningful in dev (stable/alpha have a single instance where the two dirs
// coincide). Set before secret-store or spawnEngine read it.
if (
  process.env.ZEROS_CHANNEL === "dev" &&
  process.env.ZEROS_ISOLATE !== "1"
) {
  process.env.ZEROS_SHARED_SECRETS_DIR = zerosChannelDataDir();
}

// Chromium cache → ~/Library/Caches (macOS-correct, purgeable)
// Chromium ignores app.getPath("cache"); redirect sessionData before ready so
// regenerable data uses the OS cache location. Migrate durable renderer stores
// before reclaiming old caches; secrets and the engine DB use separate paths.
// Replayed into main.log once setupLogFile() has installed its console hook.
const rendererProfileDiagnostics: string[] = [];
function relocateChromiumCache(): void {
  // Bound the HTTP disk cache so it can't grow without limit (250 MB).
  app.commandLine.appendSwitch("disk-cache-size", String(250 * 1024 * 1024));

  if (installedDevProfile()) {
    const session = zerosRendererProfileDir();
    fs.mkdirSync(session, { recursive: true, mode: 0o700 });
    app.setPath("sessionData", session);
    return;
  }

  if (app.commandLine.hasSwitch("zeros-transcript-paint-benchmark")) {
    if (!process.env.ZEROS_DATA_DIR?.trim()) {
      throw new Error("[Zeros] transcript paint benchmark requires an isolated ZEROS_DATA_DIR.");
    }
    const isolatedSessionData = zerosRendererProfileDir();
    if (fs.realpathSync(app.getPath("sessionData")) !== fs.realpathSync(isolatedSessionData)) {
      throw new Error("[Zeros] transcript paint benchmark could not bind Chromium sessionData to its fixture.");
    }
    return;
  }

  // getPath("cache") = ~/Library/Caches (macOS), ~/.cache (Linux),
  // %LOCALAPPDATA% (Windows). Keep dev isolated from prod.
  // Electron resolves "cache" at runtime but omits it from getPath()'s typed
  // name union; the suppression bridges that gap (and self-removes if the types
  // ever add it). See the cache-relocation doctrine.
  // @ts-expect-error - "cache" is a valid runtime path name, absent from the types.
  const cacheRoot = app.getPath("cache");
  // New: cache/session under the SAME reverse-DNS id as userData + the DB
  // (com.zeros[.dev|.alpha][.<slug>]) — the design.zeros.* scheme is retired, so a
  // logical instance is ONE identifier across Application Support, Caches + Logs.
  const newSessionData = path.join(cacheRoot, appIdentity());

  if (IS_LOCAL_DEVELOPMENT) {
    // A new Local identity keeps its whole profile in <data dir>/electron; a
    // legacy one keeps the cache-dir session it has always used.
    const localSessionData = zerosLocalSessionDataDir() ?? newSessionData;
    fs.mkdirSync(localSessionData, { recursive: true });
    app.setPath("sessionData", localSessionData);
    return;
  }

  // Legacy source under the RETIRED design.zeros.* scheme — migrate durable
  // renderer state (composer drafts / theme / Local Storage) forward ONCE. Named
  // by its LITERAL old value: app.getPath("sessionData") now resolves to the
  // fresh new userData (the Phase-1 redirect ran above), so it can't be the source.
  const ch = process.env.ZEROS_CHANNEL;
  const legacyBase =
    ch === "dev"
      ? "design.zeros.app.dev"
      : "design.zeros.app";
  const legacyDirName =
    ch === "dev" && INSTANCE_SLUG
      ? `${legacyBase}.${INSTANCE_SLUG}`
      : legacyBase;
  const oldSessionData = path.join(cacheRoot, legacyDirName);
  if (path.resolve(oldSessionData) === path.resolve(newSessionData)) {
    app.setPath("sessionData", newSessionData);
    return;
  }

  // Installed macOS profiles stay beside zeros.db, out of reach of cache cleaners.
  if (process.platform === "darwin" && !process.env.ZEROS_DATA_DIR) {
    const choice = chooseRendererProfile({
      cacheProfile: newSessionData,
      dataProfile: zerosRendererProfileDir(),
      olderHopSource: oldSessionData,
      holdsLock: holdSingleInstanceLock,
      // Left for the OS to clear: this process is about to quit, and removing a
      // folder its Chromium may still hold is not worth the risk.
      throwawayProfile: () => {
        const prefix = path.join(os.tmpdir(), "zeros-second-instance-");
        try {
          return fs.mkdtempSync(prefix);
        } catch {
          return `${prefix}${process.pid}-${Date.now()}`;
        }
      },
      log: (line) => rendererProfileDiagnostics.push(line),
    });
    if (choice.dir !== null) {
      app.setPath("sessionData", choice.dir);
      return;
    }
  }

  try {
    fs.mkdirSync(newSessionData, { recursive: true });
  } catch (err) {
    // Leave the default profile in place rather than risk a broken one.
    console.error(`[Zeros] cache: cannot create ${newSessionData}:`, err);
    return;
  }

  // Durable renderer state we preserve across the move; the cache dirs
  // we deliberately abandon (they regenerate) and reclaim from old.
  const DURABLE = [
    "Local Storage",
    "Session Storage",
    "IndexedDB",
    "Cookies",
    "Cookies-journal",
    "WebStorage",
    "SharedStorage",
    "SharedStorage-wal",
  ];
  const REGENERABLE = [
    "Cache",
    "Code Cache",
    "GPUCache",
    "DawnWebGPUCache",
    "DawnGraphiteCache",
    "Shared Dictionary",
    "VideoDecodeStats",
  ];

  const marker = path.join(newSessionData, ".zeros-session-migrated");
  const isFreshInstall = !fs.existsSync(
    path.join(oldSessionData, "Local Storage"),
  );
  if (!fs.existsSync(marker) && !isFreshInstall) {
    for (const sub of DURABLE) {
      const src = path.join(oldSessionData, sub);
      const dest = path.join(newSessionData, sub);
      try {
        if (fs.existsSync(src) && !fs.existsSync(dest)) {
          fs.cpSync(src, dest, { recursive: true });
        }
      } catch (err) {
        console.error(`[Zeros] cache: copy "${sub}" failed:`, err);
      }
    }
    // Free the ~430 MB of orphaned cache from Application Support.
    for (const sub of REGENERABLE) {
      try {
        fs.rmSync(path.join(oldSessionData, sub), {
          recursive: true,
          force: true,
        });
      } catch {
        /* best-effort reclaim */
      }
    }
  }
  try {
    fs.writeFileSync(marker, new Date().toISOString());
  } catch {
    /* best-effort; the per-dir existence guard keeps copies idempotent */
  }

  app.setPath("sessionData", newSessionData);
  console.log(`[Zeros] sessionData → ${newSessionData} (cache now purgeable)`);
}
relocateChromiumCache();

const APP_LABEL = app.getName(); // "Zeros" in prod, "Zeros Dev" in dev
// Surface the resolved mode so a misconfigured launch is visible, never silent.
console.log(
  `[Zeros] launch mode: ${runningDev ? "dev (Zeros Dev)" : "prod (Zeros)"} · packaged=${IS_PACKAGED} · ZEROS_DEV=${process.env.ZEROS_DEV ?? "(unset)"}`,
);

// Packaged GUI apps detach from the terminal so `console.log` /
// `console.error` vanish. To debug production startup, mirror
// everything into a rotating log file under the user's app-data
// directory. Tail it with:
//   tail -f ~/Library/Logs/com.zeros/main.log       # stable
//   tail -f ~/Library/Logs/com.zeros.alpha/main.log # alpha
//   tail -f ~/Library/Logs/com.zeros.dev/main.log   # primary dev
function setupLogFile(): void {
  // Logs under the same id as userData/cache. macOS → ~/Library/Logs/<id>;
  // other platforms keep logs beside the data dir.
  const logDir =
    zerosLocalLogDir() ??
    (process.platform === "darwin"
      ? path.join(os.homedir(), "Library", "Logs", appIdentity())
      : path.join(zerosDataDir(), "logs"));
  try {
    fs.mkdirSync(logDir, { recursive: true });
  } catch {
    /* can't make the log dir — nothing to do */
    return;
  }
  // Structured sibling of main.log — every line below is ALSO appended to
  // <logDir>/app.jsonl as a structured JSON record (see log-store.ts).
  // That store is what the feedback form's "Include recent app logs" shares
  // and what its View button opens.
  initLogStore(logDir);
  const logPath = path.join(logDir, "main.log");
  // Rotate during writes as well as boot: one failure storm can fill a log
  // before the next launch. Keep one previous generation.
  const MAX_LOG_BYTES = 8 * 1024 * 1024;
  let logBytes = 0;
  try {
    logBytes = fs.statSync(logPath).size;
    if (logBytes > MAX_LOG_BYTES) {
      fs.renameSync(logPath, `${logPath}.1`); // overwrites any prior .1
      logBytes = 0;
    }
  } catch {
    /* no existing log yet, or rename raced — the open below handles it;
       logBytes keeps the statted size (if any) so safeWrite retries the roll */
  }
  let stream = fs.createWriteStream(logPath, { flags: "a" });
  const origLog = console.log.bind(console);
  const origErr = console.error.bind(console);
  const origInfo = console.info.bind(console);
  const origWarn = console.warn.bind(console);
  const stamp = () => new Date().toISOString();

  /** Best-effort write to the log stream, rolling the file once the byte
   *  count crosses MAX_LOG_BYTES (the mid-session half of the rotation policy
   *  above). The stream can briefly fail during process teardown (writeStream
   *  end mid-flush); swallow the error so a logging call never crashes the
   *  process. */
  const safeWrite = (line: string): void => {
    try {
      stream.write(line);
      logBytes += Buffer.byteLength(line, "utf8");
      if (logBytes > MAX_LOG_BYTES) {
        try {
          // end() flushes the old stream's buffered tail asynchronously into
          // its (still-open) fd — after the rename below, that tail lands in
          // main.log.1, the generation those lines belong to.
          stream.end();
          fs.renameSync(logPath, `${logPath}.1`); // overwrites any prior .1
          logBytes = 0;
        } catch {
          /* rename raced/failed — logBytes stays over the cap, so the next
             write retries the roll (mirrors log-store.ts rotateIfNeeded) */
        }
        // Reopen unconditionally: the old stream is ended (or wedged) either
        // way, and `a` creates the fresh file after a successful rename.
        stream = fs.createWriteStream(logPath, { flags: "a" });
      }
    } catch {
      /* logging is best-effort */
    }
  };

  /** Best-effort write to the original console method. Electron + dev
   *  setups can close stdout/stderr underneath us (electronmon
   *  restarts, orphan-process leftovers from a previous crashed
   *  session, etc.); the resulting EPIPE used to surface as Electron's
   *  "encountered an error" dialog. Swallow it. The log file already
   *  has the message. */
  const safeConsole = (
    fn: (...a: unknown[]) => void,
    args: unknown[],
  ): void => {
    try {
      fn(...args);
    } catch {
      /* terminal pipe is closed — only the log file matters at this point */
    }
  };

  /** Mirror a console line into the structured app.jsonl store. Engine
   *  sidecar output arrives here already prefixed "[engine] " (sidecar.ts
   *  forwardLines), so it can be attributed to its real origin. appendLogRecord
   *  never throws and never calls console.* — no re-entrancy risk. */
  const record = (
    level: "log" | "info" | "warn" | "error",
    args: unknown[],
  ) => {
    const text = args.map(String).join(" ");
    appendLogRecord({
      origin: text.startsWith("[engine] ") ? "engine" : "main",
      level,
      text,
    });
  };

  console.log = (...args: unknown[]) => {
    safeWrite(`[${stamp()}] ${args.map(String).join(" ")}\n`);
    record("log", args);
    safeConsole(origLog, args);
  };
  console.error = (...args: unknown[]) => {
    safeWrite(`[${stamp()}] ERROR ${args.map(String).join(" ")}\n`);
    record("error", args);
    safeConsole(origErr, args);
  };
  // console.info / console.warn were NOT mirrored to the file before, so in
  // packaged builds anything logged at those levels (notably electron-updater's
  // default info-level logging) vanished. Capture them too.
  console.info = (...args: unknown[]) => {
    safeWrite(`[${stamp()}] ${args.map(String).join(" ")}\n`);
    record("info", args);
    safeConsole(origInfo, args);
  };
  console.warn = (...args: unknown[]) => {
    safeWrite(`[${stamp()}] WARN ${args.map(String).join(" ")}\n`);
    record("warn", args);
    safeConsole(origWarn, args);
  };
  // Surface unhandled errors into the log — otherwise the app dies
  // silently and we have no trace. The handlers are also a Node-level
  // guard: with these registered, the process won't terminate on an
  // uncaughtException (Electron still shows a dialog by default — we
  // address that separately via electron.app's own error events).
  process.on("uncaughtException", (err) => {
    safeWrite(`[${stamp()}] UNCAUGHT ${err.stack ?? err.message ?? err}\n`);
    appendLogRecord({
      origin: "main",
      level: "error",
      text: `UNCAUGHT ${String(err.stack ?? err.message ?? err)}`,
      tags: ["crash"],
    });
    // Relay to the renderer so PostHog error tracking sees main-process
    // crashes (drops silently if the window isn't up yet). App-internal
    // stack only — no user content. See apps/desktop/src/renderer/platform/observability/analytics/boot.tsx.
    emitEvent("main-process-error", {
      source: "uncaughtException",
      name: err?.name,
      message: err?.message ?? String(err),
      stack: err?.stack,
    });
  });
  process.on("unhandledRejection", (reason) => {
    safeWrite(`[${stamp()}] UNHANDLED ${String(reason)}\n`);
    appendLogRecord({
      origin: "main",
      level: "error",
      text: `UNHANDLED ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}`,
      tags: ["crash"],
    });
    emitEvent("main-process-error", {
      source: "unhandledRejection",
      name: reason instanceof Error ? reason.name : undefined,
      message: reason instanceof Error ? reason.message : String(reason),
      stack: reason instanceof Error ? reason.stack : undefined,
    });
  });
  // Defend against piped-stdout EPIPE storms — if the parent pipe
  // closes, stdout writes start throwing EPIPE on every console.log
  // call. Listening for 'error' on the streams prevents Node's
  // default behavior of crashing the process when a write fails.
  try {
    process.stdout.on("error", () => {
      /* parent pipe closed — silent */
    });
    process.stderr.on("error", () => {
      /* parent pipe closed — silent */
    });
  } catch {
    /* nothing to do */
  }
  console.log(
    `[${APP_LABEL}] main log: ${logPath} | packaged=${IS_PACKAGED} cwd=${process.cwd()}`,
  );
}

setupLogFile();
installSystemCertificates();
for (const line of rendererProfileDiagnostics.splice(0)) console.warn(`[Zeros] ${line}`);

// Pinned to the Mac-app Vite port (see vite.config.ts). Must NOT be
// 5173 — that's the default Vite port other Zeros workspace projects
// (apps/marketing, etc.) inherit. If those were running first, a
// 5173 default here would silently load THEIR home page as the Mac
// app. strictPort on both ends now blocks that, but the explicit
// mismatch keeps the failure mode obvious.
const DEV_URL = process.env.ELECTRON_RENDERER_URL ?? "http://localhost:5193";
const isDev = IS_DEV;
const APP_DOCUMENT_URL = pathToFileURL(path.join(__dirname, "..", "dist", "index.html")).href;
const appDocument = appDocumentPolicy({ ...(isDev ? { devUrl: DEV_URL } : {}), documentUrl: APP_DOCUMENT_URL });
const isAppDocumentUrl = appDocument.isDocument;
let browserDownloads: InstalledDownloads | null = null;

function markTranscriptBenchmarkWindowShown(): void {
  if (!transcriptPaintBenchmarkMode) return;
  performance.mark("zeros:main:window-shown", {
    detail: { epochMs: performance.timeOrigin + performance.now() },
  });
}

function createMainWindow(origin: MainWindowOrigin): BrowserWindow {
  // Restore native polarity before first paint and pass it to preload when
  // cache-backed localStorage is gone. Preserve "system" so OS changes still flow.
  const persistedMode = readPersistedAppearanceMode();
  if (persistedMode && nativeTheme.themeSource !== persistedMode) {
    nativeTheme.themeSource = persistedMode;
  }

  // Reopen the window the way it was closed (userData window-state.json,
  // written by attachWindowStatePersistence below). Fresh install → no
  // file → the fixed defaults, OS-centered. A remembered position is
  // dropped when it no longer lands on an attached display (monitor
  // unplugged since last run); the size still restores.
  const windowState = readPersistedWindowState(app.getPath("userData"));
  const restoredBounds = windowState?.bounds ?? null;
  const restoredPosition =
    restoredBounds &&
    boundsVisibleOnAnyDisplay(
      restoredBounds,
      screen.getAllDisplays().map((d) => d.workArea),
    )
      ? { x: restoredBounds.x, y: restoredBounds.y }
      : null;

  const win = new BrowserWindow({
    width: restoredBounds?.width ?? 1600,
    height: restoredBounds?.height ?? 1000,
    ...(restoredPosition ?? {}),
    // Share the floor with restored-size clamping so sidebar, conversation and
    // workbench minima cannot disagree with the live window.
    minWidth: MAIN_WINDOW_MIN_WIDTH,
    minHeight: MAIN_WINDOW_MIN_HEIGHT,
    // Window title carries the per-worktree label (or channel name) so users can
    // tell dev worktrees / dev / prod apart at a glance. Cosmetic ONLY — it never
    // feeds the app identity or the keychain (see WINDOW_TITLE above).
    title: WINDOW_TITLE,
    titleBarStyle: "hiddenInset",
    // Traffic-light vertical position is shared by EVERY surface that can own
    // the window's left edge: the app sidebar's title band and, while
    // Settings replaces the sidebar, the Settings nav's title band. Both are a
    // full-bleed 40px h-10 top band. y=12 sits the ~12px buttons' midline at
    // ~18-19 — a touch ABOVE the band's geometric center (20), which optically
    // matches the icon glyphs beside them; y=14 reads about 2px low. x=19
    // keeps them clear of the window's left edge.
    trafficLightPosition: { x: 19, y: 12 },
    // Pre-paint background. Tracks the app theme: the renderer reports
    // the resolved --bg1 via `window_set_background` on every theme
    // change, and the persisted value is used here so a light-theme
    // user doesn't get a dark flash at launch (and vice versa).
    backgroundColor: readPersistedWindowBackground(
      persistedMode,
      nativeTheme.shouldUseDarkColors,
    ),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      // Sandbox ON — the preload uses only contextBridge/ipcRenderer (both
      // sandbox-safe), so a renderer XSS can't escalate to Node/RCE.
      sandbox: true,
      // View › Zoom and Settings › Appearance › Zoom, as last left.
      zoomFactor: readPersistedAppZoom(app.getPath("userData")) ?? 1,
      // Durable theme-mode handoff to the preload (see persistedMode above).
      additionalArguments: [
        "--zeros-async-canvas-wheel",
        ...(app.commandLine.hasSwitch("zeros-transcript-paint-benchmark")
          ? ["--zeros-transcript-paint-benchmark"]
          : []),
        ...(persistedMode ? [`--zeros-appearance-mode=${persistedMode}`] : [])],
    },
  });

  markTranscriptBenchmarkWindowShown();

  logMainWindowLifecycle(win, origin);
  closePastPageQuestions(win);
  rendererProcessOwners.track(win.webContents, "Main window");
  // Electron disables visual pinch zoom by default. Keep that host contract
  // explicit: Design owns its camera and can acknowledge wheel input without
  // blocking Chromium's input queue. Browser-only canvases still cancel wheel.
  lockVisualZoom(win.webContents);

  // Fullscreen cannot be a constructor option and takes precedence over a
  // stale maximized flag; persist later changes for Dock reopen as well as launch.
  if (windowState?.fullScreen) win.setFullScreen(true);
  else if (windowState?.maximized) win.maximize();
  attachWindowStatePersistence(win, app.getPath("userData"));

  const frameAsks = attachIframeFrameAsks(win, isAppDocumentUrl);
  installAppDocumentPermissions(win, appDocument, frameAsks);

  // Defense-in-depth: the renderer must never navigate away from the app or
  // spawn new windows. A vetted external http(s) link from the app's own UI
  // opens in the real browser via shell.openExternal; a Browser preview page's
  // popup becomes a card in its tab instead; everything else is denied.
  // A preview page's popup can look exactly like an app link (no referrer,
  // the app focused), so no window opens here and nothing reaches the
  // person's browser: a page's popup becomes its tab's card, and the app's
  // own links open from the renderer (renderer/platform/external-links.ts).
  win.webContents.setWindowOpenHandler((details) => {
    frameAsks.popup(details);
    return { action: "deny" };
  });
  guardArtifactFrames(win.webContents);
  guardHtmlFrames(win.webContents, frameName => emitEvent("html-frame-left", { frameName }));
  win.webContents.on("will-navigate", (event, url) => {
    // Allow only the app's own document (dev server / packaged file://).
    if (isAppDocumentUrl(url)) return;
    event.preventDefault();
    const externalUrl = normalizeExternalHttpUrl(url);
    if (externalUrl) void shell.openExternal(externalUrl);
  });

  // Packaged-document CSP supplements the sandbox and preload allowlist; dev
  // keeps Vite's HMR requirements. Deny object/base/framing sinks while retaining
  // the app's declared media, preview and service origins.
  const CSP = [
      "default-src 'self'",
      "script-src 'self' 'wasm-unsafe-eval' 'unsafe-inline'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob: https: zeros-media:",
      "font-src 'self' data:",
      "media-src 'self' blob: data: zeros-media: https://github.com/user-attachments/assets/ https://github-production-user-asset-6210df.s3.amazonaws.com",
      "connect-src 'self' https: wss: ws://127.0.0.1:* ws://localhost:*",
      "worker-src 'self' blob:",
      "frame-src 'self' https: http: data: blob: about: zeros-design: zeros-artifact:",
      "child-src 'self' https: http: blob:",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join("; ");
  // Electron retains only the last response listener: compose both policies.
  installIframeHeaderStripping(win.webContents.session, IS_PACKAGED
    ? { url: APP_DOCUMENT_URL, webContentsId: win.webContents.id, csp: CSP } : undefined, cameFromHere);

  // DevTools policy. Packaged builds USED to force-close DevTools on the same
  // tick it opened, which is why ⌥⌘I flickered and did nothing in Alpha
  // and Production. That block is gone — DevTools now works on every channel,
  // opens detached, and Production prints a self-XSS console banner instead.
  // apps/desktop/electron/devtools.ts states the security trade in full, including what the
  // old block did buy and how to re-gate Production deliberately if wanted.
  installDevToolsGuard(win);

  guardWindowKeys(win);
  listenForAnnotateKey(win);

  // Both reject when the load fails or its page crashes; did-fail-load and render-process-gone say so.
  const loadApp = () => {
    const loading = isDev ? win.loadURL(DEV_URL) : win.loadFile(path.join(__dirname, "..", "dist", "index.html"));
    loading.catch(() => {});
  };
  recoverMainWindow(win, {
    // A page that was never reached has nothing to reload.
    load: () => win.webContents.getURL() ? win.webContents.reload() : loadApp(),
    quitting: quitUnderway,
    stoppedPage: createStoppedPage(win, {
      agentsRunning: () => {
        const agents = engineAgents();
        return agents !== null && agents.recent && agents.count > 0;
      },
      reload: () => { reviveMainWindow(win); },
      showLogs: () => { void showLogs(); },
    }),
    failedLoadComesBack: isDev,
  });

  if (isDev) {
    // Vite restarts can strand a navigation on ERR_CONNECTION_REFUSED; reload
    // shortcuts are suppressed, so retry with capped backoff until it returns.
    let devReloadTimer: ReturnType<typeof setTimeout> | null = null;
    let devReloadDelay = 250;
    const DEV_RELOAD_MAX_DELAY = 2000;
    win.webContents.on(
      "did-fail-load",
      (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
        // Recover only the top-level Mac-app document. Workbench browser
        // tabs are <iframe>s that legitimately fail to load arbitrary
        // URLs — never hijack those navigations.
        if (!isMainFrame) return;
        if (!validatedURL.startsWith(DEV_URL)) return;
        // -3 (ERR_ABORTED) means a newer navigation superseded this one
        // (our own retry, or an HMR-driven reload) — not a real failure.
        if (errorCode === -3) return;
        if (win.isDestroyed()) return;
        console.warn(
          `[Zeros] dev renderer load failed (${errorCode} ${errorDescription}) — ` +
            `Vite is likely restarting; retrying in ${devReloadDelay}ms`,
        );
        if (devReloadTimer) clearTimeout(devReloadTimer);
        devReloadTimer = setTimeout(() => {
          devReloadTimer = null;
          if (win.isDestroyed()) return;
          loadApp();
        }, devReloadDelay);
        devReloadDelay = Math.min(devReloadDelay * 2, DEV_RELOAD_MAX_DELAY);
      },
    );
    // Reset the backoff once any load completes so the next restart
    // starts from the short delay again.
    win.webContents.on("did-finish-load", () => {
      devReloadDelay = 250;
    });
    loadApp();
    // DevTools stays closed by default. Toggle with ⌥⌘I (macOS) /
    // Ctrl+Shift+I (Win/Linux) when you actually need it. Opt in at
    // launch with `ZEROS_DEVTOOLS=1 pnpm electron:dev` if you want
    // it to open every run.
    if (process.env.ZEROS_DEVTOOLS === "1") {
      win.webContents.openDevTools({ mode: "detach" });
    }
  } else {
    loadApp();
  }

  // Guard against the "Electron loaded the marketing site" failure
  // mode: every Mac-app index.html carries
  //   <meta name="zeros-app" content="mac">
  // If it's missing after load, something else (likely a sibling
  // Vite dev server on the same port) is being served as the
  // renderer. Replace the body with a clear error so the user
  // doesn't mistake a public website for the Mac app.
  win.webContents.on("did-finish-load", () => {
    void win.webContents
      .executeJavaScript(
        "(() => { const m = document.querySelector('meta[name=\"zeros-app\"]'); return m ? m.getAttribute('content') : null; })()",
        true,
      )
      .then((value: unknown) => {
        if (value === "mac") return;
        const loaded = win.webContents.getURL();
        const message =
          `Electron loaded the wrong page at ${loaded}. ` +
          `Expected the Mac-app renderer (which stamps a ` +
          `<meta name="zeros-app" content="mac"> tag in index.html), ` +
          `but the loaded document has no such stamp. The most ` +
          `common cause is another Vite dev server (e.g. ` +
          `apps/marketing) running on the configured port. ` +
          `Stop that server and relaunch, or set ELECTRON_RENDERER_URL ` +
          `to point at the Mac app's Vite explicitly.`;
        console.error(`[Zeros] ${message}`);
        void win.webContents
          .executeJavaScript(
            `(() => {
              document.title = "Zeros — wrong page loaded";
              document.body.innerHTML = ${JSON.stringify(
                `<div style="font-family:-apple-system,Segoe UI,sans-serif;padding:48px;color:#fff;background:#0a0a0a;min-height:100vh;line-height:1.6">
                   <h1 style="margin-top:0;font-size:22px">Wrong page loaded</h1>
                   <p style="opacity:.85;max-width:680px">${message
                     .replace(/&/g, "&amp;")
                     .replace(/</g, "&lt;")
                     .replace(/>/g, "&gt;")}</p>
                 </div>`,
              )};
            })()`,
            true,
          )
          .catch(() => {
            /* error UI is best-effort */
          });
      })
      .catch(() => {
        /* couldn't probe — likely a transient nav, ignore */
      });
  });

  // Right-click menu; links that resolve back into the app document get no
  // link actions. Identical in dev and prod.
  setupContextMenu(win, { isAppUrl: isAppDocumentUrl, openElsewhere: openLinkElsewhere });
  installMediaSaveNotices(win, (item, contents, frame) => browserDownloads?.tabs.isAppDownload(item, contents, frame) ?? true);

  return win;
}

// Deep-link setup must happen BEFORE app.whenReady() so the
// single-instance lock is acquired and macOS's open-url handler is
// registered inside will-finish-launching (otherwise cold-launched
// zeros:// URLs get dropped).
setupDeepLink();

// setIcon bypasses macOS's bundle-icon treatment, so packaged builds leave the
// Dock tile alone. Dev reuses bundle paths and must refresh cached pixels;
// nativeImage cannot decode .icns, so extract its embedded PNG.

/** Extract the largest PNG-encoded representation from an .icns, or null. An icns
 *  is 'icns' + total-len, then a series of TypeCode(4) + len(4) + data chunks;
 *  modern reps (ic07..ic14) store a whole PNG, so we scan for the PNG signature and
 *  keep the widest (a PNG's width is at byte 16: 8-byte sig + IHDR len+type). */
function largestPngFromIcns(icnsPath: string): Buffer | null {
  let buf: Buffer;
  try {
    buf = fs.readFileSync(icnsPath);
  } catch {
    return null;
  }
  if (buf.length < 8 || buf.toString("ascii", 0, 4) !== "icns") return null;
  const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  let best: Buffer | null = null;
  let bestWidth = -1;
  let off = 8; // skip the 'icns' magic + total-length header
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off + 4);
    if (len < 8 || off + len > buf.length) break;
    const data = buf.subarray(off + 8, off + len);
    if (data.length >= 24 && data.subarray(0, 4).equals(PNG_SIG)) {
      const width = data.readUInt32BE(16);
      if (width > bestWidth) {
        bestWidth = width;
        best = data;
      }
    }
    off += len;
  }
  return best;
}

/** Force the Dock tile to icon-dev.icns, overriding macOS's per-bundle icon cache.
 *  Dev only — see above: doing this in a packaged build costs us the OS's Liquid
 *  Glass rim. Best-effort — a missing/odd icon is purely cosmetic. */
function setupDockBrand(): void {
  if (process.platform !== "darwin" || IS_PACKAGED) return;
  const icnsPath = path.join(
    __dirname,
    "..",
    "build",
    "icons",
    "icon-dev.icns",
  );
  try {
    const png = largestPngFromIcns(icnsPath);
    if (!png) return;
    const image = nativeImage.createFromBuffer(png);
    if (!image.isEmpty()) app.dock?.setIcon(image);
  } catch {
    /* icon override is cosmetic — carry on */
  }
}


app.whenReady().then(async () => {
  app.once("will-quit", startProcessMetricsLogging());
  app.once("will-quit", startMemorySeriesLogging());
  if (IS_LOCAL_DEVELOPMENT && process.env.ZEROS_SHARED_SECRETS_DIR) {
    try {
      migrateLocalProviderSecrets(app.getPath("userData"));
    } catch {
      // Keep both stores intact; a later launch can retry after Keychain unlock.
      console.warn("[provider-auth] Previous Local credentials could not be migrated.");
    }
  }
  setupDockBrand();
  namePagesByPort();
  sweepRemotePages();

  setGithubTokenStore(githubSelectedTokenStore);

  // Install the native app menu (File > Open Folder, Edit, View, etc).
  // Safe to call before the window exists — macOS associates the
  // menu with the app, not a specific window.
  if (!IS_LOCAL_DEVELOPMENT) {
    setAppMenuSignedIn(!!initialMainAuthIdentity());
    app.once("will-quit", onMainAuthIdentityChanged(user => {
      setAppMenuSignedIn(!!user);
      emitEvent("auth-store-changed", {});
    }));
  }
  installAppMenu();

  // macOS "About Zeros" panel — drop the legacy copyright line, which carried
  // a brand string that is no longer current.
  // setAboutPanelOptions overrides the bundle's NSHumanReadableCopyright, so an
  // empty string shows no copyright row at all. Name + version still render
  // (macOS fills them from the bundle).
  app.setAboutPanelOptions({ copyright: "", ...aboutRuntimeCredits() });

  // IPC plumbing BEFORE the window loads so any command fired during
  // boot (ws-client's `get_engine_port` probe, store rehydrate, etc.)
  // finds a registered handler instead of "No handler for 'zeros:invoke'".
  registerIpcHandlers();
  installLocalClones(path.join(app.getPath("userData"), "clone-staging"), powerMonitor);
  registerAllCommands();
  const keepAwake = installKeepAwake();
  onEngineActivity(agents => {
    keepAwake.engineActivity(agents?.needsKeepAwake ?? false);
    setUpdateAgentsWorking((agents?.count ?? 0) > 0);
  });
  installQuitConfirm(profileOwnerStop(), () => engineAgents()?.count ?? 0);
  const notifyUser = installNotifyUser();
  showRemoteNotices(notifyUser.remote);
  onFailedChecks(notifyUser.failedChecks);
  onLocalAgentNotice(notifyUser.localAgent);
  tidyMessageFiles();
  const localCommands = installLocalCommands({ notifyUser: event => notifyUser.receiveDevice(event), approvals: remoteQuestionsHeard });
  // Running commands end with their process groups; the journal reports them as interrupted next start.
  const workspaceSync = installWorkspaceSync(localCommands);
  const directTerminals = installDirectTerminals(localCommands);
  const directReads = installDirectReads(localCommands);
  // 12.zz: the obsolete `design workspaces/` folder goes only when nothing is in it (best effort, off the boot path).
  void removeEmptyLegacyDesignFolder(zerosDesignWorkspacesRoot()).catch(() => false);
  app.once("will-quit", () => { notifyUser.dispose(); directTerminals.dispose(); directReads.dispose(); void workspaceSync.dispose(); void localCommands.dispose(); });
  installDesignProtocol();
  installFileMediaProtocol();
  installArtifactProtocol();

  const trustedBrowserWindow = (event: IpcMainInvokeEvent): BrowserWindow => {
    const current = getMainWindow();
    if (
      !current ||
      current.webContents !== event.sender ||
      event.senderFrame !== event.sender.mainFrame
    ) {
      throw new Error("Browser surface command rejected.");
    }
    return current;
  };
  setCommand("browser_confirmation_respond", (args, event) => {
    trustedBrowserWindow(event);
    const confirmationId = args.confirmationId;
    const decision = args.decision;
    if (
      !isBrowserProductId(confirmationId) ||
      !isBrowserConfirmationDecision(decision)
    ) {
      throw new Error("Invalid Zeros browser confirmation response.");
    }
    return (
      browserService?.respondToConfirmation(
        confirmationId,
        decision,
        typeof args.label === "string" ? args.label : undefined,
      ) ?? false
    );
  });
  // A saved tool path is enough for GitHub initialization and engine boot.
  // The sidecar forwards this launch's complete result on its private pipe.
  const shellPathReady = hydrateShellPath({
    cacheDir: path.join(app.getPath("userData"), "shell-paths"),
    development: runningDev && !IS_PACKAGED,
    localDevelopment: IS_LOCAL_DEVELOPMENT,
  });
  const githubAuthReady = shellPathReady.then(async () => {
    try {
      await initializeGithubCredentialStore();
    } catch (err) {
      // Non-destructive migration: the legacy read-through remains live, so a
      // keystore/settings failure must not prevent the engine from starting.
      console.warn(
        `[Zeros] GitHub credential migration deferred: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    try { logGithubLaunchState(); } catch { /* diagnostics only */ }
    try {
      if (!IS_LOCAL_DEVELOPMENT) await initializeGithubAppFlow();
    } catch (err) {
      console.warn(
        `[Zeros] GitHub App refresh scheduling deferred: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  });
  // Start the product-owned isolated browser before the engine child. The
  // endpoint and bearer are per boot, stay in main/engine memory, and are not
  // couriered into provider subprocesses.
  setBrowserServiceEnvironment(null);
  let browserRendererEpoch = 0;
  // The recorded canvas's recorder runs in its own process (design-recorder.ts).
  const designRecorder = designRecorderEnabled(process.env, app.isPackaged)
    ? createDesignRecorder({ identity: designRecorderIdentity(DESIGN_CAPTURE_RENDERER), entry: path.join(__dirname, "design-recorder.cjs") })
    : null;
  const designCaptureReady = startElectronDesignCapture({ recorder: designRecorder }).then(service => {
    designCaptureService = service;
    setDesignCaptureEnvironment({ url: service.url, token: service.token, renderer: service.renderer, ...(service.recorder ? { recorder: service.recorder } : {}) });
  }).catch(() => { console.warn("[Zeros] Design capture service unavailable."); });
  // The bar that names the agent controlling a Browser tab page and lets the
  // user stop it. Its page is a second entry of the renderer build.
  const agentControlBar = createAgentControlOverlayHost({
    ipc: ipcMain,
    createView: () =>
      new WebContentsView({
        webPreferences: agentControlOverlayWebPreferences(
          path.join(__dirname, "agent-control-preload.cjs"),
        ),
      }),
    load: (view) =>
      isDev
        ? view.webContents.loadURL(
            new URL("/agent-control.html", DEV_URL).toString(),
          )
        : view.webContents.loadFile(
            path.join(__dirname, "..", "dist", "agent-control.html"),
          ),
    onStop: (browserSessionId) => {
      browserService?.stopFromControlBar(browserSessionId);
    },
    onTakeOver: (browserSessionId) => {
      browserService?.takeOver(browserSessionId);
    },
    onResume: (browserSessionId) => {
      browserService?.resume(browserSessionId);
    },
  });
  app.once("will-quit", () => agentControlBar.disposeAll());
  const artifactRoot = path.join(zerosDataDir(), "browser-artifacts");
  const pageDownloads = browserDownloads = installBrowserDownloads({ artifactRoot, isAppUrl: isAppDocumentUrl });
  askForRemoteDownloads(pageDownloads.tabs);
  const browserReady = startZerosBrowserService({
    artifactRoot,
    isTrustedSurfaceAvailable: () => getMainWindow() !== null,
    agentControl: agentControlBar,
    zerosBrowserAvailable: () => agentControlAvailability().zerosBrowser,
    // Settles the provider's pending Browser approval, as the Browser tab's
    // own Stop does.
    onUserStoppedAgent: (stop) => emitEvent("browser-agent-stopped", stop),
    onSideKey: runWindowCommand,
    onConfirmationRequest: (request) => {
      const confirmationWindow = getMainWindow();
      const confirmationEpoch = browserRendererEpoch;
      void whenRendererReady().then(() => {
        // Never move an authorization prompt across trusted renderer
        // lifecycles. The agent can retry after a replacement window mounts.
        if (
          !confirmationWindow ||
          !browserRendererEventIsCurrent({
            capturedEpoch: confirmationEpoch,
            currentEpoch: browserRendererEpoch,
            sameWindow: getMainWindow() === confirmationWindow,
          })
        ) {
          browserService?.respondToConfirmation(request.id, "deny");
          return;
        }
        emitEvent("browser-confirmation-request", request);
      });
    },
    downloads: pageDownloads.downloads,
    downloadClicks: pageDownloads.clicks,
    onSessionNotice: (notice) => {
      const noticeWindow = getMainWindow();
      const noticeEpoch = browserRendererEpoch;
      if (!noticeWindow) return;
      void whenRendererReady().then(() => {
        // A notice belongs to the renderer that hosts the tab; a sign-in or
        // download card never moves into a replacement window.
        if (
          browserRendererEventIsCurrent({
            capturedEpoch: noticeEpoch,
            currentEpoch: browserRendererEpoch,
            sameWindow: getMainWindow() === noticeWindow,
          })
        ) {
          emitEvent("browser-session-notice", notice);
        }
      });
    },
    onConfirmationSettled: (confirmationId) => {
      // Settlement is a revocation-only tombstone. It is safe to replay across
      // renderer lifecycles and prevents a just-resolved snapshot request from
      // painting a stale permission card after timeout, Stop, or session close.
      emitEvent("browser-confirmation-settled", { confirmationId });
    },
    onSessionState: (state) => {
      const stateWindow = getMainWindow();
      const stateEpoch = browserRendererEpoch;
      if (!stateWindow) {
        emitEvent("browser-session-state", state);
        return;
      }
      void whenRendererReady().then(() => {
        // State is keyed to a renderer lifecycle just like confirmations. A
        // late event from a reloading/replaced window must not bind a native
        // page into the next document, while cold-launch events still use the
        // existing pre-window buffer in emitEvent.
        if (
          !browserRendererEventIsCurrent({
            capturedEpoch: stateEpoch,
            currentEpoch: browserRendererEpoch,
            sameWindow: getMainWindow() === stateWindow,
          })
        ) {
          return;
        }
        emitEvent("browser-session-state", state);
      });
    },
  })
    .then((service) => {
      browserService = service;
      setBrowserServiceEnvironment({
        url: service.baseUrl,
        token: service.token,
      });
    })
    .catch((error) => {
      // Browser automation is optional. Keep the editor/agents usable while
      // making the missing capability diagnosable without logging its token.
      console.warn(
        `[Zeros] isolated browser service unavailable: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });
  const readyBrowserService = async (): Promise<ZerosBrowserServiceHandle> => {
    await browserReady;
    if (!browserService) {
      throw new Error("The Zeros browser service is unavailable.");
    }
    return browserService;
  };
  setCommand("browser_session_attach", async (args, event) => {
    const target = trustedBrowserWindow(event);
    const browserSessionId = args.browserSessionId;
    const contentBounds = target.getContentBounds();
    const bounds = normalizeBrowserViewBoundsForHost(
      args.bounds,
      event.sender.getZoomFactor(),
      { width: contentBounds.width, height: contentBounds.height },
    );
    const surfaceId = args.surfaceId;
    if (
      !isBrowserProductId(browserSessionId) ||
      typeof surfaceId !== "string" ||
      !bounds
    ) {
      throw new Error("Invalid browser surface attachment.");
    }
    return (await readyBrowserService()).attach(
      browserSessionId,
      target,
      bounds,
      surfaceId,
    );
  });
  setCommand("browser_session_detach", async (args, event) => {
    trustedBrowserWindow(event);
    const browserSessionId = args.browserSessionId;
    const surfaceId = args.surfaceId;
    if (
      !isBrowserProductId(browserSessionId) ||
      typeof surfaceId !== "string"
    ) {
      throw new Error("Invalid browser surface detachment.");
    }
    return (await readyBrowserService()).detach(browserSessionId, surfaceId);
  });
  setCommand("browser_session_park", (args, event) => {
    trustedBrowserWindow(event);
    const browserSessionId = args.browserSessionId;
    const surfaceId = args.surfaceId;
    if (
      !isBrowserProductId(browserSessionId) ||
      typeof surfaceId !== "string"
    ) {
      throw new Error("Invalid browser surface park request.");
    }
    return browserService?.park(browserSessionId, surfaceId) ?? false;
  });
  setCommand("browser_session_capture", async (args, event) => {
    trustedBrowserWindow(event);
    const browserSessionId = args.browserSessionId;
    if (!isBrowserProductId(browserSessionId)) {
      throw new Error("Invalid browser surface capture.");
    }
    return {
      dataUrl: await (await readyBrowserService()).capture(browserSessionId),
    };
  });
  setCommand("browser_session_appearance", async (args, event) => {
    trustedBrowserWindow(event);
    const browserSessionId = args.browserSessionId;
    const appearance =
      args.appearance === "system"
        ? null
        : normalizeBrowserAppearance(args.appearance);
    if (!isBrowserProductId(browserSessionId) || appearance === undefined) {
      throw new Error("Invalid browser appearance request.");
    }
    return (await readyBrowserService()).setAppearance(
      browserSessionId,
      appearance,
    );
  });
  setCommand("browser_session_close", async (args, event) => {
    trustedBrowserWindow(event);
    const browserSessionId = args.browserSessionId;
    if (!isBrowserProductId(browserSessionId)) {
      throw new Error("Invalid browser session close request.");
    }
    return (await readyBrowserService()).close(browserSessionId);
  });
  setCommand("browser_session_reveal_download", async (args, event) => {
    trustedBrowserWindow(event);
    const downloadId = args.downloadId;
    if (!isBrowserProductId(downloadId)) {
      throw new Error("Invalid browser download.");
    }
    return (await readyBrowserService()).revealDownload(downloadId);
  });
  setCommand("browser_session_sign_in", async (args, event) => {
    trustedBrowserWindow(event);
    const browserSessionId = args.browserSessionId;
    if (!isBrowserProductId(browserSessionId) || typeof args.origin !== "string") {
      throw new Error("Invalid browser sign-in.");
    }
    // Credentials are handed to the page's next sign-in challenge and never
    // logged or kept past it.
    return (await readyBrowserService()).signIn(
      browserSessionId,
      args.origin,
      args.username,
      args.password,
    );
  });
  setCommand("browser_session_continue_certificate", async (args, event) => {
    trustedBrowserWindow(event);
    const browserSessionId = args.browserSessionId;
    if (!isBrowserProductId(browserSessionId) || typeof args.url !== "string") {
      throw new Error("Invalid browser certificate request.");
    }
    return (await readyBrowserService()).continueLocalCertificate(
      browserSessionId,
      args.url,
    );
  });
  setCommand("browser_session_states", async (_args, event) => {
    trustedBrowserWindow(event);
    return (await readyBrowserService()).sessionStates();
  });
  setCommand("browser_confirmation_requests", async (_args, event) => {
    trustedBrowserWindow(event);
    return (await readyBrowserService()).confirmationRequests();
  });
  setCommand("browser_session_control", async (args, event) => {
    trustedBrowserWindow(event);
    const browserSessionId = args.browserSessionId;
    const tool = args.tool;
    if (
      !isBrowserProductId(browserSessionId) ||
      (tool !== "open" &&
        tool !== "back" &&
        tool !== "forward" &&
        tool !== "reload")
    ) {
      throw new Error("Invalid browser control request.");
    }
    const toolArguments = args.arguments;
    if (
      !toolArguments ||
      typeof toolArguments !== "object" ||
      Array.isArray(toolArguments)
    ) {
      throw new Error("Invalid browser control arguments.");
    }
    return (await readyBrowserService()).control(
      browserSessionId,
      tool,
      toolArguments as BrowserJsonValue,
    );
  });
  setCommand("browser_session_restore", async (args, event) => {
    trustedBrowserWindow(event);
    const request = parseBrowserRestoreRequest(args);
    try {
      return await (await readyBrowserService()).restore(request);
    } catch (error) {
      // Only deliberate browser copy reaches the renderer; a failed realpath
      // or Chromium error never carries host detail into the toolbar.
      throw new Error(browserErrorMessage(error));
    }
  });
  setCommand("browser_session_stop", async (args, event) => {
    trustedBrowserWindow(event);
    const browserSessionId = args.browserSessionId;
    if (!isBrowserProductId(browserSessionId)) {
      throw new Error("Invalid browser stop request.");
    }
    return (await readyBrowserService()).stopBrowserAction(browserSessionId);
  });
  setCommand("browser_session_take_over", async (args, event) => {
    trustedBrowserWindow(event);
    const browserSessionId = args.browserSessionId;
    if (!isBrowserProductId(browserSessionId)) {
      throw new Error("Invalid browser take over request.");
    }
    return (await readyBrowserService()).takeOver(browserSessionId);
  });
  setCommand("browser_session_resume", async (args, event) => {
    trustedBrowserWindow(event);
    const browserSessionId = args.browserSessionId;
    if (!isBrowserProductId(browserSessionId)) {
      throw new Error("Invalid browser resume request.");
    }
    return (await readyBrowserService()).resume(browserSessionId);
  });
  setCommand("browser_ui_preferences_update", async (args, event) => {
    trustedBrowserWindow(event);
    // An older renderer's codexNativeEnabled and navigationApproval are
    // ignored: neither has a Settings row any more.
    if (
      typeof args.browserEnabled !== "boolean" ||
      typeof args.showAgentCursor !== "boolean"
    ) {
      throw new Error("Invalid browser UI preferences.");
    }
    // Colours are optional: an older renderer sends none, and an invalid
    // pair keeps the current colours.
    const colors = normalizeBrowserAgentColors(args.colors);
    (await readyBrowserService()).setUiPreferences({
      browserEnabled: args.browserEnabled,
      showAgentCursor: args.showAgentCursor,
      ...(colors ? { colors } : {}),
    });
    return true;
  });
  // Simulator tabs: DeviceHub boots and shows simulators and shuts down idle
  // ones Zeros booted. It runs no device tools until a Simulator tab or an
  // agent asks.
  const simulators = createSimulatorRuntime({
    platform: process.platform,
    packaged: IS_PACKAGED,
    resourcesPath: process.resourcesPath,
    repoRoot: path.resolve(__dirname, ".."),
    dataDir: zerosDataDir(),
    execPath: process.execPath,
    env: process.env,
    encodeJpeg: (pixels, width, height) =>
      nativeImage.createFromBitmap(pixels, { width, height }).toJPEG(80),
    scaleScreen: (source, size) => scaleScreenImage(nativeImage, source, size),
    thumbnail: async (png) => captureThumbnail(nativeImage, png),
    // Screenshots and recordings go where Simulator.app saves them.
    downloadsDir: () => app.getPath("downloads"),
    // As with computer use, a window that mounts later reads the snapshot.
    onSnapshot: (snapshot) => {
      agentControlRuntime?.devices?.syncDevices(snapshot);
      if (getMainWindow()) emitEvent("simulator-hub-state", snapshot);
    },
    onFrame: (frame) => {
      if (getMainWindow()) emitEvent("simulator-frame", frame);
    },
    onRecordings: (snapshot) => {
      if (getMainWindow()) emitEvent("simulator-recordings", snapshot);
    },
    onRecordingEnd: (end) => {
      if (getMainWindow()) emitEvent("simulator-recording-end", end);
    },
    log: (message) => console.warn(`[Zeros] ${message}`),
  });
  simulatorRuntime = simulators;
  // Zeros computer use: app approvals, the floating control bar, the Cua
  // Driver child and the endpoint the engine forwards `zeros_computer` and
  // `zeros_device` calls to. The driver starts, and macOS is asked for
  // access, only after the user turns computer use on.
  const computerUseHome = path.join(zerosDataDir(), "computer-use");
  const loadCuaSdk = () =>
    importCuaSdk({
      packaged: IS_PACKAGED,
      resourcesPath: process.resourcesPath,
    });
  const cuaDriverExecutable = () =>
    cuaDriverBinaryPath({
      packaged: IS_PACKAGED,
      resourcesPath: process.resourcesPath,
      repoRoot: path.resolve(__dirname, ".."),
      exists: (file) => fs.existsSync(file),
    });
  const agentControl = createAgentControlRuntime({
    platform: process.platform,
    selfPid: process.pid,
    ...(process.platform === "darwin"
      ? { openUrl: (bundleId: string, url: string, signal: AbortSignal) =>
          openUrlInApp(bundleId, url, signal) }
      : {}),
    host: createCuaDriverHost({
      loadSdk: async () => {
        await fs.promises.mkdir(computerUseHome, {
          recursive: true,
          mode: 0o700,
        });
        return loadCuaSdk();
      },
      binaryPath: cuaDriverExecutable,
      hostBundleId: runningAppBundleId(process.execPath, "com.zeros"),
      home: computerUseHome,
      log: (message) => console.warn(`[Zeros] ${message}`),
    }),
    permissions: createMacComputerPermissions({
      platform: process.platform,
      systemPreferences,
      openExternal: (url) => shell.openExternal(url),
      requestWithSdk: async () => {
        (await loadCuaSdk()).requestMacOsPermissions();
      },
    }),
    createPanel: (onStop) =>
      createComputerControlPanel({
        ipc: ipcMain,
        createWindow: () => {
          // A non-activating panel floats over full-screen apps on every
          // Space without taking focus from the app being controlled.
          const panelWindow = new BrowserWindow({
            show: false,
            type: "panel",
            frame: false,
            transparent: true,
            backgroundColor: "#00000000",
            hasShadow: false,
            resizable: false,
            movable: false,
            minimizable: false,
            maximizable: false,
            fullscreenable: false,
            focusable: false,
            skipTaskbar: true,
            alwaysOnTop: true,
            webPreferences: agentControlOverlayWebPreferences(
              path.join(__dirname, "agent-control-preload.cjs"),
            ),
          });
          rendererProcessOwners.track(panelWindow.webContents, "Agent-control overlay");
          // Above the controlled app's own floating panels, below its menus.
          panelWindow.setAlwaysOnTop(true, "status");
          panelWindow.setContentProtection(true);
          panelWindow.excludedFromShownWindowsMenu = true;
          panelWindow.webContents.setWindowOpenHandler(() => ({
            action: "deny",
          }));
          panelWindow.webContents.on("will-navigate", (event) =>
            event.preventDefault(),
          );
          return panelWindow;
        },
        load: (panelWindow) =>
          isDev
            ? panelWindow.loadURL(
                new URL("/agent-control.html", DEV_URL).toString(),
              )
            : panelWindow.loadFile(
                path.join(__dirname, "..", "dist", "agent-control.html"),
              ),
        workArea: () =>
          screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
            .workArea,
        onStop,
      }),
    driverInstalled: () => cuaDriverExecutable() !== null,
    isTrustedSurfaceAvailable: () => getMainWindow() !== null,
    onConfirmationRequest: (request) => {
      const confirmationWindow = getMainWindow();
      const confirmationEpoch = browserRendererEpoch;
      void whenRendererReady().then(() => {
        // As with Browser approvals, a prompt never moves across trusted
        // renderer lifecycles; the agent can try again.
        if (
          !confirmationWindow ||
          !browserRendererEventIsCurrent({
            capturedEpoch: confirmationEpoch,
            currentEpoch: browserRendererEpoch,
            sameWindow: getMainWindow() === confirmationWindow,
          })
        ) {
          agentControl.confirmations.respond(request.id, "deny");
          return;
        }
        emitEvent("agent-control-confirmation-request", request);
      });
    },
    onConfirmationSettled: (confirmationId) => {
      emitEvent("agent-control-confirmation-settled", { confirmationId });
    },
    onComputerState: (state) => {
      // A window that mounts later reads the snapshot itself; buffering
      // this for a cold launch would only crowd out deep links.
      if (getMainWindow()) emitEvent("computer-use-state", state);
    },
    ...(process.platform === "darwin"
      ? {
          devices: {
            hub: simulators.hub,
            automation: simulators.automation,
            inspectAppBundle: simulators.inspectAppBundle,
            screen: simulators.screen,
            onState: (state) => {
              if (getMainWindow()) emitEvent("simulator-agent-state", state);
            },
            onTouch: (touch) => {
              if (getMainWindow()) emitEvent("simulator-agent-touch", touch);
            },
            onAction: (deviceId, agent, action) =>
              simulators.captures.noteAction(deviceId, agent, action),
            available: () => agentControlAvailability().simulators,
          },
        }
      : {}),
    log: (message) => console.warn(`[Zeros] ${message}`),
  });
  agentControlRuntime = agentControl;
  const agentControlReady = agentControl.ready.then((service) => {
    if (service) {
      setAgentControlServiceEnvironment({
        url: service.baseUrl,
        token: service.token,
      });
    }
  });
  setCommand("agent_control_confirmation_respond", (args, event) => {
    trustedBrowserWindow(event);
    const confirmationId = args.confirmationId;
    const decision = args.decision;
    if (
      !isBrowserProductId(confirmationId) ||
      !isAgentControlConfirmationDecision(decision)
    ) {
      throw new Error("Invalid Zeros approval response.");
    }
    return agentControl.confirmations.respond(confirmationId, decision);
  });
  setCommand("agent_control_confirmation_requests", (_args, event) => {
    trustedBrowserWindow(event);
    return agentControl.confirmations.pendingRequests();
  });
  // The renderer's Settings, held so the rollout can turn computer use off
  // and back on without waiting for the next Settings push.
  let computerPreferences: ComputerUsePreferences | null = null;
  const applyComputerPreferences = () => {
    if (!computerPreferences) return;
    agentControl.computer.setPreferences({
      ...computerPreferences,
      enabled:
        computerPreferences.enabled && agentControlAvailability().computerUse,
    });
  };
  // The trusted renderer decides which staged agent control features this
  // copy of Zeros has open. Main applies that to what it shows and runs, then
  // resolves once the engine, which admits and routes the tools, has it too.
  setCommand("agent_control_availability_update", async (args, event) => {
    trustedBrowserWindow(event);
    const availability = readAgentControlAvailability(args);
    if (!availability) throw new Error("Invalid agent control availability.");
    if (setAgentControlAvailability(availability)) {
      browserService?.refreshAgentControl();
      applyComputerPreferences();
    }
    await pushAgentControlAvailabilityToEngine();
    return true;
  });
  setCommand("computer_use_preferences_update", (args, event) => {
    trustedBrowserWindow(event);
    const preferences = readComputerUsePreferences(args);
    if (!preferences) throw new Error("Invalid computer use preferences.");
    computerPreferences = preferences;
    applyComputerPreferences();
    return true;
  });
  setCommand("computer_use_state", (_args, event) => {
    trustedBrowserWindow(event);
    return agentControl.computer.state();
  });
  setCommand("computer_use_status", (_args, event) => {
    trustedBrowserWindow(event);
    return agentControl.computerStatus();
  });
  setCommand("computer_use_permissions_request", async (_args, event) => {
    trustedBrowserWindow(event);
    return agentControl.requestComputerPermissions();
  });
  setCommand("computer_use_permissions_open", async (args, event) => {
    trustedBrowserWindow(event);
    if (!isComputerPermissionKind(args.kind)) {
      throw new Error("Invalid computer use permission.");
    }
    await agentControl.permissions.openSettings(args.kind);
    return true;
  });
  setCommand("computer_use_choose_app", async (_args, event) => {
    const window = trustedBrowserWindow(event);
    return chooseComputerApp((options) => dialog.showOpenDialog(window, options));
  });
  for (const [name, handler] of Object.entries(
    simulatorCommands({
      hub: simulators.hub,
      deviceUse: agentControl.devices,
      captures: simulators.captures,
      startDrag: (event, saved) => {
        event.sender.startDrag({
          file: saved.path,
          icon: captureDragIcon(nativeImage, saved),
        });
      },
      openAndroidStudio: async () => {
        const studio = simulators.androidStudio();
        return studio ? (await shell.openPath(studio)) === "" : false;
      },
      trust: trustedBrowserWindow,
    }),
  )) {
    setCommand(name, handler);
  }
  let startAuthSecurityMonitor = () => {};
  if (!IS_LOCAL_DEVELOPMENT) {
    installAccountStream({ emit: emitEvent, token: getAccessTokenReplacingForMain, stored: target => ({ revision: cloudCacheStoredRevision(target) }) });
    const signInNotices = new SignInNotices({
      session: getSessionUserForMain,
      show(title, body, click, closed) {
        const notification = new Notification({ title, body });
        notification.once("click", click);
        notification.once("close", closed);
        notification.show();
        return notification;
      },
      open(binding) {
        tellWindow("open-account-sessions", binding);
      },
    });
    const authSecurityMonitor = new WorkOSDesktopSecurityMonitor({
      baseUrl: controlPlaneBaseUrl(),
      fetch: controlPlaneFetch,
      getSession: getValidSessionForMain,
      clearSession: clearWorkOSSessionAfterServerRevocation,
      signInNotice(binding, payload) {
        if (process.platform !== "darwin" || !Notification.isSupported()) return;
        try { signInNotices.receive(binding, payload); }
        catch { console.warn("[notifications] Could not display a sign-in message."); }
      },
      emit: (name, payload) => {
        // Remote workspaces read the account's entitlement again; nothing else about them goes through here.
        if (remoteHostsAuthorizationSignal(name, payload))
          void remoteHostsAuthorizationChanged().catch(() => console.warn("[remote-hosts] entitlement refresh failed"));
        emitEvent(name, payload);
      },
      accountStream: accountStreamOffer,
      securityTopic: handler => accountStreamTopic("security", handler),
    });
    setCommand("auth_security_revalidate", (_args, event) => {
      trustedBrowserWindow(event);
      void authSecurityMonitor.revalidate("online", true);
      remoteHostsReachable();
      return true;
    });
    const onAuthWindowFocus = () => {
      void authSecurityMonitor.revalidate("focus");
    };
    const onSuspend = () => remoteHostsSleeping(true);
    const onAuthResume = () => {
      remoteHostsSleeping(false);
      accountStreamResumed();
      void authSecurityMonitor.revalidate("resume");
      remoteHostsReachable();
    };
    app.on("browser-window-focus", onAuthWindowFocus);
    powerMonitor.on("suspend", onSuspend);
    powerMonitor.on("resume", onAuthResume);
    const onLock = () => remoteHostsLocked(true);
    const onUnlock = () => { remoteHostsLocked(false); onAuthResume(); };
    powerMonitor.on("lock-screen", onLock);
    powerMonitor.on("unlock-screen", onUnlock);

    const disposeGithubSessionSync = onMainAuthSessionChanged(async () => {
      signInNotices.sessionChanged();
      accountStreamSessionChanged();
      void authSecurityMonitor.revalidate("session_changed", true);
      // Withdraw the previous account's App token at once; the swap below can
      // wait behind a GitHub refresh before this account's connection is ready.
      await pushGithubCredentialToEngine();
      await selectGithubAppConnectionForActiveAccount().catch((error) => {
        console.warn(`[github] account connection unavailable: ${(error as Error).message}`);
      });
      await pushGithubCredentialToEngine();
      await scheduleGithubAppRefresh();
      emitEvent("github-credential-store-changed", {});
      void syncGithubAccountConnection();
    });
    startAuthSecurityMonitor = () => authSecurityMonitor.start();
    // Dev channel and preview control plane only; inert without an assignment.
    void importDevFixtureSession(devSessionAssignment);
    app.on("will-quit", () => {
      disposeGithubSessionSync();
      signInNotices.clear();
      app.off("browser-window-focus", onAuthWindowFocus);
      powerMonitor.off("suspend", onSuspend);
      powerMonitor.off("resume", onAuthResume);
      powerMonitor.off("lock-screen", onLock);
      powerMonitor.off("unlock-screen", onUnlock);
      void authSecurityMonitor.stop();
    });
  }
  setEngineSpawnBarrier(
    Promise.all([
      githubAuthReady,
      browserReady,
      designCaptureReady,
      agentControlReady,
    ]),
  );
  // Approvals belong to the window that showed them; a closed or reloaded
  // renderer denies what it can no longer answer, and its simulator views end.
  const revokeConfirmationSurfaces = () => {
    void browserService?.revokeConfirmationSurface();
    agentControl.revokeConfirmationSurface();
    simulators.hub.stopAllViews();
  };
  const root = defaultProjectRoot();
  const engineBoot = spawnEngine(root);
  const disposeDevMainRestart = installDevMainRestartCheck({
    enabled: isDev && !IS_PACKAGED,
    port: process,
    currentRoot,
    quit: () => {
      skipQuitConfirm();
      app.quit();
    },
  });
  app.on("will-quit", disposeDevMainRestart);

  // Watchdog runs for the life of the process; shutdown() clears its
  // timer so it doesn't race the clean-quit path.
  startWatchdog();

  // Dev-only: when tsup rewrites dist-engine/cli.js we SIGTERM the
  // running engine; watchdog respawns it with the fresh code.
  startEngineCodeWatcher();

  const win = createMainWindow("launch");
  keepAwake.attachWindow(win);
  browserRendererEpoch += 1;
  setMainWindow(win);
  startAuthSecurityMonitor();
  onWindowClosed(win, () => {
    browserRendererEpoch += 1;
    revokeConfirmationSurfaces();
  });
  win.webContents.on("did-start-navigation", (details) => {
    if (shouldRevokeBrowserSurfaceForNavigation(details)) {
      browserRendererEpoch += 1;
      revokeConfirmationSurfaces();
    }
  });

  // Main-owned update checks continue even when the macOS window is closed.
  // Start only after setMainWindow so the initial event cannot pollute the
  // cold-launch deep-link buffer; the renderer also reads a status snapshot.
  setupUpdater();

  void engineBoot.then(
    (port) => console.log(`[Zeros] engine spawned on port ${port} at ${root}`),
    (err) =>
      console.error(
        `[Zeros] engine spawn failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      ),
  );

  // (dev) Live shared login: when ANOTHER worktree rewrites the shared
  // secrets.json (sign-in / sign-out / token refresh), nudge the renderer to
  // re-sync its session so "log in once, every worktree authed" applies WITHOUT a
  // reload. Only when the store is actually shared (ZEROS_SHARED_SECRETS_DIR) —
  // single-instance stable/alpha have no sibling to propagate from. See
  // apps/desktop/src/renderer/features/auth/auth-context.tsx (auth-store-changed).
  if (process.env.ZEROS_SHARED_SECRETS_DIR) {
    const disposeSecretsWatch = watchSecrets((changedAccounts) => {
      if (changedAccounts.some(account => account.startsWith("provider-accounts-") || account.startsWith("acp-provider-connections:") || ["anthropic-api-key", "openai-api-key", "cursor-api-key", "cursor-subscription", "acp-provider-connections"].includes(account))) {
        void pushProviderCredentialsToEngine().catch(() => {});
      }
      if (changedAccounts.includes("auth-session:tokens")) {
        const previous = initialMainAuthIdentity();
        const user = tryGetSessionUserForMain();
        if (user !== undefined) {
          // A sibling refresh can replace the token without changing identity.
          if (previous !== undefined && previous?.accountId === user?.accountId && previous?.sessionId === user?.sessionId)
            emitEvent("auth-store-changed", {});
          void pushGithubCredentialToEngine();
          void scheduleGithubAppRefresh();
        }
      }
      if (changedAccounts.some(isGithubCredentialAccount)) {
        void handleSharedGithubCredentialChange();
      }
    });
    app.on("will-quit", () => disposeSecretsWatch());
  }

  // User-created preview/design browser tabs remain renderer iframes and use
  // these cache/cookie commands. Conversation-owned agent Browser tabs use the
  // separate isolated WebContentsView service registered above.
  registerIframeSessionCommands({ mainWindow: win });
  attachIframePageAsks(win, isAppDocumentUrl);
  registerTabDownloadCommands({ mainWindow: win, ...pageDownloads });
  registerBrowserPreviewWindowCommands({
    mainWindow: win, isAppUrl: isAppDocumentUrl,
    onOpened: (contents) => pageDownloads.tabs.watchWindow(contents), onSend: (contents) => pageDownloads.tabs.send(contents),
  });
  registerBrowserFrameDevToolsCommand({ mainWindow: win });
  // Element picker — install/uninstall via
  // WebFrameMain.executeJavaScript + main-window region capture
  // for the picker chip's element thumbnail.
  registerIframePickerCommands({ mainWindow: win, account: getProductAccountIdForMain, onSend: (name) => pageDownloads.tabs.send(name) });

  // Dock activation and a Local chat/workspace link use the same window
  // lifecycle. Other windows (e.g. detached DevTools) are not the app window.
  const ensureMainWindow = () => {
    const existing = getMainWindow();
    if (existing) return reviveMainWindow(existing);
    // A Dock click or link during the last moment of a quit: that window would have no engine.
    if (engineStopped) return null;
    const next = createMainWindow("reopen");
    keepAwake.attachWindow(next);
    browserRendererEpoch += 1;
    setMainWindow(next);
    onWindowClosed(next, () => {
      browserRendererEpoch += 1;
      revokeConfirmationSurfaces();
    });
    next.webContents.on("did-start-navigation", (details) => {
      if (shouldRevokeBrowserSurfaceForNavigation(details)) {
        browserRendererEpoch += 1;
        revokeConfirmationSurfaces();
      }
    });
    registerIframeSessionCommands({ mainWindow: next });
    attachIframePageAsks(next, isAppDocumentUrl);
    registerTabDownloadCommands({ mainWindow: next, ...pageDownloads });
    registerBrowserPreviewWindowCommands({
      mainWindow: next, isAppUrl: isAppDocumentUrl,
      onOpened: (contents) => pageDownloads.tabs.watchWindow(contents), onSend: (contents) => pageDownloads.tabs.send(contents),
    });
    registerBrowserFrameDevToolsCommand({ mainWindow: next });
    registerIframePickerCommands({ mainWindow: next, account: getProductAccountIdForMain, onSend: (name) => pageDownloads.tabs.send(name) });
    return next;
  };
  app.on("activate", () => { ensureMainWindow(); });
  setLocalNavigationWindowOpener(() => {
    const target = ensureMainWindow();
    if (!target) return false;
    if (target.isMinimized()) target.restore();
    target.show();
    target.focus();
    return true;
  });
});

logChildProcessGone(app);
keepSimpleGraphics(app);

// Keep the app alive on macOS when all windows close (standard macOS
// behaviour — user explicitly Quits via Cmd+Q).
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

// Kill the engine child before exit. `before-quit` fires once, even
// if multiple windows close, so the shutdown is single-threaded.
let subscriptionShutdown: Promise<void> | null = null;
let subscriptionsStopped = false;
let engineStopped = false;
app.on("before-quit", (event) => {
  if (holdQuitForConfirm(event)) return;
  if (!subscriptionsStopped) {
    event.preventDefault();
    // Recordings are saved, then DeviceHub shuts down the simulators Zeros
    // booted, each waiting a few seconds at most, and agent-device's daemon
    // stops with its XCTest runners.
    const devices = simulatorRuntime;
    simulatorRuntime = null;
    // runQuitSteps: a sign-in refresh in flight stores its rotated refresh token before the app exits.
    subscriptionShutdown ??= Promise.allSettled([runQuitSteps(), stopProviderSubscriptions(), stopAntigravitySignIn(), stopCloudProviderAuth(), prepareAttachmentsForQuit(), devices?.dispose()]).then(() => {
      subscriptionsStopped = true;
      app.quit();
    });
    return;
  }
  engineStopped = true;
  shutdownSidecar();
  const capture = designCaptureService;
  designCaptureService = null;
  setDesignCaptureEnvironment(null);
  if (capture) void capture.stop().catch(() => {});
  const service = browserService;
  browserService = null;
  setBrowserServiceEnvironment(null);
  if (service) void service.stop().catch(() => {});
  // Ends any computer use, hides its bar and stops the Cua Driver child,
  // which also exits with this process if its shutdown has not finished.
  const agentControl = agentControlRuntime;
  agentControlRuntime = null;
  setAgentControlServiceEnvironment(null);
  if (agentControl) void agentControl.stop().catch(() => {});
  // Flush after sidecar shutdown so the final coalesced count reaches the log.
  flushLogStore();
});

/** The bundled agent runtimes for About Zeros; omitted when none resolve. */
function aboutRuntimeCredits(): { credits?: string } {
  const read = (resolve: () => string | null) => {
    try {
      return resolve();
    } catch {
      return null;
    }
  };
  const credits = agentRuntimeCredits({
    claude: read(() => resolveClaudeCliPaths().version),
    codex: read(() => resolveCodexCliPaths().version),
    cursor: read(resolveCursorSdkVersion),
  });
  return credits ? { credits } : {};
}
