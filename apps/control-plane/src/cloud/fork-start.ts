import { asZeros, shellQuote } from "./computer.js";

// A new workspace on a fork of its project's ready copy, with CLOUD_V2_FAST_WAKE_ENABLED: what the machine does between
// the provider's copying and the worker's sign-in, in two commands and one file for any number of repositories.

/** `forkFirstCommand` made its private folder. */
export const FORK_FOLDER_READY = "zeros-fork-folder-ready";
/** Fetches at once; the longest one of them may take; and after how long none may still run, so the command ends in time. */
const AT_ONCE = 4, EACH_SECONDS = 300, TOGETHER_SECONDS = 420;
/** The fetches and the look at the checkouts, below the provider's limit for one command. */
export const FORK_FETCH_SECONDS = 560;
/** Longer than anything may still need the folder. */
const FOLDER_SECONDS = 15 * 60;

const FOLDER = /^\/tmp\/zeros-command-input-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const FETCHABLE_BRANCH = /^(?!-)[A-Za-z0-9._/-]{1,255}$/;
function branchName(branch: string): string {
  if (!FETCHABLE_BRANCH.test(branch)) throw new Error("Invalid base branch");
  return branch;
}
function folder(path: string): string {
  if (!FOLDER.test(path)) throw new Error("Invalid command folder");
  return path;
}
export const forkTokenPath = (path: string) => `${folder(path)}/tokens`;

/** `install` first, whose exit code and output stay. Behind it, and never in its way: the warm-up of the checkout, a
 * folder only this user can open, which removes itself later with whatever a server that died left in it, and `look`
 * (`forkBasesCommand`). The same command may run twice, after a lost answer. */
export function forkFirstCommand(install: string, path: string, warmup: string | null, look = ":"): string {
  const dir = folder(path);
  return [`{ ${install}`, "} && {",
    ...(warmup ? [`( ${warmup} )`] : []),
    `( { mkdir -m 700 -- ${dir} 2>/dev/null || { [ -d ${dir} ] && [ ! -L ${dir} ] && [ -O ${dir} ]; }; } && ` +
      `{ setsid nohup sh -c 'sleep ${FOLDER_SECONDS}; rm -rf -- ${dir}' >/dev/null 2>&1 </dev/null & } && echo ${FORK_FOLDER_READY} )`,
    look, ":", "}"].join("\n");
}

/** Tells the commit each base has on this machine, then goes on with `look` (`readyCopyCheckoutsCommand`). Reads only. */
export function forkBasesCommand(bases: readonly { dir: string; branch: string }[], look: readonly string[]): string {
  return asZeros([...bases.map(({ dir, branch }, index) =>
    `echo "zeros-base-at ${index} $(git -C ${shellQuote(dir)} rev-parse --verify -q ${shellQuote(`refs/remotes/origin/${branchName(branch)}^{commit}`)} 2>/dev/null || echo none)"`), ...look]);
}

/** What `forkBasesCommand` told for each base; null when it did not get to its end. */
export function readForkBases(stdout: string, count: number): (string | null)[] | null {
  const lines = stdout.split(/\r?\n/);
  if (!lines.includes("zeros-checkouts-read")) return null;
  const told = lines.map(line => /^zeros-base-at (\d+) ([0-9a-f]{40}(?:[0-9a-f]{24})?)$/.exec(line));
  return Array.from({ length: count }, (_, index) => told.find(match => Number(match?.[1]) === index)?.[2] ?? null);
}

/** One line for each fetch of `forkFetchCommand`, in its order. It travels over the provider's file endpoint, never in a
 * command, and is gone before git runs. */
export function forkTokenFile(tokens: readonly string[]): string {
  return tokens.map(token => {
    if (!/^[\x21-\x7e]+$/.test(token)) throw new Error("Invalid repository token");
    return `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}\n`;
  }).join("");
}

/** Brings each base up to its remote, side by side, then goes on with `look` (`readyCopyCheckoutsCommand`). A fetch that
 * fails or takes too long says so and stops no other. Nothing git prints is passed on. */
export function forkFetchCommand(path: string, fetches: readonly { dir: string; branch: string }[], look: readonly string[],
  seconds = { each: EACH_SECONDS, together: TOGETHER_SECONDS }): string {
  const dir = folder(path), file = forkTokenPath(path);
  return asZeros([
    "set -e",
    ...(fetches.length ? [
      `trap 'rm -rf -- ${dir}' EXIT`,
      // An array, which no profile can make the shell export.
      `mapfile -t zeros_headers < ${file}`,
      `rm -f -- ${file}`,
      `if [ -e ${file} ] || [ -L ${file} ]; then exit 1; fi`,
      `if [ "\${#zeros_headers[@]}" -ne ${fetches.length} ]; then exit 1; fi`,
      "zeros_fetch() {",
      `  local left=$(( ${seconds.together} - SECONDS )) code=124`,
      `  if [ "$left" -gt ${seconds.each} ]; then left=${seconds.each}; fi`,
      // In its own environment: only this repository's token, and only for this git.
      `  if [ "$left" -gt 0 ]; then code=0; ZEROS_GITHUB_AUTH_HEADER="\${zeros_headers[$1]}" timeout -k 5 "$left" git -C "$2" --config-env=http.extraHeader=ZEROS_GITHUB_AUTH_HEADER ` +
        `fetch --quiet --prune origin "+refs/heads/$3:refs/remotes/origin/$3" </dev/null >/dev/null 2>&1 || code=$?; fi`,
      `  echo "zeros-base $1 $code"`,
      "}",
      ...fetches.flatMap(({ dir: checkout, branch }, index) => [
        ...(index >= AT_ONCE ? ["wait -n || true"] : []),
        `zeros_fetch ${index} ${shellQuote(checkout)} ${shellQuote(branchName(branch))} &`,
      ]),
      "wait",
    ] : []),
    ...look,
  ]);
}

export type ForkFetch = "done" | "failed" | "late";
/** What came out for each fetch; null when the command did not get to its end, so nothing is known. */
export function readForkFetches(stdout: string, count: number): ForkFetch[] | null {
  const lines = stdout.split(/\r?\n/);
  if (!lines.includes("zeros-checkouts-read")) return null;
  const read = Array.from({ length: count }, (_, index): ForkFetch | null => {
    const code = lines.map(line => /^zeros-base (\d+) (\d+)$/.exec(line)).find(match => Number(match?.[1]) === index)?.[2];
    // `timeout` ends with 124, or 137 when the fetch had to be killed.
    return code === undefined ? null : code === "0" ? "done" : code === "124" || code === "137" ? "late" : "failed";
  });
  return read.includes(null) ? null : read as ForkFetch[];
}
