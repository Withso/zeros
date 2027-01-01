import { resumeAfterAbortedQuit, runQuitSteps } from "./quit-barrier";
import { resumeQuitConfirm, skipQuitConfirm } from "./quit-confirm";
// electron-updater consumes ZIPs and channel metadata; DMGs are for initial installs.

import { app, autoUpdater as squirrel, net, powerMonitor } from "electron";
import { autoUpdater } from "electron-updater";
import { emitEvent } from "./ipc/events";
import type { CommandHandler } from "./ipc/router";
import { IS_PACKAGED } from "./runtime-mode";
import { channel, type Channel } from "../src/engine/runtime";
import { mergeClientUpgradeRequired, parseClientUpgradeRequired, type ClientUpgradeRequired } from "../shared/client-compatibility";
import { onClientUpgrade } from "./client-upgrade-signal";
import { installedVersion } from "./installed-version";
import { startUpdateRelaunchGuard } from "./relaunch-guard";
import type { ChildProcess } from "node:child_process";
import { accessSync, constants, readFileSync, rmSync, statfsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseUpdaterCacheDirName } from "./local-storage/updater-cache";
import { keepEarlierDownload, loadOnlyChanges, type DownloadExecutor } from "./update-changes";
import { hasPreparedUpdate, putPreparedUpdateAway } from "./prepared-update";
import { noteRestart, readRestart } from "./restart-times";
import { appIdentity } from "../src/engine/db/paths";

let wired = false;
let relaunchGuard: ChildProcess | null = null;

const CHECK_INTERVAL_MS = 5 * 60 * 1000;
const MIN_OPPORTUNISTIC_CHECK_GAP_MS = 60 * 1000;
// Fast channels publish many builds a day and every replacement is a full
// download, so a staged build waits this long before a newer one replaces it.
const STAGED_REPLACEMENT_HOLD_MS = 60 * 60 * 1000;
// GitHub Releases is the serving layer. `/releases/latest/download/<asset>`
// always resolves to whatever release is marked Latest (prereleases never
// qualify), and the rolling `alpha` tag gives the pre-release channel a stable URL.
const RELEASES = "https://github.com/Withso/zeros/releases";
// Raw feed metadata for the staged-update preflight below (no cache-busting
// query, so GitHub's CDN can serve repeated polls).
const STABLE_FEED_METADATA_URL = `${RELEASES}/latest/download/latest-mac.yml`;
const ALPHA_FEED_METADATA_URL = `${RELEASES}/download/alpha/alpha-mac.yml`;

/** Pin generic feeds per channel: the GitHub provider also accepts stable tags,
 * which may lack prerelease metadata. Feed entries and release uploads must
 * move together (check:packaging-paths); null channels must not poll.
 * ?static=1 disables the updater's noCache query so polls share a CDN key.
 * Never let a bad feed or Latest tag downgrade an installed version. */
const UPDATER_FEED_BY_CHANNEL: Record<
  Channel,
  {
    metadataUrl: string;
    url: string;
    channel: string;
    allowDowngrade: boolean;
  } | null
> = {
  // Dev never reaches the updater at all (the !IS_PACKAGED guard returns first).
  dev: null,
  alpha: {
    metadataUrl: ALPHA_FEED_METADATA_URL,
    url: `${RELEASES}/download/alpha?static=1`,
    channel: "alpha",
    allowDowngrade: false,
  },
  stable: {
    metadataUrl: STABLE_FEED_METADATA_URL,
    // Stable resolves its real feed from the baked app-update.yml rather than an
    // explicit setFeedURL; `url` here is only for the metadata preflight.
    url: `${RELEASES}/latest/download?static=1`,
    channel: "latest",
    allowDowngrade: false,
  },
};

/** `installing`: Restart was chosen and Zeros closes by itself, also while the update has to be downloaded again for it. */
type UpdaterStatusState =
  | { kind: "idle" }
  | { kind: "checking"; installing?: true }
  | { kind: "available"; version: string; notes?: string; installing?: true }
  | {
      kind: "downloading";
      version: string;
      downloaded: number;
      total?: number;
      installing?: true;
    }
  | { kind: "ready"; version: string; installing?: true; onlyByHand?: true; agentsWorking?: true }
  | { kind: "error"; message: string };

export type UpdaterStatusSnapshot = UpdaterStatusState & { revision: number; required?: ClientUpgradeRequired };

let statusRevision = 0;
let currentStatus: UpdaterStatusSnapshot = { kind: "idle", revision: 0 };
let requiredUpgrade: ClientUpgradeRequired | null = null;

export function requireClientUpgrade(value: unknown): void {
  const required = parseClientUpgradeRequired(value);
  if (!required) throw new Error("Invalid required update");
  const next = mergeClientUpgradeRequired(requiredUpgrade, required);
  if (next === requiredUpgrade) return;
  requiredUpgrade = next;
  installWhenReady = false;
  publish(currentStatus);
  if (wired) checkAutomatically("required");
}

/** Main-process menu consumers cannot subscribe to the renderer's IPC stream. */
const statusListeners = new Set<(status: UpdaterStatusSnapshot) => void>();

/** Subscribe a main-process listener to updater status changes. Returns an
 *  unsubscribe function. Pair with getUpdaterStatus() for the initial state. */
export function subscribeUpdaterStatus(
  listener: (status: UpdaterStatusSnapshot) => void,
): () => void {
  statusListeners.add(listener);
  return () => statusListeners.delete(listener);
}

export function getUpdaterStatus(): UpdaterStatusSnapshot {
  return currentStatus;
}

/** Set once electron-updater has fully downloaded an update and staged it for
 *  install. Lets updater_install choose "download" vs "restart now". */
let updateDownloaded = false;
let stagedVersion = "";
/** The verified download. Its folder is a cache that others can empty: macOS,
 * and an older Alpha, which keeps its own downloads there. */
let stagedFile: { path: string; size: number } | null = null;
let replacementHeldSince: number | null = null;

/** Set when the user clicks Install before the background download finishes —
 *  we then quitAndInstall the moment `update-downloaded` fires. */
let installWhenReady = false;
/** Set from the chosen Restart until the app quits or the install fails. When
 *  Squirrel couldn't prepare the zip before, it ingests it only now (about 9 s on
 *  a real Mac), and its failure arrives later as an error event. */
type Install = {
  ownsGuard: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  reopening?: true;
  /** A person pressed Restart, so it may still happen after another download. */
  pressed: boolean;
  at: number;
  handedOverAgain?: true;
  downloading?: true;
  downloadedAgain?: true;
};
let installing: Install | null = null;
/** Squirrel unpacks and verifies the staged download right after it arrived, so
 * that a press only has to close the app. Settles in any case. */
let preparing: Promise<void> | null = null;
/** Unpacked, an update takes about three times its download. */
const ROOM_TO_PREPARE = 4;
/** How long the chosen install may take before the app gives up and keeps
 *  running; under the relaunch guard's 120 s wait for this process to exit. */
export const INSTALL_WAIT_MS = 90_000;
/** Squirrel takes a new request only once it is done with the failed one. */
export const HAND_OVER_AGAIN_MS = 1_000;
const INSTALL_FAILED_MESSAGE = "The update couldn't be installed. Try again in a moment.";
const NEEDS_ADMINISTRATOR_MESSAGE = "An administrator of this Mac has to update Zeros.";
/** Set by an installation that failed because of it, until Zeros starts again: from then on only a press installs. */
let onlyByHand = false;

/** Version of the update currently being downloaded (download-progress events
 *  don't carry it, so capture it from update-available). */
let pendingVersion = "";

/** The staged version while a newer one is looked up. Restored only when no
 * replacement download started: starting one clears the previous zip. */
let stagedReplacementFallback = "";

type CheckResult = Awaited<ReturnType<typeof autoUpdater.checkForUpdates>>;
let checkInFlight: Promise<CheckResult> | null = null;
let lastCheckStartedAt: number | null = null;
let lastCheckSucceededAt: number | null = null;
let stagedFeedPollInFlight: Promise<void> | null = null;
let lastStagedFeedPollAt: number | null = null;
let lastStagedFeedSucceededAt: number | null = null;
let automaticCheckTimer: ReturnType<typeof setTimeout> | null = null;

interface ParsedVersion {
  core: number[];
  prerelease: Array<number | string>;
}

/** Parse the subset of SemVer used by stable and prerelease feeds. */
function parseVersion(value: string): ParsedVersion | null {
  const normalized = value.trim().replace(/^v/, "").split("+", 1)[0];
  const [corePart, prereleasePart] = normalized.split("-", 2);
  const core = corePart.split(".").map((part) => Number(part));
  if (
    core.length === 0 ||
    core.some((part) => !Number.isSafeInteger(part) || part < 0)
  ) {
    return null;
  }
  const prerelease = prereleasePart
    ? prereleasePart.split(".").map((part) => {
        const numeric = Number(part);
        return Number.isSafeInteger(numeric) && numeric >= 0 ? numeric : part;
      })
    : [];
  return { core, prerelease };
}

function compareIdentifiers(
  left: number | string,
  right: number | string,
): number {
  if (left === right) return 0;
  if (typeof left === "number" && typeof right === "string") return -1;
  if (typeof left === "string" && typeof right === "number") return 1;
  return left < right ? -1 : 1;
}

export function isVersionNewer(candidate: string, baseline: string): boolean {
  const left = parseVersion(candidate);
  const right = parseVersion(baseline);
  if (!left || !right) return false;
  const coreLength = Math.max(left.core.length, right.core.length, 3);
  for (let index = 0; index < coreLength; index += 1) {
    const comparison = (left.core[index] ?? 0) - (right.core[index] ?? 0);
    if (comparison !== 0) return comparison > 0;
  }
  if (left.prerelease.length === 0 || right.prerelease.length === 0) {
    return left.prerelease.length === 0 && right.prerelease.length > 0;
  }
  const prereleaseLength = Math.max(
    left.prerelease.length,
    right.prerelease.length,
  );
  for (let index = 0; index < prereleaseLength; index += 1) {
    const leftPart = left.prerelease[index];
    const rightPart = right.prerelease[index];
    if (leftPart === undefined || rightPart === undefined) {
      return leftPart !== undefined;
    }
    const comparison = compareIdentifiers(leftPart, rightPart);
    if (comparison !== 0) return comparison > 0;
  }
  return false;
}

/** Read just the feed's version field without asking Squirrel to check again. */
export function parseFeedVersion(metadata: string): string | null {
  const match = metadata.match(
    /^\s*version:\s*(?:"([^"]+)"|'([^']+)'|([^\s#]+))/m,
  );
  return (match?.[1] ?? match?.[2] ?? match?.[3] ?? "").trim() || null;
}

let agentsWorking = false;
export function setUpdateAgentsWorking(working: boolean): void {
  if (agentsWorking === working) return;
  agentsWorking = working;
  if (currentStatus.kind === "ready" && !currentStatus.installing)
    publish({ kind: "ready", version: currentStatus.version });
}

function publish(status: UpdaterStatusState): void {
  if (installing && status.kind !== "idle" && status.kind !== "error") status = { ...status, installing: true };
  if (status.kind === "ready" && agentsWorking) status = { ...status, agentsWorking };
  if (status.kind === "ready" && onlyByHand) status = { ...status, onlyByHand };
  currentStatus = { ...status, revision: ++statusRevision, ...(requiredUpgrade ? { required: requiredUpgrade } : {}) };
  emitEvent("updater-status", currentStatus);
  for (const listener of statusListeners) listener(currentStatus);
}

function publishUnlessReady(status: UpdaterStatusState): void {
  if (!updateDownloaded) publish(status);
}

function markUpdateStaged(version: string): void {
  stagedVersion = version || pendingVersion || stagedVersion;
  replacementHeldSince = Date.now();
  updateDownloaded = true;
  stagedReplacementFallback = "";
  publish({ kind: "ready", version: stagedVersion });
  if (installing?.downloading) {
    delete installing.downloading;
    startInstall(installing);
  } else if (installWhenReady) {
    installWhenReady = false;
    applyAndRelaunch();
  }
}

/** The size of a file whose checksum was just verified. */
function fileOf(path: unknown): typeof stagedFile {
  if (typeof path !== "string") return null;
  try { return { path, size: statSync(path).size }; } catch { return null; }
}

function stagedFileLost(): boolean {
  if (!stagedFile) return false;
  try { return statSync(stagedFile.path).size !== stagedFile.size; } catch { return true; }
}

/** The version on disk when it is newer than this running app: another person
 * on this Mac updated it. Squirrel can't install over it then, because the
 * running app no longer matches its own bundle. */
function newerOnDisk(): string | null {
  const version = installedVersion();
  return version && isVersionNewer(version, app.getVersion()) ? version : null;
}

/** Offers Restart for a newer program on disk; true when there is one, so no
 * feed needs to be asked. One below a required version is no answer: that
 * version still has to be downloaded. */
function offerNewerOnDisk(): boolean {
  const version = newerOnDisk();
  if (!version || (requiredUpgrade?.minimumVersion && isVersionNewer(requiredUpgrade.minimumVersion, version))) return false;
  if (currentStatus.kind !== "ready" || stagedVersion !== version) {
    stagedFile = null;
    markUpdateStaged(version);
  }
  return true;
}

function clearAutomaticCheckTimer(): void {
  if (automaticCheckTimer) clearTimeout(automaticCheckTimer);
  automaticCheckTimer = null;
}

/** Schedule from completion, so a slow check or an explicit manual check does
 * not make the fixed launch interval skip a genuinely due observation. */
function scheduleAutomaticCheck(): void {
  clearAutomaticCheckTimer();
  if (!wired || !updaterEnabled()) return;
  automaticCheckTimer = setTimeout(() => {
    automaticCheckTimer = null;
    checkAutomatically("interval");
  }, CHECK_INTERVAL_MS);
  automaticCheckTimer.unref?.();
}

function automaticCheckThrottled(startedAt: number | null, succeededAt: number | null): boolean {
  const now = Date.now();
  const recent = (at: number | null, gap: number) => at != null && now >= at && now - at < gap;
  return recent(startedAt, MIN_OPPORTUNISTIC_CHECK_GAP_MS) || recent(succeededAt, CHECK_INTERVAL_MS);
}

async function feedVersion(url: string): Promise<string | null> {
  const response = await net.fetch(url, { headers: { "Cache-Control": "no-cache" } });
  if (!response.ok) throw new Error(`feed metadata returned HTTP ${response.status}`);
  return parseFeedVersion(await response.text());
}

function checkForUpdatesShared(): Promise<CheckResult> {
  if (checkInFlight) return checkInFlight;
  clearAutomaticCheckTimer();
  lastCheckStartedAt = Date.now();
  const request = autoUpdater.checkForUpdates();
  checkInFlight = request;
  const clear = () => {
    if (checkInFlight !== request) return;
    checkInFlight = null;
    scheduleAutomaticCheck();
  };
  request.then(() => { lastCheckSucceededAt = Date.now(); clear(); }, clear);
  return request;
}

/** A required minimum above the staged build replaces it at once; a staged build
 * that already satisfies the requirement is about to be installed and is kept.
 * Otherwise a staged build is replaced at most once per hold. */
function stagedReplacementDue(staged: string): boolean {
  if (requiredUpgrade) {
    return Boolean(requiredUpgrade.minimumVersion && isVersionNewer(requiredUpgrade.minimumVersion, staged));
  }
  const now = Date.now();
  const since = replacementHeldSince;
  return since === null || now < since || now - since >= STAGED_REPLACEMENT_HOLD_MS;
}

/**
 * Squirrel.Mac can discard an already-staged directory when native
 * checkForUpdates runs again. Poll the tiny channel metadata first and
 * enter electron-updater only when a genuinely newer build exists. This keeps
 * Restart instant for the current staged build while still replacing it with a
 * later same-day release.
 */
function checkForNewerThanStaged(reason: string, force = false): void {
  if (
    stagedFeedPollInFlight ||
    (!force && automaticCheckThrottled(lastStagedFeedPollAt, lastStagedFeedSucceededAt)) ||
    !updateDownloaded ||
    !stagedVersion
  ) {
    // Whatever skipped this poll, the background chain keeps one next check.
    if (!stagedFeedPollInFlight && !automaticCheckTimer) scheduleAutomaticCheck();
    return;
  }
  clearAutomaticCheckTimer();
  lastStagedFeedPollAt = Date.now();
  const previousVersion = stagedVersion;
  stagedFeedPollInFlight = (async () => {
    const candidate = await feedVersion(UPDATER_FEED_BY_CHANNEL[channel()]?.metadataUrl ?? STABLE_FEED_METADATA_URL);
    if (candidate) lastStagedFeedSucceededAt = Date.now();
    if (!candidate || !isVersionNewer(candidate, previousVersion)) return;
    if (!stagedReplacementDue(previousVersion)) return;
    // A failed replacement keeps the staged build and waits a full hold again.
    replacementHeldSince = Date.now();
    // The old ready toast is no longer actionable once the replacement
    // download starts (it clears the previous zip). Hide it until that lands.
    updateDownloaded = false;
    stagedReplacementFallback = previousVersion;
    console.log(
      `[updater] newer staged candidate ${candidate} found (${reason}); replacing ${previousVersion}`,
    );
    publish({ kind: "checking" });
    try {
      const result = await checkForUpdatesShared();
      const nextVersion = result?.updateInfo?.version ?? "";
      if (
        !result?.isUpdateAvailable ||
        !isVersionNewer(nextVersion, previousVersion)
      ) {
        // Feed/provider disagreement: preserve the known-good staged update.
        stagedVersion = previousVersion;
        updateDownloaded = true;
        stagedReplacementFallback = "";
        publish({ kind: "ready", version: previousVersion });
      }
    } catch (error) {
      stagedVersion = previousVersion;
      updateDownloaded = true;
      stagedReplacementFallback = "";
      publish({ kind: "ready", version: previousVersion });
      throw error;
    }
  })()
    .catch((err) => {
      // Metadata failures are ordinary offline/background conditions. The
      // currently staged update remains untouched and ready to apply.
      console.warn(
        "[updater] staged feed poll failed:",
        err instanceof Error ? err.message : err,
      );
    })
    .finally(() => {
      stagedFeedPollInFlight = null;
      scheduleAutomaticCheck();
    });
}

/** Whether THIS build has a working auto-update source at all.
 *
 *  False for dev (nothing to update) and for any channel whose
 *  UPDATER_FEED_BY_CHANNEL entry is null — currently only dev; Alpha has a live
 *  feed. This must gate EVERY entry point, not just the scheduler: the
 *  `-c.publish.url` override bakes a channel URL into the packaged
 *  app-update.yml, so electron-updater would happily poll that prefix on its own
 *  and 404 on every attempt — the 5-minute interval plus every window focus and
 *  every power resume. Exactly the "[updater] Error" flood seen in field logs. */
function updaterEnabled(): boolean {
  return IS_PACKAGED && UPDATER_FEED_BY_CHANNEL[channel()] !== null;
}

function checkAutomatically(reason: string): void {
  if (!updaterEnabled()) return;
  // A check error would read as the install failing, and a replacement
  // download would clear the zip Squirrel is reading.
  if (installing) return;
  if (offerNewerOnDisk()) {
    if (!automaticCheckTimer) scheduleAutomaticCheck();
    return;
  }
  // The interval timer is itself the cadence: it is armed only when a check
  // completes, so its own tick is never throttled. A small wall-clock step
  // could otherwise read the tick as "too soon" and end the background chain.
  const due = reason === "required" || reason === "interval" || reason === "retry";
  if (updateDownloaded) {
    checkForNewerThanStaged(reason, due);
    return;
  }
  // A newer feed is already downloading. Let that single attempt finish before
  // considering another feed generation; once staged, the preflight above will
  // immediately notice if an even newer version appeared in the meantime.
  if (stagedReplacementFallback) {
    scheduleAutomaticCheck();
    return;
  }
  if (checkInFlight) return;
  if (!due && automaticCheckThrottled(lastCheckStartedAt, lastCheckSucceededAt)) {
    // A throttled focus/resume leaves the next automatic check scheduled.
    if (!automaticCheckTimer) scheduleAutomaticCheck();
    return;
  }
  console.log(`[updater] automatic check (${reason})`);
  void checkForUpdatesShared().catch((err) => {
    // Offline/feed failures are expected background conditions. The updater's
    // error event logs the detail; retain any already-staged update status.
    // A network failure is already that one line.
    if (isTransientNetworkError(err)) return;
    console.warn(
      "[updater] automatic check failed:",
      err instanceof Error ? err.message : err,
    );
  });
}

const TRANSIENT_NETWORK_ERROR =
  /net::ERR_(?:NETWORK_CHANGED|INTERNET_DISCONNECTED|NAME_NOT_RESOLVED|NAME_RESOLUTION_FAILED|ADDRESS_UNREACHABLE|NETWORK_IO_SUSPENDED|CONNECTION_(?:RESET|REFUSED|CLOSED|ABORTED|TIMED_OUT|FAILED)|TIMED_OUT|PROXY_CONNECTION_FAILED|NETWORK_ACCESS_DENIED)\b/;
const TRANSIENT_NETWORK_CODES = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "ENETUNREACH",
  "ENETDOWN",
  "EHOSTUNREACH",
]);

/** True for an updater failure caused by the network itself (offline, a Wi-Fi
 * or VPN change, DNS). The scheduler retries on its own, so one warning is
 * enough; a stack trace at error level only buries real failures. Exported for
 * tests. */
export function isTransientNetworkError(err: unknown): boolean {
  if (typeof err === "string") return TRANSIENT_NETWORK_ERROR.test(err);
  if (!err || typeof err !== "object") return false;
  const { code, message } = err as { code?: unknown; message?: unknown };
  if (typeof code === "string" && TRANSIENT_NETWORK_CODES.has(code)) return true;
  return typeof message === "string" && TRANSIENT_NETWORK_ERROR.test(message);
}

/** True when an updater failure is the staging extraction running out of disk
 *  space. electron-updater surfaces Squirrel's ditto failure as a plain Error
 *  whose message ends in macOS's "No space left on device"; Node-level ENOSPC
 *  carries the code instead. Exported for tests. */
const DISK_FULL_MESSAGE =
  "There isn't enough free disk space to install it. " +
  "Free up some space and the update will retry automatically.";

export function isDiskFullError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const { code, message } = err as { code?: unknown; message?: unknown };
  if (code === "ENOSPC") return true;
  return (
    typeof message === "string" &&
    (message.includes("ENOSPC") || message.includes("No space left on device"))
  );
}

/** Whether this account may not write where the app lies, as in /Applications without an administrator's rights. macOS asks for an
 * administrator then, and without one the installation fails, however often it is tried. */
export function needsAdministrator(executable = process.execPath): boolean {
  const app = /^(\/.+?\.app)\//.exec(executable)?.[1];
  if (process.platform !== "darwin" || !app) return false;
  try {
    accessSync(dirname(app), constants.W_OK);
    return false;
  } catch (error) {
    return ["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "");
  }
}

/** Apply an already-staged update now (quit → replace → relaunch). Returns
 *  false when nothing is staged — callers with a UI affordance (the app menu's
 *  "Restart to Update" item) only appear in the ready state, so false means a
 *  stale click raced a state change and should do nothing. */
export function installStagedUpdate(): boolean {
  logRestartChosen();
  if (installing) return true;
  if (!updateDownloaded) return false;
  if (requiredUpgrade?.minimumVersion && isVersionNewer(requiredUpgrade.minimumVersion, stagedVersion)) return false;
  applyAndRelaunch();
  return true;
}

/** The press itself, so that a log tells it from what came of it. */
function logRestartChosen(): void {
  console.log(`[updater] restart chosen: ${updateDownloaded ? `${stagedVersion} is ready` : `${pendingVersion || "an update"} is still downloading`}`);
}

function armRelaunchGuard(reopen = false): ChildProcess | null {
  if (relaunchGuard && !reopen) return relaunchGuard;
  const guard = startUpdateRelaunchGuard({ reopen });
  if (!guard) return null;
  relaunchGuard?.kill();
  relaunchGuard = guard;
  guard.once("exit", () => {
    if (relaunchGuard === guard) relaunchGuard = null;
  });
  return guard;
}

/** Run quitAndInstall off the current event-loop tick (electron-updater's own
 *  guidance — calling it synchronously inside an event handler can race the
 *  download cleanup). isForceRunAfter relaunches into the new version. */
function applyAndRelaunch(pressed = true): void {
  // A second Restart during the quit steps or Squirrel's ingest is the same
  // install: another quitAndInstall would start a second native fetch.
  if (installing) return;
  installing = { ownsGuard: false, timer: null, pressed, at: Date.now() };
  publish({ kind: "ready", version: stagedVersion });
  startInstall(installing);
}

/** Starts at most one native fetch: Squirrel refuses a second one while it runs. */
function prepareInstall(): void {
  const file = stagedFile;
  // Squirrel would ask for an administrator's password out of nowhere.
  if (installing || !file || needsAdministrator()) return;
  try {
    const { bavail, bsize } = statfsSync(dirname(file.path));
    if (bavail * bsize < file.size * ROOM_TO_PREPARE) return console.log("[updater] too little disk space to prepare the update before Restart");
  } catch { return; }
  const before = preparing, mine = (async () => {
    await before;
    if (installing || stagedFile !== file) return;
    const began = Date.now();
    const failed = await new Promise<boolean>((resolve) => {
      const done = () => end(false), error = () => end(true);
      function end(value: boolean): void {
        squirrel.removeListener("update-downloaded", done);
        squirrel.removeListener("error", error);
        resolve(value);
      }
      squirrel.on("update-downloaded", done);
      squirrel.on("error", error);
      try { squirrel.checkForUpdates(); } catch { end(true); }
    });
    // The error event has logged why. A press then hands the file over as if nothing had been tried.
    if (failed) await new Promise((resolve) => setTimeout(resolve, HAND_OVER_AGAIN_MS));
    else console.log(`[updater] prepared ${stagedVersion} in ${((Date.now() - began) / 1000).toFixed(1)} s`);
  })().finally(() => { if (preparing === mine) preparing = null; });
  preparing = mine;
}

const installerFolder = () => join(homedir(), "Library", "Caches", `${appIdentity()}.ShipIt`);
/** electron-updater with its own note that quitAndInstall needs no hand-over any more. */
const handedOver = () => autoUpdater as unknown as { squirrelDownloadedUpdate?: boolean };

/** Whether Squirrel has the staged version unpacked, now that it is needed. */
function isPrepared(): boolean {
  const library = handedOver();
  if (library.squirrelDownloadedUpdate && !hasPreparedUpdate(installerFolder())) library.squirrelDownloadedUpdate = false;
  return library.squirrelDownloadedUpdate === true;
}

function startInstall(started: Install): void {
  setImmediate(() => { void start(); });
  async function start(): Promise<void> {
    if (preparing) {
      boundInstall(started);
      await preparing;
    }
    if (installing !== started) return;
    // First the quit steps (a refresh in flight stores its rotated refresh token), each bounded.
    await runQuitSteps();
    install();
  }
  function install(): void {
    if (installing !== started || reopenNewerOnDisk(started)) return;
    if (!isPrepared() && stagedFileLost()) {
      downloadAgain(started);
      return;
    }
    guardInstall(started);
    try {
      skipQuitConfirm();
      autoUpdater.quitAndInstall(false, true);
    } catch (err) {
      abortInstall(err instanceof Error ? err.message : String(err));
    }
  }
}

function guardInstall(install: Install): void {
  dropGuard(install);
  const armedEarlier = relaunchGuard !== null;
  const guard = armRelaunchGuard();
  install.ownsGuard = !!guard && !armedEarlier;
  boundInstall(install);
}

function dropGuard(install: Install): void {
  if (install.timer) clearTimeout(install.timer);
  install.timer = null;
  if (!install.ownsGuard || !relaunchGuard) return;
  relaunchGuard.kill();
  relaunchGuard = null;
  install.ownsGuard = false;
}

/** The staged file is gone or cut short. Handing it over would only fail: the
 * local server sends nothing, and Squirrel gives up when that connection ends. */
function downloadAgain(install: Install): void {
  if (install.downloadedAgain) {
    failInstall(INSTALL_FAILED_MESSAGE);
    return;
  }
  console.warn(`[updater] the downloaded file of ${stagedVersion} is gone: downloading it again`);
  install.downloadedAgain = true;
  dropGuard(install);
  // The app stays in use meanwhile, so nothing of the quit holds yet.
  resumeAfterAbortedQuit();
  resumeQuitConfirm();
  // electron-updater takes any file of that name for the finished download.
  if (stagedFile) rmSync(stagedFile.path, { force: true });
  stagedFile = null;
  updateDownloaded = false;
  if (install.pressed) install.downloading = true;
  // Nobody waits for a restart that Zeros chose itself. It is offered again and has to find the app idle again.
  else installing = null;
  publish({ kind: "checking" });
  void checkForUpdatesShared().then((result) => {
    if (!result?.isUpdateAvailable && installing === install && install.downloading) abortInstall(INSTALL_FAILED_MESSAGE);
  }, () => { /* the error event ends the install */ });
}

/** One failed hand-over costs no second press: once more, with the same file.
 * An administrator would have to type the password again, so not there. */
function handOverAgain(install: Install): boolean {
  if (install.handedOverAgain || needsAdministrator()) return false;
  install.handedOverAgain = true;
  if (stagedFileLost()) {
    downloadAgain(install);
    return true;
  }
  console.warn("[updater] the installer lost the update: handing it over once more");
  dropGuard(install);
  install.timer = setTimeout(() => {
    if (installing !== install) return;
    guardInstall(install);
    // quitAndInstall still waits for the installer; a second call would close the app twice.
    try { squirrel.checkForUpdates(); } catch (err) { failInstall(err instanceof Error ? err.message : String(err)); }
  }, HAND_OVER_AGAIN_MS);
  return true;
}

function boundInstall(install: Install): void {
  if (install.timer) clearTimeout(install.timer);
  install.timer = setTimeout(() => {
    if (installing === install) failInstall(INSTALL_FAILED_MESSAGE);
  }, INSTALL_WAIT_MS);
  install.timer.unref?.();
}

/** With a newer program on disk there is nothing to install: close, and open
 * that one. False without one, or when nothing could wait to open it. */
function reopenNewerOnDisk(install: Install): boolean {
  const version = newerOnDisk();
  if (!version || !armRelaunchGuard(true)) return false;
  console.log(`[updater] ${version} is already on disk: reopening instead of installing`);
  install.ownsGuard = true;
  install.reopening = true;
  boundInstall(install);
  skipQuitConfirm();
  app.quit();
  return true;
}

/** The installer failed or never finished after quitAndInstall: check again at
 *  once, which re-verifies the cached zip, so Restart is offered again. */
function failInstall(message: string): void {
  updateDownloaded = false;
  if (message === INSTALL_FAILED_MESSAGE && needsAdministrator()) {
    onlyByHand = true;
    message = NEEDS_ADMINISTRATOR_MESSAGE;
  }
  abortInstall(message);
  checkAutomatically("retry");
}

/** The chosen install could not finish: the app keeps running and says why. */
function abortInstall(message: string): void {
  if (installing) dropGuard(installing);
  installing = null;
  console.warn("[updater] install failed:", message);
  // What paused for this quit (a sign-in refresh) resumes.
  resumeAfterAbortedQuit();
  resumeQuitConfirm();
  publish({ kind: "error", message });
}

/** The file name of the download kept for the next one, when this process kept it. */
let earlierDownload: string | null = null;

/** electron-updater's own folder, one for each app. */
function updatesFolder(): string | null {
  try {
    const name = parseUpdaterCacheDirName(readFileSync(join(process.resourcesPath, "app-update.yml"), "utf8"));
    return name && join(homedir(), "Library", "Caches", name);
  } catch { return null; }
}

/** electron-updater empties its folder before a new download, right after it found one. */
function keepEarlier(wanted: readonly string[]): void {
  const folder = updatesFolder();
  if (folder) earlierDownload = keepEarlierDownload(folder, wanted) ?? earlierDownload;
}

function reuseEarlierDownload(): void {
  // Not in electron-updater's types. Without it every download is a whole one.
  const executor = (autoUpdater as unknown as { httpExecutor?: DownloadExecutor | null }).httpExecutor;
  if (!executor) return;
  loadOnlyChanges(executor, {
    fetch: (url, init) => net.fetch(url, init),
    address: finalAddress,
    earlierMapUrl() {
      const version = earlierDownload && /-(\d+\.\d+\.\d+(?:-alpha\.\d+)?)-arm64-mac\.zip$/.exec(earlierDownload)?.[1];
      if (!version) return null;
      return `${RELEASES}/download/${channel() === "stable" ? `v${version}` : channel()}/${encodeURIComponent(earlierDownload!)}.blockmap`;
    },
  });
}

/** Where a release link finally leads. net.fetch follows it without saying so, and
 * every range would ask GitHub again. */
function finalAddress(url: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let address = url;
    const request = net.request({ url, redirect: "manual", headers: { Range: "bytes=0-0" } });
    request.on("redirect", (_status, _method, next) => { address = next; request.followRedirect(); });
    request.on("response", (response) => {
      request.abort();
      if (response.statusCode === 206) resolve(address);
      else reject(new Error(`the release answered with HTTP ${response.statusCode}`));
    });
    request.on("error", reject);
    request.end();
  });
}

export function setupUpdater(): void {
  if (wired) return;
  wired = true;

  // Dev / unpackaged builds, and any channel with no feed: no
  // meaningful update source, so wire NOTHING — no interval, no focus/resume
  // triggers, no event handlers. One info line so a field log says why the app
  // never self-updates, instead of leaving it a mystery.
  if (!updaterEnabled()) {
    if (IS_PACKAGED) {
      console.log(
        `[updater] channel "${channel()}" has no update feed — self-update disabled ` +
          `(install manually from the GitHub prerelease)`,
      );
    }
    return;
  }

  // Route electron-updater's own logging (checking / found / downloading /
  // staged / errors) through the main-process console, which setupLogFile
  // mirrors to ~/Library/Logs/<app>/main.log. Without this the updater logs at
  // info level via its default `console` logger — and console.info isn't
  // captured in packaged builds, so a stuck/failing updater left no trace.
  // console.log / console.error are the patched, file-backed methods.
  autoUpdater.logger = {
    info: (m) => console.log("[updater]", m),
    warn: (m) => console.error("[updater] WARN", m),
    // The "error" event below records a network failure once as a warning.
    error: (m) => {
      if (isTransientNetworkError(m)) return;
      console.error(
        "[updater]",
        m instanceof Error ? (m.stack ?? m.message) : m,
      );
    },
    debug: (m) => console.log("[updater:debug]", m),
  };

  // Download in the background as soon as a newer version is found; it installs
  // only when the person chooses Restart (or the restart preference they set).
  autoUpdater.autoDownload = true;
  // electron-updater's own differential download makes multi-range requests, which
  // the release CDN rejects (HTTP 501), and keeps a second copy of every zip.
  // update-changes.ts loads the changed parts in its place.
  autoUpdater.disableDifferentialDownload = true;
  reuseEarlierDownload();
  // An update is put in only after a chosen Restart. Squirrel.Mac would do it with
  // whatever it has prepared when the app ends, so any other quit puts that away.
  // electron-updater keeps out of it: prepareInstall decides when Squirrel gets the zip.
  autoUpdater.autoInstallOnAppQuit = false;
  const folder = updatesFolder();
  const restart = folder && readRestart(folder, app.getVersion());
  if (restart) console.log(`[updater] ${restart}`);
  app.on("will-quit", () => {
    if (installing && !installing.reopening) {
      if (folder) noteRestart(folder, { from: app.getVersion(), pressed: installing.at, ended: Date.now() });
      return;
    }
    try { if (putPreparedUpdateAway(installerFolder())) console.log("[updater] quit without Restart: the update stays for the next time"); }
    catch (error) { console.warn("[updater] the prepared update couldn't be put away:", error); }
  });

  // Point the updater at THIS build's channel feed. Dev never reaches here (the
  // !IS_PACKAGED guard above returns first). The channel is seeded into
  // process.env by main.ts.
  // Feed + downgrade policy come from UPDATER_FEED_BY_CHANNEL (see its doc block
  // for the per-channel rationale). Non-stable channels point the GENERIC provider
  // at their rolling release tag: it fetches <url>/<channel>-mac.yml and resolves
  // the zip filenames inside it against the same base — exactly the assets each
  // release workflow uploads, and nothing else. electron-updater's GitHub PROVIDER
  // remains unusable for this: its channel filter also accepts stable tags, so it
  // 404s on alpha-mac.yml under a stable tag and, with allowDowngrade, tries to swap
  // Alpha for the older prod build.
  const feed = UPDATER_FEED_BY_CHANNEL[channel()];
  if (feed && channel() !== "stable") {
    autoUpdater.setFeedURL({
      provider: "generic",
      url: feed.url,
      channel: feed.channel,
    });
  }
  // Stable deliberately keeps the baked app-update.yml as its feed source, so only
  // the downgrade policy is applied here.
  autoUpdater.allowDowngrade = feed?.allowDowngrade ?? true;

  autoUpdater.on("checking-for-update", () =>
    publishUnlessReady({ kind: "checking" }),
  );

  autoUpdater.on("update-available", (info) => {
    pendingVersion = info?.version ?? "";
    keepEarlier((info?.files ?? []).map((file) => file.sha512));
    publishUnlessReady({
      kind: "available",
      version: pendingVersion,
      notes:
        typeof info?.releaseNotes === "string" ? info.releaseNotes : undefined,
    });
    // autoDownload=true → electron-updater starts the download itself; the
    // download-progress / update-downloaded events below drive the pill.
  });

  autoUpdater.on("update-not-available", () => {
    if (installing) return;
    publishUnlessReady({ kind: "idle" });
  });

  autoUpdater.on("download-progress", (p) => {
    publishUnlessReady({
      kind: "downloading",
      version: pendingVersion,
      downloaded: typeof p?.transferred === "number" ? p.transferred : 0,
      total: typeof p?.total === "number" ? p.total : undefined,
    });
  });

  // The zip is downloaded and its checksum verified. On macOS, Squirrel ingests
  // it from electron-updater's loopback proxy.
  autoUpdater.on("update-downloaded", (info) => {
    stagedFile = fileOf(info?.downloadedFile);
    // What Squirrel may have prepared is an earlier version.
    handedOver().squirrelDownloadedUpdate = false;
    markUpdateStaged(info?.version ?? pendingVersion);
    prepareInstall();
  });

  autoUpdater.on("error", (err) => {
    // Background check/download failures are noisy but non-fatal — log and stay
    // idle rather than flashing a red Retry pill the user can't act on. Common
    // causes: 404 before first release, offline, rate-limited.
    console.warn("[updater] error:", err?.message ?? err);
    // Nothing depends on it yet, and a Restart that waits for it goes on without it.
    if (preparing && updateDownloaded) return;
    if (installing) {
      if (installing.reopening || reopenNewerOnDisk(installing)) return;
      const message = isDiskFullError(err) ? DISK_FULL_MESSAGE : INSTALL_FAILED_MESSAGE;
      // The next automatic check downloads it, as after any failed download.
      if (installing.downloading) abortInstall(message);
      else if (message === DISK_FULL_MESSAGE || !handOverAgain(installing)) failInstall(message);
      return;
    }
    if (!updateDownloaded) {
      installWhenReady = false;
      // A replacement download that started has already cleared the previous
      // zip, so nothing is ready until the next check downloads again.
      stagedReplacementFallback = "";
      if (isDiskFullError(err)) {
        // The one background failure that is NOT transient noise: Squirrel's
        // staging extraction hit ENOSPC. It recurs on every retry until the
        // user frees disk space, and swallowing it as `idle` left installs
        // stranded on old builds for days with zero signal (field incident,
        // 2026-08-06). Publish an actionable error so the renderer can say
        // "free up disk space" once; the scheduler keeps retrying regardless.
        publish({ kind: "error", message: DISK_FULL_MESSAGE });
      } else {
        publish({ kind: "idle" });
      }
    }
  });

  // Main-process ownership means updates keep arriving even if all macOS
  // windows are closed. Focus/resume catches sleep or a long offline interval;
  // successful checks stay fresh for five minutes, failed checks can retry on
  // focus after one minute. The completion schedules one next automatic check.
  app.on("browser-window-focus", () => checkAutomatically("focus"));
  powerMonitor.on("resume", () => checkAutomatically("resume"));
  checkAutomatically("launch");
}


/** Check for updates. Returns lightweight metadata so the renderer can react
 *  immediately when a new version is live; the event stream drives the
 *  download/ready progress.
 *
 *  Contract with the renderer's "Check for Updates" menu handler:
 *    metadata  → an update IS available for this build (toast re-surfaces)
 *    null      → genuinely up to date ("You're up to date!" toast)
 *    throws    → the CHECK failed (offline, feed unreachable) — propagate so
 *                the renderer shows its error toast instead of a false "up to
 *                date". The main-owned scheduler catches its own failures, so
 *                letting this reject never surfaces UI for an unattended check. */
export const updaterCheck: CommandHandler = async () => {
  // Feedless channels return null, i.e. "no update available" —
  // the same shape as an up-to-date stable. Polling here would 404 against a
  // prefix that was never populated.
  if (!updaterEnabled()) return null;
  if (installing || offerNewerOnDisk()) return { version: stagedVersion };
  // Never re-run Squirrel for the same staged update. The main scheduler's
  // metadata preflight independently notices and downloads a newer release.
  if (updateDownloaded && requiredUpgrade?.minimumVersion && isVersionNewer(requiredUpgrade.minimumVersion, stagedVersion)) {
    checkForNewerThanStaged("required", true);
    await stagedFeedPollInFlight;
  }
  if (updateDownloaded) {
    if (requiredUpgrade && currentStatus.kind === "error") publish({ kind: "ready", version: stagedVersion });
    return { version: stagedVersion };
  }
  const result = await checkForUpdatesShared();
  if (!result?.updateInfo || !result.isUpdateAvailable) {
    return updateDownloaded ? { version: stagedVersion } : null;
  }
  return {
    version: result.updateInfo.version,
    notes:
      typeof result.updateInfo.releaseNotes === "string"
        ? result.updateInfo.releaseNotes
        : undefined,
  };
};

/** "Install" the available update. If it's already staged → quit, replace
 *  in place, and relaunch. If the background download is still running → mark it
 *  to install the moment it finishes. The normal renderer calls this only from
 *  the ready toast; the latch is defensive for older clients. */
export const updaterInstall: CommandHandler = async (args) => {
  if (args.requireReady !== undefined && typeof args.requireReady !== "boolean") throw new Error("Invalid update restart request");
  if (!updaterEnabled()) return;
  if (args.whenIdle === true && agentsWorking) return;
  logRestartChosen();
  if (installing) return;
  if (!updateDownloaded && (requiredUpgrade || args.requireReady === true)) throw new Error("The update must be staged before restarting");
  if (updateDownloaded && requiredUpgrade?.minimumVersion && isVersionNewer(requiredUpgrade.minimumVersion, stagedVersion)) throw new Error("A compatible update must be staged before restarting");
  if (updateDownloaded) {
    applyAndRelaunch(args.whenIdle !== true);
    return;
  }
  // Not staged yet (still in flight via autoDownload). Arm the
  // install-on-ready latch and reflect progress; the update-downloaded handler
  // will relaunch. Also kick a download in case autoDownload was bypassed.
  installWhenReady = true;
  publishUnlessReady({
    kind: "downloading",
    version: pendingVersion,
    downloaded: 0,
  });
  try {
    await autoUpdater.downloadUpdate();
  } catch (err) {
    // A download already in progress rejects here — that's fine, the latch
    // still fires on update-downloaded. Only surface genuine failures.
    console.warn(
      "[updater] downloadUpdate:",
      err instanceof Error ? err.message : err,
    );
  }
};

/** Subscribe-then-snapshot renderer handshake. Events can be dropped while no
 * window exists; this monotonic snapshot makes the current staged state exact. */
export const updaterStatus: CommandHandler = () => currentStatus;
/** Seconds since the last keyboard, mouse or trackpad input anywhere on the Mac. */
export const systemIdleTime: CommandHandler = () => powerMonitor.getSystemIdleTime();
export const updaterRequire: CommandHandler = (args) => requireClientUpgrade(args);

/** Explicit process relaunch. Kept for any caller that still needs an in-place
 *  restart after external state change. */
export const processRelaunch: CommandHandler = () => {
  if (updateDownloaded) {
    applyAndRelaunch();
    return;
  }
  app.relaunch();
  skipQuitConfirm();
  // app.exit bypasses before-quit, orphaning the engine. A clean quit is still
  // immediate here: the sidecar shutdown only signals its process tree and does
  // not await it.
  app.quit();
};

// Registered after every module binding above is initialized, so a buffered
// early answer can be applied safely.
onClientUpgrade(requireClientUpgrade);
