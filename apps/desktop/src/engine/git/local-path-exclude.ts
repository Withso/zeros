import {
  appendFileSync,
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  lstatSync,
  openSync,
  realpathSync,
} from "node:fs";
import path from "node:path";

import {
  openBoundedDirectorySync,
  readBoundedUtf8DescriptorSync,
} from "../files/bounded-read-sync";
import { runGitProbeSync } from "./git-exec";

const MAX_EXCLUDE_BYTES = 4 * 1024 * 1024;
const LOCAL_HANDOFF_IGNORE_MARKER = "# zeros-managed-handoff-exclusions";

function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== "" && relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function escapeIgnorePattern(relative: string): string {
  return relative.replace(/([\\*?])/g, "\\$1").replaceAll("[", "\\[").replaceAll("]", "\\]");
}

function probeFailureReason(error: unknown): string | undefined {
  return (error as { context?: { reason?: string } } | null)?.context?.reason;
}

function isUntrackedAndVisible(repositoryRoot: string, relative: string): boolean {
  const listed = runGitProbeSync(
    repositoryRoot,
    "ls_files",
    ["ls-files", "--others", "--exclude-standard", "-z", "--", `:(literal)${relative}`],
    { timeoutMs: 5_000, maxBufferBytes: 1024 * 1024 },
  );
  return listed.split("\0").includes(relative);
}

function excludeInAttachmentDirectory(repositoryRoot: string, relative: string): void {
  const target = path.resolve(repositoryRoot, relative);
  const directory = path.dirname(target);
  if (!isInside(repositoryRoot, directory))
    throw new Error("Managed handoff exclusions must stay inside the repository.");

  const ignoreRelative = path.relative(repositoryRoot, path.join(directory, ".gitignore"))
    .split(path.sep).join("/");
  if (runGitProbeSync(repositoryRoot, "ls_files", [
    "--literal-pathspecs", "ls-files", "--", ignoreRelative,
  ], { timeoutMs: 5_000, maxBufferBytes: 1024 * 1024 }))
    throw new Error("A tracked attachment-directory .gitignore prevents a safe handoff exclusion.");

  const safeDirectory = openBoundedDirectorySync(directory);
  try {
    const ignorePath = path.join(safeDirectory.path, ".gitignore");
    const flags = constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    let descriptor: number;
    let created = false;
    try {
      descriptor = openSync(ignorePath, flags | constants.O_CREAT | constants.O_EXCL, 0o600);
      created = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      descriptor = openSync(ignorePath, flags);
    }

    try {
      const info = fstatSync(descriptor);
      if (!info.isFile() || info.nlink !== 1)
        throw new Error("Attachment-directory exclusions must use a regular file with one link.");
      const content = readBoundedUtf8DescriptorSync(descriptor, MAX_EXCLUDE_BYTES);
      const lines = content.split(/\r?\n/);
      const targetRule = `/${escapeIgnorePattern(path.basename(relative))}`;
      const rules = [targetRule, "/.gitignore"];
      if (!created && !lines.includes(LOCAL_HANDOFF_IGNORE_MARKER))
        throw new Error("An existing attachment-directory .gitignore cannot be changed safely.");
      const missing = rules.filter((rule) => !lines.includes(rule));
      if (created) {
        appendFileSync(
          descriptor,
          `${LOCAL_HANDOFF_IGNORE_MARKER}\n${rules.join("\n")}\n`,
        );
      } else if (missing.length) {
        appendFileSync(descriptor, `${missing.join("\n")}\n`);
      }
    } finally {
      closeSync(descriptor);
    }

    if (isUntrackedAndVisible(repositoryRoot, relative) ||
        isUntrackedAndVisible(repositoryRoot, ignoreRelative))
      throw new Error("Managed handoff exclusions could not hide their workspace-local rules.");
  } finally {
    safeDirectory.close();
  }
}

export function excludeLocalGitPath(workspaceRoot: string, workspacePath: string, privateOnly = false): (() => boolean) | void {
  if (/[\0\r\n]/.test(workspacePath)) return;
  const root = path.resolve(workspaceRoot);
  const target = path.resolve(root, workspacePath);
  if (!isInside(root, target)) return;

  let repositoryRoot: string;
  try {
    repositoryRoot = runGitProbeSync(root, "rev_parse", ["rev-parse", "--show-toplevel"], {
      timeoutMs: 5_000,
      maxBufferBytes: 1024 * 1024,
    }).trim();
  } catch (error) {
    const reason = probeFailureReason(error);
    if (reason === "not_a_repository") return privateOnly ? () => true : undefined;
    if (reason === "process_unavailable" && !privateOnly) return;
    throw error;
  }

  // Git resolves aliases such as /tmp on macOS. Resolve the two roots
  // only. The excluded path may not exist and must not follow links.
  repositoryRoot = realpathSync.native(repositoryRoot);
  const physical = path.join(realpathSync.native(root), path.relative(root, target));
  const relative = path.relative(repositoryRoot, physical).split(path.sep).join("/");
  if (!relative || /[\0\r\n]/.test(relative) || relative === ".." || relative.startsWith("../") || path.isAbsolute(relative)) return;
  if (runGitProbeSync(repositoryRoot, "ls_files", ["--literal-pathspecs", "ls-files", "--", relative], {
    timeoutMs: 5_000,
    maxBufferBytes: 1024 * 1024,
  })) return;

  let localExcludeFailed = false;
  try {
    const excludePath = path.resolve(
      repositoryRoot,
      runGitProbeSync(repositoryRoot, "rev_parse", ["rev-parse", "--git-path", "info/exclude"], {
        timeoutMs: 5_000,
        maxBufferBytes: 1024 * 1024,
      }).trim(),
    );
    mkdirSync(path.dirname(excludePath), { recursive: true });
    const descriptor = openSync(
      excludePath,
      constants.O_RDWR |
        constants.O_APPEND |
        constants.O_CREAT |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK,
      0o600,
    );
    try {
      const info = fstatSync(descriptor);
      if (!info.isFile() || info.nlink !== 1)
        throw new Error("Git exclusions must use a regular file with one link.");
      const content = readBoundedUtf8DescriptorSync(descriptor, MAX_EXCLUDE_BYTES);
      const rule = `/${escapeIgnorePattern(relative)}`;
      if (!content.split(/\r?\n/).includes(rule)) {
        appendFileSync(
          descriptor,
          `${content && !content.endsWith("\n") ? "\n" : ""}${rule}\n`,
        );
      }
      if (privateOnly) {
        const saved = fstatSync(descriptor);
        return () => {
          const current = lstatSync(excludePath, { throwIfNoEntry: false });
          return !!current && current.dev === saved.dev && current.ino === saved.ino &&
            current.size === saved.size && current.mtimeMs === saved.mtimeMs && current.ctimeMs === saved.ctimeMs;
        };
      }
    } finally {
      closeSync(descriptor);
    }
  } catch {
    localExcludeFailed = true;
  }

  if (privateOnly) return;
  if (localExcludeFailed || isUntrackedAndVisible(repositoryRoot, relative))
    excludeInAttachmentDirectory(repositoryRoot, relative);
}
