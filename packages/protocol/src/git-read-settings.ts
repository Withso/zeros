const READS_CHANGES = new Set(["blame", "diff", "diff-files", "diff-index", "diff-tree", "log", "reflog", "show", "status"]);

/** Git's own defaults for the settings that change what these commands print. */
const READ_FORM: ReadonlyArray<readonly [string, string]> = [
  ["diff.algorithm", "default"],
  ["diff.context", "3"],
  ["diff.dstPrefix", "b/"],
  ["diff.indentHeuristic", "true"],
  ["diff.interHunkContext", "0"],
  ["diff.mnemonicPrefix", "false"],
  ["diff.noprefix", "false"],
  ["diff.relative", "false"],
  ["diff.renameLimit", "1000"],
  ["diff.renames", "true"],
  ["diff.srcPrefix", "a/"],
  ["diff.submodule", "short"],
  ["diff.suppressBlankEmpty", "false"],
  ["i18n.logOutputEncoding", "UTF-8"],
  ["log.showRoot", "true"],
  ["log.showSignature", "false"],
  ["status.renameLimit", "1000"],
  ["status.renames", "true"],
  ["status.showStash", "false"],
  // Git asks a submodule with this too: hidden there, a new file would be lost without a question.
  ["status.showUntrackedFiles", "normal"],
];

/** What a Git command of Zeros gets with `-c`, so that a person's or a repository's settings don't change what Zeros reads or
 * applies. Settings, not options: an older Git ignores one it doesn't know, and an option of the caller still wins. Only for
 * what is read, because a merge takes its renames from here too. */
export function gitReadSettings(args: readonly string[], nullDevice = "/dev/null"): ReadonlyArray<readonly [string, string]> {
  let at = 0;
  while (args[at]?.startsWith("-")) at += args[at] === "-c" ? 2 : 1;
  const command = args[at] ?? "";
  if (READS_CHANGES.has(command) || (command === "stash" && args[at + 1] === "list")) {
    // Here Git's defaults differ: only `status` names a submodule for a file that the submodule doesn't track.
    return [...READ_FORM, ["diff.orderFile", nullDevice], ["diff.ignoreSubmodules", command === "status" ? "none" : "untracked"]];
  }
  // "fix" would change the lines that are applied, and "error" refuse them. "change" would put them over newer work.
  return command === "apply" ? [["apply.whitespace", "warn"], ["apply.ignoreWhitespace", "no"]] : [];
}
