// Disposable file-stat cache for snapshots. Commits/refs remain the durable
// recovery record; this cache can be lost or evicted without losing any work.
import { createHash } from "node:crypto";
import { constants, existsSync } from "node:fs";
import {
  lstat,
  open,
  realpath,
  readFile,
  rm,
  utimes,
} from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { engineGitBinary, runGit } from "./git-exec";
import { readLocalHead } from "./local-head";
import { writeGitTemporaryFile } from "./git-temporary";
import { hostGitEnvironment, gitUserHome } from "./host-git-environment";

function gitHome(): string {
  return hostGitEnvironment()?.home ?? homedir();
}

/** For one checkout, for all of them together, and the folders to look for rule files in. Then how long a copy waits for
 * Git to change the folders, when a lock was left behind by a Git that ended early, and how much two clocks may differ. */
export const snapshotLimits = { indexBytes: 32 * 1024 * 1024, cacheBytes: 64 * 1024 * 1024, folders: 16_384, lockWaitMs: 3_000, lockForgottenMs: 10 * 60_000, doubtMs: 3_000 };
const MAX_CACHE_ENTRIES = 32;
const MAX_LISTING_BYTES = 256 * 1024 * 1024;
/** Where a branch is pushed to and who commits. No other setting is known not to matter for a copy. */
const UNRELATED_SETTINGS = /^(?:branch|remote|user|push|pull)\./i;

interface CachedIndex extends SnapshotRules {
  bytes: Buffer;
  timestamp: number;
  size: number;
  evidence: IndexContext;
  /** The whole last copy, when starting from it gives the same as starting from the commit. */
  tree?: string;
  /** Its files that the commit doesn't have. */
  added: string[];
}

interface SnapshotRules {
  forceAddPaths?: string[];
  excludePaths?: string[];
}

/** The files of the person's own index, and the new files beside them. */
export interface CheckoutListing {
  tracked: string[];
  others: string[];
}

interface IndexContext {
  head: string;
  settings: string;
  folders: string;
  signature: string;
  treeSignature: string;
  priorSignature: string;
  priorTreeSignature: string;
  /** Git keeps CRLF in a file whose stored version has it, so that version matters too. */
  automaticLineEndings: boolean;
  attributePaths: string[];
}

/** Why a copy reads every file, in words for the log. */
class FullRead extends Error {}

const indices = new Map<string, CachedIndex>();
const evicted = new Set<string>();
const told = new Set<string>();
let cachedBytes = 0;

function tell(key: string, reason: string): void {
  const entry = `${key}\0${reason}`;
  if (told.has(entry)) return;
  if (told.size >= 1_024) told.clear();
  told.add(entry);
  console.log(`[git] ${path.basename(key.slice(0, key.indexOf("\0")))}: read every file for the Undo copy, because ${reason}`);
}

function forget(key: string): void {
  const old = indices.get(key);
  if (old) cachedBytes -= old.size;
  indices.delete(key);
}

/** The checkout whose last copy is the longest ago goes first. */
function remember(key: string, entry: CachedIndex): void {
  forget(key);
  indices.set(key, entry);
  cachedBytes += entry.size;
  while (indices.size > MAX_CACHE_ENTRIES || cachedBytes > snapshotLimits.cacheBytes) {
    const oldest = indices.keys().next().value!;
    forget(oldest);
    if (evicted.size >= 1_024) evicted.clear();
    evicted.add(oldest);
  }
}

function booleanFalse(value: string | undefined): boolean {
  return value !== undefined && /^(false|no|off|0)$/i.test(value);
}

const isMissing = (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");

/** A changed value means a changed choice of Working folders. Git holds the lock while it changes them: it removes the
 * files first and writes the choice last. */
export async function folderChoice(gitDir: string): Promise<{ choice: string; changing: boolean }> {
  const look = (file: string) => lstat(file).catch((error) => { if (isMissing(error)) return null; throw error; });
  const file = path.join(gitDir, "info/sparse-checkout");
  // Turning Working folders on or off is a setting of this checkout alone.
  const [choice, setting, lock] = await Promise.all([look(file), look(path.join(gitDir, "config.worktree")), look(`${file}.lock`)]);
  return { choice: [choice, setting].map((info) => info && `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`).join(" "),
    changing: !!lock && Date.now() - lock.mtimeMs < snapshotLimits.lockForgottenMs };
}

async function readSettings(cwd: string) {
  const { stdout } = await runGit(cwd, ["config", "--null", "--list", "--includes"]);
  const records = stdout.split("\0").filter(Boolean);
  const config = new Map(records.map((record) => {
    const [name, ...value] = record.split("\n");
    return [name!.toLowerCase(), value.length ? value.join("\n") : "true"];
  }));
  return {
    config,
    signature: createHash("sha256").update([engineGitBinary(), ...records.filter((record) => !UNRELATED_SETTINGS.test(record))].join("\0")).digest("hex"),
    hidesFolders: config.has("core.sparsecheckout") && !booleanFalse(config.get("core.sparsecheckout")),
  };
}

/** Include all attribute ancestors of potentially reused paths, even ignored
 * .gitattributes files. Git's stat shortcut is only valid under the same
 * normalization rules. Reusing untracked/forced entries additionally requires
 * the same HEAD/ignore files and compatible inclusion/exclusion rules. Adding
 * forced paths or exclusions is safe; removing either resets to HEAD. */
async function context(
  cwd: string,
  gitDir: string,
  previousPaths: readonly string[],
  { config, signature: settings, hidesFolders }: Awaited<ReturnType<typeof readSettings>>,
  trackedPaths: Promise<string[] | undefined>,
): Promise<IndexContext> {
  const [tracked, common, head] = await Promise.all([
    trackedPaths,
    readFile(path.join(gitDir, "commondir"), "utf8").catch((error) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
      throw error;
    }),
    readLocalHead(gitDir).then((head) => head ?? runGit(cwd, ["rev-parse", "--verify", "HEAD"]).then(
      (result) => result.stdout.trim(), () => "",
    )),
  ]);
  // These settings intentionally weaken stat verification or change index
  // representation. Keep the established fresh-index path for them.
  if (
    // Git has more ways to write no than yes, so only a plain yes counts.
    !/^(true|yes|on|1)$/i.test(config.get("core.trustctime") ?? "true") ||
    (config.has("core.checkstat") &&
      config.get("core.checkstat") !== "default") ||
    ["core.ignorestat", "core.splitindex", "index.sparse"].some(
      (key) => config.has(key) && !booleanFalse(config.get(key)),
    )
  )
    throw new FullRead("a Git setting weakens the check for changed files");
  if (config.has("attr.tree"))
    throw new FullRead("a Git setting takes the line-ending rules from a commit");

  const paths = new Set([path.join(cwd, ".gitattributes")]);
  if (!tracked) throw new FullRead("the files couldn't be listed");
  let lastDirectory: string | undefined;
  for (const file of tracked) {
    if (!file) continue;
    if (path.posix.isAbsolute(file) || /(^|\/)\.\.(\/|$)/.test(file))
      throw new FullRead("the files couldn't be listed");
    let directory = path.posix.dirname(file);
    if (lastDirectory === directory) continue;
    lastDirectory = directory;
    // The real name was lost on the way here, so a rule file in there would never be seen.
    if (directory.includes("\uFFFD")) throw new FullRead("the name of a folder isn't valid text");
    while (directory !== ".") {
      paths.add(path.join(cwd, directory, ".gitattributes"));
      if (paths.size > snapshotLimits.folders)
        throw new FullRead("the project has too many folders");
      directory = path.posix.dirname(directory);
    }
  }
  for (const file of previousPaths) if (!paths.has(file) && existsSync(path.dirname(file))) paths.add(file);
  const personalFile = (configured: string | undefined, name: string) => {
    if (configured && ((configured.startsWith("~") && !configured.startsWith("~/")) || configured.startsWith(":(") || configured.includes("%(")))
      throw new FullRead("a Git setting names a rule file in a way that can't be followed");
    return configured
      ? path.resolve(
          cwd,
          configured.startsWith("~/")
            ? path.join(gitHome(), configured.slice(2))
            : configured,
        )
      : path.join(
          gitUserHome().xdgConfigHome || path.join(gitHome(), ".config"),
          "git",
          name,
        );
  };
  const metadata = path.resolve(gitDir, common.trim() || ".");
  const ownRules = [path.join(metadata, "info/attributes"), personalFile(config.get("core.attributesfile"), "attributes")];
  const ownIgnores = [path.join(metadata, "info/exclude"), personalFile(config.get("core.excludesfile"), "ignore")];
  for (const file of ownRules) paths.add(file);
  const attributePaths = [...paths].sort();
  const digest = createHash("sha256"), priorDigest = createHash("sha256");
  const knownAttributes = new Set(previousPaths);
  const knownIgnores = new Set(
    previousPaths
      .filter((file) => path.basename(file) === ".gitattributes")
      .map((file) => path.join(path.dirname(file), ".gitignore")),
  );
  const ignorePaths = new Set(
    attributePaths
      .filter((file) => path.basename(file) === ".gitattributes")
      .map((file) => path.join(path.dirname(file), ".gitignore")),
  );
  for (const file of ownIgnores) {
    ignorePaths.add(file);
    knownIgnores.add(file);
  }
  const inclusion = createHash("sha256"), priorInclusion = createHash("sha256");
  let automaticLineEndings = hidesFolders || (config.has("core.autocrlf") && !booleanFalse(config.get("core.autocrlf")));
  const evidencePaths = [...attributePaths, ...[...ignorePaths].sort()];
  const choice = path.join(gitDir, "info/sparse-checkout");
  if (hidesFolders) evidencePaths.push(choice);
  // Git follows a link to a person's own file or to one in .git, but not one in the checkout.
  const followed = new Set([...ownRules, ...ownIgnores, choice]);
  let folders = "";
  // Bound I/O fanout and metadata size. Any uncertainty disables the cache.
  for (let offset = 0; offset < evidencePaths.length; offset += 256) {
    const entries = await Promise.all(
      evidencePaths.slice(offset, offset + 256).map(async (file) => {
        try {
          // Almost no folder has a rule file, and looking is quicker than trying to open.
          const target = (await lstat(file)).isSymbolicLink() ? followed.has(file) && await realpath(file) : file;
          if (!target) throw new FullRead("a rule file is a link");
          const handle = await open(
            target,
            constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
          );
          try {
            const before = await handle.stat();
            if (!before.isFile() || before.size > 1024 * 1024)
              throw new FullRead("a rule file is very large or not a normal file");
            const bytes = await handle.readFile();
            const after = await handle.stat();
            if (
              before.size !== after.size ||
              before.mtimeMs !== after.mtimeMs ||
              before.ctimeMs !== after.ctimeMs
            )
              throw new FullRead("a rule file changed while it was read");
            return target === file ? bytes : Buffer.concat([Buffer.from(`${target}\0`), bytes]);
          } finally {
            await handle.close();
          }
        } catch (error) {
          if (isMissing(error)) return null;
          throw error;
        }
      }),
    );
    entries.forEach((bytes, index) => {
      // Newly discovered directories with no rules do not invalidate a tree.
      // Their paths are retained so a later rule creation is still detected.
      if (bytes === null) return;
      const target =
        offset + index < attributePaths.length ? digest : inclusion;
      const file = evidencePaths[offset + index];
      const hash = createHash("sha256").update(bytes).digest("hex");
      if (file === choice) {
        folders = hash;
        return;
      }
      if (target === digest && bytes.includes("auto")) automaticLineEndings = true;
      target.update(file).update("\0").update(hash).update("\0");
      const known =
        offset + index < attributePaths.length
          ? knownAttributes.has(file)
          : knownIgnores.has(file);
      if (known) {
        const prior =
          offset + index < attributePaths.length ? priorDigest : priorInclusion;
        prior.update(file).update("\0").update(hash).update("\0");
      }
    });
  }
  return {
    head,
    settings,
    folders,
    signature: digest.digest("hex"),
    treeSignature: inclusion.digest("hex"),
    priorSignature: priorDigest.digest("hex"),
    priorTreeSignature: priorInclusion.digest("hex"),
    automaticLineEndings,
    attributePaths,
  };
}

/** Git takes a rule file that isn't on disk from the commit, so both commits need the same ones. */
async function sameCommittedRules(cwd: string, before: string, after: string): Promise<boolean> {
  if (before === after) return true;
  const { stdout } = await runGit(cwd, ["diff-tree", "-r", "-z", "--name-only", "--no-renames", before, after, "--", ":(glob,icase)**/.gitattributes"],
    { timeoutMs: 5_000 }).catch(() => { throw new FullRead("the commit of the last copy can't be compared"); });
  return !stdout;
}

/** What a copy has besides the commit, and whether the next one can start from it. */
async function compareWithCommit(cwd: string, { head, automaticLineEndings }: IndexContext, tree: string) {
  const { stdout } = await runGit(cwd, ["diff-tree", "-r", "-z", "--raw", "--no-renames", head, tree], { maxBufferBytes: MAX_LISTING_BYTES });
  const added: string[] = [], rows = stdout.split("\0");
  let whole = true;
  for (let at = 0; at + 1 < rows.length; at += 2) {
    const [from, to, , , status] = rows[at].slice(1).split(" "), file = rows[at + 1];
    // Whether it still counts for the other files depends on the order in which Git reads them.
    if (status === "D" && path.posix.basename(file).toLowerCase() === ".gitattributes")
      throw new FullRead("a committed rule file is missing on disk");
    if (status === "A") added.push(file);
    // A cached deletion must not make a recreated HEAD-tracked file look
    // untracked (and therefore disappear if it also matches .gitignore).
    // Git also keeps a listed repository without looking whether it still is one, and with core.symlinks or
    // core.fileMode off it takes the kind of a file from the list.
    if (status === "D" || [from, to].some((mode) => mode === "160000" || mode === "120000") || (status !== "A" && automaticLineEndings)) whole = false;
  }
  return { added, whole };
}

/** Git compares whole seconds. A file that changed in the second of a copy can so change again unseen, if something puts
 * its old modification time back. Without its size, which is how Git marks an entry in doubt, it is read once more. */
function distrustSince(bytes: Buffer, second: number, oidLength: number): void {
  const version = bytes.readUInt32BE(4);
  for (let left = bytes.readUInt32BE(8), at = 12; left > 0; left--) {
    const start = at, flags = bytes.readUInt16BE(start + 40 + oidLength), length = flags & 0xfff;
    if (bytes.readUInt32BE(start) >= second) bytes.writeUInt32BE(0, start + 36);
    at += 42 + oidLength + (flags & 0x4000 ? 2 : 0);
    // Version 4 has a number and the rest of the name here, the others the whole name and up to eight zero bytes.
    if (version === 4) {
      while (bytes[at++]! & 0x80);
      at = bytes.indexOf(0, at) + 1;
    } else at = start + (((length < 0xfff ? at + length : bytes.indexOf(0, at)) - start + 8) & ~7);
  }
  const end = bytes.length - oidLength;
  createHash(oidLength === 20 ? "sha1" : "sha256").update(bytes.subarray(0, end)).digest().copy(bytes, end);
}

export interface SnapshotIndexCache {
  reused: boolean;
  /** False when this checkout's settings or size keep the cache disabled. */
  cacheable: boolean;
  /** Working folders are on. */
  hidesFolders: boolean;
  /** The commit to start from. */
  head: string;
  tree?: string;
  validate(): Promise<void>;
  /** With `whole` false the next copy starts from the commit. */
  publish(tree: string, whole?: boolean): Promise<void>;
}

/** Each caller receives a separate scratch file. Concurrent turns can borrow
 * the same immutable bytes; they never share a mutable index or index lock. */
export async function prepareSnapshotIndex(
  cwd: string,
  gitDir: string,
  scratch: string,
  rules: SnapshotRules,
  listing: Promise<CheckoutListing | undefined>,
  fresh = false,
): Promise<SnapshotIndexCache> {
  const cold: SnapshotIndexCache = {
    reused: false,
    cacheable: false,
    hidesFolders: false,
    head: "HEAD",
    validate: async () => {},
    publish: async () => {},
  };
  let key = `${cwd}\0`;
  try {
    const [root, metadata, rootStat, gitStat, settings] = await Promise.all([
      realpath(cwd),
      realpath(gitDir),
      lstat(cwd),
      lstat(gitDir),
      readSettings(cwd),
    ]);
    // Without files this only asks whether Git knows the option, which came with 2.34.
    cold.hidesFolders = settings.hidesFolders && await runGit(root, ["add", "-n", "--sparse"]).then(() => true, () => false);
    key = `${root}\0${metadata}\0${rootStat.dev}:${rootStat.ino}:${gitStat.dev}:${gitStat.ino}`;
    if (settings.hidesFolders && !cold.hidesFolders) throw new FullRead("this Git can't add files in hidden folders");
    const previous = fresh ? undefined : indices.get(key);
    const before = await context(
      root,
      metadata,
      previous?.evidence.attributePaths ?? [],
      settings,
      listing.then((files) => files?.tracked),
    );
    const last = previous?.evidence;
    const difference = !last ? (evicted.has(key) ? "other projects needed the memory" : undefined)
      : last.settings !== before.settings ? "a Git setting changed"
      : last.folders !== before.folders ? "the choice of folders changed"
      : last.signature !== before.signature ? "a line-ending rule changed"
      : await sameCommittedRules(root, last.head, before.head).then(
        (same) => same ? undefined : "a commit changed the line-ending rules", (error: Error) => error.message);
    evicted.delete(key);
    if (difference) tell(key, difference);
    const reused = previous !== undefined && !difference;
    if (reused) {
      await writeGitTemporaryFile(scratch, previous.bytes);
      // Copying with a new timestamp would defeat Git's racy-clean detection.
      // Round down with a millisecond margin, never forward, before Git reads
      // the index. Git then smudges/rechecks entries newer than that timestamp.
      await utimes(scratch, previous.timestamp, previous.timestamp);
    }
    // Git keeps a listed file that it wouldn't find by itself any more: in a folder that became a repository, or
    // renamed only in case on a disk that ignores case.
    const others = new Set(previous?.added.length ? (await listing)?.others : []);
    // Git looks at the files after this. They can lie on another disk, whose clock is late or counts in steps of two seconds.
    const clock = await open(`${scratch}.clock`, "wx");
    const second = await clock.stat().then(({ mtimeMs }) => Math.floor((mtimeMs - snapshotLimits.doubtMs) / 1_000)).finally(() => Promise.all([clock.close(), rm(`${scratch}.clock`)]));
    let validated = false;
    let verified = before;
    return {
      reused,
      cacheable: true,
      hidesFolders: settings.hidesFolders,
      head: before.head || "HEAD",
      ...(reused &&
      last?.head === before.head &&
      last.treeSignature === before.treeSignature &&
      previous.added.every((file) => others.has(file) || rules.forceAddPaths?.includes(file)) &&
      (previous.forceAddPaths ?? []).every((file) =>
        rules.forceAddPaths?.includes(file),
      ) &&
      (previous.excludePaths ?? []).every((file) =>
        rules.excludePaths?.includes(file),
      )
        ? { tree: previous.tree }
        : {}),
      async validate() {
        const after = await readSettings(root).then((now) => context(
          root,
          metadata,
          before.attributePaths,
          now,
          runGit(root, ["ls-files", "--cached", "-z"], { env: { GIT_INDEX_FILE: scratch }, maxBufferBytes: MAX_LISTING_BYTES })
            .then(({ stdout }) => stdout.split("\0")),
        )).catch((error) => {
          if (!(error instanceof FullRead)) return null;
          tell(key, error.message);
          // What was reused can't be checked any more, but a full read is still right.
          if (reused) { forget(key); throw error; }
          return null;
        });
        const priorValid =
          after?.settings === before.settings &&
          after?.folders === before.folders &&
          after?.priorSignature === before.signature &&
          after?.priorTreeSignature === before.treeSignature &&
          await sameCommittedRules(root, before.head, after.head).catch(() => false);
        validated =
          priorValid &&
          after?.signature === before.signature &&
          after?.treeSignature === before.treeSignature;
        // The copy started from the first of the two commits.
        if (validated && after) verified = { ...after, head: before.head };
        if (!validated) {
          forget(key);
          if (after) tell(key, "the settings or rules changed during the last copy");
          // Newly included ignored scopes can introduce additional rule files.
          // They did not govern any reused entry: finish their fresh capture,
          // but don't cache bytes whose complete rule set wasn't known upfront.
          if (reused && !priorValid)
            throw new Error("Snapshot normalization changed during capture");
        }
      },
      async publish(tree, whole = true) {
        if (!validated || !verified.head) return;
        const compared = await compareWithCommit(root, verified, tree).catch((error) => {
          if (error instanceof FullRead) tell(key, error.message);
        });
        if (!compared) return;
        whole &&= compared.whole;
        const added = whole ? compared.added : [];
        const handle = await open(
          scratch,
          constants.O_RDONLY | constants.O_NOFOLLOW,
        );
        try {
          const info = await handle.stat();
          if (!info.isFile()) return;
          if (info.size > snapshotLimits.indexBytes) return tell(key, "the project has too many files");
          const bytes = await handle.readFile();
          if (bytes.length !== info.size) return;
          distrustSince(bytes, second, verified.head.length / 2);
          remember(key, {
            bytes,
            timestamp: (Math.floor(info.mtimeMs) - 1) / 1000,
            // The names cost their length and a few bytes each for the string itself.
            size: [...verified.attributePaths, ...added].reduce((sum, file) => sum + file.length + 32, bytes.length),
            evidence: verified,
            ...(whole ? { tree } : {}),
            added,
            forceAddPaths: [...(rules.forceAddPaths ?? [])],
            excludePaths: [...(rules.excludePaths ?? [])],
          });
        } finally {
          await handle.close();
        }
      },
    };
  } catch (error) {
    // A failed timestamp restore must not leave a copy that appears newer
    // than its evidence. Fall back to an actually empty scratch index.
    await rm(scratch, { force: true });
    tell(key, error instanceof FullRead ? error.message : "its settings or rules couldn't be read");
    return cold;
  }
}
