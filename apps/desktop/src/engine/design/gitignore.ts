import { existsSync, lstatSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { createPrivateDirectory } from "./host/private-directory";
import path from "node:path";
import { runGitProbeSync } from "./host/git-exec";
import { readDesignStorageFile } from "./metadata-storage";

const START = "# Zeros Design metadata (managed by Zeros)";
const END = "# End Zeros Design metadata";

/** In a block of an older version, which kept Design metadata from `.zeros/` in Git. */
const SHARED_METADATA_EXCEPTION = /^!\/\.zeros\/\r?$/m;

/** The ignore rules with a block that keeps these Design folders in Git,
 * whatever the other rules say. It replaces the previous shared-metadata
 * exception: Design manifests now travel inside their source folders. */
export function designGitignoreSource(
  source: string | null,
  directories: string[] = [],
): string {
  const text = source ?? "";
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  let start = -1,
    end = -1,
    offset = 0;
  for (const line of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const value = line.replace(/\r?\n$/, "");
    if (value === START) {
      if (start !== -1)
        throw new Error(
          "The managed Zeros Design Git ignore block is duplicated.",
        );
      start = offset;
    }
    if (value === END) {
      if (end !== -1 || start === -1)
        throw new Error(
          "The managed Zeros Design Git ignore block is incomplete.",
        );
      end = offset + line.length;
    }
    offset += line.length;
  }
  if ((start === -1) !== (end === -1))
    throw new Error("The managed Zeros Design Git ignore block is incomplete.");
  const before = start === -1 ? text : text.slice(0, start) + text.slice(end);
  const block = [
    START,
    "/.zeros/",
    ...[
      ...new Set(
        directories.flatMap((directory) => {
          const escaped = (value: string) =>
            value.replace(/[\\*?!#[\] ]/g, "\\$&");
          return [
            `!/${escaped(directory)}/`,
            `!/${escaped(directory)}/design.toml`,
            `!/${escaped(directory)}/canvas.json`,
            `!/${escaped(directory)}/meta/`,
            `!/${escaped(directory)}/meta/design.toml`,
            `!/${escaped(directory)}/meta/canvas.json`,
            `!/${escaped(directory)}/rules.md`,
          ];
        }),
      ),
    ].sort(),
    END,
    "",
  ].join(newline);
  return `${before}${before && !before.endsWith("\n") ? newline : ""}${block}`;
}

/** A rule outside the managed block still hides Design files from Git. */
export class DesignFilesIgnoredError extends Error {}

const visibilityChecks = new Map<string, { signature: string; outside: string[] }>();

/** The rules Git reads besides `.gitignore` files: this repository's own and the account's. */
function outsideIgnoreFiles(workspace: string): string[] {
  const repository = runGitProbeSync(workspace, "rev_parse", ["rev-parse", "--git-path", "info/exclude"]).trim();
  const account = runGitProbeSync(workspace, "check_ignore", ["config", "--path", "--get", "core.excludesFile"], { expectedExitCodes: [1] }).trim();
  return [repository, account || path.join(process.env.XDG_CONFIG_HOME || path.join(homedir(), ".config"), "git", "ignore")]
    .map((file) => path.resolve(workspace, file));
}

/** Root rules override global/local excludes, but a nested .gitignore has
 * higher priority. Check with Git itself and invalidate when one of its rules
 * changes; warm document saves do not spawn a Git process. */
export function assertDesignFilesNotIgnored(
  workspace: string,
  files: string[],
  /** The root's `.gitignore` as it will be, or null for none. */
  plannedRootSource?: string | null,
  /** `files` are named as after this rename, which has not happened yet. */
  renamed?: { from: string; to: string },
): void {
  if (!existsSync(path.join(workspace, ".git"))) return;
  const ignores = new Set<string>();
  for (const file of files) {
    let directory = path.posix.dirname(file);
    while (directory !== ".") {
      ignores.add(`${directory}/.gitignore`);
      directory = path.posix.dirname(directory);
    }
  }
  ignores.add(".gitignore");
  // Check the prospective root rules with Git before admitting a migration.
  // A private, minimal worktree copies only ignore inputs; no authored file or
  // index is changed to test visibility, including nested rule precedence.
  if (plannedRootSource !== undefined && (renamed || plannedRootSource !== readDesignStorageFile(workspace, ".gitignore"))) {
    const temporary = createPrivateDirectory("zeros-design-ignore-");
    try {
      if (plannedRootSource !== null) writeFileSync(path.join(temporary, ".gitignore"), plannedRootSource);
      for (const file of ignores) {
        if (file === ".gitignore") continue;
        const source = readDesignStorageFile(workspace,
          renamed && file.startsWith(`${renamed.to}/`) ? `${renamed.from}${file.slice(renamed.to.length)}` : file);
        if (source !== null) {
          mkdirSync(path.dirname(path.join(temporary, file)), { recursive: true });
          writeFileSync(path.join(temporary, file), source);
        }
      }
      const gitDir = runGitProbeSync(workspace, "rev_parse", ["rev-parse", "--absolute-git-dir"]).trim();
      checkIgnored(temporary, files, ["--git-dir=" + gitDir, "--work-tree=" + temporary]);
      return;
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  }
  const version = (file: string, outside = false) => {
    try {
      // Git follows a link to its rules outside a checkout, never one that a checkout holds.
      const stat = outside ? statSync(file) : lstatSync(file);
      return `${file}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    } catch (error) {
      // And it goes on without the rules outside that it can't open.
      if (outside || (error as NodeJS.ErrnoException).code === "ENOENT") return `${file}:missing`;
      throw error;
    }
  };
  const signatureWith = (outside: string[]) => [
    ...[...ignores].map((file) => version(path.join(workspace, file))),
    ...outside.map((file) => version(file, true)),
  ].join("\0");
  const key = `${workspace}\0${files.join("\0")}`;
  const remembered = visibilityChecks.get(key);
  if (remembered && remembered.signature === signatureWith(remembered.outside)) return;
  const outside = outsideIgnoreFiles(workspace);
  const signature = signatureWith(outside);
  checkIgnored(workspace, files);
  visibilityChecks.delete(key);
  visibilityChecks.set(key, { signature, outside });
  if (visibilityChecks.size > 512)
    visibilityChecks.delete(visibilityChecks.keys().next().value!);
}

/** What the root's `.gitignore` has to say so that Git takes these Design files.
 * It stays as it is while Git takes them already: it belongs to the repository,
 * and what Zeros keeps in `.zeros/` has private exclusions of its own. Throws
 * {@link DesignFilesIgnoredError} when a nested rule hides one all the same. */
export function plannedDesignGitignore(
  workspace: string,
  directories: string[],
  files: string[],
  renamed?: { from: string; to: string },
): { before: string | null; after: string | null } {
  const before = readDesignStorageFile(workspace, ".gitignore");
  const managed = designGitignoreSource(before, directories);
  const block = before?.slice(before.indexOf(START), before.indexOf(END)) ?? "";
  if (!SHARED_METADATA_EXCEPTION.test(block))
    try {
      assertDesignFilesNotIgnored(workspace, files, before, renamed);
      return { before, after: before };
    } catch (error) {
      if (!(error instanceof DesignFilesIgnoredError)) throw error;
    }
  assertDesignFilesNotIgnored(workspace, files, managed, renamed);
  return { before, after: managed };
}

function checkIgnored(workspace: string, files: string[], prefix: string[] = []): void {
  const ignored = runGitProbeSync(workspace, "check_ignore",
    [...prefix, "check-ignore", "--no-index", "-z", "--stdin"],
    { input: files.join("\0") + "\0", expectedExitCodes: [1] },
  );
  if (ignored)
    throw new DesignFilesIgnoredError(
      `Design metadata is still ignored by a conflicting .gitignore: ${ignored.split("\0").filter(Boolean).join(", ")}. Remove the conflicting parent or nested rule before editing Design.`,
    );
}
