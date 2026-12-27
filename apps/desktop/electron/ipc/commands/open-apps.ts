// Only main may choose an application path. The renderer names a fixed or
// picker-approved ID and supplies a separately validated document target.
import { randomUUID } from "node:crypto";
import { dialog } from "electron";
import { NativeCommandError } from "@zeros/protocol/native-error";
import type { DetectedOpenApp, OpenAppChoice, OpenAppKind } from "../../../shared/open-apps";
import { changeOpenApps, MAX_ADDED_APPS, savedOpenApps, validBundleId, type SavedOpenApp } from "../../open-apps-store";
import { pickApplication } from "./app-picker";
import { execFile, spawn } from "node:child_process";
import { withoutLocalDevelopment } from "../../../src/engine/env/local-development";
import { existsSync, statSync } from "node:fs";
import { access, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CommandHandler } from "../router";
import { APPLESCRIPT_ESC, requireAppDirectory, resolveWorkspaceItem } from "./shell";

export type { DetectedOpenApp } from "../../../shared/open-apps";

interface OpenAppSpec {
  id: string;
  name: string;
  kind: OpenAppKind;
  /** .app bundle names probed under /Applications + ~/Applications. */
  bundleNames?: string[];
  /** Absolute .app paths probed as-is (system apps live outside /Applications). */
  fixedPaths?: string[];
  /** Spotlight fallback — bundle ids probed via mdfind when no name hit
   *  (covers apps installed to non-standard locations). */
  bundleIds?: string[];
  /** CLI binary name (kind "cli") — probed on PATH + well-known bin dirs.
   *  Launched inside Terminal.app at the target directory. */
  binary?: string;
  /** Terminals and Git clients take a folder, never a file: a selected file
   *  opens its folder, like Terminal. */
  folderOnly?: boolean;
}

/** Registry order == menu order: Finder first, IDEs in the middle,
 *  Terminal last (the renderer appends its own Copy-path row). */
const OPEN_APPS: OpenAppSpec[] = [
  {
    id: "finder",
    name: "Finder",
    kind: "system",
    fixedPaths: ["/System/Library/CoreServices/Finder.app"],
    bundleIds: ["com.apple.finder"],
  },
  {
    id: "cursor",
    name: "Cursor",
    kind: "ide",
    bundleNames: ["Cursor.app"],
    bundleIds: ["com.todesktop.230313mzl4w4u92"],
  },
  {
    id: "vscode",
    name: "VS Code",
    kind: "ide",
    bundleNames: ["Visual Studio Code.app"],
    bundleIds: ["com.microsoft.VSCode"],
  },
  {
    id: "vscode-insiders",
    name: "VS Code Insiders",
    kind: "ide",
    bundleNames: ["Visual Studio Code - Insiders.app"],
    bundleIds: ["com.microsoft.VSCodeInsiders"],
  },
  // https://github.com/VSCodium/vscodium/blob/master/prepare_vscode.sh
  {
    id: "vscodium",
    name: "VSCodium",
    kind: "ide",
    bundleNames: ["VSCodium.app"],
    bundleIds: ["com.vscodium"],
  },
  {
    id: "windsurf",
    name: "Windsurf",
    kind: "ide",
    bundleNames: ["Windsurf.app"],
    bundleIds: ["com.exafunction.windsurf"],
  },
  {
    id: "antigravity",
    name: "Antigravity",
    kind: "ide",
    bundleNames: ["Antigravity.app"],
    bundleIds: ["com.google.antigravity"],
  },
  {
    id: "zed",
    name: "Zed",
    kind: "ide",
    bundleNames: ["Zed.app", "Zed Preview.app"],
    bundleIds: ["dev.zed.Zed", "dev.zed.Zed-Preview"],
  },
  {
    id: "sublime-text",
    name: "Sublime Text",
    kind: "ide",
    bundleNames: ["Sublime Text.app"],
    bundleIds: ["com.sublimetext.4", "com.sublimetext.3"],
  },
  {
    id: "nova",
    name: "Nova",
    kind: "ide",
    bundleNames: ["Nova.app"],
    bundleIds: ["com.panic.Nova"],
  },
  {
    id: "intellij-idea",
    name: "IntelliJ IDEA",
    kind: "ide",
    bundleNames: ["IntelliJ IDEA.app", "IntelliJ IDEA Ultimate.app", "IntelliJ IDEA CE.app"],
    bundleIds: ["com.jetbrains.intellij", "com.jetbrains.intellij.ce"],
  },
  {
    id: "webstorm",
    name: "WebStorm",
    kind: "ide",
    bundleNames: ["WebStorm.app"],
    bundleIds: ["com.jetbrains.WebStorm"],
  },
  {
    id: "pycharm",
    name: "PyCharm",
    kind: "ide",
    bundleNames: ["PyCharm.app", "PyCharm Professional Edition.app", "PyCharm CE.app", "PyCharm Community Edition.app"],
    bundleIds: ["com.jetbrains.pycharm", "com.jetbrains.pycharm.ce"],
  },
  {
    id: "goland",
    name: "GoLand",
    kind: "ide",
    bundleNames: ["GoLand.app"],
    bundleIds: ["com.jetbrains.goland"],
  },
  // https://github.com/Homebrew/homebrew-cask/blob/HEAD/Casks/r/rider.rb
  {
    id: "rider",
    name: "Rider",
    kind: "ide",
    bundleNames: ["Rider.app"],
    bundleIds: ["com.jetbrains.rider"],
  },
  // https://github.com/Homebrew/homebrew-cask/blob/HEAD/Casks/p/phpstorm.rb
  {
    id: "phpstorm",
    name: "PhpStorm",
    kind: "ide",
    bundleNames: ["PhpStorm.app"],
    bundleIds: ["com.jetbrains.PhpStorm"],
  },
  // https://github.com/Homebrew/homebrew-cask/blob/HEAD/Casks/d/datagrip.rb
  {
    id: "datagrip",
    name: "DataGrip",
    kind: "ide",
    bundleNames: ["DataGrip.app"],
    bundleIds: ["com.jetbrains.datagrip"],
  },
  {
    id: "android-studio",
    name: "Android Studio",
    kind: "ide",
    bundleNames: ["Android Studio.app", "Android Studio Preview.app"],
    bundleIds: ["com.google.android.studio", "com.google.android.studio-EAP"],
  },
  {
    id: "xcode",
    name: "Xcode",
    kind: "ide",
    bundleNames: ["Xcode.app", "Xcode-beta.app"],
    bundleIds: ["com.apple.dt.Xcode"],
  },
  {
    id: "devin",
    name: "Devin Desktop",
    kind: "ide",
    bundleNames: ["Devin.app", "Devin Desktop.app"],
    bundleIds: ["ai.cognition.devin", "com.cognition.devin"],
  },
  {
    id: "opencode",
    name: "opencode",
    kind: "cli",
    // A desktop build may exist on some machines; prefer it when present,
    // else fall back to the CLI-in-Terminal launch.
    bundleNames: ["OpenCode.app"],
    bundleIds: ["ai.opencode.desktop"],
    binary: "opencode",
  },
  {
    id: "iterm",
    name: "iTerm",
    kind: "ide",
    bundleNames: ["iTerm.app"],
    bundleIds: ["com.googlecode.iterm2"],
    folderOnly: true,
  },
  {
    id: "warp",
    name: "Warp",
    kind: "ide",
    bundleNames: ["Warp.app"],
    bundleIds: ["dev.warp.Warp-Stable"],
    folderOnly: true,
  },
  {
    id: "ghostty",
    name: "Ghostty",
    kind: "ide",
    bundleNames: ["Ghostty.app"],
    bundleIds: ["com.mitchellh.ghostty"],
    folderOnly: true,
  },
  {
    id: "github-desktop",
    name: "GitHub Desktop",
    kind: "ide",
    bundleNames: ["GitHub Desktop.app"],
    bundleIds: ["com.github.GitHubClient"],
    folderOnly: true,
  },
  {
    id: "fork",
    name: "Fork",
    kind: "ide",
    bundleNames: ["Fork.app"],
    bundleIds: ["com.DanPristupov.Fork"],
    folderOnly: true,
  },
  {
    id: "sourcetree",
    name: "Sourcetree",
    kind: "ide",
    bundleNames: ["Sourcetree.app"],
    bundleIds: ["com.torusknot.SourceTreeNotMAS"],
    folderOnly: true,
  },
  {
    id: "tower",
    name: "Tower",
    kind: "ide",
    bundleNames: ["Tower.app"],
    bundleIds: ["com.fournova.Tower3"],
    folderOnly: true,
  },
  {
    id: "terminal",
    name: "Terminal",
    bundleIds: ["com.apple.Terminal"],
    kind: "system",
    fixedPaths: [
      "/System/Applications/Utilities/Terminal.app",
      "/Applications/Utilities/Terminal.app",
    ],
  },
];

const APP_SEARCH_DIRS = [
  "/Applications",
  path.join(os.homedir(), "Applications"),
];

/** Where agent-manager installers drop CLIs that may not be on this
 *  process's PATH (Electron launched from Dock inherits a minimal env). */
function cliSearchDirs(): string[] {
  const home = os.homedir();
  const known = [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    path.join(home, ".local/bin"),
    path.join(home, ".opencode/bin"),
    path.join(home, "bin"),
  ];
  const fromPath = (process.env.PATH ?? "").split(":").filter(Boolean);
  return [...new Set([...fromPath, ...known])];
}

/** What a launch resolves to — a .app bundle (GUI) or a CLI binary. */
interface LaunchTarget {
  appPath?: string;
  binPath?: string;
}

/** Last-probe launch targets, keyed by app id. open_in_app resolves from
 *  here (re-probing on a stale entry) so the renderer never supplies paths. */
const launchTargets = new Map<string, LaunchTarget>();

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Spotlight lookup by bundle id. Resolves [] on any failure (Spotlight
 *  disabled, timeout, non-darwin) — detection then just reports "not found". */
function mdfind(bundleId: string): Promise<string[]> {
  return new Promise((resolve) => {
    execFile(
      "mdfind",
      [`kMDItemCFBundleIdentifier == '${bundleId}'`],
      { timeout: 2000 },
      (err, stdout) => {
        if (err) return resolve([]);
        resolve(
          stdout
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean),
        );
      },
    );
  });
}

/** Probe one registry entry. Returns the launch target, or null when the
 *  app isn't installed. Never throws. */
async function probeApp(spec: OpenAppSpec): Promise<LaunchTarget | null> {
  for (const fixed of spec.fixedPaths ?? []) {
    if (existsSync(fixed)) return { appPath: fixed };
  }
  for (const dir of APP_SEARCH_DIRS) {
    for (const bundleName of spec.bundleNames ?? []) {
      const candidate = path.join(dir, bundleName);
      if (existsSync(candidate)) return { appPath: candidate };
    }
  }
  if (
    spec.bundleIds &&
    spec.bundleIds.length > 0 &&
    process.platform === "darwin"
  ) {
    const hits = await Promise.all(spec.bundleIds.map(mdfind));
    const appHit = hits
      .flat()
      .find((candidate) => candidate.endsWith(".app") && existsSync(candidate));
    if (appHit) return { appPath: appHit };
  }
  if (spec.binary) {
    for (const dir of cliSearchDirs()) {
      const candidate = path.join(dir, spec.binary);
      if (isFile(candidate)) return { binPath: candidate };
    }
  }
  return null;
}

/** Promisified execFile → stdout, with a tight timeout. Used by the icon
 *  helpers below (plutil/sips); rejects on non-zero exit / timeout. */
function execFileText(
  cmd: string,
  args: string[],
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      { timeout: timeoutMs, maxBuffer: 1 << 20, env: withoutLocalDevelopment(process.env) },
      (err, stdout) => (err ? reject(err) : resolve(String(stdout))),
    );
  });
}

/** Locate an .app bundle's .icns icon file. Reads CFBundleIconFile via
 *  `plutil` (which parses BOTH xml and binary Info.plist — system apps like
 *  Finder ship binary plists), then falls back to the AppIcon / <bundle-name>
 *  / first .icns in Contents/Resources. Null when the bundle has none. */
async function resolveIcnsPath(appPath: string): Promise<string | null> {
  const resources = path.join(appPath, "Contents", "Resources");
  try {
    const raw = (
      await execFileText(
        "/usr/bin/plutil",
        [
          "-extract",
          "CFBundleIconFile",
          "raw",
          "-o",
          "-",
          path.join(appPath, "Contents", "Info.plist"),
        ],
        2000,
      )
    ).trim();
    if (raw) {
      const name = raw.toLowerCase().endsWith(".icns") ? raw : `${raw}.icns`;
      if (path.basename(name) !== name) return null;
      const p = path.join(resources, name);
      await access(p);
      return p;
    }
  } catch {
    /* no CFBundleIconFile / unreadable plist — fall back to a directory scan */
  }
  try {
    const icns = (await readdir(resources)).filter((f) =>
      f.toLowerCase().endsWith(".icns"),
    );
    const base = `${path.basename(appPath, ".app").toLowerCase()}.icns`;
    const pick =
      icns.find((f) => /appicon/i.test(f)) ??
      icns.find((f) => f.toLowerCase() === base) ??
      icns[0];
    return pick ? path.join(resources, pick) : null;
  } catch {
    return null;
  }
}

/** The user's actual installed artwork for an .app bundle, as a 48px PNG
 *  data URL — extracted with macOS `sips` from the bundle's .icns.
 *
 *  Deliberately NOT Electron's `app.getFileIcon`: a historical macOS 26
 *  regression in Electron 33 / Chrome 130 hit a fatal Chromium `NOTREACHED`
 *  (SIGTRAP) for every path. `sips`/`plutil` are plain macOS CLIs, so they can
 *  only ever fail soft. Null on any failure → the renderer falls back to a
 *  bundled/lucide mark. */
export async function appIconDataUrl(appPath: string): Promise<string | null> {
  if (process.platform !== "darwin") return null;
  const icns = await resolveIcnsPath(appPath);
  if (!icns) return null;
  let directory: string | undefined;
  try {
    directory = await mkdtemp(path.join(os.tmpdir(), "zeros-app-icon-"));
    const out = path.join(directory, "icon.png");
    await execFileText(
      "/usr/bin/sips",
      ["-s", "format", "png", "-Z", "48", icns, "--out", out],
      4000,
    );
    const png = await readFile(out);
    return png.length > 0 && png.length <= 64 * 1024
      ? `data:image/png;base64,${png.toString("base64")}`
      : null;
  } catch {
    return null;
  } finally {
    if (directory)
      await rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}

/** Resolve only a bundle identifier. Spotlight output is verified against the
 * bundle's Info.plist before it is used; no renderer-authored path or
 * executable is accepted and applications are never launched here. */
async function appPathByBundleId(bundleId: string): Promise<string | null> {
  if (process.platform !== "darwin" || !/^[\w-]+(?:\.[\w-]+)+$/.test(bundleId) || bundleId.length > 255) return null;
  // Spotlight can be disabled or omit system apps. Launch Services owns the
  // installed-app registry and this AppKit query neither launches an app nor
  // sends Apple Events to it. The identifier stays a separate argv value.
  const registered = await execFileText("/usr/bin/osascript", [
    "-l", "JavaScript", "-e",
    `ObjC.import("AppKit");
     function run(argv) {
       const urls = $.NSWorkspace.sharedWorkspace.URLsForApplicationsWithBundleIdentifier(argv[0]);
       const paths = [];
       for (let i = 0; i < Math.min(urls.count, 8); i++) {
         paths.push(ObjC.unwrap(urls.objectAtIndex(i).path));
       }
       return paths.join("\\n");
     }`,
    "--", bundleId,
  ], 2000).catch(() => "");
  const match = await verifiedBundlePath(bundleId, registered.trim().split("\n"));
  return match ?? verifiedBundlePath(bundleId, await mdfind(bundleId));
}

async function verifiedBundlePath(bundleId: string, candidates: string[]) {
  for (const candidate of candidates.slice(0, 8)) {
    if (!candidate.endsWith(".app") || !path.isAbsolute(candidate)) continue;
    const actual = await appBundleIdentifier(candidate);
    if (actual?.toLowerCase() === bundleId.toLowerCase()) return candidate;
  }
  return null;
}

/** An .app bundle's CFBundleIdentifier, or null when it has none. */
async function appBundleIdentifier(appPath: string): Promise<string | null> {
  try {
    const value = (await execFileText("/usr/bin/plutil", ["-extract", "CFBundleIdentifier", "raw", "-o", "-", path.join(appPath, "Contents/Info.plist")], 2000)).trim();
    return value || null;
  } catch {
    // The app was uninstalled, Spotlight returned a stale hit, or the bundle
    // has no identifier.
    return null;
  }
}

/** The name Finder lists the app under. */
function appBundleName(appPath: string): string {
  return path.basename(appPath, ".app");
}

export async function nativeAppIconByBundleId(bundleId: string): Promise<string | null> {
  const appPath = await appPathByBundleId(bundleId);
  return appPath ? appIconDataUrl(appPath) : null;
}

export async function nativeAppNameByBundleId(bundleId: string): Promise<string | null> {
  const appPath = await appPathByBundleId(bundleId);
  return appPath ? appBundleName(appPath) : null;
}

/** The bundle ID and name of an app the user chose in the open panel. */
export async function appBundleIdentity(
  appPath: string,
): Promise<{ bundleId: string; name: string } | null> {
  if (process.platform !== "darwin" || !path.isAbsolute(appPath) || !appPath.endsWith(".app")) return null;
  const bundleId = await appBundleIdentifier(appPath);
  return bundleId ? { bundleId, name: appBundleName(appPath) } : null;
}

function knownBundle(bundleId: string) {
  return OPEN_APPS.find(spec => spec.bundleIds?.some(id => id.toLowerCase() === bundleId.toLowerCase()));
}

const isAdded = (row: SavedOpenApp) => row.id.startsWith("added:");
const isZeros = (bundleId: string) => /^com\.zeros(?:\.|$)/i.test(bundleId);

function registrations() {
  if (process.platform !== "darwin") return [];
  return savedOpenApps().filter(row => !isZeros(row.bundleId) &&
    (knownBundle(row.bundleId)?.id ?? (isAdded(row) ? row.id : null)) === row.id);
}

// A mounted network drive can outlive a child process timeout. Never wait
// for its filesystem calls or icon extraction on the main thread.
async function bounded<T>(work: Promise<T>, ms = 2500): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<null>(resolve => {
      timer = setTimeout(() => resolve(null), ms);
    })]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function readBundle(location: string): Promise<SavedOpenApp | null> {
  if (!path.isAbsolute(location) || !location.endsWith(".app")) return null;
  const plist = JSON.parse(await execFileText("/usr/bin/plutil", [
    "-convert", "json", "-o", "-", path.join(location, "Contents", "Info.plist"),
  ], 1500));
  const bundleId = plist.CFBundleIdentifier;
  if (plist.CFBundlePackageType !== "APPL" || !plist.CFBundleExecutable || !validBundleId(bundleId)) return null;
  return { id: knownBundle(bundleId)?.id ?? "added:" + randomUUID(), bundleId, name: appBundleName(location), path: location };
}

async function locate(row: SavedOpenApp): Promise<SavedOpenApp | null> {
  return bounded((async () => {
    const current = await appBundleIdentifier(row.path);
    if (current?.toLowerCase() === row.bundleId.toLowerCase()) return row;
    let location = await appPathByBundleId(row.bundleId);
    if (!location) {
      // Launch Services can still name the old path immediately after a rename,
      // especially in a folder Spotlight doesn't index. Never search recursively.
      const parent = path.dirname(row.path);
      const names = await readdir(parent, { withFileTypes: true });
      const neighbors = names.filter(entry => entry.isDirectory() && entry.name.endsWith(".app"));
      location = await verifiedBundlePath(row.bundleId, neighbors.map(entry => path.join(parent, entry.name)));
    }
    return location ? { ...row, path: location, name: appBundleName(location) } : null;
  })());
}

async function publicRow(row: SavedOpenApp): Promise<DetectedOpenApp> {
  const spec = knownBundle(row.bundleId);
  return {
    id: row.id, name: spec?.name ?? row.name, kind: spec?.kind ?? "ide",
    iconDataUrl: await bounded(appIconDataUrl(row.path)),
    ...(spec ? {} : { added: true }),
  };
}

let picking = false;
const oneTime = new Map<string, { sender: number; row: SavedOpenApp }>();
const removals = new Map<string, { row: SavedOpenApp; index: number }>();

export const chooseOpenApp: CommandHandler = async (_, event): Promise<OpenAppChoice | null> => {
  if (process.platform !== "darwin") throw new Error("Mac required.");
  if (picking) return null;
  picking = true;
  try {
    const location = await pickApplication(options => dialog.showOpenDialog(options), "Add");
    if (!location) return null;
    const row = await bounded(readBundle(location));
    if (!row) throw new NativeCommandError("That app can't be added.", "invalidApp");
    if (isZeros(row.bundleId)) throw new NativeCommandError("You can't add Zeros.", "ownApp");
    const app = await publicRow(row);
    if (app.kind === "system") return { app };

    const previous = registrations().filter(isAdded);
    let evictedId: string | undefined;
    if (isAdded(row) && previous.length >= MAX_ADDED_APPS &&
        !previous.some(entry => entry.bundleId.toLowerCase() === row.bundleId.toLowerCase())) {
      const available = await Promise.all(previous.map(locate));
      evictedId = previous.find((_, index) => !available[index])?.id;
    }
    try {
      changeOpenApps(apps => {
        const index = apps.findIndex(entry => entry.id === row.id || entry.bundleId.toLowerCase() === row.bundleId.toLowerCase());
        if (index >= 0) {
          if (isAdded(row) && isAdded(apps[index])) {
            row.id = apps[index].id;
            app.id = row.id;
          }
          apps[index] = row;
        } else {
          if (isAdded(row) && apps.filter(isAdded).length >= MAX_ADDED_APPS) {
            const missing = apps.findIndex(entry => entry.id === evictedId);
            if (missing < 0) throw new NativeCommandError("You can add up to 50 apps.", "appLimit");
            apps.splice(missing, 1);
          }
          apps.push(row);
        }
        return true;
      });
      return { app, evictedId };
    } catch (error) {
      if (error instanceof NativeCommandError) throw error;
      // A failed save grants only the initiating window one short-lived use.
      const id = "once:" + randomUUID();
      oneTime.set(id, { sender: event.sender.id, row });
      setTimeout(() => oneTime.delete(id), 60_000).unref();
      return { app: { ...app, id, added: false }, unsaved: true };
    }
  } finally {
    picking = false;
  }
};

export const removeOpenApp: CommandHandler = async ({ appId }) => {
  const token = randomUUID();
  let removed!: { row: SavedOpenApp; index: number };
  changeOpenApps(apps => {
    const index = apps.findIndex(row => row.id === appId && isAdded(row));
    if (index < 0) throw new Error("Unknown app.");
    removed = { row: apps.splice(index, 1)[0], index };
    return true;
  });
  removals.set(token, removed);
  setTimeout(() => removals.delete(token), 60_000).unref();
  return token;
};

export const undoRemoveOpenApp: CommandHandler = async ({ token }) => {
  if (typeof token !== "string") throw new Error("Invalid Undo request.");
  const removed = removals.get(token);
  if (!removed) throw new Error("Undo unavailable.");
  changeOpenApps(apps => {
    if (apps.filter(isAdded).length >= MAX_ADDED_APPS ||
        apps.some(row => row.bundleId.toLowerCase() === removed.row.bundleId.toLowerCase()))
      throw new Error("Cannot restore app.");
    apps.splice(removed.index, 0, removed.row);
    return true;
  });
  removals.delete(token);
};

export const detectOpenApps: CommandHandler = async () => {
  if (process.platform !== "darwin") return [];
  const saved = registrations();
  const builtIns = Promise.all(OPEN_APPS.map(async spec => {
    const target = await probeApp(spec);
    if (target) launchTargets.set(spec.id, target);
    if (!target && spec.kind !== "system") return null;
    const iconDataUrl = target?.appPath ? await bounded(appIconDataUrl(target.appPath)) : null;
    return { id: spec.id, name: spec.name, kind: spec.kind, iconDataUrl };
  }));
  const resolved = await Promise.all(saved.map(locate));
  const moved = resolved.filter((row, index): row is SavedOpenApp => !!row && row.path !== saved[index].path);
  if (moved.length) {
    try {
      changeOpenApps(apps => {
        let changed = false;
        for (const row of moved) {
          const original = saved.find(entry => entry.id === row.id);
          const index = apps.findIndex(entry => entry.id === row.id && entry.path === original?.path);
          if (index < 0) continue;
          apps[index] = row;
          changed = true;
        }
        return changed;
      });
    } catch {
      // Rediscover by bundle ID next time if the last location couldn't be updated.
    }
  }
  const [known, picks] = await Promise.all([
    builtIns,
    Promise.all(resolved.map(row => row && publicRow(row))),
  ]);
  const entries = OPEN_APPS.map((spec, index) => picks.find(row => row?.id === spec.id) ?? known[index]);
  entries.splice(-1, 0, ...picks.filter(row => row?.added));
  return entries.filter((entry): entry is DetectedOpenApp => entry !== null);
};

/** POSIX single-quote so the path survives the Terminal shell verbatim. */
function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** `open -a <App> <dir>` — hands the folder to the app as an open-file
 *  event (all the GUI IDEs treat a directory as "open as project").
 *  Waits for `open` to exit so a refusal surfaces as a real error. */
function openViaOpen(appPath: string, itemPath: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn("open", ["-a", appPath, itemPath], {
      env: withoutLocalDevelopment(process.env),
      stdio: ["ignore", "ignore", "pipe"],
    });
    const timer = setTimeout(() => {
      reject(new NativeCommandError("The app isn't responding.", "openTimeout"));
      child.kill();
    }, 30_000);
    child.stderr?.resume();
    child.once("error", () => {
      clearTimeout(timer);
      reject(new NativeCommandError("Couldn't open the item.", "openFailed"));
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new NativeCommandError("Couldn't open the item.", "openFailed"));
    });
  });
}

/** Xcode opens a folder's .xcworkspace, .xcodeproj or Package.swift through
 *  `xed`, which `open -a` does not. The detected bundle's own xed is used so
 *  Xcode-beta opens in Xcode-beta. Rejects when xed is missing or fails. */
function openViaXed(appPath: string, itemPath: string): Promise<void> {
  const xed = path.join(appPath, "Contents", "Developer", "usr", "bin", "xed");
  if (!isFile(xed)) return Promise.reject(new Error("xed not found"));
  return new Promise<void>((resolve, reject) => {
    execFile(
      xed,
      [itemPath],
      {
        timeout: 10_000,
        env: { ...withoutLocalDevelopment(process.env), DEVELOPER_DIR: path.join(appPath, "Contents", "Developer") },
      },
      (err) => (err ? reject(err) : resolve()),
    );
  });
}

/** CLI launch: a real Terminal window cd'd into the worktree and running the
 *  detected binary by absolute path — the same osascript route as
 *  shell.ts openInstallTerminal, so the user's login-shell env applies. */
function openCliInTerminal(binPath: string, dir: string): Promise<void> {
  const line = `cd ${shellQuote(dir)} && ${shellQuote(binPath)}`;
  const script = `tell application "Terminal"
    activate
    do script "${APPLESCRIPT_ESC(line)}"
end tell`;
  return new Promise<void>((resolve, reject) => {
    const child = spawn("osascript", ["-e", script], {
      env: withoutLocalDevelopment(process.env),
      stdio: "ignore",
      detached: true,
    });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

export const openInApp: CommandHandler = async (args, event) => {
  const appId = typeof args.appId === "string" ? args.appId : "";
  const itemPath = typeof args.path === "string" ? args.path : "";
  if (Object.keys(args).some(key => !["appId", "path", "item", "root"].includes(key)) ||
      !itemPath || (args.item !== true && (!path.isAbsolute(itemPath) || itemPath.split("/").includes(".."))))
    throw new Error("Invalid open request.");

  const spec = OPEN_APPS.find(s => s.id === appId && s.kind !== "system");
  const temporary = oneTime.get(appId);
  const saved = temporary && temporary.sender === event.sender.id
    ? temporary.row : registrations().find(row => row.id === appId);
  if (temporary && saved) oneTime.delete(appId);
  if (!spec && !saved) throw new NativeCommandError("Unknown app.", "appGone");

  function resolveItem() {
    try {
      if (args.item === true) return resolveWorkspaceItem(args, event);
      requireAppDirectory(itemPath);
      return { path: itemPath, directory: itemPath };
    } catch (error) {
      if (error instanceof NativeCommandError) throw error;
      throw new NativeCommandError("Item unavailable.", "targetGone");
    }
  }

  const selected = saved && await locate(saved);
  let target: LaunchTarget | null = selected ? { appPath: selected.path } : null;
  if (!target && spec) {
    target = launchTargets.get(spec.id) ?? null;
    const cached = target?.appPath ?? target?.binPath;
    if (!cached || !existsSync(cached)) target = await probeApp(spec);
  }
  const item = resolveItem();
  if (!target) throw new NativeCommandError("App unavailable.", "appGone");
  if (target.appPath) {
    const launchPath = spec?.folderOnly ? item.directory : item.path;
    if (spec?.id === "xcode") {
      try {
        return await openViaXed(target.appPath, launchPath);
      } catch {
        // Older or partial Xcode installs: open the folder as before.
      }
    }
    try {
      return await openViaOpen(target.appPath, launchPath);
    } catch (error) {
      if (error instanceof NativeCommandError && error.code === "openTimeout") throw error;
      resolveItem();
      if (selected && !(await locate(selected))) throw new NativeCommandError("App unavailable.", "appGone");
      throw error;
    }
  }
  if (target.binPath) return openCliInTerminal(target.binPath, item.directory);
  throw new NativeCommandError("App unavailable.", "appGone");
};
