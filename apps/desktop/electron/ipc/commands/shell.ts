// ──────────────────────────────────────────────────────────
// IPC commands: shell / system helpers
// ──────────────────────────────────────────────────────────
//
// Native shell commands:
//   shell_open_url          — open an http(s) URL in default browser
//   reveal_in_finder        — open a folder or highlight a file in Finder
//   open_item_default       — open a workspace file in its default app
//   open_in_terminal        — launch Terminal.app at a directory
//   open_install_terminal   — run a whitelisted shell command in Terminal
//
// ──────────────────────────────────────────────────────────

import { shell } from "electron";
import { execFile, spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CommandHandler } from "../router";
import { openMediaFile, openSavedMedia } from "../../media-saves";
import { isKnownInstallCommand, trustedInstallLogin } from "../../../src/engine/agents/install-commands";
import { NativeCommandError } from "@zeros/protocol/native-error";
import { normalizeExternalHttpUrl } from "@zeros/protocol/external-url";
import { withoutLocalDevelopment } from "../../../src/engine/env/local-development";

/** Open an external http(s) URL in the user's default browser.
 *  Scheme allowlist prevents a rogue caller from
 *  triggering `open -a ...` or `file://` style actions. */
export const shellOpenUrl: CommandHandler = async (args) => {
  const url = normalizeExternalHttpUrl(args.url);
  if (!url) throw new Error("only valid http(s) URLs are allowed");
  await shell.openExternal(url);
};

function runFinderHelper(executable: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(executable, args, {
      env: withoutLocalDevelopment(process.env),
      timeout: 3000,
    }, (error, stdout) => error ? reject(error) : resolve(stdout.trim()));
  });
}

function checkFinderRevealPath(absolutePath: string): void {
  if (/^\/(?:net|Network)(?:\/|$)/i.test(absolutePath))
    throw new Error("Finder cannot reveal a network automount path.");
  const volume = /^\/Volumes\/([^/]+)/i.exec(absolutePath)?.[1];
  if (!volume) return;
  // Inspect the mount point itself before touching anything below it. A plain
  // directory on the parent device is not a mounted volume.
  const mountPath = `/Volumes/${volume}`;
  const mount = lstatSync(mountPath, { throwIfNoEntry: false });
  // macOS exposes the startup disk in /Volumes as a symlink to the root.
  if (mount?.isSymbolicLink() && readlinkSync(mountPath) === "/") return;
  if (!mount?.isDirectory() || mount.dev === lstatSync("/Volumes").dev)
    throw new Error("Finder requires a mounted volume.");
}

function checkFinderRevealSymlinks(absolutePath: string): void {
  let folder = "/";
  let parts = absolutePath.split("/");
  let links = 0;
  while (parts.length > 0) {
    const part = parts.shift();
    if (!part || part === ".") continue;
    const next = path.resolve(folder, part);
    checkFinderRevealPath(next);
    const entry = lstatSync(next, { throwIfNoEntry: false });
    if (!entry) throw new NativeCommandError("Item unavailable.", "targetGone");
    if (entry.isSymbolicLink()) {
      if (++links > 40) throw new Error("Finder cannot reveal a symbolic link loop.");
      const target = readlinkSync(next);
      checkFinderRevealPath(path.resolve(folder, target));
      if (path.isAbsolute(target)) folder = "/";
      parts = [...target.split("/"), ...parts];
    } else {
      folder = next;
    }
  }
}

function checkLocalItemPath(p: string): void {
  if (!path.isAbsolute(p)) throw new Error("Finder requires an absolute path.");
  if (p.split("/").includes(".."))
    throw new Error("Finder cannot use a path containing parent traversal.");
  const normalized = path.normalize(p);
  checkFinderRevealPath(normalized);
  checkFinderRevealSymlinks(normalized);
}

export function requireAppDirectory(p: string): void {
  if (!existsSync(p)) throw new NativeCommandError("Folder unavailable.", "targetGone");
  if (!statSync(p).isDirectory()) throw new NativeCommandError("Target is not a directory.", "targetGone");
}

function expandItemPath(rawPath: string): string {
  // Keep traversal visible to checkLocalItemPath, including after a leading "~/".
  return rawPath.startsWith("~/") ? os.homedir() + rawPath.slice(1) : rawPath;
}

type ItemEvent = Parameters<CommandHandler>[1];
let cloudItemFolder: ((workspaceId: string, event: ItemEvent) => string | undefined) | undefined;

export function setCloudItemFolderResolver(resolver: typeof cloudItemFolder): void {
  cloudItemFolder = resolver;
}

function relativeItemPath(value: unknown): string {
  if (typeof value !== "string" || !value || path.isAbsolute(value) ||
      /^[A-Za-z]:/.test(value) || value.split("/").some(part => part === "." || part === "..")) {
    throw new Error("Expected a path relative to the workspace.");
  }
  return value;
}

function checkedRealPath(p: string): string {
  checkLocalItemPath(p);
  return realpathSync(p);
}

function realPathWithin(root: string, relative: string): string {
  const resolved = checkedRealPath(path.join(root, relative));
  const fromRoot = path.relative(root, resolved);
  if (fromRoot === ".." || fromRoot.startsWith(`..${path.sep}`) || path.isAbsolute(fromRoot)) {
    throw new Error("Item is outside the workspace.");
  }
  return resolved;
}

export function resolveWorkspaceItem(args: Record<string, unknown>, event: ItemEvent): { path: string; directory: string } {
  const relative = relativeItemPath(args.path);
  const root = args.root;
  if (!root || typeof root !== "object" || !("kind" in root)) throw new Error("Missing item workspace.");
  let directory: string;
  if (root.kind === "local" && "folder" in root && typeof root.folder === "string") {
    directory = checkedRealPath(root.folder === "~" ? os.homedir() : expandItemPath(root.folder));
  } else if (root.kind === "cloud" && "workspaceId" in root && typeof root.workspaceId === "string") {
    const folder = cloudItemFolder?.(root.workspaceId, event);
    if (!folder) throw new Error("This workspace is not synced on this Mac.");
    const syncedRoot = checkedRealPath(folder);
    if (syncedRoot !== folder) throw new Error("The sync folder has moved.");
    const subfolder = "relativePath" in root ? root.relativePath : "";
    directory = subfolder === "" ? syncedRoot : realPathWithin(syncedRoot, relativeItemPath(subfolder));
  } else {
    throw new Error("Invalid item workspace.");
  }
  requireAppDirectory(directory);
  const item = realPathWithin(directory, relative);
  const stat = statSync(item);
  if (stat.isDirectory()) return { path: item, directory: item };
  if (stat.isFile()) return { path: item, directory: path.dirname(item) };
  throw new Error("Expected a file or folder.");
}

// Menu availability is a snapshot. Every launch resolves the workspace and item again.
export const resolveOpenItem: CommandHandler = (args, event) => {
  try {
    return resolveWorkspaceItem(args, event).path;
  } catch {
    return null;
  }
};

// Opening must never run workspace code: scripts, apps, installers, links and
// executables launch or redirect instead of showing a document.
const LAUNCHABLE_FILE =
  /\.(?:app|command|tool|terminal|sh|bash|zsh|csh|tcsh|ksh|fish|pkg|mpkg|dmg|scpt|scptd|applescript|workflow|action|prefpane|webloc|inetloc|fileloc|url|desktop|jar|py|rb|pl|php|js|mjs|cjs|exe|bat|cmd|ps1|vbs|msi)$/i;

/** Open a regular workspace file with the Mac's default app for its type. */
export const openItemDefault: CommandHandler = async (args, event) => {
  const item = resolveWorkspaceItem({ ...args, item: true }, event).path;
  const stat = statSync(item);
  if (!stat.isFile()) throw new Error("Only files open in their default app.");
  if (LAUNCHABLE_FILE.test(item) || (stat.mode & 0o111) !== 0)
    throw new Error("This file can run code. Reveal it in Finder to open it.");
  const failure = await shell.openPath(item);
  if (failure) throw new Error(failure);
};

/** Reveal an item, or explicitly open a regular workspace folder in Finder. */
export const revealInFinder: CommandHandler = async (args, event) => {
  if (args.item === true) {
    shell.showItemInFolder(resolveWorkspaceItem(args, event).path);
    return;
  }
  const rawPath = typeof args.path === "string" ? args.path : "";
  const p = args.open === true ? rawPath : expandItemPath(rawPath);
  if (!p) throw new Error("reveal_in_finder: missing path");
  checkLocalItemPath(p);
  if (args.open !== true) {
    shell.showItemInFolder(p);
    return;
  }
  const folder = realpathSync(p);
  if (!statSync(folder).isDirectory()) throw new Error("Finder requires a folder.");
  const packageExtension = /\.(app|xcodeproj|xcworkspace)$/i;
  if (packageExtension.test(path.resolve(p)) || packageExtension.test(folder))
    throw new Error("Finder can't open a package as a workspace folder.");
  const isPackage = await runFinderHelper("/usr/bin/osascript", [
    "-l", "JavaScript", "-e",
    'ObjC.import("AppKit"); function run(argv) { return $.NSWorkspace.sharedWorkspace.isFilePackageAtPath(argv[0]); }',
    "--", folder,
  ]);
  if (isPackage !== "false") throw new Error("Finder can't open a package as a workspace folder.");
  await runFinderHelper("/usr/bin/open", ["-a", "/System/Library/CoreServices/Finder.app", "--", folder]);
};

/** Open a workspace image or video, or one the person just saved from this
 * window, in the Mac's default app for it. */
export const openMediaDefault: CommandHandler = async (args, event) => {
  if (args.item === true) return openMediaFile(resolveWorkspaceItem(args, event).path);
  return openSavedMedia(args.saved);
};

/** Launch macOS Terminal.app at the given directory.
 *  osascript-free path: `open -a Terminal <dir>`.
 *  Validates the path exists and is a directory first so Finder
 *  doesn't pop an error dialog for a stale recent-projects entry. */
export const openInTerminal: CommandHandler = (args, event) => {
  const p = typeof args.path === "string" ? args.path : "";
  if (!p) throw new Error("open_in_terminal: missing path");
  const directory = args.item === true ? resolveWorkspaceItem(args, event).directory : p;
  if (args.item !== true) requireAppDirectory(directory);

  return new Promise<void>((resolve, reject) => {
    const child = spawn("open", ["-a", "Terminal", directory], {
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
};

/** Reveal an agent's own config file in Finder so the user can edit it
 *  directly — we link out to each agent's native config instead of duplicating
 *  its knobs in our UI:
 *    • claude → ~/.claude/settings.json  (tool permissions / hooks / env)
 *    • codex  → ~/.codex/config.toml     (model / sandbox / MCP)
 *  Created (empty / `{}`) when missing so the reveal always succeeds and lands
 *  on a real, editable file — never a Finder error for a path that isn't there
 *  yet. `agent` is a fixed key lookup (no caller-supplied path), so there's no
 *  traversal surface. */
const AGENT_CONFIG_FILES: Record<string, { rel: string; seed: string }> = {
  claude: { rel: ".claude/settings.json", seed: "{}\n" },
  codex: { rel: ".codex/config.toml", seed: "" },
};

export const openAgentConfig: CommandHandler = (args) => {
  const agent = typeof args.agent === "string" ? args.agent : "";
  // own-key check so a prototype key (`__proto__`, `constructor`, …) hits the
  // clean "unknown agent" guard instead of resolving to a chain value.
  const spec = Object.prototype.hasOwnProperty.call(AGENT_CONFIG_FILES, agent)
    ? AGENT_CONFIG_FILES[agent]
    : undefined;
  if (!spec) throw new Error(`open_agent_config: unknown agent '${agent}'`);
  const file = path.join(os.homedir(), spec.rel);
  if (!existsSync(file)) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, spec.seed);
  }
  shell.showItemInFolder(file);
};

/** Run only a bundled installer and its paired, bundled login command.
 * Renderer input selects a pair; it never supplies executable login text. */
/** Escape a string for embedding inside an AppleScript double-quoted
 *  literal. Shared with open-apps.ts for CLI-based Terminal launches. */
export const APPLESCRIPT_ESC = (s: string) =>
  s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');

export const openInstallTerminal: CommandHandler = (args) => {
  // Only run a command that exactly matches a bundled install one-liner.
  // A renderer XSS can't forge an arbitrary `curl evil | bash` past this.
  const command = typeof args.command === "string" ? args.command : "";
  if (!isKnownInstallCommand(command)) {
    throw new Error("install command is not a recognized agent installer");
  }
  // `loginCommand` is opt-in. When provided, we chain it after the
  // install command with `&&` so the user lands on a logged-in agent
  // in one Terminal trip. Cleared automatically if the install
  // exits non-zero, since `&&` short-circuits.
  const loginCommand =
    args.loginCommand === undefined
      ? null
      : trustedInstallLogin(command, args.loginCommand);

  const joined = loginCommand ? `${command} && ${loginCommand}` : command;
  const escaped = APPLESCRIPT_ESC(joined);
  const script = `tell application "Terminal"
    activate
    do script "${escaped}"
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
};
