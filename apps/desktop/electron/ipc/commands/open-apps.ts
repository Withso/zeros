// ──────────────────────────────────────────────────────────
// IPC commands: "Open in…" — installed-app detection + launch
// ──────────────────────────────────────────────────────────
//
//   detect_open_apps — probe this Mac for supported editors, terminals, Git
//                      clients and CLI tools,
//                      plus the always-present Finder/Terminal entries,
//                      returning each application with its real native
//                      icon (sips-extracted from the bundle .icns → PNG data
//                      URL — the user's own installed artwork, no vendored
//                      brand marks, and no crashing app.getFileIcon).
//                      The renderer calls this when a workspace is created
//                      (and once on a cold cache) and persists the result.
//   open_in_app      — open a workspace directory or a selected item in a detected app.
//
// Security posture matches shell.ts: the renderer only ever sends
// an app ID from the fixed OPEN_APPS registry below — never an app path or
// binary. Launch targets are resolved HERE from this process's own probe,
// so a renderer XSS can't use open_in_app to execute arbitrary programs.
// ──────────────────────────────────────────────────────────

import { execFile, spawn } from "node:child_process";
import { withoutLocalDevelopment } from "../../../src/engine/env/local-development";
import { existsSync, readdirSync, statSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CommandHandler } from "../router";
import { APPLESCRIPT_ESC, requireAppDirectory, resolveWorkspaceItem } from "./shell";

type OpenAppKind = "system" | "ide" | "cli";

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
      if (existsSync(p)) return p;
    }
  } catch {
    /* no CFBundleIconFile / unreadable plist — fall back to a directory scan */
  }
  try {
    const icns = readdirSync(resources).filter((f) =>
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
  const registered = await execFileText("/usr/bin/osascript", ["-l", "JavaScript", "-e", 'ObjC.import("AppKit"); function run(argv) { const url = $.NSWorkspace.sharedWorkspace.URLForApplicationWithBundleIdentifier(argv[0]); return url.isNil() ? "" : ObjC.unwrap(url.path); }', bundleId], 2000).then((value) => value.trim()).catch(() => "");
  const candidates = registered ? [registered] : (await mdfind(bundleId)).slice(0, 8);
  for (const candidate of candidates) {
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

export interface DetectedOpenApp {
  id: string;
  name: string;
  kind: OpenAppKind;
  iconDataUrl: string | null;
}

/** Probe every registry entry (in parallel) and return the installed ones,
 *  in registry (== menu) order. `system` entries (Finder/Terminal) are
 *  always returned — they exist on every Mac and the menu always shows
 *  them — even if a probe hiccup leaves them icon-less. */
export const detectOpenApps: CommandHandler = async () => {
  if (process.platform !== "darwin") return [];
  const entries = await Promise.all(
    OPEN_APPS.map(async (spec): Promise<DetectedOpenApp | null> => {
      const target = await probeApp(spec);
      if (target) launchTargets.set(spec.id, target);
      if (!target && spec.kind !== "system") return null;
      const iconDataUrl = target?.appPath
        ? await appIconDataUrl(target.appPath)
        : null;
      return { id: spec.id, name: spec.name, kind: spec.kind, iconDataUrl };
    }),
  );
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
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `open exited with code ${code}`));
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

/** Open a workspace or item in a detected IDE. Finder/Terminal deliberately NOT
 *  routed here — the renderer keeps using reveal_in_finder /
 *  open_in_terminal for those, so this command's reachable surface stays
 *  limited to apps in the registry. */
export const openInApp: CommandHandler = async (args, event) => {
  const appId = typeof args.appId === "string" ? args.appId : "";
  const itemPath = typeof args.path === "string" ? args.path : "";
  if (!itemPath) throw new Error("open_in_app: missing path");
  if (args.item !== true) requireAppDirectory(itemPath);

  const spec = OPEN_APPS.find((s) => s.id === appId && s.kind !== "system");
  if (!spec) throw new Error(`open_in_app: unknown app '${appId}'`);

  // Resolve from our own probe cache; re-probe when the cached target is
  // stale (app moved/uninstalled since detection) so a reinstall Just Works.
  let target = launchTargets.get(spec.id) ?? null;
  const targetPath = target?.appPath ?? target?.binPath;
  if (!target || !targetPath || !existsSync(targetPath)) {
    target = await probeApp(spec);
    if (target) launchTargets.set(spec.id, target);
  }
  if (!target) throw new Error(`${spec.name} doesn't appear to be installed`);

  const item = args.item === true ? resolveWorkspaceItem(args, event) : null;
  if (target.appPath) {
    const launchPath = spec.folderOnly ? (item?.directory ?? itemPath) : (item?.path ?? itemPath);
    if (spec.id === "xcode") {
      try {
        return await openViaXed(target.appPath, launchPath);
      } catch {
        // Older or partial Xcode installs: open the folder as before.
      }
    }
    return openViaOpen(target.appPath, launchPath);
  }
  if (target.binPath) return openCliInTerminal(target.binPath, item?.directory ?? itemPath);
  throw new Error(`${spec.name} doesn't appear to be installed`);
};
