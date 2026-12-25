import { existsSync, lstatSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createPrivateDirectory } from "./host/private-directory";
import path from "node:path";
import { runGitProbeSync } from "./host/git-exec";
import { readDesignStorageFile } from "./metadata-storage";

const START = "# Zeros Design metadata (managed by Zeros)";
const END = "# End Zeros Design metadata";

/** Replace the previous shared-metadata exception with private local storage.
 * Design manifests now travel inside their source folders. */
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

const visibilityChecks = new Map<string, string>();

/** Root rules override global/local excludes, but a nested .gitignore has
 * higher priority. Check with Git itself and invalidate when an ancestor rule
 * changes; warm document saves do not spawn a Git process. */
export function assertDesignFilesNotIgnored(
  workspace: string,
  files: string[],
  plannedRootSource?: string,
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
      writeFileSync(path.join(temporary, ".gitignore"), plannedRootSource);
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
  const signature = [...ignores]
    .map((file) => {
      try {
        const stat = lstatSync(path.join(workspace, file));
        return `${file}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT")
          return `${file}:missing`;
        throw error;
      }
    })
    .join("\0");
  const key = `${workspace}\0${files.join("\0")}`;
  if (visibilityChecks.get(key) === signature) return;
  checkIgnored(workspace, files);
  visibilityChecks.delete(key);
  visibilityChecks.set(key, signature);
  if (visibilityChecks.size > 512)
    visibilityChecks.delete(visibilityChecks.keys().next().value!);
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
