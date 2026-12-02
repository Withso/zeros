import {
  appendFileSync,
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
} from "node:fs";
import path from "node:path";

import { readBoundedUtf8DescriptorSync } from "../files/bounded-read-sync";
import { runGitProbeSync } from "./git-exec";

const MAX_EXCLUDE_BYTES = 4 * 1024 * 1024;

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

export function excludeLocalGitPath(workspaceRoot: string, workspacePath: string): void {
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
    if (reason === "not_a_repository" || reason === "process_unavailable") return;
    throw error;
  }

  const relative = path.relative(repositoryRoot, target).split(path.sep).join("/");
  if (!relative || /[\0\r\n]/.test(relative) || relative === ".." || relative.startsWith("../") || path.isAbsolute(relative)) return;
  if (runGitProbeSync(repositoryRoot, "ls_files", ["--literal-pathspecs", "ls-files", "--", relative], {
    timeoutMs: 5_000,
    maxBufferBytes: 1024 * 1024,
  })) return;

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
  } finally {
    closeSync(descriptor);
  }
}
