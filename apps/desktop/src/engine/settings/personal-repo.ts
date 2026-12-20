import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  realpathSync,
  statSync,
} from "node:fs";
import path from "node:path";
import os from "node:os";
import { gitProcessOptions } from "../git/git-process-options";
import { withWorkspaceCeiling } from "../git/workspace-ceiling";
import { gitProbeFailure } from "../git/git-exec";
import { isTransientWorktreeRegistryRead } from "../git/worktree-registry";
import {
  readBoundedUtf8DescriptorSync,
  readBoundedUtf8FileSync,
} from "../files/bounded-read-sync";
import {
  applySettingsPatch,
  readSettingsFile,
  repoLocalSettingsPath,
  repoSettingsPath,
  writeSettingsFile,
  userSettingsPath,
  type ReadSettingsResult,
} from "./files";
import {
  sanitizeLayer,
  SCHEMA_URL_REPO,
  type RawSettingsDoc,
} from "./schema";

export const PERSONAL_SETTINGS_VERSION = 2;
const LOCAL_FILE = ".zeros/settings.local.toml";
const WORKSPACE_FILE = ".zeros/settings.toml";
export type PersonalSettingsPath = typeof LOCAL_FILE | typeof WORKSPACE_FILE;

function git(root: string, args: string[]): string {
  for (let attempt = 0; ; attempt++) {
    try {
      return execFileSync("git", ["-c", "core.fsmonitor=false", ...args], {
        cwd: root,
        encoding: "utf8",
        env: withWorkspaceCeiling(gitProcessOptions({ ...process.env, GIT_OPTIONAL_LOCKS: "0" }).env, root, args),
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 5_000,
      }).trim();
    } catch (error) {
      const failure = error as { status?: number; stderr?: unknown };
      const operation = args[0] === "worktree" ? "worktree_list"
        : args[0] === "ls-files" ? "ls_files"
        : args[0] === "check-ignore" ? "check_ignore" : "rev_parse";
      // Classify private stderr before sanitizing it; only a read can retry here.
      if (operation === "worktree_list" && attempt < 2 && isTransientWorktreeRegistryRead(String(failure.stderr ?? ""))) continue;
      if (operation === "check_ignore" && failure.status === 1)
        throw Object.assign(new Error("Git ignore check found no match."), { status: 1 });
      throw gitProbeFailure(operation, error);
    }
  }
}

/** Git can observe partially written registry entries during a concurrent worktree add. */
function listWorktreesPorcelain(root: string): string {
  return git(root, ["worktree", "list", "--porcelain", "-z"]);
}

/** Use the nearest enclosing Git checkout, including linked worktrees and submodules; folders outside any checkout keep their own scope. */
export function personalWorkspaceRoot(root: string): string {
  let candidate = path.resolve(root);
  try {
    candidate = realpathSync.native(candidate);
  } catch {
    /* prospective path */
  }
  const resolved = candidate;
  for (;;) {
    if (existsSync(path.join(candidate, ".git"))) return candidate;
    const parent = path.dirname(candidate);
    if (parent === candidate) return resolved;
    candidate = parent;
  }
}

export function personalRepoRoot(root: string): string {
  let candidate = personalWorkspaceRoot(root);
  for (;;) {
    const dotGit = path.join(candidate, ".git");
    try {
      let pointer: string;
      try {
        pointer = readBoundedUtf8FileSync(dotGit, 64 * 1024).trim();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EISDIR")
          return candidate;
        throw error;
      }
      if (pointer.startsWith("gitdir: ")) {
        const gitDir = path.resolve(candidate, pointer.slice(8));
        const commonFile = path.join(gitDir, "commondir");
        if (!existsSync(commonFile)) return candidate;
        const common = path.resolve(
          gitDir,
          readFileSync(commonFile, "utf8").trim(),
        );
        if (path.basename(common) === ".git") return path.dirname(common);
        const first = listWorktreesPorcelain(candidate).split("\0")[0];
        if (first?.startsWith("worktree ")) return first.slice(9);
      }
    } catch {
      /* missing metadata; look for the owning repository */
    }
    const parent = path.dirname(candidate);
    if (parent === candidate) break;
    candidate = parent;
  }
  return path.resolve(root);
}

// Keep tracked legacy settings separate from personal state; cache the choice only for the current worktree index.
const workspaceFileChoices = new Map<
  string,
  { signature: string; file: string }
>();
export function workspaceSettingsPath(root: string): string {
  const checkout = personalWorkspaceRoot(root);
  if (checkout === personalRepoRoot(checkout))
    return repoLocalSettingsPath(checkout);
  let signature = "";
  try {
    const pointer = readFileSync(path.join(checkout, ".git"), "utf8").trim();
    const index = statSync(
      path.join(path.resolve(checkout, pointer.slice(8)), "index"),
    );
    signature = `${pointer}:${index.dev}:${index.ino}:${index.ctimeMs}:${index.mtimeMs}:${index.size}`;
  } catch {
    /* unusual metadata: recheck Git */
  }
  const cached = workspaceFileChoices.get(checkout);
  if (signature && cached?.signature === signature) return cached.file;
  const file = git(checkout, ["ls-files", "--", WORKSPACE_FILE])
    ? repoLocalSettingsPath(checkout)
    : repoSettingsPath(checkout);
  if (signature) {
    if (workspaceFileChoices.size >= 256)
      workspaceFileChoices.delete(workspaceFileChoices.keys().next().value!);
    workspaceFileChoices.set(checkout, { signature, file });
  }
  return file;
}

/** A repository's committed `.zeros/settings.toml` (D1): Zeros no longer reads it, so Customize lists its
 *  servers under Found. False when Git can't say, as for a folder that is no checkout. */
export function isRepoSettingsTracked(checkout: string): boolean {
  try {
    return git(checkout, ["ls-files", "--", WORKSPACE_FILE]) !== "";
  } catch {
    return false;
  }
}

/** Rename only ignored, untracked personal state; never hide or rename tracked legacy settings. */
export function migrateWorkspaceSettings(root: string): string {
  const checkout = personalWorkspaceRoot(root);
  const target = workspaceSettingsPath(checkout);
  const legacy = repoLocalSettingsPath(checkout);
  assertRegularSettingsPath(
    checkout,
    path.relative(checkout, target) as PersonalSettingsPath,
  );
  if (target !== legacy && existsSync(legacy)) {
    if (existsSync(target))
      throw new Error(
        "Both workspace settings.toml and settings.local.toml exist. Consolidate their overrides into settings.toml before removing the older personal file.",
      );
    ensureLocalSettingsIgnored(checkout, LOCAL_FILE);
    ensureLocalSettingsIgnored(checkout, WORKSPACE_FILE);
    renameSync(legacy, target);
  }
  return target;
}

const localChecks = new Map<string, string>();
function localCheckSignature(root: string): string {
  // Index or ignore changes invalidate the verdict; external Git directories are not cached.
  if (!existsSync(path.join(root, ".git/index"))) return "";
  return [
    ".git/index",
    ".git/info/exclude",
    ".gitignore",
    ".zeros/.gitignore",
    ".zeros/settings.local.toml",
    ".zeros/settings.toml",
  ]
    .map((name) => {
      try {
        const v = statSync(path.join(root, name));
        return `${v.dev}:${v.ino}:${v.mtimeMs}:${v.ctimeMs}:${v.size}`;
      } catch {
        return "missing";
      }
    })
    .join("|");
}
function rememberLocalCheck(root: string): void {
  const signature = localCheckSignature(root);
  if (!signature) return;
  if (localChecks.size >= 256)
    localChecks.delete(localChecks.keys().next().value!);
  localChecks.set(root, signature);
}

export function assertRegularSettingsPath(
  root: string,
  relative: PersonalSettingsPath = LOCAL_FILE,
): void {
  for (const file of [path.join(root, ".zeros"), path.join(root, relative)]) {
    try {
      if (lstatSync(file).isSymbolicLink()) {
        throw new Error(
          "Personal repository settings cannot use a symbolic link.",
        );
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

/** Read-only form of the tracked-file refusal in ensureLocalSettingsIgnored; it never edits Git exclusions. */
export function isPersonalSettingsFileTracked(
  root: string,
  relative: PersonalSettingsPath = LOCAL_FILE,
): boolean {
  if (!existsSync(path.join(root, ".git"))) return false;
  return git(root, ["ls-files", "--", relative]) !== "";
}

/** The checkout's Git index, identified without running Git; "" when it cannot be (no index, unusual metadata). */
function gitIndexSignature(checkout: string): string {
  try {
    const dotGit = path.join(checkout, ".git");
    let gitDir = dotGit;
    let kind = "dir";
    // Read without a prior stat so nothing can swap the path in between: a
    // directory answers EISDIR, a worktree's .git file holds its gitdir line.
    let pointer: string | undefined;
    try {
      pointer = readFileSync(dotGit, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EISDIR") return "";
    }
    if (pointer !== undefined) {
      kind = pointer.trim();
      if (!kind.startsWith("gitdir: ")) return "";
      gitDir = path.resolve(checkout, kind.slice(8));
    }
    const index = statSync(path.join(gitDir, "index"));
    return `${kind}:${index.dev}:${index.ino}:${index.ctimeMs}:${index.mtimeMs}:${index.size}`;
  } catch {
    return "";
  }
}

const trackedChecks = new Map<string, { signature: string; tracked: boolean }>();

/**
 * A live read (persist=false) never runs ensureLocalSettingsIgnored, and a completed import is not repeated, so a
 * branch that starts tracking the file is caught here, on each read. Cached for the checkout's current Git index,
 * which a checkout or `git add` rewrites.
 */
function assertPersonalSettingsFileUntracked(root: string, relative: PersonalSettingsPath): void {
  const key = `${root}\0${relative}`;
  const signature = gitIndexSignature(root);
  const cached = trackedChecks.get(key);
  let tracked: boolean;
  if (signature && cached?.signature === signature) tracked = cached.tracked;
  else {
    tracked = isPersonalSettingsFileTracked(root, relative);
    if (signature) {
      if (trackedChecks.size >= 256) trackedChecks.delete(trackedChecks.keys().next().value!);
      trackedChecks.set(key, { signature, tracked });
    }
  }
  if (tracked)
    throw new Error(`${relative} is tracked by Git. Untrack it before using it for personal settings.`);
}

/** Before creating the file, require it to be untracked and effectively ignored; a higher-priority negation is an error. */
export function ensureLocalSettingsIgnored(
  repoRoot: string,
  relative: PersonalSettingsPath | ".zeros/skills/" | ".zeros/design-styles/" = LOCAL_FILE,
): void {
  const root = personalWorkspaceRoot(repoRoot);
  assertRegularSettingsPath(
    root,
    relative.endsWith("/") ? LOCAL_FILE : (relative as PersonalSettingsPath),
  );
  if (!existsSync(path.join(root, ".git"))) return;
  if (
    relative === LOCAL_FILE &&
    localChecks.get(root) === localCheckSignature(root)
  )
    return;
  let exclude: string;
  try {
    // Preserve the final symlink for O_NOFOLLOW: Git's absolute path mode would resolve it first.
    exclude = path.resolve(
      root,
      git(root, ["rev-parse", "--git-path", "info/exclude"]),
    );
  } catch (error) {
    if (existsSync(path.join(root, ".git"))) throw error;
    return;
  }
  if (git(root, ["ls-files", "--", relative])) {
    throw new Error(
      `${relative} is tracked by Git. Untrack it before using it for personal settings.`,
    );
  }
  const isIgnored = () => {
    try {
      git(root, ["check-ignore", "--quiet", "--", relative]);
      return true;
    } catch (error) {
      if ((error as { status?: number }).status === 1) return false;
      throw error;
    }
  };
  // Write a local exclusion even if a separate ignore source currently covers the path.
  mkdirSync(path.dirname(exclude), { recursive: true });
  const fd = openSync(
    exclude,
    constants.O_RDWR |
      constants.O_APPEND |
      constants.O_CREAT |
      constants.O_NOFOLLOW |
      constants.O_NONBLOCK,
    0o600,
  );
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1)
      throw new Error("Git exclusions must use a regular file with one link.");
    const text = readBoundedUtf8DescriptorSync(fd, 4 * 1024 * 1024);
    const rule = `/${relative}`;
    if (!text.split(/\r?\n/).includes(rule)) {
      appendFileSync(
        fd,
        `${text && !text.endsWith("\n") ? "\n" : ""}\n# Zeros personal repository settings\n${rule}\n`,
      );
    }
  } finally {
    closeSync(fd);
  }
  if (!isIgnored()) {
    throw new Error(
      `Cannot exclude ${relative}: a repository Git ignore rule overrides the local exclusion.`,
    );
  }
  if (relative === LOCAL_FILE) rememberLocalCheck(root);
}

/** Preserve legacy bytes, import only supported keys beneath personal overrides, and version the import so deletions stay deleted. */
export function readPersonalRepoSettings(
  repoRoot: string,
  persist = true,
): ReadSettingsResult {
  const root = personalRepoRoot(repoRoot);
  const file = repoLocalSettingsPath(root);
  const current = readSettingsFile(file);
  if (current.error) return current;
  try {
    const legacyPath = repoSettingsPath(root);
    const isUserFile =
      root === realpathSync.native(os.homedir()) ||
      legacyPath === userSettingsPath() ||
      (existsSync(legacyPath) &&
        existsSync(userSettingsPath()) &&
        realpathSync.native(legacyPath) ===
          realpathSync.native(userSettingsPath()));
    if (isUserFile && !current.exists) return current;
    assertRegularSettingsPath(root);
    if (current.exists && persist) ensureLocalSettingsIgnored(root);
    else if (current.exists) assertPersonalSettingsFileUntracked(root, LOCAL_FILE);
    if (current.doc.settings_version === PERSONAL_SETTINGS_VERSION)
      return current;
    // Provider requests may use home as cwd; its settings are never repository migration input, even under another channel.
    const legacy = isUserFile
      ? { doc: {}, exists: false, text: "", error: undefined }
      : readSettingsFile(legacyPath);
    if (legacy.error)
      throw new Error(
        `Legacy repository settings are malformed: ${legacy.error}`,
      );
    if (!current.exists && !legacy.exists) return current;
    const supported = sanitizeLayer(legacy.doc, "repo").doc;
    const inherited: RawSettingsDoc = {};
    for (const key of ["scripts", "git", "prompts", "design", "models", "workspaces"]) {
      if (supported[key] !== undefined) inherited[key] = supported[key];
    }
    const doc = applySettingsPatch(inherited, current.doc);
    doc.settings_version = PERSONAL_SETTINGS_VERSION;
    if (!persist) return { ...current, doc };
    ensureLocalSettingsIgnored(root);
    writeSettingsFile(file, doc, {
      schemaUrl: SCHEMA_URL_REPO,
      existingText: current.text,
    });
    return readSettingsFile(file);
  } catch (error) {
    return {
      ...current,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function readPersonalWorkspaceSettings(
  root: string,
  persist = true,
): ReadSettingsResult {
  const checkout = personalWorkspaceRoot(root);
  if (checkout === personalRepoRoot(checkout))
    return readPersonalRepoSettings(checkout, persist);
  let file = workspaceSettingsPath(checkout);
  try {
    if (persist) file = migrateWorkspaceSettings(checkout);
    else if (
      file !== repoLocalSettingsPath(checkout) &&
      existsSync(repoLocalSettingsPath(checkout))
    ) {
      if (existsSync(file))
        throw new Error(
          "Both workspace settings filenames exist. Consolidate the private overrides first.",
        );
      file = repoLocalSettingsPath(checkout);
    }
    assertRegularSettingsPath(
      checkout,
      path.relative(checkout, file) as PersonalSettingsPath,
    );
    if (!persist && existsSync(file))
      assertPersonalSettingsFileUntracked(checkout, path.relative(checkout, file) as PersonalSettingsPath);
    const current = readSettingsFile(file);
    if (persist && current.exists)
      ensureLocalSettingsIgnored(
        checkout,
        path.relative(checkout, file) as PersonalSettingsPath,
      );
    return current;
  } catch (error) {
    return {
      ...readSettingsFile(file),
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
